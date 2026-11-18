import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { logger } from '../../utils/logger.js';
import { BOOKING_STATUSES as B, DEPARTURE_STATUSES as D, normalizeRole } from '../../utils/roles.js';
import { PaymentsService } from '../payments/payments.service.js';
import { notifyDepartureInventory } from './inventory-notifications.js';

const REFUNDABLE = new Set<string>([B.CONFIRMED, B.CHECKED_IN]);

export interface TourRefundActor {
  user_id: string;
  name: string | null;
}

/**
 * B19: full refund of a paid tour-package booking.
 *
 * Order of operations matters:
 *  1. Validate (paid online, not refunded, partner not yet paid for the departure).
 *  2. Ask the gateway for the refund with a fixed idempotency key
 *     (`rfnd_<booking_id>`), so a double click or a retry after a timeout returns
 *     the same gateway refund instead of paying the customer twice.
 *  3. Only when the gateway accepted it, mark the booking REFUNDED, release the
 *     seats and write the audit row in one transaction.
 *
 * If step 3 fails after step 2 succeeded, calling this again is safe: the
 * gateway returns the existing refund and step 3 runs again.
 */
export class TourRefundService {
  static async refundBooking(bookingId: string, actor: TourRefundActor, reason: string) {
    const booking = await prisma.booking.findUnique({
      where: { booking_id: bookingId },
      include: { items: { select: { departure_id: true, quantity: true } } },
    });
    if (!booking) throw httpError(404, 'Tour booking not found');

    const status = normalizeRole(booking.status);
    if (status === B.REFUNDED) {
      return { booking_id: bookingId, status: B.REFUNDED, already_refunded: true };
    }
    if (!REFUNDABLE.has(status)) {
      throw httpError(409, `Only paid bookings can be refunded. This booking is ${booking.status}.`);
    }
    if (!booking.provider_order_id || !booking.provider_payment_id || !booking.paid_at) {
      throw httpError(409, 'This booking has no online payment to refund. Use a manual booking adjustment instead.');
    }

    const amount = booking.total_price_paise - (booking.refunded_amount_paise ?? 0n);
    if (amount <= 0n) throw httpError(409, 'Nothing left to refund on this booking.');

    const departureIds = [...new Set(booking.items.map(i => i.departure_id).filter((id): id is string => Boolean(id)))];

    // Money already sent to the partner must be recovered before the platform refunds.
    const dispatched = await prisma.departurePayoutStage.count({
      where: { plan: { departure_id: { in: departureIds } }, dispatched_at: { not: null } },
    });
    if (dispatched > 0) {
      throw httpError(409, 'A partner payout has already been sent for this departure. Recover it from the partner before refunding, or refund from the gateway dashboard and reconcile.');
    }

    const refund = await PaymentsService.executeRefund(
      {
        paymentId: booking.provider_payment_id,
        orderId: booking.provider_order_id,
        amountInPaise: Number(amount),
        reason: reason.slice(0, 200),
        idempotencyKey: `rfnd_${bookingId}`,
      },
      booking.payment_provider ?? undefined,
    );
    if (refund.status === 'failed') {
      logger.warn({ bookingId, refundId: refund.refundId }, 'Tour booking refund rejected by gateway');
      throw httpError(502, 'The payment gateway rejected the refund. Check the gateway dashboard and try again.');
    }

    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT booking_id FROM bookings WHERE booking_id = ${bookingId} FOR UPDATE`;
      for (const id of [...departureIds].sort()) {
        await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${id} FOR UPDATE`;
      }

      const claimed = await tx.booking.updateMany({
        where: { booking_id: bookingId, status: { in: [...REFUNDABLE] } },
        data: { status: B.REFUNDED, refunded_amount_paise: booking.total_price_paise },
      });
      if (claimed.count === 0) {
        // Another request finished first; the gateway call above was idempotent.
        return { booking_id: bookingId, status: B.REFUNDED, already_refunded: true };
      }

      for (const depId of departureIds) {
        const seats = booking.items
          .filter(i => i.departure_id === depId)
          .reduce((sum, i) => sum + (i.quantity || 1), 0);
        const dep = await tx.departure.findUnique({ where: { departure_id: depId } });
        if (!dep) continue;
        const booked = Math.max(0, dep.booked_seats - seats);
        const reopen = normalizeRole(dep.status) === D.SOLD_OUT && booked < dep.total_seats
          && dep.start_date.getTime() > Date.now();
        await tx.departure.update({
          where: { departure_id: depId },
          data: { booked_seats: booked, ...(reopen ? { status: D.OPEN } : {}) },
        });
      }

      await tx.adminAuditLog.create({
        data: {
          admin_id: actor.user_id,
          admin_name: actor.name ?? 'Admin',
          action: 'REFUND_TOUR_BOOKING',
          target_type: 'BOOKING',
          target_id: bookingId,
          details: `Refunded ${booking.booking_reference}: ₹${(Number(amount) / 100).toFixed(2)} via ${booking.payment_provider ?? 'gateway'} (refund ${refund.refundId}, ${refund.status}). Reason: ${reason}`,
        },
      });

      return {
        booking_id: bookingId,
        status: B.REFUNDED,
        refund_id: refund.refundId,
        gateway_status: refund.status,
        amount_paise: amount.toString(),
        already_refunded: false,
      };
    });

    for (const depId of departureIds) {
      notifyDepartureInventory(depId).catch(err => logger.warn({ err, depId }, 'Inventory notify after refund failed'));
    }
    return result;
  }
}
