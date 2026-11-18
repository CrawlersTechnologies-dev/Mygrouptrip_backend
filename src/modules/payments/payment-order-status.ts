type OrderState = { status: string; amount?: number | null; reservation_status?: string | null };
type AttemptState = { status: string } | null | undefined;

export type PaymentHistoryStatus = 'PAID' | 'PENDING' | 'FAILED' | 'REFUNDED' | 'REFUND_PENDING';

/**
 * An expired paid order is not terminal: the traveller can finish a Cashfree payment after the
 * seat hold lapses, and that money must still be confirmed (or refused on capacity) by the caller.
 */
export function isTerminalUnpayableOrder(order: OrderState): boolean {
  if (order.status === 'expired') return !(Number(order.amount) > 0);
  return order.status === 'failed' || order.status === 'cancelled';
}

/** Returns null for a checkout that was opened but never attempted. */
export function paymentOrderHistoryStatus(order: OrderState, attempt?: AttemptState, refund?: AttemptState): PaymentHistoryStatus | null {
  if (refund?.status === 'processed') return 'REFUNDED';
  if (order.status === 'refunded') return refund ? 'REFUND_PENDING' : 'REFUNDED';
  if (order.status === 'paid' || order.status === 'completed' || attempt?.status === 'success') return 'PAID';
  if (order.status === 'failed' || order.status === 'expired' || order.status === 'cancelled' || attempt?.status === 'failed') return 'FAILED';
  if (order.status === 'created' && !attempt && order.reservation_status !== 'confirmed') return null;
  return 'PENDING';
}
