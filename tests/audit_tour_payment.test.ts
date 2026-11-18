vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/shared/database/prisma.client.js', () => {
  const model = () => Object.fromEntries(['findUnique', 'findFirst', 'findMany', 'create', 'createMany', 'update', 'deleteMany', 'aggregate'].map(k => [k, vi.fn()]));
  return { prisma: { booking: model(), departure: model(), seatHold: model(), tourTicket: model(), paymentTransaction: model(), platformSetting: model(), user: model(), $transaction: vi.fn(), $queryRaw: vi.fn() } };
});
vi.mock('../src/shared/auth/rbac.service.js', () => ({ assertUserCannotBookOwnBusinessInventory: vi.fn() }));
vi.mock('../src/modules/payments/payments.service.js', () => ({ PaymentsService: { getProvider: vi.fn(), getCashfreeOrderPayment: vi.fn() } }));
import { prisma } from '../src/shared/database/prisma.client.js';
import { env } from '../src/config/env.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { TourPaymentService } from '../src/modules/tours/tour-payment.service.js';
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { SeatHoldService } from '../src/modules/tours/seat-hold.service.js';

const db = prisma as any;
const signature = () => crypto.createHmac('sha256', 'audit-test-secret').update('order_a|pay_a').digest('hex');
const details = () => ({ razorpay_order_id: 'order_a', razorpay_payment_id: 'pay_a', razorpay_signature: signature() });
let booking: any, departure: any, fetchMock: any;
const savedEnv = { ...env };
beforeEach(() => {
  vi.restoreAllMocks(); vi.resetAllMocks(); db.booking.findMany.mockResolvedValue([]);
  env.RAZORPAY_KEY_ID = 'rzp_test_audit'; env.RAZORPAY_KEY_SECRET = 'audit-test-secret';
  (env as any).PACKAGE_ONLINE_BOOKING_ENABLED = true; (env as any).PAYMENT_GATEWAY_PROVIDER = 'cashfree';
  (env as any).CASHFREE_CLIENT_ID = 'cf_test_audit'; (env as any).CASHFREE_CLIENT_SECRET = 'cf-audit-secret';
  db.platformSetting.findUnique.mockResolvedValue({ value: '5' });
  booking = {
    booking_id: 'booking_a', user_id: 'traveler', booking_reference: 'MGT-A', status: 'PENDING_PAYMENT',
    provider_order_id: 'order_a', provider_payment_id: null, seat_hold_id: 'hold_a', currency: 'INR', total_price_paise: 20000n,
    items: [{ departure_id: 'dep_a', quantity: 2 }], user: { name: 'Traveler', email: 'test@example.test' }
  };
  departure = {
    departure_id: 'dep_a', total_seats: 3, booked_seats: 0, status: 'OPEN', start_date: new Date('2099-01-01'),
    end_date: new Date('2099-01-02'), price_paise: 10000n, tour: { title: 'Trip', status: 'PUBLISHED', host: { status: 'approved' } }
  };
  db.booking.findFirst.mockImplementation(async () => ({ ...booking }));
  db.booking.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.booking_reference) return null;
    return { ...booking };
  });
  db.booking.create.mockImplementation(async ({ data }: any) => ({ ...booking, ...data }));
  db.booking.update.mockImplementation(async ({ data }: any) => Object.assign(booking, data));
  db.departure.findUnique.mockImplementation(async () => ({ ...departure }));
  db.departure.update.mockImplementation(async ({ data }: any) => Object.assign(departure, data));
  db.seatHold.aggregate.mockResolvedValue({ _sum: { seats_count: 0 } });
  db.seatHold.deleteMany.mockResolvedValue({ count: 1 });
  db.paymentTransaction.findUnique.mockResolvedValue(null);
  db.tourTicket.findMany.mockResolvedValue([{ ticket_id: 'saved_ticket' }]);
  db.$queryRaw.mockResolvedValue([]);
  db.$transaction.mockImplementation(async (cb: any) => cb(db));
  fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'pay_a', order_id: 'order_a', status: 'captured', amount: 20000, currency: 'INR' }) });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); Object.assign(env, savedEnv); });

