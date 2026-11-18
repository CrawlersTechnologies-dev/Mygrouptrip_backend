import crypto from 'crypto';

export function sha256(data: string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function hmacSha256(data: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

export function generateQrHashPayload(bookingId: string, eventId: string, userId: string): string {
  const rawHash = sha256(`${bookingId}:${eventId}:${userId}:${Date.now()}`);
  return `MGT-TICKET-PASS:${rawHash.substring(0, 24).toUpperCase()}`;
}
