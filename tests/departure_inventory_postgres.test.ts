import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Explicit, opt-in LOCAL database only. Never use DATABASE_URL/.env for this test.
const url = process.env.INVENTORY_TEST_DATABASE_URL;
const schema = `mgt_inventory_test_${randomBytes(8).toString('hex')}`;
let db: PrismaClient;
let admin: PrismaClient;
let SeatHoldService: typeof import('../src/modules/tours/seat-hold.service.js').SeatHoldService;
let DeparturesService: typeof import('../src/modules/tours/departures.service.js').DeparturesService;
let sequence = 0;

describe.skipIf(!url)('departure inventory on real PostgreSQL row locks', () => {
  beforeAll(async () => {
    const local = new URL(url!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(local.hostname))
      throw new Error('Inventory tests require a local PostgreSQL server.');
    admin = new PrismaClient({ datasources: { db: { url: local.toString() } } });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    local.searchParams.set('schema', schema);
    local.searchParams.set('connection_limit', '10');
    const isolated = local.toString();
    execFileSync(
      process.execPath,
      [
        'node_modules/prisma/build/index.js',
        'db',
        'push',
        '--skip-generate',
        '--schema',
        'prisma/schema.prisma',
      ],
      {
        env: { ...process.env, DATABASE_URL: isolated, DIRECT_URL: isolated },
        stdio: 'pipe',
        timeout: 60000,
      },
    );
    db = new PrismaClient({ datasources: { db: { url: isolated } } });
    vi.doMock('../src/shared/database/prisma.client.js', () => ({ prisma: db }));
    vi.doMock('../src/modules/tours/inventory-notifications.js', () => ({
      notifyDepartureInventory: vi.fn(),
    }));
    vi.doMock('../src/shared/auth/rbac.service.js', () => ({
      assertUserCannotBookOwnBusinessInventory: vi.fn(),
    }));
    ({ SeatHoldService } = await import('../src/modules/tours/seat-hold.service.js'));
    ({ DeparturesService } = await import('../src/modules/tours/departures.service.js'));
    const { ToursService } = await import('../src/modules/tours/tours.service.js');
    vi.spyOn(ToursService, 'verifyTourOperator').mockResolvedValue({} as any);
    await db.user.createMany({
      data: ['owner', 'traveler-a', 'traveler-b'].map((user_id) => ({ user_id, name: user_id })),
    });
    await db.hostProfile.create({
      data: { host_id: 'agency', user_id: 'owner', status: 'APPROVED', professional_type: 'TOUR_OPERATOR' },
    });
    await db.tour.create({
      data: {
        tour_id: 'tour',
        host_id: 'agency',
        title: 'Inventory fixture',
        slug: 'inventory-fixture',
        start_city: 'Delhi',
        destination_city: 'Udaipur',
      },
    });
  }, 90000);
  afterAll(async () => {
    await db?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.$disconnect();
    }
    vi.restoreAllMocks();
  });
  const departure = (capacity = 1, booked = 0) =>
    db.departure.create({
      data: {
        departure_id: `dep-${++sequence}`,
        tour_id: 'tour',
        total_seats: capacity,
        booked_seats: booked,
        start_date: new Date(`2099-11-${String(sequence).padStart(2, '0')}`),
        end_date: new Date('2099-12-01'),
        price_paise: 1850000n,
      },
    });

  it('allows exactly one concurrent last-seat hold', async () => {
    const dep = await departure();
    const results = await Promise.allSettled([
      SeatHoldService.acquireHold(dep.departure_id, 'traveler-a'),
      SeatHoldService.acquireHold(dep.departure_id, 'traveler-b'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(await db.seatHold.count({ where: { departure_id: dep.departure_id } })).toBe(1);
  });
  it('keeps the capacity invariant when a hold races a capacity reduction', async () => {
    const dep = await departure(14, 12);
    const results = await Promise.allSettled([
      SeatHoldService.acquireHold(dep.departure_id, 'traveler-a', 2),
      DeparturesService.updateDeparture(dep.departure_id, 'agency', { total_seats: 12 }, 'owner'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const row = await db.departure.findUniqueOrThrow({ where: { departure_id: dep.departure_id } });
    const holds = await db.seatHold.aggregate({
      where: { departure_id: dep.departure_id },
      _sum: { seats_count: true },
    });
    expect(row.booked_seats + (holds._sum.seats_count ?? 0)).toBeLessThanOrEqual(row.total_seats);
  });
  it('releases expired holds without reopening administrative closure', async () => {
    const dep = await departure(14, 12);
    await db.departure.update({ where: { departure_id: dep.departure_id }, data: { status: 'CLOSED' } });
    await db.seatHold.create({
      data: {
        departure_id: dep.departure_id,
        user_id: 'traveler-a',
        seats_count: 2,
        expires_at: new Date(0),
      },
    });
    await SeatHoldService.cleanupExpiredHolds();
    expect(await DeparturesService.getDeparture(dep.departure_id)).toMatchObject({
      status: 'CLOSED',
      held_seats: 0,
      available_seats: 2,
    });
  });
});
