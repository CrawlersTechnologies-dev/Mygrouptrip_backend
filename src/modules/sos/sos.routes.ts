import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import * as controller from './sos.controller.js';

export async function sosRoutes(app: FastifyInstance): Promise<void> {
  app.post('/:trip_id/sos', { preHandler: authGuard }, controller.triggerSosHandler);
  app.get('/:trip_id/sos', { preHandler: authGuard }, controller.listSosHandler);
  app.post('/:trip_id/sos/:sos_id/resolve', { preHandler: authGuard }, controller.resolveSosHandler);
  app.post('/:trip_id/sos/places', { preHandler: authGuard }, controller.nearbyEmergencyPlacesHandler);
}
