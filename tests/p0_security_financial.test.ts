import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import { prisma } from '../src/shared/database/prisma.client.js';
import { env } from '../src/config/env.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { WebhookService } from '../src/modules/payments/webhook.service.js';
import { buildApp } from '../src/app.js';
import { authenticateFromToken } from '../src/middleware/auth.js';
import { signAccessToken } from '../src/utils/jwt.js';

describe('P0 Security & Financial Integrity Regression Suite', () => {
  const secretKey = (process.env.RAZORPAY_KEY_SECRET || env.RAZORPAY_KEY_SECRET || 'rzp_test_dev_secret').trim();
  const cfSecretKey = 'cf_test_dev_secret';

  // Base mocks to prevent hitting Supabase during offline/sandboxed test execution
  beforeEach(() => {
    prisma.hostProfile.findUnique = vi.fn(async () => null) as any;
    prisma.businessMember.findFirst = vi.fn(async () => null) as any;
    prisma.webhookIdempotencyLog.findUnique = vi.fn(async () => null) as any;
    prisma.webhookIdempotencyLog.create = vi.fn(async () => ({})) as any;
    prisma.userSession.findUnique = vi.fn(async () => null) as any;
    prisma.paymentOrder.aggregate = vi.fn(async () => ({ _sum: { ticket_count: 0 } })) as any;
  });

  // --------------------------------------------------------------------------
  // 1. SEC-P0-001: Payment Verification Bypass Prevention
  // --------------------------------------------------------------------------
  describe('SEC-P0-001: Server-Side Payment Verification Enforcement', () => {
    let mockOrder: any;
    let mockTrip: any;
    let mockTx: any;
    const origTransaction = prisma.$transaction;
    const origFindFirst = prisma.paymentOrder.findFirst;

    beforeEach(() => {
      mockOrder = {
        order_id: 'po_test_001',
        razorpay_order_id: 'order_test_999',
        event_id: 'trip_dest_001',
        user_id: 'usr_traveler_1',
        ticket_count: 2,
        amount: 2500,
        status: 'created',
        reservation_status: 'reserved',
        created_at: new Date(),
      };

      mockTrip = {
        trip_id: 'trip_dest_001',
        name: 'Manali Snow Expedition',
        price_per_person: 1250,
        max_members: 10,
        host_profile_id: 'host_agency_1',
        leader_id: 'usr_agency_owner',
        host_profile: { host_id: 'host_agency_1', user_id: 'usr_agency_owner' },
      };

      mockTx = {
        paymentOrder: {
          findFirst: vi.fn(async () => mockOrder),
          findUnique: vi.fn(async () => mockOrder),
          update: vi.fn(async ({ data }: any) => {
            mockOrder = { ...mockOrder, ...data };
            return mockOrder;
          }),
          updateMany: vi.fn(async ({ where, data }: any) => {
            if (where.order_reference === null && mockOrder.order_reference) return { count: 0 };
            mockOrder = { ...mockOrder, ...data };
            return { count: 1 };
          }),
        },
        trip: {
          findUnique: vi.fn(async () => mockTrip),
        },
        user: {
          findUnique: vi.fn(async () => ({ user_id: 'usr_traveler_1', name: 'Traveler One' })),
        },
        paymentTransaction: {
          upsert: vi.fn(async ({ create }: any) => create),
        },
        tripMember: {
          upsert: vi.fn(async ({ create }: any) => create),
        },
      };

      prisma.$transaction = (async (cb: any) => cb(mockTx)) as any;
      prisma.paymentOrder.findFirst = vi.fn(async () => mockOrder) as any;
    });

    afterEach(() => {
      prisma.$transaction = origTransaction;
      prisma.paymentOrder.findFirst = origFindFirst;
    });

    it('rejects verification if payment_id and signature are omitted for paid orders (amount > 0)', async () => {
      await expect(
        AgencyBookingService.verifyAgencyTripPayment({
          trip_id: 'trip_dest_001',
          order_id: 'order_test_999',
          user_id: 'usr_traveler_1',
        })
      ).rejects.toThrow(/payment_id and signature are required for paid orders/i);

      expect(mockOrder.status).toBe('created');
      expect(mockOrder.reservation_status).toBe('reserved');
    });

    it('rejects verification if signature is cryptographically invalid', async () => {
      await expect(
        AgencyBookingService.verifyAgencyTripPayment({
          trip_id: 'trip_dest_001',
          order_id: 'order_test_999',
          razorpay_payment_id: 'pay_test_001',
          razorpay_signature: 'invalid_forged_sig',
          user_id: 'usr_traveler_1',
        })
      ).rejects.toThrow(/invalid payment signature/i);

      expect(mockOrder.status).toBe('created');
    });

    it('confirms paid order when authentic signature is provided (polymorphic fields)', async () => {
      const paymentId = 'pay_legit_101';
      const validSignature = crypto
        .createHmac('sha256', secretKey)
        .update(`order_test_999|${paymentId}`)
        .digest('hex');

      const result = await AgencyBookingService.verifyAgencyTripPayment({
        trip_id: 'trip_dest_001',
        order_id: 'order_test_999',
        payment_id: paymentId,
        signature: validSignature,
        provider: 'razorpay',
        user_id: 'usr_traveler_1',
      });

      expect(result.verified).toBe(true);
      expect(mockOrder.status).toBe('paid');
      expect(mockOrder.reservation_status).toBe('confirmed');
      expect(mockTx.paymentTransaction.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { payment_id: paymentId },
        })
      );
    });

    it('allows confirming free orders (amount === 0) without payment signature', async () => {
      mockOrder.amount = 0;

      const result = await AgencyBookingService.verifyAgencyTripPayment({
        trip_id: 'trip_dest_001',
        order_id: 'order_test_999',
        user_id: 'usr_traveler_1',
      });

      expect(result.verified).toBe(true);
      expect(mockOrder.status).toBe('paid');
      expect(mockOrder.reservation_status).toBe('confirmed');
    });

    it('handles idempotent replay for already confirmed bookings without duplicate writes', async () => {
      mockOrder.status = 'paid';
      mockOrder.reservation_status = 'confirmed';

      const result = await AgencyBookingService.verifyAgencyTripPayment({
        trip_id: 'trip_dest_001',
        order_id: 'order_test_999',
        user_id: 'usr_traveler_1',
      });

      expect(result.verified).toBe(true);
      expect(result.idempotent).toBe(true);
      expect(mockTx.paymentOrder.update).not.toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // 2. SEC-P0-002: Webhook Verification & Raw Body HMAC
  // --------------------------------------------------------------------------
  describe('SEC-P0-002: Webhook Cryptographic Verification & Fastify Raw Body', () => {
    it('strictly rejects Cashfree webhooks missing signature or with forged signature', async () => {
      const origProvider = env.PAYMENT_GATEWAY_PROVIDER;
      const origClientId = env.CASHFREE_CLIENT_ID;
      const origSecret = env.CASHFREE_CLIENT_SECRET;

      try {
        (env as any).PAYMENT_GATEWAY_PROVIDER = 'cashfree';
        (env as any).CASHFREE_CLIENT_ID = 'cf_test_client_id';
        (env as any).CASHFREE_CLIENT_SECRET = cfSecretKey;
        process.env.PAYMENT_GATEWAY_PROVIDER = 'cashfree';
        process.env.CASHFREE_CLIENT_ID = 'cf_test_client_id';
        process.env.CASHFREE_CLIENT_SECRET = cfSecretKey;

        const rawPayload = JSON.stringify({
          type: 'PAYMENT_SUCCESS_WEBHOOK',
          data: {
            order: { order_id: 'cf_ord_01' },
            payment: { cf_payment_id: 12345, payment_status: 'SUCCESS' },
          },
        });

        // 1. Missing signature
        await expect(
          WebhookService.handleCashfreeWebhook(rawPayload, undefined, undefined, JSON.parse(rawPayload))
        ).rejects.toThrow(/invalid or missing cashfree webhook signature/i);

        // 2. Forged signature
        await expect(
          WebhookService.handleCashfreeWebhook(rawPayload, 'forged_cf_signature', undefined, JSON.parse(rawPayload))
        ).rejects.toThrow(/invalid cashfree webhook signature/i);
      } finally {
        (env as any).PAYMENT_GATEWAY_PROVIDER = origProvider;
        (env as any).CASHFREE_CLIENT_ID = origClientId;
        (env as any).CASHFREE_CLIENT_SECRET = origSecret;
        process.env.PAYMENT_GATEWAY_PROVIDER = origProvider;
        delete process.env.CASHFREE_CLIENT_ID;
        delete process.env.CASHFREE_CLIENT_SECRET;
      }
    });

    it('accepts authentic Cashfree webhook with valid HMAC signature and timestamp', async () => {
      const origProvider = env.PAYMENT_GATEWAY_PROVIDER;
      const origClientId = env.CASHFREE_CLIENT_ID;
      const origSecret = env.CASHFREE_CLIENT_SECRET;

      try {
        (env as any).PAYMENT_GATEWAY_PROVIDER = 'cashfree';
        (env as any).CASHFREE_CLIENT_ID = 'cf_test_client_id';
        (env as any).CASHFREE_CLIENT_SECRET = cfSecretKey;
        process.env.PAYMENT_GATEWAY_PROVIDER = 'cashfree';
        process.env.CASHFREE_CLIENT_ID = 'cf_test_client_id';
        process.env.CASHFREE_CLIENT_SECRET = cfSecretKey;

        const rawPayload = JSON.stringify({
          type: 'PAYMENT_SUCCESS_WEBHOOK',
          data: {
            order: { order_id: 'cf_ord_02' },
            payment: { cf_payment_id: 99999, payment_status: 'SUCCESS' },
          },
        });

        const timestamp = String(Date.now());
        const signature = crypto
          .createHmac('sha256', cfSecretKey)
          .update(`${timestamp}${rawPayload}`)
          .digest('base64');

        const origIdempCreate = prisma.webhookIdempotencyLog.create;
        const origBookingFindUnique = prisma.booking.findUnique;
        const origFulfillOrder = PaymentsService.fulfillOrder;
        prisma.webhookIdempotencyLog.create = vi.fn(async () => ({}) as any) as any;
        prisma.booking.findUnique = vi.fn(async () => null) as any;
        PaymentsService.fulfillOrder = vi.fn(async () => ({}) as any) as any;

        try {
          const result = await WebhookService.handleCashfreeWebhook(
            rawPayload,
            signature,
            timestamp,
            JSON.parse(rawPayload)
          );

          expect(result.status).toBe('ok');
          expect(result.received).toBe(true);
        } finally {
          prisma.webhookIdempotencyLog.create = origIdempCreate;
          prisma.booking.findUnique = origBookingFindUnique;
          PaymentsService.fulfillOrder = origFulfillOrder;
        }
      } finally {
        (env as any).PAYMENT_GATEWAY_PROVIDER = origProvider;
        (env as any).CASHFREE_CLIENT_ID = origClientId;
        (env as any).CASHFREE_CLIENT_SECRET = origSecret;
        process.env.PAYMENT_GATEWAY_PROVIDER = origProvider;
        delete process.env.CASHFREE_CLIENT_ID;
        delete process.env.CASHFREE_CLIENT_SECRET;
      }
    });

    it('strictly rejects Razorpay webhooks missing signature or with forged signature', async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_hook_secret_123';

      const rawPayload = JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: { entity: { id: 'pay_hook_1', order_id: 'order_hook_1' } },
        },
      });

      // 1. Missing signature
      await expect(
        WebhookService.handleRazorpayWebhook(rawPayload, undefined, JSON.parse(rawPayload))
      ).rejects.toThrow(/missing razorpay webhook signature/i);

      // 2. Forged signature
      await expect(
        WebhookService.handleRazorpayWebhook(rawPayload, 'forged_rzp_signature', JSON.parse(rawPayload))
      ).rejects.toThrow(/invalid razorpay webhook signature/i);
    });

    it('verifies Fastify application/json parser captures exact rawBody string', async () => {
      const app = await buildApp();

      let capturedRawBody: string | undefined;
      app.post('/test/raw-body-check', async (req) => {
        capturedRawBody = (req as any).rawBody;
        return { ok: true, body: req.body };
      });

      const originalJson = '{"trip_id":"abc","seats":3}';
      const res = await app.inject({
        method: 'POST',
        url: '/test/raw-body-check',
        headers: { 'content-type': 'application/json' },
        payload: originalJson,
      });

      expect(res.statusCode).toBe(200);
      expect(capturedRawBody).toBe(originalJson);
    });
  });

  // --------------------------------------------------------------------------
  // 3. FIN-P0-003a: Refund Execution & Gateway Confirmation
  // --------------------------------------------------------------------------
  describe('FIN-P0-003a: Refund Provider Execution', () => {
    let mockBooking: any;
    let mockEvent: any;
    const origBookingFindUnique = prisma.eventBooking.findUnique;
    const origBookingUpdateMany = prisma.eventBooking.updateMany;
    const origTransaction = prisma.$transaction;
    const origEventFindUnique = prisma.communityEvent.findUnique;
    const origTicketUpdate = prisma.eventTicketType.update;

    beforeEach(() => {
      mockEvent = {
        event_id: 'evt_concert',
        host_id: 'usr_host_1',
        title: 'Live Band Night',
      };

      mockBooking = {
        booking_id: 'bk_refund_test',
        event_id: 'evt_concert',
        ticket_type_id: 'tt_pass',
        ticket_count: 1,
        total_price: 1500,
        payment_id: 'pay_refund_tgt',
        razorpay_order_id: 'ord_refund_tgt',
        payment_provider: 'razorpay',
        status: 'confirmed',
        refund_status: 'requested',
      };

      prisma.communityEvent.findUnique = vi.fn(async () => mockEvent) as any;
      prisma.eventBooking.findUnique = vi.fn(async () => mockBooking) as any;
      prisma.eventBooking.updateMany = vi.fn(async ({ where, data }: any) => {
        const refundStatus = where.refund_status;
        if (refundStatus !== mockBooking.refund_status && !refundStatus?.in?.includes(mockBooking.refund_status)) return { count: 0 };
        mockBooking = { ...mockBooking, ...data };
        return { count: 1 };
      }) as any;
      prisma.$transaction = vi.fn(async (cb: any) => cb(prisma)) as any;
      prisma.eventTicketType.update = vi.fn(async () => ({})) as any;
    });

    afterEach(() => {
      prisma.communityEvent.findUnique = origEventFindUnique;
      prisma.eventBooking.findUnique = origBookingFindUnique;
      prisma.eventBooking.updateMany = origBookingUpdateMany;
      prisma.$transaction = origTransaction;
      prisma.eventTicketType.update = origTicketUpdate;
    });

    it('calls PaymentsService.executeRefund and rejects status transition if provider fails', async () => {
      const origExecuteRefund = PaymentsService.executeRefund;
      PaymentsService.executeRefund = vi.fn(async () => ({
        refundId: '',
        status: 'failed' as const,
        amount: 0,
        rawResponse: { error: 'Insufficient funds in payment account' },
      }));

      try {
        const { BookingsService } = await import('../src/modules/bookings/bookings.service.js');
        const adminUser = { user_id: 'usr_admin', name: 'Admin', role: 'admin' } as any;

        await expect(
          BookingsService.processRefund('evt_concert', 'bk_refund_test', adminUser, 'approve')
        ).rejects.toThrow(/payment provider refund failed/i);

        // Booking status must NOT have transitioned to refunded
        expect(mockBooking.refund_status).toBe('requested');
        expect(mockBooking.status).toBe('confirmed');
      } finally {
        PaymentsService.executeRefund = origExecuteRefund;
      }
    });

    it('marks booking refunded when provider succeeds', async () => {
      const origExecuteRefund = PaymentsService.executeRefund;
      PaymentsService.executeRefund = vi.fn(async () => ({
        refundId: 'rfnd_success_999',
        status: 'processed' as const,
        amount: 1500,
      }));

      try {
        const { BookingsService } = await import('../src/modules/bookings/bookings.service.js');
        const adminUser = { user_id: 'usr_admin', name: 'Admin', role: 'admin' } as any;

        const result = await BookingsService.processRefund('evt_concert', 'bk_refund_test', adminUser, 'approve');

        expect(result.success).toBe(true);
        expect(result.status).toBe('refunded');
        expect(result.refund_id).toBe('rfnd_success_999');
        expect(mockBooking.refund_status).toBe('refunded');
      } finally {
        PaymentsService.executeRefund = origExecuteRefund;
      }
    });
  });

  // --------------------------------------------------------------------------
  // 4. FIN-P0-003b: Payout State Machine & Authentic UTR Enforcement
  // --------------------------------------------------------------------------
  describe('FIN-P0-003b: Payout Lifecycle State Machine', () => {
    let mockTrip: any;
    let mockPayout: any;
    let mockAdminUser: any;
    const origUserFindUnique = prisma.user.findUnique;
    const origUserSessionFindUnique = prisma.userSession.findUnique;
    const origTripFindUnique = prisma.trip.findUnique;
    const origPayoutFindFirst = prisma.payout.findFirst;
    const origPayoutUpdate = prisma.payout.update;
    const origPayoutCreate = prisma.payout.create;
    const origBankFindFirst = prisma.hostBankAccount.findFirst;
    const origAuditCreate = prisma.adminAuditLog.create;
    const origSettingFindUnique = prisma.platformSetting.findUnique;
    const origOrderFindMany = prisma.paymentOrder.findMany;

    beforeEach(() => {
      mockAdminUser = {
        user_id: 'usr_admin_finance',
        name: 'Finance Admin',
        email: 'admin.finance@mygrouptrip.in',
        role: 'admin',
        host_profile: null,
      };

      mockTrip = {
        trip_id: 'trip_settle_001',
        name: 'Kerala Backwaters Tour',
        status: 'completed',
        host_profile_id: 'host_agency_1',
        leader_id: 'usr_owner_1',
        host_profile: {
          host_id: 'host_agency_1',
          draft_data: { bank_verification_status: 'verified' },
        },
      };

      mockPayout = {
        payout_id: 'po_settle_001',
        status: 'processing',
        razorpay_payout_id: null,
      };

      prisma.user.findUnique = vi.fn(async () => mockAdminUser) as any;
      prisma.userSession.findUnique = vi.fn(async () => null) as any;
      prisma.trip.findUnique = vi.fn(async () => mockTrip) as any;
      prisma.paymentOrder.findMany = vi.fn(async () => [
        { amount: 50000, status: 'paid', reservation_status: 'confirmed' },
      ]) as any;
      prisma.platformSetting.findUnique = vi.fn(async () => ({ key: 'agency_trip_commission_percentage', value: '5.0' })) as any;
      prisma.payout.findFirst = vi.fn(async () => mockPayout) as any;
      prisma.payout.update = vi.fn(async ({ data }: any) => {
        mockPayout = { ...mockPayout, ...data };
        return mockPayout;
      }) as any;
      prisma.payout.create = vi.fn(async ({ data }: any) => {
        mockPayout = { ...data, payout_id: 'po_new_001' };
        return mockPayout;
      }) as any;
      prisma.hostBankAccount.findFirst = vi.fn(async () => ({
        account_id: 'bank_verified_1',
        verification_status: 'VERIFIED',
      })) as any;
      prisma.adminAuditLog.create = vi.fn(async () => ({})) as any;
    });

    afterEach(() => {
      prisma.user.findUnique = origUserFindUnique;
      prisma.userSession.findUnique = origUserSessionFindUnique;
      prisma.trip.findUnique = origTripFindUnique;
      prisma.paymentOrder.findMany = origOrderFindMany;
      prisma.platformSetting.findUnique = origSettingFindUnique;
      prisma.payout.findFirst = origPayoutFindFirst;
      prisma.payout.update = origPayoutUpdate;
      prisma.payout.create = origPayoutCreate;
      prisma.hostBankAccount.findFirst = origBankFindFirst;
      prisma.adminAuditLog.create = origAuditCreate;
    });

    it.each([
      { action: 'complete_payout' },
      { action: 'complete_payout', reference_id: 'SETTLE_trip_settle_001_12345678' },
      { action: 'complete_payout', reference_id: 'HDFC000293847291' },
      { action: 'submit_payout' },
      { action: 'failed' },
    ])('blocks manual provider-state override while releases are disabled: %j', async payload => {
      const app = await buildApp();
      try {
        const adminToken = signAccessToken('usr_admin_finance', 'admin.finance@mygrouptrip.in');
        const res = await app.inject({ method: 'POST',
          url: '/api/admin/finance/settlements/trip_settle_001/action',
          headers: { authorization: `Bearer ${adminToken}` }, payload });
        expect(res.statusCode).toBe(409);
        expect(res.json().detail || res.json().message).toMatch(/disabled/i);
        expect(prisma.payout.update).not.toHaveBeenCalled();
        expect(prisma.payout.create).not.toHaveBeenCalled();
        expect(mockPayout.status).toBe('processing');
      } finally { await app.close(); }
    });

  });

  // --------------------------------------------------------------------------
  // 5. AUTH-P1-005: Host Profile & is_verified_host in Auth Middleware
  // --------------------------------------------------------------------------
  describe('AUTH-P1-005: Host Profile Resolution in Auth Middleware', () => {
    const origFindUnique = prisma.user.findUnique;

    afterEach(() => {
      prisma.user.findUnique = origFindUnique;
    });

    it('loads host_profile and correctly sets is_verified_host for approved host', async () => {
      prisma.user.findUnique = vi.fn(async () => ({
        user_id: 'usr_host_10',
        name: 'Pooja Travels',
        email: 'pooja@example.com',
        role: 'user',
        host_profile: {
          host_id: 'host_profile_10',
          status: 'approved',
          bio: 'Licensed Kerala backwater tour specialist',
        },
      })) as any;

      const token = signAccessToken('usr_host_10', 'pooja@example.com');
      const user = await authenticateFromToken(token);

      expect(user).not.toBeNull();
      expect(user?.is_verified_host).toBe(true);
      expect(user?.is_verified).toBe(true);
      expect(user?.bio).toBe('Licensed Kerala backwater tour specialist');
    });

    it('evaluates is_verified_host as false for unapproved or non-host user', async () => {
      prisma.user.findUnique = vi.fn(async () => ({
        user_id: 'usr_regular_1',
        name: 'Regular Traveler',
        email: 'regular@example.com',
        role: 'user',
        host_profile: null,
      })) as any;

      const token = signAccessToken('usr_regular_1', 'regular@example.com');
      const user = await authenticateFromToken(token);

      expect(user).not.toBeNull();
      expect(user?.is_verified_host).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // 6. CONC-P0-007: Booking Concurrency & Seat Hold Protection
  // --------------------------------------------------------------------------
  describe('CONC-P0-007: Booking Concurrency Seat Hold', () => {
    it('prevents overselling when available seats are exhausted by simultaneous requests', async () => {
      let activeHolds = 0;
      const confirmedBooked = 9;
      const totalCapacity = 10; // Exactly 1 seat remaining!

      const mockTrip = {
        trip_id: 'trip_concurrency_01',
        name: 'Concert Express',
        status: 'upcoming',
        joining_open: true,
        travel_date: '2028-06-15',
        price_per_person: 500,
        max_members: totalCapacity,
        host_profile_id: 'host_1',
        leader_id: 'owner_1',
        host_profile: { host_id: 'host_1', user_id: 'owner_1', status: 'approved' },
      };

      const origTripFindUnique = prisma.trip.findUnique;
      const origUserFindUnique = prisma.user.findUnique;
      const origTransaction = prisma.$transaction;
      const origCreateGatewayOrder = PaymentsService.createGatewayOrder;
      const origBookingFlag = (env as any).PACKAGE_ONLINE_BOOKING_ENABLED;
      (env as any).PACKAGE_ONLINE_BOOKING_ENABLED = true;

      prisma.trip.findUnique = vi.fn(async () => mockTrip) as any;
      prisma.user.findUnique = vi.fn(async () => ({ user_id: 'usr_buyer', name: 'Buyer' })) as any;
      prisma.paymentOrder.aggregate = vi.fn(async () => ({ _sum: { ticket_count: 9 } })) as any;
      prisma.tripMember.count = vi.fn(async () => 9) as any;

      PaymentsService.createGatewayOrder = vi.fn(async () => ({
        providerOrderId: 'ord_concurrency_test',
        amount: 500,
        currency: 'INR',
        status: 'created',
        provider: 'cashfree' as const,
      }));

      // Simulate serialized row-level locked transaction execution
      let lockQueue = Promise.resolve();

      prisma.$transaction = (async (cb: any) => {
        // Enforce lock serialization
        return new Promise((resolve, reject) => {
          lockQueue = lockQueue.then(async () => {
            const txMock = {
              $queryRaw: vi.fn(async () => []),
              paymentOrder: {
                aggregate: vi.fn(async ({ where }: any) => {
                  // Distinguish confirmed paid orders from unexpired active holds
                  if (where?.status === 'paid' && where?.reservation_status === 'confirmed') {
                    return { _sum: { ticket_count: confirmedBooked } };
                  }
                  if (where?.reservation_status === 'reserved') {
                    return { _sum: { ticket_count: activeHolds } };
                  }
                  return { _sum: { ticket_count: 0 } };
                }),
                create: vi.fn(async ({ data }: any) => {
                  activeHolds += data.ticket_count;
                  return data;
                }),
              },
              tripMember: {
                count: vi.fn(async () => confirmedBooked),
              },
              user: {
                findUnique: vi.fn(async () => ({ user_id: 'usr_buyer' })),
              },
            };
            try {
              const res = await cb(txMock);
              resolve(res);
            } catch (err) {
              reject(err);
            }
          });
        });
      }) as any;

      try {
        // Attempt 2 simultaneous requests for 1 seat each (only 1 can win)
        const request1 = AgencyBookingService.createAgencyTripOrder(
          'trip_concurrency_01',
          'usr_buyer_1',
          { seats: 1 }
        );
        const request2 = AgencyBookingService.createAgencyTripOrder(
          'trip_concurrency_01',
          'usr_buyer_2',
          { seats: 1 }
        );

        const results = await Promise.allSettled([request1, request2]);
        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter((r) => r.status === 'rejected');

        // Exactly 1 winner, exactly 1 rejected for capacity!
        expect(fulfilled.length).toBe(1);
        expect(rejected.length).toBe(1);

        const rejectionReason = (rejected[0] as PromiseRejectedResult).reason;
        expect(rejectionReason.message).toMatch(/booked or on hold/i);
      } finally {
        prisma.trip.findUnique = origTripFindUnique;
        prisma.user.findUnique = origUserFindUnique;
        prisma.$transaction = origTransaction;
        PaymentsService.createGatewayOrder = origCreateGatewayOrder;
        (env as any).PACKAGE_ONLINE_BOOKING_ENABLED = origBookingFlag;
      }
    });
  });
});
