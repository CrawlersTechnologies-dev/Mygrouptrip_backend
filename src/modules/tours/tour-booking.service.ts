import { logger } from '../../utils/logger.js';
import { notifyDepartureInventory } from './inventory-notifications.js';
import { assertCheckoutQuote } from '../../utils/checkoutQuote.js';
import crypto from 'crypto';
import { validateTravelers, type TravelerDetails } from './traveler-details.js';
import { protectedHoldIds, bookableHoldWhere, SEATS_UNAVAILABLE_MESSAGE } from './seat-inventory.js';
import { bookingPaymentSummary } from '../bookings/booking-payment.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { TourPaymentService } from './tour-payment.service.js';
import { SeatHoldService } from './seat-hold.service.js';
import { ToursService } from './tours.service.js';
import {
  genBookingReference,
  genBookingId,
  genTicketId,
  genOrderId,
  gen16DigitOrderReference,
  genTicketCode,
  genUserId,
  genUniqueReference,
} from '../../utils/ids.js';
import { env } from '../../config/env.js';
import { assertUserCannotBookOwnBusinessInventory } from '../../shared/auth/rbac.service.js';
import { redisManager } from '../../utils/redisManager.js';
import { DEPARTURE_STATUSES as D, TOUR_STATUSES as T, BOOKING_STATUSES as B, CHECKOUT_STATES as C, GATEWAY_ORDER_STATES as O, normalizeRole, hasFullAdminAccess, isOperableHostStatus } from '../../utils/roles.js';
import { getPlatformCommissionRate, resolveAgencyCommissionRate } from '../agency/agency-commission.js';
import { PlatformSettingsService } from '../admin/platformSettings.service.js';
import { cashfreePgEnvironment } from '../../integrations/cashfree/environment.js';

export interface AttendeeInput {
  name: string;
  email?: string;
  phone?: string;
}

export interface ManualDepartureBookingParams {
  booking_source?: 'MANUAL' | 'EXTERNAL' | 'MYGROUPTRIP';
  sales_channel?: 'WHATSAPP' | 'PHONE' | 'WALK_IN' | 'INSTAGRAM' | 'PARTNER' | 'OTHER';
  passenger_name: string;
  passenger_phone: string;
  passenger_email?: string;
  passenger_notes?: string;
  seats: number;
  seat_numbers?: string[];
  unit_price?: number;
  total_amount?: number;
  amount_received?: number;
  payment_status?: 'paid' | 'partially_paid' | 'pending';
  payment_method?: 'UPI' | 'CASH' | 'BANK_TRANSFER' | 'CARD' | 'OTHER';
  transaction_ref?: string;
}

export class TourBookingService {
  /**
   * Initialize a commercial tour checkout session.
   * Ensures atomic seat hold, creates Booking (PENDING_PAYMENT), BookingItem, and Razorpay Gateway Order.
   */
  /** Serialize one user's checkout for one departure, including gateway order creation. */
  static async createCheckoutSession(departureId: string, userId: string, seatsCount = 1, holdId?: string, expectedTotalPaise?: unknown, travelers?: unknown) {
    if (!Number.isSafeInteger(seatsCount) || seatsCount < 1 || seatsCount > 20) {
      throw httpError(400, 'Seats count must be an integer between 1 and 20');
    }
    const validated = validateTravelers(travelers, seatsCount);
    const runInTransaction = async (tx: any) => {
      if (typeof tx?.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`tour-checkout:${userId}:${departureId}`}))`;
      }
      return this.createCheckoutInTransaction(tx, departureId, userId, seatsCount, holdId, expectedTotalPaise, validated);
    };

    const result = await prisma.$transaction(runInTransaction, { timeout: 45000 });
    await notifyDepartureInventory(departureId);
    return result;
  }

  private static async createCheckoutInTransaction(db: any,
    departureId: string,
    userId: string,
    seatsCount: number = 1,
    holdId?: string,
    expectedTotalPaise?: unknown,
    travelers?: TravelerDetails[]
  ) {
    if (!Number.isSafeInteger(seatsCount) || seatsCount < 1 || seatsCount > 20) {
      throw httpError(400, 'Seats count must be an integer between 1 and 20');
    }
    const paymentProvider = TourPaymentService.activeProvider();
    TourPaymentService.assertConfigured(paymentProvider);

    await db.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${departureId} FOR UPDATE`;

    // 1. Fetch Departure and Tour to check permissions before holding seats or generating order
    const departure = await db.departure.findUnique({
      where: { departure_id: departureId },
      include: {
        tour: {
          include: {
            host: {
              select: {
                host_id: true,
                user_id: true,
                display_name: true,
                logo_url: true,
                status: true,
              },
            },
          },
        },
      },
    });

    if (!departure) {
      throw httpError(404, 'Departure not found');
    }
    const depEffectiveEnd = departure.end_date
      ? new Date(new Date(departure.end_date).getTime() + 24 * 60 * 60 * 1000)
      : new Date(new Date(departure.start_date).getTime() + 24 * 60 * 60 * 1000);
    if (![D.OPEN, D.SOLD_OUT].includes(normalizeRole(departure.status) as any) || normalizeRole(departure.tour.status) !== T.PUBLISHED || depEffectiveEnd <= new Date()) {
      throw httpError(400, 'Departure is not open for booking');
    }
    // Same rule discovery uses for online_booking_enabled: global flag on and the agency verified.
    if (!env.PACKAGE_ONLINE_BOOKING_ENABLED || !isOperableHostStatus(departure.tour.host?.status)) {
      throw httpError(403, 'Online booking is not available for this departure');
    }

    // Authorization: Prevent booking of own business departure
    await assertUserCannotBookOwnBusinessInventory(userId, {
      hostId: departure.tour?.host_id,
      ownerUserId: departure.tour?.host?.user_id,
      resourceType: 'departure',
    });

    const gstRules = await PlatformSettingsService.getGstSettings();
    const unitPricePaise = departure.price_paise;
    let totalPricePaise = unitPricePaise * BigInt(seatsCount);
    if (gstRules.show_gst_to_user && gstRules.gst_invoice_mode === 'EXCLUSIVE' && gstRules.gst_rate > 0) {
      // B24: round half-up to the nearest paisa (was truncating, which disagreed with the
      // checkout page's Math.round and could fail the quote check by 1 paisa).
      const gstPaise = (totalPricePaise * BigInt(Math.round(gstRules.gst_rate * 100)) + 5000n) / 10000n;
      totalPricePaise = totalPricePaise + gstPaise;
    }
    const amountInPaise = Number(totalPricePaise);
    if (unitPricePaise < 0n || !Number.isSafeInteger(amountInPaise)) throw httpError(400, 'The departure price is unavailable. Contact the operator.');
    assertCheckoutQuote(expectedTotalPaise, totalPricePaise);

