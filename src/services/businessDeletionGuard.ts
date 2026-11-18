import { prisma } from '../shared/database/prisma.client.js';
import { httpError } from '../utils/httpError.js';

/**
 * Bug B17: deleting a host/agency profile cascades to its tours, departures and
 * payout records, and orphans paid customers' bookings. A business that has
 * ever taken a booking or has payout history can only be suspended or blocked,
 * never deleted. Only empty applications (no trading history) may be deleted.
 */
export async function assertBusinessHasNoTradingHistory(hostId: string, ownerUserId: string | null): Promise<void> {
  const [tourBookings, payouts, eventBookings] = await Promise.all([
    prisma.bookingItem.count({ where: { departure: { tour: { host_id: hostId } } } }),
    prisma.payout.count({ where: { host_id: hostId } }),
    ownerUserId
      ? prisma.eventBooking.count({ where: { event: { host_id: ownerUserId } } })
      : Promise.resolve(0),
  ]);

  if (tourBookings + payouts + eventBookings > 0) {
    throw httpError(
      409,
      `This business has ${tourBookings} tour booking(s), ${eventBookings} event booking(s) and ${payouts} payout record(s). ` +
        'Businesses with bookings or payouts cannot be deleted — suspend or block it instead so customer and payment records are kept.'
    );
  }
}
