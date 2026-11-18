import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import * as controller from './convoy.controller.js';

export async function convoyRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:trip_id/convoy', { preHandler: authGuard }, controller.convoySummaryHandler);
  app.post('/:trip_id/convoy/start', { preHandler: authGuard }, controller.startConvoyHandler);
  app.post('/:trip_id/convoy/stop', { preHandler: authGuard }, controller.stopConvoyHandler);
  app.patch('/:trip_id/convoy/order', { preHandler: authGuard }, controller.updateOrderHandler);
  app.post('/:trip_id/convoy/order', { preHandler: authGuard }, controller.updateOrderHandler);
  app.get('/:trip_id/convoy/events', { preHandler: authGuard }, controller.listEventsHandler);
}
