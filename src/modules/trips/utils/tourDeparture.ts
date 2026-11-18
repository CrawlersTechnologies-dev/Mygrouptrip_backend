import { env } from '../../../config/env.js';
import { isOperableHostStatus } from '../../../utils/roles.js';

interface DepartureLike {
  total_seats?: number | null;
  booked_seats?: number | null;
  held_seats?: number | null;
  available_seats?: number | null;
  availability_status?: string;
  status?: string | null;
  price_paise?: bigint | number | string | null;
}

interface TourLike {
  total_seats?: number | null;
  base_price?: unknown;
  host?: { status?: string | null } | null;
}

interface Options {
  isCompleted: boolean;
  onlineBookingFlag?: boolean;
}

/** Price (INR) of the departure shown to the user, falling back to the tour's base price. */
export function departurePriceInr(tour: TourLike, dep: DepartureLike | null | undefined): number {
  if (dep?.price_paise != null) return Number(dep.price_paise) / 100;
  return Number(tour.base_price || 0);
}

/**
 * "From" price for discovery: lowest price among OPEN departures starting on or after
 * `from`, else the tour's base price, else null so clients hide the price.
 */
export function startingPriceInr(
  tour: TourLike,
  departures: Array<DepartureLike & { start_date?: Date | string | null }> | null | undefined,
  from: Date,
): number | null {
  const prices = (departures || [])
    .filter((d) => String(d.status || '').toUpperCase() === 'OPEN')
    .filter((d) => d.start_date != null && new Date(d.start_date).getTime() >= from.getTime())
    .map((d) => (d.price_paise != null ? Number(d.price_paise) / 100 : 0))
    .filter((p) => Number.isFinite(p) && p > 0);
  if (prices.length > 0) return Math.min(...prices);
  const base = Number(tour.base_price || 0);
  return Number.isFinite(base) && base > 0 ? base : null;
}

/**
 * Seat inventory, verification and booking availability for a tour's next departure.
 * Values come from the departure row; nothing is invented when data is missing.
 */
export function tourDepartureFields(tour: TourLike, dep: DepartureLike | null | undefined, opts: Options) {
  const capacity = Number(dep?.total_seats ?? tour.total_seats ?? 0);
  const totalSeats = capacity > 0 ? capacity : null;
  const booked = dep ? Math.max(0, Number(dep.booked_seats || 0)) : 0;
  const available = totalSeats != null ? Math.max(0, totalSeats - booked - (dep?.held_seats ?? 0)) : null;
  const isFull = Boolean(dep) && (
    String(dep?.status || '').toUpperCase() === 'SOLD_OUT' || (totalSeats != null && booked >= totalSeats)
  );
  const agencyVerified = isOperableHostStatus(tour.host?.status);
  const flag = opts.onlineBookingFlag ?? env.PACKAGE_ONLINE_BOOKING_ENABLED;

  return {
    total_seats: totalSeats,
    seat_capacity: totalSeats,
    max_members: totalSeats,
    available_seats: opts.isCompleted ? 0 : available,
    held_seats: dep?.held_seats ?? 0,
    availability_status: dep?.availability_status ?? dep?.status,
    member_count: booked,
    booked_seats: booked,
    booked_quantity: booked,
    booked_count: booked,
    is_full: isFull,
    agency_verified: agencyVerified,
    online_booking_enabled: flag && agencyVerified && Boolean(dep) && !opts.isCompleted && !isFull && String(dep?.status).toUpperCase() === 'OPEN',
  };
}
