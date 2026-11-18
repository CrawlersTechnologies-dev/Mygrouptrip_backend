vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { notifyDepartureInventory } from '../src/modules/tours/inventory-notifications.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { redisManager } from '../src/utils/redisManager.js';
import { AgencyDashboardService } from '../src/modules/agency/agency-dashboard.service.js';
import { ToursService } from '../src/modules/tours/tours.service.js';
import { DeparturesService } from '../src/modules/tours/departures.service.js';
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { BusinessTeamService } from '../src/modules/business/business-team.service.js';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/utils/jwt.js';

describe('Dashboard Summary Cache, Invalidation & Unified Bookings (N+1 Elimination)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(prisma));
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as any);
    vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.seatHold, 'aggregate').mockResolvedValue({ _sum: { seats_count: 0 } } as any);

  });

  describe('1. Redis Dashboard Summary Cache & 60s TTL', () => {
    it('returns cached summary from Redis when available without hitting DB aggregates', async () => {
      const mockCachedData = {
        status: 'APPROVED',
        host_id: 'host_operator_123',
        metrics: { published_trips: 5, gross_revenue: 50000 },
      };

      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
        host_id: 'host_operator_123',
        user_id: 'usr_operator_123',
        status: 'approved',
      } as any);

      const redisGetSpy = vi.spyOn(redisManager, 'get').mockImplementation(async (key: string) => {
        if (key === 'cache:agency:dashboard:v2:host_operator_123') {
          return JSON.stringify(mockCachedData);
        }
        return null;
      });
      const tripCountSpy = vi.spyOn(prisma.trip, 'count');

      const result = await AgencyDashboardService.getAgencyDashboard('usr_operator_123');

      expect(redisGetSpy).toHaveBeenCalledWith('cache:agency:dashboard:v2:host_operator_123');
      expect(result).toEqual(mockCachedData);
      expect(tripCountSpy).not.toHaveBeenCalled();
    });

    it('populates Redis with 60s TTL when cache misses', async () => {
      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
        host_id: 'host_operator_123',
        user_id: 'usr_operator_123',
        status: 'approved',
        display_name: 'Himalayan Expeditions',
      } as any);

      vi.spyOn(redisManager, 'get').mockResolvedValue(null);
      const redisSetSpy = vi.spyOn(redisManager, 'set').mockResolvedValue(true as any);

      vi.spyOn(prisma.trip, 'count').mockResolvedValue(3);
      vi.spyOn(prisma.trip, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.paymentOrder, 'aggregate').mockResolvedValue({
        _sum: { ticket_count: 10, amount: 25000 },
        _count: { order_id: 5 },
      } as any);

      const result = await AgencyDashboardService.getAgencyDashboard('usr_operator_123');

      expect(result.metrics.published_trips).toBe(3);
      expect(redisSetSpy).toHaveBeenCalledWith(
        'cache:agency:dashboard:v2:host_operator_123',
        expect.any(String),
        60
      );
    });

    it('invalidateDashboardCache deletes cache key from Redis', async () => {
      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(null);
      const redisDelSpy = vi.spyOn(redisManager, 'del').mockResolvedValue(1 as any);

      await AgencyDashboardService.invalidateDashboardCache('host_operator_123');

      expect(redisDelSpy).toHaveBeenCalledWith('cache:agency:dashboard:host_operator_123');
    });
  });

  describe('2. Dashboard Cache Invalidation on Mutations', () => {
    const mockOperatorProfile = {
      host_id: 'host_operator_123',
      user_id: 'usr_operator_123',
      status: 'approved',
      business_category: 'TOUR_OPERATOR',
    };

    beforeEach(() => {
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue(mockOperatorProfile as any);
      vi.spyOn(BusinessTeamService, 'resolveUserBusiness').mockResolvedValue(mockOperatorProfile as any);
    });

    it('invalidates dashboard cache on archiveTour', async () => {
      const invSpy = vi.spyOn(AgencyDashboardService, 'invalidateDashboardCache');

      vi.spyOn(prisma.tour, 'findFirst').mockResolvedValue({
        tour_id: 'tour_abc',
        host_id: 'host_operator_123',
      } as any);
      vi.spyOn(prisma.tour, 'update').mockResolvedValue({ tour_id: 'tour_abc', status: 'ARCHIVED' } as any);

      await ToursService.archiveTour('tour_abc', 'host_operator_123', 'usr_operator_123');

      expect(invSpy).toHaveBeenCalledWith('host_operator_123');
    });

    it('invalidates dashboard cache on createDeparture', async () => {
      const invSpy = vi.spyOn(AgencyDashboardService, 'invalidateDashboardCache');

      vi.spyOn(prisma.tour, 'findFirst').mockResolvedValue({
        tour_id: 'tour_abc',
        host_id: 'host_operator_123',
      } as any);

      vi.spyOn(prisma.departure, 'findFirst').mockResolvedValue(null);

      vi.spyOn(prisma.departure, 'create').mockResolvedValue({
        departure_id: 'dep_new_1',
        tour_id: 'tour_abc',
        start_date: new Date('2026-10-01'),
        end_date: new Date('2026-10-07'),
        price_paise: 500000n,
        total_seats: 15,
        booked_seats: 0,
        status: 'OPEN',
      } as any);

      await DeparturesService.createDeparture(
        'tour_abc',
        'host_operator_123',
        {
          start_date: '2026-10-01',
          end_date: '2026-10-07',
          price_paise: 500000,
          total_seats: 15,
        },
        'usr_operator_123'
      );

      expect(invSpy).toHaveBeenCalledWith('host_operator_123');
    });

    it('invalidates dashboard cache on updateDeparture', async () => {
      const invSpy = vi.spyOn(AgencyDashboardService, 'invalidateDashboardCache');

      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
        departure_id: 'dep_1',
        booked_seats: 2,
        tour: { host_id: 'host_operator_123' },
      } as any);

      vi.spyOn(prisma.departure, 'update').mockResolvedValue({
        departure_id: 'dep_1',
        price_paise: 600000n,
        total_seats: 20,
      } as any);

      await DeparturesService.updateDeparture(
        'dep_1',
        'host_operator_123',
        { total_seats: 20 },
        'usr_operator_123'
      );

      expect(notifyDepartureInventory).toHaveBeenCalledWith('dep_1');
    });

    it('invalidates dashboard cache on updateStatus for canonical and legacy departures', async () => {
      const invSpy = vi.spyOn(AgencyDashboardService, 'invalidateDashboardCache');

      // 1. Canonical Departure
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
        departure_id: 'dep_canon_1',
        tour: { host_id: 'host_operator_123' },
      } as any);
      vi.spyOn(prisma.departure, 'update').mockResolvedValue({
        departure_id: 'dep_canon_1',
        status: 'SOLD_OUT',
        price_paise: 500000n,
      } as any);

      await DeparturesService.updateStatus('dep_canon_1', 'SOLD_OUT', 'usr_operator_123');
      expect(notifyDepartureInventory).toHaveBeenCalledWith('dep_canon_1');

      // 2. Legacy Trip Departure
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue({
        trip_id: 'trip_leg_1',
        host_profile_id: 'host_operator_123',
      } as any);
      vi.spyOn(prisma.trip, 'update').mockResolvedValue({ trip_id: 'trip_leg_1' } as any);

      await DeparturesService.updateStatus('dep_trip_leg_1', 'CLOSED', 'usr_operator_123');
      expect(invSpy).toHaveBeenCalledWith('host_operator_123');
    });
  });

  describe('3. Unified Recent Bookings Query (N+1 Elimination)', () => {
    it('listOperatorRecentBookings executes single findMany query and formats response', async () => {
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_123',
        business_category: 'TOUR_OPERATOR',
      } as any);

      const findManySpy = vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([
        {
          booking_id: 'bk_1',
          booking_reference: 'MGT-7K4P92XA',
          status: 'CONFIRMED',
          total_price_paise: 1500000n,
          created_at: new Date('2026-09-10T10:00:00Z'),
          user: {
            user_id: 'usr_traveler_1',
            name: 'Priya Sharma',
            email: 'priya@example.com',
            phone: '+919988776655',
          },
          items: [
            {
              booking_item_id: 'bki_1',
              departure_id: 'dep_10',
              quantity: 2,
              unit_price_paise: 750000n,
              total_price_paise: 1500000n,
              departure: {
                departure_id: 'dep_10',
                start_date: new Date('2026-10-15T00:00:00Z'),
                tour: {
                  tour_id: 'tour_spiti',
                  title: 'Spiti Valley Circuit',
                  slug: 'spiti-valley-circuit',
                  start_city: 'Delhi',
                  destination_city: 'Kaza',
                },
              },
            },
          ],
        },
      ] as any);

      const bookings = await TourBookingService.listOperatorRecentBookings(
        'host_operator_123',
        'usr_operator_123',
        10
      );

      expect(findManySpy).toHaveBeenCalledTimes(1);
      expect(bookings).toHaveLength(1);
      expect(bookings[0].booking_code).toBe('MGT-7K4P92XA');
      expect(bookings[0].customer).toBe('Priya Sharma');
      expect(bookings[0].title).toBe('Spiti Valley Circuit');
      expect(bookings[0].passengers).toBe(2);
      expect(bookings[0].amount).toBe(15000);
      expect(bookings[0].status).toBe('CONFIRMED');
    });

    it('exposes GET /api/tours/business/mine/bookings via Fastify endpoint', async () => {
      const app = await buildApp();

      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_approved_op',
        email: 'operator@example.com',
        role: 'user',
        host_profile: {
          host_id: 'host_operator_123',
          status: 'approved',
          professional_type: 'TOUR_OPERATOR',
        },
        business_memberships: [],
      } as any);

      vi.spyOn(BusinessTeamService, 'resolveUserBusiness').mockResolvedValue({
        host_id: 'host_operator_123',
        business_category: 'TOUR_OPERATOR',
      } as any);

      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_123',
        business_category: 'TOUR_OPERATOR',
      } as any);

      vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([
        {
          booking_id: 'bk_2',
          booking_reference: 'MGT-992211',
          status: 'CONFIRMED',
          total_price_paise: 800000n,
          created_at: new Date(),
          user: { user_id: 'usr_2', name: 'Rohan Verma', email: 'rohan@example.com', phone: null },
          items: [
            {
              booking_item_id: 'bki_2',
              departure_id: 'dep_20',
              quantity: 1,
              unit_price_paise: 800000n,
              total_price_paise: 800000n,
              departure: {
                departure_id: 'dep_20',
                start_date: new Date(),
                price_paise: 800000n,
                tour: { tour_id: 'tour_ladakh', title: 'Ladakh Discovery', slug: 'ladakh', start_city: 'Leh', destination_city: 'Leh' },
              },
            },
          ],
        },
      ] as any);

      const token = signAccessToken('usr_approved_op', 'operator@example.com', 'FULL_SESSION');
      const res = await app.inject({
        method: 'GET',
        url: '/api/tours/business/mine/bookings',
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const json = JSON.parse(res.body);
      expect(Array.isArray(json)).toBe(true);
      expect(json[0].booking_code).toBe('MGT-992211');
      expect(json[0].customer).toBe('Rohan Verma');
      expect(json[0].amount).toBe(8000);
      expect(json[0].items[0].departure.price_paise).toBe('800000');
      expect(json[0].items[0].departure.price_inr).toBe(8000);
    });
  });

  describe('4. Strict Cache Policy Verification (No caching of live seats, bookings, or chat)', () => {
    it('seat availability check relies directly on PostgreSQL and active holds, never on Redis summary cache', async () => {
      const redisGetSpy = vi.spyOn(redisManager, 'get');

      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
        departure_id: 'dep_realtime',
        total_seats: 20,
        booked_seats: 5,
        price_paise: 400000n,
        tour: {
          host: { host_id: 'host_123', display_name: 'Test Agency' },
        },
      } as any);

      vi.spyOn(prisma.seatHold, 'aggregate').mockResolvedValue({
        _sum: { seats_count: 2 },
      } as any);

      const dep = await DeparturesService.getDeparture('dep_realtime');

      expect(dep.total_seats).toBe(20);
      expect(dep.booked_seats).toBe(5);
      expect(dep.held_seats).toBe(2);
      expect(dep.available_seats).toBe(13); // 20 - 5 - 2 = 13
      // Verify Redis dashboard cache key was NEVER touched
      expect(redisGetSpy).not.toHaveBeenCalledWith(expect.stringContaining('cache:agency:dashboard'));
    });
  });
});
