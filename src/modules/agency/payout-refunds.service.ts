import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma.client.js';
import { env } from '../../config/env.js';
import { CashfreePaymentProvider } from '../../integrations/cashfree/pg/client.js';
import { decimalPaise, payoutsEnvironment } from '../../integrations/cashfree/payouts/client.js';
import { BOOKING_STATUSES as B, CASHFREE_REFUND_STATES as R, normalizeRole } from '../../utils/roles.js';
import { httpError } from '../../utils/httpError.js';

type Proof = { bookingId: string; orderId: string; paymentId: string; amount: bigint };
export class PayoutRefundsService {
  static total(payload: unknown, orderId: string, paymentId: string): bigint {
    if (!Array.isArray(payload)) throw httpError(409, 'Refund evidence is incomplete. Please reconcile before payout.');
    const seen = new Map<string, string>(); let total = 0n;
    for (const refund of payload) {
      if (!refund || refund.order_id !== orderId || String(refund.cf_payment_id) !== paymentId || refund.refund_currency !== 'INR' || !refund.cf_refund_id) throw httpError(409, 'Refund evidence does not match the booking. Contact finance.');
      const id = String(refund.cf_refund_id), status = normalizeRole(refund.refund_status);
      const amount = decimalPaise(refund.refund_amount);
      const fingerprint = `${status}:${amount}`;
      if (seen.has(id)) {
        if (seen.get(id) !== fingerprint) throw httpError(409, 'Refund evidence is inconsistent. Contact finance.');
        continue;
      }
      seen.set(id, fingerprint);
      if (status === R.SUCCESS) total += amount;
      else if (status !== R.FAILED && status !== R.CANCELLED) throw httpError(409, 'A refund is pending or unrecognised. Payouts are held until it is resolved.');
    }
    return total;
  }
  static async forDeparture(departureId: string): Promise<Proof[]> {
    const bookings = await prisma.booking.findMany({ where: { items: { some: { departure_id: departureId } },
      settlement_route: 'CASHFREE_PAYOUTS', payment_provider: 'cashfree' } });
    const result: Proof[] = [];
    for (const booking of bookings) {
      if (normalizeRole(booking.status) !== B.CONFIRMED) continue;
      if (!booking.provider_order_id || !booking.provider_payment_id || booking.payment_environment !== payoutsEnvironment() || booking.payment_environment !== env.CASHFREE_ENVIRONMENT.toUpperCase()) throw httpError(409, 'Refund reconciliation requires the original Cashfree payment environment and references.');
      const payload = await new CashfreePaymentProvider().getRefunds(booking.provider_order_id);
      result.push({ bookingId: booking.booking_id, orderId: booking.provider_order_id, paymentId: booking.provider_payment_id,
        amount: this.total(payload, booking.provider_order_id, booking.provider_payment_id) });
    }
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('mygrouptrip:payout-control'))`;
      await tx.$queryRaw`SELECT b.booking_id FROM bookings b JOIN booking_items i ON i.booking_id = b.booking_id WHERE i.departure_id = ${departureId} ORDER BY b.booking_id FOR UPDATE OF b`;
      const current = await tx.booking.findMany({ where: { booking_id: { in: result.map(value => value.bookingId) } } });
      await this.apply(tx, result, current.map(booking => ({ booking_id: booking.booking_id, booking })));
    });
    return result;
  }
  static async apply(tx: Prisma.TransactionClient, proofs: Proof[], items: any[]) {
    const bookings = new Map(items.filter(item => item.booking && normalizeRole(item.booking.status) === B.CONFIRMED).map(item => [item.booking_id, item.booking]));
    for (const booking of bookings.values()) {
      const proof = proofs.find(value => value.bookingId === booking.booking_id);
      if (!proof || proof.orderId !== booking.provider_order_id || proof.paymentId !== booking.provider_payment_id || proof.amount < booking.refunded_amount_paise || proof.amount > booking.total_price_paise) throw httpError(409, 'Refund evidence changed or is missing. Refresh and reconcile the booking before payout.');
      if (proof.amount !== booking.refunded_amount_paise) {
        await tx.booking.update({ where: { booking_id: booking.booking_id }, data: { refunded_amount_paise: proof.amount } });
        await tx.adminAuditLog.create({ data: { admin_id: 'SYSTEM', action: 'SYNC_PAYOUT_REFUNDS', target_type: 'BOOKING', target_id: booking.booking_id,
          details: JSON.stringify({ order_id: proof.orderId, before_paise: String(booking.refunded_amount_paise), after_paise: String(proof.amount) }) } });
        booking.refunded_amount_paise = proof.amount;
      }
    }
  }
}
