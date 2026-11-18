vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/shared/database/prisma.client.js', () => ({ prisma: {
  seatHold: { findFirst: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn(), aggregate: vi.fn(), create: vi.fn() },
  booking: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
  departure: { findUnique: vi.fn() }, $transaction: vi.fn(), $queryRaw: vi.fn(),
} }));
vi.mock('../src/shared/auth/rbac.service.js', () => ({ assertUserCannotBookOwnBusinessInventory: vi.fn() }));
vi.mock('../src/modules/tours/tour-payment.service.js', () => ({ TourPaymentService: {
  activeProvider: () => 'cashfree', assertConfigured: vi.fn(), createOrder: vi.fn(),
} }));
vi.mock('../src/modules/admin/platformSettings.service.js', () => ({ PlatformSettingsService: {
  getGstSettings: async () => ({ show_gst_to_user: false }),
} }));
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { TourPaymentService } from '../src/modules/tours/tour-payment.service.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { departureAvailability, bookableHoldWhere } from '../src/modules/tours/seat-inventory.js';
import { SeatHoldService } from '../src/modules/tours/seat-hold.service.js';
const db = prisma as any;
const originalOnlineBooking = env.PACKAGE_ONLINE_BOOKING_ENABLED;
afterEach(() => { env.PACKAGE_ONLINE_BOOKING_ENABLED = originalOnlineBooking; });
beforeEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); db.booking.findMany.mockResolvedValue([]); db.$transaction.mockImplementation((fn: any) => fn(db)); db.booking.findMany.mockResolvedValue([]); });

