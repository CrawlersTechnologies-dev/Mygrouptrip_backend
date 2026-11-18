import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../shared/errors/http-error.js';
import { PaymentsService } from '../payments/payments.service.js';
import { isTerminalUnpayableOrder } from '../payments/payment-order-status.js';
import { cashfreePgEnvironment } from '../../integrations/cashfree/environment.js';
import { evaluateTripBookingStatus } from '../trips/trips.service.js';
import { publishWsEvent } from '../../websocket/redisPubSub.js';
import { AgencySettlementService } from './agency-settlement.service.js';
import { assertUserCannotBookOwnBusinessInventory } from '../../shared/auth/rbac.service.js';
import { BusinessTeamService } from '../business/business-team.service.js';
import { maskIdentifier } from '../auth/auth.service.js';
import {
  gen16DigitOrderReference,
  genTicketId,
  genOrderId,
  genBookingId,
  genUserId,
  legacyOrderBookingReference,
  legacyMemberBookingReference,
  genUniqueReference,
  normalizeReferenceInput,
} from '../../utils/ids.js';
import { redisManager } from '../../utils/redisManager.js';
import { hasFullAdminAccess, isOperableHostStatus } from '../../utils/roles.js';
import { env } from '../../config/env.js';
import { bookingPaymentSummary } from '../bookings/booking-payment.js';
import { assertCheckoutQuote } from '../../utils/checkoutQuote.js';
import { getPlatformCommissionRate, resolveAgencyCommissionRate, splitCommission } from './agency-commission.js';
import { PlatformSettingsService } from '../admin/platformSettings.service.js';

// Commercial-trip memberships have no ticket row, so the manifest ticket id carries the
// exact (trip_id, user_id) key. '.' never occurs in either id, so it splits the pair unambiguously.
const MEMBER_TICKET_PREFIX = 'tkt_mbr_';

function memberTicketId(tripId: string, userId: string): string {
  return `${MEMBER_TICKET_PREFIX}${tripId}.${userId}`;
}

function parseMemberTicketId(ticketId: string): { tripId: string; userId: string } | null {
  if (!ticketId.startsWith(MEMBER_TICKET_PREFIX)) return null;
  const parts = ticketId.slice(MEMBER_TICKET_PREFIX.length).split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { tripId: parts[0], userId: parts[1] };
}

export interface PassengerInfo {
  name: string;
  email?: string;
  phone?: string;
  age?: number;
  gender?: string;
}

export interface CreateAgencyTripOrderInput {
  expected_total_paise?: string;
  seats?: number;
  passenger_details?: PassengerInfo;
  passengers?: PassengerInfo[];
}

export interface AgencyCancellationCalculation {
  order_id: string;
  trip_id: string;
  trip_name: string;
  seats: number;
  paid_amount: number;
  refund_percentage: number;
  penalty_percentage: number;
  refund_amount: number;
  penalty_amount: number;
  policy_rule: string;
  departure_date: string;
  hours_to_departure: number;
  is_departure_passed: boolean;
}

export class AgencyBookingService {
  /**
   * 1. Create Gateway Order & Temporary 10-Minute Seat Hold
   * Concurrency-safe atomic check against confirmed + active holds.
   */
  static async createAgencyTripOrder(tripId: string, userId: string, input: CreateAgencyTripOrderInput) {
    const seatsRequested = Math.max(1, Math.min(20, Number(input.seats || 1)));

    const trip = await prisma.trip.findUnique({
      where: { trip_id: tripId },
      include: {
        host_profile: true,
        members: { where: { request_status: { in: ['approved', 'active'] } } },
      },
    });

    if (!trip) {
      throw httpError(404, 'Departure not found');
    }

    // Same rule discovery uses for online_booking_enabled: global flag on and the agency verified.
    if (!env.PACKAGE_ONLINE_BOOKING_ENABLED || !isOperableHostStatus(trip.host_profile?.status)) {
      throw httpError(403, 'Online booking is not available for this departure.');
    }

    // Authorization: Owner and active team members cannot book their own business's inventory
    await assertUserCannotBookOwnBusinessInventory(userId, {
      hostId: trip.host_profile_id || trip.host_profile?.host_id,
      ownerUserId: trip.leader_id || trip.host_profile?.user_id,
      resourceType: 'tour',
    });

    const bookingStatusEval = evaluateTripBookingStatus(trip);
    if (bookingStatusEval.booking_status === 'CLOSED') {
      throw httpError(400, `Bookings are closed: ${bookingStatusEval.booking_close_label}`);
    }

    const user = await prisma.user.findUnique({ where: { user_id: userId } });
    if (!user) {
      throw httpError(404, 'User not found');
    }

    const gstRules = await PlatformSettingsService.getGstSettings();
    const unitPrice = Number(trip.price_per_person);
    const subtotal = unitPrice * seatsRequested;
    let totalAmount = subtotal;
    if (gstRules.show_gst_to_user && gstRules.gst_invoice_mode === 'EXCLUSIVE' && gstRules.gst_rate > 0) {
      const gstAmount = Math.round((subtotal * gstRules.gst_rate) / 100);
      totalAmount = subtotal + gstAmount;
    }
    if (trip.price_per_person == null || !Number.isFinite(totalAmount) || totalAmount < 0 || !Number.isSafeInteger(Math.round(totalAmount * 100))) throw httpError(400, 'Booking pricing is unavailable. Please contact the operator.');
    assertCheckoutQuote(input.expected_total_paise, BigInt(Math.round(totalAmount * 100)));
    const totalCapacity = trip.max_members || 20;

    // Execute atomic seat availability verification & create temporary hold with row-level lock
    const result = await prisma.$transaction(async (tx) => {
      // 1. Explicit row-level lock to prevent concurrent over-booking races
      await tx.$queryRaw`SELECT "trip_id" FROM "trips" WHERE "trip_id" = ${tripId} FOR UPDATE`;

      const availableSeats = await this.availableSeats(tx, tripId, totalCapacity, new Date());

      if (seatsRequested > availableSeats) {
        throw httpError(
          400,
          availableSeats <= 0
            ? 'All seats are currently booked or on hold. Please check back shortly.'
            : `Only ${availableSeats} seat${availableSeats > 1 ? 's' : ''} available.`
        );
      }

      // 10-minute hold TTL
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
      let rzpOrderId = `free_trip_${tripId}_${userId}_${Date.now()}`;
      let paymentSessionId: string | undefined = undefined;
      let providerName: 'cashfree' | 'razorpay' = 'razorpay';

      if (totalAmount > 0) {
        const user = await tx.user.findUnique({ where: { user_id: userId } });
        const gatewayOrder = await PaymentsService.createGatewayOrder({
          amountInPaise: Math.round(totalAmount * 100),
          currency: 'INR',
          receipt: `rcpt_${tripId.slice(0, 8)}_${userId.slice(0, 6)}_${Date.now()}`,
          customer: {
            id: userId,
            name: user?.name || undefined,
            email: user?.email || undefined,
            phone: user?.phone || undefined,
          },
          notes: {
            trip_id: tripId,
            trip_name: trip.name,
            seats: String(seatsRequested),
          },
        });
        rzpOrderId = gatewayOrder.providerOrderId;
        paymentSessionId = gatewayOrder.paymentSessionId;
        providerName = gatewayOrder.provider;
      }

      const orderRef = await genUniqueReference('P', async (candidate) => {
        const existing = await tx.paymentOrder.findUnique({
          where: { order_reference: candidate },
          select: { order_id: true },
        });
        return !!existing;
      });
      const paymentOrder = await tx.paymentOrder.create({
        data: {
          order_id: genOrderId(),
          order_reference: orderRef,
          trip_id: tripId,
          event_id: tripId, // links to trip_id (preserved for backwards compatibility)
          user_id: userId,
          ticket_type_id: trip.vehicle_type || 'standard',
          ticket_count: seatsRequested,
          amount: totalAmount,
          razorpay_order_id: rzpOrderId,
          payment_provider: totalAmount > 0 ? providerName : null,
          status: totalAmount === 0 ? 'paid' : 'created',
          reservation_status: totalAmount === 0 ? 'confirmed' : 'reserved',
          expires_at: expiresAt,
        },
      });

      return {
        paymentOrder,
        order_reference: orderRef,
        booking_reference: legacyOrderBookingReference(paymentOrder.order_id),
        rzpOrderId,
        paymentSessionId,
        providerName,
        expiresAt,
        availableSeatsAfterHold: availableSeats - seatsRequested,
      };
    });

    // Broadcast live inventory hold change via WebSocket
    await this.broadcastInventoryUpdate(tripId).catch(() => { });

    return {
      success: true,
      order_id: result.paymentOrder.order_id,
      gateway_order_id: result.rzpOrderId,
      razorpay_order_id: result.rzpOrderId,
      payment_session_id: result.paymentSessionId,
      payment_provider: result.providerName,
      cashfree_env: cashfreePgEnvironment(),
      amount: totalAmount,
      currency: 'INR',
      key_id: process.env.RAZORPAY_KEY_ID || '',
      expires_at: result.expiresAt.toISOString(),
      seats: seatsRequested,
      unit_price: unitPrice,
      trip_name: trip.name,
      is_free: totalAmount === 0,
    };
  }

