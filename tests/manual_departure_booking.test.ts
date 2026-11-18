vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { BusinessTeamService } from '../src/modules/business/business-team.service.js';

import { httpError } from '../src/utils/httpError.js';

describe('Canonical Tour Departure Manual Booking', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_owner_1',
      role: 'user',
      name: 'Owner User',
    } as any);
  });

  const mockTour = {
    tour_id: 'tour_delhi_manali',
    host_id: 'host_operator_1',
    title: 'Delhi to Manali Expedition',
    status: 'PUBLISHED',
    host: {
      host_id: 'host_operator_1',
      user_id: 'usr_owner_1',
      business_category: 'TOUR_OPERATOR',
      professional_type: 'TOUR_OPERATOR',
    },
  };

  const mockDepartureA = {
    departure_id: 'dep_batch_1',
    tour_id: 'tour_delhi_manali',
    start_date: new Date('2099-10-15'),
    end_date: new Date('2099-10-20'),
    price_paise: 500000n, // ₹5,000
    total_seats: 10,
    booked_seats: 4,
    status: 'OPEN',
    tour: mockTour,
  };

  const mockDepartureB = {
    departure_id: 'dep_batch_2',
    tour_id: 'tour_delhi_manali',
    start_date: new Date('2099-10-25'),
    end_date: new Date('2099-10-30'),
    price_paise: 600000n, // ₹6,000
    total_seats: 12,
    booked_seats: 11,
    status: 'OPEN',
    tour: mockTour,
  };

  describe('1. Exact departure manual booking', () => {
    it('successfully books a canonical departure via AgencyBookingService router', async () => {
      // No legacy trip found with this ID
      vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(null);
      // Departure found
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(mockDepartureA as any);

      // Verify business operator
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      const mockTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: {
          findUnique: vi.fn().mockResolvedValue(mockDepartureA),
          update: vi.fn().mockResolvedValue({
            ...mockDepartureA,
            booked_seats: 6,
          }),
        },
        seatHold: {
          aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }),
        },
        user: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue({
            user_id: 'guest_user_1',
            name: 'Raju Kumar',
            email: 'raju@example.com',
            phone: '9876543210',
          }),
        },
        booking: { findMany: vi.fn().mockResolvedValue([]),
          create: vi.fn().mockResolvedValue({
            booking_id: 'bk_manual_123',
            booking_reference: 'MGT-MAN-001',
            status: 'CONFIRMED',
            total_price_paise: 1000000n,
            currency: 'INR',
          }),
        },
        bookingItem: {
          create: vi.fn().mockResolvedValue({
            booking_item_id: 'bki_123',
            booking_id: 'bk_manual_123',
            departure_id: 'dep_batch_1',
            quantity: 2,
          }),
        },
        tourTicket: {
          create: vi.fn().mockResolvedValue({
            ticket_id: 'tkt_001',
            booking_id: 'bk_manual_123',
          }),
        },
        paymentTransaction: {
          create: vi.fn().mockResolvedValue({
            payment_id: 'man_tx_001',
            status: 'success',
          }),
        },
        paymentOrder: {
          create: vi.fn().mockResolvedValue({
            order_id: 'ord_man_001',
            status: 'paid',
          }),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      const result = await AgencyBookingService.createManualAgencyBooking(
        'dep_batch_1',
        'usr_owner_1',
        {
          passenger_name: 'Raju Kumar',
          passenger_phone: '9876543210',
          passenger_email: 'raju@example.com',
          seats: 2,
          unit_price: 5000,
          total_amount: 10000,
          amount_received: 10000,
          payment_status: 'paid',
          payment_method: 'CASH',
          booking_source: 'MANUAL',
          sales_channel: 'WALK_IN',
        } as any
      );

      expect(result.success).toBe(true);
      expect(result.seats).toBe(2);
      expect(result.payment_method).toBe('CASH');
      expect(mockTx.departure.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { departure_id: 'dep_batch_1' },
          data: expect.objectContaining({ booked_seats: 6 }),
        })
      );
      expect(mockTx.bookingItem.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            departure_id: 'dep_batch_1',
            quantity: 2,
          }),
        })
      );
    });
  });

  describe('1b. Guest passenger identifiers', () => {
    it('creates guest users with opaque ids that do not embed the phone number', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(mockDepartureA as any);
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      let createdGuest: any = null;
      const mockTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: {
          findUnique: vi.fn().mockResolvedValue(mockDepartureA),
          update: vi.fn().mockResolvedValue({ ...mockDepartureA, booked_seats: 5 }),
        },
        seatHold: { aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }) },
        user: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockImplementation(async ({ data }: any) => {
            createdGuest = data;
            return data;
          }),
        },
        booking: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue({ booking_id: 'bk_1', booking_reference: 'REF1' }) },
        bookingItem: { create: vi.fn().mockResolvedValue({}) },
        tourTicket: { create: vi.fn().mockResolvedValue({}) },
        paymentTransaction: { create: vi.fn().mockResolvedValue({}) },
        paymentOrder: { create: vi.fn().mockResolvedValue({}) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      await TourBookingService.createManualDepartureBooking(
        'dep_batch_1',
        'usr_owner_1',
        {
          passenger_name: 'Walk-in Guest',
          passenger_phone: '+91 98765 43210',
          seats: 1,
          payment_status: 'paid',
          payment_method: 'CASH',
        } as any
      );

      expect(createdGuest.user_id).toMatch(/^user_[0-9a-f]{12}$/);
      expect(createdGuest.user_id).not.toContain('9876543210');
      expect(createdGuest.email).toBe(`${createdGuest.user_id}@guest.mygrouptrip.in`);
      expect(createdGuest.auth_provider).toBe('guest');
    });
  });

  describe('2. Independent multi-departure booking', () => {
    it('updates only the targeted departure of the same tour', async () => {
      vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(mockDepartureA as any);
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      const mockTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: {
          findUnique: vi.fn().mockResolvedValue(mockDepartureA),
          update: vi.fn().mockResolvedValue({ ...mockDepartureA, booked_seats: 5 }),
        },
        seatHold: { aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }) },
        user: {
          findFirst: vi.fn().mockResolvedValue({ user_id: 'usr_existing' }),
        },
        booking: { findMany: vi.fn().mockResolvedValue([]),
          create: vi.fn().mockResolvedValue({
            booking_id: 'bk_man_002',
            booking_reference: 'MGT-MAN-002',
            status: 'CONFIRMED',
          }),
        },
        bookingItem: { create: vi.fn().mockResolvedValue({}) },
        tourTicket: { create: vi.fn().mockResolvedValue({}) },
        paymentTransaction: { create: vi.fn().mockResolvedValue({}) },
        paymentOrder: { create: vi.fn().mockResolvedValue({}) },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      await TourBookingService.createManualDepartureBooking(
        'dep_batch_1',
        'usr_owner_1',
        {
          passenger_name: 'Priya',
          passenger_phone: '9123456780',
          seats: 1,
          total_amount: 5000,
          amount_received: 5000,
          payment_status: 'paid',
          payment_method: 'UPI',
        } as any
      );

      // Verify that departure A was updated and departure B was not touched
      expect(mockTx.departure.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { departure_id: 'dep_batch_1' },
        })
      );
      expect(mockTx.departure.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: { departure_id: 'dep_batch_2' },
        })
      );
    });
  });

  describe('3. Multi-departure tour_id ambiguity rejection', () => {
    it('fails closed when tour_id is provided but multiple departures exist', async () => {
      vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.tour, 'findUnique').mockResolvedValue({
        tour_id: 'tour_delhi_manali',
        title: 'Delhi to Manali Expedition',
        departures: [mockDepartureA, mockDepartureB],
      } as any);

      await expect(
        AgencyBookingService.createManualAgencyBooking(
          'tour_delhi_manali',
          'usr_owner_1',
          {
            passenger_name: 'Traveler',
            passenger_phone: '9876543210',
            seats: 1,
            payment_status: 'paid',
            payment_method: 'CASH',
          } as any
        )
      ).rejects.toThrow(/multiple.*departures.*specify the exact departure_id/i);
    });

    it('resolves unambiguously if tour_id has exactly one active departure', async () => {
      vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.tour, 'findUnique').mockResolvedValue({
        tour_id: 'tour_delhi_manali',
        title: 'Delhi to Manali Expedition',
        departures: [mockDepartureA],
      } as any);
      vi.spyOn(prisma.departure, 'findUnique').mockImplementation(async ({ where }: any) => {
        if (where?.departure_id === 'dep_batch_1') return mockDepartureA as any;
        return null;
      });

      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      const mockTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: {
          findUnique: vi.fn().mockResolvedValue(mockDepartureA),
          update: vi.fn().mockResolvedValue({ ...mockDepartureA, booked_seats: 5 }),
        },
        seatHold: { aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }) },
        user: { findFirst: vi.fn().mockResolvedValue({ user_id: 'usr_existing' }) },
        booking: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue({ booking_id: 'bk_1', booking_reference: 'REF1' }) },
        bookingItem: { create: vi.fn().mockResolvedValue({}) },
        tourTicket: { create: vi.fn().mockResolvedValue({}) },
        paymentTransaction: { create: vi.fn().mockResolvedValue({}) },
        paymentOrder: { create: vi.fn().mockResolvedValue({}) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      const res = await AgencyBookingService.createManualAgencyBooking(
        'tour_delhi_manali',
        'usr_owner_1',
        {
          passenger_name: 'Traveler',
          passenger_phone: '9876543210',
          seats: 1,
          payment_status: 'paid',
          payment_method: 'CASH',
        } as any
      );

      expect(res.success).toBe(true);
      expect(mockTx.departure.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { departure_id: 'dep_batch_1' } })
      );
    });
  });

  describe('4. Authorization & Staff permissions', () => {
    it('rejects cross-agency operator from another business', async () => {
      vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(mockDepartureA as any);

      // Business check rejects with 403
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockRejectedValue(
        httpError(403, 'Unauthorized: Insufficient operational management permissions')
      );

      await expect(
        TourBookingService.createManualDepartureBooking(
          'dep_batch_1',
          'usr_intruder',
          {
            passenger_name: 'Traveler',
            passenger_phone: '9876543210',
            seats: 1,
            payment_status: 'paid',
            payment_method: 'CASH',
          } as any
        )
      ).rejects.toThrow(/insufficient.*permissions|unauthorized/i);
    });

    it('allows active STAFF member of the operating business', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(mockDepartureA as any);
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_staff_member',
        business_category: 'TOUR_OPERATOR',
      } as any);

      const mockTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: {
          findUnique: vi.fn().mockResolvedValue(mockDepartureA),
          update: vi.fn().mockResolvedValue({ ...mockDepartureA, booked_seats: 5 }),
        },
        seatHold: { aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }) },
        user: { findFirst: vi.fn().mockResolvedValue({ user_id: 'usr_staff_member' }) },
        booking: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue({ booking_id: 'bk_1', booking_reference: 'REF1' }) },
        bookingItem: { create: vi.fn().mockResolvedValue({}) },
        tourTicket: { create: vi.fn().mockResolvedValue({}) },
        paymentTransaction: { create: vi.fn().mockResolvedValue({}) },
        paymentOrder: { create: vi.fn().mockResolvedValue({}) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      const res = await TourBookingService.createManualDepartureBooking(
        'dep_batch_1',
        'usr_staff_member',
        {
          passenger_name: 'Traveler',
          passenger_phone: '9876543210',
          seats: 1,
          payment_status: 'paid',
          payment_method: 'CASH',
        } as any
      );

      expect(res.success).toBe(true);
    });
  });

  describe('5. Capacity & Concurrency Guards', () => {
    it('rejects booking when departure is sold out', async () => {
      const soldOutDep = { ...mockDepartureA, total_seats: 10, booked_seats: 10, status: 'SOLD_OUT' };
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(soldOutDep as any);
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      const mockTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: { findUnique: vi.fn().mockResolvedValue(soldOutDep) },
        seatHold: { aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      await expect(
        TourBookingService.createManualDepartureBooking(
          'dep_batch_1',
          'usr_owner_1',
          {
            passenger_name: 'Late Traveler',
            passenger_phone: '9876543210',
            seats: 1,
            payment_status: 'paid',
            payment_method: 'CASH',
          } as any
        )
      ).rejects.toThrow(/cannot book 1 seat.*0 seat.*available/i);
    });

    it('accounts for active online seat holds and blocks manual overbooking', async () => {
      // 9 booked out of 10, plus 1 active seat hold -> 0 available
      const nearCapDep = { ...mockDepartureA, total_seats: 10, booked_seats: 9 };
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(nearCapDep as any);
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      const mockTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: { findUnique: vi.fn().mockResolvedValue(nearCapDep) },
        seatHold: { aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 1 } }) }, // 1 active hold
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      await expect(
        TourBookingService.createManualDepartureBooking(
          'dep_batch_1',
          'usr_owner_1',
          {
            passenger_name: 'Overbooking Attempt',
            passenger_phone: '9876543210',
            seats: 1,
            payment_status: 'paid',
            payment_method: 'CASH',
          } as any
        )
      ).rejects.toThrow(/cannot book 1 seat.*0 seat.*available/i);
    });
  });

  describe('6. Atomicity & Offline Payment Representation', () => {
    it('rolls back completely if ticket creation fails', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(mockDepartureA as any);
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      const mockTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: {
          findUnique: vi.fn().mockResolvedValue(mockDepartureA),
          update: vi.fn().mockResolvedValue(mockDepartureA),
        },
        seatHold: { aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }) },
        user: { findFirst: vi.fn().mockResolvedValue({ user_id: 'usr_1' }) },
        booking: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue({ booking_id: 'bk_1' }) },
        bookingItem: { create: vi.fn().mockResolvedValue({}) },
        tourTicket: {
          create: vi.fn().mockRejectedValue(new Error('DB Disk Full')),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      await expect(
        TourBookingService.createManualDepartureBooking(
          'dep_batch_1',
          'usr_owner_1',
          {
            passenger_name: 'Traveler',
            passenger_phone: '9876543210',
            seats: 1,
            payment_status: 'paid',
            payment_method: 'CASH',
          } as any
        )
      ).rejects.toThrow('DB Disk Full');
    });

    it('records explicit manual payment markers and never fake gateway provider IDs', async () => {
      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(mockDepartureA as any);
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      let createdBookingData: any = null;
      let createdTxData: any = null;

      const mockTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        booking: { findMany: vi.fn().mockResolvedValue([]) },
        departure: {
          findUnique: vi.fn().mockResolvedValue(mockDepartureA),
          update: vi.fn().mockResolvedValue({ ...mockDepartureA, booked_seats: 5 }),
        },
        seatHold: { aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }) },
        user: { findFirst: vi.fn().mockResolvedValue({ user_id: 'usr_1' }) },
        booking: { findMany: vi.fn().mockResolvedValue([]),
          create: vi.fn().mockImplementation(({ data }) => {
            createdBookingData = data;
            return { booking_id: 'bk_offline_1', booking_reference: 'MGT-OFFLINE-1' };
          }),
        },
        bookingItem: { create: vi.fn().mockResolvedValue({}) },
        tourTicket: { create: vi.fn().mockResolvedValue({}) },
        paymentTransaction: {
          create: vi.fn().mockImplementation(({ data }) => {
            createdTxData = data;
            return { status: 'success' };
          }),
        },
        paymentOrder: { create: vi.fn().mockResolvedValue({}) },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      await TourBookingService.createManualDepartureBooking(
        'dep_batch_1',
        'usr_owner_1',
        {
          passenger_name: 'Traveler Offline',
          passenger_phone: '9876543210',
          seats: 1,
          total_amount: 5000,
          amount_received: 5000,
          payment_status: 'paid',
          payment_method: 'BANK_TRANSFER',
          transaction_ref: 'NEFT998877',
        } as any
      );

      // Verify that provider_order_id and provider_payment_id are NOT fake razorpay IDs
      expect(createdBookingData.provider_order_id).toBeNull();
      expect(createdBookingData.provider_payment_id).toBeNull();

      // Verify explicit offline signature marker
      expect(createdTxData.razorpay_signature).toBe('MANUAL_BANK_TRANSFER');
      expect(createdTxData.payment_id).toBe('NEFT998877');
    });
  });

  describe('7. Manifest & Ticket integrity', () => {
    it('manifest returns confirmed manual bookings and tickets', async () => {
      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(mockDepartureA as any);

      vi.spyOn(prisma.bookingItem, 'findMany').mockResolvedValue([
        {
          booking_id: 'bk_man_manifest',
          departure_id: 'dep_batch_1',
          quantity: 2,
          unit_price_paise: 500000n,
          total_price_paise: 1000000n,
          booking: { findMany: vi.fn().mockResolvedValue([]),
            booking_id: 'bk_man_manifest',
            booking_reference: 'MGT-MAN-MANIFEST',
            created_at: new Date('2026-09-17T10:00:00Z'),
            status: 'CONFIRMED',
            tickets: [{ ticket_id: 'tkt_1' }, { ticket_id: 'tkt_2' }],
            user: {
              user_id: 'usr_guest_man',
              name: 'Manifest Passenger',
              email: 'guest@example.com',
              phone: '9876543210',
            },
          },
        },
      ] as any);

      const manifestRes = await TourBookingService.listDepartureManifest(
        'dep_batch_1',
        'host_operator_1',
        'usr_owner_1'
      );

      expect(manifestRes.departure_id).toBe('dep_batch_1');
      expect(manifestRes.manifest.length).toBe(1);
      expect(manifestRes.manifest[0].customer.name).toBe('Manifest Passenger');
      expect(manifestRes.manifest[0].quantity).toBe(2);
    });
  });

  describe('8. Last-seat concurrent contention', () => {
    it('guarantees only one caller wins the last seat under contention', async () => {
      let currentBookedSeats = 9;
      const totalSeats = 10;

      vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockResolvedValue({
        host_id: 'host_operator_1',
        user_id: 'usr_owner_1',
        business_category: 'TOUR_OPERATOR',
      } as any);

      vi.spyOn(prisma.departure, 'findUnique').mockImplementation(async () => ({
        ...mockDepartureA,
        total_seats: totalSeats,
        booked_seats: currentBookedSeats,
      }) as any);

      // Mutex/Transaction lock queue: serializes transactions like PostgreSQL FOR UPDATE
      let lockQueue = Promise.resolve();
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        const next = lockQueue.then(async () => {
          const txMock = {
            $queryRaw: vi.fn().mockResolvedValue([]),
            booking: { findMany: vi.fn().mockResolvedValue([]) },
            departure: {
              findUnique: vi.fn().mockImplementation(async () => ({
                ...mockDepartureA,
                total_seats: totalSeats,
                booked_seats: currentBookedSeats,
              })),
              update: vi.fn().mockImplementation(async ({ data }: any) => {
                currentBookedSeats = data.booked_seats;
                return { ...mockDepartureA, total_seats: totalSeats, booked_seats: currentBookedSeats };
              }),
            },
            seatHold: { aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }) },
            user: { findFirst: vi.fn().mockResolvedValue({ user_id: 'usr_concurrent' }) },
            booking: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue({ booking_id: 'bk_c1', booking_reference: 'REF_C1' }) },
            bookingItem: { create: vi.fn().mockResolvedValue({}) },
            tourTicket: { create: vi.fn().mockResolvedValue({}) },
            paymentTransaction: { create: vi.fn().mockResolvedValue({}) },
            paymentOrder: { create: vi.fn().mockResolvedValue({}) },
          };
          return cb(txMock);
        });
        lockQueue = next.catch(() => { });
        return next;
      });

      const attempt1 = TourBookingService.createManualDepartureBooking(
        'dep_batch_1',
        'usr_owner_1',
        { passenger_name: 'Caller 1', passenger_phone: '1111111111', seats: 1, payment_status: 'paid', payment_method: 'CASH' } as any
      );

      const attempt2 = TourBookingService.createManualDepartureBooking(
        'dep_batch_1',
        'usr_owner_1',
        { passenger_name: 'Caller 2', passenger_phone: '2222222222', seats: 1, payment_status: 'paid', payment_method: 'CASH' } as any
      );

      const results = await Promise.allSettled([attempt1, attempt2]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect((rejected[0] as PromiseRejectedResult).reason.message).toContain('Cannot book 1 seat. Only 0 seats available.');
    });
  });
});
