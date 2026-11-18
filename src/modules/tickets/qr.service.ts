import { TicketCryptoService } from './tickets.crypto.js';
import { QrGenerator } from './qr-generator.js';

export class QrService {
  static generatePassHash(bookingId: string, eventId: string, userId: string): string {
    return TicketCryptoService.createQrCodeHash(bookingId, eventId, userId);
  }

  static getPassImageUrl(qrHash: string): string {
    return QrGenerator.getQrImageUrl(qrHash);
  }
}
