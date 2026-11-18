import { prisma } from '../../../shared/database/prisma.client.js';
import { genMeetingPointId } from '../../../utils/ids.js';
import { addTripActivity } from '../../../services/tripActivityService.js';
import { addNotification } from '../../notifications/notifications.service.js';
import type { AuthenticatedUser } from '../../../middleware/auth.js';
import { normalizeTripRole } from '../../../shared/auth/rbac.service.js';
import type { MeetingPointInput, UpdateDestinationInput } from '../trips.types.js';
import { tripToApi, type Res } from '../utils/tripMapper.js';
import { hasFullAdminAccess } from '../../../utils/roles.js';

export async function addMeetingPoint(
  trip_id: string,
  data: MeetingPointInput,
  user: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];

  const callerMember = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id, user_id: user.user_id } },
  });
  const isApprovedMember = callerMember?.request_status === 'approved';
  const callerTripRole = isApprovedMember ? normalizeTripRole(callerMember?.role) : null;
  const isLeaderOrCoOrganizer =
    trip.leader_id === user.user_id ||
    callerTripRole === 'ORGANIZER' ||
    callerTripRole === 'CO_ORGANIZER' ||
    hasFullAdminAccess(user);

  if (data.type !== 'ping' && !isLeaderOrCoOrganizer) {
    return [null, 'Only leader or co-host can add meeting points'];
  }
  if (data.type === 'ping' && !isLeaderOrCoOrganizer && !isApprovedMember) {
    return [null, 'Only approved trip members can ping places'];
  }
  const now = new Date();
  const mp = await prisma.meetingPoint.create({
    data: {
      mp_id: genMeetingPointId(),
      trip_id,
      name: data.name,
      type: data.type,
      lat: data.lat,
      lng: data.lng,
      address: data.address ?? null,
      photo_url: data.photo_url ?? null,
      created_by: user.user_id,
      created_at: now,
    },
  });
  const eventKind = data.type === 'ping' ? 'place_pinged' : 'meeting_point_added';
  const eventMsg = data.type === 'ping'
    ? `${user.name} pinged a place: ${data.name}`
    : `${user.name} added meeting point: ${data.name}`;
  await addTripActivity(trip_id, eventKind, eventMsg, user.user_id);
  const members = await prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved' } });
  const notifKind = data.type === 'ping' ? 'place_pinged' : 'meeting_point_added';
  const notifIcon = data.type === 'ping' ? '📌' : '📍';
  for (const m of members) {
    if (m.user_id !== user.user_id) {
      await addNotification(
        m.user_id,
        trip_id,
        notifKind,
        `${notifIcon} ${user.name} pinned "${data.name}" in "${trip.name}"`,
      );
    }
  }
  return [
    {
      mp_id: mp.mp_id,
      trip_id: mp.trip_id,
      name: mp.name,
      type: mp.type,
      lat: mp.lat,
      lng: mp.lng,
      address: mp.address,
      photo_url: mp.photo_url,
      created_by: mp.created_by,
      created_at: mp.created_at.toISOString(),
    },
    null,
  ];
}

export async function listMeetingPoints(trip_id: string): Promise<Array<Record<string, unknown>>> {
  let dbTripId = trip_id;
  const direct = await prisma.trip.findUnique({ where: { trip_id }, select: { trip_id: true } }).catch(() => null);
  if (direct) {
    dbTripId = direct.trip_id;
  } else {
    const bySlug = await prisma.trip.findFirst({ where: { slug: trip_id }, select: { trip_id: true } }).catch(() => null);
    if (bySlug) dbTripId = bySlug.trip_id;
  }
  const pts = await prisma.meetingPoint.findMany({ where: { trip_id: dbTripId }, orderBy: { created_at: 'desc' } });
  return pts.map((p) => ({
    mp_id: p.mp_id,
    trip_id: p.trip_id,
    name: p.name,
    type: p.type,
    lat: p.lat,
    lng: p.lng,
    address: p.address,
    photo_url: p.photo_url,
    created_by: p.created_by,
    created_at: p.created_at ? (p.created_at instanceof Date ? p.created_at.toISOString() : new Date(p.created_at).toISOString()) : new Date().toISOString(),
  }));
}

export async function updateDestination(
  trip_id: string,
  data: UpdateDestinationInput,
  user: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];
  if (trip.leader_id !== user.user_id) return [null, 'Only leader can change route'];
  const update: Record<string, unknown> = {};
  const changes: string[] = [];
  if (data.destination && data.dest_lat != null && data.dest_lng != null) {
    update.destination = data.destination;
    update.dest_lat = data.dest_lat;
    update.dest_lng = data.dest_lng;
    changes.push(`destination  ${data.destination.split(',')[0]}`);
  }
  if (data.start_location && data.start_lat != null && data.start_lng != null) {
    update.start_location = data.start_location;
    update.start_lat = data.start_lat;
    update.start_lng = data.start_lng;
    changes.push(`start  ${data.start_location.split(',')[0]}`);
  }
  if (Object.keys(update).length === 0) return [null, 'Nothing to update'];
  const updated = await prisma.trip.update({ where: { trip_id }, data: update });
  await addTripActivity(trip_id, 'route_changed', `${user.name} updated ${changes.join(' & ')}`, user.user_id);
  const members = await prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved' } });
  for (const m of members) {
    if (m.user_id !== user.user_id) {
      await addNotification(
        m.user_id,
        trip_id,
        'route_changed',
        `Route updated in "${trip.name}": ${changes.join(' & ')}`,
      );
    }
  }
  return [tripToApi(updated), null];
}