    // 2. Verify or Acquire Seat Hold
    let activeHoldId = holdId;
    let holdExpiresAt: Date | undefined;
    if (!activeHoldId) {
      const hold = await SeatHoldService.acquireHold(departureId, userId, seatsCount, db);
      activeHoldId = hold.hold_id;
      holdExpiresAt = hold.expires_at;
    } else {
      const hold = await db.seatHold.findFirst({ where: { hold_id: activeHoldId, user_id: userId } });
      if (!hold || (hold.expires_at && hold.expires_at <= new Date()) || hold.is_expired) {
        throw httpError(400, 'Seat hold has expired. Please re-select your seats.');
      }
      if (hold.departure_id !== departureId || hold.seats_count !== seatsCount) {
        throw httpError(400, 'Seat hold does not match the departure and seat count');
      }
      const existingBookingWithHold = await db.booking.findFirst({ where: { seat_hold_id: activeHoldId } });
      if (existingBookingWithHold) {
        throw httpError(409, 'These seats already belong to a booking. Please check My Bookings.');
      }
      const protectedIds = await protectedHoldIds(db, departureId);
      const otherHolds = await db.seatHold.aggregate({
        where: { ...bookableHoldWhere(departureId, protectedIds), hold_id: { not: activeHoldId } },
        _sum: { seats_count: true },
      });
      const otherHeldCount = otherHolds._sum.seats_count ?? 0;
      if (departure.booked_seats + seatsCount + otherHeldCount > departure.total_seats) {
        throw httpError(409, SEATS_UNAVAILABLE_MESSAGE);
      }
      holdExpiresAt = hold.expires_at;
    }

    // 3. Generate unique canonical booking reference (e.g. B482719368052)
    const bookingReference = await genUniqueReference('B', async (candidate) => {
      const existing = await db.booking.findUnique({
        where: { booking_reference: candidate },
        select: { booking_id: true },
      });
      return !!existing;
    });

    const isFree = amountInPaise === 0;

    // 4. Create Booking & BookingItem in database
    const booking = await db.booking.create({
      data: {
        user_id: userId,
        booking_reference: bookingReference,
        status: isFree ? B.CONFIRMED : B.PENDING_PAYMENT,
        travelers,
        checkout_expires_at: isFree ? null : holdExpiresAt,
        total_price_paise: totalPricePaise,
        currency: 'INR',
        seat_hold_id: isFree ? null : activeHoldId,
        payment_provider: isFree ? 'free' : paymentProvider,
        provider_order_id: isFree ? `free_${bookingReference}` : null,
        provider_payment_id: isFree ? `free_pay_${bookingReference}` : null,
        paid_at: isFree ? new Date() : null,
        settlement_route: !isFree && paymentProvider === 'cashfree' && env.CASHFREE_PAYOUTS_ROUTE_CONFIRMED === 'true' ? 'CASHFREE_PAYOUTS' : null,
        payment_environment: !isFree && paymentProvider === 'cashfree' ? env.CASHFREE_ENVIRONMENT.toUpperCase() : null,
        items: {
          create: {
            departure_id: departureId,
            quantity: seatsCount,
            unit_price_paise: unitPricePaise,
            total_price_paise: totalPricePaise,
          },
        },
      },
      include: {
        items: true,
      },
    });

    if (isFree) {
      if (typeof db.seatHold?.deleteMany === 'function') {
        await db.seatHold.deleteMany({
          where: { hold_id: activeHoldId, departure_id: departureId, user_id: userId },
        });
      }
      if (typeof db.departure?.update === 'function') {
        const updatedBookedSeats = departure.booked_seats + seatsCount;
        const isSoldOut = updatedBookedSeats >= departure.total_seats;
        await db.departure.update({
          where: { departure_id: departureId },
          data: {
            booked_seats: updatedBookedSeats,
            status: isSoldOut ? D.SOLD_OUT : departure.status,
          },
        });
      }

      const tickets = [];
      for (let i = 0; i < seatsCount; i++) {
        const traveler = travelers?.[i];
        const attendeeName = traveler?.name || (i === 0 ? departure.tour?.host?.display_name || 'Traveler' : `Guest ${i + 1}`);
        const attendeeEmail = traveler?.email || null;
        const qrHash = crypto
          .createHash('sha256')
          .update(`TICKET:${booking.booking_id}:${departureId}:${i}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`)
          .digest('hex');

        tickets.push({
          ticket_id: `tkt_${crypto.randomBytes(8).toString('hex')}`,
          booking_id: booking.booking_id,
          attendee_name: attendeeName,
          attendee_email: attendeeEmail,
          qr_code_hash: qrHash,
          checked_in: false,
        });
      }
      if (typeof db.tourTicket?.createMany === 'function') {
        await db.tourTicket.createMany({ data: tickets });
      }

      return {
        state: C.CONFIRMED,
        status: 'CONFIRMED',
        verified: true,
        is_free: true,
        travelers,
        booking_id: booking.booking_id,
        booking_reference: booking.booking_reference,
        hold_id: activeHoldId,
        departure_id: departureId,
        tour_title: departure.tour.title,
        start_date: departure.start_date,
        end_date: departure.end_date,
        seats_confirmed: seatsCount,
        seats_count: seatsCount,
        total_price_paise: '0',
        total_price_inr: 0,
        currency: 'INR',
        tickets,
      };
    }

    // 5. Create Payment Gateway Order
    let gatewayOrder;
    try {
      const customer = paymentProvider === 'cashfree'
        ? await db.user.findUnique({ where: { user_id: userId }, select: { name: true, email: true, phone: true } })
        : null;
      const gatewayExpiry = holdExpiresAt
        ? new Date(Math.max(holdExpiresAt.getTime(), Date.now() + 20 * 60 * 1000)).toISOString()
        : undefined;
      gatewayOrder = await TourPaymentService.createOrder(
        booking.booking_id,
        amountInPaise,
        'INR',
        paymentProvider,
        customer
          ? { id: userId, name: customer.name || undefined, email: customer.email || undefined, phone: customer.phone || undefined }
          : undefined,
        gatewayExpiry
      );
      await db.booking.update({
        where: { booking_id: booking.booking_id },
        data: { provider_order_id: gatewayOrder.providerOrderId },
      });
    } catch (err) {
      await db.booking.update({ where: { booking_id: booking.booking_id }, data: { status: 'CANCELLED' } });
      await db.seatHold.deleteMany({ where: { hold_id: activeHoldId, user_id: userId } });
      throw err;
    }

    const orderId = gatewayOrder.providerOrderId;
    const gatewayFields = paymentProvider === 'cashfree'
      ? {
        payment_session_id: gatewayOrder.paymentSessionId,
        cashfree_env: cashfreePgEnvironment(),
        expires_at: holdExpiresAt?.toISOString() ?? null,
      }
      : { razorpay_order_id: orderId, key_id: env.RAZORPAY_KEY_ID };

