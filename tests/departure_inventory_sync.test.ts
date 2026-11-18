import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { DeparturesService } from '../src/modules/tours/departures.service.js';
import { ToursService } from '../src/modules/tours/tours.service.js';
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { protectedHoldIds } from '../src/modules/tours/seat-inventory.js';
import { notifyDepartureInventory } from '../src/modules/tours/inventory-notifications.js';

vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn() }));
let current: any;
let held: number;
let committed = false;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  held = 0;
  committed = false;
  current = {
    departure_id: 'dep-a',
    tour_id: 'tour-a',
    total_seats: 14,
    booked_seats: 12,
    status: 'OPEN',
    price_paise: 1850000n,
    start_date: new Date('2099-11-01'),
    end_date: new Date('2099-11-02'),
    tour: { host_id: 'agency-a' },
  };
  vi.spyOn(ToursService, 'verifyTourOperator').mockResolvedValue({} as any);
  vi.spyOn(prisma, '$queryRaw').mockResolvedValue([]);
  vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([{ seat_hold_id: 'pending-payment' }] as any);
  vi.spyOn(prisma.seatHold, 'aggregate').mockImplementation(
    async () => ({ _sum: { seats_count: held } }) as any,
  );
  vi.spyOn(prisma.departure, 'findUnique').mockImplementation(async () => ({ ...current }) as any);
  vi.spyOn(prisma.departure, 'update').mockImplementation(
    async ({ data }: any) => (current = { ...current, ...data }),
  );
  vi.spyOn(prisma.tour, 'update');
  vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => {
    const result = await fn(prisma);
    committed = true;
    return result;
  });
  vi.mocked(notifyDepartureInventory).mockImplementation(async () => {
    expect(committed).toBe(true);
  });
});

describe('departure capacity mutation invariants', () => {
  it('rejects capacity below confirmed seats, without writes or notifications', async () => {
    await expect(
      DeparturesService.updateDeparture('dep-a', 'agency-a', { total_seats: 11 }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.departure.update).not.toHaveBeenCalled();
    expect(notifyDepartureInventory).not.toHaveBeenCalled();
  });
  it('includes active and protected holds when editing capacity', async () => {
    held = 2;
    await expect(
      DeparturesService.updateDeparture('dep-a', 'agency-a', { total_seats: 13 }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.seatHold.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([{ hold_id: { in: ['pending-payment'] } }]),
        }),
      }),
    );
  });
  it('allows capacity equal to committed inventory and derives sold out', async () => {
    held = 1;
    const result = await DeparturesService.updateDeparture('dep-a', 'agency-a', { total_seats: 13 }, 'owner');
    expect(result).toMatchObject({
      total_seats: 13,
      booked_seats: 12,
      held_seats: 1,
      available_seats: 0,
      status: 'SOLD_OUT',
      availability_status: 'TEMPORARILY_HELD',
    });
    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(prisma.tour.update).not.toHaveBeenCalled();
    expect(notifyDepartureInventory).toHaveBeenCalledWith('dep-a');
  });
  it.each(['closed', 'cancelled'])('capacity increases do not reopen %s', async (status) => {
    current.status = status;
    expect(
      await DeparturesService.updateDeparture('dep-a', 'agency-a', { total_seats: 20 }, 'owner'),
    ).toMatchObject({ status: status.toUpperCase(), available_seats: 8 });
  });
  it('does not let callers force SOLD_OUT when seats are available', async () => {
    expect(
      await DeparturesService.updateDeparture('dep-a', 'agency-a', { status: 'SOLD_OUT' }, 'owner'),
    ).toMatchObject({ status: 'OPEN', available_seats: 2 });
  });
  it('validates the effective date pair when editing only one date', async () => {
    await expect(
      DeparturesService.updateDeparture('dep-a', 'agency-a', { end_date: '2099-10-31' }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
  it.each([0, -1, 1.5, NaN, Infinity])('rejects invalid capacity %s', async (total_seats) => {
    await expect(
      DeparturesService.updateDeparture('dep-a', 'agency-a', { total_seats }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
  it('never proceeds after failure acquiring the row lock', async () => {
    vi.mocked(prisma.$queryRaw).mockRejectedValue(new Error('lock unavailable'));
    await expect(
      DeparturesService.updateDeparture('dep-a', 'agency-a', { total_seats: 14 }, 'owner'),
    ).rejects.toThrow('lock unavailable');
    expect(prisma.departure.update).not.toHaveBeenCalled();
  });
  it('never treats a protected-hold query failure as zero reservations', async () => {
    vi.mocked(prisma.booking.findMany).mockRejectedValue(new Error('inventory unavailable'));
    await expect(protectedHoldIds(prisma, 'dep-a')).rejects.toThrow('inventory unavailable');
    await expect(
      DeparturesService.updateDeparture('dep-a', 'agency-a', { total_seats: 12 }, 'owner'),
    ).rejects.toThrow('inventory unavailable');
    expect(prisma.departure.update).not.toHaveBeenCalled();
  });
  it('fails checkout before order creation when transaction locking fails', async () => {
    vi.mocked(prisma.$queryRaw).mockRejectedValue(new Error('lock unavailable'));
    await expect(
      TourBookingService.createCheckoutSession('dep-a', 'traveler', 1, undefined, undefined, [
        { name: 'Traveler', age: 25, gender: 'MALE', email: 'traveler@example.invalid', phone: '9000000000' },
      ]),
    ).rejects.toThrow('lock unavailable');
  });
});
