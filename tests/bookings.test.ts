import { describe, it, expect, vi } from 'vitest';
import { BookingStatusNormalizer } from '../src/modules/bookings/booking-status.js';
import { BookingsService } from '../src/modules/bookings/bookings.service.js';
import { BookingsRepository } from '../src/modules/bookings/bookings.repository.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Bookings Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Booking Status Normalizer Tests
  // --------------------------------------------------------------------------
  it('[BKG-VAL-01] normalizes booking and payment status permutations', () => {
    // Confirmed statuses
    expect(BookingStatusNormalizer.isConfirmed('confirmed', 'pending')).toBe(true);
    expect(BookingStatusNormalizer.isConfirmed('checked_in', 'completed')).toBe(true);
    expect(BookingStatusNormalizer.isConfirmed('created', 'completed')).toBe(true);

    // Failed / expired statuses
    expect(BookingStatusNormalizer.isFailedOrExpired('cancelled', 'failed')).toBe(true);
    expect(BookingStatusNormalizer.isFailedOrExpired('expired', 'pending')).toBe(true);

    // Normalized enum
    expect(BookingStatusNormalizer.normalize('confirmed', 'completed')).toBe('confirmed');
    expect(BookingStatusNormalizer.normalize('cancelled', 'failed')).toBe('failed');
    expect(BookingStatusNormalizer.normalize('pending', 'pending')).toBe('processing');
  });

  // --------------------------------------------------------------------------
  // 2. User Bookings & Cancellation
  // --------------------------------------------------------------------------
  it('[BKG-SRV-01] retrieves user bookings and handles pending booking cancellation', async () => {
    const mockBookings = [
      {
        booking_id: 'bk_user_1',
        event_id: 'evt_1',
        status: 'pending',
        user_id: 'usr_booker',
      },
    ];

    const findByUserSpy = vi.spyOn(BookingsRepository, 'findByUser').mockResolvedValue(mockBookings as any);
    const origBookingFindFirst = prisma.eventBooking.findFirst;
    const origBookingUpdate = prisma.eventBooking.update;

    prisma.eventBooking.findFirst = (async ({ where }: any) => {
      if (where.booking_id === 'bk_user_1') {
        return { booking_id: 'bk_user_1', user_id: 'usr_booker', status: 'pending' };
      }
      if (where.booking_id === 'bk_confirmed') {
        return { booking_id: 'bk_confirmed', user_id: 'usr_booker', status: 'confirmed' };
      }
      return null;
    }) as any;

    prisma.eventBooking.update = (async ({ where, data }: any) => ({
      booking_id: where.booking_id,
      ...data,
    })) as any;

    try {
      // 1. Get user bookings
      const bookings = await BookingsService.getUserBookings('usr_booker');
      expect(bookings).toHaveLength(1);
      expect(bookings[0].booking_id).toBe('bk_user_1');

      // 2. Cancel pending booking
      const cancelRes = await BookingsService.cancelPendingBooking('bk_user_1', 'usr_booker');
      expect(cancelRes.success).toBe(true);
      expect(cancelRes.status).toBe('cancelled');

      // 3. Reject cancellation of confirmed booking
      await expect(BookingsService.cancelPendingBooking('bk_confirmed', 'usr_booker')).rejects.toThrow(
        /cannot cancel a confirmed ticket pass/i,
      );
    } finally {
      findByUserSpy.mockRestore();
      prisma.eventBooking.findFirst = origBookingFindFirst;
      prisma.eventBooking.update = origBookingUpdate;
    }
  });

  // --------------------------------------------------------------------------
  // 3. Refund Approval & Authorization Guards
  // --------------------------------------------------------------------------
  it('[BKG-SRV-02] processes refunds with host/admin permission checks and restores seats', async () => {
    const origEventFindUnique = prisma.communityEvent.findUnique;
    const origBookingFindUnique = prisma.eventBooking.findUnique;
    const origTicketUpdate = prisma.eventTicketType.update;
    const origBookingUpdateMany = prisma.eventBooking.updateMany;
    const origTransaction = prisma.$transaction;

    prisma.communityEvent.findUnique = (async ({ where }: any) => {
      if (where.event_id === 'evt_refund_1') {
        return { event_id: 'evt_refund_1', host_id: 'usr_host_event' };
      }
      return null;
    }) as any;

    let booking: any = {
      booking_id: 'bk_to_refund',
      event_id: 'evt_refund_1',
      ticket_type_id: 'tt_pass_1',
      ticket_count: 2,
      total_price: 0,
      status: 'confirmed',
      refund_status: 'requested',
    };
    prisma.eventBooking.findUnique = (async ({ where }: any) => (where.booking_id === 'bk_to_refund' ? { ...booking } : null)) as any;
    prisma.eventBooking.updateMany = (async ({ where, data }: any) => {
      const refundStatus = where.refund_status;
      const ok = refundStatus === booking.refund_status || refundStatus?.in?.includes(booking.refund_status);
      if (!ok) return { count: 0 };
      booking = { ...booking, ...data };
      return { count: 1 };
    }) as any;
    prisma.$transaction = (async (cb: any) => cb(prisma)) as any;

    let restoredQuantity = 0;
    prisma.eventTicketType.update = (async ({ data }: any) => {
      restoredQuantity += data.quantity_sold?.decrement;
      return {};
    }) as any;

    try {
      const hostUser = { user_id: 'usr_host_event', name: 'Event Host', role: 'event_host' } as any;
      const imposterUser = { user_id: 'usr_imposter', name: 'Imposter', role: 'user' } as any;

      // 1. Imposter cannot process refund
      await expect(
        BookingsService.processRefund('evt_refund_1', 'bk_to_refund', imposterUser, 'approve'),
      ).rejects.toThrow(/unauthorized/i);

      // 2. Host approves refund
      const refundRes = await BookingsService.processRefund('evt_refund_1', 'bk_to_refund', hostUser, 'approve', 'Customer requested');
      expect(refundRes.success).toBe(true);
      expect(refundRes.status).toBe('refunded');
      expect(restoredQuantity).toBe(2);

      // 3. Approving again neither refunds nor restores seats a second time
      await expect(
        BookingsService.processRefund('evt_refund_1', 'bk_to_refund', hostUser, 'approve'),
      ).rejects.toThrow(/already refunded/i);
      expect(restoredQuantity).toBe(2);
    } finally {
      prisma.communityEvent.findUnique = origEventFindUnique;
      prisma.eventBooking.findUnique = origBookingFindUnique;
      prisma.eventTicketType.update = origTicketUpdate;
      prisma.eventBooking.updateMany = origBookingUpdateMany;
      prisma.$transaction = origTransaction;
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[BKG-RTE-01] enforces authentication guards across all booking routes', async () => {
    const app = await buildApp();

    // 1. GET /api/events/my-bookings without auth -> 401
    const resMy = await app.inject({
      method: 'GET',
      url: '/api/events/my-bookings',
    });
    expect(resMy.statusCode).toBe(401);

    // 2. POST /api/events/bookings/:booking_id/cancel without auth -> 401
    const resCancel = await app.inject({
      method: 'POST',
      url: '/api/events/bookings/bk_123/cancel',
    });
    expect(resCancel.statusCode).toBe(401);

    // 3. POST /api/events/:event_id/bookings/:booking_id/refund without auth -> 401
    const resRefund = await app.inject({
      method: 'POST',
      url: '/api/events/evt_1/bookings/bk_123/refund',
      payload: { action: 'approve' },
    });
    expect(resRefund.statusCode).toBe(401);
  });

  // --------------------------------------------------------------------------
  // 5. Sweeper & Error Edge Cases
  // --------------------------------------------------------------------------
  it('[BKG-SWP-01] sweeps expired pending bookings and marks them expired', async () => {
    const { BookingsSweeper } = await import('../src/modules/bookings/bookings.sweeper.js');
    const origUpdateMany = prisma.eventBooking.updateMany;
    prisma.eventBooking.updateMany = (async () => ({ count: 5 })) as any;

    try {
      const sweptCount = await BookingsSweeper.sweepExpiredPendingBookings();
      expect(sweptCount).toBe(5);
    } finally {
      prisma.eventBooking.updateMany = origUpdateMany;
    }
  });

  it('[BKG-ERR-01] returns 404 when attempting to cancel non-existent booking', async () => {
    const origBookingFindFirst = prisma.eventBooking.findFirst;
    prisma.eventBooking.findFirst = (async () => null) as any;

    try {
      await expect(
        BookingsService.cancelPendingBooking('bk_missing_1', 'usr_any'),
      ).rejects.toThrow(/booking not found/i);
    } finally {
      prisma.eventBooking.findFirst = origBookingFindFirst;
    }
  });
});

