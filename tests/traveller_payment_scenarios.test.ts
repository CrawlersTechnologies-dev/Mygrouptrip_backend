import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/shared/database/prisma.client.js', () => {
  const model = () => Object.fromEntries(['findUnique', 'findFirst', 'findMany', 'create', 'createMany', 'upsert', 'update', 'updateMany', 'aggregate', 'count', 'deleteMany'].map(k => [k, vi.fn()]));
  const db = Object.fromEntries(['paymentOrder', 'paymentTransaction', 'trip', 'tripMember', 'eventTicketType', 'user', 'communityEvent', 'eventBooking', 'ticketBatch', 'attendeeTicket', 'refund', 'platformSetting'].map(k => [k, model()])) as any;
  db.$queryRaw = vi.fn().mockResolvedValue([]); db.$transaction = vi.fn(async (cb: any) => cb(db));
  return { prisma: db };
});
vi.mock('../src/shared/auth/rbac.service.js', () => ({ assertUserCannotBookOwnBusinessInventory: vi.fn() }));
vi.mock('../src/websocket/redisPubSub.js', () => ({ publishWsEvent: vi.fn().mockResolvedValue(undefined) }));
import { prisma } from '../src/shared/database/prisma.client.js';
import { publishWsEvent } from '../src/websocket/redisPubSub.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { BookingsRepository } from '../src/modules/bookings/bookings.repository.js';
import { isTerminalUnpayableOrder, paymentOrderHistoryStatus } from '../src/modules/payments/payment-order-status.js';

const db = prisma as any;
const paid = { orderStatus: 'PAID', paymentId: 'cf-pay', amountInPaise: 10000, currency: 'INR' };

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (cb: any) => cb(db));
  db.$queryRaw.mockResolvedValue([]);
  vi.mocked(publishWsEvent).mockResolvedValue(undefined as any);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('payment history status', () => {
  it.each([
    [{ status: 'paid' }, undefined, undefined, 'PAID'],
    [{ status: 'expired', reservation_status: 'expired' }, undefined, undefined, 'FAILED'],
    [{ status: 'cancelled' }, undefined, undefined, 'FAILED'],
    [{ status: 'expired' }, { status: 'success' }, undefined, 'PAID'],
    [{ status: 'created', reservation_status: 'confirmed' }, undefined, undefined, 'PENDING'],
    [{ status: 'created', reservation_status: 'reserved' }, { status: 'pending' }, undefined, 'PENDING'],
    [{ status: 'created', reservation_status: 'reserved' }, undefined, undefined, null],
    [{ status: 'refunded' }, undefined, { status: 'pending' }, 'REFUND_PENDING'],
    [{ status: 'refunded' }, undefined, { status: 'rejected' }, 'REFUND_PENDING'],
    [{ status: 'refunded' }, undefined, { status: 'processed' }, 'REFUNDED'],
    [{ status: 'refunded' }, undefined, undefined, 'REFUNDED'],
  ])('%j with attempt %j and refund %j is %s', (order, attempt, refund, expected) => {
    expect(paymentOrderHistoryStatus(order, attempt, refund)).toBe(expected);
  });

  it('keeps an expired order payable only when money is owed', () => {
    expect(isTerminalUnpayableOrder({ status: 'expired', amount: 100 })).toBe(false);
    expect(isTerminalUnpayableOrder({ status: 'expired', amount: 0 })).toBe(true);
    expect(isTerminalUnpayableOrder({ status: 'failed', amount: 100 })).toBe(true);
    expect(isTerminalUnpayableOrder({ status: 'created', amount: 100 })).toBe(false);
  });
});

