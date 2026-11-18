import { prisma } from '../../shared/database/prisma.client.js';
import type { Notification } from '@prisma/client';
import { genNotifId } from '../../utils/ids.js';

export async function createNotification(
  recipient_user_id: string,
  trip_id: string | null,
  kind: string,
  message: string,
): Promise<Notification> {
  return prisma.notification.create({
    data: {
      notif_id: genNotifId(),
      recipient_user_id,
      trip_id,
      kind,
      message,
      read: false,
    },
  });
}

export async function findUserNotifications(recipient_user_id: string, limit = 50): Promise<Notification[]> {
  return prisma.notification.findMany({
    where: { recipient_user_id },
    orderBy: { created_at: 'desc' },
    take: limit,
  });
}

export async function countUnreadNotifications(recipient_user_id: string): Promise<number> {
  return prisma.notification.count({
    where: { recipient_user_id, read: false },
  });
}

export async function markNotificationAsRead(notif_id: string, recipient_user_id: string): Promise<void> {
  await prisma.notification.updateMany({
    where: { notif_id, recipient_user_id },
    data: { read: true },
  });
}

export async function markAllNotificationsAsRead(recipient_user_id: string): Promise<void> {
  await prisma.notification.updateMany({
    where: { recipient_user_id, read: false },
    data: { read: true },
  });
}
