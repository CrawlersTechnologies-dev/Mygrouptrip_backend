import { notifyDepartureInventory } from './inventory-notifications.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { assertUserCannotBookOwnBusinessInventory } from '../../shared/auth/rbac.service.js';
import { protectedHoldIds, bookableHoldWhere, SEATS_UNAVAILABLE_MESSAGE } from './seat-inventory.js';
import { DEPARTURE_STATUSES as D, TOUR_STATUSES as T, normalizeRole, isOperableHostStatus } from '../../utils/roles.js';

const HOLD_DURATION_MINUTES = 10;

export class SeatHoldService {
  /**
   * Atomic seat lock with concurrency and zero-overbooking protection.
   * Holds seats for 10 minutes.
   */
  static async acquireHold(departureId: string, userId: string, requestedSeats: number = 1, transaction?: any) {
    if (!Number.isSafeInteger(requestedSeats) || requestedSeats < 1 || requestedSeats > 20) {
      throw httpError(400, 'Requested seats must be an integer between 1 and 20');
    }

    // Concurrency isolation: Execute within transaction with row-level locking
    const acquire = async (tx: any) => {
      // 1. Acquire pessimistic lock on Departure row to serialize concurrent hold requests
      await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${departureId} FOR UPDATE`;

      const now = new Date();
      const expiresAt = new Date(now.getTime() + HOLD_DURATION_MINUTES * 60 * 1000);
      const protectedIds = await protectedHoldIds(tx, departureId);
      // 2. Clean up expired holds for this departure to ensure exact available seat math
      await tx.seatHold.deleteMany({
        where: {
          departure_id: departureId,
          expires_at: { lte: now },
          hold_id: { notIn: protectedIds },
        },
      });

      const departure = await tx.departure.findUnique({
        where: { departure_id: departureId },
        include: { tour: { include: { host: true } } },
      });

      if (!departure) {
        throw httpError(404, 'Departure not found');
      }

      // Authorization: Prevent booking of own business departure
      await assertUserCannotBookOwnBusinessInventory(userId, {
        hostId: departure.tour?.host_id,
        ownerUserId: departure.tour?.host?.user_id,
        resourceType: 'departure',
      });

      if (![D.OPEN, D.SOLD_OUT].includes(normalizeRole(departure.status) as any) || normalizeRole(departure.tour.status) !== T.PUBLISHED) {
        throw httpError(400, `Departure is not open for booking (current status: ${departure.status})`);
      }

      // Only admin-approved operators can be booked. Unapproved operators cannot
      // hold seats or accept bookings on commercial inventory.
      if (!isOperableHostStatus(departure.tour?.host?.status)) {
        throw httpError(
          400,
          'This operator is not yet approved. Bookings are unavailable until the business profile is verified.'
        );
      }

      if (new Date(departure.start_date) < now) {
        throw httpError(400, 'Cannot book a departure that has already started');
      }

      // 3. Sum remaining active unexpired holds
      const activeHolds = await tx.seatHold.aggregate({
        where: {
          ...bookableHoldWhere(departureId, protectedIds, now),
        },
        _sum: {
          seats_count: true,
        },
      });

      const currentlyHeld = activeHolds._sum.seats_count || 0;
      const totalAllocated = departure.booked_seats + currentlyHeld;
      const remainingCapacity = departure.total_seats - totalAllocated;

      if (remainingCapacity < requestedSeats) {
        throw httpError(
          409,
          `Only ${Math.max(0, remainingCapacity)} seat(s) currently available. Requested: ${requestedSeats}`
        );
      }

      // 4. Create new SeatHold
      const hold = await tx.seatHold.create({
        data: {
          departure_id: departureId,
          user_id: userId,
          seats_count: requestedSeats,
          expires_at: expiresAt,
        },
        include: {
          departure: {
            include: {
              tour: {
                select: {
                  title: true,
                  slug: true,
                  cover_image_url: true,
                },
              },
            },
          },
        },
      });

      return {
        ...hold,
        ttl_seconds: HOLD_DURATION_MINUTES * 60,
        departure: {
          ...hold.departure,
          price_paise: hold.departure.price_paise.toString(),
          price_inr: Number(hold.departure.price_paise) / 100,
        },
      };
    };
    if (transaction) return acquire(transaction);
    const result = await prisma.$transaction(acquire);
    await notifyDepartureInventory(departureId);
    return result;

  }

  /**
   * Release / cancel an active hold
   */
  static async releaseHold(holdId: string, userId: string) {
    const hold = await prisma.seatHold.findFirst({
      where: {
        hold_id: holdId,
        user_id: userId,
      },
    });

    if (!hold) {
      throw httpError(404, 'Seat hold not found or already released');
    }

    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${hold.departure_id} FOR UPDATE`;
      // Pending payment inventory must be released by gateway reconciliation, never by a client.
      if ((await protectedHoldIds(tx, hold.departure_id)).includes(holdId)) {
        throw httpError(409, 'Payment is pending for these seats. Please check My Bookings before releasing them.');
      }
      await tx.seatHold.deleteMany({ where: { hold_id: holdId, user_id: userId } });
    });

    await notifyDepartureInventory(hold.departure_id);
    return { success: true, message: 'Seat hold released successfully' };
  }

  /**
   * Get details of an active hold
   */
  static async getHold(holdId: string, userId: string) {
    const hold = await prisma.seatHold.findFirst({
      where: {
        hold_id: holdId,
        user_id: userId,
      },
      include: {
        departure: {
          include: {
            tour: true,
          },
        },
      },
    });

    if (!hold) {
      throw httpError(404, 'Hold not found');
    }

    const now = new Date();
    const isExpired = hold.expires_at <= now;
    const remainingSeconds = Math.max(0, Math.floor((hold.expires_at.getTime() - now.getTime()) / 1000));

    return {
      ...hold,
      is_expired: isExpired,
      remaining_seconds: remainingSeconds,
      departure: {
        ...hold.departure,
        price_paise: hold.departure.price_paise.toString(),
        price_inr: Number(hold.departure.price_paise) / 100,
      },
    };
  }

  /**
   * Purge expired holds (for background workers or cleanup hooks)
   */
  static async cleanupExpiredHolds() {
    const now = new Date();
    const expired = await prisma.seatHold.findMany({ where: { expires_at: { lte: now } }, select: { departure_id: true } });
    let count = 0;
    for (const departureId of [...new Set(expired.map(hold => hold.departure_id))]) {
      const released = await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${departureId} FOR UPDATE`;
        const protectedIds = await protectedHoldIds(tx, departureId);
        const result = await tx.seatHold.deleteMany({
          where: {
            departure_id: departureId, expires_at: { lte: now }, hold_id: { notIn: protectedIds },
          }
        });
        return result.count;
      });
      count += released;
      if (released) await notifyDepartureInventory(departureId);
    }
    return count;
  }
}
