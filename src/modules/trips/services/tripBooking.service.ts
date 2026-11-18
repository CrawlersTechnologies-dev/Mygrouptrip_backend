import { prisma } from '../../../shared/database/prisma.client.js';

export type BookingCloseReason =
  | 'AGENCY_CLOSED'
  | 'CAPACITY_REACHED'
  | 'BOOKING_DEADLINE'
  | 'DEPARTURE_STARTED'
  | 'DEPARTURE_CANCELLED'
  | 'DEPARTURE_INACTIVE';

export interface TripBookingStatusInfo {
  booking_status: 'OPEN' | 'CLOSED';
  booking_close_reason: BookingCloseReason | null;
  booking_close_label: string;
  joining_open: boolean;
}

export function evaluateTripBookingStatus(trip: {
  status?: string | null;
  joining_open?: boolean | null;
  max_members?: number | null;
  member_count?: number | null;
  members_count?: number | null;
  booked_quantity?: number | null;
  booking_deadline?: string | Date | null;
  travel_date?: string | Date | null;
  travel_time?: string | null;
  start_date?: string | Date | null;
}): TripBookingStatusInfo {
  const now = Date.now();

  // 1. Departure Cancelled
  if (trip.status === 'cancelled') {
    return {
      booking_status: 'CLOSED',
      booking_close_reason: 'DEPARTURE_CANCELLED',
      booking_close_label: 'Departure Cancelled',
      joining_open: false,
    };
  }

  // 2. Departure Inactive / Completed / Archived / Draft
  if (trip.status === 'draft' || trip.status === 'archived' || trip.status === 'completed') {
    return {
      booking_status: 'CLOSED',
      booking_close_reason: 'DEPARTURE_INACTIVE',
      booking_close_label: trip.status === 'completed' ? 'Trip Completed' : 'Departure Inactive',
      joining_open: false,
    };
  }

  // 3. Departure Start Time Reached (Hard cutoff at departure start time)
  const departureDateStr = trip.travel_date || trip.start_date;
  if (departureDateStr) {
    try {
      let dateStr = '';
      if (departureDateStr instanceof Date) {
        dateStr = departureDateStr.toISOString().split('T')[0];
      } else if (typeof departureDateStr === 'string') {
        dateStr = departureDateStr.split('T')[0];
      }

      if (dateStr) {
        let hours = 0;
        let minutes = 0;
        if (trip.travel_time && typeof trip.travel_time === 'string') {
          const match = trip.travel_time.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
          if (match) {
            hours = parseInt(match[1], 10);
            minutes = parseInt(match[2], 10);
            const ampm = match[3]?.toUpperCase();
            if (ampm === 'PM' && hours < 12) hours += 12;
            if (ampm === 'AM' && hours === 12) hours = 0;
          }
        }

        const departureTime = new Date(`${dateStr}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`).getTime();
        if (!isNaN(departureTime) && now >= departureTime) {
          return {
            booking_status: 'CLOSED',
            booking_close_reason: 'DEPARTURE_STARTED',
            booking_close_label: 'Departure has started',
            joining_open: false,
          };
        }
      }
    } catch {
      /* ignore */
    }
  }

  // 4. Booking Deadline Reached
  if (trip.booking_deadline) {
    try {
      const deadline = new Date(trip.booking_deadline).getTime();
      if (!isNaN(deadline) && now >= deadline) {
        return {
          booking_status: 'CLOSED',
          booking_close_reason: 'BOOKING_DEADLINE',
          booking_close_label: 'Booking deadline reached',
          joining_open: false,
        };
      }
    } catch {
      /* ignore */
    }
  }

  // 5. Agency Manually Closed
  if (trip.joining_open === false) {
    return {
      booking_status: 'CLOSED',
      booking_close_reason: 'AGENCY_CLOSED',
      booking_close_label: 'Bookings Closed by Agency',
      joining_open: false,
    };
  }

  // 6. Capacity Reached
  const max = trip.max_members || 20;
  const booked = trip.booked_quantity ?? trip.member_count ?? trip.members_count ?? 0;
  if (max > 0 && booked >= max) {
    return {
      booking_status: 'CLOSED',
      booking_close_reason: 'CAPACITY_REACHED',
      booking_close_label: 'Sold Out (Capacity Reached)',
      joining_open: false,
    };
  }

  // Otherwise, bookings are OPEN!
  return {
    booking_status: 'OPEN',
    booking_close_reason: null,
    booking_close_label: 'Bookings Open',
    joining_open: true,
  };
}

export async function getTripInventorySnapshot(tripId: string) {
  const trip = await prisma.trip.findUnique({
    where: { trip_id: tripId },
    include: {
      members: {
        where: { request_status: { in: ['approved', 'active'] } }
      }
    }
  });
  if (!trip) return null;

  const totalCapacity = trip.max_members || 20;
  const bookedQuantity = trip.members.length;
  const now = new Date();
  const activeHolds = await prisma.paymentOrder.aggregate({
    where: {
      event_id: tripId,
      reservation_status: 'reserved',
      expires_at: { gt: now }
    },
    _sum: { ticket_count: true }
  });
  const heldQuantity = activeHolds._sum?.ticket_count || 0;
  const availableQuantity = Math.max(0, totalCapacity - heldQuantity - bookedQuantity);
  const bookingEval = evaluateTripBookingStatus({
    ...trip,
    booked_quantity: bookedQuantity,
  });

  return {
    tripId,
    trip_id: tripId,
    bookingStatus: bookingEval.booking_status,
    booking_status: bookingEval.booking_status,
    booking_close_reason: bookingEval.booking_close_reason,
    booking_close_label: bookingEval.booking_close_label,
    joiningOpen: bookingEval.joining_open,
    joining_open: bookingEval.joining_open,
    is_auto_closed: bookingEval.booking_status === 'CLOSED' && bookingEval.booking_close_reason !== 'AGENCY_CLOSED',
    totalCapacity,
    heldQuantity,
    bookedQuantity,
    availableQuantity,
    price_per_person: trip.price_per_person || 0,
  };
}
