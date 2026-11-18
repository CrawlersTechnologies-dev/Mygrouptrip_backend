import { BOOKING_STATUS, PAYMENT_STATUS } from '../../shared/constants/status.constants.js';

export class BookingStatusNormalizer {
  static isConfirmed(status: string, paymentStatus: string): boolean {
    const s = (status || '').toLowerCase();
    const p = (paymentStatus || '').toLowerCase();
    return s === 'confirmed' || s === 'checked_in' || p === 'completed';
  }

  static isFailedOrExpired(status: string, paymentStatus: string): boolean {
    const s = (status || '').toLowerCase();
    const p = (paymentStatus || '').toLowerCase();
    return s === 'failed' || s === 'cancelled' || s === 'rejected' || s === 'expired' || p === 'failed' || p === 'expired';
  }

  static normalize(status: string, paymentStatus: string): 'confirmed' | 'failed' | 'processing' {
    if (this.isConfirmed(status, paymentStatus)) return 'confirmed';
    if (this.isFailedOrExpired(status, paymentStatus)) return 'failed';
    return 'processing';
  }
}