  /**
   * 2. Verify Payment & Confirm Booking (Idempotent Transaction)
   */
  static async verifyAgencyTripPayment(params: {
    trip_id: string;
    order_id?: string;
    razorpay_order_id?: string;
    razorpay_payment_id?: string;
    razorpay_signature?: string;
    payment_id?: string;
    signature?: string;
    provider?: string;
    user_id: string;
    passenger_details?: PassengerInfo;
    is_webhook_verified?: boolean;
  }) {
    const rzpOrderId = params.razorpay_order_id || params.order_id;
    if (!rzpOrderId) {
      throw httpError(400, 'Order ID is required');
    }

    let resolvedPaymentId = params.payment_id || params.razorpay_payment_id;
    const resolvedSignature = params.signature || params.razorpay_signature;

    // Cashfree checkout gives the browser no signature, so a paid Cashfree order is confirmed only after
    // Cashfree itself reports it PAID for the exact amount. Checked before the row lock to keep the
    // gateway call out of the transaction; the locked re-read below must still match this order.
    let cashfreeVerifiedOrderId: string | null = null;
    const preOrder = await prisma.paymentOrder.findFirst({
      where: { OR: [{ razorpay_order_id: rzpOrderId }, { order_id: rzpOrderId }] },
    });
    if (
      preOrder &&
      preOrder.payment_provider === 'cashfree' &&
      preOrder.amount > 0 &&
      !(preOrder.status === 'paid' && preOrder.reservation_status === 'confirmed')
    ) {
      if (!params.is_webhook_verified && preOrder.user_id !== params.user_id) {
        throw httpError(403, 'You are not authorized to verify this payment');
      }
      const gateway = await PaymentsService.getCashfreeOrderPayment(preOrder.razorpay_order_id);
      if (gateway.orderStatus !== 'PAID' || !gateway.paymentId) {
        throw httpError(400, `Payment not completed (gateway status: ${gateway.orderStatus || 'UNKNOWN'})`);
      }
      if (gateway.amountInPaise !== Math.round(preOrder.amount * 100)) {
        throw httpError(400, 'Payment verification failed: paid amount does not match the booking amount');
      }
      if (gateway.currency && gateway.currency !== 'INR') {
        throw httpError(400, 'Payment verification failed: currency mismatch');
      }
      resolvedPaymentId = gateway.paymentId;
      cashfreeVerifiedOrderId = preOrder.order_id;
    }

    const result = await prisma.$transaction(async (tx) => {
      // 1. Acquire pessimistic row-level lock on paymentOrder to serialize concurrent requests
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT order_id FROM payment_orders WHERE razorpay_order_id = ${rzpOrderId} OR order_id = ${rzpOrderId} FOR UPDATE`.catch(() => { });
      }

      const order = await (tx.paymentOrder.findFirst
        ? tx.paymentOrder.findFirst({
          where: {
            OR: [
              { razorpay_order_id: rzpOrderId },
              { order_id: rzpOrderId },
            ],
          },
        })
        : tx.paymentOrder.findUnique({
          where: { razorpay_order_id: rzpOrderId },
        }));

      if (!order) {
        throw httpError(404, 'Payment order not found or expired');
      }

      // Authorization: bind client-initiated verification to the order owner.
      // Webhook/callback verifications are server-internal (order owner is the
      // resolved order.user_id), so they are exempt from this binding.
      if (!params.is_webhook_verified) {
        if (!params.user_id || order.user_id !== params.user_id) {
          throw httpError(403, 'You are not authorized to verify this payment');
        }
      }

      // Idempotency check: if already confirmed, return existing receipt
      if (order.status === 'paid' && order.reservation_status === 'confirmed') {
        const existingTrip = await tx.trip.findUnique({ where: { trip_id: order.event_id } }).catch(() => null);
        return {
          verified: true,
          idempotent: true,
          booking_id: order.order_id,
          order_reference: order.order_reference,
          booking_reference: legacyOrderBookingReference(order.order_id),
          trip_id: order.event_id,
          trip_name: existingTrip?.name || 'Agency Departure',
          seats: order.ticket_count,
          amount_paid: order.amount,
          status: 'CONFIRMED',
          message: 'Booking already verified and confirmed.',
        };
      }

      // Fail-closed state machine check: Do not fulfill an already failed or cancelled order
      if (isTerminalUnpayableOrder(order)) {
        throw httpError(409, `Payment order is in terminal state: ${order.status}`);
      }

      // Authorization: Prevent payment fulfillment bypass for own inventory
      const trip = await tx.trip.findUnique({
        where: { trip_id: order.event_id || params.trip_id },
        include: { host_profile: true },
      });
      if (trip) {
        await assertUserCannotBookOwnBusinessInventory(params.user_id || order.user_id, {
          hostId: trip.host_profile_id || trip.host_profile?.host_id,
          ownerUserId: trip.leader_id || trip.host_profile?.user_id,
          resourceType: 'tour',
        });
      }

      // Security Invariant: Paid orders can ONLY transition to paid/confirmed with valid server-side provider verification.
      const isCashfreeOrder = order.payment_provider === 'cashfree' && order.amount > 0;
      if (isCashfreeOrder && cashfreeVerifiedOrderId !== order.order_id) {
        throw httpError(400, 'Payment verification failed: gateway confirmation is required');
      }
      if (order.amount > 0 && !params.is_webhook_verified && !isCashfreeOrder) {
        if (!resolvedPaymentId || !resolvedSignature) {
          throw httpError(400, 'Payment verification failed: payment_id and signature are required for paid orders');
        }

        const isValid = PaymentsService.getProvider(order.payment_provider || 'razorpay').verifyPaymentSignature(
          order.razorpay_order_id || rzpOrderId,
          resolvedPaymentId,
          resolvedSignature
        );
        if (!isValid) {
          throw httpError(400, 'Invalid payment signature');
        }
      }

      // The hold lapsed before the payment landed, so its seats may have been sold since.
      if (order.status === 'expired') {
        await tx.$queryRaw`SELECT "trip_id" FROM "trips" WHERE "trip_id" = ${order.event_id} FOR UPDATE`;
        const seatsLeft = await this.availableSeats(tx, order.event_id, trip?.max_members || 20, new Date());
        if (order.ticket_count > seatsLeft) {
          throw httpError(409, 'This payment arrived after the seat hold expired and the seats are no longer available. Please contact support for a refund.');
        }
      }

      // Step A: Mark PaymentOrder as Paid and Confirmed, fixing the commission at today's rate
      const commissionRate = resolveAgencyCommissionRate(
        trip?.host_profile?.commission_rate_override,
        await getPlatformCommissionRate(tx)
      );
      await tx.paymentOrder.update({
        where: { order_id: order.order_id },
        data: {
          status: 'paid',
          reservation_status: 'confirmed',
          expires_at: null, // clear temporary TTL
          provider_payment_id: resolvedPaymentId || null,
          paid_at: new Date(),
          ...splitCommission(order.amount, commissionRate),
        },
      });

      // Step B: Record auditable PaymentTransaction
      if (resolvedPaymentId) {
        await tx.paymentTransaction.upsert({
          where: { payment_id: resolvedPaymentId },
          create: {
            order_id: order.order_id,
            payment_id: resolvedPaymentId,
            razorpay_signature: resolvedSignature || '',
            amount: order.amount,
            currency: 'INR',
            status: 'success',
          },
          update: {
            status: 'success',
          },
        });
      }

      // Step C: Upsert Traveler into TripMember
      const user = await tx.user.findUnique({ where: { user_id: order.user_id } });
      const activeTrip = trip || (await tx.trip.findUnique({ where: { trip_id: order.event_id } }));

      const passengerName = params.passenger_details?.name || user?.name || 'Traveler';

      await tx.tripMember.upsert({
        where: {
          trip_id_user_id: {
            trip_id: order.event_id,
            user_id: order.user_id,
          },
        },
        create: {
          trip_id: order.event_id,
          user_id: order.user_id,
          name: passengerName,
          picture: user?.picture || '',
          role: 'member',
          status: 'active',
          request_status: 'approved',
          vehicle_type: trip?.vehicle_type || 'Bus',
          joined_at: new Date(),
        },
        update: {
          status: 'active',
          request_status: 'approved',
        },
      });

      const qr_code_hash = `pass_${order.order_id}_${order.user_id.slice(-6)}`;

      const orderRef = await this.ensureOrderReference(tx, order);

      return {
        verified: true,
        idempotent: false,
        booking_id: order.order_id,
        order_id: order.order_id,
        order_reference: orderRef,
        booking_reference: legacyOrderBookingReference(order.order_id),
        trip_id: order.event_id,
        trip_name: trip?.name || 'Agency Departure',
        seats: order.ticket_count,
        amount_paid: order.amount,
        status: 'CONFIRMED',
        payment_status: 'PAID',
        qr_code_hash,
        passenger_name: passengerName,
        passenger_email: params.passenger_details?.email || user?.email || '',
        passenger_phone: params.passenger_details?.phone || user?.phone || '',
        booked_at: order.created_at.toISOString(),
      };
    });

    // Step D: Broadcast real-time inventory and booking updates
    await this.broadcastInventoryUpdate(result.trip_id).catch(() => { });
    await publishWsEvent('trip', result.trip_id, {
      type: 'BOOKING_CONFIRMED',
      payload: {
        tripId: result.trip_id,
        bookingId: result.booking_id,
        userId: params.user_id,
        seats: result.seats,
      },
    }).catch(() => { });

    return result;
  }

  /**
   * 3. Policy Engine: Calculate Refund Amount Before Cancellation Confirmation
   */
  static async calculateCancellationRefund(orderId: string, userId: string): Promise<AgencyCancellationCalculation> {
    const order = await prisma.paymentOrder.findFirst({
      where: {
        order_id: orderId,
        user_id: userId,
        status: 'paid',
      },
    });

    if (!order) {
      throw httpError(404, 'Active paid booking not found');
    }

    const trip = await prisma.trip.findUnique({
      where: { trip_id: order.event_id },
    });

    if (!trip) {
      throw httpError(404, 'Departure details not found');
    }

    const now = Date.now();
    let departureTimeMs = 0;

    if (trip.travel_date) {
      try {
        const dateStr =
          typeof trip.travel_date === 'string'
            ? trip.travel_date.split('T')[0]
            : new Date(trip.travel_date).toISOString().split('T')[0];

        let hours = 0;
        let minutes = 0;
        if (trip.travel_time) {
          const match = trip.travel_time.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
          if (match) {
            hours = parseInt(match[1], 10);
            minutes = parseInt(match[2], 10);
            const ampm = match[3]?.toUpperCase();
            if (ampm === 'PM' && hours < 12) hours += 12;
            if (ampm === 'AM' && hours === 12) hours = 0;
          }
        }
        departureTimeMs = new Date(`${dateStr}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`).getTime();
      } catch {
        departureTimeMs = 0;
      }
    }

    const msUntilDeparture = departureTimeMs - now;
    const hoursToDeparture = msUntilDeparture / (1000 * 60 * 60);
    const daysToDeparture = hoursToDeparture / 24;

    let refundPercentage = 0;
    let policyRule = 'Non-refundable (Less than 3 days before departure or already departed)';

    if (departureTimeMs > 0 && msUntilDeparture > 0) {
      if (daysToDeparture > 7) {
        refundPercentage = 100;
        policyRule = '100% Refund (More than 7 days before departure)';
      } else if (daysToDeparture >= 3 && daysToDeparture <= 7) {
        refundPercentage = 50;
        policyRule = '50% Partial Refund (Between 3 to 7 days before departure)';
      } else {
        refundPercentage = 0;
        policyRule = '0% Refund (Less than 3 days before departure)';
      }
    }

    const paidAmount = Number(order.amount) || 0;
    const refundAmount = Number(((paidAmount * refundPercentage) / 100).toFixed(2));
    const penaltyAmount = Number((paidAmount - refundAmount).toFixed(2));
    const penaltyPercentage = 100 - refundPercentage;

    return {
      order_id: order.order_id,
      trip_id: trip.trip_id,
      trip_name: trip.name,
      seats: order.ticket_count,
      paid_amount: paidAmount,
      refund_percentage: refundPercentage,
      penalty_percentage: penaltyPercentage,
      refund_amount: refundAmount,
      penalty_amount: penaltyAmount,
      policy_rule: policyRule,
      departure_date: trip.travel_date || '',
      hours_to_departure: Math.max(0, Math.round(hoursToDeparture)),
      is_departure_passed: msUntilDeparture <= 0,
    };
  }

  /**
   * 4. Process Booking Cancellation & Automatic Refund
   * Atomically updates: Booking -> Inventory -> Refund -> Ledger Adjustment
   */
  static async cancelAgencyTripBooking(orderId: string, userId: string, reason?: string) {
    const calc = await this.calculateCancellationRefund(orderId, userId);

    // Idempotency Protection: Check if a refund already exists
    const existingRefund = await prisma.refund.findFirst({
      where: { booking_id: orderId },
      orderBy: { created_at: 'desc' },
    });
    if (existingRefund && (existingRefund.status === 'processed' || existingRefund.status === 'pending')) {
      return {
        success: true,
        order_id: orderId,
        trip_id: calc.trip_id,
        seats_released: calc.seats,
        paid_amount: calc.paid_amount,
        refund_amount: existingRefund.amount,
        penalty_amount: calc.penalty_amount,
        policy_applied: calc.policy_rule,
        status: 'CANCELLED',
        refund_status: existingRefund.status === 'processed' ? 'PROCESSED' : 'PENDING',
        message: existingRefund.status === 'processed'
          ? 'Refund has already been processed for this booking.'
          : `A refund of ₹${existingRefund.amount} is currently pending processing.`,
      };
    }

    const refundId = `ref_${orderId}_${Date.now()}`;

    const { updatedOrder, refundRecord } = await prisma.$transaction(async (tx) => {
      // Step A: Claim the paid order and release its seats. Only one concurrent cancel can win the
      // claim, so a booking is never refunded twice.
      const claimed = await tx.paymentOrder.updateMany({
        where: { order_id: orderId, user_id: userId, status: 'paid' },
        data: {
          status: calc.refund_amount > 0 ? 'refunded' : 'failed',
          reservation_status: 'released',
        },
      });
      if (claimed.count !== 1) {
        throw httpError(409, 'This booking is already being cancelled. Please refresh to see its refund status.');
      }
      const updatedOrder = await tx.paymentOrder.findUnique({ where: { order_id: orderId } });

      // Step B: Record Refund Entry with PENDING status for positive refunds
      const refundRecord = await tx.refund.create({
        data: {
          refund_id: refundId,
          booking_id: orderId,
          user_id: userId,
          amount: calc.refund_amount,
          reason: reason || calc.policy_rule,
          status: calc.refund_amount === 0 ? 'processed' : 'pending',
          processed_at: calc.refund_amount === 0 ? new Date() : null,
        },
      });

      // Step C: Check if user has any other active paid bookings on this departure
      const otherActiveOrders = await tx.paymentOrder.count({
        where: {
          event_id: calc.trip_id,
          user_id: userId,
          status: 'paid',
          reservation_status: 'confirmed',
          order_id: { not: orderId },
        },
      });

      if (otherActiveOrders === 0) {
        // Remove active member status so seats decrement cleanly
        await tx.tripMember.deleteMany({
          where: {
            trip_id: calc.trip_id,
            user_id: userId,
          },
        }).catch(() => { });
      }

      return {
        updatedOrder,
        refundRecord,
      };
    });

    let finalRefundStatus = calc.refund_amount === 0 ? 'PROCESSED' : 'PENDING';
    let refundMessage = calc.refund_amount === 0
      ? 'Booking cancelled. As per departure policy, this cancellation is non-refundable.'
      : `Booking cancelled. A refund of ₹${calc.refund_amount.toLocaleString()} has been initiated.`;

    // Step D: Execute real gateway refund if refund_amount > 0
    if (calc.refund_amount > 0) {
      const txRecord = await prisma.paymentTransaction.findFirst({
        where: { order_id: orderId, status: 'success' },
        orderBy: { created_at: 'desc' },
      });

      let gatewayResult: any = null;
      try {
        gatewayResult = await PaymentsService.executeRefund({
          paymentId: txRecord?.payment_id,
          orderId: updatedOrder?.razorpay_order_id || orderId,
          amountInPaise: Math.round(calc.refund_amount * 100),
          reason: reason || calc.policy_rule,
          idempotencyKey: refundId,
        });
      } catch (err: any) {
        console.error(`[REFUND_GATEWAY_TIMEOUT] Gateway call timed out or threw network error for ${orderId}:`, err?.message || err);
        gatewayResult = { refundId: '', status: 'pending', amount: 0 };
      }

      if (gatewayResult && gatewayResult.status === 'processed') {
        await prisma.refund.update({
          where: { refund_id: refundRecord.refund_id },
          data: {
            status: 'processed',
            razorpay_refund_id: gatewayResult.refundId,
            processed_at: new Date(),
          },
        });
        finalRefundStatus = 'PROCESSED';
        refundMessage = `Booking cancelled successfully. ₹${calc.refund_amount.toLocaleString()} refund processed to original payment method.`;
      } else if (gatewayResult && gatewayResult.status === 'failed') {
        await prisma.refund.update({
          where: { refund_id: refundRecord.refund_id },
          data: { status: 'rejected' },
        });
        finalRefundStatus = 'FAILED';
        refundMessage = 'Booking cancelled, but automated gateway refund failed. Support has been notified for manual reconciliation.';
      } else {
        // Unknown/pending status remains pending
        finalRefundStatus = 'PENDING';
        refundMessage = `Booking cancelled. A refund of ₹${calc.refund_amount.toLocaleString()} is currently pending confirmation from the payment gateway.`;
      }
    }

    // Step D: Broadcast inventory release and cancellation update
    await this.broadcastInventoryUpdate(calc.trip_id).catch(() => { });
    await publishWsEvent('trip', calc.trip_id, {
      type: 'BOOKING_CANCELLED',
      payload: {
        tripId: calc.trip_id,
        orderId,
        seatsReleased: calc.seats,
      },
    }).catch(() => { });

    return {
      success: true,
      order_id: orderId,
      trip_id: calc.trip_id,
      seats_released: calc.seats,
      paid_amount: calc.paid_amount,
      refund_amount: calc.refund_amount,
      penalty_amount: calc.penalty_amount,
      policy_applied: calc.policy_rule,
      status: 'CANCELLED',
      refund_status: finalRefundStatus,
      message: refundMessage,
    };
  }

  /**
   * 5. Get Single Traveler's Active Agency Bookings & Status
   */
  static async getTravelerAgencyBookings(userId: string) {
    const orders = await prisma.paymentOrder.findMany({
      where: {
        user_id: userId,
        status: { in: ['paid', 'refunded'] },
      },
      orderBy: { created_at: 'desc' },
    });

    const tripMembers = await prisma.tripMember.findMany({
      where: {
        user_id: userId,
        request_status: { in: ['approved', 'active'] },
      },
      include: {
        trip: {
          include: { host_profile: true },
        },
      },
    });

    const orderTripIds = Array.from(new Set(orders.map((o) => o.event_id)));
    const trips = orderTripIds.length > 0
      ? await prisma.trip.findMany({
        where: {
          trip_id: { in: orderTripIds },
        },
        include: { host_profile: true },
      })
      : [];

    const tripsMap = new Map(trips.map((t) => [t.trip_id, t]));
    const results = [];
    const processedTripIds = new Set<string>();

    for (const order of orders) {
      const trip = tripsMap.get(order.event_id);
      if (!trip) continue;

      const isPaid = order.status === 'paid';
      const isRefunded = order.status === 'refunded';

      // Strictly only include verified booked/paid tickets or refunded tickets
      if (!isPaid && !isRefunded) {
        continue;
      }

      const agencyName = trip.host_profile?.display_name || trip.name;
      const agencyLogo = trip.host_profile?.logo_url;

      const orderRef = await this.ensureOrderReference(prisma, order);

      results.push({
        order_id: order.order_id,
        order_reference: orderRef,
        booking_id: order.order_id,
        booking_reference: legacyOrderBookingReference(order.order_id),
        trip_id: trip.trip_id,
        trip_name: trip.name,
        travel_date: trip.travel_date,
        travel_time: trip.travel_time,
        end_date: trip.end_date || null,
        start_location: trip.start_location,
        destination: trip.destination,
        cover_url: trip.cover_url,
        agency_name: agencyName,
        agency_logo: agencyLogo,
        agency_verified: trip.host_profile?.status === 'approved',
        host_profile_id: trip.host_profile_id || trip.leader_id,
        seats: order.ticket_count,
        unit_price: trip.price_per_person || 0,
        amount_paid: order.amount,
        payment_status: isRefunded ? 'REFUNDED' : (isPaid ? 'PAID' : 'FAILED'),
        booking_status: isRefunded ? 'CANCELLED' : (isPaid ? 'CONFIRMED' : 'FAILED'),
        qr_code_hash: `pass_${orderRef || order.order_id}_${userId.slice(-6)}`,
        booked_at: order.created_at.toISOString(),
        expires_at: order.expires_at?.toISOString() || null,
      });

      processedTripIds.add(trip.trip_id);
    }

    // Also include agency trip memberships where user joined / booked
    for (const member of tripMembers) {
      const trip = member.trip;
      if (!trip) continue;
      if (processedTripIds.has(trip.trip_id)) continue; // avoid duplicate

      const isAgencyTrip = Boolean(
        trip.creator_type === 'PROFESSIONAL' ||
        trip.professional_type === 'TOUR_OPERATOR' ||
        trip.host_profile_id
      );


      if (!isAgencyTrip) continue;

      const isApproved = member.request_status === 'approved' || member.status === 'active';
      const orderId = `bk_${trip.trip_id}_${userId.slice(-6)}`;
      const agencyName = trip.host_profile?.display_name || trip.name;
      const agencyLogo = trip.host_profile?.logo_url;

      results.push({
        order_id: orderId,
        // Memberships without a PaymentOrder have no stored order reference.
        order_reference: null,
        booking_id: orderId,
        booking_reference: legacyMemberBookingReference(trip.trip_id, member.user_id),
        trip_id: trip.trip_id,
        trip_name: trip.name,
        travel_date: trip.travel_date,
        travel_time: trip.travel_time,
        end_date: trip.end_date || null,
        start_location: trip.start_location,
        destination: trip.destination,
        cover_url: trip.cover_url,
        agency_name: agencyName,
        agency_logo: agencyLogo,
        agency_verified: trip.host_profile?.status === 'approved',
        host_profile_id: trip.host_profile_id || trip.leader_id,
        seats: 1,
        unit_price: trip.price_per_person || 0,
        amount_paid: Number(trip.price_per_person || 0),
        payment_status: isApproved ? 'PAID' : 'PENDING',
        booking_status: isApproved ? 'CONFIRMED' : 'PAYMENT_PENDING',
        qr_code_hash: `pass_${trip.trip_id}_${userId.slice(-6)}`,
        booked_at: member.joined_at?.toISOString() || new Date().toISOString(),
        expires_at: null,
      });

      processedTripIds.add(trip.trip_id);
    }

    return results;
  }

  /**
   * 6. Agency Financial Ledger & Settlement Summary
   * Delegated to dedicated AgencySettlementService
   */
  static async getAgencySettlementSummary(hostUserId: string) {
    return AgencySettlementService.getAgencySettlementSummary(hostUserId);
  }

  /**
   * 7. Get Passenger Manifest for an Agency Trip / Departure
   */
  static async getPassengerManifest(hostUserId: string, tripId?: string) {
    if (!hostUserId) {
      throw httpError(401, 'Authentication required');
    }

    const business = await BusinessTeamService.resolveUserBusiness(hostUserId);
    const hostProfile = await BusinessTeamService.verifyBusinessOperator(business.host_id, hostUserId, 'BOOKING_VIEW');
    const effectiveHostId = hostProfile.host_id;
    // v4 discards entries populated before ownership was enforced for tour/departure IDs.
    const cacheKey = `cache:agency:manifest:v4:${effectiveHostId}:${tripId || 'all'}`;

    const whereTrip: any = {
      OR: [
        { leader_id: hostUserId, host_profile_id: null, creator_type: 'PROFESSIONAL' },
        { host_profile_id: effectiveHostId },
      ],
      creator_type: { not: 'INDIVIDUAL' },
    };

    if (tripId) {
      whereTrip.trip_id = tripId;
    }

    const agencyTrips = await prisma.trip.findMany({
      where: whereTrip,
      include: {
        members: {
          include: {
            user: {
              select: {
                user_id: true,
                name: true,
                email: true,
                phone: true,
                picture: true,
              },
            },
          },
        },
      },
    });

    // Also include tour bookings for this agency/host
    const whereTour: any = { host_id: effectiveHostId };
    if (tripId) {
      whereTour.OR = [
        { tour_id: tripId },
        { departures: { some: { departure_id: tripId } } },
      ];
    }

    const agencyTours = await prisma.tour.findMany({
      where: whereTour,
      select: {
        tour_id: true,
        title: true,
        departures: {
          select: {
            departure_id: true,
            start_date: true,
            end_date: true,
          },
          ...(tripId ? { where: { OR: [{ departure_id: tripId }, { tour_id: tripId }] } } : {}),
        },
      },
    });

    if (tripId && agencyTrips.length === 0 && agencyTours.length === 0) {
      const existingTrip = await prisma.trip.findUnique({
        where: { trip_id: tripId },
      }).catch(() => null) || await prisma.trip.findFirst({
        where: { trip_id: tripId },
      }).catch(() => null);

      const existingTour = await prisma.tour.findUnique({
        where: { tour_id: tripId },
      }).catch(() => null);

      if (existingTrip || existingTour) {
        throw httpError(403, 'Unauthorized: Access to foreign agency trip manifest is forbidden');
      } else {
        throw httpError(404, 'Trip not found');
      }
    }

    // Recheck business permission and target ownership before serving any cached passengers.
    const cached = await redisManager.get(cacheKey).catch(() => null);
    if (cached && agencyTours.length === 0) {
      try { return JSON.parse(cached); } catch { /* Rebuild a corrupt cache entry. */ }
    }

    const tripIds = agencyTrips.map((t) => t.trip_id);

    const paidOrders = await prisma.paymentOrder.findMany({
      where: {
        event_id: { in: tripIds },
        status: 'paid',
      },
      orderBy: { created_at: 'desc' },
    });

    const userIds = [...new Set(paidOrders.map((o) => o.user_id))];
    const orderUsers = await prisma.user.findMany({
      where: { user_id: { in: userIds } },
      select: {
        user_id: true,
        name: true,
        email: true,
        phone: true,
        picture: true,
      },
    });
    const userMap = new Map(orderUsers.map((u) => [u.user_id, u]));

    const manifest: any[] = [];
    const seenUserTrip = new Set<string>();

    for (const order of paidOrders) {
      const trip = agencyTrips.find((t) => t.trip_id === order.event_id);
      const userKey = `${order.event_id}_${order.user_id}`;
      seenUserTrip.add(userKey);

      const orderUser = userMap.get(order.user_id);
      const isCheckedIn = order.reservation_status === 'checked_in';
      const bookingRef = legacyOrderBookingReference(order.order_id);

      manifest.push({
        ticket_id: `tkt_${order.order_id}`,
        // Legacy orders have no stored ticket code.
        ticket_code: null,
        order_id: order.order_id,
        order_reference: order.order_reference,
        booking_id: order.order_id,
        booking_ref: bookingRef,
        booking_reference: bookingRef,
        trip_id: order.event_id,
        trip_name: trip?.name || 'Agency Trip',
        travel_date: trip?.travel_date || '',
        traveler_id: order.user_id,
        traveler_name: orderUser?.name || 'Traveler',
        traveler_email: orderUser?.email || '',
        traveler_phone: orderUser?.phone || 'N/A',
        traveler_picture: orderUser?.picture || '',
        seats: order.ticket_count || 1,
        amount_paid: order.amount,
        payment_status: 'PAID',
        booking_status: isCheckedIn ? 'CHECKED_IN' : 'CONFIRMED',
        checked_in: isCheckedIn,
        checked_in_at: isCheckedIn ? order.created_at.toISOString() : null,
        qr_code_hash: `pass_${order.order_reference || order.order_id}_${order.user_id.slice(-6)}`,
        created_at: order.created_at.toISOString(),
      });
    }

    for (const trip of agencyTrips) {
      for (const member of trip.members) {
        const userKey = `${trip.trip_id}_${member.user_id}`;
        if (seenUserTrip.has(userKey)) continue;

        const isApproved = member.request_status === 'approved' || member.status === 'active';
        const memberRef = `${trip.trip_id.slice(-4)}${member.user_id.slice(-4)}`;
        const isCheckedIn = member.status === 'checked_in';

        manifest.push({
          ticket_id: memberTicketId(trip.trip_id, member.user_id),
          booking_id: `bk_${memberRef}`,
          booking_ref: legacyMemberBookingReference(trip.trip_id, member.user_id),
          trip_id: trip.trip_id,
          trip_name: trip.name,
          travel_date: trip.travel_date || '',
          traveler_id: member.user_id,
          traveler_name: member.name || member.user?.name || 'Traveler',
          traveler_email: member.user?.email || '',
          traveler_phone: member.user?.phone || 'N/A',
          traveler_picture: member.picture || member.user?.picture || '',
          seats: 1,
          amount_paid: Number(trip.price_per_person || 0),
          payment_status: isApproved ? 'PAID' : 'PENDING',
          booking_status: isCheckedIn ? 'CHECKED_IN' : isApproved ? 'CONFIRMED' : 'PENDING',
          checked_in: isCheckedIn,
          checked_in_at: isCheckedIn ? member.joined_at?.toISOString() || null : null,
          qr_code_hash: `pass_${trip.trip_id}_${member.user_id.slice(-6)}`,
          created_at: member.joined_at?.toISOString() || new Date().toISOString(),
        });
      }
    }

    if (agencyTours.length > 0) {
      const departureIds = agencyTours.flatMap((t: any) => t.departures.map((d: any) => d.departure_id));
      const depMap = new Map<string, { tour: any; departure: any }>();
      for (const t of agencyTours) {
        for (const d of t.departures) {
          depMap.set(d.departure_id, { tour: t, departure: d });
        }
      }

      if (departureIds.length > 0) {
        const tourBookings = await prisma.booking.findMany({
          where: {
            items: {
              some: {
                departure_id: { in: departureIds },
              },
            },
            OR: [
              { status: { in: ['CONFIRMED', 'PAID'] } },
              { provider_order_id: null, status: 'PENDING_PAYMENT' },
            ],
          },
          include: {
            user: {
              select: {
                user_id: true,
                name: true,
                email: true,
                phone: true,
                picture: true,
                city: true,
                state: true,
                country: true,
              },
            },
            items: {
              include: {
                departure: true,
              },
            },
            tickets: true,
          },
          orderBy: { created_at: 'desc' },
        });

        for (const b of tourBookings) {
          const item = b.items[0];
          const depInfo = item?.departure_id ? depMap.get(item.departure_id) : null;
          const tour = depInfo?.tour;
          const departure = depInfo?.departure || item?.departure;
          const travelDateStr = departure?.start_date
            ? (typeof departure.start_date === 'string' ? departure.start_date : departure.start_date.toISOString()).split('T')[0]
            : '';
          const bookingRef = b.booking_reference;
          const userCity = b.user?.city || (b.user?.state ? `${b.user.state}` : '');

          if (b.tickets && b.tickets.length > 0) {
            for (let i = 0; i < b.tickets.length; i++) {
              const tkt = b.tickets[i];
              const isCheckedIn = Boolean(tkt.checked_in);
              manifest.push({
                ticket_id: tkt.ticket_id,
                ticket_code: bookingRef,
                order_id: b.provider_order_id || b.booking_id,
                order_reference: bookingRef,
                booking_id: b.booking_id,
                booking_ref: bookingRef,
                booking_reference: bookingRef,
                trip_id: tour?.tour_id || departure?.departure_id || '',
                trip_name: tour?.title || 'Tour Package',
                travel_date: travelDateStr,
                traveler_id: b.user_id,
                traveler_name: tkt.attendee_name || b.user?.name || 'Traveler',
                traveler_email: tkt.attendee_email || b.user?.email || '',
                traveler_phone: b.user?.phone || '',
                traveler_picture: b.user?.picture || '',
                city: userCity,
                seats: 1,
                amount_paid: Number(b.total_price_paise || 0) / 100,
                payment_status: b.status === 'CONFIRMED' ? 'PAID' : 'PENDING',
                booking_status: isCheckedIn ? 'CHECKED_IN' : b.status,
                checked_in: isCheckedIn,
                checked_in_at: tkt.checked_in_at ? tkt.checked_in_at.toISOString() : null,
                qr_code_hash: tkt.qr_code_hash,
                created_at: b.created_at.toISOString(),
              });
            }
          } else {
            manifest.push({
              ticket_id: `bkt_${b.booking_id}`,
              ticket_code: bookingRef,
              order_id: b.provider_order_id || b.booking_id,
              order_reference: bookingRef,
              booking_id: b.booking_id,
              booking_ref: bookingRef,
              booking_reference: bookingRef,
              trip_id: tour?.tour_id || departure?.departure_id || '',
              trip_name: tour?.title || 'Tour Package',
              travel_date: travelDateStr,
              traveler_id: b.user_id,
              traveler_name: b.user?.name || 'Traveler',
              traveler_email: b.user?.email || '',
              traveler_phone: b.user?.phone || '',
              traveler_picture: b.user?.picture || '',
              city: userCity,
              seats: b.items.reduce((sum: number, it: any) => sum + (it.quantity || 1), 0),
              amount_paid: Number(b.total_price_paise || 0) / 100,
              payment_status: b.status === 'CONFIRMED' ? 'PAID' : 'PENDING',
              booking_status: b.status,
              checked_in: false,
              checked_in_at: null,
              qr_code_hash: `pass_${bookingRef}`,
              created_at: b.created_at.toISOString(),
            });
          }
        }
      }
    }

    const result = {
      trip_id: tripId || null,
      manifest,
      total_passengers: manifest.reduce((sum, row) => sum + (row.seats ?? 1), 0),
      checked_in_count: manifest.filter((m) => m.checked_in).reduce((sum, row) => sum + (row.seats ?? 1), 0),
      pending_count: manifest.filter((m) => !m.checked_in).reduce((sum, row) => sum + (row.seats ?? 1), 0),
    };

    await redisManager.set(cacheKey, JSON.stringify(result), 60).catch(() => { });
    return result;
  }

  /**
   * Helper: verify host / agency operator authorization
   */
  private static async checkHostOperatorAuth(
    hostUserId: string,
    hostProfileId?: string | null,
    directLeaderId?: string | null
  ): Promise<boolean> {
    if (directLeaderId && directLeaderId === hostUserId) {
      return true;
    }

    if (hostProfileId) {
      try {
        await BusinessTeamService.verifyBusinessOperator(hostProfileId, hostUserId);
        return true;
      } catch {
        const directProfile = await prisma.hostProfile.findFirst({
          where: { host_id: hostProfileId, user_id: hostUserId },
        }).catch(() => null);
        if (directProfile) {
          return true;
        }
      }
    }

    // Platform admin check
    const user = await prisma.user.findUnique({
      where: { user_id: hostUserId },
      select: { role: true, admin_role: true, admin_role_id: true },
    }).catch(() => null);
    if (hasFullAdminAccess(user)) {
      return true;
    }

    return false;
  }

  /**
   * PaymentOrder.event_id holds a trip id, a community event id, or — for manual tour
   * bookings — a tour id. Authorize against whichever owns the order; when no owner
   * resolves, only platform admins may proceed.
   */
  private static async canCheckInPaymentOrder(
    hostUserId: string,
    order: { event_id: string; trip?: { host_profile_id: string | null; leader_id: string } | null },
  ): Promise<boolean> {
    let trip = order.trip ?? null;
    if (!trip && order.event_id) {
      trip = await prisma.trip.findFirst({
        where: { trip_id: order.event_id },
      }).catch(() => null);
    }
    if (trip) {
      return this.checkHostOperatorAuth(hostUserId, trip.host_profile_id, trip.leader_id);
    }

    if (order.event_id) {
      const event = await prisma.communityEvent.findFirst({
        where: { event_id: order.event_id },
      }).catch(() => null);
      if (event) {
        return event.host_id === hostUserId || this.checkHostOperatorAuth(hostUserId, event.host_id, event.host_id);
      }

      const tour = await prisma.tour.findUnique({
        where: { tour_id: order.event_id },
        select: { host_id: true, host: { select: { user_id: true } } },
      }).catch(() => null);
      if (tour) {
        return this.checkHostOperatorAuth(hostUserId, tour.host_id, tour.host?.user_id);
      }
    }

    return this.checkHostOperatorAuth(hostUserId, null, null);
  }

  /**
   * Returns the stored order_reference, assigning one exactly once for orders that predate
   * references. The conditional update makes concurrent readers converge on the stored value.
   */
  public static async ensureOrderReference(
    client: Pick<typeof prisma, 'paymentOrder'>,
    order: { order_id: string; order_reference: string | null },
  ): Promise<string | null> {
    if (order.order_reference) return order.order_reference;

    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = gen16DigitOrderReference();
      try {
        const { count } = await client.paymentOrder.updateMany({
          where: { order_id: order.order_id, order_reference: null },
          data: { order_reference: candidate },
        });
        if (count === 1) return candidate;
        break;
      } catch {
        continue;
      }
    }

    const stored = await client.paymentOrder.findUnique({
      where: { order_id: order.order_id },
      select: { order_reference: true },
    });
    return stored?.order_reference ?? null;
  }

  /**
   * Helper to invalidate both legacy and v4 cached manifests across host_id and user_id.
   */
  static async invalidateManifestCache(hostIdOrUserId: string): Promise<void> {
    if (!hostIdOrUserId) return;
    try {
      const keysToDel = [
        `cache:agency:manifest:${hostIdOrUserId}:all`,
        `cache:agency:manifest:v4:${hostIdOrUserId}:all`,
      ];
      const profile = await prisma.hostProfile.findFirst({
        where: { OR: [{ host_id: hostIdOrUserId }, { user_id: hostIdOrUserId }] },
        select: { host_id: true, user_id: true },
      }).catch(() => null);
      if (profile) {
        keysToDel.push(
          `cache:agency:manifest:${profile.host_id}:all`,
          `cache:agency:manifest:v4:${profile.host_id}:all`,
          `cache:agency:manifest:${profile.user_id}:all`,
          `cache:agency:manifest:v4:${profile.user_id}:all`,
        );
      }
      await redisManager.del(...keysToDel).catch(() => { });
    } catch { /* Cache invalidation is best effort after a committed mutation. */ }
  }

  /**
   * 8. Toggle Ticket Check-In Status
   */
  static async toggleTicketCheckIn(hostUserId: string, ticketId: string, checkedIn = true) {
    if (!hostUserId) {
      throw httpError(401, 'Authentication required');
    }
    if (!ticketId) {
      throw httpError(400, 'Ticket ID is required');
    }

    await this.invalidateManifestCache(hostUserId);
    const cleanId = ticketId.trim();
    const noHash = cleanId.replace(/^#/, '');
    const rawId = cleanId.replace(/^tkt_/, '').replace(/^bkt_/, '').replace(/^mbr_/, '').replace(/^#/, '');
    const upperRef = normalizeReferenceInput(ticketId);

    // 1. Check PaymentOrder (exact identifiers only)
    const order = await prisma.paymentOrder.findFirst({
      where: {
        OR: [
          { order_id: cleanId },
          { order_id: noHash },
          { order_id: rawId },
          { order_reference: cleanId },
          { order_reference: noHash },
          { order_reference: rawId },
          ...(upperRef ? [{ order_reference: upperRef }] : []),
        ],
      },
      include: {
        trip: true,
      },
    }).catch(() => null);

    if (order) {
      const isAuthorized = await this.canCheckInPaymentOrder(hostUserId, order);
      if (!isAuthorized) {
        throw httpError(403, 'Unauthorized: Insufficient permissions to check in this ticket');
      }

      await prisma.paymentOrder.update({
        where: { order_id: order.order_id },
        data: {
          reservation_status: checkedIn ? 'checked_in' : 'confirmed',
        },
      });

      return {
        success: true,
        checked_in: checkedIn,
        checked_in_at: checkedIn ? new Date().toISOString() : null,
        message: checkedIn ? 'Passenger checked-in successfully' : 'Check-in reverted',
      };
    }

    // 2. Check TourTicket
    const tourTicket = await prisma.tourTicket.findFirst({
      where: {
        OR: [
          { ticket_id: cleanId },
          { ticket_id: rawId },
          { ticket_id: `tkt_${rawId}` },
          { qr_code_hash: cleanId },
          { qr_code_hash: noHash },
          { qr_code_hash: rawId },
          { qr_code_hash: `pass_${cleanId}` },
          { qr_code_hash: `pass_${noHash}` },
          { qr_code_hash: `pass_${rawId}` },
          { qr_code_hash: `pass_#${noHash}` },
        ],
      },
      include: {
        booking: {
          include: {
            items: {
              include: {
                departure: {
                  include: {
                    tour: {
                      include: {
                        host: true,
                      },
                    },
                  },
                },
              },
            },
            user: true,
          },
        },
      },
    }).catch(() => null);

    if (tourTicket) {
      const departureItem = tourTicket.booking?.items?.find((i: any) => i.departure?.tour);
      const tour = departureItem?.departure?.tour;
      const hostProfileId = tour?.host_id || tour?.host?.host_id;
      const hostOwnerUserId = tour?.host?.user_id;

      let isAuthorized = false;
      if (hostOwnerUserId && hostOwnerUserId === hostUserId) {
        isAuthorized = true;
      } else if (hostProfileId) {
        isAuthorized = await this.checkHostOperatorAuth(hostUserId, hostProfileId, hostOwnerUserId);
      } else {
        isAuthorized = await this.checkHostOperatorAuth(hostUserId, null, null);
      }

      if (!isAuthorized) {
        throw httpError(403, 'Unauthorized: Insufficient permissions to check in this ticket');
      }

      const updated = await prisma.tourTicket.update({
        where: { ticket_id: tourTicket.ticket_id },
        data: {
          checked_in: checkedIn,
          checked_in_at: checkedIn ? new Date() : null,
        },
      });

      if (hostProfileId) {
        await this.invalidateManifestCache(hostProfileId);
      }
      await this.invalidateManifestCache(hostUserId);

      return {
        success: true,
        traveler_name: tourTicket.attendee_name || tourTicket.booking?.user?.name,
        checked_in: updated.checked_in,
        checked_in_at: updated.checked_in_at ? updated.checked_in_at.toISOString() : null,
        message: checkedIn ? 'Passenger checked-in successfully' : 'Check-in reverted',
      };
    }

    // 2B. Check Tour Booking directly
    const tourBooking = await prisma.booking.findFirst({
      where: {
        OR: [
          { booking_id: cleanId },
          { booking_id: rawId },
          { booking_reference: cleanId },
          { booking_reference: noHash },
          { booking_reference: rawId },
          { booking_reference: `#${noHash}` },
          ...(upperRef ? [{ booking_reference: upperRef }] : []),
          { provider_order_id: cleanId },
          { provider_order_id: noHash },
        ],
      },
      include: {
        items: {
          include: {
            departure: {
              include: {
                tour: {
                  include: {
                    host: true,
                  },
                },
              },
            },
          },
        },
        tickets: true,
        user: true,
      },
    }).catch(() => null);

    if (tourBooking) {
      const departureItem = tourBooking.items?.find((i: any) => i.departure?.tour);
      const tour = departureItem?.departure?.tour;
      const hostProfileId = tour?.host_id || tour?.host?.host_id;
      const hostOwnerUserId = tour?.host?.user_id;

      let isAuthorized = false;
      if (hostOwnerUserId && hostOwnerUserId === hostUserId) {
        isAuthorized = true;
      } else if (hostProfileId) {
        isAuthorized = await this.checkHostOperatorAuth(hostUserId, hostProfileId, hostOwnerUserId);
      } else {
        isAuthorized = await this.checkHostOperatorAuth(hostUserId, null, null);
      }

      if (!isAuthorized) {
        throw httpError(403, 'Unauthorized: Insufficient permissions to check in this ticket');
      }

      if (checkedIn && !bookingPaymentSummary(tourBooking).can_view_ticket && !['CONFIRMED', 'PAID'].includes(tourBooking.status)) {
        throw httpError(409, 'This booking is not confirmed for boarding. Please check its booking and payment status.');
      }

      if (tourBooking.tickets.length > 0) {
        await prisma.tourTicket.updateMany({
          where: { booking_id: tourBooking.booking_id },
          data: {
            checked_in: checkedIn,
            checked_in_at: checkedIn ? new Date() : null,
          },
        });
      } else {
        await prisma.tourTicket.create({
          data: {
            booking_id: tourBooking.booking_id,
            attendee_name: tourBooking.user?.name || 'Traveler',
            attendee_email: tourBooking.user?.email || null,
            qr_code_hash: `pass_${tourBooking.booking_reference}`,
            checked_in: checkedIn,
            checked_in_at: checkedIn ? new Date() : null,
          },
        }).catch(() => null);
      }

      if (hostProfileId) {
        await this.invalidateManifestCache(hostProfileId);
      }
      await this.invalidateManifestCache(hostUserId);

      return {
        success: true,
        traveler_name: tourBooking.user?.name || 'Traveler',
        checked_in: checkedIn,
        checked_in_at: checkedIn ? new Date().toISOString() : null,
        message: checkedIn ? 'Passenger checked-in successfully' : 'Check-in reverted',
      };
    }

    // 3. Check AttendeeTicket
    const attendeeTicket = await prisma.attendeeTicket.findFirst({
      where: {
        OR: [
          { ticket_id: ticketId },
          { ticket_id: rawId },
          { ticket_id: `tkt_${rawId}` },
          { qr_code_hash: ticketId },
          { qr_code_hash: rawId },
          { ticket_code: ticketId },
          { ticket_code: rawId },
          ...(upperRef ? [{ ticket_code: upperRef }] : []),
        ],
      },
      include: {
        event: true,
      },
    }).catch(() => null);

    if (attendeeTicket) {
      const event = attendeeTicket.event;
      const isAuthorized = (event?.host_id === hostUserId) || (event?.host_id ? await this.checkHostOperatorAuth(hostUserId, event.host_id, event.host_id) : false);
      if (!isAuthorized) {
        throw httpError(403, 'Unauthorized: Insufficient permissions to check in this ticket');
      }

      const updated = await prisma.attendeeTicket.update({
        where: { ticket_id: attendeeTicket.ticket_id },
        data: {
          checked_in: checkedIn,
          checked_in_at: checkedIn ? new Date() : null,
          ticket_status: checkedIn ? 'checked_in' : 'active',
        },
      });

      return {
        success: true,
        checked_in: updated.checked_in,
        checked_in_at: updated.checked_in_at ? updated.checked_in_at.toISOString() : null,
        message: checkedIn ? 'Passenger checked-in successfully' : 'Check-in reverted',
      };
    }

    // 4. Check TripMember (exact trip_id/user_id pair from the manifest ticket id)
    const memberKey = parseMemberTicketId(ticketId);
    if (memberKey) {
      const member = await prisma.tripMember.findUnique({
        where: { trip_id_user_id: { trip_id: memberKey.tripId, user_id: memberKey.userId } },
        include: { trip: true },
      }).catch(() => null);

      if (member) {
        const isAuthorized = await this.checkHostOperatorAuth(hostUserId, member.trip?.host_profile_id, member.trip?.leader_id);
        if (!isAuthorized) {
          throw httpError(403, 'Unauthorized: Insufficient permissions to check in this member ticket');
        }

        await prisma.tripMember.update({
          where: {
            trip_id_user_id: {
              trip_id: member.trip_id,
              user_id: member.user_id,
            },
          },
          data: {
            status: checkedIn ? 'checked_in' : 'active',
          },
        });

        return {
          success: true,
          checked_in: checkedIn,
          checked_in_at: checkedIn ? new Date().toISOString() : null,
          message: checkedIn ? 'Passenger checked-in successfully' : 'Check-in reverted',
        };
      }
    }

    // Not found in any entity -> throw 404
    throw httpError(404, 'Ticket or booking not found');
  }

  /**
   * 9. Get Scheduled Departures for Agency
   */
  static async getAgencyDepartures(hostUserId: string, tripId?: string) {
    if (!hostUserId) {
      throw httpError(401, 'Authentication required');
    }

    let hostProfile = await prisma.hostProfile.findUnique({
      where: { user_id: hostUserId },
    }).catch(() => null);

    if (!hostProfile) {
      const membership = await prisma.businessMember.findFirst({
        where: { user_id: hostUserId, status: 'ACTIVE' },
        include: { host: true },
      }).catch(() => null);
      if (membership?.host) {
        hostProfile = membership.host;
      }
    }

    const whereTrip: any = {
      OR: [
        { leader_id: hostUserId, creator_type: 'PROFESSIONAL' },
        ...(hostProfile ? [{ host_profile_id: hostProfile.host_id }] : []),
      ],
      creator_type: { not: 'INDIVIDUAL' },
    };

    if (tripId) {
      whereTrip.trip_id = tripId;
    }

    const trips = await prisma.trip.findMany({
      where: whereTrip,
      include: {
        members: { where: { request_status: { in: ['approved', 'active'] } } },
      },
      orderBy: { travel_date: 'asc' },
    }).catch(() => []);

    const legacyDepartures = trips.map((t) => {
      const bookedCount = t.members.length;
      const totalSeats = t.max_members || 0;
      const isSoldOut = totalSeats > 0 && bookedCount >= totalSeats;

      let computedStatus = 'OPEN';
      if (t.status === 'completed') {
        computedStatus = 'COMPLETED';
      } else if (t.status === 'cancelled') {
        computedStatus = 'CANCELLED';
      } else if (t.joining_open === false) {
        computedStatus = 'CLOSED';
      } else if (t.status === 'planning') {
        computedStatus = 'PLANNING';
      } else if (!t.travel_date || totalSeats <= 0) {
        computedStatus = 'DRAFT';
      } else if (isSoldOut) {
        computedStatus = 'SOLD_OUT';
      }

      return {
        departure_id: `dep_${t.trip_id}`,
        trip_id: t.trip_id,
        trip_name: t.name,
        travel_date: t.travel_date || null,
        travel_time: t.travel_time || null,
        start_location: t.start_location || null,
        destination: t.destination || 'Destination',
        total_seats: totalSeats,
        booked_seats: bookedCount,
        available_seats: totalSeats > 0 ? Math.max(0, totalSeats - bookedCount) : 0,
        price_per_person: Number(t.price_per_person || 0),
        status: computedStatus,
        is_legacy: true,
        created_at: t.created_at ? t.created_at.toISOString() : new Date().toISOString(),
      };
    });

    // Query canonical Tour departures for this host if applicable
    let canonicalDepartures: any[] = [];
    if (hostProfile) {
      const tourDeps = await prisma.departure.findMany({
        where: {
          tour: { host_id: hostProfile.host_id },
        },
        include: {
          tour: {
            select: {
              tour_id: true,
              title: true,
              start_city: true,
              destination_city: true,
            },
          },
        },
        orderBy: { start_date: 'asc' },
      }).catch(() => []);

      canonicalDepartures = tourDeps.map((d) => ({
        departure_id: d.departure_id,
        trip_id: d.tour_id,
        trip_name: d.tour.title,
        travel_date: d.start_date.toISOString().split('T')[0],
        travel_time: d.start_date.toTimeString().slice(0, 5),
        start_location: d.tour.start_city || null,
        destination: d.tour.destination_city || 'Destination',
        total_seats: d.total_seats,
        booked_seats: d.booked_seats,
        available_seats: Math.max(0, d.total_seats - d.booked_seats),
        price_per_person: Number(d.price_paise) / 100,
        status: d.status,
        is_legacy: false,
        created_at: d.created_at ? d.created_at.toISOString() : new Date().toISOString(),
      }));
    }

    if (tripId && legacyDepartures.length === 0 && canonicalDepartures.length === 0) {
      const parentTrip = await prisma.trip.findUnique({
        where: { trip_id: tripId },
      }).catch(() => null) || await prisma.trip.findFirst({
        where: { trip_id: tripId },
      }).catch(() => null);

      if (parentTrip) {
        throw httpError(403, 'Unauthorized: Insufficient permissions to view departures for this trip');
      }

      const tour = await prisma.tour.findUnique({ where: { tour_id: tripId } }).catch(() => null);
      if (tour) {
        throw httpError(403, 'Unauthorized: Insufficient permissions to view departures for this tour');
      }

      throw httpError(404, 'Trip or tour not found');
    }

    return [...legacyDepartures, ...canonicalDepartures];
  }

  /**
   * 10. Create a New Trip Departure
   */
  static async createTripDeparture(hostUserId: string, tripId: string, payload: any) {
    if (!hostUserId) {
      throw httpError(401, 'Authentication required');
    }

    const parentTrip = await prisma.trip.findUnique({
      where: { trip_id: tripId },
    });

    if (!parentTrip) {
      throw httpError(404, 'Parent trip not found');
    }

    if (parentTrip.leader_id || parentTrip.host_profile_id) {
      const isAuthorized = await this.checkHostOperatorAuth(
        hostUserId,
        parentTrip.host_profile_id,
        parentTrip.leader_id
      );
      if (!isAuthorized) {
        throw httpError(403, 'Unauthorized: Insufficient permissions to schedule departures for this trip');
      }
    }

    const departureId = `dep_${tripId}_${Date.now()}`;
    const newTravelDate = payload.travel_date || parentTrip.travel_date;
    const newTravelTime = payload.travel_time || parentTrip.travel_time;
    const newTotalSeats = payload.total_seats || parentTrip.max_members || 20;
    const newPrice = payload.price_per_person !== undefined ? payload.price_per_person : Number(parentTrip.price_per_person || 0);

    // Durably update parent trip or persist schedule
    if (payload.travel_date || payload.total_seats || payload.price_per_person !== undefined) {
      await prisma.trip.update({
        where: { trip_id: tripId },
        data: {
          travel_date: newTravelDate,
          travel_time: newTravelTime,
          max_members: newTotalSeats,
          price_per_person: newPrice,
          joining_open: true,
        },
      }).catch(() => null);
    }

    if (parentTrip.host_profile_id) {
      redisManager.del(`cache:agency:manifest:${hostUserId}:all`).catch(() => { });
      import('./agency-dashboard.service.js')
        .then(({ AgencyDashboardService }) => AgencyDashboardService.invalidateDashboardCache(parentTrip.host_profile_id!))
        .catch(() => { });
    }

    return {
      success: true,
      departure: {
        departure_id: departureId,
        trip_id: tripId,
        trip_name: parentTrip.name,
        travel_date: newTravelDate,
        travel_time: newTravelTime,
        total_seats: newTotalSeats,
        booked_seats: 0,
        available_seats: newTotalSeats,
        price_per_person: newPrice,
        status: 'OPEN',
      },
      message: 'New tour departure scheduled successfully',
    };
  }

  /** Seats still bookable: capacity minus confirmed bookings and unexpired holds. Call under the trip row lock. */
  private static async availableSeats(
    tx: Pick<typeof prisma, 'paymentOrder' | 'tripMember'>,
    tripId: string,
    totalCapacity: number,
    now: Date,
  ): Promise<number> {
    const paidOrdersAgg = await tx.paymentOrder.aggregate({
      where: { event_id: tripId, status: 'paid', reservation_status: 'confirmed' },
      _sum: { ticket_count: true },
    });
    const memberRowsCount = await tx.tripMember.count({
      where: { trip_id: tripId, request_status: { in: ['approved', 'active'] } },
    });
    const activeHoldsAgg = await tx.paymentOrder.aggregate({
      where: { event_id: tripId, reservation_status: 'reserved', expires_at: { gt: now } },
      _sum: { ticket_count: true },
    });
    const bookedCount = Math.max(paidOrdersAgg._sum?.ticket_count || 0, memberRowsCount);
    return Math.max(0, totalCapacity - bookedCount - (activeHoldsAgg._sum?.ticket_count || 0));
  }

  /**
   * Helper: Broadcast live real-time inventory snapshot via Redis/WebSocket
   */
  private static async broadcastInventoryUpdate(tripId: string) {

    try {
      const trip = await prisma.trip.findUnique({
        where: { trip_id: tripId },
        include: { members: { where: { request_status: { in: ['approved', 'active'] } } } },
      });
      if (!trip) return;

      const totalCapacity = trip.max_members || 20;
      const now = new Date();

      const paidOrdersAgg = await prisma.paymentOrder.aggregate({
        where: {
          event_id: tripId,
          status: 'paid',
          reservation_status: 'confirmed',
        },
        _sum: { ticket_count: true },
      });
      const paidSeats = paidOrdersAgg._sum?.ticket_count || 0;
      const bookedQuantity = Math.max(paidSeats, trip.members?.length || 0);

      const activeHolds = await prisma.paymentOrder.aggregate({
        where: {
          event_id: tripId,
          reservation_status: 'reserved',
          expires_at: { gt: now },
        },
        _sum: { ticket_count: true },
      });

      const heldQuantity = activeHolds._sum?.ticket_count || 0;
      const availableQuantity = Math.max(0, totalCapacity - heldQuantity - bookedQuantity);
      const evalStatus = evaluateTripBookingStatus({
        ...trip,
        booked_quantity: bookedQuantity,
        member_count: bookedQuantity,
      });

      await publishWsEvent('trip_inventory', tripId, {
        type: 'TRIP_INVENTORY_UPDATED',
        payload: {
          tripId,
          trip_id: tripId,
          bookingStatus: evalStatus.booking_status,
          joiningOpen: evalStatus.joining_open,
          totalCapacity,
          heldQuantity,
          bookedQuantity,
          availableQuantity,
          price_per_person: trip.price_per_person || 0,
        },
      });
    } catch {
      /* ignore */
    }
  }

  /**
   * Create Manual / External Booking for Tour Operator
   * - Consumes inventory from the exact same shared capacity lock
   * - Resolves existing traveler or creates guest traveler
   * - Generates digital ticket pass with QR code
   * - Records audit trail
   */
  static async createManualAgencyBooking(
    tripId: string,
    operatorUserId: string,
    params: {
      booking_source?: 'MANUAL' | 'EXTERNAL' | 'MYGROUPTRIP';
      sales_channel?: string;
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
      payment_method?: string;
      transaction_ref?: string;
    }
  ) {
    // 1. Verify trip exists and operator owns/manages the trip
    const trip = await prisma.trip.findUnique({
      where: { trip_id: tripId },
      include: { host_profile: true },
    });

    if (!trip) {
      // 1B. Check if this is a Canonical Tour Departure
      const departure = await prisma.departure.findUnique({
        where: { departure_id: tripId },
        select: { departure_id: true },
      });

      if (departure) {
        const { TourBookingService } = await import('../tours/tour-booking.service.js');
        return TourBookingService.createManualDepartureBooking(departure.departure_id, operatorUserId, params as any);
      }

      // 1C. Check if this is a Tour ID
      const tour = await prisma.tour.findUnique({
        where: { tour_id: tripId },
        include: {
          departures: {
            where: { status: { in: ['OPEN', 'SOLD_OUT'] } },
            orderBy: { start_date: 'asc' },
          },
        },
      });

      if (tour) {
        if (tour.departures.length === 1) {
          const { TourBookingService } = await import('../tours/tour-booking.service.js');
          return TourBookingService.createManualDepartureBooking(tour.departures[0].departure_id, operatorUserId, params as any);
        } else if (tour.departures.length > 1) {
          throw httpError(400, `Tour '${tour.title}' has multiple scheduled departures (${tour.departures.length}). Please specify the exact departure_id to record a booking.`);
        } else {
          throw httpError(400, `Tour '${tour.title}' has no scheduled departures.`);
        }
      }

      throw httpError(404, 'Departure not found');
    }

    const hostId = trip.host_profile_id || trip.host_profile?.host_id;
    const isOwner = trip.leader_id === operatorUserId || trip.host_profile?.user_id === operatorUserId;

    if (!isOwner) {
      const isTeamMember = await prisma.businessMember.findFirst({
        where: { host_id: hostId, user_id: operatorUserId, status: 'ACTIVE' },
      });
      const user = await prisma.user.findUnique({ where: { user_id: operatorUserId } });
      const isAdmin = hasFullAdminAccess(user);

      if (!isTeamMember && !isAdmin) {
        throw httpError(403, 'Unauthorized: You do not have permission to manage bookings for this departure.');
      }
    }

    const seatsRequested = Math.max(1, params.seats || 1);
    const unitPrice = params.unit_price !== undefined ? params.unit_price : (Number(trip.price_per_person) || 0);
    const totalAmount = params.total_amount !== undefined ? params.total_amount : (unitPrice * seatsRequested);
    const amountReceived = params.amount_received !== undefined ? params.amount_received : (params.payment_status === 'paid' ? totalAmount : 0);
    const balanceAmount = Math.max(0, totalAmount - amountReceived);

    const cleanPhone = params.passenger_phone.replace(/\D/g, '').slice(-10);

    // 2. Atomic Inventory Lock & Validation
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "trip_id" FROM "trips" WHERE "trip_id" = ${tripId} FOR UPDATE`;

      const availableSeats = await this.availableSeats(tx, tripId, trip.max_members || 20, new Date());

      if (seatsRequested > availableSeats) {
        throw httpError(400, `Cannot book ${seatsRequested} seat${seatsRequested > 1 ? 's' : ''}. Only ${availableSeats} seat${availableSeats > 1 ? 's' : ''} available.`);
      }

      // 3. Resolve Passenger User (Existing user or Guest user)
      let targetUserId: string;
      const cleanEmail = (params.passenger_email || '').trim().toLowerCase();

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
      } else {
        // Create lightweight guest user record; ids and placeholder emails must not embed contact data.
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

      const orderId = genOrderId();
      const uniqueOrderId = `MAN_${tripId}_${targetUserId.slice(-6)}_${Date.now()}`;
      const orderRef = await genUniqueReference('P', async (candidate) => {
        const existing = await tx.paymentOrder.findUnique({
          where: { order_reference: candidate },
          select: { order_id: true },
        });
        return !!existing;
      });
      const bookingRef = legacyOrderBookingReference(orderId);

      // 4. Create PaymentOrder
      const paymentOrder = await tx.paymentOrder.create({
        data: {
          order_id: orderId,
          order_reference: orderRef,
          event_id: tripId,
          trip_id: tripId,
          user_id: targetUserId,
          ticket_type_id: trip.vehicle_type || 'standard',
          ticket_count: seatsRequested,
          amount: totalAmount,
          razorpay_order_id: uniqueOrderId,
          status: (params.payment_status === 'pending' && amountReceived === 0) ? 'created' : 'paid',
          reservation_status: 'confirmed',
          expires_at: null,
        },
      });

      // 5. Create PaymentTransaction record if funds received
      if (amountReceived > 0) {
        await tx.paymentTransaction.create({
          data: {
            order_id: orderId,
            payment_id: params.transaction_ref || `tx_man_${Date.now()}`,
            razorpay_signature: `MANUAL_${params.payment_method || 'UPI'}`,
            amount: amountReceived,
            currency: 'INR',
            status: 'success',
          },
        });
      }

      // 6. Upsert into TripMember
      await tx.tripMember.upsert({
        where: {
          trip_id_user_id: {
            trip_id: tripId,
            user_id: targetUserId,
          },
        },
        create: {
          trip_id: tripId,
          user_id: targetUserId,
          name: params.passenger_name.trim(),
          role: 'member',
          status: 'active',
          request_status: 'approved',
          vehicle_type: trip.vehicle_type || 'Bus',
          joined_at: new Date(),
        },
        update: {
          status: 'active',
          request_status: 'approved',
        },
      });

      const qr_code_hash = `pass_MAN_${orderRef}_${cleanPhone.slice(-4) || '0000'}`;

      return {
        paymentOrder,
        targetUserId,
        orderId,
        orderRef,
        bookingRef,
        uniqueOrderId,
        qr_code_hash,
      };
    });

    // 7. Audit Log
    const operatorUser = await prisma.user.findUnique({ where: { user_id: operatorUserId } });
    await prisma.adminAuditLog.create({
      data: {
        admin_id: operatorUserId,
        admin_name: operatorUser?.name || 'Tour Operator',
        action: 'MANUAL_BOOKING_CREATED',
        target_type: 'TRIP',
        target_id: tripId,
        details: `Created manual booking for ${params.passenger_name} (${seatsRequested} seat(s)) on ${trip.name}. Order Ref: ${result.orderRef}. Booking Ref: ${result.bookingRef}. Source: ${params.booking_source || 'MANUAL'}. Received: ₹${amountReceived}/₹${totalAmount}.`,
      },
    }).catch(() => { });

    // Broadcast live inventory update
    await this.broadcastInventoryUpdate(tripId).catch(() => { });

    // Invalidate dashboard cache immediately so UI reflects updated numbers
    if (hostId) {
      const { AgencyDashboardService } = await import('./agency-dashboard.service.js');
      await AgencyDashboardService.invalidateDashboardCache(hostId).catch(() => { });
    }

    return {
      success: true,
      booking_id: result.orderId,
      booking_reference: result.bookingRef,
      booking_code: result.bookingRef,
      order_id: result.orderId,
      order_reference: result.orderRef,
      ticket_code: null,
      trip_id: tripId,
      trip_name: trip.name,
      passenger_name: params.passenger_name,
      passenger_phone: params.passenger_phone,
      passenger_email: params.passenger_email || '',
      seats: seatsRequested,
      seat_numbers: params.seat_numbers || [],
      booking_source: params.booking_source || 'MANUAL',
      sales_channel: params.sales_channel || 'WHATSAPP',
      total_amount: totalAmount,
      amount_received: amountReceived,
      balance_amount: balanceAmount,
      payment_status: params.payment_status || 'paid',
      payment_method: params.payment_method || 'UPI',
      qr_code_hash: result.qr_code_hash,
      created_at: new Date().toISOString(),
    };
  }

  /**
   * Search traveler by phone or email with scoped auto-complete and PII protection
   */
  static async lookupTraveler(query: string, hostUserId?: string) {
    if (!hostUserId) {
      throw httpError(401, 'Authentication required');
    }

    // 1. Verify caller is a registered host, agency operator, or platform admin
    let hostProfile = await prisma.hostProfile.findUnique({
      where: { user_id: hostUserId },
    }).catch(() => null);

    if (!hostProfile) {
      const membership = await prisma.businessMember.findFirst({
        where: { user_id: hostUserId, status: 'ACTIVE' },
        include: { host: true },
      }).catch(() => null);
      if (membership?.host) {
        hostProfile = membership.host;
      }
    }

    const caller = await prisma.user.findUnique({
      where: { user_id: hostUserId },
      select: { role: true, admin_role: true, admin_role_id: true },
    }).catch(() => null);

    const isAdmin = hasFullAdminAccess(caller);

    if (!hostProfile && !isAdmin) {
      throw httpError(403, 'Unauthorized: Only verified hosts or agency operators can access traveler lookup');
    }

    const q = (query || '').trim();
    if (!q || q.length < 3) return { travelers: [] };

    // 2. Identify customer user IDs associated with this host
    const hostProfileId = hostProfile?.host_id;
    const customerUserIds = new Set<string>();

    if (hostProfileId) {
      // Find trips belonging to host
      const trips = await prisma.trip.findMany({
        where: {
          OR: [
            { host_profile_id: hostProfileId },
            { leader_id: hostUserId, creator_type: 'PROFESSIONAL' },
          ],
          creator_type: { not: 'INDIVIDUAL' },
        },
        select: { trip_id: true },
      }).catch(() => []);

      const tripIds = trips.map((t) => t.trip_id);

      if (tripIds.length > 0) {
        const [orders, members] = await Promise.all([
          prisma.paymentOrder.findMany({
            where: { event_id: { in: tripIds } },
            select: { user_id: true },
          }).catch(() => []),
          prisma.tripMember.findMany({
            where: { trip_id: { in: tripIds } },
            select: { user_id: true },
          }).catch(() => []),
        ]);

        orders.forEach((o) => customerUserIds.add(o.user_id));
        members.forEach((m) => customerUserIds.add(m.user_id));
      }

      // Also check Tour bookings for this host
      const tourBookings = await prisma.tourTicket.findMany({
        where: {
          booking: {
            items: {
              some: {
                departure: {
                  tour: {
                    host_id: hostProfileId,
                  },
                },
              },
            },
          },
        },
        select: {
          booking: {
            select: { user_id: true },
          },
        },
      }).catch(() => []);

      tourBookings.forEach((tb) => {
        if (tb.booking?.user_id) customerUserIds.add(tb.booking.user_id);
      });
    }

    // 3. Perform scoped search
    const cleanDigits = q.replace(/\D/g, '');
    const isExactPhone = cleanDigits.length >= 10;
    const isExactEmail = q.includes('@') && q.includes('.');

    const customerList = Array.from(customerUserIds);
    const conditions: any[] = [];

    // Condition A: Search among existing customers of this agency
    if (customerList.length > 0) {
      conditions.push({
        user_id: { in: customerList },
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q, mode: 'insensitive' } },
        ],
      });
    }

    // Condition B: Exact match on phone or email for new users
    if (isExactPhone || isExactEmail || isAdmin) {
      const exactOr: any[] = [];
      if (isExactPhone) {
        exactOr.push({ phone: { contains: cleanDigits.slice(-10) } });
      }
      if (isExactEmail) {
        exactOr.push({ email: { equals: q, mode: 'insensitive' } });
      }
      if (isAdmin && !isExactPhone && !isExactEmail) {
        exactOr.push({ name: { contains: q, mode: 'insensitive' } });
        exactOr.push({ email: { contains: q, mode: 'insensitive' } });
        exactOr.push({ phone: { contains: q, mode: 'insensitive' } });
      }

      if (exactOr.length > 0) {
        conditions.push({
          OR: exactOr,
        });
      }
    }

    if (conditions.length === 0) {
      return { travelers: [] };
    }

    const matchedUsers = await prisma.user.findMany({
      where: {
        OR: conditions,
      },
      select: {
        user_id: true,
        name: true,
        email: true,
        phone: true,
        picture: true,
      },
      take: 5,
    });

    // 4. Protect PII: If user is not an existing customer and caller is not admin, mask phone & email
    const travelers = matchedUsers.map((u) => {
      const isCustomer = customerUserIds.has(u.user_id) || isAdmin;
      return {
        user_id: u.user_id,
        name: u.name,
        email: isCustomer ? u.email : (u.email ? maskIdentifier(u.email) : ''),
        phone: isCustomer ? u.phone : (u.phone ? maskIdentifier(u.phone) : ''),
        picture: u.picture,
        is_existing_customer: isCustomer,
      };
    });

    return { travelers };
  }
}
