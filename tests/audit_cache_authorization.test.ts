vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { redisManager } from '../src/utils/redisManager.js';
import { ToursService } from '../src/modules/tours/tours.service.js';
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { AgencyDashboardService } from '../src/modules/agency/agency-dashboard.service.js';
import { BusinessTeamService } from '../src/modules/business/business-team.service.js';

describe('Cache Authorization & Tenant Isolation Regression', () => {
  const hostA = 'host_agency_a';
  const userOwnerA = 'usr_owner_a';
  const userStaffA = 'usr_staff_a';
  const userB = 'usr_agency_b';
  const userRevokedA = 'usr_revoked_a';

  const agencyAProfile = {
    host_id: hostA,
    user_id: userOwnerA,
    professional_type: 'TOUR_OPERATOR',
    business_category: 'TOUR_OPERATOR',
    status: 'approved',
    members: [
      { user_id: userStaffA, role: 'STAFF', status: 'ACTIVE' },
      { user_id: userRevokedA, role: 'STAFF', status: 'REVOKED' },
    ],
  };

  const sampleTours = [
    {
      tour_id: 'tour_1',
      host_id: hostA,
      title: 'Agency A Grand Tour',
      base_price: 15000,
      departures: [],
    },
  ];

  const sampleBookings = [
    {
      id: 'bk_1',
      booking_id: 'bk_1',
      booking_reference: 'MGT-A1',
      customer: 'Traveler One',
      user: { user_id: 'tr_1', name: 'Traveler One', email: 'one@example.com' },
      amount: 15000,
      status: 'CONFIRMED',
    },
  ];

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(prisma));
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as any);
    vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.seatHold, 'aggregate').mockResolvedValue({ _sum: { seats_count: 0 } } as any);

    redisManager.clearMemoryCache();

    // Default prisma mocks
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async (args: any) => {
      const { where, include } = args;
      if (where.host_id === hostA) {
        let members = agencyAProfile.members;
        if (include?.members?.where) {
          const mWhere = include.members.where;
          members = members.filter((m) => {
            if (mWhere.user_id && m.user_id !== mWhere.user_id) return false;
            if (mWhere.status && m.status !== mWhere.status) return false;
            return true;
          });
        }
        return {
          ...agencyAProfile,
          members,
        } as any;
      }
      return null;
    });

    vi.spyOn(prisma.tour, 'findMany').mockResolvedValue(sampleTours as any);
    vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([] as any);
  });

  describe('ToursService.listOperatorTours', () => {
    it('serves authorized operator without caching live departure inventory', async () => {
      const result = await ToursService.listOperatorTours(hostA, userOwnerA);
      expect(result).toBeDefined();
      expect(result.length).toBe(1);
      expect(result[0].title).toBe('Agency A Grand Tour');

      // Verify cache is now warm
      const cached = await redisManager.get(`cache:tours:operator:${hostA}`);
      expect(cached).toBeNull();
    });

    it('rejects unauthorized user B on warm cache with 403 (no cached data leak)', async () => {
      // 1. Warm the cache as authorized Owner A
      await ToursService.listOperatorTours(hostA, userOwnerA);

      // 2. User B attempts to access Agency A's cached tours
      await expect(
        ToursService.listOperatorTours(hostA, userB)
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects revoked team member on warm cache with 403', async () => {
      // 1. Warm cache
      await ToursService.listOperatorTours(hostA, userOwnerA);

      // 2. Revoked member attempts to access tours
      await expect(
        ToursService.listOperatorTours(hostA, userRevokedA)
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  describe('TourBookingService.listOperatorRecentBookings', () => {
    it('serves authorized staff member on cold cache', async () => {
      vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([
        {
          booking_id: 'bk_1',
          booking_reference: 'MGT-A1',
          status: 'CONFIRMED',
          total_price_paise: 1500000n,
          created_at: new Date('2026-09-01'),
          user: { user_id: 'tr_1', name: 'Traveler One', email: 'one@example.com' },
          items: [
            {
              booking_item_id: 'bi_1',
              departure_id: 'dep_1',
              quantity: 1,
              unit_price_paise: 1500000n,
              total_price_paise: 1500000n,
              departure: {
                departure_id: 'dep_1',
                start_date: new Date('2026-10-01'),
                tour: { tour_id: 'tour_1', title: 'Agency A Tour', slug: 'agency-a-tour' },
              },
            },
          ],
        },
      ] as any);

      const result = await TourBookingService.listOperatorRecentBookings(hostA, userStaffA, 20);
      expect(result).toHaveLength(1);
      expect(result[0].customer).toBe('Traveler One');

      // Verify cache is warm
      const cached = await redisManager.get(`cache:tours:bookings:v3:${hostA}:20`);
      expect(cached).toBeTruthy();
    });

    it('rejects unauthorized user B on warm bookings cache with 403', async () => {
      // 1. Pre-warm bookings cache
      await redisManager.set(`cache:tours:bookings:v3:${hostA}:20`, JSON.stringify(sampleBookings), 300);

      // 2. User B attempts to view Agency A's bookings
      await expect(
        TourBookingService.listOperatorRecentBookings(hostA, userB, 20)
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects unauthorized user B on cold cache with 403', async () => {
      await expect(
        TourBookingService.listOperatorRecentBookings(hostA, userB, 20)
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects revoked member on cold cache with 403', async () => {
      await expect(
        TourBookingService.listOperatorRecentBookings(hostA, userRevokedA, 20)
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  describe('Agency A vs Agency B Cross-Tenant Isolation', () => {
    const hostB = 'host_agency_b';
    const agencyBProfile = {
      host_id: hostB,
      user_id: userB,
      professional_type: 'TOUR_OPERATOR',
      business_category: 'TOUR_OPERATOR',
      status: 'approved',
      members: [],
    };

    beforeEach(() => {
      vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async (args: any) => {
        const { where, include } = args;
        const profile = where.host_id === hostA ? agencyAProfile : where.host_id === hostB ? agencyBProfile : null;
        if (!profile) return null;
        let members = profile.members || [];
        if (include?.members?.where) {
          const mWhere = include.members.where;
          members = members.filter((m: any) => {
            if (mWhere.user_id && m.user_id !== mWhere.user_id) return false;
            if (mWhere.status && m.status !== mWhere.status) return false;
            return true;
          });
        }
        return {
          ...profile,
          members,
        } as any;
      });
    });

    it('User B cannot access Agency A tours even if User B is a valid operator of Agency B', async () => {
      // Warm Agency A cache
      await redisManager.set(`cache:tours:operator:${hostA}`, JSON.stringify(sampleTours), 300);

      // User B has operator rights on Host B, but attempts to read Host A
      await expect(
        ToursService.listOperatorTours(hostA, userB)
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('User B cannot access Agency A bookings even if User B is a valid operator of Agency B', async () => {
      // Warm Agency A cache
      await redisManager.set(`cache:tours:bookings:v3:${hostA}:20`, JSON.stringify(sampleBookings), 300);

      // User B has operator rights on Host B, but attempts to read Host A bookings
      await expect(
        TourBookingService.listOperatorRecentBookings(hostA, userB, 20)
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  describe('AgencyDashboardService Upfront DB Status Checks & Cache Invalidation', () => {
    it('does not serve cached trips if profile is unapproved or suspended', async () => {
      // 1. Warm cache
      await redisManager.set(`cache:agency:trips:${hostA}`, JSON.stringify([{ trip_id: 'secret_trip' }]), 300);

      // 2. Profile lookup returns unapproved
      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
        host_id: hostA,
        user_id: userOwnerA,
        status: 'suspended',
      } as any);

      const trips = await AgencyDashboardService.getAgencyTrips(userOwnerA);
      expect(trips).toEqual([]);
    });

    it('does not serve cached dashboard summary if profile is unapproved or suspended', async () => {
      // 1. Warm cache
      await redisManager.set(
        `cache:agency:dashboard:${hostA}`,
        JSON.stringify({ metrics: { published_trips: 10, gross_revenue: 100000 } }),
        300
      );

      // 2. Profile lookup returns suspended
      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
        host_id: hostA,
        user_id: userOwnerA,
        status: 'suspended',
      } as any);

      const dashboard = await AgencyDashboardService.getAgencyDashboard(userOwnerA);
      expect(dashboard.metrics.published_trips).toBe(0);
      expect(dashboard.metrics.gross_revenue).toBe(0);
    });

    it('invalidates cache when team member role is updated or demoted', async () => {
      const invalidateSpy = vi.spyOn(AgencyDashboardService, 'invalidateDashboardCache');

      vi.spyOn(BusinessTeamService, 'assertPermission').mockResolvedValue({
        host_id: hostA,
        user_id: userOwnerA,
      } as any);

      vi.spyOn(prisma.businessMember, 'update').mockResolvedValue({
        host_id: hostA,
        user_id: userStaffA,
        role: 'STAFF',
        status: 'SUSPENDED',
      } as any);

      await BusinessTeamService.updateMember(hostA, userOwnerA, userStaffA, { status: 'SUSPENDED' });

      expect(invalidateSpy).toHaveBeenCalledWith(hostA);
      expect(invalidateSpy).toHaveBeenCalledWith(userStaffA);
    });

    it('invalidates cache when team member is removed', async () => {
      const invalidateSpy = vi.spyOn(AgencyDashboardService, 'invalidateDashboardCache');

      vi.spyOn(BusinessTeamService, 'assertPermission').mockResolvedValue({
        host_id: hostA,
        user_id: userOwnerA,
      } as any);

      vi.spyOn(prisma.businessMember, 'delete').mockResolvedValue({} as any);

      await BusinessTeamService.removeMember(hostA, userOwnerA, userStaffA);

      expect(invalidateSpy).toHaveBeenCalledWith(hostA);
      expect(invalidateSpy).toHaveBeenCalledWith(userStaffA);
    });
  });
});

