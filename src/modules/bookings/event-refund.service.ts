import type { EventBooking } from '@prisma/client';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../shared/errors/http-error.js';
import type { CreateRefundResult } from '../payments/providers/payment-provider.interface.js';

// refund_status: none | requested | rejected | failed (open) -> processing (claimed) -> pending | refunded.
// While 'processing', refunded_at holds the claim time. Seats return to sale only on the single move out
// of 'processing'; after it the booking is no longer confirmed, so it can never be claimed again.
const OPEN_REFUND_STATES = ['none', 'requested', 'rejected', 'failed'];
const REFUNDABLE_BOOKING_STATES = ['confirmed', 'checked_in'];
const CLAIM_TIMEOUT_MS = 2 * 60 * 1000;

export type EventRefundOutcome = {
  status: 'refunded' | 'pending';
  refundId?: string;
};

function amountInPaise(booking: EventBooking) {
  return Math.round((Number(booking.total_price) || 0) * 100);
}

async function payments() {
  return (await import('../payments/payments.service.js')).PaymentsService;
}

function createRefund(booking: EventBooking, reason: string) {
  return payments().then(service => service.executeRefund(
    {
      paymentId: booking.payment_id || undefined,
      orderId: booking.razorpay_order_id || booking.order_reference || undefined,
      amountInPaise: amountInPaise(booking),
      reason,
      idempotencyKey: `rfnd_${booking.booking_id}`,
    },
    booking.payment_provider,
  ));
}

function failedRefund(result: CreateRefundResult) {
  return httpError(502, `Payment provider refund failed: ${JSON.stringify(result.rawResponse || 'Gateway error')}`);
}

async function releaseClaim(booking: EventBooking, refundStatus: string) {
  await prisma.eventBooking.updateMany({
    where: { booking_id: booking.booking_id, refund_status: 'processing' },
    data: { refund_status: refundStatus, refunded_at: null },
  });
}

/** Records gateway acceptance; seats go back on sale only if this call moves the claim forward. */
async function recordAccepted(booking: EventBooking, processed: boolean): Promise<EventRefundOutcome> {
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.eventBooking.updateMany({
      where: { booking_id: booking.booking_id, refund_status: 'processing' },
      data: {
        refund_status: processed ? 'refunded' : 'pending',
        status: processed ? 'refunded' : 'cancelled',
        refunded_at: processed ? now : null,
      },
    });
    if (claimed.count === 1) {
      await tx.eventTicketType.update({
        where: { ticket_type_id: booking.ticket_type_id },
        data: { quantity_sold: { decrement: booking.ticket_count } },
      });
    } else if (processed) {
      await tx.eventBooking.updateMany({
        where: { booking_id: booking.booking_id, refund_status: 'pending' },
        data: { refund_status: 'refunded', status: 'refunded', refunded_at: now },
      });
    }
  });
  return { status: processed ? 'refunded' : 'pending' };
}

/** Sends the claimed refund to the gateway. On failure the claim returns to `reopenAs`. */
async function submitClaim(booking: EventBooking, reason: string, reopenAs: string): Promise<EventRefundOutcome> {
  if (amountInPaise(booking) === 0) return recordAccepted(booking, true);
  let result: CreateRefundResult;
  try {
    result = await createRefund(booking, reason);
  } catch (err) {
    await releaseClaim(booking, reopenAs);
    throw err;
  }
  if (result.status === 'failed') {
    await releaseClaim(booking, reopenAs);
    throw failedRefund(result);
  }
  return { ...(await recordAccepted(booking, result.status === 'processed')), refundId: result.refundId };
}

