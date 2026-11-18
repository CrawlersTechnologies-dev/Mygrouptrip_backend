import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../shared/errors/http-error.js';

export class TicketValidator {
  static async checkInAttendee(eventId: string, qrCodeHash: string, hostUserId: string) {
    const event = await prisma.communityEvent.findUnique({ where: { event_id: eventId } });
    if (!event) throw httpError(404, 'Event not found');
    if (event.host_id !== hostUserId) throw httpError(403, 'Only event hosts can check-in attendees');

    const booking = await prisma.eventBooking.findFirst({
      where: {
        event_id: eventId,
        qr_code_hash: qrCodeHash.trim(),
        status: { in: ['confirmed', 'checked_in'] },
      },
      include: { ticket_type: true, user: true },
    });

    if (!booking) {
      throw httpError(404, 'Invalid, unpaid, or unconfirmed ticket QR code');
    }

    if (booking.checked_in) {
      return {
        already_checked_in: true,
        message: 'Attendee was already checked-in',
        checked_in_at: booking.checked_in_at,
        booking,
      };
    }

    const updated = await prisma.eventBooking.update({
      where: { booking_id: booking.booking_id },
      data: {
        checked_in: true,
        checked_in_at: new Date(),
        status: 'checked_in',
      },
      include: { ticket_type: true, user: true },
    });

    return {
      already_checked_in: false,
      message: 'Attendee check-in successful! Pass validated 🎉',
      checked_in_at: updated.checked_in_at,
      booking: updated,
    };
  }
}
