import type { Prisma } from '@prisma/client';
import {
  AVAILABILITY_STATES,
  DEPARTURE_STATUSES as D,
  normalizeRole,
  BOOKING_STATUSES,
} from '../../utils/roles.js';
export async function protectedHoldIds(db: any, departureId?: string | string[]): Promise<string[]> {
  const rows = await db.booking.findMany({
    where: {
      status: { equals: BOOKING_STATUSES.PENDING_PAYMENT, mode: 'insensitive' },
      seat_hold_id: { not: null },
      ...(departureId
        ? {
            items: { some: { departure_id: Array.isArray(departureId) ? { in: departureId } : departureId } },
          }
        : {}),
    },
    select: { seat_hold_id: true },
  });
  return rows.map((row: any) => row.seat_hold_id).filter(Boolean);
}
export function bookableHoldWhere(departureId: string, protectedIds: string[], now = new Date()) {
  return { departure_id: departureId, OR: [{ expires_at: { gt: now } }, { hold_id: { in: protectedIds } }] };
}

/** SOLD_OUT is the existing inventory-derived FULL state; administrative states win. */
export function departureAvailability(
  departure: { status: string; total_seats: number; booked_seats: number },
  heldSeats: number,
) {
  const availableSeats = Math.max(0, departure.total_seats - departure.booked_seats - heldSeats);
  const storedStatus = normalizeRole(departure.status);
  const inventoryManaged = storedStatus === D.OPEN || storedStatus === D.SOLD_OUT;
  const status = inventoryManaged ? (availableSeats === 0 ? D.SOLD_OUT : D.OPEN) : storedStatus;
  return {
    status,
    availability_status:
      inventoryManaged && availableSeats === 0 && departure.booked_seats < departure.total_seats
        ? AVAILABILITY_STATES.TEMPORARILY_HELD
        : status,
    held_seats: heldSeats,
    available_seats: availableSeats,
  };
}

export const SEATS_UNAVAILABLE_MESSAGE =
  'Sorry, these seats are no longer available. Please select another departure.';

/** Read all inventory components in one consistent database snapshot. */
export async function readDepartureInventory(db: any, departureId: string) {
  const departure = await db.departure.findUnique({ where: { departure_id: departureId } });
  if (!departure) return null;
  const ids = await protectedHoldIds(db, departureId);
  const holds = await db.seatHold.aggregate({
    where: bookableHoldWhere(departureId, ids),
    _sum: { seats_count: true },
  });
  return { ...departure, ...departureAvailability(departure, holds._sum.seats_count ?? 0) };
}

/** Batch overlay for cached/public cards. Read current rows and holds together. */
export async function overlayDepartureInventory<T extends { departure_id: string }>(
  departures: T[],
  transaction?: Prisma.TransactionClient,
) {
  if (!departures.length) return departures;
  const { prisma } = await import('../../shared/database/prisma.client.js');
  const read = async (tx: Prisma.TransactionClient) => {
    const ids = departures.map((d) => d.departure_id);
    const current = await tx.departure.findMany({ where: { departure_id: { in: ids } } });
    const protectedIds = await protectedHoldIds(tx, ids);
    const holds = await tx.seatHold.groupBy({
      by: ['departure_id'],
      where: {
        departure_id: { in: ids },
        OR: [{ expires_at: { gt: new Date() } }, { hold_id: { in: protectedIds } }],
      },
      _sum: { seats_count: true },
    });
    const rows = new Map(current.map((d) => [d.departure_id, d]));
    const held = new Map(holds.map((h) => [h.departure_id, h._sum.seats_count ?? 0]));
    return departures.flatMap((d) => {
      const row = rows.get(d.departure_id);
      return row ? [{ ...d, ...row, ...departureAvailability(row, held.get(row.departure_id) ?? 0) }] : [];
    });
  };
  return transaction ? read(transaction) : prisma.$transaction(read, { isolationLevel: 'RepeatableRead' });
}
