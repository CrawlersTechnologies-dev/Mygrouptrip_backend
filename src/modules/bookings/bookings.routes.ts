import { FastifyInstance } from 'fastify';
import { BookingsController } from './bookings.controller.js';
import { authGuard } from '../../middleware/auth.js';

export async function bookingsRoutes(app: FastifyInstance) {
  app.get('/events/my-bookings', { preHandler: authGuard }, BookingsController.getMyBookings);
  app.post('/events/bookings/:booking_id/cancel', { preHandler: authGuard }, BookingsController.cancelBooking);
  app.post('/events/:event_id/bookings/:booking_id/refund', { preHandler: authGuard }, BookingsController.processRefund);
}
