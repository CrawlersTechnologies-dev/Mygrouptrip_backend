import { FastifyRequest } from 'fastify';
import { BookingsService } from './bookings.service.js';
import { requireUser } from '../../middleware/auth.js';
import { z } from 'zod';
import { httpError } from '../../utils/httpError.js';

const HostRefundDecisionIn = z.object({
  action: z.enum(['approve', 'reject']),
  reason: z.string().trim().max(2000).optional(),
});

export class BookingsController {
  static async getMyBookings(request: FastifyRequest) {
    const user = requireUser(request);
    return BookingsService.getUserBookings(user.user_id);
  }

  static async cancelBooking(request: FastifyRequest) {
    const { booking_id } = request.params as { booking_id: string };
    const user = requireUser(request);
    return BookingsService.cancelPendingBooking(booking_id, user.user_id);
  }

  static async processRefund(request: FastifyRequest) {
    const { event_id, booking_id } = request.params as { event_id: string; booking_id: string };
    // B20: approve must be explicit; a missing or mistyped action used to approve.
    const parsed = HostRefundDecisionIn.safeParse(request.body ?? {});
    if (!parsed.success) throw httpError(400, 'Choose "approve" or "reject" for this refund.');
    const { action, reason } = parsed.data;
    const user = requireUser(request);
    return BookingsService.processRefund(event_id, booking_id, user, action, reason);
  }
}
