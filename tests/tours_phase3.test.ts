vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { ToursService } from '../src/modules/tours/tours.service.js';
import { DeparturesService } from '../src/modules/tours/departures.service.js';
import { SeatHoldService } from '../src/modules/tours/seat-hold.service.js';
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { PlatformSettingsService } from '../src/modules/admin/platformSettings.service.js';

describe('Phase 3: Tour & Departure Domain Engine', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(prisma));
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as any);
    vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.seatHold, 'aggregate').mockResolvedValue({ _sum: { seats_count: 0 } } as any);

    vi.spyOn(prisma.businessMember, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(null);
  });

  describe('1. Operator Authorization & Category Guards', () => {
    it('allows TOUR_OPERATOR owner/admin to create tours', async () => {
      const mockTourOperatorProfile = {
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        professional_type: 'TOUR_OPERATOR',
        business_category: 'TOUR_OPERATOR',
        status: 'approved',
        members: [{ role: 'OWNER', status: 'ACTIVE' }],
      };

      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(mockTourOperatorProfile as any);
      vi.spyOn(prisma.tour, 'create').mockResolvedValue({
        tour_id: 'tour_123',
        host_id: 'host_operator_1',
        title: 'Manali Snow Adventure',
        slug: 'manali-snow-adventure-xyz',
        status: 'PUBLISHED',
      } as any);

      const tour = await ToursService.createTour(
        'host_operator_1',
        {
          title: 'Manali Snow Adventure',
          start_city: 'Delhi',
          destination_city: 'Manali',
          duration_days: 5,
        },
        'usr_owner_1'
      );

      expect(tour.tour_id).toBe('tour_123');
      expect(tour.title).toBe('Manali Snow Adventure');
    });

    it('rejects EVENT_ORGANIZER from creating or managing tours', async () => {
      const mockEventOrgProfile = {
        host_id: 'host_event_org_1',
        user_id: 'usr_event_host',
        professional_type: 'EVENT_ORGANIZER',
        business_category: 'EVENT_ORGANIZER',
        status: 'approved',
        members: [{ role: 'OWNER', status: 'ACTIVE' }],
      };

      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(mockEventOrgProfile as any);

      await expect(
        ToursService.createTour(
          'host_event_org_1',
          {
            title: 'Unauthorized Tour',
            start_city: 'Mumbai',
            destination_city: 'Goa',
          },
          'usr_event_host'
        )
      ).rejects.toThrow('Unauthorized: Only Tour Operators may manage commercial tours');
    });

    it('prevents cross-business IDOR (User A modifying Business B tour)', async () => {
      // Business B exists, but User A is neither direct owner nor an active team member
      const mockBusinessB = {
        host_id: 'host_biz_B',
        user_id: 'usr_owner_B',
        professional_type: 'TOUR_OPERATOR',
        members: [], // User A not found in members
      };

      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(mockBusinessB as any);

      await expect(
        ToursService.updateTour('tour_999', 'host_biz_B', { title: 'Hacked Tour' }, 'usr_attacker_A')
      ).rejects.toThrow('Unauthorized: Insufficient operational management permissions');
    });
  });

  describe('2. Departures & Real-Time Capacity Calculation', () => {
    it('creates scheduled departures with valid pricing and seats', async () => {
      const mockProfile = {
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        professional_type: 'TOUR_OPERATOR',
        members: [{ role: 'OWNER', status: 'ACTIVE' }],
      };

      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(mockProfile as any);
      vi.spyOn(prisma.tour, 'findFirst').mockResolvedValue({
        tour_id: 'tour_123',
        host_id: 'host_operator_1',
      } as any);

      vi.spyOn(prisma.departure, 'findFirst').mockResolvedValue(null);

      vi.spyOn(prisma.departure, 'create').mockResolvedValue({
        departure_id: 'dep_001',
        tour_id: 'tour_123',
        start_date: new Date('2026-10-01'),
        end_date: new Date('2026-10-05'),
        price_paise: 1499900n,
        total_seats: 15,
        booked_seats: 0,
        status: 'OPEN',
      } as any);

      const dep = await DeparturesService.createDeparture(
        'tour_123',
        'host_operator_1',
        {
          start_date: '2026-10-01',
          end_date: '2026-10-05',
          price_paise: 1499900,
          total_seats: 15,
        },
        'usr_owner_1'
      );

      expect(dep.departure_id).toBe('dep_001');
      expect(dep.price_inr).toBe(14999);
      expect(dep.total_seats).toBe(15);
    });

    it('calculates live availability taking active holds into account', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
        departure_id: 'dep_001',
        total_seats: 20,
        booked_seats: 8,
        price_paise: 999900n,
        tour: { host: { host_id: 'host_1', display_name: 'Adventures' } },
      } as any);

      // Active hold of 4 seats
      vi.spyOn(prisma.seatHold, 'aggregate').mockResolvedValue({
        _sum: { seats_count: 4 },
      } as any);

      const result = await DeparturesService.getDeparture('dep_001');

      expect(result.total_seats).toBe(20);
      expect(result.booked_seats).toBe(8);
      expect(result.held_seats).toBe(4);
      expect(result.available_seats).toBe(8); // 20 - 8 - 4 = 8
    });

    it('updates departure status to CLOSED and confirms persistence', async () => {
      const mockProfile = {
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        professional_type: 'TOUR_OPERATOR',
        members: [{ role: 'OWNER', status: 'ACTIVE' }],
      };

      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(mockProfile as any);
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
        departure_id: 'dep_001',
        status: 'OPEN',
        price_paise: 999900n,
        tour: { host_id: 'host_operator_1' },
      } as any);

      const updateSpy = vi.spyOn(prisma.departure, 'update').mockResolvedValue({
        departure_id: 'dep_001',
        status: 'CLOSED',
        price_paise: 999900n,
      } as any);

      const result = await DeparturesService.updateStatus('dep_001', 'CLOSED', 'usr_owner_1');

      expect(updateSpy).toHaveBeenCalledWith({
        where: { departure_id: 'dep_001' },
        data: { status: 'CLOSED' },
      });
      expect(result.departure_id).toBe('dep_001');
      expect(result.status).toBe('CLOSED');
    });

    it('updates departure status back to OPEN and confirms persistence', async () => {
      const mockProfile = {
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        professional_type: 'TOUR_OPERATOR',
        members: [{ role: 'OWNER', status: 'ACTIVE' }],
      };

      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(mockProfile as any);
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
        departure_id: 'dep_001',
        status: 'CLOSED',
        price_paise: 999900n,
        tour: { host_id: 'host_operator_1' },
      } as any);

      const updateSpy = vi.spyOn(prisma.departure, 'update').mockResolvedValue({
        departure_id: 'dep_001',
        status: 'OPEN',
        price_paise: 999900n,
      } as any);

      const result = await DeparturesService.updateStatus('dep_001', 'OPEN', 'usr_owner_1');

      expect(updateSpy).toHaveBeenCalledWith({
        where: { departure_id: 'dep_001' },
        data: { status: 'OPEN' },
      });
      expect(result.departure_id).toBe('dep_001');
      expect(result.status).toBe('OPEN');
    });

    it('updates legacy trip departure and persists joining_open', async () => {
      // Not in Departure table
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(null);
      // In Trip table
      vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue({
        trip_id: 'trip_legacy_1',
        leader_id: 'usr_1',
        status: 'planning',
        joining_open: true,
      } as any);

      const tripUpdateSpy = vi.spyOn(prisma.trip, 'update').mockResolvedValue({
        trip_id: 'trip_legacy_1',
        joining_open: false,
      } as any);

      const result = await DeparturesService.updateStatus('dep_trip_legacy_1', 'CLOSED', 'usr_1');

      expect(tripUpdateSpy).toHaveBeenCalledWith({
        where: { trip_id: 'trip_legacy_1' },
        data: { joining_open: false },
      });
      expect(result.status).toBe('CLOSED');
      expect(result.joining_open).toBe(false);
    });
  });

  describe('3. Atomic Seat Holds (10-Min TTL & Oversell Protection)', () => {
    it('acquires a 10-minute hold when capacity is sufficient', async () => {
      const mockTx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: {
          findUnique: vi.fn().mockResolvedValue({
            departure_id: 'dep_001',
            status: 'OPEN',
            start_date: new Date(Date.now() + 86400000),
            total_seats: 10,
            booked_seats: 4,
            tour: { status: 'PUBLISHED', host: { status: 'approved' } },
          }),
        },
        seatHold: {
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 2 } }),
          create: vi.fn().mockResolvedValue({
            hold_id: 'hold_abc_123',
            departure_id: 'dep_001',
            user_id: 'usr_traveler_1',
            seats_count: 2,
            expires_at: new Date(Date.now() + 600000),
            departure: { price_paise: 500000n, tour: { title: 'Goa Trek' } },
          }),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      const hold = await SeatHoldService.acquireHold('dep_001', 'usr_traveler_1', 2);

      expect(hold.hold_id).toBe('hold_abc_123');
      expect(hold.seats_count).toBe(2);
      expect(hold.ttl_seconds).toBe(600);
    });

    it('rejects hold requests when capacity is exceeded (Zero-Overbooking)', async () => {
      const mockTx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        seatHold: {
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 1 } }),
        },
        departure: {
          findUnique: vi.fn().mockResolvedValue({
            departure_id: 'dep_001',
            status: 'OPEN',
            start_date: new Date(Date.now() + 86400000),
            total_seats: 10,
            booked_seats: 8,
            tour: { status: 'PUBLISHED', host: { status: 'approved' } },
          }),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      // Remaining = 10 - 8 - 1 = 1 seat. Requesting 2 seats should fail with 409.
      await expect(
        SeatHoldService.acquireHold('dep_001', 'usr_traveler_1', 2)
      ).rejects.toThrow('Only 1 seat(s) currently available');
    });

    it('proves zero-overbooking under simultaneous concurrent hold requests for the last seat', async () => {
      let currentHeldSeats = 0;
      const totalCapacity = 5;
      const bookedSeats = 4; // Exactly 1 seat remaining!
      let lockPromise: Promise<void> = Promise.resolve();

      // Simulate thread-safe serialized PostgreSQL transactions via FOR UPDATE row lock
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        // Serialized queue simulates database row lock
        let unlock: () => void;
        const currentLock = new Promise<void>((resolve) => { unlock = resolve; });
        const previousLock = lockPromise;
        lockPromise = currentLock;

        await previousLock;
        try {
          const mockTx = {
            $executeRaw: vi.fn().mockResolvedValue(1),
            $queryRaw: vi.fn().mockResolvedValue([]),
            booking: { findMany: vi.fn().mockResolvedValue([]) },
            seatHold: {
              deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
              aggregate: vi.fn().mockImplementation(async () => ({
                _sum: { seats_count: currentHeldSeats },
              })),
              create: vi.fn().mockImplementation(async (args: any) => {
                currentHeldSeats += args.data.seats_count;
                return {
                  hold_id: `hold_${Math.random().toString(36).substring(2, 7)}`,
                  departure_id: 'dep_last_seat',
                  user_id: args.data.user_id,
                  seats_count: args.data.seats_count,
                  expires_at: new Date(Date.now() + 600000),
                  departure: { price_paise: 100000n, tour: { title: 'Trek' } },
                };
              }),
            },
            departure: {
              findUnique: vi.fn().mockResolvedValue({
                departure_id: 'dep_last_seat',
                status: 'OPEN',
                start_date: new Date(Date.now() + 86400000),
                total_seats: totalCapacity,
                booked_seats: bookedSeats,
                tour: { status: 'PUBLISHED', host: { status: 'approved' } },
              }),
            },
          };

          return await cb(mockTx);
        } finally {
          unlock!();
        }
      });

      // 5 users race concurrently for the single remaining seat
      const concurrentAttempts = [
        SeatHoldService.acquireHold('dep_last_seat', 'user_1', 1),
        SeatHoldService.acquireHold('dep_last_seat', 'user_2', 1),
        SeatHoldService.acquireHold('dep_last_seat', 'user_3', 1),
        SeatHoldService.acquireHold('dep_last_seat', 'user_4', 1),
        SeatHoldService.acquireHold('dep_last_seat', 'user_5', 1),
      ];

      const results = await Promise.allSettled(concurrentAttempts);

      const successful = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      // Exactly 1 user gets the seat, remaining 4 are rejected with 409 Conflict
      expect(successful.length).toBe(1);
      expect(rejected.length).toBe(4);
      expect((rejected[0] as PromiseRejectedResult).reason.message).toContain('Only 0 seat(s) currently available');
    });

    it('frees up seats when seat holds expire past 10 minutes', async () => {
      vi.spyOn(prisma.seatHold, 'findMany').mockResolvedValue([{ departure_id: 'dep_001' }] as any);
      const deleteMany = vi.fn().mockResolvedValue({ count: 3 });
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb({
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        seatHold: { deleteMany },
      }));

      const cleanedCount = await SeatHoldService.cleanupExpiredHolds();
      expect(cleanedCount).toBe(3);
    });
  });

  describe('4. Checkout, Idempotent Payment & Ticket Generation', () => {
    it.each([
      { label: 'without additional GST', showGst: false, expectedPaise: 1999800 },
      { label: 'with 18% exclusive GST', showGst: true, expectedPaise: 2359764 },
    ])('creates a checkout session with Cashfree order $label', async ({ showGst, expectedPaise }) => {
      // Pin pricing rules: unit tests must not read local/shared database settings.
      vi.spyOn(PlatformSettingsService, 'getGstSettings').mockResolvedValue({
        show_gst_to_user: showGst, gst_rate: 18, gst_invoice_mode: 'EXCLUSIVE',
      });
      const { env } = await import('../src/config/env.js');
      env.PAYMENT_GATEWAY_PROVIDER = 'cashfree';
      env.CASHFREE_CLIENT_ID = 'sandbox-test-id';
      env.CASHFREE_CLIENT_SECRET = 'sandbox-test-secret';
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(null);
      env.RAZORPAY_KEY_ID = 'rzp_test_mock_123';
      env.RAZORPAY_KEY_SECRET = 'secret_test_mock_456';
      env.PACKAGE_ONLINE_BOOKING_ENABLED = true;

      vi.spyOn(SeatHoldService, 'acquireHold').mockResolvedValue({
        hold_id: 'hold_xyz_789',
        seats_count: 2,
        departure_id: 'dep_001',
      } as any);

      vi.spyOn(SeatHoldService, 'getHold').mockResolvedValue({
        hold_id: 'hold_xyz_789',
        seats_count: 2,
        departure_id: 'dep_001',
        is_expired: false,
      } as any);

      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
        departure_id: 'dep_001',
        price_paise: 999900n,
        status: 'OPEN',
        start_date: new Date('2099-11-01'),
        end_date: new Date('2099-11-04'),
        tour: { title: 'Kerala Backwaters', status: 'PUBLISHED', host: { host_id: 'host_1', status: 'VERIFIED' } },
      } as any);

      vi.spyOn(prisma.booking, 'create').mockResolvedValue({
        booking_id: 'bk_123456',
        booking_reference: 'MGT-TR-A1B2C3',
        status: 'PENDING_PAYMENT',
        total_price_paise: BigInt(expectedPaise),
        currency: 'INR',
      } as any);

      vi.spyOn(prisma.booking, 'update').mockResolvedValue({
        booking_id: 'bk_123456',
        provider_order_id: 'order_test_123',
      } as any);

      const { TourPaymentService } = await import('../src/modules/tours/tour-payment.service.js');
      vi.spyOn(TourPaymentService, 'createOrder').mockResolvedValue({
        providerOrderId: 'order_test_123',
        provider: 'cashfree',
        paymentSessionId: 'session_test',
        amount: expectedPaise,
        currency: 'INR',
      } as any);

      vi.spyOn(prisma.seatHold, 'findFirst').mockResolvedValue({ hold_id: 'hold_xyz_789', departure_id: 'dep_001', seats_count: 2, expires_at: new Date(Date.now() + 600000) } as any);
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(null);
      const session = await TourBookingService.createCheckoutSession('dep_001', 'usr_traveler_1', 2, 'hold_xyz_789');

      expect(session.booking_id).toBe('bk_123456');
      expect(session.booking_reference).toBe('MGT-TR-A1B2C3');
      expect(session.total_price_inr).toBe(expectedPaise / 100);
      expect(vi.mocked(TourPaymentService.createOrder).mock.calls[0][1]).toBe(expectedPaise);
      expect(session.provider_order_id).toBe('order_test_123');
      expect(session.payment_session_id).toBe('session_test');
    });

    it('confirms booking atomically, increments seats, and generates QR tickets', async () => {
      const { env } = await import('../src/config/env.js');
      env.RAZORPAY_KEY_ID = 'rzp_test_mock_123';
      env.RAZORPAY_KEY_SECRET = 'secret_test_mock_456';

      const { TourPaymentService } = await import('../src/modules/tours/tour-payment.service.js');
      vi.spyOn(TourPaymentService, 'verifySignature').mockReturnValue(undefined);
      vi.spyOn(TourPaymentService, 'requireCapturedPayment').mockResolvedValue(undefined);
      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(null);

      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue({
        booking_id: 'bk_123456',
        user_id: 'usr_traveler_1',
        booking_reference: 'MGT-TR-A1B2C3',
        provider_order_id: 'order_test_123',
        provider_payment_id: null,
        seat_hold_id: 'hold_xyz_789',
        status: 'PENDING_PAYMENT',
        total_price_paise: 1999800n,
        currency: 'INR',
        items: [{ departure_id: 'dep_001', quantity: 2, departure: { tour: { host_id: 'host_other' } } }],
        user: { name: 'Alice Traveler', email: 'alice@example.com' },
      } as any);

      const mockTx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]),
          findUnique: vi.fn().mockResolvedValue({
            booking_id: 'bk_123456',
            status: 'PENDING_PAYMENT',
          }),
          update: vi.fn().mockResolvedValue({
            booking_id: 'bk_123456',
            booking_reference: 'MGT-TR-A1B2C3',
            status: 'CONFIRMED',
          }),
        },
        departure: {
          findUnique: vi.fn().mockResolvedValue({
            departure_id: 'dep_001',
            total_seats: 10,
            booked_seats: 2,
            status: 'OPEN',
            start_date: new Date('2099-01-01'),
          }),
          update: vi.fn().mockResolvedValue({
            departure_id: 'dep_001',
            booked_seats: 4,
            status: 'OPEN',
          }),
        },
        seatHold: {
          aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        paymentTransaction: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue({ status: 'success' }),
        },
        tourTicket: {
          createMany: vi.fn().mockResolvedValue({ count: 2 }),
          findMany: vi.fn().mockResolvedValue([]),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      const confirmation = await TourBookingService.verifyBookingPayment('bk_123456', 'usr_traveler_1', {
        razorpay_order_id: 'order_test_123',
        razorpay_payment_id: 'pay_test_456',
        razorpay_signature: 'a'.repeat(64),
        attendees: [
          { name: 'Alice Traveler', email: 'alice@example.com' },
          { name: 'Bob Traveler', email: 'bob@example.com' },
        ],
      });

      expect(confirmation.status).toBe('CONFIRMED');
      expect(confirmation.seats_confirmed).toBe(2);
      expect(confirmation.tickets.length).toBe(2);
      expect(confirmation.tickets[0].qr_code_hash).toBeDefined();
      expect(confirmation.tickets[1].attendee_name).toBe('Bob Traveler');
      expect(mockTx.departure.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ booked_seats: 4 }),
        })
      );
    });

    it('handles idempotent double payment verification gracefully', async () => {
      const { env } = await import('../src/config/env.js');
      env.RAZORPAY_KEY_ID = 'rzp_test_mock_123';
      env.RAZORPAY_KEY_SECRET = 'secret_test_mock_456';

      const { TourPaymentService } = await import('../src/modules/tours/tour-payment.service.js');
      vi.spyOn(TourPaymentService, 'verifySignature').mockReturnValue(undefined);
      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(null);

      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue({
        booking_id: 'bk_123456',
        user_id: 'usr_traveler_1',
        booking_reference: 'MGT-TR-A1B2C3',
        provider_order_id: 'order_test_123',
        provider_payment_id: 'pay_test_456',
        status: 'CONFIRMED', // Already confirmed!
        total_price_paise: 1999800n,
        currency: 'INR',
        items: [{ departure_id: 'dep_001', quantity: 1, departure: { tour: { host_id: 'host_other' } } }],
      } as any);

      vi.spyOn(prisma.tourTicket, 'findMany').mockResolvedValue([
        { ticket_id: 'tkt_1', qr_code_hash: 'qr_hash_1' } as any,
      ]);

      const result = await TourBookingService.verifyBookingPayment('bk_123456', 'usr_traveler_1', {
        razorpay_order_id: 'order_test_123',
        razorpay_payment_id: 'pay_test_456',
        razorpay_signature: 'a'.repeat(64),
      });

      expect(result.verified).toBe(true);
      expect(result.idempotent).toBe(true);
      expect(result.status).toBe('CONFIRMED');
      expect(result.tickets.length).toBe(1);
    });
  });

  describe('5. HTTP API Endpoint Routing & Status Persistence', () => {
    it('PATCH /api/tours/departures/:departureId/status updates status and confirms persistence', async () => {
      const { buildApp } = await import('../src/app.js');
      const { signAccessToken } = await import('../src/utils/jwt.js');
      const app = await buildApp();

      const token = signAccessToken('usr_owner_1', 'owner@example.com');

      const mockProfile = {
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        professional_type: 'TOUR_OPERATOR',
        members: [{ role: 'OWNER', status: 'ACTIVE' }],
      };

      vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_owner_1',
        phone: '+919876543210',
        role: 'user',
        host_profile: { host_id: 'host_operator_1', status: 'approved' },
      } as any);
      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(mockProfile as any);
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
        departure_id: 'dep_route_test',
        status: 'OPEN',
        price_paise: 999900n,
        tour: { host_id: 'host_operator_1' },
      } as any);

      vi.spyOn(prisma.departure, 'update').mockResolvedValue({
        departure_id: 'dep_route_test',
        status: 'CLOSED',
        price_paise: 999900n,
      } as any);

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/tours/departures/dep_route_test/status',
        headers: {
          authorization: `Bearer ${token}`,
        },
        payload: {
          status: 'CLOSED',
        },
      });

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res.body);
      expect(data.departure_id).toBe('dep_route_test');
      expect(data.status).toBe('CLOSED');
    });

    it('PATCH /api/tours/business/mine/departures/:departureId/status alias updates status', async () => {
      const { buildApp } = await import('../src/app.js');
      const { signAccessToken } = await import('../src/utils/jwt.js');
      const app = await buildApp();

      const token = signAccessToken('usr_owner_1', 'owner@example.com');

      const mockProfile = {
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        professional_type: 'TOUR_OPERATOR',
        members: [{ role: 'OWNER', status: 'ACTIVE' }],
      };

      vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_owner_1',
        phone: '+919876543210',
        role: 'user',
        host_profile: { host_id: 'host_operator_1', status: 'approved' },
      } as any);
      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(mockProfile as any);
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
        departure_id: 'dep_route_alias',
        status: 'CLOSED',
        price_paise: 999900n,
        tour: { host_id: 'host_operator_1' },
      } as any);

      vi.spyOn(prisma.departure, 'update').mockResolvedValue({
        departure_id: 'dep_route_alias',
        status: 'OPEN',
        price_paise: 999900n,
      } as any);

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/tours/business/mine/departures/dep_route_alias/status',
        headers: {
          authorization: `Bearer ${token}`,
        },
        payload: {
          status: 'OPEN',
        },
      });

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res.body);
      expect(data.departure_id).toBe('dep_route_alias');
      expect(data.status).toBe('OPEN');
    });
  });
});
