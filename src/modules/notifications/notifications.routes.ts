import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import * as controller from './notifications.controller.js';

export async function notificationsRoutes(app: FastifyInstance): Promise<void> {
  app.get('', { preHandler: authGuard }, controller.listNotificationsHandler);
  app.get('/unread-count', { preHandler: authGuard }, controller.getUnreadCountHandler);
  app.post('/:notif_id/read', { preHandler: authGuard }, controller.markReadHandler);
  app.post('/read-all', { preHandler: authGuard }, controller.markAllReadHandler);
}
