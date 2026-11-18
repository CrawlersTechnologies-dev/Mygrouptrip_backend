import { FastifyInstance, FastifyRequest } from 'fastify';
import { GuidesService } from './guides.service.js';
import { authGuard, optionalAuth, requireUser } from '../../middleware/auth.js';

export async function guidesRoutes(app: FastifyInstance) {
  // Current user's guide profile
  app.get('/me', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return GuidesService.getMyGuideProfile(user.user_id);
  });

  // Update guide profile
  app.put('/me', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return GuidesService.updateMyGuideProfile(user.user_id, request.body as any);
  });

  // Current guide's trip assignments
  app.get('/assignments/my', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return GuidesService.getMyAssignments(user.user_id);
  });

  // Public guide profile
  app.get('/:guideId', { preHandler: optionalAuth }, async (request: FastifyRequest) => {
    const { guideId } = request.params as { guideId: string };
    return GuidesService.getPublicGuideProfile(guideId);
  });

  // Assign a guide to a trip / departure
  app.post('/trips/:tripId/assign', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { tripId } = request.params as { tripId: string };
    const { guide_user_id, role_note } = request.body as { guide_user_id: string; role_note?: string };
    return GuidesService.assignGuideToTrip(tripId, guide_user_id, user.user_id, role_note);
  });

  // Unassign guide from trip
  app.delete('/trips/:tripId/guides/:guideId', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { tripId, guideId } = request.params as { tripId: string; guideId: string };
    return GuidesService.removeGuideFromTrip(tripId, guideId, user.user_id);
  });
}
