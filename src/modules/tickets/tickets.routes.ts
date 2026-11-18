import { FastifyInstance, FastifyRequest } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import { AgencyBookingService } from '../agency/agency-booking.service.js';

export async function ticketsRoutes(app: FastifyInstance) {
  // Check in ticket pass
  app.patch('/:ticketId/check-in', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { ticketId } = request.params as { ticketId: string };
    const { checked_in } = (request.body as { checked_in?: boolean }) || {};
    return AgencyBookingService.toggleTicketCheckIn(user.user_id, ticketId, checked_in !== false);
  });
}