describe('event ticket paid after the hold expired', () => {
  const order = { order_id: 'order-e', razorpay_order_id: 'cf-e', payment_provider: 'cashfree', event_id: 'event-e', ticket_type_id: 'ticket-e', user_id: 'traveler', status: 'expired', reservation_status: 'expired', amount: 100, ticket_count: 1, trip_id: null };
  beforeEach(() => {
    db.paymentOrder.findUnique.mockResolvedValue(order);
    db.trip.findUnique.mockResolvedValue(null);
    db.communityEvent.findUnique.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValue({ name: 'Traveler', email: 'traveler@example.test' });
    db.eventBooking.upsert.mockResolvedValue({ booking_id: 'booking-e', ticket_count: 1 });
    db.ticketBatch.create.mockResolvedValue({ batch_id: 'batch-e' });
    vi.spyOn(PaymentsService, 'getCashfreeOrderPayment').mockResolvedValue(paid as any);
  });

  it('confirms the Cashfree-paid ticket and records Cashfree as the provider for refunds', async () => {
    db.eventTicketType.findUnique.mockResolvedValue({ price: 100, quantity: 10, quantity_sold: 0, reserved_quantity: 0 });
    const result = await PaymentsService.fulfillOrder('cf-e', undefined, undefined, true);
    expect(result.verified).toBe(true);
    const upsert = db.eventBooking.upsert.mock.calls[0][0];
    expect(upsert.create.payment_provider).toBe('cashfree');
    expect(upsert.update.payment_provider).toBe('cashfree');
    expect(db.paymentOrder.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'paid', reservation_status: 'confirmed' }) }));
  });

  it('refuses when the tickets sold out in the meantime', async () => {
    db.eventTicketType.findUnique.mockResolvedValue({ price: 100, quantity: 10, quantity_sold: 10 });
    await expect(PaymentsService.fulfillOrder('cf-e', undefined, undefined, true)).rejects.toThrow(/sold out/);
    expect(db.eventBooking.upsert).not.toHaveBeenCalled();
  });

  it('still refuses an expired free order', async () => {
    db.paymentOrder.findUnique.mockResolvedValue({ ...order, payment_provider: null, amount: 0 });
    await expect(PaymentsService.fulfillOrder('cf-e', undefined, undefined, true)).rejects.toThrow(/terminal state: expired/);
  });
});

describe('agency trip paid after the hold expired', () => {
  const order = { order_id: 'order-a', order_reference: '1234567890123456', razorpay_order_id: 'cf-a', payment_provider: 'cashfree', event_id: 'trip-a', user_id: 'traveler', status: 'expired', reservation_status: 'expired', amount: 100, ticket_count: 2, created_at: new Date() };
  const verify = () => AgencyBookingService.verifyAgencyTripPayment({ trip_id: 'trip-a', razorpay_order_id: 'cf-a', user_id: 'traveler' });
  const seatsTaken = (paidSeats: number, held = 0) => {
    db.paymentOrder.aggregate.mockResolvedValueOnce({ _sum: { ticket_count: paidSeats } }).mockResolvedValueOnce({ _sum: { ticket_count: held } });
    db.tripMember.count.mockResolvedValue(0);
  };
  beforeEach(() => {
    db.paymentOrder.findFirst.mockResolvedValue(order);
    db.trip.findUnique.mockResolvedValue({ trip_id: 'trip-a', name: 'Trip A', max_members: 10, host_profile: null });
    db.user.findUnique.mockResolvedValue({ name: 'Traveler' });
    vi.spyOn(PaymentsService, 'getCashfreeOrderPayment').mockResolvedValue(paid as any);
  });

  it('confirms when seats are still free', async () => {
    seatsTaken(8);
    const result = await verify();
    expect(result.status).toBe('CONFIRMED');
    expect(db.paymentOrder.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'paid', reservation_status: 'confirmed' }) }));
    expect(db.$queryRaw.mock.calls.some((call: any[]) => String(call[0]).includes('"trips"'))).toBe(true);
  });

  it('refuses when the seats were sold to someone else', async () => {
    seatsTaken(7, 2);
    await expect(verify()).rejects.toMatchObject({ statusCode: 409 });
    expect(db.paymentOrder.update).not.toHaveBeenCalled();
    expect(db.tripMember.upsert).not.toHaveBeenCalled();
  });
});

