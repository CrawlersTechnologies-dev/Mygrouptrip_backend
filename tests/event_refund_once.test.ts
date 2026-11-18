import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { EventRefundService } from '../src/modules/bookings/event-refund.service.js';
import { BookingsService } from '../src/modules/bookings/bookings.service.js';
import { EventsService } from '../src/modules/events/events.service.js';
import { CashfreePaymentProvider } from '../src/integrations/cashfree/pg/client.js';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/utils/jwt.js';

type GatewayStatus = 'processed' | 'pending' | 'failed';

let booking: any;
let sold: number;
let gateway: Map<string, GatewayStatus>;
let nextGatewayStatus: GatewayStatus;
let executeRefund: ReturnType<typeof vi.fn>;

function matches(row: any, where: any): boolean {
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === 'OR') return cond.some((c: any) => matches(row, c));
    if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(row[key]);
    return row[key] === cond;
  });
}

beforeEach(() => {
  booking = {
    booking_id: 'bk_1',
    event_id: 'evt_1',
    ticket_type_id: 'tt_1',
    ticket_count: 2,
    total_price: 1500,
    payment_id: 'pay_1',
    razorpay_order_id: 'cf_order_1',
    order_reference: null,
    payment_provider: 'cashfree',
    status: 'confirmed',
    refund_status: 'requested',
    refund_reason: 'Cannot attend',
    refunded_at: null,
  };
  sold = 10;
  gateway = new Map();
  nextGatewayStatus = 'processed';

  vi.spyOn(prisma.eventBooking, 'findUnique').mockImplementation((async () => ({ ...booking })) as any);
  vi.spyOn(prisma.eventBooking, 'findMany').mockImplementation((async ({ where }: any) => (matches(booking, where) ? [{ ...booking }] : [])) as any);
  vi.spyOn(prisma.eventBooking, 'updateMany').mockImplementation((async ({ where, data }: any) => {
    if (!matches(booking, where)) return { count: 0 };
    booking = { ...booking, ...data };
    return { count: 1 };
  }) as any);
  vi.spyOn(prisma.eventTicketType, 'update').mockImplementation((async ({ data }: any) => {
    sold -= data.quantity_sold.decrement;
    return {};
  }) as any);
  vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => cb(prisma)) as any);
  vi.spyOn(prisma.communityEvent, 'findUnique').mockResolvedValue({ event_id: 'evt_1', host_id: 'host_1' } as any);
  vi.spyOn(prisma.adminAuditLog, 'create').mockResolvedValue({} as any);
  vi.spyOn(EventsService, 'broadcastEventUpdate').mockResolvedValue(undefined as any);

  executeRefund = vi.fn(async (params: any) => {
    const status = gateway.get(params.idempotencyKey) ?? nextGatewayStatus;
    gateway.set(params.idempotencyKey, status);
    return { refundId: params.idempotencyKey, status, amount: params.amountInPaise / 100, rawResponse: { refund_status: status } };
  });
  vi.spyOn(PaymentsService, 'executeRefund').mockImplementation(executeRefund as any);
  vi.spyOn(PaymentsService, 'fetchRefund').mockImplementation((async (_orderId: string, refundId: string) => {
    const status = gateway.get(refundId);
    return status ? { refundId, status, amount: 15 } : null;
  }) as any);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('event refund approval runs once', () => {
  it('a second approval of a completed refund is refused and seats are released once', async () => {
    await expect(EventRefundService.approve('bk_1', 'Cannot attend')).resolves.toMatchObject({ status: 'refunded' });
    await expect(EventRefundService.approve('bk_1', 'Cannot attend')).rejects.toThrow(/already refunded/);

    expect(executeRefund).toHaveBeenCalledTimes(1);
    expect(sold).toBe(8);
    expect(booking).toMatchObject({ status: 'refunded', refund_status: 'refunded' });
  });

  it('approving a pending refund again checks the gateway instead of refunding or releasing seats again', async () => {
    nextGatewayStatus = 'pending';
    await expect(EventRefundService.approve('bk_1', 'Cannot attend')).resolves.toMatchObject({ status: 'pending' });
    expect(booking).toMatchObject({ status: 'cancelled', refund_status: 'pending' });
    expect(sold).toBe(8);

    await expect(EventRefundService.approve('bk_1', 'Cannot attend')).resolves.toMatchObject({ status: 'pending' });
    expect(sold).toBe(8);

    gateway.set('rfnd_bk_1', 'processed');
    await expect(EventRefundService.approve('bk_1', 'Cannot attend')).resolves.toMatchObject({ status: 'refunded' });
    expect(booking).toMatchObject({ status: 'refunded', refund_status: 'refunded' });
    expect(booking.refunded_at).toBeInstanceOf(Date);
    expect(sold).toBe(8);
    expect(executeRefund).toHaveBeenCalledTimes(1);
  });

  it('simultaneous approvals send one refund and release seats once', async () => {
    const results = await Promise.allSettled([
      EventRefundService.approve('bk_1', 'Cannot attend'),
      EventRefundService.approve('bk_1', 'Cannot attend'),
      EventRefundService.approve('bk_1', 'Cannot attend'),
    ]);

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(String(r.reason)).toMatch(/already being processed|already refunded/);
    expect(executeRefund).toHaveBeenCalledTimes(1);
    expect(sold).toBe(8);
    expect(booking.refund_status).toBe('refunded');
  });

  it('a refund approved while another request is mid-flight does not reopen it', async () => {
    let finishGateway!: () => void;
    executeRefund.mockImplementationOnce((params: any) => new Promise(resolve => {
      finishGateway = () => {
        gateway.set(params.idempotencyKey, 'processed');
        resolve({ refundId: params.idempotencyKey, status: 'processed', amount: 15 });
      };
    }));

    const first = EventRefundService.approve('bk_1', 'Cannot attend');
    await vi.waitFor(() => expect(booking.refund_status).toBe('processing'));
    await expect(EventRefundService.approve('bk_1', 'Cannot attend')).rejects.toThrow(/already being processed/);
    expect(booking.refund_status).toBe('processing');

    finishGateway();
    await expect(first).resolves.toMatchObject({ status: 'refunded' });
    expect(sold).toBe(8);
  });

  it('a gateway failure leaves the request open and seats untouched, so it can be retried', async () => {
    nextGatewayStatus = 'failed';
    await expect(EventRefundService.approve('bk_1', 'Cannot attend')).rejects.toThrow(/refund failed/i);
    expect(booking).toMatchObject({ status: 'confirmed', refund_status: 'requested', refunded_at: null });
    expect(sold).toBe(10);
  });

  it('a claim abandoned by a crash is retried with the same refund id', async () => {
    booking = { ...booking, refund_status: 'processing', refunded_at: new Date(Date.now() - 10 * 60 * 1000) };
    await expect(EventRefundService.approve('bk_1', 'Cannot attend')).resolves.toMatchObject({ status: 'refunded' });
    expect(executeRefund).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'rfnd_bk_1' }), 'cashfree');
    expect(sold).toBe(8);
  });

  it('only open requests can be rejected', async () => {
    nextGatewayStatus = 'pending';
    await EventRefundService.approve('bk_1', 'Cannot attend');
    await expect(EventRefundService.reject('bk_1')).rejects.toThrow(/cannot be rejected/);
    expect(booking.refund_status).toBe('pending');

    booking = { ...booking, status: 'confirmed', refund_status: 'requested' };
    await expect(EventRefundService.reject('bk_1', 'Too late')).resolves.toMatchObject({ refund_status: 'rejected' });
  });

  it('a host cannot refund a booking from another event', async () => {
    booking = { ...booking, event_id: 'evt_other' };
    await expect(BookingsService.processRefund('evt_1', 'bk_1', { user_id: 'host_1', role: 'host' }, 'approve'))
      .rejects.toThrow(/not found/i);
    expect(executeRefund).not.toHaveBeenCalled();
    expect(sold).toBe(10);
  });

  it('the refund webhook brings a pending refund up to date without releasing seats again', async () => {
    nextGatewayStatus = 'pending';
    await EventRefundService.approve('bk_1', 'Cannot attend');
    gateway.set('rfnd_bk_1', 'processed');

    await EventRefundService.syncOrder('cf_order_1');
    await EventRefundService.syncOrder('cf_order_1');

    expect(booking.refund_status).toBe('refunded');
    expect(sold).toBe(8);
    expect(executeRefund).toHaveBeenCalledTimes(1);
  });

  it('over HTTP, a repeated admin approval is refused and seats are released once', async () => {
    vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_admin', email: 'admin@example.invalid', name: 'Admin', role: 'admin', account_status: 'ACTIVE',
      created_at: new Date(), profile_completed_at: new Date(), host_profile: null, business_memberships: [],
    } as any);

    const app = await buildApp();
    try {
      const request = () => app.inject({
        method: 'POST',
        url: '/api/admin/bookings/bk_1/refund',
        headers: { authorization: `Bearer ${signAccessToken('usr_admin', 'admin@example.invalid')}` },
        payload: { action: 'approve' },
      });
      const first = await request();
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toMatchObject({ refund_status: 'refunded', status: 'refunded' });

      const second = await request();
      expect(second.statusCode).toBe(400);
      expect(executeRefund).toHaveBeenCalledTimes(1);
      expect(sold).toBe(8);
    } finally {
      await app.close();
    }
  });
});

