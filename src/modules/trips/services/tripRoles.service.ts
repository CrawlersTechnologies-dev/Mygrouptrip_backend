import { prisma } from '../../../shared/database/prisma.client.js';
import { genInviteCode, genEventId } from '../../../utils/ids.js';
import { getInviteCache } from '../../../utils/inviteCache.js';
import { addTripActivity } from '../../../services/tripActivityService.js';
import { addNotification } from '../../notifications/notifications.service.js';
import { normalizeTripRole } from '../../../shared/auth/rbac.service.js';
import type { AuthenticatedUser } from '../../../middleware/auth.js';
import { tripToApi, memberToApi, type Res } from '../utils/tripMapper.js';
import { evaluateTripBookingStatus } from './tripBooking.service.js';
import { hasFullAdminAccess } from '../../../utils/roles.js';

export async function validateInvite(code: string, user_id?: string): Promise<Record<string, unknown> | null> {
  const cleanCode = (code || '').trim();
  if (!cleanCode) return null;

  let trip = await prisma.trip.findUnique({
    where: { invite_code: cleanCode.toUpperCase() },
  });
  const matchedByInviteCode = Boolean(trip);
  if (!trip) {
    trip = await prisma.trip.findUnique({
      where: { trip_id: cleanCode },
    });
  }
  if (!trip) {
    trip = await prisma.trip.findUnique({
      where: { trip_id: cleanCode.toLowerCase() },
    });
  }
  if (!trip) {
    trip = await prisma.trip.findFirst({
      where: { slug: cleanCode.toLowerCase() },
    });
  }
  if (!trip) return null;

  const paidOrdersAgg = await prisma.paymentOrder.aggregate({
    where: {
      event_id: trip.trip_id,
      status: 'paid',
      reservation_status: 'confirmed',
    },
    _sum: { ticket_count: true },
  });
  const memberRowsCount = await prisma.tripMember.count({
    where: { trip_id: trip.trip_id, request_status: 'approved' },
  });
  const member_count = Math.max(paidOrdersAgg._sum?.ticket_count || 0, memberRowsCount);

  let is_joined = false;
  let is_organizer = false;
  let user_request_status: string | null = null;

  if (user_id) {
    if (trip.leader_id === user_id) {
      is_organizer = true;
      is_joined = true;
    }
    const member = await prisma.tripMember.findUnique({
      where: { trip_id_user_id: { trip_id: trip.trip_id, user_id } },
    });
    if (member) {
      user_request_status = member.request_status;
      if (member.request_status === 'approved') {
        is_joined = true;
      }
    }
  }

  const bookingEval = evaluateTripBookingStatus({
    ...trip,
    member_count,
    booked_quantity: member_count,
  });

  return {
    valid: true,
    trip_id: trip.trip_id,
    name: trip.name,
    start_location: trip.start_location,
    destination: trip.destination,
    travel_date: trip.travel_date,
    travel_time: trip.travel_time,
    status: trip.status,
    member_count,
    invite_code: matchedByInviteCode || is_joined ? trip.invite_code : null,
    leader_id: trip.leader_id,
    joining_open: bookingEval.joining_open,
    booking_status: bookingEval.booking_status,
    booking_close_reason: bookingEval.booking_close_reason,
    booking_close_label: bookingEval.booking_close_label,
    is_auto_closed: bookingEval.booking_status === 'CLOSED' && bookingEval.booking_close_reason !== 'AGENCY_CLOSED',
    max_members: trip.max_members,
    vehicle_type: trip.vehicle_type,
    is_joined,
    is_organizer,
    user_request_status,
  };
}

