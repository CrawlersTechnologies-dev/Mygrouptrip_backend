import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import * as controller from './chat.controller.js';

export async function chatRoutes(app: FastifyInstance): Promise<void> {
  app.post('/trips/:trip_id/chat', { preHandler: authGuard }, controller.sendMessageHandler);
  app.get('/trips/:trip_id/chat', { preHandler: authGuard }, controller.listMessagesHandler);
  app.put('/trips/:trip_id/chat/:msg_id', { preHandler: authGuard }, controller.editMessageHandler);
  app.delete('/trips/:trip_id/chat/:msg_id', { preHandler: authGuard }, controller.deleteMessageHandler);
}
