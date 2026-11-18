import { prisma } from '../shared/database/prisma.client.js';
import { httpError } from './httpError.js';

/**
 * Approved-membership gate shared by all group features (gallery, expenses,
 * polls, checklist, convoy). Mirrors chat's stricter rule: an ACTIVE/approved
 * trip member, the trip leader, or the trip's host owner / ACTIVE host member.
 * A mere invitation, pending request, or "not going" record grants no access.
 */
export async function assertApprovedTripAccess(trip_id: string, user_id: string) {
  let trip = await prisma.trip.findUnique({
    where: { trip_id },
    include: { host_profile: { select: { user_id: true } } },
  });

  if (!trip) {
    trip = await prisma.trip.findFirst({
      where: { slug: trip_id },
      include: { host_profile: { select: { user_id: true } } },
    });
  }

  if (!trip) throw httpError(404, 'Trip not found');

  const canonicalTripId = trip.trip_id;

  if (trip.leader_id === user_id) return trip;
  if (trip.host_profile?.user_id === user_id) return trip;

  const host = trip.host_profile_id
    ? await prisma.hostProfile.findUnique({
      where: { host_id: trip.host_profile_id },
      select: { host_id: true, members: { where: { user_id, status: 'ACTIVE' } } },
    })
    : null;
  if (host?.members && host.members.length > 0) return trip;

  const m = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: canonicalTripId, user_id } },
  });
  const isApproved = Boolean(
    m &&
    (m.request_status === 'approved' || m.request_status === 'active') &&
    m.status !== 'not_going'
  );
  if (!isApproved) {
    throw httpError(403, 'Access denied: Must be an approved trip member');
  }

  return trip;
}