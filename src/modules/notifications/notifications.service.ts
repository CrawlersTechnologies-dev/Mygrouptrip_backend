import { notifManager } from '../../websocket/manager.js';
import * as repo from './notifications.repository.js';
import { sendBookingConfirmationEmail } from './email.service.js';
import { NotificationQueueService } from './queue.service.js';
import type { BookingConfirmationEmailParams, NotificationPayload } from './notifications.types.js';

/**
 * Persist a notification for a user + real-time push over the /api/ws/notifications channel.
 * Never throws; websocket errors are silently swallowed so notification
 * creation is always durable.
 */
export async function addNotification(
  recipient_user_id: string,
  trip_id: string | null,
  kind: string,
  message: string,
): Promise<void> {
  const doc = await repo.createNotification(recipient_user_id, trip_id, kind, message);

  try {
    await notifManager.sendToUser(recipient_user_id, {
      type: 'notification',
      data: {
        notif_id: doc.notif_id,
        recipient_user_id: doc.recipient_user_id,
        trip_id: doc.trip_id,
        kind: doc.kind,
        message: doc.message,
        read: doc.read,
        created_at: doc.created_at.toISOString(),
      },
    });
  } catch {
    /* silent websocket fallback */
  }
}

export async function getUserNotifications(recipient_user_id: string): Promise<NotificationPayload[]> {
  const rows = await repo.findUserNotifications(recipient_user_id, 50);
  return rows.map((r) => ({
    notif_id: r.notif_id,
    recipient_user_id: r.recipient_user_id,
    trip_id: r.trip_id,
    kind: r.kind,
    message: r.message,
    read: r.read,
    created_at: r.created_at.toISOString(),
  }));
}

export async function getUnreadCount(recipient_user_id: string): Promise<{ count: number }> {
  const count = await repo.countUnreadNotifications(recipient_user_id);
  return { count };
}

export async function markAsRead(notif_id: string, recipient_user_id: string): Promise<{ ok: true }> {
  await repo.markNotificationAsRead(notif_id, recipient_user_id);
  return { ok: true };
}

export async function markAllAsRead(recipient_user_id: string): Promise<{ ok: true }> {
  await repo.markAllNotificationsAsRead(recipient_user_id);
  return { ok: true };
}

/**
 * Class wrapper for booking email notification dispatches
 */
export class NotificationService {
  static notifyBookingConfirmation(params: BookingConfirmationEmailParams): void {
    NotificationQueueService.enqueueTask(async () => {
      await sendBookingConfirmationEmail(params);
    });
  }
}