describe('Cashfree refund client', () => {
  beforeEach(() => {
    vi.stubEnv('CASHFREE_CLIENT_ID', 'test-only-id');
    vi.stubEnv('CASHFREE_CLIENT_SECRET', 'test-only-secret');
  });

  it('a retried refund_id that Cashfree rejects returns the existing refund instead of "failed"', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ code: 'refund_id_already_exists' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ refund_id: 'rfnd_bk_1', refund_status: 'PENDING', refund_amount: 15 }) });
    vi.stubGlobal('fetch', fetchMock);

    const result = await new CashfreePaymentProvider().createRefund({ orderId: 'cf_order_1', amountInPaise: 1500, idempotencyKey: 'rfnd_bk_1', reason: 'retry' });
    expect(result).toMatchObject({ refundId: 'rfnd_bk_1', status: 'pending' });
    expect(fetchMock.mock.calls[1][0]).toMatch(/\/orders\/cf_order_1\/refunds\/rfnd_bk_1$/);
  });

  it('maps FAILED and CANCELLED refunds to failed, and an unknown refund to null', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ refund_id: 'r1', refund_status: 'FAILED' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ refund_id: 'r1', refund_status: 'CANCELLED' }) })
      .mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ code: 'refund_not_found' }) }));

    const provider = new CashfreePaymentProvider();
    expect((await provider.getRefund('o1', 'r1'))?.status).toBe('failed');
    expect((await provider.getRefund('o1', 'r1'))?.status).toBe('failed');
    expect(await provider.getRefund('o1', 'r1')).toBeNull();
  });
});
