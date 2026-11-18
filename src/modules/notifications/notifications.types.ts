import type { Notification } from '@prisma/client';

export interface NotificationPayload {
  notif_id: string;
  recipient_user_id: string;
  trip_id: string | null;
  kind: string;
  message: string;
  read: boolean;
  created_at: string;
}

export interface BookingConfirmationEmailParams {
  to: string;
  participantName: string;
  eventTitle: string;
  ticketName: string;
  ticketCount: number;
  totalPrice: number;
  qrCodeHash: string;
  venueName: string;
  startDate: string;
  startTime: string;
}
