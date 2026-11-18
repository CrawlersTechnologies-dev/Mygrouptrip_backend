import { generateQrHashPayload, sha256 } from '../../shared/utils/crypto.util.js';

export class TicketCryptoService {
  static createQrCodeHash(bookingId: string, eventId: string, userId: string): string {
    return generateQrHashPayload(bookingId, eventId, userId);
  }

  static verifyQrCodeHash(hash: string): boolean {
    return typeof hash === 'string' && hash.startsWith('MGT-TICKET-PASS:');
  }
}