describe('departure availability', () => {
  it('derives sold out from holds, then reopens when the holds release', () => {
    const departure = { status: 'OPEN', total_seats: 2, booked_seats: 1 };
    expect(departureAvailability(departure, 1)).toMatchObject({ status: 'SOLD_OUT', availability_status: 'TEMPORARILY_HELD', available_seats: 0 });
    expect(departureAvailability({ ...departure, status: 'SOLD_OUT' }, 0)).toMatchObject({ status: 'OPEN', available_seats: 1 });
    expect(departure.status).toBe('OPEN');
  });
  it.each(['closed', 'cancelled', 'completed'])('never reopens administrative state %s', status => {
    expect(departureAvailability({ status, total_seats: 2, booked_seats: 0 }, 0).status).toBe(status.toUpperCase());
    expect(departureAvailability({ status, total_seats: 2, booked_seats: 2 }, 0).status).toBe(status.toUpperCase());
  });
  it('does not change another departure', () => {
    expect(departureAvailability({ status: 'OPEN', total_seats: 1, booked_seats: 1 }, 0).status).toBe('SOLD_OUT');
    expect(departureAvailability({ status: 'OPEN', total_seats: 1, booked_seats: 0 }, 0).status).toBe('OPEN');
  });
  it('includes pending payment holds beyond their nominal TTL', () => {
    expect(bookableHoldWhere('departure', ['pending'])).toMatchObject({ departure_id: 'departure', OR: expect.arrayContaining([{ hold_id: { in: ['pending'] } }]) });
  });
  it('prevents clients releasing seats belonging to a pending payment', async () => {
    db.seatHold.findFirst.mockResolvedValue({ departure_id: 'dep', hold_id: 'held' });
    db.booking.findMany.mockResolvedValue([{ seat_hold_id: 'held' }]);
    await expect(SeatHoldService.releaseHold('held', 'user')).rejects.toMatchObject({ statusCode: 409 });
    expect(db.seatHold.deleteMany).not.toHaveBeenCalled();
  });
  it('cleans expired holds under the departure lock, excluding pending payments', async () => {
    db.seatHold.findMany.mockResolvedValue([{ departure_id: 'dep' }, { departure_id: 'dep' }]);
    db.booking.findMany.mockResolvedValue([{ seat_hold_id: 'pending' }]);
    db.seatHold.deleteMany.mockResolvedValue({ count: 1 });
    expect(await SeatHoldService.cleanupExpiredHolds()).toBe(1);
    expect(db.$queryRaw).toHaveBeenCalledOnce();
    expect(db.seatHold.deleteMany).toHaveBeenCalledWith({ where: { departure_id: 'dep', expires_at: { lte: expect.any(Date) }, hold_id: { notIn: ['pending'] } } });
  });
  it('serializes competing last-seat holds and rejects the loser', async () => {
    let held = 0;
    let release: () => void = () => {};
    let previous = Promise.resolve();
    const departure = { departure_id: 'dep', status: 'OPEN', total_seats: 1, booked_seats: 0,
      start_date: new Date('2099-01-01'), price_paise: 100n, tour: { status: 'PUBLISHED', host: { status: 'APPROVED' } } };
    db.$transaction.mockImplementation(async (fn: any) => {
      const before = previous;
      previous = new Promise<void>(resolve => { release = resolve; });
      const unlock = release;
      const tx = { $queryRaw: async () => { await before; }, booking: db.booking,
        departure: { findUnique: async () => departure }, seatHold: {
          deleteMany: vi.fn(), aggregate: async () => ({ _sum: { seats_count: held } }),
          create: async ({ data }: any) => { held += data.seats_count; return { ...data, departure }; },
        } };
      try { return await fn(tx); } finally { unlock(); }
    });
    const results = await Promise.allSettled([
      SeatHoldService.acquireHold('dep', 'traveler-1'), SeatHoldService.acquireHold('dep', 'traveler-2'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(held).toBe(1);
  });
});

describe('checkout seat validation before creating bookings or payment orders', () => {
  const travelers = [{ name: 'Test Traveler', age: 30, gender: 'MALE', email: 'test@example.invalid', phone: '9000000000' }];
  beforeEach(() => {
    env.PACKAGE_ONLINE_BOOKING_ENABLED = true;
    db.booking.findFirst.mockResolvedValue(null);
    db.departure.findUnique.mockResolvedValue({ departure_id: 'dep', status: 'OPEN', total_seats: 1, booked_seats: 0,
      start_date: new Date('2099-01-01'), price_paise: 100n,
      tour: { status: 'PUBLISHED', host: { status: 'APPROVED' } } });
  });
  it.each([null, { hold_id: 'held', expires_at: new Date(0) }])('rejects a missing or expired supplied hold %j', async hold => {
    db.seatHold.findFirst.mockResolvedValue(hold);
    await expect(TourBookingService.createCheckoutSession('dep', 'user', 1, 'held', undefined, travelers)).rejects.toMatchObject({ statusCode: 400 });
    expect(db.booking.create).not.toHaveBeenCalled();
    expect(TourPaymentService.createOrder).not.toHaveBeenCalled();
  });
  it('rejects reusing a hold already associated with a booking', async () => {
    db.seatHold.findFirst.mockResolvedValue({ departure_id: 'dep', seats_count: 1, expires_at: new Date(Date.now() + 600000) });
    db.booking.findFirst.mockImplementation(async ({ where }: any) => where.seat_hold_id ? { booking_id: 'other' } : null);
    await expect(TourBookingService.createCheckoutSession('dep', 'user', 1, 'held', undefined, travelers)).rejects.toMatchObject({ statusCode: 409 });
    expect(db.booking.create).not.toHaveBeenCalled();
    expect(TourPaymentService.createOrder).not.toHaveBeenCalled();
  });
});

describe('capacity rejection at checkout', () => {
  const travelers = [{ name: 'Test Traveler', age: 30, gender: 'MALE', email: 'test@example.invalid', phone: '9000000000' }];
  it.each([undefined, 'held'])('does not create a booking or order when capacity is exhausted (hold %s)', async holdId => {
    env.PACKAGE_ONLINE_BOOKING_ENABLED = true;
    db.booking.findFirst.mockResolvedValue(null);
    db.departure.findUnique.mockResolvedValue({ departure_id: 'dep', status: 'OPEN', total_seats: 1, booked_seats: 1,
      start_date: new Date('2099-01-01'), price_paise: 100n,
      tour: { status: 'PUBLISHED', host: { status: 'APPROVED' } } });
    db.seatHold.findFirst.mockResolvedValue({ departure_id: 'dep', seats_count: 1, expires_at: new Date(Date.now() + 600000) });
    db.seatHold.aggregate.mockResolvedValue({ _sum: { seats_count: 0 } });
    await expect(TourBookingService.createCheckoutSession('dep', 'user', 1, holdId, undefined, travelers)).rejects.toMatchObject({ statusCode: 409 });
    expect(db.booking.create).not.toHaveBeenCalled();
    expect(TourPaymentService.createOrder).not.toHaveBeenCalled();
  });
});
