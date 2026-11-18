import { BookingsRepository } from './bookings.repository.js';
import { BookingsSweeper } from './bookings.sweeper.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../shared/errors/http-error.js';

export class BookingsService {
  static async sweepExpiredPendingBookings(): Promise<number> {
    return BookingsSweeper.sweepExpiredPendingBookings();
  }

  static async getUserBookings(user_id: string) {
    await this.sweepExpiredPendingBookings().catch(() => { });
    return BookingsRepository.findByUser(user_id);
  }

  static async cancelPendingBooking(booking_id: string, user_id: string) {
    const booking = await prisma.eventBooking.findFirst({
      where: { booking_id, user_id },
    });

    if (!booking) {
      throw httpError(404, 'Booking not found');
    }

    if (booking.status === 'confirmed' || booking.status === 'checked_in') {
      throw httpError(400, 'Cannot cancel a confirmed ticket pass');
    }

    const updated = await prisma.eventBooking.update({
      where: { booking_id: booking.booking_id },
      data: {
        status: 'cancelled',
        payment_status: 'failed',
      },
    });

    return {
      success: true,
      booking_id: updated.booking_id,
      status: 'cancelled',
      message: 'Booking payment cancelled successfully',
    };
  }

  static async processRefund(
    event_id: string,
    booking_id: string,
    user: any,
    action: 'approve' | 'reject',
    reason?: string
  ) {
    const event = await prisma.communityEvent.findUnique({ where: { event_id } });
    if (!event) throw httpError(404, 'Event not found');

    if (event.host_id !== user.user_id && user.role !== 'admin') {
      throw httpError(403, 'Unauthorized: Only event host or admin can manage refunds');
    }

    const booking = await prisma.eventBooking.findUnique({ where: { booking_id } });
    if (!booking || booking.event_id !== event_id) throw httpError(404, 'Booking not found');

    const { EventRefundService } = await import('./event-refund.service.js');
    if (action === 'approve') {
      const refund = await EventRefundService.approve(booking_id, reason || booking.refund_reason || 'Refund approved by host', event_id);

      const { EventsService } = await import('../events/events.service.js');
      await EventsService.broadcastEventUpdate(event_id).catch(() => { });

      return {
        success: true,
        booking_id,
        status: refund.status,
        refund_id: refund.refundId,
        message: refund.status === 'refunded' ? 'Refund approved and processed' : 'Refund submitted to gateway and pending settlement',
      };
    } else {
      await EventRefundService.reject(booking_id, reason || 'Refund rejected by host', event_id);

      return { success: true, booking_id, status: 'rejected', message: 'Refund request rejected' };
    }
  }
}
