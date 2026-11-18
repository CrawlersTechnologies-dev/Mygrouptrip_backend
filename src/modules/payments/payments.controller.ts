import { FastifyRequest } from 'fastify';
import { PaymentsService } from './payments.service.js';
import { WebhookService } from './webhook.service.js';
import { paymentOrderHistoryStatus } from './payment-order-status.js';
import { cashfreePgEnvironment } from '../../integrations/cashfree/environment.js';
import { EventsService } from '../events/events.service.js';
import { requireUser } from '../../middleware/auth.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { env } from '../../config/env.js';
import { httpError } from '../../utils/httpError.js';
import { assertUserCannotBookOwnBusinessInventory } from '../../shared/auth/rbac.service.js';
import {
  gen16DigitOrderReference,
  genBookingReference,
  genTicketCode,
  genTicketId,
  genOrderId,
  genBookingId,
  genId,
  legacyOrderBookingReference,
  genUniqueReference,
} from '../../utils/ids.js';
import { BOOKING_STATUSES, PAYMENT_STATUSES, EVENT_STATUSES, normalizeRole } from '../../utils/roles.js';
import { AgencyBookingService } from '../agency/agency-booking.service.js';

export class PaymentsController {
  static async createPaymentOrder(request: FastifyRequest) {
    const { event_id } = request.params as { event_id: string };
    const body = request.body as any;
    const user = requireUser(request);

    // 1. Participant Details & Phone Number Validation
    const rawPhone = (body.participant_phone || user.phone || (user as any).phone_number || '').toString().trim();
    const cleanPhone = rawPhone.replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 10 || cleanPhone.length > 12) {
      throw httpError(400, 'A valid 10-digit mobile phone number is required for ticket booking');
    }

    const savePhone = body.save_phone_number === true || body.save_phone_number === 'true';
    if (savePhone && cleanPhone) {
      await prisma.user.update({
        where: { user_id: user.user_id },
        data: { phone: cleanPhone },
      }).catch(() => { });
    }

    // Fetch ticket type and event details
    const ticketType = body.ticket_type_id
      ? await prisma.eventTicketType.findUnique({ where: { ticket_type_id: body.ticket_type_id } })
      : null;

    const event = await prisma.communityEvent.findUnique({
      where: { event_id },
    });

    if (!event) {
      throw httpError(404, 'Event not found');
    }

    // Check host ownership guard
    await assertUserCannotBookOwnBusinessInventory(user.user_id, {
      ownerUserId: event.host_id,
      resourceType: 'event',
    });

    if (event.allow_booking === false || [EVENT_STATUSES.BOOKING_CLOSED, EVENT_STATUSES.DRAFT].includes(normalizeRole(event.status) as any)) {
      throw httpError(400, 'Ticket booking is currently closed for this event');
    }