/** Moves a claimed or pending refund forward from the gateway's current state. */
async function syncInFlight(booking: EventBooking): Promise<EventRefundOutcome> {
  const reason = booking.refund_reason || 'Refund approved';
  if (amountInPaise(booking) === 0) return recordAccepted(booking, true);

  const orderId = booking.razorpay_order_id || booking.order_reference;
  let result = orderId ? await (await payments()).fetchRefund(orderId, `rfnd_${booking.booking_id}`, booking.payment_provider) : null;

  if (!result) {
    if (booking.refund_status === 'processing') {
      const claimedAt = booking.refunded_at?.getTime() ?? 0;
      if (Date.now() - claimedAt < CLAIM_TIMEOUT_MS) {
        throw httpError(409, 'This refund is already being processed. Refresh in a minute to see its status.');
      }
      // The earlier attempt stopped before reaching the gateway. Retrying reuses the same refund_id.
      return submitClaim(booking, reason, 'failed');
    }
    // Accepted locally after a gateway timeout but never created; the same refund_id makes this retry safe.
    result = await createRefund(booking, reason);
  }

  if (result.status === 'failed') {
    if (booking.refund_status === 'processing') await releaseClaim(booking, 'failed');
    else {
      await prisma.eventBooking.updateMany({
        where: { booking_id: booking.booking_id, refund_status: 'pending' },
        data: { refund_status: 'failed' },
      });
    }
    throw failedRefund(result);
  }

  return { ...(await recordAccepted(booking, result.status === 'processed')), refundId: result.refundId };
}

export class EventRefundService {
  /**
   * Approves a booking refund at most once. Repeated or concurrent approvals return the
   * refund's current state instead of refunding or releasing seats again.
   */
  static async approve(bookingId: string, reason: string, eventId?: string): Promise<EventRefundOutcome> {
    const booking = await prisma.eventBooking.findUnique({ where: { booking_id: bookingId } });
    if (!booking || (eventId && booking.event_id !== eventId)) throw httpError(404, 'Booking not found');

    if (booking.refund_status === 'refunded') throw httpError(400, 'Booking is already refunded');
    if (booking.refund_status === 'processing' || booking.refund_status === 'pending') return syncInFlight(booking);
    if (!OPEN_REFUND_STATES.includes(booking.refund_status) || !REFUNDABLE_BOOKING_STATES.includes(booking.status)) {
      throw httpError(409, 'Only confirmed bookings can be refunded.');
    }

    const claim = await prisma.eventBooking.updateMany({
      where: {
        booking_id: bookingId,
        refund_status: booking.refund_status,
        status: { in: REFUNDABLE_BOOKING_STATES },
      },
      data: { refund_status: 'processing', refund_reason: reason, refunded_at: new Date() },
    });
    if (claim.count !== 1) throw httpError(409, 'This refund is already being processed. Refresh to see its status.');

    return submitClaim(booking, reason, booking.refund_status);
  }

  /** Rejects an open refund request. Refunds already sent to the gateway cannot be rejected. */
  static async reject(bookingId: string, reason?: string, eventId?: string) {
    const booking = await prisma.eventBooking.findUnique({ where: { booking_id: bookingId } });
    if (!booking || (eventId && booking.event_id !== eventId)) throw httpError(404, 'Booking not found');

    const rejected = await prisma.eventBooking.updateMany({
      where: { booking_id: bookingId, refund_status: { in: OPEN_REFUND_STATES } },
      data: { refund_status: 'rejected', ...(reason ? { refund_reason: reason } : {}) },
    });
    if (rejected.count !== 1) {
      throw httpError(409, 'This refund has already been sent to the payment gateway and cannot be rejected.');
    }
    return prisma.eventBooking.findUnique({ where: { booking_id: bookingId } });
  }

  /** Brings in-flight event refunds on a gateway order up to date. Used by the refund webhook. */
  static async syncOrder(orderId: string) {
    const bookings = await prisma.eventBooking.findMany({
      where: {
        OR: [{ razorpay_order_id: orderId }, { order_reference: orderId }],
        refund_status: { in: ['processing', 'pending'] },
      },
    });
    for (const booking of bookings) {
      await syncInFlight(booking).catch(() => undefined);
    }
  }
}
