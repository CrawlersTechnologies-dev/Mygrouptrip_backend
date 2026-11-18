vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { assertUserCannotBookOwnBusinessInventory } from '../src/shared/auth/rbac.service.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { SeatHoldService } from '../src/modules/tours/seat-hold.service.js';
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { PaymentsController } from '../src/modules/payments/payments.controller.js';
import { env } from '../src/config/env.js';

describe('Booking Authorization & Self-Booking Prevention', () => {
  const BIZ_A = {
    host_id: 'host_biz_a',
    user_id: 'user_owner_a',
    display_name: 'Alpha Expeditions',
    status: 'approved',
  };

  const BIZ_B = {
    host_id: 'host_biz_b',
    user_id: 'user_owner_b',
    display_name: 'Beta Adventures',
    status: 'approved',
  };

  const MEMBERS_A = [
    { id: 'bm_admin', host_id: 'host_biz_a', user_id: 'user_admin_a', role: 'ADMIN', status: 'ACTIVE' },
    { id: 'bm_manager', host_id: 'host_biz_a', user_id: 'user_manager_a', role: 'MANAGER', status: 'ACTIVE' },
    { id: 'bm_staff', host_id: 'host_biz_a', user_id: 'user_staff_a', role: 'STAFF', status: 'ACTIVE' },
    { id: 'bm_finance', host_id: 'host_biz_a', user_id: 'user_finance_a', role: 'FINANCE', status: 'ACTIVE' },
  ];

  const TOUR_TRIP_A = {
    trip_id: 'trip_alpha_1',
    name: 'Alpha Mountain Trek',
    leader_id: 'user_owner_a',
    host_profile_id: 'host_biz_a',
    status: 'planning',
    joining_open: true,
    max_members: 20,
    price_per_person: 500,
    travel_date: '2026-12-01',
    travel_time: '08:00',
    creator_type: 'PROFESSIONAL',
    host_profile: BIZ_A,
  };

  const TOUR_TRIP_B = {
    trip_id: 'trip_beta_1',
    name: 'Beta Island Escape',
    leader_id: 'user_owner_b',
    host_profile_id: 'host_biz_b',
    status: 'planning',
    joining_open: true,
    max_members: 20,
    price_per_person: 800,
    travel_date: '2026-12-01',
    travel_time: '08:00',
    creator_type: 'PROFESSIONAL',
    host_profile: BIZ_B,
  };

  const EVENT_A = {
    event_id: 'event_alpha_1',
    title: 'Alpha Outdoor Workshop',
    host_id: 'user_owner_a',
    status: 'published',
    allow_booking: true,
    event_type: 'paid',
    commission_rate: 5.0,
  };

  const EVENT_B = {
    event_id: 'event_beta_1',
    title: 'Beta Music Fest',
    host_id: 'user_owner_b',
    status: 'published',
    allow_booking: true,
    event_type: 'paid',
    commission_rate: 5.0,
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    (env as any).PACKAGE_ONLINE_BOOKING_ENABLED = true;
  });

  // ---------------------------------------------------------------------------
  // 1. Owner cannot book own Tour
  // ---------------------------------------------------------------------------
  it('1. Rejects Owner from booking their own Tour / Departure', async () => {
    vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(TOUR_TRIP_A as any);
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.host_id === 'host_biz_a') return BIZ_A as any;
      if (where.user_id === 'user_owner_a') return BIZ_A as any;
      return null;
    });
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({ user_id: 'user_owner_a' } as any);

    // Assert helper directly
    await expect(
      assertUserCannotBookOwnBusinessInventory('user_owner_a', {
        hostId: 'host_biz_a',
        ownerUserId: 'user_owner_a',
        resourceType: 'tour',
      })
    ).rejects.toThrow(/You cannot book your own tour/i);

    // Assert AgencyBookingService
    await expect(
      AgencyBookingService.createAgencyTripOrder('trip_alpha_1', 'user_owner_a', { seats: 1 })
    ).rejects.toThrow(/You cannot book your own tour/i);
  });

  // ---------------------------------------------------------------------------
  // 2. Admin/Manager/Staff/Finance member cannot book own Business's Tour
  // ---------------------------------------------------------------------------
  it('2. Rejects Admin, Manager, Staff, and Finance members from booking own Business Tour', async () => {
    vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(TOUR_TRIP_A as any);
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.host_id === 'host_biz_a') return BIZ_A as any;
      return null;
    });
    vi.spyOn(prisma.businessMember, 'findFirst').mockImplementation(async ({ where }: any) => {
      const match = MEMBERS_A.find((m) => m.host_id === where.host_id && m.user_id === where.user_id && m.status === 'ACTIVE');
      return match ? (match as any) : null;
    });

    const roles = ['user_admin_a', 'user_manager_a', 'user_staff_a', 'user_finance_a'];

    for (const userId of roles) {
      await expect(
        AgencyBookingService.createAgencyTripOrder('trip_alpha_1', userId, { seats: 1 })
      ).rejects.toThrow(/cannot book its tour as a traveler/i);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Business member cannot book own Event
  // ---------------------------------------------------------------------------
  it('3. Rejects Business member from booking own Event', async () => {
    vi.spyOn(prisma.communityEvent, 'findUnique').mockResolvedValue(EVENT_A as any);
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.user_id === 'user_owner_a') return BIZ_A as any;
      return null;
    });
    vi.spyOn(prisma.businessMember, 'findFirst').mockImplementation(async ({ where }: any) => {
      const match = MEMBERS_A.find((m) => m.host_id === where.host_id && m.user_id === where.user_id && m.status === 'ACTIVE');
      return match ? (match as any) : null;
    });
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({ user_id: 'user_admin_a', phone: '9876543210' } as any);

    const mockRequest = {
      params: { event_id: 'event_alpha_1' },
      body: { participant_phone: '9876543210', ticket_count: 1 },
      user: { user_id: 'user_admin_a' },
    } as any;

    await expect(PaymentsController.createPaymentOrder(mockRequest)).rejects.toThrow(
      /cannot book its event as a traveler/i
    );
  });

  // ---------------------------------------------------------------------------
  // 4. Organizer can book another Business's Tour/Event
  // ---------------------------------------------------------------------------
  it('4. Allows Organizer A to book Tour/Event of Business B', async () => {
    vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(TOUR_TRIP_B as any);
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.host_id === 'host_biz_b') return BIZ_B as any;
      return null;
    });
    vi.spyOn(prisma.businessMember, 'findFirst').mockResolvedValue(null);

    // Check helper does not throw when User A books Business B
    await expect(
      assertUserCannotBookOwnBusinessInventory('user_owner_a', {
        hostId: 'host_biz_b',
        ownerUserId: 'user_owner_b',
        resourceType: 'tour',
      })
    ).resolves.not.toThrow();

    // Event check: Organizer A can book Event B
    await expect(
      assertUserCannotBookOwnBusinessInventory('user_owner_a', {
        ownerUserId: 'user_owner_b',
        resourceType: 'event',
      })
    ).resolves.not.toThrow();
  });

  // ---------------------------------------------------------------------------
  // 5. Normal traveler can book normally
  // ---------------------------------------------------------------------------
  it('5. Allows normal traveler with no business affiliation to book normally', async () => {
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.host_id === 'host_biz_a') return BIZ_A as any;
      return null;
    });
    vi.spyOn(prisma.businessMember, 'findFirst').mockResolvedValue(null);

    await expect(
      assertUserCannotBookOwnBusinessInventory('user_traveler_independent', {
        hostId: 'host_biz_a',
        ownerUserId: 'user_owner_a',
        resourceType: 'tour',
      })
    ).resolves.not.toThrow();

    await expect(
      assertUserCannotBookOwnBusinessInventory('user_traveler_independent', {
        ownerUserId: 'user_owner_a',
        resourceType: 'event',
      })
    ).resolves.not.toThrow();
  });

  // ---------------------------------------------------------------------------
  // 6. Direct API / payment verification cannot bypass the restriction
  // ---------------------------------------------------------------------------
  it('6. Blocks bypass attempts on direct payment verification and seat hold endpoints', async () => {
    // 6A. Seat Hold acquireHold
    vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
      departure_id: 'dep_1',
      status: 'OPEN',
      start_date: new Date(Date.now() + 86400000),
      tour: {
        host_id: 'host_biz_a',
        host: { user_id: 'user_owner_a' },
      },
    } as any);

    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
      if (typeof cb === 'function') {
        return cb({
          $executeRaw: vi.fn(),
          $queryRaw: vi.fn().mockResolvedValue([]),
          booking: { findMany: vi.fn().mockResolvedValue([]) },
          seatHold: { deleteMany: vi.fn(), aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }) },
          paymentOrder: {
            findUnique: vi.fn().mockResolvedValue({
              order_id: 'ord_1',
              event_id: 'trip_alpha_1',
              user_id: 'user_admin_a',
              amount: 500,
              ticket_count: 1,
              status: 'created',
              reservation_status: 'reserved',
              razorpay_order_id: 'rzp_bypass_1',
            }),
            update: vi.fn(),
          },
          trip: {
            findUnique: vi.fn().mockResolvedValue(TOUR_TRIP_A),
          },
          tripMember: {
            upsert: vi.fn(),
          },
          user: {
            findUnique: vi.fn().mockResolvedValue({ user_id: 'user_admin_a', name: 'Admin User' }),
          },
          departure: {
            findUnique: vi.fn().mockResolvedValue({
              departure_id: 'dep_1',
              status: 'OPEN',
              start_date: new Date(Date.now() + 86400000),
              tour: {
                host_id: 'host_biz_a',
                host: { user_id: 'user_owner_a' },
              },
            }),
          },
        });
      }
      return cb;
    });

    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.host_id === 'host_biz_a') return BIZ_A as any;
      return null;
    });

    await expect(
      SeatHoldService.acquireHold('dep_1', 'user_owner_a', 1)
    ).rejects.toThrow(/cannot book your own departure/i);

    // 6B. Direct Agency verify-payment bypass
    const mockOrder = {
      order_id: 'ord_1',
      event_id: 'trip_alpha_1',
      user_id: 'user_admin_a',
      amount: 500,
      ticket_count: 1,
      status: 'created',
      reservation_status: 'reserved',
      razorpay_order_id: 'rzp_bypass_1',
    };
    vi.spyOn(prisma.paymentOrder, 'findUnique').mockResolvedValue(mockOrder as any);
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue(mockOrder as any);

    vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(TOUR_TRIP_A as any);
    vi.spyOn(prisma.businessMember, 'findFirst').mockImplementation(async ({ where }: any) => {
      const match = MEMBERS_A.find((m) => m.host_id === where.host_id && m.user_id === where.user_id && m.status === 'ACTIVE');
      return match ? (match as any) : null;
    });

    await expect(
      AgencyBookingService.verifyAgencyTripPayment({
        trip_id: 'trip_alpha_1',
        razorpay_order_id: 'rzp_bypass_1',
        user_id: 'user_admin_a',
      })
    ).rejects.toThrow(/cannot book its tour as a traveler/i);
  });
});