export async function regenerateInviteCode(
  trip_id: string,
  user: AuthenticatedUser
): Promise<Res<{ invite_code: string }>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } }).catch(() => null);
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } }).catch(() => null);
  }
  if (!trip) return [null, 'Trip not found'];

  const canonicalTripId = trip.trip_id;

  if (trip.leader_id !== user.user_id && !hasFullAdminAccess(user)) {
    return [null, 'Only the trip leader can regenerate invite codes'];
  }

  const newCode = genInviteCode();
  const cache = getInviteCache();
  if (trip.invite_code) {
    await cache.delete(trip.invite_code);
    await cache.delete(trip.invite_code.toUpperCase());
    await cache.delete(trip.invite_code.toLowerCase());
  }

  await prisma.trip.update({
    where: { trip_id: canonicalTripId },
    data: { invite_code: newCode },
  });

  return [{ invite_code: newCode }, null];
}

export async function assignTripRole(
  trip_id: string,
  target_user_id: string,
  new_role: string,
  caller: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } });
  }
  if (!trip) return [null, 'Trip not found'];

  const canonicalTripId = trip.trip_id;

  const isLeader = trip.leader_id === caller.user_id;
  const isAdmin = hasFullAdminAccess(caller);
  if (!isLeader && !isAdmin) {
    return [null, 'Only the trip organizer can assign member roles'];
  }

  if (target_user_id === trip.leader_id) {
    return [null, 'Cannot change the role of the primary trip organizer. Use ownership transfer instead.'];
  }

  const normalized = normalizeTripRole(new_role);
  if (normalized === 'ORGANIZER') {
    return [null, 'Cannot assign ORGANIZER role directly. Use transfer ownership.'];
  }

  const member = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: target_user_id } },
  });
  if (!member || member.request_status !== 'approved') return [null, 'Member not found in this trip'];

  const updated = await prisma.tripMember.update({
    where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: target_user_id } },
    data: { role: normalized },
  });

  const roleLabel = normalized.replace('_', ' ');
  await addTripActivity(
    canonicalTripId,
    'role_changed',
    `${caller.name} assigned ${member.name} as ${roleLabel}`,
    target_user_id,
  );

  await addNotification(
    target_user_id,
    canonicalTripId,
    'role_assigned',
    `You were assigned as ${roleLabel} in "${trip.name}"`,
  );

  return [memberToApi(updated), null];
}

export async function transferTripOwnership(
  trip_id: string,
  new_leader_id: string,
  caller: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } });
  }
  if (!trip) return [null, 'Trip not found'];

  const canonicalTripId = trip.trip_id;

  const isLeader = trip.leader_id === caller.user_id;
  const isAdmin = hasFullAdminAccess(caller);
  if (!isLeader && !isAdmin) {
    return [null, 'Only the trip organizer can transfer ownership'];
  }

  if (new_leader_id === trip.leader_id) {
    return [null, 'User is already the trip organizer'];
  }

  const targetMember = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: new_leader_id } },
  });
  if (!targetMember || (targetMember.request_status !== 'approved' && targetMember.request_status !== null)) {
    return [null, 'New organizer must be an approved member of this trip'];
  }

  const result = await prisma.$transaction(async (tx) => {
    // 1. Update trip leader_id
    const updatedTrip = await tx.trip.update({
      where: { trip_id: canonicalTripId },
      data: { leader_id: new_leader_id },
    });

    // 2. Set new leader's member role to ORGANIZER
    await tx.tripMember.update({
      where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: new_leader_id } },
      data: { role: 'ORGANIZER' },
    });

    // 3. Demote previous leader to CO_ORGANIZER
    await tx.tripMember.update({
      where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: trip.leader_id } },
      data: { role: 'CO_ORGANIZER' },
    });

    // 4. Log activity
    await tx.tripActivity.create({
      data: {
        activity_id: genEventId(),
        trip_id: canonicalTripId,
        kind: 'leadership_transferred',
        message: `${caller.name} transferred trip ownership to ${targetMember.name}`,
        user_id: caller.user_id,
      },
    });

    return updatedTrip;
  });

  await addNotification(
    new_leader_id,
    trip_id,
    'ownership_transferred',
    `You are now the primary organizer of "${trip.name}"!`,
  );

  return [tripToApi(result), null];
}
