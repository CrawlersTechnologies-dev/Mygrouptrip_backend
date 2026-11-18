import crypto from 'crypto';
import { GATEWAY_ORDER_STATES as O, GATEWAY_ATTEMPT_STATES as A, normalizeRole } from '../../../utils/roles.js';
import { env } from '../../../config/env.js';
import { httpError } from '../../../utils/httpError.js';
import { assertCashfreeEnvironment, cashfreePgEnvironment } from '../environment.js';
import { CashfreeSecureIdClient } from '../secure-id/client.js';
import {
  IPaymentProvider,
  CreateOrderParams,
  CreateOrderResult,
  ValidateBankAccountParams,
  ValidateBankAccountResult,
  CreateRefundParams,
  CreateRefundResult,
} from '../../../modules/payments/providers/payment-provider.interface.js';

function cashfreeRefundResult(data: any, refundId: string, fallbackAmount: number): CreateRefundResult {
  const cfStatus = String(data?.refund_status || '').toUpperCase();
  return {
    refundId: data?.refund_id || data?.cf_refund_id || refundId,
    status: cfStatus === 'SUCCESS' ? 'processed' : cfStatus === 'FAILED' || cfStatus === 'CANCELLED' ? 'failed' : 'pending',
    amount: Number(data?.refund_amount || fallbackAmount),
    rawResponse: data,
  };
}

export class CashfreePaymentProvider implements IPaymentProvider {
  public readonly name = 'cashfree' as const;
  private clientId: string;
  private clientSecret: string;
  private environment: 'SANDBOX' | 'PRODUCTION';
  private baseUrl: string;

  constructor() {
    this.clientId = (
      process.env.CASHFREE_CLIENT_ID ||
      (process.env.NODE_ENV === 'test' ? '' : env.CASHFREE_CLIENT_ID) ||
      ''
    ).trim();

    this.clientSecret = (
      process.env.CASHFREE_CLIENT_SECRET ||
      (process.env.NODE_ENV === 'test' ? '' : env.CASHFREE_CLIENT_SECRET) ||
      ''
    ).trim();

    this.environment = cashfreePgEnvironment();
    this.baseUrl =
      this.environment === 'PRODUCTION'
        ? 'https://api.cashfree.com/pg'
        : 'https://sandbox.cashfree.com/pg';
  }

