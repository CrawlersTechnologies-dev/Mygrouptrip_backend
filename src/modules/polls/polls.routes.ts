import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import * as controller from './polls.controller.js';

export async function pollsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:trip_id/polls', { preHandler: authGuard }, controller.listPollsHandler);
  app.post('/:trip_id/polls', { preHandler: authGuard }, controller.createPollHandler);
  app.get('/:trip_id/polls/:poll_id', { preHandler: authGuard }, controller.getPollHandler);
  app.post('/:trip_id/polls/:poll_id/vote', { preHandler: authGuard }, controller.voteHandler);
  app.post('/:trip_id/polls/:poll_id/close', { preHandler: authGuard }, controller.closePollHandler);
  app.delete('/:trip_id/polls/:poll_id', { preHandler: authGuard }, controller.deletePollHandler);
}
