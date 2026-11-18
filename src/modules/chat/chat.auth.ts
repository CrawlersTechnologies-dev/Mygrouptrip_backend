import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { BusinessTeamService } from '../business/business-team.service.js';

export interface ChatAccessResult {
  authorized: boolean;
  isOperator: boolean;
  role: 'leader' | 'operator' | 'member' | 'traveler';
  room_id: string;
  user_name?: string;
}

/**
 * Ensures a shadow/backing Trip record exists for a Departure
 * so that foreign key constraints on ChatMessage(trip_id) are satisfied.
 */
export async function ensureTripForDeparture(departureId: string): Promise<string> {
  try {
    const departure = await prisma.departure.findUnique({
      where: { departure_id: departureId },
      include: {
        tour: {
          include: {
            host: true,
          },
        },
      },
    });

    if (!departure) return departureId;

    const existingTrip = await prisma.trip.findUnique({
      where: { trip_id: departureId },
    });

    if (!existingTrip) {
      const leaderId = departure.tour?.host?.user_id || 'system';
      const dateStr = departure.start_date ? new Date(departure.start_date).toISOString().slice(0, 10) : '2026-01-01';

      await prisma.trip.upsert({
        where: { trip_id: departureId },
        create: {
          trip_id: departureId,
          invite_code: `dep_${departureId.slice(-8)}_${Date.now().toString().slice(-4)}`,
          leader_id: leaderId,
          name: `${departure.tour?.title || 'Tour'} Departure`,
          start_location: departure.tour?.start_city || 'Origin',
          destination: departure.tour?.destination_city || 'Destination',
          start_lat: 0,
          start_lng: 0,
          dest_lat: 0,
          dest_lng: 0,
          travel_date: dateStr,
          travel_time: '09:00',
          host_profile_id: departure.tour?.host_id || null,
          status: 'planning',
          visibility: 'private',
        },
        update: {},
      });
    }
  } catch {
    // Non-fatal if running in test environment without live db or if created concurrently
  }

  return departureId;
}

/**
 * Canonical Authorization Evaluator for Departure Group Chat & Trip Chat.
 *
 * Rules:
 * 1. Traveler must be a confirmed/active member:
 *    - For Departures: MUST hold a CONFIRMED Booking containing an item for that specific departure.
 *      (Travelers who booked Batch A cannot access Batch B).
 *    - For Trips: MUST have an approved, active TripMember record or confirmed PaymentOrder.
 * 2. Operator / Captain must be authorized:
 *    - Must be the direct leader/host owner OR an active authorized team member (OWNER/ADMIN/MANAGER/STAFF)
 *      of the specific business hosting this tour/trip.
 *    - Operators from Business A can NEVER access Business B's group chat.
 * 3. Inquiry-only travelers (having an inquiry thread but no booking/join) are strictly DENIED.
 * 4. Anonymous / unauthenticated callers are strictly DENIED.
 */
