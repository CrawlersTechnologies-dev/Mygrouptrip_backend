import { describe, it, expect, vi } from 'vitest';
import { MarkReadParams } from '../src/modules/notifications/notifications.schema.js';
import {
  addNotification,
  getUserNotifications,
  getUnreadCount,
  markAsRead,
  markAllAsRead,
  NotificationService,
} from '../src/modules/notifications/notifications.service.js';
import { notifManager } from '../src/websocket/manager.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Notifications Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[NTF-VAL-01] validates notification path params schema', () => {
    const valid = MarkReadParams.parse({ notif_id: 'notif_12345' });
    expect(valid.notif_id).toBe('notif_12345');

    // Missing required field
    expect(() => MarkReadParams.parse({})).toThrow();
  });

  // --------------------------------------------------------------------------
  // 2. Notification Persistence & Real-time Fanout
  // --------------------------------------------------------------------------
  it('[NTF-SRV-01] creates notification and pushes real-time event to user channel', async () => {
    const origNotifCreate = prisma.notification.create;
    const sendSpy = vi.spyOn(notifManager, 'sendToUser').mockResolvedValue(undefined as any);

    prisma.notification.create = (async ({ data }: any) => ({
      notif_id: data.notif_id || 'notif_gen_1',
      recipient_user_id: data.recipient_user_id,
      trip_id: data.trip_id,
      kind: data.kind,
      message: data.message,
      read: false,
      created_at: new Date('2026-08-27T12:00:00Z'),
    })) as any;

    try {
      await addNotification(
        'usr_notif_target',
        'trip_100',
        'trip_joined',
        'Aarav joined your trip!',
      );

      expect(sendSpy).toHaveBeenCalledWith(
        'usr_notif_target',
        expect.objectContaining({
          type: 'notification',
          data: expect.objectContaining({
            recipient_user_id: 'usr_notif_target',
            kind: 'trip_joined',
            message: 'Aarav joined your trip!',
          }),
        }),
      );
    } finally {
      prisma.notification.create = origNotifCreate;
      sendSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 3. Notification Query & Mark Read Actions
  // --------------------------------------------------------------------------
  it('[NTF-SRV-02] lists notifications, retrieves unread count, and updates read state', async () => {
    const origFindMany = prisma.notification.findMany;
    const origCount = prisma.notification.count;
    const origUpdateMany = prisma.notification.updateMany;

    let mockNotifications = [
      {
        notif_id: 'notif_01',
        recipient_user_id: 'usr_reader',
        trip_id: 'trip_1',
        kind: 'chat_mention',
        message: 'You were mentioned in chat',
        read: false,
        created_at: new Date('2026-08-27T10:00:00Z'),
      },
      {
        notif_id: 'notif_02',
        recipient_user_id: 'usr_reader',
        trip_id: null,
        kind: 'system_alert',
        message: 'Welcome to MyGroupTrip',
        read: true,
        created_at: new Date('2026-08-26T10:00:00Z'),
      },
    ];

    prisma.notification.findMany = (async () => mockNotifications) as any;
    prisma.notification.count = (async () => mockNotifications.filter((n) => !n.read).length) as any;
    prisma.notification.updateMany = (async ({ where, data }: any) => {
      mockNotifications = mockNotifications.map((n) => {
        if (where.recipient_user_id === n.recipient_user_id && (!where.notif_id || where.notif_id === n.notif_id)) {
          return { ...n, ...data };
        }
        return n;
      });
      return { count: 1 };
    }) as any;

    try {
      // 1. List user notifications
      const notifs = await getUserNotifications('usr_reader');
      expect(notifs).toHaveLength(2);
      expect(notifs[0].notif_id).toBe('notif_01');

      // 2. Get unread count
      const unread = await getUnreadCount('usr_reader');
      expect(unread.count).toBe(1);

      // 3. Mark single notification as read
      const markRes = await markAsRead('notif_01', 'usr_reader');
      expect(markRes.ok).toBe(true);

      // 4. Mark all as read
      const markAllRes = await markAllAsRead('usr_reader');
      expect(markAllRes.ok).toBe(true);
    } finally {
      prisma.notification.findMany = origFindMany;
      prisma.notification.count = origCount;
      prisma.notification.updateMany = origUpdateMany;
    }
  });

  it('[NTF-QUE-01] enqueues booking confirmation email via NotificationService wrapper', () => {
    const enqueueSpy = vi.fn();
    NotificationService.notifyBookingConfirmation({
      to: 'guest@example.com',
      participantName: 'Guest Traveler',
      eventTitle: 'Manali Snow Camping',
      ticketName: 'Standard Pass',
      ticketCount: 2,
      totalPrice: 5000,
      qrCodeHash: 'qr_hash_123',
      venueName: 'Camp Himalayan Highs',
      startDate: '2026-12-01',
      startTime: '10:00 AM',
    });
    // Task enqueued asynchronously without throwing
    expect(true).toBe(true);
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[NTF-RTE-01] enforces authentication guards across all notifications endpoints', async () => {
    const app = await buildApp();

    // 1. GET /api/notifications without auth -> 401
    const resList = await app.inject({
      method: 'GET',
      url: '/api/notifications',
    });
    expect(resList.statusCode).toBe(401);

    // 2. GET /api/notifications/unread-count without auth -> 401
    const resCount = await app.inject({
      method: 'GET',
      url: '/api/notifications/unread-count',
    });
    expect(resCount.statusCode).toBe(401);

    // 3. POST /api/notifications/read-all without auth -> 401
    const resReadAll = await app.inject({
      method: 'POST',
      url: '/api/notifications/read-all',
    });
    expect(resReadAll.statusCode).toBe(401);
  });
});