describe('tour payment regression', () => {
  it('returns the owned provider order ID for native checkout recovery', async () => {
    booking.status = 'EXPIRED';
    const result = await TourBookingService.recoverCheckout('booking_a', 'traveler');
    expect(db.booking.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { booking_id: 'booking_a', user_id: 'traveler' } }));
    expect(result).toMatchObject({ booking_id: 'booking_a', provider_order_id: 'order_a', retry_allowed: false });
  });
  it.each(['', undefined, 'not-a-signature', '0'.repeat(64)])('rejects missing/invalid proof %s before reads or writes', async s => {
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', { ...details(), razorpay_signature: s as any })).rejects.toThrow(/signature/);
    expect(db.booking.findFirst).not.toHaveBeenCalled(); expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('fails closed without configured provider credentials', async () => {
    env.RAZORPAY_KEY_SECRET = '';
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', details())).rejects.toMatchObject({ statusCode: 503 });
  });
  it('rejects a valid proof for a different booking order', async () => {
    booking.provider_order_id = 'order_other';
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', details())).rejects.toThrow('does not belong');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([{ status: 'authorized' }, { amount: 1 }, { currency: 'USD' }, { order_id: 'order_other' }, { id: 'pay_other' }])('rejects provider mismatch %j', async change => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: 'pay_a', order_id: 'order_a', status: 'captured', amount: 20000, currency: 'INR', ...change }) });
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', details())).rejects.toThrow('not captured');
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('persists tickets, payment binding and seats once, then returns saved tickets', async () => {
    const result = await TourBookingService.verifyBookingPayment('booking_a', 'traveler', details());
    expect(result.tickets).toHaveLength(2); expect(db.tourTicket.createMany).toHaveBeenCalledWith({ data: result.tickets });
    expect(booking.provider_payment_id).toBe('pay_a'); expect(departure.booked_seats).toBe(2);
    expect(db.seatHold.deleteMany).toHaveBeenCalledWith({ where: { hold_id: 'hold_a', departure_id: 'dep_a', user_id: 'traveler' } });
    const retry = await TourBookingService.verifyBookingPayment('booking_a', 'traveler', details());
    expect(retry.idempotent).toBe(true); expect(retry.tickets).toEqual([{ ticket_id: 'saved_ticket' }]);
    expect(db.departure.update).toHaveBeenCalledTimes(1);
  });
  it('rechecks status after obtaining the booking lock for overlapping retries', async () => {
    db.$queryRaw.mockImplementationOnce(async () => { booking.status = 'CONFIRMED'; booking.provider_payment_id = 'pay_a'; return []; });
    const result = await TourBookingService.verifyBookingPayment('booking_a', 'traveler', details());
    expect(result.idempotent).toBe(true); expect(db.departure.update).not.toHaveBeenCalled();
  });
  it('rejects a previously recorded payment rather than overwriting it', async () => {
    db.paymentTransaction.findUnique.mockResolvedValue({ payment_id: 'pay_a', order_id: 'another_order' });
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', details())).rejects.toThrow('already been used');
    expect(db.departure.update).not.toHaveBeenCalled();
  });
  it('preserves other active holds when late payment has insufficient capacity', async () => {
    db.seatHold.aggregate.mockResolvedValue({ _sum: { seats_count: 2 } });
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', details())).rejects.toThrow('capacity');
    expect(db.departure.update).not.toHaveBeenCalled();
  });
  it('propagates row-lock failure without confirming seats', async () => {
    db.$queryRaw.mockRejectedValue(new Error('lock unavailable'));
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', details())).rejects.toThrow('lock unavailable');
    expect(db.booking.update).not.toHaveBeenCalled();
  });
  it.each([{ departure_id: 'dep_other', seats_count: 2 }, { departure_id: 'dep_a', seats_count: 1 }])('rejects mismatched hold %j', async hold => {
    db.seatHold.findFirst.mockResolvedValue({ ...hold, expires_at: new Date(Date.now() + 600000) });
    await expect(TourBookingService.createCheckoutSession('dep_a', 'traveler', 2, 'hold_a')).rejects.toThrow('does not match');
    expect(db.booking.create).not.toHaveBeenCalled();
  });
  it('persists provider order before returning checkout', async () => {
    vi.spyOn(SeatHoldService, 'acquireHold').mockResolvedValue({ hold_id: 'hold_a' } as any);
    const createOrder = vi.fn().mockResolvedValue({ providerOrderId: 'order_a', provider: 'cashfree', amount: 20000, currency: 'INR', paymentSessionId: 'session_a' });
    vi.mocked(PaymentsService.getProvider).mockReturnValue({ createOrder } as any);
    await TourBookingService.createCheckoutSession('dep_a', 'traveler', 2);
    expect(db.booking.update).toHaveBeenCalledWith({ where: { booking_id: 'booking_a' }, data: { provider_order_id: 'order_a' } });
    expect(createOrder).toHaveBeenCalledWith(expect.objectContaining({ notes: { tour_booking_id: 'booking_a' }, amountInPaise: 20000 }));
  });
  it('does not fabricate a mock order when the gateway fails', async () => {
    vi.spyOn(SeatHoldService, 'acquireHold').mockResolvedValue({ hold_id: 'hold_a' } as any);
    vi.spyOn(TourPaymentService, 'createOrder').mockRejectedValue(new Error('gateway unavailable'));
    await expect(TourBookingService.createCheckoutSession('dep_a', 'traveler', 2)).rejects.toThrow('gateway unavailable');
    expect(booking.status).toBe('CANCELLED'); expect(db.seatHold.deleteMany).toHaveBeenCalled();
  });
  it.each([0, -1, 1.5, NaN, Infinity, 21])('rejects invalid seat count %s', async n => {
    await expect(TourBookingService.createCheckoutSession('dep_a', 'traveler', n)).rejects.toThrow('integer');
    await expect(SeatHoldService.acquireHold('dep_a', 'traveler', n)).rejects.toThrow('integer');
  });
});

describe('tour checkout gate', () => {
  it('refuses checkout while online booking is switched off', async () => {
    (env as any).PACKAGE_ONLINE_BOOKING_ENABLED = false;
    await expect(TourBookingService.createCheckoutSession('dep_a', 'traveler', 2)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.booking.create).not.toHaveBeenCalled(); expect(db.seatHold.deleteMany).not.toHaveBeenCalled();
  });
  it.each([undefined, 'pending', 'rejected'])('refuses checkout for an agency with status %s', async status => {
    departure.tour.host = { status };
    await expect(TourBookingService.createCheckoutSession('dep_a', 'traveler', 2)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.booking.create).not.toHaveBeenCalled();
  });
});

describe('tour commission snapshot', () => {
  it('stores the platform rate, commission and net on the confirmed booking', async () => {
    await TourBookingService.verifyBookingPayment('booking_a', 'traveler', details());
    expect(booking.commission_rate).toBe(5);
    expect(booking.commission_amount_paise).toBe(1000n);
    expect(booking.net_amount_paise).toBe(19000n);
    expect(booking.paid_at).toBeInstanceOf(Date);
  });
  it('uses the agency override instead of the platform rate', async () => {
    booking.items = [{ departure_id: 'dep_a', quantity: 2, departure: { tour: { host: { commission_rate_override: 12.5 } } } }];
    await TourBookingService.verifyBookingPayment('booking_a', 'traveler', details());
    expect(booking.commission_rate).toBe(12.5);
    expect(booking.commission_amount_paise).toBe(2500n);
    expect(booking.net_amount_paise).toBe(17500n);
  });
});

describe('tour Cashfree payments', () => {
  const paid = (change: any = {}) => ({ orderStatus: 'PAID', amountInPaise: 20000, currency: 'INR', paymentId: 'cf_pay_1', ...change });
  beforeEach(() => {
    booking.payment_provider = 'cashfree';
    vi.mocked(PaymentsService.getCashfreeOrderPayment).mockResolvedValue(paid());
  });

  it('creates a Cashfree order and returns the checkout session when Cashfree is active', async () => {
    (env as any).PAYMENT_GATEWAY_PROVIDER = 'cashfree';
    vi.spyOn(SeatHoldService, 'acquireHold').mockResolvedValue({ hold_id: 'hold_a' } as any);
    db.user.findUnique.mockResolvedValue({ name: 'Traveler', email: 'test@example.test', phone: '9000000001' });
    const createOrder = vi.fn().mockResolvedValue({ providerOrderId: 'order_a', provider: 'cashfree', amount: 20000, currency: 'INR', paymentSessionId: 'session_a' });
    vi.mocked(PaymentsService.getProvider).mockReturnValue({ createOrder } as any);
    const result: any = await TourBookingService.createCheckoutSession('dep_a', 'traveler', 2);
    expect(PaymentsService.getProvider).toHaveBeenCalledWith('cashfree');
    expect(db.booking.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ payment_provider: 'cashfree' }) }));
    expect(result).toMatchObject({ payment_provider: 'cashfree', provider_order_id: 'order_a', payment_session_id: 'session_a' });
    expect(result.razorpay_order_id).toBeUndefined(); expect(result.key_id).toBeUndefined();
  });
  it('rejects a Cashfree order without a checkout session', async () => {
    (env as any).PAYMENT_GATEWAY_PROVIDER = 'cashfree';
    vi.spyOn(SeatHoldService, 'acquireHold').mockResolvedValue({ hold_id: 'hold_a' } as any);
    db.user.findUnique.mockResolvedValue(null);
    vi.mocked(PaymentsService.getProvider).mockReturnValue({ createOrder: vi.fn().mockResolvedValue({ providerOrderId: 'order_a', provider: 'cashfree', amount: 20000, currency: 'INR' }) } as any);
    await expect(TourBookingService.createCheckoutSession('dep_a', 'traveler', 2)).rejects.toMatchObject({ statusCode: 502 });
    expect(booking.status).toBe('CANCELLED');
  });
  it('fails closed when Cashfree is active but not configured', async () => {
    (env as any).PAYMENT_GATEWAY_PROVIDER = 'cashfree'; (env as any).CASHFREE_CLIENT_SECRET = '';
    await expect(TourBookingService.createCheckoutSession('dep_a', 'traveler', 2)).rejects.toMatchObject({ statusCode: 503 });
    expect(db.booking.create).not.toHaveBeenCalled();
  });
  it('confirms only after Cashfree reports the order paid, storing Cashfree\'s payment id', async () => {
    const result = await TourBookingService.verifyBookingPayment('booking_a', 'traveler', {});
    expect(PaymentsService.getCashfreeOrderPayment).toHaveBeenCalledWith('order_a');
    expect(result.status).toBe('CONFIRMED'); expect(booking.provider_payment_id).toBe('cf_pay_1');
    expect(departure.booked_seats).toBe(2); expect(fetchMock).not.toHaveBeenCalled();
    expect(booking.commission_amount_paise).toBe(1000n);
  });
  it.each([{ orderStatus: 'ACTIVE', paymentId: undefined }, { amountInPaise: 19999 }, { currency: 'USD' }, { paymentId: undefined }])('rejects Cashfree state %j', async change => {
    vi.mocked(PaymentsService.getCashfreeOrderPayment).mockResolvedValue(paid(change));
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', {})).rejects.toThrow('not captured');
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('does not let another user confirm the booking', async () => {
    db.booking.findFirst.mockResolvedValue(null);
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'intruder', {})).rejects.toMatchObject({ statusCode: 404 });
    expect(PaymentsService.getCashfreeOrderPayment).not.toHaveBeenCalled();
  });
  it('rejects Razorpay proof for a Cashfree booking', async () => {
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', details())).rejects.toThrow('gateway does not match');
    expect(fetchMock).not.toHaveBeenCalled(); expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('requires Razorpay proof for a Razorpay booking', async () => {
    booking.payment_provider = null;
    await expect(TourBookingService.verifyBookingPayment('booking_a', 'traveler', {})).rejects.toThrow('razorpay_order_id and razorpay_payment_id are required');
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('ignores the payment id in a Cashfree webhook and uses the one Cashfree reports', async () => {
    await TourBookingService.fulfillFromWebhook('order_a', 'spoofed_payment');
    expect(booking.provider_payment_id).toBe('cf_pay_1');
  });

  it.each([
    ['seatHold', 'deleteMany'], ['departure', 'update'], ['tourTicket', 'createMany'],
  ])('aborts free-booking confirmation when %s.%s fails', async (model, operation) => {
    departure.price_paise = 0n;
    vi.spyOn(SeatHoldService, 'acquireHold').mockResolvedValue({ hold_id: 'hold_free' } as any);
    db[model][operation].mockRejectedValue(new Error('database write failed'));
    await expect(TourBookingService.createCheckoutSession('dep_a', 'traveler', 1))
      .rejects.toThrow('database write failed');
  });

  it('confirms free/zero-price departures directly without calling payment gateway createOrder', async () => {
    departure.price_paise = 0n;
    vi.spyOn(SeatHoldService, 'acquireHold').mockResolvedValue({ hold_id: 'hold_free' } as any);
    const createOrderSpy = vi.spyOn(TourPaymentService, 'createOrder');

    const result: any = await TourBookingService.createCheckoutSession('dep_a', 'traveler', 1);

    expect(createOrderSpy).not.toHaveBeenCalled();
    expect(result.status).toBe('CONFIRMED');
    expect(result.is_free).toBe(true);
    expect(result.total_price_inr).toBe(0);
    expect(result.tickets).toHaveLength(1);
    expect(db.booking.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: 'CONFIRMED',
        payment_provider: 'free',
      }),
    }));
  });
});

