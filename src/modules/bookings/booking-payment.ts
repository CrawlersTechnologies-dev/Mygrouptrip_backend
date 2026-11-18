import { BOOKING_STATUSES, PAYMENT_STATUSES, normalizeRole } from '../../utils/roles.js';

/** Reservation confirmation is separate from payment collection, especially for manual sales. */
export function bookingPaymentSummary(booking: {
  status: string; total_price_paise: bigint; provider_order_id?: string | null;
  provider_payment_id?: string | null; paid_at?: Date | null;
}) {
  const status = normalizeRole(booking.status);
  const online = Boolean(booking.provider_order_id);
  const confirmed = status === BOOKING_STATUSES.CONFIRMED;
  const verified = online && Boolean(booking.provider_payment_id && booking.paid_at);
  const total = Number(booking.total_price_paise) / 100;
  const paymentStatus = !online ? 'UNKNOWN'
    : status === BOOKING_STATUSES.REFUNDED ? PAYMENT_STATUSES.REFUNDED
    : confirmed && verified ? PAYMENT_STATUSES.PAID
    : [BOOKING_STATUSES.CANCELLED, BOOKING_STATUSES.EXPIRED].includes(status as any) ? status
    : PAYMENT_STATUSES.PENDING;
  return {
    payment_source: online ? 'ONLINE' : 'MANUAL',
    payment_status: paymentStatus,
    total_amount: total,
    amount_received: verified ? total : online ? 0 : null,
    remaining_balance: verified ? 0 : online ? total : null,
    can_view_ticket: confirmed && (!online || verified),
  };
}