export async function canAccessTripChat(
  userId: string,
  tripOrDepartureId: string
): Promise<ChatAccessResult | null> {
  if (!userId || !tripOrDepartureId) return null;

  const cleanId = tripOrDepartureId.trim();
  const cleanDepId = cleanId.replace(/^dep_/, '');

  // ---------------------------------------------------------------------------
  // Check 1: Is this room a Tour Departure?
  // ---------------------------------------------------------------------------
  const departure = await prisma.departure.findFirst({
    where: {
      OR: [
        { departure_id: cleanId },
        { departure_id: cleanDepId },
      ],
    },
    include: {
      tour: {
        include: {
          host: true,
        },
      },
    },
  });

  if (departure) {
    // 1A. Check if caller is an authorized operator for this departure's business
    const businessHostId = departure.tour.host_id;
    const isDirectHostOwner = departure.tour.host?.user_id === userId;

    if (isDirectHostOwner) {
      await ensureTripForDeparture(departure.departure_id);
      return {
        authorized: true,
        isOperator: true,
        role: 'operator',
        room_id: departure.departure_id,
      };
    }

    if (businessHostId) {
      try {
        const teamMember = await prisma.businessMember.findFirst({
          where: {
            host_id: businessHostId,
            user_id: userId,
            status: 'ACTIVE',
            role: { in: ['OWNER', 'ADMIN', 'MANAGER', 'STAFF'] },
          },
        });
        if (teamMember) {
          await ensureTripForDeparture(departure.departure_id);
          return {
            authorized: true,
            isOperator: true,
            role: 'operator',
            room_id: departure.departure_id,
          };
        }
      } catch {
        /* proceed to traveler check */
      }
    }

    // 1B. Check if caller is a confirmed traveler for THIS SPECIFIC departure
    const confirmedBooking = await prisma.booking.findFirst({
      where: {
        user_id: userId,
        status: 'CONFIRMED',
        items: {
          some: {
            departure_id: departure.departure_id,
          },
        },
      },
    });

    if (confirmedBooking) {
      await ensureTripForDeparture(departure.departure_id);
      return {
        authorized: true,
        isOperator: false,
        role: 'traveler',
        room_id: departure.departure_id,
      };
    }

    // 1C. Check if traveler joined via TripMember mapped directly to departure
    const departureMember = await prisma.tripMember.findFirst({
      where: {
        trip_id: departure.departure_id,
        user_id: userId,
        request_status: { in: ['approved', 'active'] },
        status: { not: 'not_going' },
      },
    });

    if (departureMember) {
      await ensureTripForDeparture(departure.departure_id);
      return {
        authorized: true,
        isOperator: departureMember.role === 'leader',
        role: departureMember.role === 'leader' ? 'leader' : 'member',
        room_id: departure.departure_id,
      };
    }

    // Departure found, but user is neither an authorized operator nor a confirmed passenger
    return null;
  }

  // ---------------------------------------------------------------------------
  // Check 2: Is this room a Trip?
  // ---------------------------------------------------------------------------
  const trip = await prisma.trip.findUnique({
    where: { trip_id: cleanId },
    include: {
      host_profile: {
        include: {
          members: {
            where: { user_id: userId, status: 'ACTIVE' },
          },
        },
      },
    },
  });

  if (!trip) {
    return null;
  }

  // 2A. Check Operator Access for this Trip
  const isTripLeader = trip.leader_id === userId;
  const isHostOwner = trip.host_profile?.user_id === userId;
  const isHostTeamMember = Boolean(
    trip.host_profile?.members &&
    trip.host_profile.members.some((m) =>
      ['OWNER', 'ADMIN', 'MANAGER', 'STAFF'].includes(m.role)
    )
  );

  if (isTripLeader || isHostOwner || isHostTeamMember) {
    return {
      authorized: true,
      isOperator: true,
      role: isTripLeader ? 'leader' : 'operator',
      room_id: trip.trip_id,
    };
  }

  // 2B. Check Joined/Confirmed Traveler Membership
  const member = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: trip.trip_id, user_id: userId } },
  });

  const isApprovedMember = Boolean(
    member &&
    (member.request_status === 'approved' || member.request_status === 'active') &&
    member.status !== 'not_going'
  );

  if (isApprovedMember) {
    return {
      authorized: true,
      isOperator: member?.role === 'leader',
      role: member?.role === 'leader' ? 'leader' : 'member',
      room_id: trip.trip_id,
    };
  }

  // 2C. Check confirmed paid PaymentOrder for this trip
  const paidOrder = await prisma.paymentOrder.findFirst({
    where: {
      event_id: trip.trip_id,
      user_id: userId,
      status: 'paid',
      reservation_status: 'confirmed',
    },
  });

  if (paidOrder) {
    return {
      authorized: true,
      isOperator: false,
      role: 'traveler',
      room_id: trip.trip_id,
    };
  }

  // Neither confirmed member nor operator
  return null;
}

/**
 * Strict Assertion Helper for REST Handlers.
 * Throws 403 Forbidden or 404 Not Found if access is denied.
 */
export async function assertCanAccessTripChat(
  userId: string,
  tripOrDepartureId: string
): Promise<ChatAccessResult> {
  if (!userId) {
    throw httpError(401, 'Authentication required to access group chat');
  }

  const access = await canAccessTripChat(userId, tripOrDepartureId);
  if (!access || !access.authorized) {
    throw httpError(
      403,
      'Access denied: Departure group chat is only accessible to confirmed travelers who joined this specific departure and authorized tour operators.'
    );
  }

  return access;
}
