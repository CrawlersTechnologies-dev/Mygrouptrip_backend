/** Read-only reconciliation: npx tsx scripts/audit-departure-inventory.ts <departure_id> */
import { prisma } from '../src/shared/database/prisma.client.js';
import { readDepartureInventory } from '../src/modules/tours/seat-inventory.js';
import { BOOKING_STATUSES as B, PAYMENT_STATUSES as P } from '../src/utils/roles.js';

const departureId = process.argv[2]?.trim();
if (!departureId) throw new Error('Provide a departure ID. This command only reads inventory.');
try {
  const report = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const inventory = await readDepartureInventory(tx, departureId);
      if (!inventory) throw new Error('Departure not found.');
      const committed = await tx.bookingItem.aggregate({
        where: {
          departure_id: departureId,
          booking: {
            OR: [
              { status: { in: [B.CONFIRMED, B.CONFIRMED.toLowerCase(), P.PAID, P.PAID.toLowerCase()] } },
              // Existing offline/manual reservations consume inventory even before payment collection.
              {
                status: { in: [B.PENDING_PAYMENT, B.PENDING_PAYMENT.toLowerCase()] },
                provider_order_id: null,
                seat_hold_id: null,
              },
            ],
          },
        },
        _sum: { quantity: true },
      });
      const bookingSeats = committed._sum.quantity ?? 0;
      return {
        departure_id: departureId,
        capacity: inventory.total_seats,
        inventory_booked_seats: inventory.booked_seats,
        committed_booking_seats: bookingSeats,
        held_seats: inventory.held_seats,
        available_seats: inventory.available_seats,
        status: inventory.status,
        availability_status: inventory.availability_status,
        booked_counter_matches: inventory.booked_seats === bookingSeats,
        capacity_valid: inventory.booked_seats + inventory.held_seats <= inventory.total_seats,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.booked_counter_matches || !report.capacity_valid) process.exitCode = 2;
} finally {
  await prisma.$disconnect();
}
