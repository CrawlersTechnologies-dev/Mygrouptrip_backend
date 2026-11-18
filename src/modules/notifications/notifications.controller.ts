import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { MarkReadParams } from './notifications.schema.js';
import * as ns from './notifications.service.js';

export async function listNotificationsHandler(request: FastifyRequest) {
  const user = requireUser(request);
  return ns.getUserNotifications(user.user_id);
}

export async function getUnreadCountHandler(request: FastifyRequest) {
  const user = requireUser(request);
  return ns.getUnreadCount(user.user_id);
}

export async function markReadHandler(request: FastifyRequest) {
  const user = requireUser(request);
  const { notif_id } = MarkReadParams.parse(request.params);
  return ns.markAsRead(notif_id, user.user_id);
}

export async function markAllReadHandler(request: FastifyRequest) {
  const user = requireUser(request);
  return ns.markAllAsRead(user.user_id);
}