    if (!ticketType || ticketType.event_id !== event_id) {
      throw httpError(400, 'Please select a valid ticket for this event.');
    }
    const ticketCount = Number(body.ticket_count ?? 1);
    if (!Number.isSafeInteger(ticketCount) || ticketCount < 1 || ticketCount > 100) {
      throw httpError(400, 'Please choose a whole number of tickets between 1 and 100.');
    }
    const unitPrice = Number(ticketType.price);
    if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isSafeInteger(Math.round(unitPrice * 100) * ticketCount)) {
      throw httpError(400, 'Ticket pricing is unavailable. Please contact support.');
    }
    if (ticketCount > ticketType.quantity - ticketType.quantity_sold - (ticketType.reserved_quantity || 0)) {
      throw httpError(409, 'Not enough tickets remain. Please choose fewer tickets.');
    }
    const totalPrice = unitPrice * ticketCount;
    const isFree = totalPrice === 0;

    const commissionRate = event?.commission_rate || 5.0;
    const commissionAmount = Number(((totalPrice * commissionRate) / 100).toFixed(2));
    const settlementAmount = Number((totalPrice - commissionAmount).toFixed(2));

    let razorpayOrderId = `free_order_${Date.now()}_${user.user_id.slice(-6)}`;
    let amountInPaise = 0;
    const key_id = env.RAZORPAY_KEY_ID;
    let gatewayOrder: Awaited<ReturnType<typeof PaymentsService.createGatewayOrder>> | undefined;

    if (!isFree) {
      amountInPaise = Math.round(totalPrice * 100);
      const order = await PaymentsService.createGatewayOrder({
        amountInPaise,
        currency: 'INR',
        receipt: genOrderId(),
        customer: { id: user.user_id, name: user.name || undefined, email: user.email || undefined, phone: cleanPhone },
      });
      if (!order.providerOrderId || order.amount !== amountInPaise || order.currency !== 'INR' ||
          (order.provider === 'cashfree' && !order.paymentSessionId)) {
        throw httpError(502, 'Payment checkout could not be created. Please try again.');
      }
      gatewayOrder = order;
      razorpayOrderId = order.providerOrderId;
    }

    const targetTicketTypeId = ticketType.ticket_type_id;

    const orderRef = await genUniqueReference('P', async (candidate) => {
      const existing = await prisma.paymentOrder.findUnique({
        where: { order_reference: candidate },
        select: { order_id: true },
      });
      return !!existing;
    });

    // Create Immutable PaymentOrder record
    const paymentOrderData = {
        order_id: genOrderId(),
        order_reference: orderRef,
        event_id,
        user_id: user.user_id,
        ticket_type_id: targetTicketTypeId,
        ticket_count: ticketCount,
        amount: totalPrice,
        razorpay_order_id: razorpayOrderId,
        status: (isFree ? PAYMENT_STATUSES.PAID : PAYMENT_STATUSES.CREATED).toLowerCase(),
        payment_provider: gatewayOrder?.provider || null,
        expires_at: isFree ? null : new Date(Date.now() + 10 * 60 * 1000),
    };

    if (isFree) {
      const result = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT ticket_type_id FROM event_ticket_types WHERE ticket_type_id = ${targetTicketTypeId} FOR UPDATE`;
        const currentTicket = await tx.eventTicketType.findUnique({ where: { ticket_type_id: targetTicketTypeId } });
        if (!currentTicket || currentTicket.event_id !== event_id || Number(currentTicket.price) !== unitPrice ||
            currentTicket.quantity_sold + (currentTicket.reserved_quantity || 0) + ticketCount > currentTicket.quantity) {
          throw httpError(409, 'Ticket availability changed. Please refresh and try again.');
        }
        const paymentOrderRecord = await tx.paymentOrder.create({ data: paymentOrderData });
        const booking = await tx.eventBooking.upsert({
          where: {
            booking_id: `bk_${event_id}_${user.user_id}_${targetTicketTypeId}`,
          },
          create: {
            booking_id: `bk_${event_id}_${user.user_id}_${targetTicketTypeId}`,
            order_reference: orderRef,
            booking_reference: await genUniqueReference('B', async (candidate) => {
              const existing = await tx.eventBooking.findUnique({
                where: { booking_reference: candidate },
                select: { booking_id: true },
              });
              return !!existing;
            }),
            event_id,
            user_id: user.user_id,
            ticket_type_id: targetTicketTypeId,
            ticket_count: ticketCount,
            unit_price_snapshot: unitPrice,
            total_price: totalPrice,
            commission_amount: commissionAmount,
            settlement_amount: settlementAmount,
            status: 'confirmed',
            payment_status: 'completed',
            razorpay_order_id: razorpayOrderId,
            qr_code_hash: `pass_${orderRef}_${user.user_id.slice(-6)}`,
            snapshot_title: event?.title || 'Community Event',
            snapshot_venue: event?.venue_name || '',
            snapshot_start_date: event?.start_date || '',
            snapshot_start_time: event?.start_time || '09:00',
            participant_name: (Array.isArray(body.attendee_names) && (body.attendee_names[0] || '').trim())
              ? (body.attendee_names[0] || '').trim()
              : (body.participant_name || user.name || '').trim(),
            participant_email: (Array.isArray(body.attendee_emails) && (body.attendee_emails[0] || '').trim())
              ? (body.attendee_emails[0] || '').trim()
              : (body.participant_email || user.email || '').trim(),
            participant_phone: cleanPhone,
          },
          update: {
            ticket_count: { increment: ticketCount },
            total_price: { increment: totalPrice },
            commission_amount: { increment: commissionAmount },
            settlement_amount: { increment: settlementAmount },
            participant_phone: cleanPhone || undefined,
            status: 'confirmed',
          },
        });

        await tx.paymentOrder.update({
          where: { order_id: paymentOrderRecord.order_id },
          data: { booking_id: booking.booking_id },
        });

        const batch = await tx.ticketBatch.create({
          data: {
            batch_id: genId('batch', 12),
            booking_id: booking.booking_id,
            payment_order_id: paymentOrderRecord.order_id,
            quantity: ticketCount,
          },
        });

        const attendeeTicketsData = Array.from({ length: ticketCount }).map((_, idx) => {
          const tktCode = genTicketCode();
          const names = Array.isArray(body.attendee_names) ? body.attendee_names : [];
          const emails = Array.isArray(body.attendee_emails) ? body.attendee_emails : [];
          const resolvedName = (names[idx] || '').trim()
            || (idx === 0 ? (body.participant_name || user.name || '').trim() : '');
          const resolvedEmail = (emails[idx] || '').trim()
            || (idx === 0 ? (body.participant_email || user.email || '').trim() : '');
          return {
            ticket_id: genTicketId(),
            ticket_code: tktCode,
            batch_id: batch.batch_id,
            booking_id: booking.booking_id,
            event_id,
            ticket_type_id: targetTicketTypeId,
            user_id: user.user_id,
            qr_code_hash: `qr_${tktCode}_${user.user_id.slice(-4)}_${idx}`,
            attendee_name: resolvedName || null,
            attendee_email: resolvedEmail || null,
            ticket_status: 'active',
          };
        });

        await tx.attendeeTicket.createMany({
          data: attendeeTicketsData,
        });

        if (targetTicketTypeId) {
          await tx.eventTicketType.update({
            where: { ticket_type_id: targetTicketTypeId },
            data: { quantity_sold: { increment: ticketCount } },
          });
        }

        return booking;
      });

      await EventsService.evictEventCache().catch(() => { });

      return {
        free_event: true,
        verified: true,
        status: BOOKING_STATUSES.CONFIRMED,
        booking_id: result.booking_id,
        order_id: razorpayOrderId,
        razorpay_order_id: razorpayOrderId,
        amount_in_paise: 0,
        currency: 'INR',
        key_id,
        booking: result,
      };
    }

    const paymentOrderRecord = await prisma.paymentOrder.create({ data: paymentOrderData });
    return {
      free_event: false,
      payment_provider: gatewayOrder?.provider,
      payment_session_id: gatewayOrder?.paymentSessionId,
      cashfree_env: cashfreePgEnvironment(),
      expires_at: paymentOrderRecord.expires_at?.toISOString() ?? null,
      provider_order_id: razorpayOrderId,
      booking_id: `pending_${paymentOrderRecord.order_id}`,
      order_id: razorpayOrderId,
      razorpay_order_id: razorpayOrderId,
      amount_in_paise: amountInPaise,
      currency: 'INR',
      key_id,
      payment_order: paymentOrderRecord,
    };
  }

  static async verifyPayment(request: FastifyRequest) {
    const { order_id, razorpay_order_id, razorpay_payment_id, razorpay_signature } = request.body as any;
    const rzpOrderId = order_id || razorpay_order_id;

    const user = requireUser(request);
    const order = await prisma.paymentOrder.findUnique({ where: { razorpay_order_id: rzpOrderId } });
    if (!order || order.user_id !== user.user_id || order.event_id !== (request.params as { event_id: string }).event_id) {
      throw httpError(404, 'Payment order not found. Please check My Tickets.');
    }
    return PaymentsService.fulfillOrder(rzpOrderId, razorpay_payment_id, razorpay_signature);
  }

  static async handleWebhook(request: FastifyRequest) {
    const signature = request.headers['x-razorpay-signature'] as string | undefined;
    const rawBody = (request as any).rawBody || JSON.stringify(request.body);
    return PaymentsService.handleWebhook(rawBody, signature, request.body);
  }

  static async handleCashfreeWebhook(request: FastifyRequest) {
    const signature = request.headers['x-webhook-signature'] as string | undefined;
    const timestamp = request.headers['x-webhook-timestamp'] as string | undefined;
    const rawBody = (request as any).rawBody || JSON.stringify(request.body);
    return WebhookService.handleCashfreeWebhook(rawBody, signature, timestamp, request.body);
  }

  static async reconcilePayment(request: FastifyRequest) {
    const { order_id } = request.params as { order_id: string };
    const user = requireUser(request);
    return PaymentsService.reconcilePaymentOrder(order_id, user.user_id);
  }

  static async getPaymentHistory(request: FastifyRequest) {
    const user = requireUser(request);

    // 1. Fetch user payment orders
    const orders = await prisma.paymentOrder.findMany({
      where: {
        user_id: user.user_id,
      },
      include: {
        trip: {
          include: {
            host_profile: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    const orderIds = orders.map((o) => o.order_id);
    const orderRzpIds = orders.map((o) => o.razorpay_order_id).filter(Boolean);

    // 2. Fetch associated payment transactions
    const transactions = await prisma.paymentTransaction.findMany({
      where: {
        OR: [
          { order_id: { in: orderIds } },
          { order_id: { in: orderRzpIds } },
        ],
      },
    });
    const txMap = new Map<string, typeof transactions[0]>();
    for (const tx of transactions) {
      txMap.set(tx.order_id, tx);
    }

    // 3. Fetch associated refunds
    const refunds = await prisma.refund.findMany({
      where: {
        OR: [
          { booking_id: { in: orderIds } },
          { user_id: user.user_id },
        ],
      },
    });
    const refundMap = new Map<string, typeof refunds[0]>();
    for (const r of refunds) {
      refundMap.set(r.booking_id, r);
    }

    // 4. Resolve candidate entities (trips, tours, events) across all order IDs
    const candidateIds = Array.from(
      new Set(
        orders
          .flatMap((o) => [o.trip_id, o.event_id])
          .filter((id): id is string => Boolean(id))
      )
    );

    let additionalTripsMap = new Map<string, any>();
    let additionalToursMap = new Map<string, any>();
    let additionalEventsMap = new Map<string, any>();

    if (candidateIds.length > 0) {
      const [addTrips, addTours, addEvents] = await Promise.all([
        prisma.trip.findMany({
          where: { trip_id: { in: candidateIds } },
          include: { host_profile: true },
        }),
        prisma.tour.findMany({
          where: { tour_id: { in: candidateIds } },
          include: { host: true },
        }),
        prisma.communityEvent.findMany({
          where: { event_id: { in: candidateIds } },
        }),
      ]);

      additionalTripsMap = new Map(addTrips.map((t) => [t.trip_id, t]));
      additionalToursMap = new Map(addTours.map((t) => [t.tour_id, t]));
      additionalEventsMap = new Map(addEvents.map((e) => [e.event_id, e]));
    }

    const history: any[] = [];
    const seenOrderKeys = new Set<string>();

    for (const order of orders) {
      const trip = order.trip || additionalTripsMap.get(order.trip_id || '') || additionalTripsMap.get(order.event_id || '');
      const tour = additionalToursMap.get(order.event_id || '') || additionalToursMap.get(order.trip_id || '');
      const event = additionalEventsMap.get(order.event_id || '') || additionalEventsMap.get(order.trip_id || '');

      const tx = txMap.get(order.order_id) || txMap.get(order.razorpay_order_id);
      const refund = refundMap.get(order.order_id) || refundMap.get(order.booking_id || '');

      const status = paymentOrderHistoryStatus(order, tx, refund);
      if (!status) continue;

      // Ensure stable 16-digit order reference
      const orderRef = order.order_reference || (await AgencyBookingService.ensureOrderReference(prisma, order)) || order.order_id;
      const bookingRef = legacyOrderBookingReference(order.order_id);

      let tripName = 'Trip Booking';
      let tripType = 'Tour Operator Departure';
      let destination = 'Destination';
      let startLocation = '';
      let travelDate = '';
      let coverUrl: string | undefined = undefined;
      let operatorName = 'Travel Agency';
      let unitPrice = order.amount / (order.ticket_count || 1);

      if (trip) {
        tripName = trip.name;
        tripType = trip.creator_type === 'PROFESSIONAL' || trip.professional_type === 'TOUR_OPERATOR'
          ? 'Tour Operator Departure'
          : 'Community Trip';
        destination = trip.destination || '';
        startLocation = trip.start_location || '';
        travelDate = trip.travel_date || '';
        coverUrl = trip.cover_url || undefined;
        operatorName = trip.host_profile?.display_name || trip.name;
        unitPrice = trip.price_per_person || unitPrice;
      } else if (tour) {
        tripName = tour.title;
        tripType = 'Tour Operator Departure';
        destination = tour.destination_city || tour.title;
        startLocation = tour.start_city || '';
        coverUrl = tour.cover_image_url || undefined;
        operatorName = tour.host?.display_name || 'Tour Operator';
      } else if (event) {
        tripName = event.title;
        tripType = 'Community Event';
        destination = event.city || event.venue_name || 'Event';
        startLocation = event.venue_name || '';
        travelDate = event.start_date || '';
        coverUrl = event.cover_thumbnail || event.banner_url || undefined;
        operatorName = event.title || 'Community Host';
      }

      const failureReason = status !== 'FAILED' ? undefined
        : order.status === 'expired' ? 'Payment was not completed before the seat hold expired'
        : order.status === 'cancelled' ? 'Checkout was cancelled'
        : tx?.status === 'failed' && order.status !== 'failed' ? 'Transaction failed during gateway processing'
        : 'Payment could not be completed or was rejected by bank';

      seenOrderKeys.add(order.order_id);
      if (order.razorpay_order_id) seenOrderKeys.add(order.razorpay_order_id);
      if (order.booking_id) seenOrderKeys.add(order.booking_id);

      history.push({
        payment_id: tx?.payment_id || order.provider_payment_id || order.razorpay_order_id || order.order_id,
        order_id: order.order_id,
        order_reference: orderRef,
        booking_id: order.booking_id || order.order_id,
        booking_reference: bookingRef,
        trip_id: trip?.trip_id || tour?.tour_id || event?.event_id || order.trip_id || order.event_id || order.order_id,
        trip_name: tripName,
        trip_type: tripType,
        destination,
        start_location: startLocation,
        travel_date: travelDate,
        cover_url: coverUrl,
        operator_name: operatorName,
        seats: order.ticket_count || 1,
        amount: order.amount,
        unit_price: unitPrice,
        currency: 'INR',
        payment_method: order.payment_provider
          ? `${order.payment_provider.toUpperCase()} Gateway`
          : (tx ? 'Online Gateway (UPI/Card/NetBanking)' : 'Razorpay / Cashfree'),
        status,
        booking_status: order.reservation_status === 'confirmed' || status === 'PAID'
          ? 'CONFIRMED'
          : ({ REFUNDED: 'CANCELLED', REFUND_PENDING: 'CANCELLED', PENDING: 'PENDING', FAILED: 'FAILED' } as const)[status],
        created_at: order.created_at.toISOString(),
        refund_amount: refund ? refund.amount : (status === 'REFUNDED' ? order.amount : 0),
        refund_reason: refund?.reason || undefined,
        refunded_at: refund?.processed_at?.toISOString() || undefined,
        failure_reason: failureReason,
      });
    }

    // 5. Also include canonical commercial Tour Bookings from prisma.booking
    const tourBookings = await prisma.booking.findMany({
      where: {
        user_id: user.user_id,
        status: { in: ['CONFIRMED', 'CANCELLED', 'REFUNDED'] },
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
      },
      orderBy: { created_at: 'desc' },
    });

    for (const b of tourBookings) {
      if (seenOrderKeys.has(b.booking_id) || (b.provider_order_id && seenOrderKeys.has(b.provider_order_id))) {
        continue;
      }
      seenOrderKeys.add(b.booking_id);
      if (b.provider_order_id) seenOrderKeys.add(b.provider_order_id);

      const firstItem = b.items[0];
      const departure = firstItem?.departure;
      const tour = departure?.tour;
      const totalSeats = b.items.reduce((acc, it) => acc + (it.quantity || 1), 0);
      const totalInr = Number(b.total_price_paise) / 100;

      let bookingPayStatus: 'PAID' | 'FAILED' | 'REFUNDED' = 'PAID';
      if (b.status === 'REFUNDED') {
        bookingPayStatus = 'REFUNDED';
      } else if (b.status === 'CANCELLED') {
        bookingPayStatus = 'FAILED';
      } else if (b.status === 'CONFIRMED') {
        bookingPayStatus = 'PAID';
      }

      history.push({
        payment_id: b.provider_payment_id || b.provider_order_id || b.booking_id,
        order_id: b.provider_order_id || b.booking_id,
        order_reference: b.booking_reference,
        booking_id: b.booking_id,
        booking_reference: b.booking_reference,
        trip_id: tour?.tour_id || b.booking_id,
        trip_name: tour?.title || 'Tour Booking',
        trip_type: 'Tour Operator Departure',
        destination: tour?.destination_city || tour?.title || 'Tour',
        start_location: tour?.start_city || '',
        travel_date: departure?.start_date ? departure.start_date.toISOString().split('T')[0] : '',
        cover_url: tour?.cover_image_url || undefined,
        operator_name: tour?.host?.display_name || 'Tour Operator',
        seats: totalSeats || 1,
        amount: totalInr,
        unit_price: totalSeats > 0 ? totalInr / totalSeats : totalInr,
        currency: b.currency || 'INR',
        payment_method: b.payment_provider ? `${b.payment_provider.toUpperCase()} Gateway` : 'Online Gateway',
        status: bookingPayStatus,
        booking_status: b.status === 'CONFIRMED' ? 'CONFIRMED' : (b.status === 'REFUNDED' ? 'CANCELLED' : b.status),
        created_at: b.created_at.toISOString(),
        refund_amount: bookingPayStatus === 'REFUNDED' ? totalInr : 0,
        refund_reason: undefined,
        refunded_at: undefined,
        failure_reason: b.status === 'CANCELLED' ? 'Booking cancelled' : undefined,
      });
    }

    // 6. Also include EventBookings from prisma.eventBooking
    const eventBookings = await prisma.eventBooking.findMany({
      where: {
        user_id: user.user_id,
      },
      include: {
        event: true,
      },
      orderBy: { created_at: 'desc' },
    });

    for (const eb of eventBookings) {
      if (seenOrderKeys.has(eb.booking_id) || (eb.razorpay_order_id && seenOrderKeys.has(eb.razorpay_order_id))) {
        continue;
      }
      seenOrderKeys.add(eb.booking_id);
      if (eb.razorpay_order_id) seenOrderKeys.add(eb.razorpay_order_id);

      const isRefunded = eb.status === 'refunded' || eb.refund_status === 'refunded';
      const isPaid = eb.payment_status === 'completed' || eb.status === 'confirmed' || eb.status === 'checked_in';
      const isRefundPending = eb.refund_status === 'pending' || eb.refund_status === 'processing';
      const eventStatus: 'PAID' | 'FAILED' | 'REFUNDED' | 'REFUND_PENDING' = isRefunded ? 'REFUNDED' : isRefundPending ? 'REFUND_PENDING' : (isPaid ? 'PAID' : 'FAILED');

      history.push({
        payment_id: eb.payment_id || eb.razorpay_order_id || eb.booking_id,
        order_id: eb.razorpay_order_id || eb.booking_id,
        order_reference: eb.order_reference || eb.booking_reference || eb.booking_id,
        booking_id: eb.booking_id,
        booking_reference: eb.booking_reference || eb.order_reference,
        trip_id: eb.event_id,
        trip_name: eb.event?.title || eb.snapshot_title || 'Community Event',
        trip_type: 'Community Event',
        destination: eb.event?.city || eb.snapshot_venue || 'Event Venue',
        start_location: eb.event?.venue_name || eb.snapshot_venue || '',
        travel_date: eb.event?.start_date || eb.snapshot_start_date || '',
        cover_url: eb.event?.cover_thumbnail || eb.event?.banner_url || undefined,
        operator_name: eb.event?.title || 'Community Host',
        seats: eb.ticket_count || 1,
        amount: eb.total_price,
        unit_price: eb.unit_price_snapshot || (eb.total_price / (eb.ticket_count || 1)),
        currency: 'INR',
        payment_method: eb.payment_provider ? `${eb.payment_provider.toUpperCase()} Gateway` : 'Online Gateway',
        status: eventStatus,
        booking_status: eb.status === 'confirmed' || eb.status === 'checked_in' ? 'CONFIRMED' : (isRefunded ? 'CANCELLED' : eb.status.toUpperCase()),
        created_at: eb.created_at.toISOString(),
        refund_amount: isRefunded ? eb.total_price : 0,
        refund_reason: eb.refund_reason || undefined,
        refunded_at: isRefunded ? eb.refunded_at?.toISOString() || undefined : undefined,
        failure_reason: eb.status === 'cancelled' ? 'Event booking cancelled' : undefined,
      });
    }

    // Sort all records chronologically descending
    history.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    return { history };
  }
}
