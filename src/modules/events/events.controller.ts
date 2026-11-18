import { FastifyRequest } from 'fastify';
import { EventsService } from './events.service.js';
import { TicketsService } from '../tickets/tickets.service.js';
import { requireUser, optionalAuth } from '../../middleware/auth.js';

export class EventsController {
  static async exploreEvents(request: FastifyRequest) {
    const query = request.query as any;
    return EventsService.exploreEvents({
      search: query.search,
      category: query.category,
      event_type: query.event_type,
      city: query.city,
      user_lat: query.user_lat ? parseFloat(query.user_lat) : undefined,
      user_lng: query.user_lng ? parseFloat(query.user_lng) : undefined,
      sort_by: query.sort_by,
      user_id: request.user?.user_id,
    });
  }

  static async getEventDetails(request: FastifyRequest) {
    const { event_id } = request.params as { event_id: string };
    return EventsService.getEventDetails(event_id, request.user?.user_id);
  }

  static async createEvent(request: FastifyRequest) {
    const user = requireUser(request);
    return EventsService.createNewEvent(request.body, user);
  }

  static async updateEvent(request: FastifyRequest) {
    const { event_id } = request.params as { event_id: string };
    const user = requireUser(request);
    return EventsService.updateEvent(event_id, request.body, user);
  }

  static async deleteEvent(request: FastifyRequest) {
    const { event_id } = request.params as { event_id: string };
    const user = requireUser(request);
    return EventsService.deleteEvent(event_id, user);
  }

  static async createPublishOrder(request: FastifyRequest) {
    const { event_id } = request.params as { event_id: string };
    const user = requireUser(request);
    return EventsService.createPublishOrder(event_id, user);
  }

  static async verifyPublishPayment(request: FastifyRequest) {
    const { event_id } = request.params as { event_id: string };
    const user = requireUser(request);
    return EventsService.verifyPublishPayment(event_id, user, request.body);
  }

  static async checkInAttendee(request: FastifyRequest) {
    const { event_id } = request.params as { event_id: string };
    const { qr_code_hash } = request.body as { qr_code_hash: string };
    const user = requireUser(request);
    return TicketsService.checkInAttendee(event_id, qr_code_hash, user.user_id);
  }

  static async postAnnouncement(request: FastifyRequest) {
    const { event_id } = request.params as { event_id: string };
    const body = request.body as { title: string; content: string };
    const user = requireUser(request);
    return EventsService.postAnnouncement(event_id, user.user_id, body.title, body.content);
  }

  static async postReview(request: FastifyRequest) {
    const { event_id } = request.params as { event_id: string };
    const body = request.body as { rating: number; comment: string };
    const user = requireUser(request);
    return EventsService.postReview(event_id, body.rating, body.comment, user);
  }

  static async getMyEvents(request: FastifyRequest) {
    const user = requireUser(request);
    return EventsService.getEventsByHost(user.user_id);
  }

  static async getHostSettlements(request: FastifyRequest) {
    const user = requireUser(request);
    return EventsService.getHostEventSettlements(user.user_id);
  }

  static async getHostAttendees(request: FastifyRequest) {
    const user = requireUser(request);
    const { event_id } = (request.params as { event_id?: string }) || {};
    return EventsService.getHostEventAttendees(user.user_id, event_id);
  }

  static async getEventAnalytics(request: FastifyRequest) {
    const user = requireUser(request);
    const { event_id } = request.params as { event_id: string };
    return EventsService.getEventAnalytics(event_id, user.user_id);
  }
}