  /**
   * Create a Cashfree Payment Order
   * Docs: https://docs.cashfree.com/reference/pg-orders-create
   */
  async createOrder(params: CreateOrderParams): Promise<CreateOrderResult> {
    assertCashfreeEnvironment(this.environment);
    if (!Number.isSafeInteger(params.amountInPaise) || params.amountInPaise < 100) {
      throw httpError(400, 'Cashfree checkout requires an amount of at least ₹1. Free bookings must be confirmed without a payment gateway.');
    }
    const configuredProvider = (env.PAYMENT_GATEWAY_PROVIDER || process.env.PAYMENT_GATEWAY_PROVIDER || 'cashfree').toLowerCase();
    if (configuredProvider !== 'cashfree' || !this.clientId || !this.clientSecret) {
      throw httpError(503, 'Cashfree Payment Gateway is inactive or unconfigured. Please contact support.');
    }

    const isProd = (env.NODE_ENV || process.env.NODE_ENV) === 'production';
    const webBaseUrl = (env.FRONTEND_URL || (!isProd ? 'http://localhost:3000' : '')).trim();
    const apiBaseUrl = (env.PUBLIC_API_URL || (!isProd ? `http://localhost:${env.PORT || 8001}` : '')).trim();
    if (!webBaseUrl || !apiBaseUrl) {
      throw httpError(503, 'Cashfree order creation requires FRONTEND_URL and PUBLIC_API_URL environment variables.');
    }

    // Cashfree expects order_amount in Rupees (e.g. 500.00), not Paise
    const orderAmount = Number((params.amountInPaise / 100).toFixed(2));
    const safeReceipt = (params.receipt || `order_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 45);

    // Format valid customer phone (10 digits)
    const rawPhone = params.customer?.phone ? params.customer.phone.replace(/\D/g, '') : '';
    const safePhone = rawPhone.length >= 10 ? rawPhone.slice(-10) : '9999999999';
    const safeCustId = (params.customer?.id || `cust_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 50);

    // Cashfree order_expiry_time must be strictly > 15 minutes and < 30 days from creation.
    let orderExpiryTime: string | undefined;
    if (params.expiresAt) {
      const expiresAtMs = new Date(params.expiresAt).getTime();
      const now = Date.now();
      const minAllowedMs = now + 16 * 60 * 1000; // strictly > 15 minutes
      const maxAllowedMs = now + 29 * 24 * 60 * 60 * 1000; // < 30 days
      if (!isNaN(expiresAtMs)) {
        if (expiresAtMs >= minAllowedMs && expiresAtMs <= maxAllowedMs) {
          orderExpiryTime = new Date(expiresAtMs).toISOString();
        } else if (expiresAtMs < minAllowedMs) {
          // If the caller requested an expiry shorter than Cashfree's 15-minute floor
          // (such as our 10-minute seat hold), clamp to 20 minutes from now
          // so Cashfree accepts the order without throwing an order_expiry_time validation error.
          orderExpiryTime = new Date(now + 20 * 60 * 1000).toISOString();
        } else {
          // If > 29 days, clamp to 29 days from now to satisfy Cashfree's 30-day limit
          orderExpiryTime = new Date(maxAllowedMs).toISOString();
        }
      }
    }

    const payload = {
      order_id: safeReceipt,
      ...(orderExpiryTime ? { order_expiry_time: orderExpiryTime } : {}),
      order_amount: orderAmount,
      order_currency: params.currency || 'INR',
      customer_details: {
        customer_id: safeCustId,
        customer_name: (params.customer?.name || 'MyGroupTrip Traveler').trim().slice(0, 100),
        customer_email: (params.customer?.email || 'traveler@mygrouptrip.in').trim(),
        customer_phone: safePhone,
      },
      order_meta: {
        return_url: params.returnUrl || `${webBaseUrl}/user/my-bookings`,
        // Cashfree rejects non-https notify URLs; local runs confirm via verify-payment instead.
        ...(apiBaseUrl.startsWith('https://') ? { notify_url: `${apiBaseUrl}/api/payments/cashfree-webhook` } : {}),
      },
      order_note: params.notes?.trip_name ? `Booking for ${params.notes.trip_name.slice(0, 40)}` : 'Trip Booking',
      order_tags: params.notes || {},
    };

    const response = await fetch(`${this.baseUrl}/orders`, {
      method: 'POST', redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'x-client-id': this.clientId,
        'x-client-secret': this.clientSecret,
        'x-api-version': '2023-08-01',
      },
      body: JSON.stringify(payload),
    });

    const responseData = (await response.json()) as any;

    if (!response.ok) {
      const errorMsg = responseData?.message || responseData?.error || JSON.stringify(responseData);
      console.error('❌ Cashfree Order Creation Error:', responseData);
      throw httpError(400, `Cashfree Order Creation Failed: ${errorMsg}`);
    }