describe('agency cancellation', () => {
  beforeEach(() => {
    db.paymentOrder.findFirst.mockResolvedValue({ order_id: 'order-c', event_id: 'trip-c', user_id: 'traveler', status: 'paid', amount: 1000, ticket_count: 1 });
    db.trip.findUnique.mockResolvedValue({ trip_id: 'trip-c', name: 'Trip C', travel_date: new Date(Date.now() + 30 * 864e5).toISOString() });
    db.refund.findFirst.mockResolvedValue(null);
  });

  it('refunds only once when two cancels race', async () => {
    db.paymentOrder.updateMany.mockResolvedValue({ count: 0 });
    const refund = vi.spyOn(PaymentsService, 'executeRefund');
    await expect(AgencyBookingService.cancelAgencyTripBooking('order-c', 'traveler')).rejects.toMatchObject({ statusCode: 409 });
    expect(db.refund.create).not.toHaveBeenCalled();
    expect(refund).not.toHaveBeenCalled();
  });

  it('claims the paid order before creating the refund', async () => {
    db.paymentOrder.updateMany.mockResolvedValue({ count: 1 });
    db.paymentOrder.findUnique.mockResolvedValue({ order_id: 'order-c', razorpay_order_id: 'cf-c' });
    db.refund.create.mockResolvedValue({ refund_id: 'ref-c' });
    db.paymentOrder.count.mockResolvedValue(0);
    db.tripMember.deleteMany.mockResolvedValue({ count: 1 });
    db.paymentTransaction.findFirst.mockResolvedValue({ payment_id: 'cf-pay' });
    vi.spyOn(PaymentsService, 'executeRefund').mockResolvedValue({ refundId: 'cf-ref', status: 'processed', amount: 1000 } as any);
    const result = await AgencyBookingService.cancelAgencyTripBooking('order-c', 'traveler');
    expect(db.paymentOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { order_id: 'order-c', user_id: 'traveler', status: 'paid' } }));
    expect(result.refund_status).toBe('PROCESSED');
  });
});

describe('My Tickets', () => {
  it('lists only paid event orders and does not double count orders merged into a booking', async () => {
    db.eventBooking.findMany.mockResolvedValue([{ booking_id: 'bk-1', event_id: 'event-1', ticket_type_id: 't-1', ticket_count: 2, total_price: 200, razorpay_order_id: 'cf-first', created_at: new Date(), status: 'confirmed', payment_status: 'completed' }]);
    db.paymentOrder.findMany.mockResolvedValue([
      { order_id: 'o-merged', razorpay_order_id: 'cf-second', booking_id: 'bk-1', event_id: 'event-1', ticket_type_id: 't-1', ticket_count: 1, amount: 100, status: 'paid', created_at: new Date() },
      { order_id: 'o-trip', razorpay_order_id: 'cf-trip', booking_id: null, event_id: 'trip-1', ticket_type_id: 'standard', ticket_count: 1, amount: 900, status: 'paid', created_at: new Date() },
      { order_id: 'o-old', razorpay_order_id: 'rzp-old', booking_id: null, event_id: 'event-2', ticket_type_id: 't-2', ticket_count: 1, amount: 50, status: 'paid', created_at: new Date() },
    ]);
    db.communityEvent.findUnique.mockImplementation(async ({ where }: any) => (where.event_id.startsWith('event') ? { event_id: where.event_id, title: 'Event' } : null));
    db.eventTicketType.findUnique.mockResolvedValue(null);

    const bookings = await BookingsRepository.findByUser('traveler');

    expect(db.paymentOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { user_id: 'traveler', status: { in: ['paid', 'completed'] } } }));
    expect(bookings.map((b: any) => [b.event_id, b.ticket_count])).toEqual(expect.arrayContaining([['event-1', 2], ['event-2', 1]]));
    expect(bookings).toHaveLength(2);
  });
});
