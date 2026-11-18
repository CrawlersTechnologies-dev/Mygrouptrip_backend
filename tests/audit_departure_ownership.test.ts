vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { DeparturesService } from '../src/modules/tours/departures.service.js';
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { AgencyDashboardService } from '../src/modules/agency/agency-dashboard.service.js';
import { redisManager } from '../src/utils/redisManager.js';

describe('Departure Ownership & Status Authorization Regression', () => {
  const userA = 'usr_leader_a';
  const userB = 'usr_attacker_b';
  const staffA = 'usr_staff_a';
  const adminUser = 'usr_admin_sys';
  const hostA = 'host_agency_a';
  const hostB = 'host_agency_b';

  const agencyAProfile = {
    host_id: hostA,
    user_id: userA,
    display_name: 'Agency Alpha',
    professional_type: 'TOUR_OPERATOR',
    business_category: 'TOUR_OPERATOR',
    status: 'approved',
    members: [{ user_id: staffA, role: 'STAFF', status: 'ACTIVE' }],
  };

  const agencyBProfile = {
    host_id: hostB,
    user_id: userB,
    display_name: 'Agency Beta',
    professional_type: 'TOUR_OPERATOR',
    business_category: 'TOUR_OPERATOR',
    status: 'approved',
    members: [],
  };

  const sampleLegacyTrip = {
    trip_id: 'trip_legacy_100',
    name: 'Himalayan Trek',
    leader_id: userA,
    host_profile_id: hostA,
    status: 'planning',
    joining_open: true,
    created_at: new Date('2026-09-01'),
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(prisma));
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as any);
    vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.seatHold, 'aggregate').mockResolvedValue({ _sum: { seats_count: 0 } } as any);


    // Mock dashboard cache invalidation so unit tests never hit Redis or remote Supabase
    vi.spyOn(AgencyDashboardService, 'invalidateDashboardCache').mockResolvedValue(undefined as any);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(null);

    // Business & HostProfile lookup: genuine ownership and membership data
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation((async (args: any) => {
      const { where, include } = args;
      if (where.host_id === hostA || where.user_id === userA) {
        let members = agencyAProfile.members;
        if (include?.members?.where) {
          const mWhere = include.members.where;
          members = members.filter((m: any) => {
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
      if (where.host_id === hostB || where.user_id === userB) {
        return {
          ...agencyBProfile,
          members: [],
        } as any;
      }
      return null;
    }) as any);

    vi.spyOn(prisma.businessMember, 'findFirst').mockImplementation((async (args: any) => {
      if (args.where?.user_id === staffA && args.where?.status === 'ACTIVE') {
        return { host: agencyAProfile } as any;
      }
      return null;
    }) as any);

    vi.spyOn(prisma.trip, 'findUnique').mockImplementation((async (args: any) => {
      if (args.where?.trip_id === 'trip_legacy_100') {
        return sampleLegacyTrip as any;
      }
      return null;
    }) as any);

    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async (args: any) => {
      if (args.where.user_id === adminUser) {
        return { user_id: adminUser, role: 'admin' } as any;
      }
      return { user_id: args.where.user_id, role: 'user' } as any;
    }) as any);

    vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.departure, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.departure, 'update').mockResolvedValue({} as any);
    vi.spyOn(prisma.tour, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.tour, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.trip, 'findFirst').mockImplementation((async (args: any) => {
      const { where } = args || {};
      if (where?.trip_id) {
        if (typeof where.trip_id === 'string' && where.trip_id !== 'trip_legacy_100') {
          return null;
        }
        if (where.trip_id.in && !where.trip_id.in.includes('trip_legacy_100')) {
          return null;
        }
      }
      return sampleLegacyTrip as any;
    }) as any);
    vi.spyOn(prisma.trip, 'findMany').mockImplementation((async (args: any) => {
      const { where } = args || {};
      if (where?.trip_id && where.trip_id !== 'trip_legacy_100') {
        return [];
      }
      if (where?.OR) {
        const matches = where.OR.some((cond: any) => {
          if (cond.leader_id && cond.leader_id === sampleLegacyTrip.leader_id) return true;
          if (cond.host_profile_id && cond.host_profile_id === sampleLegacyTrip.host_profile_id) return true;
          return false;
        });
        if (!matches) return [];
      }
      return [
        {
          ...sampleLegacyTrip,
          members: [],
        } as any,
      ];
    }) as any);
    vi.spyOn(prisma.trip, 'update').mockResolvedValue({
      ...sampleLegacyTrip,
      joining_open: false,
    } as any);
  });

  // 1. Legacy Trip Tests
  it('allows trip leader to update departure status of legacy trip', async () => {
    const result = await DeparturesService.updateStatus('dep_trip_legacy_100', 'CLOSED', userA);
    expect(result.status).toBe('CLOSED');
    expect(result.joining_open).toBe(false);
    expect(prisma.trip.update).toHaveBeenCalledWith({
      where: { trip_id: 'trip_legacy_100' },
      data: { joining_open: false },
    });
  });

  it('allows authorized staff of host agency to update departure status', async () => {
    const result = await DeparturesService.updateStatus('dep_trip_legacy_100', 'CLOSED', staffA);
    expect(result.status).toBe('CLOSED');
    expect(result.joining_open).toBe(false);
    expect(prisma.trip.update).toHaveBeenCalled();
  });

  it('allows platform admin to update departure status of legacy trip', async () => {
    const result = await DeparturesService.updateStatus('dep_trip_legacy_100', 'CLOSED', adminUser);
    expect(result.status).toBe('CLOSED');
    expect(result.joining_open).toBe(false);
    expect(prisma.trip.update).toHaveBeenCalled();
  });

  it('rejects unauthorized user B from updating departure status of legacy trip with 403', async () => {
    await expect(
      DeparturesService.updateStatus('dep_trip_legacy_100', 'CLOSED', userB)
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(prisma.trip.update).not.toHaveBeenCalled();
  });

  it('rejects unauthorized user B on individual trip (without host profile) with 403', async () => {
    vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue({
      trip_id: 'trip_indiv_200',
      leader_id: userA,
      host_profile_id: null,
      status: 'planning',
      joining_open: true,
    } as any);

    await expect(
      DeparturesService.updateStatus('dep_trip_indiv_200', 'CLOSED', userB)
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(prisma.trip.update).not.toHaveBeenCalled();
  });

  // 2. Dedicated Tour Departure Tests
  it('allows authorized tour operator to update dedicated tour departure status', async () => {
    vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
      departure_id: 'dep_tour_500',
      status: 'OPEN',
      price_paise: 500000n,
      tour: { host_id: hostA },
    } as any);
    vi.spyOn(prisma.departure, 'update').mockResolvedValue({
      departure_id: 'dep_tour_500',
      status: 'CLOSED',
      price_paise: 500000n,
    } as any);

    const result = await DeparturesService.updateStatus('dep_tour_500', 'CLOSED', userA);
    expect(result.status).toBe('CLOSED');
    expect(prisma.departure.update).toHaveBeenCalledWith({
      where: { departure_id: 'dep_tour_500' },
      data: { status: 'CLOSED' },
    });
  });

  it('rejects unauthorized user B on dedicated tour departure with 403', async () => {
    vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
      departure_id: 'dep_tour_500',
      status: 'OPEN',
      price_paise: 500000n,
      tour: { host_id: hostA },
    } as any);

    await expect(
      DeparturesService.updateStatus('dep_tour_500', 'CLOSED', userB)
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(prisma.departure.update).not.toHaveBeenCalled();
  });

  // 3. Error handling & Auth edge cases
  it('returns 404 when departure or legacy trip does not exist', async () => {
    vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue(null);

    await expect(
      DeparturesService.updateStatus('dep_nonexistent', 'CLOSED', userA)
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('rejects unauthenticated caller (empty userId) with 401', async () => {
    await expect(
      DeparturesService.updateStatus('dep_trip_legacy_100', 'CLOSED', '')
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  // 4. Tour Manifest Multi-Tenancy & Cache Isolation (S11)
  describe('TourBookingService.listDepartureManifest Multi-Tenancy', () => {
    beforeEach(() => {
      vi.spyOn(prisma.departure, 'findUnique').mockImplementation((async (args: any) => {
        if (args.where?.departure_id === 'dep_tour_500') {
          return {
            departure_id: 'dep_tour_500',
            tour_id: 'tour_500',
            start_date: new Date('2026-10-01'),
            end_date: new Date('2026-10-05'),
            total_seats: 20,
            booked_seats: 1,
            price_paise: 500000n,
            tour: {
              tour_id: 'tour_500',
              host_id: hostA,
              title: 'Himalayan Expedition',
            },
          } as any;
        }
        return null;
      }) as any);

      vi.spyOn(prisma.bookingItem, 'findMany').mockResolvedValue([
        {
          departure_id: 'dep_tour_500',
          booking_id: 'bk_1',
          quantity: 1,
          total_price_paise: 500000n,
          booking: { findMany: vi.fn().mockResolvedValue([]),
            booking_id: 'bk_1',
            booking_reference: 'MGT-TEST01',
            status: 'CONFIRMED',
            created_at: new Date('2026-09-01'),
            user: {
              user_id: 'usr_cust_1',
              name: 'Secret Passenger',
              email: 'passenger@example.com',
              phone: '+91 9999999999',
            },
            tickets: [{ attendee_name: 'Secret Passenger', attendee_email: 'passenger@example.com' }],
          },
        } as any,
      ]);
    });

    it('allows host agency A to view passenger manifest for its own departure', async () => {
      const manifest = await TourBookingService.listDepartureManifest('dep_tour_500', hostA, userA);
      expect(manifest.departure_id).toBe('dep_tour_500');
      expect(manifest.manifest).toHaveLength(1);
      expect(manifest.manifest[0].customer.name).toBe('Secret Passenger');
    });

    it('rejects foreign operator B attempting to view host agency A departure manifest with 404', async () => {
      await expect(
        TourBookingService.listDepartureManifest('dep_tour_500', hostB, userB)
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('prevents cross-tenant cache leak: operator B cannot retrieve operator A cached manifest', async () => {
      const cacheStore = new Map<string, string>();
      vi.spyOn(redisManager, 'get').mockImplementation(async (key: string) => cacheStore.get(key) || null);
      vi.spyOn(redisManager, 'set').mockImplementation(async (key: string, val: string) => {
        cacheStore.set(key, val);
        return 'OK' as any;
      });

      // Agency A accesses and caches manifest
      const manifestA = await TourBookingService.listDepartureManifest('dep_tour_500', hostA, userA);
      expect(manifestA.manifest[0].customer.name).toBe('Secret Passenger');

      // Operator B requests the same departure under their business - must reject with 404 and NOT return cached data
      await expect(
        TourBookingService.listDepartureManifest('dep_tour_500', hostB, userB)
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  // 5. Agency Passenger Manifest Multi-Tenancy (S11)
  describe('AgencyBookingService.getPassengerManifest Multi-Tenancy', () => {
    beforeEach(() => {
      vi.spyOn(prisma.paymentOrder, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.user, 'findMany').mockResolvedValue([]);
    });

    it('allows host agency A owner and active staff to view trip manifest', async () => {
      const ownerRes = await AgencyBookingService.getPassengerManifest(userA, 'trip_legacy_100');
      expect(ownerRes.trip_id).toBe('trip_legacy_100');

      const staffRes = await AgencyBookingService.getPassengerManifest(staffA, 'trip_legacy_100');
      expect(staffRes.trip_id).toBe('trip_legacy_100');
    });

    it('rejects foreign user B from viewing agency A trip manifest with 403', async () => {
      await expect(
        AgencyBookingService.getPassengerManifest(userB, 'trip_legacy_100')
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('returns 404 when requesting manifest for nonexistent trip', async () => {
      await expect(
        AgencyBookingService.getPassengerManifest(userA, 'trip_nonexistent_999')
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('rejects unauthenticated caller with 401', async () => {
      await expect(
        AgencyBookingService.getPassengerManifest('', 'trip_legacy_100')
      ).rejects.toMatchObject({ statusCode: 401 });
    });
  });

  // 6. Agency Departures List Multi-Tenancy (S11)
  describe('AgencyBookingService.getAgencyDepartures Multi-Tenancy', () => {
    it('allows agency A owner to list departures for its trip', async () => {
      const deps = await AgencyBookingService.getAgencyDepartures(userA, 'trip_legacy_100');
      expect(Array.isArray(deps)).toBe(true);
    });

    it('rejects foreign user B from querying agency A trip departures with 403', async () => {
      await expect(
        AgencyBookingService.getAgencyDepartures(userB, 'trip_legacy_100')
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('returns 404 when querying departures for nonexistent trip', async () => {
      await expect(
        AgencyBookingService.getAgencyDepartures(userA, 'trip_nonexistent_999')
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  // 7. Agency Create Trip Departure Multi-Tenancy (S11)
  describe('AgencyBookingService.createTripDeparture Multi-Tenancy', () => {
    it('allows agency A owner to create/schedule a departure for its trip', async () => {
      const res = await AgencyBookingService.createTripDeparture(userA, 'trip_legacy_100', {
        travel_date: '2026-11-01',
        total_seats: 15,
      });
      expect(res.departure.departure_id).toBeDefined();
      expect(res.departure.trip_id).toBe('trip_legacy_100');
    });

    it('rejects foreign user B from scheduling a departure on agency A trip with 403', async () => {
      await expect(
        AgencyBookingService.createTripDeparture(userB, 'trip_legacy_100', {
          travel_date: '2026-11-01',
          total_seats: 15,
        })
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('returns 404 when scheduling departure for nonexistent trip', async () => {
      await expect(
        AgencyBookingService.createTripDeparture(userA, 'trip_nonexistent_999', {})
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe('DEP-006/009/015: reopen guards, namespace isolation, public payload', () => {
    const future = new Date(Date.now() + 30 * 86400000);
    const past = new Date(Date.now() - 30 * 86400000);

    const depRow = (overrides: any = {}) => ({
      departure_id: 'dep_tour_guard',
      tour_id: 'tour_guard',
      start_date: future,
      end_date: future,
      price_paise: BigInt(100000),
      total_seats: 20,
      booked_seats: 5,
      status: 'CLOSED',
      created_at: future,
      tour: { host_id: hostA },
      ...overrides,
    });

    beforeEach(() => {
      vi.spyOn(redisManager, 'del').mockResolvedValue(1 as any);
    });

    it('refuses to reopen a departure whose start date has passed', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(depRow({ start_date: past }) as any);
      await expect(
        DeparturesService.updateStatus('dep_tour_guard', 'OPEN', userA)
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(prisma.departure.update).not.toHaveBeenCalled();
    });

    it('refuses to reopen a CANCELLED departure', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(depRow({ status: 'CANCELLED' }) as any);
      await expect(
        DeparturesService.updateStatus('dep_tour_guard', 'OPEN', userA)
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(prisma.departure.update).not.toHaveBeenCalled();
    });

    it('refuses to reopen a COMPLETED departure', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(depRow({ status: 'COMPLETED' }) as any);
      await expect(
        DeparturesService.updateStatus('dep_tour_guard', 'OPEN', userA)
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(prisma.departure.update).not.toHaveBeenCalled();
    });

    it('refuses to reopen a fully booked departure', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(
        depRow({ total_seats: 20, booked_seats: 20 }) as any
      );
      await expect(
        DeparturesService.updateStatus('dep_tour_guard', 'OPEN', userA)
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(prisma.departure.update).not.toHaveBeenCalled();
    });

    it('tolerates a missing start_date instead of throwing a 500', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(
        depRow({ start_date: undefined }) as any
      );
      vi.spyOn(prisma.departure, 'update').mockResolvedValue(
        depRow({ status: 'OPEN' }) as any
      );

      const res = await DeparturesService.updateStatus('dep_tour_guard', 'OPEN', userA);
      expect(res.status).toBe('OPEN');
    });

    it('does not fall through to the trip namespace for a canonical departure id', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(null as any);

      await expect(
        DeparturesService.updateStatus('cmuf9ypz900r8s007tvdautfj', 'CLOSED', userA)
      ).rejects.toMatchObject({ statusCode: 404 });

      expect(prisma.trip.update).not.toHaveBeenCalled();
    });

    it('still resolves legacy dep_ prefixed ids in the trip namespace', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(null as any);

      const res = await DeparturesService.updateStatus('dep_trip_legacy_100', 'CLOSED', userA);
      expect(res.status).toBe('CLOSED');
    });

    it('returns an explicit public subset without spreading the tour record', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(
        depRow({
          tour: {
            host_id: hostA,
            internal_notes: 'SECRET',
            host: { host_id: hostA, display_name: 'Agency Alpha' },
          },
        }) as any
      );
      vi.spyOn(prisma.seatHold, 'aggregate').mockResolvedValue({
        _sum: { seats_count: 4 },
      } as any);

      const res: any = await DeparturesService.getDeparture('dep_tour_guard');

      expect(res.available_seats).toBe(11);
      expect(res.price_inr).toBe(1000);
      expect(res).not.toHaveProperty('internal_notes');
      expect(res.tour).toBeUndefined();
      expect(res.host).toBeDefined();
    });
  });
});
