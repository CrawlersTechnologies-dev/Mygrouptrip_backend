import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { CashfreePaymentProvider } from '../src/modules/payments/providers/cashfree.provider.js';
import { WebhookService } from '../src/modules/payments/webhook.service.js';
import { env } from '../src/config/env.js';

describe('[AUDIT-S02] Inactive Cashfree Gateway Fail-Closed & Deprecation Enforcement', () => {
  const originalEnv = { ...process.env };
  const originalConfig = { ...env };
  beforeEach(() => { env.PAYMENT_GATEWAY_PROVIDER = "razorpay"; });

  afterEach(() => {
    process.env = { ...originalEnv };
    Object.assign(env, originalConfig);
  });

  it('verifies CashfreePaymentProvider does not contain hardcoded test credentials', () => {
    delete process.env.CASHFREE_CLIENT_ID;
    delete process.env.CASHFREE_CLIENT_SECRET;

    const provider = new CashfreePaymentProvider();
    // Verify internal credentials are empty strings, NOT default test credentials
    expect((provider as any).clientId).toBe('');
    expect((provider as any).clientSecret).toBe('');
  });

  it('rejects Cashfree order creation with 503 when provider is inactive or credentials missing', async () => {
    const provider = new CashfreePaymentProvider();
    await expect(
      provider.createOrder({
        amountInPaise: 50000,
        currency: 'INR',
        receipt: 'rec_123',
      })
    ).rejects.toMatchObject({
      statusCode: 503,
      message: expect.stringContaining('Cashfree Payment Gateway is inactive or unconfigured'),
    });
  });

  it('fails closed with 503 on Cashfree webhook when gateway is inactive (default Razorpay)', async () => {
    await expect(
      WebhookService.handleCashfreeWebhook('{"test":"payload"}', 'dummy_sig')
    ).rejects.toMatchObject({
      statusCode: 503,
      message: expect.stringContaining('Cashfree webhook endpoint is disabled'),
    });
  });

  it('fails closed with 503 on Cashfree webhook when credentials are unset even if signature provided', async () => {
    delete process.env.CASHFREE_CLIENT_SECRET;
    delete process.env.CASHFREE_CLIENT_ID;

    await expect(
      WebhookService.handleCashfreeWebhook('{"test":"payload"}', 'sig_123')
    ).rejects.toMatchObject({
      statusCode: 503,
      message: expect.stringContaining('Cashfree webhook endpoint is disabled'),
    });
  });

  it('fails closed with 401 on missing signature when Cashfree is simulated as active', async () => {
    const origProvider = env.PAYMENT_GATEWAY_PROVIDER;
    const origSecret = env.CASHFREE_CLIENT_SECRET;
    const origClientId = env.CASHFREE_CLIENT_ID;

    try {
      (env as any).PAYMENT_GATEWAY_PROVIDER = 'cashfree';
      (env as any).CASHFREE_CLIENT_SECRET = 'cf_test_secret_12345';
      (env as any).CASHFREE_CLIENT_ID = 'cf_test_client_12345';

      await expect(
        WebhookService.handleCashfreeWebhook('{"test":"payload"}', undefined)
      ).rejects.toMatchObject({
        statusCode: 401,
        message: expect.stringContaining('Invalid or missing Cashfree webhook signature'),
      });
    } finally {
      (env as any).PAYMENT_GATEWAY_PROVIDER = origProvider;
      (env as any).CASHFREE_CLIENT_SECRET = origSecret;
      (env as any).CASHFREE_CLIENT_ID = origClientId;
    }
  });

  it('fails closed with 401 on forged signature when Cashfree is simulated as active', async () => {
    const origProvider = env.PAYMENT_GATEWAY_PROVIDER;
    const origSecret = env.CASHFREE_CLIENT_SECRET;
    const origClientId = env.CASHFREE_CLIENT_ID;

    try {
      (env as any).PAYMENT_GATEWAY_PROVIDER = 'cashfree';
      (env as any).CASHFREE_CLIENT_SECRET = 'cf_test_secret_12345';
      (env as any).CASHFREE_CLIENT_ID = 'cf_test_client_12345';

      await expect(
        WebhookService.handleCashfreeWebhook('{"test":"payload"}', 'forged_hmac_signature', '1690000000')
      ).rejects.toMatchObject({
        statusCode: 401,
        message: expect.stringContaining('Invalid Cashfree webhook signature'),
      });
    } finally {
      (env as any).PAYMENT_GATEWAY_PROVIDER = origProvider;
      (env as any).CASHFREE_CLIENT_SECRET = origSecret;
      (env as any).CASHFREE_CLIENT_ID = origClientId;
    }
  });

  it('verifies timing-safe signature comparison behaves correctly', () => {
    const provider = new CashfreePaymentProvider();
    const rawBody = '{"event":"PAYMENT_SUCCESS"}';
    const timestamp = '1700000000';
    const secret = 'valid_test_secret_key';

    // Cashfree: Base64(HMAC-SHA256(timestamp + rawBody, clientSecret))
    const hmac = () => crypto.createHmac('sha256', secret).update(`${timestamp}${rawBody}`);
    const validSignature = hmac().digest('base64');

    // Valid signature match
    expect(provider.verifyWebhookSignature(rawBody, validSignature, secret, timestamp)).toBe(true);

    // Base64 is case-sensitive; a case-altered signature must not match
    expect(provider.verifyWebhookSignature(rawBody, validSignature.toLowerCase(), secret, timestamp)).toBe(false);

    // Hex encoding of the same HMAC is not Cashfree's format
    expect(provider.verifyWebhookSignature(rawBody, hmac().digest('hex'), secret, timestamp)).toBe(false);

    // Timestamp is part of the signed payload and is required
    expect(provider.verifyWebhookSignature(rawBody, validSignature, secret, undefined)).toBe(false);

    // Tampered payload
    expect(provider.verifyWebhookSignature(rawBody + 'x', validSignature, secret, timestamp)).toBe(false);

    // Tampered timestamp
    expect(provider.verifyWebhookSignature(rawBody, validSignature, secret, '1700000001')).toBe(false);

    // Empty signature
    expect(provider.verifyWebhookSignature(rawBody, '', secret, timestamp)).toBe(false);

    // Empty secret
    expect(provider.verifyWebhookSignature(rawBody, validSignature, '', timestamp)).toBe(false);
  });

  describe('Cashfree order_expiry_time validation and clamping', () => {
    let capturedPayload: any = null;

    beforeEach(() => {
      (env as any).PAYMENT_GATEWAY_PROVIDER = 'cashfree';
      process.env.CASHFREE_CLIENT_ID = 'cf_client_123';
      process.env.CASHFREE_CLIENT_SECRET = 'cf_secret_123';
      process.env.FRONTEND_URL = 'http://localhost:3000';
      process.env.PUBLIC_API_URL = 'http://localhost:8001';

      capturedPayload = null;
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string, opts: any) => {
        capturedPayload = JSON.parse(opts.body);
        return {
          ok: true,
          json: async () => ({
            cf_order_id: 'cf_123',
            order_id: capturedPayload.order_id,
            order_status: 'ACTIVE',
            payment_session_id: 'session_123',
          }),
        };
      }));
    });

    it('clamps order_expiry_time to 20 minutes when requested expiry is under 15 minutes (e.g. 10m seat hold)', async () => {
      const provider = new CashfreePaymentProvider();
      const tenMinutes = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      await provider.createOrder({
        amountInPaise: 50000,
        currency: 'INR',
        receipt: 'rec_short_expiry',
        expiresAt: tenMinutes,
      });

      expect(capturedPayload).not.toBeNull();
      expect(capturedPayload.order_expiry_time).toBeDefined();
      const expiryMs = new Date(capturedPayload.order_expiry_time).getTime();
      const diffMinutes = (expiryMs - Date.now()) / (60 * 1000);
      expect(diffMinutes).toBeGreaterThanOrEqual(19);
      expect(diffMinutes).toBeLessThanOrEqual(21);
    });

    it('preserves requested expiry when between 16 minutes and 29 days', async () => {
      const provider = new CashfreePaymentProvider();
      const twoHours = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

      await provider.createOrder({
        amountInPaise: 50000,
        currency: 'INR',
        receipt: 'rec_valid_expiry',
        expiresAt: twoHours,
      });

      expect(capturedPayload.order_expiry_time).toBe(twoHours);
    });

    it('clamps to 29 days when requested expiry is longer than 29 days', async () => {
      const provider = new CashfreePaymentProvider();
      const fortyDays = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000).toISOString();

      await provider.createOrder({
        amountInPaise: 50000,
        currency: 'INR',
        receipt: 'rec_long_expiry',
        expiresAt: fortyDays,
      });

      expect(capturedPayload.order_expiry_time).toBeDefined();
      const diffDays = (new Date(capturedPayload.order_expiry_time).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
      expect(diffDays).toBeGreaterThanOrEqual(28.9);
      expect(diffDays).toBeLessThanOrEqual(29.1);
    });

    it('omits order_expiry_time when expiresAt is omitted or invalid', async () => {
      const provider = new CashfreePaymentProvider();

      await provider.createOrder({
        amountInPaise: 50000,
        currency: 'INR',
        receipt: 'rec_no_expiry',
      });
      expect(capturedPayload.order_expiry_time).toBeUndefined();

      await provider.createOrder({
        amountInPaise: 50000,
        currency: 'INR',
        receipt: 'rec_invalid_expiry',
        expiresAt: 'not-a-valid-date',
      });
      expect(capturedPayload.order_expiry_time).toBeUndefined();
    });
  });
});

