import { FastifyInstance, FastifyRequest } from 'fastify';
import { EventsController } from './events.controller.js';
import { EventsService } from './events.service.js';
import { PlatformSettingsService } from '../admin/platformSettings.service.js';
import { authGuard, optionalAuth, requireUser } from '../../middleware/auth.js';

export async function eventsRoutes(app: FastifyInstance) {
  app.get('/events/explore', { preHandler: optionalAuth }, EventsController.exploreEvents);
  app.get('/events/platform-rules', { preHandler: optionalAuth }, async () => {
    return PlatformSettingsService.getPlatformRules();
  });
  app.get('/events/hosts/:host_id/public-profile', { preHandler: optionalAuth }, async (request: FastifyRequest) => {
    const { host_id } = request.params as { host_id: string };
    return EventsService.getPublicHostProfile(host_id);
  });
  app.get('/events/:event_id', { preHandler: optionalAuth }, EventsController.getEventDetails);
  app.post('/events', { preHandler: authGuard }, EventsController.createEvent);
  app.put('/events/:event_id', { preHandler: authGuard }, EventsController.updateEvent);
  app.delete('/events/:event_id', { preHandler: authGuard }, EventsController.deleteEvent);
  app.post('/events/:event_id/create-publish-order', { preHandler: authGuard }, EventsController.createPublishOrder);
  app.post('/events/:event_id/verify-publish-payment', { preHandler: authGuard }, EventsController.verifyPublishPayment);
  app.post('/events/:event_id/duplicate', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { event_id } = request.params as { event_id: string };
    const user = requireUser(request);
    return EventsService.duplicateEvent(event_id, user);
  });
  app.post('/events/:event_id/check-in', { preHandler: authGuard }, EventsController.checkInAttendee);
  app.post('/events/:event_id/announcements', { preHandler: authGuard }, EventsController.postAnnouncement);
  app.post('/events/:event_id/reviews', { preHandler: authGuard }, EventsController.postReview);

  // Host & Organizer Backoffice Event Management Endpoints
  app.get('/events/mine', { preHandler: authGuard }, EventsController.getMyEvents);
  app.get('/events/host/my-events', { preHandler: authGuard }, EventsController.getMyEvents);
  app.get('/events/settlements', { preHandler: authGuard }, EventsController.getHostSettlements);
  app.get('/events/attendees', { preHandler: authGuard }, EventsController.getHostAttendees);
  app.get('/events/:event_id/attendees', { preHandler: authGuard }, EventsController.getHostAttendees);
  app.get('/events/:event_id/analytics', { preHandler: authGuard }, EventsController.getEventAnalytics);
  app.get('/events/:event_id/settlement', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { event_id } = request.params as { event_id: string };
    const { HostsService } = await import('../hosts/hosts.service.js');
    return HostsService.getSettlementDetails(event_id, user.user_id);
  });
}

