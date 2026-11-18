import crypto from 'node:crypto';
import { CashfreePaymentProvider } from '../../integrations/cashfree/pg/client.js';
import { env } from '../../config/env.js';
import { httpError } from '../../utils/httpError.js';
import { PaymentsService } from '../payments/payments.service.js';

export type TourPaymentProvider = 'razorpay' | 'cashfree';

// Each booking records the gateway it was created with and is only ever verified against that
// gateway; PAYMENT_GATEWAY_PROVIDER only decides which gateway new checkouts use.
export class TourPaymentService {
  static activeProvider(): TourPaymentProvider {
    if ((env.PAYMENT_GATEWAY_PROVIDER || 'cashfree').toLowerCase() !== 'cashfree') {
      throw httpError(503, 'New payments require Cashfree. Please contact support.');
    }
    return 'cashfree';
  }

  static credentials() {
    const key = env.RAZORPAY_KEY_ID?.trim();
    const secret = env.RAZORPAY_KEY_SECRET?.trim();
    if (!key || !secret || key === 'rzp_test_dev_key' || secret === 'rzp_test_dev_secret') {
      throw httpError(503, 'Tour payment provider is not configured');
    }
    return { key, secret };
  }

  static cashfreeCredentials() {
    if (!env.CASHFREE_CLIENT_ID?.trim() || !env.CASHFREE_CLIENT_SECRET?.trim()) {
      throw httpError(503, 'Tour payment provider is not configured');
    }
  }

  static assertConfigured(provider: TourPaymentProvider) {
    if (provider === 'cashfree') this.cashfreeCredentials();
    else this.credentials();
  }

  static async createOrder(
    bookingId: string,
    amount: number,
    currency: string,
    provider: TourPaymentProvider = 'cashfree',
    customer?: { id: string; name?: string; email?: string; phone?: string },
    expiresAt?: string
  ) {
    this.assertConfigured(provider);
    const order = await PaymentsService.getProvider(provider).createOrder({
      amountInPaise: amount, currency, receipt: bookingId, ...(expiresAt ? { expiresAt } : {}),
      notes: { tour_booking_id: bookingId },
      ...(customer ? { customer } : {}),
    });
    if (!order.providerOrderId || order.provider !== provider || order.amount !== amount || order.currency !== currency ||
        (provider === 'cashfree' && !order.paymentSessionId)) {
      throw httpError(502, 'Payment provider returned an invalid order');
    }
    return order;
  }

  static async checkoutState(orderId: string) {
    return (PaymentsService.getProvider('cashfree') as CashfreePaymentProvider).getCheckoutState(orderId);
  }

  static verifySignature(orderId: string, paymentId: string, signature: string) {
    const { secret } = this.credentials();
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) {
      throw httpError(400, 'A valid payment signature is required');
    }
    const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest();
    if (!crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
      throw httpError(400, 'Invalid payment signature');
    }
  }

  static async requireCapturedPayment(paymentId: string, orderId: string, amount: bigint, currency: string) {
    const { key, secret } = this.credentials();
    const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
      headers: { Authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw httpError(502, 'Unable to verify payment with the provider. Please retry.');
    const payment = await response.json() as Record<string, unknown>;
    if (payment.id !== paymentId || payment.order_id !== orderId || payment.status !== 'captured' ||
        !Number.isSafeInteger(payment.amount) || BigInt(payment.amount as number) !== amount || payment.currency !== currency) {
      throw httpError(400, 'Payment is not captured for this booking, amount and currency');
    }
  }

  /** Cashfree gives the browser no signature; the order is confirmed only from Cashfree's own order state. */
  static async requireCashfreePaid(orderId: string, amount: bigint, currency: string): Promise<string> {
    this.cashfreeCredentials();
    const result = await PaymentsService.getCashfreeOrderPayment(orderId);
    if (result.orderStatus !== 'PAID' || !result.paymentId || BigInt(result.amountInPaise) !== amount ||
        result.currency !== currency) {
      throw httpError(400, 'Payment is not captured for this booking, amount and currency');
    }
    return result.paymentId;
  }
}
