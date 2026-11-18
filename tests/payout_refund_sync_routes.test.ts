import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import Fastify from 'fastify';
import { env } from '../src/config/env.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { PayoutRefundsService as Refunds } from '../src/modules/agency/payout-refunds.service.js';
import { WebhookService } from '../src/modules/payments/webhook.service.js';
import { twoStageAdminRoutes } from '../src/modules/agency/two-stage-payout.routes.js';
const original = { ...env };
beforeEach(() => {
  vi.restoreAllMocks();
  Object.assign(env, { CASHFREE_CLIENT_ID: 'test-pg', CASHFREE_CLIENT_SECRET: 'test-secret', CASHFREE_ENVIRONMENT: 'SANDBOX', CASHFREE_PAYOUT_ENVIRONMENT: 'SANDBOX', PAYMENT_GATEWAY_PROVIDER: 'cashfree', CASHFREE_PAYOUTS_SCHEMA_READY: 'true' });
  vi.stubEnv('CASHFREE_CLIENT_ID', 'test-pg'); vi.stubEnv('CASHFREE_CLIENT_SECRET', 'test-secret');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
  vi.spyOn(prisma.eventBooking, 'findMany').mockResolvedValue([]);
});
afterEach(() => { Object.assign(env, original); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('authoritative refund synchronization', () => {
  it('reads Cashfree outside the transaction and persists the cumulative amount using PG credentials', async () => {
    const booking = { booking_id: 'b1', status: 'CONFIRMED', provider_order_id: 'order1', provider_payment_id: 'payment1', payment_environment: 'SANDBOX', total_price_paise: 10000n, refunded_amount_paise: 0n };
    vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([booking] as any);
    const update = vi.fn(); let inTransaction = false;
    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => {
      inTransaction = true;
      try { return await fn({ $queryRaw: vi.fn(), booking: { findMany: vi.fn(async () => [booking]), update }, adminAuditLog: { create: vi.fn() } }); }
      finally { inTransaction = false; }
    }) as any);
    vi.mocked(fetch).mockImplementation(async (url, options) => {
      expect(inTransaction).toBe(false); expect(String(url)).toBe('https://sandbox.cashfree.com/pg/orders/order1/refunds');
      expect((options?.headers as Record<string, string>)['x-client-id']).toBe('test-pg');
      return { ok: true, json: async () => [{ order_id: 'order1', cf_payment_id: 'payment1', cf_refund_id: 'r1', refund_amount: 12.34, refund_currency: 'INR', refund_status: 'SUCCESS' }] } as Response;
    });
    await Refunds.forDeparture('dep1');
    expect(update).toHaveBeenCalledWith({ where: { booking_id: 'b1' }, data: { refunded_amount_paise: 1234n } });
  });
  it('never replaces refund evidence with zero on a provider failure', async () => {
    vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([{ booking_id: 'b1', status: 'CONFIRMED', provider_order_id: 'order1', provider_payment_id: 'payment1', payment_environment: 'SANDBOX' }] as any);
    const transaction = vi.spyOn(prisma, '$transaction');
    await expect(Refunds.forDeparture('dep1')).rejects.toThrow(/could not be verified/);
    expect(transaction).not.toHaveBeenCalled();
  });
  it('processes several signed partial-refund deliveries without sharing a payment idempotency marker', async () => {
    vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([{ items: [{ departure_id: 'dep1' }] }] as any);
    const sync = vi.spyOn(Refunds, 'forDeparture').mockResolvedValue([]);
    const marker = vi.spyOn(prisma.webhookIdempotencyLog, 'create');
    for (const id of ['refund1', 'refund2', 'refund1']) {
      const raw = JSON.stringify({ type: 'REFUND_STATUS_WEBHOOK', data: { refund: { order_id: 'order1', refund_id: id } } });
      const timestamp = '1793000000000', signature = createHmac('sha256', 'test-secret').update(timestamp + raw).digest('base64');
      await WebhookService.handleCashfreeWebhook(raw, signature, timestamp, JSON.parse(raw));
    }
    expect(sync).toHaveBeenCalledTimes(3); expect(marker).not.toHaveBeenCalled();
  });
});

describe('admin payout pagination and recovery authorization', () => {
  async function appFor(role: string) {
    const app = Fastify();
    app.addHook('preHandler', async request => { request.user = { user_id: 'admin1', role } as any; });
    await app.register(twoStageAdminRoutes); return app;
  }
  it('returns an accessible next page and applies the search filter', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => ({ departure_id: String(i).padStart(4, '0'), tour: { title: 'Trip' } }));
    const find = vi.spyOn(prisma.departure, 'findMany').mockImplementation((async ({ where }: any) => rows.filter(row => !where.departure_id || row.departure_id > where.departure_id.gt)) as any);
    const app = await appFor('ADMIN');
    try {
      const first = (await app.inject('/finance/departure-payouts?search=Trip')).json();
      expect(first.items).toHaveLength(100); expect(first.next_cursor).toBe('0099');
      const second = (await app.inject(`/finance/departure-payouts?search=Trip&cursor=${first.next_cursor}`)).json();
      expect(second.items[0].departure_id).toBe('0100'); expect(second.next_cursor).toBeNull();
      expect(find.mock.calls[0][0]?.where?.OR).toBeDefined();
    } finally { await app.close(); }
  });
  it('rejects partner recovery before any transfer lookup', async () => {
    const find = vi.spyOn(prisma.departurePayoutStage, 'findUniqueOrThrow');
    const app = await appFor('HOST');
    try {
      const result = await app.inject({ method: 'POST', url: '/finance/payout-stages/s1/recover', payload: { transfer_id: 'mgt_previous', reason: 'Retry request' } });
      expect(result.statusCode).toBe(403); expect(find).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it('rejects partner automation controls before querying or running a worker', async () => {
    const audit = vi.spyOn(prisma.adminAuditLog, 'create'); const app = await appFor('HOST');
    try {
      expect((await app.inject('/finance/payout-automation')).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: '/finance/payout-automation/preview', payload: { reason: 'Not an admin' } })).statusCode).toBe(403);
      expect(audit).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
