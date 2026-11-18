import { QrService } from './qr.service.js';
import { TicketValidator } from './ticket-validator.js';

export class TicketsService {
  static generateQrHash(bookingId: string, eventId: string, userId: string): string {
    return QrService.generatePassHash(bookingId, eventId, userId);
  }

  static getQrImageUrl(qrHash: string): string {
    return QrService.getPassImageUrl(qrHash);
  }

  static async checkInAttendee(eventId: string, qrCodeHash: string, hostUserId: string) {
    return TicketValidator.checkInAttendee(eventId, qrCodeHash, hostUserId);
  }
}