    return {
      providerOrderId: responseData.order_id || safeReceipt,
      amount: Math.round(Number(responseData.order_amount) * 100),
      currency: responseData.order_currency || 'INR',
      status: responseData.order_status || 'ACTIVE',
      paymentSessionId: responseData.payment_session_id,
      provider: 'cashfree',
    };
  }

  /** Cashfree checkout has no client signature. Only server reads or signed webhooks establish payment. */
  verifyPaymentSignature(_orderId: string, _paymentId: string, _signature: string, _customSecret?: string): boolean {
    return false;
  }

  /**
   * Verify Cashfree Webhook Signature
   * Docs: signature = Base64(HMAC-SHA256(x-webhook-timestamp + rawBody, clientSecret)).
   * Base64 is case-sensitive, so the comparison is exact.
   */
  verifyWebhookSignature(rawBody: string, signature: string, secret?: string, timestamp?: string): boolean {
    const key = secret || this.clientSecret;
    if (!signature || !key || !rawBody || !timestamp) return false;
    const expected = crypto.createHmac('sha256', key).update(`${timestamp}${rawBody}`).digest('base64');
    const expectedBuf = Buffer.from(expected, 'utf8');
    const signatureBuf = Buffer.from(signature, 'utf8');
    if (expectedBuf.length !== signatureBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, signatureBuf);
  }

  /**
   * Cashfree Bank Account Validation / Penny Drop (Cashfree Verification Suite V2)
   * Official Endpoint: /verification/bank-account/sync
   * Docs: https://docs.cashfree.com/reference/bav-sync
   */
  // Compatibility method while bank callers move to the dedicated Secure ID service.
  async validateBankAccount(params: ValidateBankAccountParams): Promise<ValidateBankAccountResult> {
    return new CashfreeSecureIdClient().validateBankAccount(params);
  }

  /**
   * Helper to fetch Cashfree Order status directly from API
   */
  async getOrderStatus(orderId: string): Promise<any> {
    return this.getJson(`/orders/${encodeURIComponent(orderId)}`, 'getOrderStatus');
  }

  /**
   * Authoritative server-side payment state for an order, used instead of a client-supplied signature
   * (Cashfree checkout gives the browser no signature to verify).
   * order_amount is in rupees; amountInPaise is returned for exact comparison with our order.
   */
  async getVerifiedOrderPayment(orderId: string): Promise<{
    orderStatus: string;
    amountInPaise: number;
    currency: string;
    paymentId?: string;
    paymentStatus?: string;
  }> {
    if (!this.clientId || !this.clientSecret) {
      throw httpError(503, 'Cashfree credentials are not configured.');
    }
    const order = await this.getOrderStatus(orderId);
    if (order?.order_id !== orderId) throw httpError(502, 'Payment provider returned a different order. Please contact support.');
    const orderStatus = String(order?.order_status || '').toUpperCase();
    const amountInPaise = Math.round(Number(order?.order_amount) * 100);
    const currency = String(order?.order_currency || '');
    if (orderStatus !== 'PAID') {
      return { orderStatus, amountInPaise, currency };
    }
    const payments = await this.getJson(`/orders/${encodeURIComponent(orderId)}/payments`, 'getOrderPayments');
    const success = Array.isArray(payments)
      ? payments.find((p: any) => String(p?.payment_status || '').toUpperCase() === 'SUCCESS' &&
          Math.round(Number(p.payment_amount) * 100) === amountInPaise && p.payment_currency === currency)
      : undefined;
    return {
      orderStatus,
      amountInPaise,
      currency,
      paymentId: success?.cf_payment_id != null ? String(success.cf_payment_id) : undefined,
      paymentStatus: success ? 'SUCCESS' : undefined,
    };
  }

  /** Fresh order plus attempt state; never interpret network errors as an unpaid order. */
  async getCheckoutState(orderId: string) {
    if (!this.clientId || !this.clientSecret) throw httpError(503, 'Payment verification is unavailable. Please check again shortly.');
    const order = await this.getOrderStatus(orderId);
    if (order?.order_id !== orderId) throw httpError(502, 'Unable to verify this payment order. Please contact support.');
    const attempts = await this.getJson(`/orders/${encodeURIComponent(orderId)}/payments`, 'getOrderPayments');
    if (!Array.isArray(attempts)) throw httpError(502, 'Unable to verify payment attempts. Please check again shortly.');
    const states = attempts.map((p: any) => normalizeRole(p.payment_status));
    const success = attempts.find((p: any) => normalizeRole(p.payment_status) === A.SUCCESS);
    return { orderStatus: normalizeRole(order.order_status), amountInPaise: Math.round(Number(order.order_amount) * 100),
      currency: order.order_currency, paymentSessionId: order.payment_session_id,
      processing: states.some((s: string) => [A.PENDING, A.INITIATED, A.NOT_ATTEMPTED].includes(s as any)) || (Boolean(success) && normalizeRole(order.order_status) !== O.PAID),
      failed: states.includes(A.FAILED), cancelled: states.includes(A.USER_DROPPED) || states.includes(A.CANCELLED) };
  }

  private async getJson(path: string, label: string): Promise<any> {
    assertCashfreeEnvironment(this.environment);
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: 'GET', redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        'x-client-id': this.clientId,
        'x-client-secret': this.clientSecret,
        'x-api-version': '2023-08-01',
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw httpError(response.status >= 500 ? 502 : response.status, `Cashfree ${label} Failed: ${errorText}`);
    }

    return response.json();
  }

  async getRefunds(orderId: string): Promise<unknown> {
    if (!this.clientId || !this.clientSecret) throw httpError(503, 'Cashfree refund reconciliation is unconfigured. Contact support.');
    try { return await this.getJson(`/orders/${encodeURIComponent(orderId)}/refunds`, 'refund reconciliation'); }
    catch { throw httpError(503, 'Cashfree refunds could not be verified. Payouts remain blocked; please try again.'); }
  }

  /** Current state of one refund by our refund_id, or null when Cashfree has no such refund. */
  async getRefund(orderId: string, refundId: string): Promise<CreateRefundResult | null> {
    assertCashfreeEnvironment(this.environment);
    if (!this.clientId || !this.clientSecret) {
      throw httpError(503, 'Cashfree credentials not configured');
    }
    const response = await fetch(`${this.baseUrl}/orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(refundId)}`, {
      method: 'GET', redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        'x-client-id': this.clientId,
        'x-client-secret': this.clientSecret,
        'x-api-version': '2023-08-01',
      },
    });
    if (response.status === 404) return null;
    if (!response.ok) throw httpError(502, 'Cashfree refund status could not be checked. Please try again.');
    const data = (await response.json()) as any;
    if (data?.refund_id && data.refund_id !== refundId) throw httpError(502, 'Payment provider returned a different refund. Please contact support.');
    return cashfreeRefundResult(data, refundId, 0);
  }

  async createRefund(params: CreateRefundParams): Promise<CreateRefundResult> {
    assertCashfreeEnvironment(this.environment);
    if (!this.clientId || !this.clientSecret) {
      throw httpError(503, 'Cashfree credentials not configured');
    }

    const orderId = params.orderId;
    if (!orderId) {
      return { refundId: '', status: 'failed', amount: 0 };
    }

    const refundAmount = Number((params.amountInPaise / 100).toFixed(2));
    const refundId = params.idempotencyKey || `ref_${Date.now()}`;

    try {
      const response = await fetch(`${this.baseUrl}/orders/${encodeURIComponent(orderId)}/refunds`, {
        method: 'POST', redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: {
          'Content-Type': 'application/json',
          'x-client-id': this.clientId,
          'x-client-secret': this.clientSecret,
          'x-api-version': '2023-08-01',
        },
        body: JSON.stringify({
          refund_amount: refundAmount,
          refund_id: refundId,
          refund_note: (params.reason || 'Trip Cancellation').slice(0, 100),
          refund_speed: 'STANDARD',
        }),
      });

      const data = (await response.json()) as any;

      if (!response.ok) {
        if (response.status >= 400 && response.status < 500) {
          // A retry with the same refund_id is rejected when any field differs; the refund still exists.
          const existing = await this.getRefund(orderId, refundId).catch(() => null);
          if (existing) return existing;
          return {
            refundId: data?.refund_id || refundId,
            status: 'failed',
            amount: 0,
            rawResponse: data,
          };
        }
        return {
          refundId: '',
          status: 'pending',
          amount: 0,
          rawResponse: data,
        };
      }

      return cashfreeRefundResult(data, refundId, refundAmount);
    } catch (err: any) {
      return {
        refundId: '',
        status: 'pending',
        amount: 0,
        rawResponse: { error: err?.message || 'Network timeout' },
      };
    }
  }
}