    return {
      state: C.READY,
      retry_allowed: true,
      travelers,
      booking_id: booking.booking_id,
      booking_reference: booking.booking_reference,
      hold_id: activeHoldId,
      departure_id: departureId,
      tour_title: departure.tour.title,
      start_date: departure.start_date,
      end_date: departure.end_date,
      seats_count: seatsCount,
      total_price_paise: totalPricePaise.toString(),
      total_price_inr: amountInPaise / 100,
      currency: 'INR',
      payment_provider: paymentProvider,
      provider_order_id: orderId,
      ...gatewayFields,
    };
  }

  /**
   * Idempotent payment verification & atomic booking fulfillment.
   */
  static async verifyBookingPayment(
    bookingId: string,
    userId: string,
    paymentDetails: {
      razorpay_order_id?: string;
      razorpay_payment_id?: string;
      razorpay_signature?: string;
      attendees?: AttendeeInput[];
    }
  ) {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, attendees } = paymentDetails || {};

    // No Razorpay proof: only a Cashfree booking can be confirmed, from Cashfree's own order state.
    if (!razorpay_order_id && !razorpay_payment_id && razorpay_signature === undefined) {
      const booking = await prisma.booking.findFirst({ where: { booking_id: bookingId, user_id: userId } });
      if (!booking) throw httpError(404, 'Booking not found or access denied');
      if (booking.payment_provider !== 'cashfree' || !booking.provider_order_id) {
        throw httpError(400, 'razorpay_order_id and razorpay_payment_id are required');
      }
      return this.fulfillCapturedPayment(bookingId, userId, booking.provider_order_id, null, attendees);
    }

    if (!razorpay_order_id || !razorpay_payment_id) {
      throw httpError(400, 'razorpay_order_id and razorpay_payment_id are required');
    }
    TourPaymentService.verifySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature as string);
    return this.fulfillCapturedPayment(bookingId, userId, razorpay_order_id, razorpay_payment_id, attendees);
  }

  static async fulfillFromWebhook(orderId: string, paymentId: string | undefined) {
    const booking = await prisma.booking.findUnique({ where: { provider_order_id: orderId } });
    if (!booking) throw httpError(404, 'Tour payment order not found');
    // Cashfree bookings ignore the webhook's payment id and re-read it from Cashfree.
    const claimedPaymentId = booking.payment_provider === 'cashfree' ? null : paymentId;
    if (booking.payment_provider !== 'cashfree' && !claimedPaymentId) {
      throw httpError(400, 'Payment id is required');
    }
    return this.fulfillCapturedPayment(booking.booking_id, booking.user_id, orderId, claimedPaymentId ?? null);
  }

  /**
   * `claimedPaymentId` is the Razorpay payment id already signature-checked by the caller, or null for
   * Cashfree, whose payment id is taken from Cashfree after it confirms the order is paid.
   */
  private static async fulfillCapturedPayment(
    bookingId: string, userId: string, razorpay_order_id: string, claimedPaymentId: string | null, attendees?: AttendeeInput[]
  ) {

    // 1. Fetch Booking and verify ownership
    const booking = await prisma.booking.findFirst({
      where: { booking_id: bookingId, user_id: userId },
      include: {
        items: {
          include: {
            departure: {
              include: { tour: { include: { host: true } } },
            },
          },
        },
        user: true,
      },
    });

    if (!booking) {
      throw httpError(404, 'Booking not found or access denied');
    }
    if (!booking.provider_order_id || booking.provider_order_id !== razorpay_order_id) {
      throw httpError(400, 'Payment order does not belong to this booking');
    }
    if (booking.status !== 'PENDING_PAYMENT' && booking.status !== 'CONFIRMED') {
      throw httpError(409, 'Booking is not payable');
    }
    const isCashfree = booking.payment_provider === 'cashfree';
    if (isCashfree !== (claimedPaymentId === null)) {
      throw httpError(400, 'Payment gateway does not match this booking');
    }
    if (claimedPaymentId && booking.provider_payment_id && booking.provider_payment_id !== claimedPaymentId) {
      throw httpError(409, 'Booking has already been paid with a different payment');
    }

    // Authorization: Prevent payment fulfillment bypass for own inventory
    const departure = booking.items?.[0]?.departure;
    if (departure?.tour) {
      await assertUserCannotBookOwnBusinessInventory(userId, {
        hostId: departure.tour.host_id,
        ownerUserId: departure.tour.host?.user_id,
        resourceType: 'departure',
      });
    }

    // 2. Idempotency Check: if already confirmed, return existing confirmation
    if (booking.status === 'CONFIRMED') {
      const tickets = await prisma.tourTicket.findMany({
        where: { booking_id: bookingId },
      });
      return {
        verified: true,
        idempotent: true,
        booking_id: booking.booking_id,
        booking_reference: booking.booking_reference,
        status: 'CONFIRMED',
        tickets,
        message: 'Payment already verified and tickets confirmed.',
      };
    }

    let paymentId: string;
    if (isCashfree) {
      paymentId = await TourPaymentService.requireCashfreePaid(razorpay_order_id, booking.total_price_paise, booking.currency);
      if (booking.provider_payment_id && booking.provider_payment_id !== paymentId) {
        throw httpError(409, 'Booking has already been paid with a different payment');
      }
    } else {
      paymentId = claimedPaymentId as string;
      await TourPaymentService.requireCapturedPayment(paymentId, razorpay_order_id, booking.total_price_paise, booking.currency);
    }

    const bookingItem = booking.items[0];
    if (!bookingItem || booking.items.length !== 1 || !bookingItem.departure_id) {
      throw httpError(400, 'Invalid booking items configuration');
    }

    const departureId = bookingItem.departure_id;
    const seatsToConfirm = bookingItem.quantity;
    const commissionRate = resolveAgencyCommissionRate(
      bookingItem.departure?.tour?.host?.commission_rate_override,
      await getPlatformCommissionRate()
    );

    // 4. Atomic Fulfillment Transaction
    const persistedTravelers = booking.travelers ? validateTravelers(booking.travelers, seatsToConfirm) : null;
    const { confirmedBooking, generatedTickets, idempotent } = await prisma.$transaction(async (tx) => {
      // Lock booking before reading status; serialize retries as well as inventory.
      await tx.$queryRaw`SELECT booking_id FROM bookings WHERE booking_id = ${bookingId} FOR UPDATE`;
      const currentBooking = await tx.booking.findUnique({
        where: { booking_id: bookingId },
      });

      if (!currentBooking) {
        throw httpError(404, 'Booking not found');
      }

      if (currentBooking.status === 'CONFIRMED') {
        if (currentBooking.provider_payment_id !== paymentId) throw httpError(409, 'Booking already paid');
        return { confirmedBooking: currentBooking, generatedTickets: await tx.tourTicket.findMany({ where: { booking_id: bookingId } }), idempotent: true };
      }
      if (currentBooking.status !== 'PENDING_PAYMENT') throw httpError(409, 'Booking is not payable');
      if (await tx.paymentTransaction.findUnique({ where: { payment_id: paymentId } })) {
        throw httpError(409, 'Payment has already been used');
      }

      // Acquire pessimistic lock on Departure row
      await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${departureId} FOR UPDATE`;

      // Re-fetch departure inside transaction
      const departure = await tx.departure.findUnique({
        where: { departure_id: departureId },
      });

      if (!departure) {
        throw httpError(404, 'Departure not found');
      }
      const depEffectiveEnd = departure.end_date
        ? new Date(new Date(departure.end_date).getTime() + 24 * 60 * 60 * 1000)
        : new Date(new Date(departure.start_date).getTime() + 24 * 60 * 60 * 1000);
      if (!([D.OPEN, D.SOLD_OUT] as string[]).includes(normalizeRole(departure.status)) || depEffectiveEnd <= new Date()) {
        throw httpError(409, 'Departure is closed. Payment requires reconciliation.');
      }
      const protectedIds = await protectedHoldIds(tx, departureId);
      const otherHolds = await tx.seatHold.aggregate({
        where: {
          ...bookableHoldWhere(departureId, protectedIds),
          ...(booking.seat_hold_id ? { hold_id: { not: booking.seat_hold_id } } : {})
        },
        _sum: { seats_count: true },
      });

      // Check capacity
      if (departure.booked_seats + seatsToConfirm + (otherHolds._sum.seats_count || 0) > departure.total_seats) {
        throw httpError(400, 'Departure capacity exceeded. Please contact support.');
      }

      const updatedBookedSeats = departure.booked_seats + seatsToConfirm;
      const isSoldOut = updatedBookedSeats >= departure.total_seats;

      // Update departure seats and status
      await tx.departure.update({
        where: { departure_id: departureId },
        data: {
          booked_seats: updatedBookedSeats,
          status: isSoldOut ? D.SOLD_OUT : normalizeRole(departure.status),
        },
      });

      // Update Booking status, fixing the commission at today's rate
      const commissionPaise = BigInt(Math.round((Number(booking.total_price_paise) * commissionRate) / 100));
      const updatedBooking = await tx.booking.update({
        where: { booking_id: bookingId },
        data: {
          status: 'CONFIRMED',
          provider_payment_id: paymentId,
          paid_at: new Date(),
          settlement_route: booking.settlement_route,
          payment_environment: booking.payment_environment,
          commission_rate: commissionRate,
          commission_amount_paise: commissionPaise,
          net_amount_paise: booking.total_price_paise - commissionPaise,
        },
      });

      // Only consume this booking's hold; other bookings retain their reservations.
      await tx.seatHold.deleteMany({
        where: {
          hold_id: booking.seat_hold_id || '__no_hold__',
          departure_id: departureId,
          user_id: userId,
        },
      });

      // Record PaymentTransaction
      await tx.paymentTransaction.create({
        data: {
          order_id: razorpay_order_id,
          payment_id: paymentId,
          amount: Number(booking.total_price_paise) / 100,
          currency: booking.currency,
          status: 'success',
        },
      });

      // Generate secure QR tickets for attendees
      const tickets = [];
      for (let i = 0; i < seatsToConfirm; i++) {
        const attendee = persistedTravelers?.[i] || (attendees && attendees[i] ? attendees[i] : null);
        const attendeeName = attendee?.name || (i === 0 ? booking.user.name : `Guest ${i + 1}`);
        const attendeeEmail = attendee?.email || (i === 0 ? booking.user.email : null);

        const qrHash = crypto
          .createHash('sha256')
          .update(`TICKET:${booking.booking_id}:${departureId}:${i}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`)
          .digest('hex');

        tickets.push({
          ticket_id: `tkt_${crypto.randomBytes(8).toString('hex')}`,
          booking_id: bookingId,
          attendee_name: attendeeName,
          attendee_email: attendeeEmail,
          qr_code_hash: qrHash,
          checked_in: false,
        });
      }

      await tx.tourTicket.createMany({ data: tickets });
      return { confirmedBooking: updatedBooking, generatedTickets: tickets, idempotent: false };
    });

    await notifyDepartureInventory(departureId);
    return {
      verified: true,
      idempotent,
      booking_id: confirmedBooking.booking_id,
      booking_reference: confirmedBooking.booking_reference,
      status: 'CONFIRMED',
      departure_id: departureId,
      seats_confirmed: seatsToConfirm,
      tickets: generatedTickets,
      message: 'Booking confirmed successfully!',
    };
  }

  static async recoverDepartureCheckout(departureId: string, userId: string) {
    const booking = await prisma.booking.findFirst({
      where: {
        user_id: userId, status: B.PENDING_PAYMENT,
        items: { some: { departure_id: departureId } }
      }, orderBy: { created_at: 'desc' }, select: { booking_id: true }
    });
    return booking ? this.recoverCheckout(booking.booking_id, userId) : { state: C.NONE, retry_allowed: false };
  }

  static async recoverCheckout(bookingId: string, userId: string): Promise<any> {
    const booking = await prisma.booking.findFirst({ where: { booking_id: bookingId, user_id: userId }, include: { items: true, tickets: true } });
    if (!booking) throw httpError(404, 'Booking not found or access denied. Please check My Bookings.');
    const createdAtMs = booking.created_at ? new Date(booking.created_at).getTime() : Date.now();
    const expiresAtDate = booking.checkout_expires_at ? new Date(booking.checkout_expires_at) : new Date(createdAtMs + 600000);
    const base = {
      booking_id: booking.booking_id,
      booking_reference: booking.booking_reference,
      travelers: booking.travelers,
      seats_count: Array.isArray(booking.items) ? booking.items.reduce((n: number, item: any) => n + (item?.quantity || 0), 0) : 0,
      total_price_paise: booking.total_price_paise ? booking.total_price_paise.toString() : '0',
      expires_at: expiresAtDate.toISOString(),
      retry_allowed: false,
      payment_provider: booking.payment_provider,
      provider_order_id: booking.provider_order_id,
    };
    if (normalizeRole(booking.status) === B.CONFIRMED) {
      const summary = bookingPaymentSummary(booking);
      return summary.can_view_ticket ? {
        ...base, state: C.CONFIRMED, booking: {
          ...this.withoutOperatorFinance(booking), ...summary,
          total_price_paise: base.total_price_paise, total_price_inr: Number(booking.total_price_paise) / 100
        }
      } : { ...base, state: C.RECONCILIATION_REQUIRED };
    }
    if (normalizeRole(booking.status) !== B.PENDING_PAYMENT) return { ...base, state: C.EXPIRED };
    if (booking.payment_provider !== 'cashfree' || !booking.provider_order_id ||
      (booking.payment_environment && normalizeRole(booking.payment_environment) !== cashfreePgEnvironment())) {
      return { ...base, state: C.VERIFICATION_UNAVAILABLE };
    }
    let gateway: Awaited<ReturnType<typeof TourPaymentService.checkoutState>>;
    try { gateway = await TourPaymentService.checkoutState(booking.provider_order_id); }
    catch { return { ...base, state: C.VERIFICATION_UNAVAILABLE }; }
    if (!Number.isSafeInteger(gateway.amountInPaise) || BigInt(gateway.amountInPaise) !== booking.total_price_paise || gateway.currency !== booking.currency) {
      return { ...base, state: C.VERIFICATION_UNAVAILABLE };
    }
    if (gateway.orderStatus === O.PAID) {
      try {
        const verified = await this.verifyBookingPayment(bookingId, userId, {});
        return { ...base, state: C.CONFIRMED, ...verified };
      } catch { return { ...base, state: C.RECONCILIATION_REQUIRED }; }
    }
    if (gateway.processing) return { ...base, state: C.PROCESSING };
    if ([O.EXPIRED, O.TERMINATED].includes(gateway.orderStatus as any)) {
      const departureIds = (booking.items || []).map((it: any) => it?.departure_id).filter(Boolean);
      const expired = await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT booking_id FROM bookings WHERE booking_id = ${bookingId} FOR UPDATE`;
        for (const id of [...departureIds].sort()) {
          await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${id} FOR UPDATE`;
        }
        const claimed = await tx.booking.updateMany({ where: { booking_id: bookingId, user_id: userId, status: B.PENDING_PAYMENT, paid_at: null }, data: { status: B.EXPIRED } });
        if (claimed.count && booking.seat_hold_id) await tx.seatHold.deleteMany({ where: { hold_id: booking.seat_hold_id, user_id: userId } });
        for (const depId of departureIds) {
          const dep = await tx.departure.findUnique({ where: { departure_id: depId } });
          if (dep && normalizeRole(dep.status) === D.SOLD_OUT && dep.booked_seats < dep.total_seats) {
            await tx.departure.update({
              where: { departure_id: depId },
              data: { status: D.OPEN },
            });
          }
        }
        return claimed.count;
      });
      if (expired) await Promise.all(departureIds.map((id: string) => notifyDepartureInventory(id)));
      return expired ? { ...base, state: C.EXPIRED } : this.recoverCheckout(bookingId, userId);
    }
    if (gateway.orderStatus !== O.ACTIVE) return { ...base, state: C.VERIFICATION_UNAVAILABLE };
    if (new Date(base.expires_at) <= new Date()) return { ...base, state: C.PROCESSING };
    // A resumable payment must still own its inventory, even if discovery reports SOLD_OUT.
    const inventoryValid = await prisma.$transaction(async tx => {
      const item = booking.items[0];
      if (!item?.departure_id || booking.items.length !== 1 || !booking.seat_hold_id) return false;
      await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${item.departure_id} FOR UPDATE`;
      const departure = await tx.departure.findUnique({ where: { departure_id: item.departure_id } });
      const hold = await tx.seatHold.findFirst({
        where: {
          hold_id: booking.seat_hold_id, user_id: userId,
          departure_id: item.departure_id, seats_count: item.quantity
        }
      });
      if (!departure || !hold || ![D.OPEN, D.SOLD_OUT].includes(normalizeRole(departure.status) as any)) return false;
      const protectedIds = await protectedHoldIds(tx, item.departure_id);
      const others = await tx.seatHold.aggregate({
        where: {
          ...bookableHoldWhere(item.departure_id, protectedIds), hold_id: { not: booking.seat_hold_id },
        }, _sum: { seats_count: true }
      });
      return departure.booked_seats + item.quantity + (others._sum.seats_count || 0) <= departure.total_seats;
    });
    if (!inventoryValid) return { ...base, state: C.RECONCILIATION_REQUIRED };
    const session = gateway.paymentSessionId || booking.payment_session_id;
    if (!session) return { ...base, state: C.VERIFICATION_UNAVAILABLE };
    return {
      ...base, state: gateway.failed ? C.FAILED : gateway.cancelled ? C.CANCELLED : C.READY,
      retry_allowed: true, payment_session_id: session, cashfree_env: cashfreePgEnvironment()
    };
  }

  /**
   * Atomically cancels a pending checkout session and frees any held seats.
   */
  static async cancelPendingCheckout(bookingId: string, userId: string): Promise<any> {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT booking_id FROM bookings WHERE booking_id = ${bookingId} FOR UPDATE`;
      const booking = await tx.booking.findFirst({
        where: { booking_id: bookingId, user_id: userId },
        include: { items: true },
      });

      if (!booking) {
        throw httpError(404, 'Booking not found or access denied');
      }

      if (normalizeRole(booking.status) === B.CONFIRMED) {
        throw httpError(400, 'Cannot cancel a confirmed booking through this endpoint');
      }

      if (normalizeRole(booking.status) === B.CANCELLED || normalizeRole(booking.status) === B.EXPIRED) {
        return { success: true, message: 'Checkout already cancelled', status: booking.status };
      }

      if (!booking.seat_hold_id && !booking.provider_order_id) {
        throw httpError(400, 'This is an operator-managed reservation. Please contact the operator to cancel it.');
      }
      const lockedDepartureIds = [...new Set(booking.items.map(item => item.departure_id))].sort();
      for (const id of lockedDepartureIds) {
        await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${id} FOR UPDATE`;
      }
      if (booking.seat_hold_id) {
        await tx.seatHold.deleteMany({
          where: { hold_id: booking.seat_hold_id, user_id: userId },
        });
      }

      const departureIds = (booking.items || [])
        .map((item: any) => item?.departure_id)
        .filter(Boolean);

      if (departureIds.length > 0) {
        for (const depId of departureIds) {
          const dep = await tx.departure.findUnique({ where: { departure_id: depId } });
          if (dep && normalizeRole(dep.status) === D.SOLD_OUT && dep.booked_seats < dep.total_seats) {
            await tx.departure.update({
              where: { departure_id: depId },
              data: { status: D.OPEN },
            });
          }
        }
      }

      await tx.booking.update({
        where: { booking_id: bookingId },
        data: {
          status: B.CANCELLED,
          seat_hold_id: null,
        },
      });

      return {
        success: true,
        message: 'Checkout cancelled and seats released successfully',
        booking_id: bookingId,
        departure_ids: departureIds,
      };
    }).then(async (result) => {
      await Promise.all((result.departure_ids || []).map((id: string) => notifyDepartureInventory(id)));
      return result;
    });
  }

  /**
   * Atomically cancels any active pending checkouts for a given departure and user, freeing all held seats.
   */
  static async cancelDeparturePendingCheckout(departureId: string, userId: string): Promise<any> {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT b.booking_id FROM bookings b JOIN booking_items i ON i.booking_id = b.booking_id WHERE i.departure_id = ${departureId} AND b.user_id = ${userId} ORDER BY b.booking_id FOR UPDATE OF b`;
      await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${departureId} FOR UPDATE`;
      const bookings = await tx.booking.findMany({
        where: {
          user_id: userId,
          status: B.PENDING_PAYMENT,
          OR: [{ seat_hold_id: { not: null } }, { provider_order_id: { not: null } }],
          items: { some: { departure_id: departureId } },
        },
        include: { items: true },
      });

      const holdIds: string[] = [];
      const bookingIds: string[] = [];

      for (const b of bookings) {
        bookingIds.push(b.booking_id);
        if (b.seat_hold_id) holdIds.push(b.seat_hold_id);
      }

      if (holdIds.length > 0) {
        await tx.seatHold.deleteMany({
          where: {
            hold_id: { in: holdIds },
            user_id: userId,
          },
        });
      }

      if (bookingIds.length > 0) {
        await tx.booking.updateMany({
          where: { booking_id: { in: bookingIds }, user_id: userId, status: B.PENDING_PAYMENT },
          data: { status: B.CANCELLED, seat_hold_id: null },
        });
      }

      // Also release this user's unbound holds, without releasing another pending order's seats.
      await tx.seatHold.deleteMany({ where: {
        departure_id: departureId, user_id: userId,
        hold_id: { notIn: await protectedHoldIds(tx, departureId) },
      } });

      const dep = await tx.departure.findUnique({ where: { departure_id: departureId } });
      if (dep && normalizeRole(dep.status) === D.SOLD_OUT && dep.booked_seats < dep.total_seats) {
        await tx.departure.update({
          where: { departure_id: departureId },
          data: { status: D.OPEN },
        });
      }

      return {
        success: true,
        message: 'Departure checkout cancelled and held seats released',
        departure_id: departureId,
        cancelled_bookings_count: bookingIds.length,
      };
    }).then(async (result) => {
      await notifyDepartureInventory(departureId);
      return result;
    });
  }

  static async reconcileExpiredCheckouts() {
    try {
      if (!prisma || !prisma.booking || typeof prisma.booking.findMany !== 'function') return 0;
      const pending = await prisma.booking.findMany({
        where: {
          status: B.PENDING_PAYMENT, payment_provider: 'cashfree',
          OR: [{ checkout_expires_at: { lte: new Date() } }, { checkout_expires_at: null, created_at: { lte: new Date(Date.now() - 600000) } }]
        },
        orderBy: { created_at: 'asc' }, take: 50, select: { booking_id: true, user_id: true }
      });
      if (!Array.isArray(pending)) return 0;
      // B22: one bad booking must not stop the rest of the batch, and failures must be visible.
      let failed = 0;
      for (const booking of pending) {
        try {
          await this.recoverCheckout(booking.booking_id, booking.user_id);
        } catch (err) {
          failed += 1;
          logger.error({ err, bookingId: booking.booking_id }, 'Checkout reconciliation failed for booking');
        }
      }
      if (failed) logger.warn({ failed, total: pending.length }, 'Checkout reconciliation finished with failures');
      return pending.length - failed;
    } catch (err: any) {
      if (
        err?.name === 'PrismaClientInitializationError' ||
        err?.message?.includes('checkout_expires_at') ||
        err?.code === 'P2021' ||
        err?.code === 'P2022'
      ) {
        // Schema not migrated yet / DB not reachable at boot: expected, stay quiet.
        logger.debug({ code: err?.code }, 'Checkout reconciliation skipped');
        return 0;
      }
      logger.error({ err }, 'Checkout reconciliation run failed');
      return 0;
    }
  }

  static sanitizeDeparture(dep: any) {
    if (!dep) return dep;
    return {
      ...dep,
      price_paise: dep.price_paise != null ? dep.price_paise.toString() : '0',
      price_inr: dep.price_paise != null ? Number(dep.price_paise) / 100 : 0,
    };
  }

  static sanitizeBookingItem(item: any) {
    if (!item) return item;
    return {
      ...item,
      unit_price_paise: item.unit_price_paise != null ? item.unit_price_paise.toString() : '0',
      total_price_paise: item.total_price_paise != null ? item.total_price_paise.toString() : '0',
      unit_price_inr: item.unit_price_paise != null ? Number(item.unit_price_paise) / 100 : 0,
      total_price_inr: item.total_price_paise != null ? Number(item.total_price_paise) / 100 : 0,
      departure: item.departure ? TourBookingService.sanitizeDeparture(item.departure) : item.departure,
    };
  }

  /**
   * Get booking details
   */
  static async getBookingDetails(bookingId: string, userId: string) {
    const booking = await prisma.booking.findFirst({
      where: {
        booking_id: bookingId,
        user_id: userId,
      },
      include: {
        items: {
          include: {
            departure: {
              include: {
                tour: {
                  include: {
                    host: {
                      select: {
                        host_id: true,
                        display_name: true,
                        legal_business_name: true,
                        logo_url: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!booking) {
      throw httpError(404, 'Booking not found or access denied');
    }

    return {
      ...TourBookingService.withoutOperatorFinance(booking),
      ...bookingPaymentSummary(booking),
      total_price_paise: booking.total_price_paise.toString(),
      total_price_inr: Number(booking.total_price_paise) / 100,
      items: booking.items.map(TourBookingService.sanitizeBookingItem),
    };
  }

  /** Commission and the operator's net are between the platform and the agency, not the traveller. */
  static withoutOperatorFinance<T extends Record<string, any>>(booking: T) {
    const { commission_rate: _rate, commission_amount_paise: _commission, net_amount_paise: _net, ...rest } = booking;
    return rest;
  }

  static operatorFinanceFields(b: {
    total_price_paise: bigint;
    status: string;
    provider_order_id?: string | null;
    payment_provider?: string | null;
    provider_payment_id?: string | null;
    paid_at?: Date | null;
    commission_rate?: number | null;
    commission_amount_paise?: bigint | null;
    net_amount_paise?: bigint | null;
  }) {
    const hasSnapshot = b.commission_amount_paise != null && b.net_amount_paise != null;
    // Manual/offline bookings never went through a gateway; their payment is tracked by the operator.
    const isOnline = b.provider_order_id != null;
    return {
      is_online_payment: isOnline,
      ...bookingPaymentSummary(b),
      // Legacy online tour bookings predate the column and were all Razorpay.
      payment_provider: b.payment_provider ?? (isOnline ? 'razorpay' : null),
      payment_reference: b.provider_payment_id ?? null,
      paid_at: b.paid_at ? b.paid_at.toISOString() : null,
      // Null until payment is confirmed (and on bookings confirmed before commission was recorded).
      commission_rate: hasSnapshot ? b.commission_rate ?? null : null,
      commission_inr: hasSnapshot ? Number(b.commission_amount_paise) / 100 : null,
      net_payable_inr: hasSnapshot ? Number(b.net_amount_paise) / 100 : null,
    };
  }

  /**
   * List all bookings for a user
   */
  static async listUserBookings(userId: string) {
    const bookings = await prisma.booking.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      include: {
        items: {
          include: {
            departure: {
              include: {
                tour: {
                  select: {
                    tour_id: true,
                    title: true,
                    slug: true,
                    cover_image_url: true,
                    start_city: true,
                    destination_city: true,
                    duration_days: true,
                    duration_nights: true,
                    host: { select: { host_id: true, display_name: true, logo_url: true, status: true } },
                  },
                },
              },
            },
          },
        },
        tickets: {
          select: {
            ticket_id: true,
            qr_code_hash: true,
            checked_in: true,
          },
        },
      },
    });

    return bookings.map((b) => ({
      ...TourBookingService.withoutOperatorFinance(b),
      ...bookingPaymentSummary(b),
      tickets: bookingPaymentSummary(b).can_view_ticket ? b.tickets : [],
      total_price_paise: b.total_price_paise.toString(),
      total_price_inr: Number(b.total_price_paise) / 100,
      items: b.items.map(TourBookingService.sanitizeBookingItem),
    }));
  }

  /**
   * Operator passenger manifest for a departure
   */
  static async listDepartureManifest(departureId: string, businessId: string, userId: string) {
    await ToursService.verifyTourOperator(businessId, userId, 'BOOKING_VIEW');

    const departure = await prisma.departure.findUnique({
      where: { departure_id: departureId },
      include: { tour: true },
    });

    if (!departure || departure.tour.host_id !== businessId) {
      throw httpError(404, 'Departure not found or does not belong to your business');
    }

    const cacheKey = `cache:tours:manifest:${businessId}:${departureId}`;
    const cached = await redisManager.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        // proceed
      }
    }

    const items = await prisma.bookingItem.findMany({
      where: {
        departure_id: departureId,
        booking: { status: { in: ['CONFIRMED', 'PENDING_PAYMENT'] } },
      },
      include: {
        booking: {
          include: {
            user: {
              select: {
                user_id: true,
                name: true,
                email: true,
                phone: true,
              },
            },
            tickets: {
              select: {
                attendee_name: true,
                attendee_email: true,
              },
              take: 1,
            },
          },
        },
      },
      orderBy: { booking: { created_at: 'desc' } },
    });

    const result = {
      departure_id: departureId,
      tour_title: departure.tour.title,
      start_date: departure.start_date,
      end_date: departure.end_date,
      total_seats: departure.total_seats,
      booked_seats: departure.booked_seats,
      manifest: items.map((item) => {
        const attendeeName = item.booking.tickets?.[0]?.attendee_name;
        const resolvedName = (item.booking.user?.name && item.booking.user.name.trim())
          ? item.booking.user.name.trim()
          : (attendeeName || 'Traveler');
        const bookingRef = item.booking.booking_reference;
        const displayCode = bookingRef || item.booking.booking_id;

        return {
          booking_id: item.booking_id,
          booking_reference: item.booking.booking_reference,
          booking_code: displayCode,
          status: item.booking.status,
          booked_at: item.booking.created_at,
          quantity: item.quantity,
          total_price_inr: Number(item.total_price_paise) / 100,
          customer: {
            ...item.booking.user,
            name: resolvedName,
          },
          attendee_name: attendeeName || resolvedName,
        };
      }),
    };

    await redisManager.set(cacheKey, JSON.stringify(result), 120).catch(() => { });
    return result;
  }

  /**
   * Unified recent bookings for an operator (N+1 elimination)
   */
  static async listOperatorRecentBookings(businessId: string, userId: string, limit = 20) {
    const safeLimit = Math.min(Math.max(1, limit), 100);

    // 1. Authorization check MUST precede any cached data retrieval (prevents cross-tenant leak on warm cache)
    await ToursService.verifyTourOperator(businessId, userId, 'BOOKING_VIEW');

    const cacheKey = `cache:tours:bookings:v3:${businessId}:${safeLimit}`;
    const cached = await redisManager.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        // proceed
      }
    }

    const bookings = await prisma.booking.findMany({
      where: {
        items: {
          some: {
            departure: {
              tour: { host_id: businessId },
            },
          },
        },
        OR: [
          { status: { in: ['CONFIRMED', 'PAID'] } },
          { provider_order_id: null, status: 'PENDING_PAYMENT' }, // operator manual offline booking
        ],
      },
      orderBy: { created_at: 'desc' },
      take: safeLimit,
      include: {
        user: {
          select: {
            user_id: true,
            name: true,
            email: true,
            phone: true,
          },
        },
        tickets: {
          select: {
            attendee_name: true,
          },
          take: 1,
        },
        items: {
          where: {
            departure: {
              tour: { host_id: businessId },
            },
          },
          include: {
            departure: {
              include: {
                tour: {
                  select: {
                    tour_id: true,
                    title: true,
                    slug: true,
                    start_city: true,
                    destination_city: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    const result = bookings.map((b) => {
      const primaryItem = b.items[0];
      const tourTitle = primaryItem?.departure?.tour?.title || 'Commercial Tour';
      const travelDate = primaryItem?.departure?.start_date
        ? primaryItem.departure.start_date.toISOString()
        : b.created_at.toISOString();
      const totalPassengers = b.items.reduce((sum, item) => sum + (item.quantity || 1), 0);
      const totalInr = Number(b.total_price_paise) / 100;
      const attendeeName = b.tickets?.[0]?.attendee_name;
      const resolvedCustomerName = (b.user?.name && b.user.name.trim())
        ? b.user.name.trim()
        : (attendeeName || 'Confirmed Traveler');
      const bookingRef = b.booking_reference;
      const displayCode = bookingRef || b.booking_id;

      return {
        id: b.booking_id,
        booking_id: b.booking_id,
        booking_reference: b.booking_reference,
        booking_code: displayCode,
        customer: resolvedCustomerName,
        user: {
          ...b.user,
          name: resolvedCustomerName,
        },
        title: tourTitle,
        date: travelDate,
        passengers: totalPassengers,
        amount: totalInr,
        total_price_paise: b.total_price_paise.toString(),
        total_price_inr: totalInr,
        status: b.status,
        created_at: b.created_at.toISOString(),
        ...TourBookingService.operatorFinanceFields(b),
        items: b.items.map(TourBookingService.sanitizeBookingItem),
      };
    });

    await redisManager.set(cacheKey, JSON.stringify(result), 300).catch(() => { });
    return result;
  }

  /**
   * Create a manual / offline booking on a Canonical Tour Departure.
   * Centralizes operator authorization, pessimistic locking, seat allocation,
   * canonical Booking, BookingItem, TourTicket creation, and offline payment audit.
   */
  static async createManualDepartureBooking(
    departureId: string,
    operatorUserId: string,
    params: ManualDepartureBookingParams
  ) {
    // 1. Fetch Departure & Tour
    const departure = await prisma.departure.findUnique({
      where: { departure_id: departureId },
      include: {
        tour: {
          include: {
            host: true,
          },
        },
      },
    });

    if (!departure) {
      throw httpError(404, 'Departure not found');
    }

    // 2. Centralized Operator Authorization
    const user = await prisma.user.findUnique({ where: { user_id: operatorUserId } });
    const isSystemAdmin = hasFullAdminAccess(user);
    if (!isSystemAdmin) {
      await ToursService.verifyTourOperator(departure.tour.host_id, operatorUserId);
    }

    const seatsRequested = params.seats ?? 1;
    if (!Number.isSafeInteger(seatsRequested) || seatsRequested < 1) {
      throw httpError(400, 'Number of travelers must be a positive whole number.');
    }
    const unitPrice = params.unit_price !== undefined
      ? params.unit_price
      : (Number(departure.price_paise) / 100);
    const totalAmount = params.total_amount !== undefined
      ? params.total_amount
      : (unitPrice * seatsRequested);
    const amountReceived = params.amount_received !== undefined
      ? params.amount_received
      : (params.payment_status === 'paid' ? totalAmount : 0);
    const balanceAmount = Math.max(0, totalAmount - amountReceived);
    const cleanPhone = (params.passenger_phone || '').replace(/\D/g, '').slice(-10);
    const cleanEmail = (params.passenger_email || '').trim().toLowerCase();

    // 3. Atomic Inventory Lock & Booking Transaction
    const result = await prisma.$transaction(async (tx) => {
      // Row-level lock on the Departure row
      await tx.$queryRaw`SELECT "departure_id" FROM "departures" WHERE "departure_id" = ${departureId} FOR UPDATE`;

      const dep = await tx.departure.findUnique({
        where: { departure_id: departureId },
      });
      if (!dep) {
        throw httpError(404, 'Departure not found');
      }
      if (!([D.OPEN, D.SOLD_OUT] as string[]).includes(normalizeRole(dep.status))) {
        throw httpError(400, `Departure is ${dep.status.toLowerCase()} and cannot accept bookings`);
      }
      if (dep.end_date && new Date(dep.end_date).getTime() < Date.now() - 24 * 60 * 60 * 1000) {
        throw httpError(400, 'Departure has concluded and cannot accept new bookings');
      }

      // Check active customer holds + booked seats
      const activeHoldsAgg = await tx.seatHold.aggregate({
        where: {
          ...bookableHoldWhere(departureId, await protectedHoldIds(tx, departureId)),
        },
        _sum: { seats_count: true },
      });
      const heldSeats = activeHoldsAgg._sum?.seats_count || 0;
      const availableSeats = Math.max(0, dep.total_seats - dep.booked_seats - heldSeats);

      if (seatsRequested > availableSeats) {
        throw httpError(
          400,
          `Cannot book ${seatsRequested} seat${seatsRequested !== 1 ? 's' : ''}. Only ${availableSeats} seat${availableSeats !== 1 ? 's' : ''} available.`
        );
      }

      // Resolve Passenger User (existing user or lightweight guest)
      let targetUserId: string;
      const existingUser = await tx.user.findFirst({
        where: {
          OR: [
            cleanPhone ? { phone: { contains: cleanPhone } } : undefined,
            cleanEmail ? { email: cleanEmail } : undefined,
          ].filter(Boolean) as any,
        },
      });

      if (existingUser) {
        targetUserId = existingUser.user_id;
        if (!existingUser.name?.trim() && params.passenger_name?.trim() && typeof (tx.user as any)?.update === 'function') {
          await (tx.user as any).update({
            where: { user_id: existingUser.user_id },
            data: { name: params.passenger_name.trim() },
          });
        }
      } else {
        // Ids and placeholder emails must not embed contact data.
        const guestId = genUserId();
        const dummyEmail = cleanEmail || `${guestId}@guest.mygrouptrip.in`;
        const newGuest = await tx.user.create({
          data: {
            user_id: guestId,
            name: params.passenger_name.trim(),
            email: dummyEmail,
            phone: params.passenger_phone.trim(),
            role: 'user',
            auth_provider: 'guest',
            email_verified: false,
          },
        });
        targetUserId = newGuest.user_id;
      }

      const bookingId = genBookingId();
      const bookingReference = await genUniqueReference('B', async (candidate) => {
        const existing = await tx.booking.findUnique({
          where: { booking_reference: candidate },
          select: { booking_id: true },
        });
        return !!existing;
      });
      const unitPricePaise = BigInt(Math.round(unitPrice * 100));
      const totalPricePaise = BigInt(Math.round(totalAmount * 100));
      const orderRef = await genUniqueReference('P', async (candidate) => {
        const existing = await tx.paymentOrder.findUnique({
          where: { order_reference: candidate },
          select: { order_id: true },
        });
        return !!existing;
      });
      const orderId = genOrderId();

      // Create Canonical Booking
      const booking = await tx.booking.create({
        data: {
          booking_id: bookingId,
          user_id: targetUserId,
          booking_reference: bookingReference,
          status: (params.payment_status === 'pending' && amountReceived === 0) ? 'PENDING_PAYMENT' : 'CONFIRMED',
          total_price_paise: totalPricePaise,
          currency: 'INR',
          provider_order_id: null,
          provider_payment_id: null,
        },
      });

      // Create Canonical BookingItem
      await tx.bookingItem.create({
        data: {
          booking_id: booking.booking_id,
          departure_id: departureId,
          quantity: seatsRequested,
          unit_price_paise: unitPricePaise,
          total_price_paise: totalPricePaise,
        },
      });

      // Create Secure QR TourTickets
      const tickets = [];
      for (let i = 0; i < seatsRequested; i++) {
        const attendeeName = i === 0 ? params.passenger_name.trim() : `Guest ${i + 1} (${params.passenger_name.trim()})`;
        const attendeeEmail = i === 0 ? (cleanEmail || null) : null;
        const qrHash = crypto
          .createHash('sha256')
          .update(`TICKET:${booking.booking_id}:${departureId}:${i}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`)
          .digest('hex');

        const ticket = await tx.tourTicket.create({
          data: {
            ticket_id: genTicketId(),
            booking_id: booking.booking_id,
            attendee_name: attendeeName,
            attendee_email: attendeeEmail,
            qr_code_hash: qrHash,
            checked_in: false,
          },
        });
        tickets.push(ticket);
      }

      // Atomic Seat Increment
      const newBookedSeats = dep.booked_seats + seatsRequested;
      const isSoldOut = newBookedSeats >= dep.total_seats;
      await tx.departure.update({
        where: { departure_id: departureId },
        data: {
          booked_seats: newBookedSeats,
          status: isSoldOut ? D.SOLD_OUT : normalizeRole(dep.status),
        },
      });

      // Offline PaymentTransaction Audit
      if (amountReceived > 0) {
        await tx.paymentTransaction.create({
          data: {
            order_id: orderId,
            payment_id: params.transaction_ref || `tx_man_${Date.now()}`,
            razorpay_signature: `MANUAL_${params.payment_method || 'CASH'}`,
            amount: amountReceived,
            currency: 'INR',
            status: 'success',
          },
        });
      }

      // PaymentOrder for Commercial Analytics & Financial Reporting
      const paymentOrder = await tx.paymentOrder.create({
        data: {
          order_id: orderId,
          order_reference: orderRef,
          event_id: departure.tour_id,
          trip_id: null, // trip_id FK references trips.trip_id, not departures
          user_id: targetUserId,
          ticket_type_id: 'standard',
          ticket_count: seatsRequested,
          amount: totalAmount,
          razorpay_order_id: `MAN_${departureId}_${targetUserId.slice(-6)}_${Date.now()}`,
          status: (params.payment_status === 'pending' && amountReceived === 0) ? 'created' : 'paid',
          reservation_status: 'confirmed',
          expires_at: null,
        },
      });

      return {
        booking,
        tickets,
        paymentOrder,
        orderId,
        orderRef,
        bookingReference,
        primaryTicketCode: tickets[0]?.ticket_id || genTicketCode(),
        qrHash: tickets[0]?.qr_code_hash || '',
      };
    });

    // 4. Invalidate Operator Bookings & Departure Manifest Caches
    await redisManager.del(
      `cache:tours:bookings:${departure.tour.host_id}:20`,
      `cache:tours:bookings:${departure.tour.host_id}:50`,
      `cache:tours:bookings:${departure.tour.host_id}:100`,
      `cache:tours:manifest:${departure.tour.host_id}:${departureId}`,
      `cache:tours:manifest:${departureId}`,
      `cache:tours:operator:${departure.tour.host_id}`
    ).catch(() => { });

    // Invalidate dashboard and operator caches so UI updates immediately
    const hostId = departure.tour.host_id;
    if (hostId) {
      const { AgencyDashboardService } = await import('../agency/agency-dashboard.service.js');
      await AgencyDashboardService.invalidateDashboardCache(hostId).catch(() => { });
    }

    await notifyDepartureInventory(departureId);
    const displayCode = result.bookingReference || result.booking.booking_id;

    return {
      success: true,
      booking_id: result.booking.booking_id,
      booking_reference: result.bookingReference,
      booking_code: displayCode,
      order_id: result.orderId,
      order_reference: result.orderRef,
      ticket_code: result.primaryTicketCode,
      trip_id: departure.departure_id,
      departure_id: departure.departure_id,
      tour_id: departure.tour_id,
      trip_name: departure.tour.title,
      tour_title: departure.tour.title,
      passenger_name: params.passenger_name,
      passenger_phone: params.passenger_phone,
      passenger_email: params.passenger_email || '',
      seats: seatsRequested,
      seat_numbers: params.seat_numbers || [],
      booking_source: params.booking_source || 'MANUAL',
      sales_channel: params.sales_channel || 'WALK_IN',
      total_amount: totalAmount,
      amount_received: amountReceived,
      balance_amount: balanceAmount,
      payment_status: params.payment_status || 'paid',
      payment_method: params.payment_method || 'CASH',
      qr_code_hash: result.qrHash,
      created_at: new Date().toISOString(),
    };
  }
}
