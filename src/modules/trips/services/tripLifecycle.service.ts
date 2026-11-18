import { prisma } from '../../../shared/database/prisma.client.js';
import { hasFullAdminAccess } from '../../../utils/roles.js';
import type { Location } from '@prisma/client';
import { haversineKm } from '../../../utils/geo.js';
import { addTripActivity } from '../../../services/tripActivityService.js';
import { addNotification } from '../../notifications/notifications.service.js';
import { trackManager, chatManager } from '../../../websocket/manager.js';
import type { AuthenticatedUser } from '../../../middleware/auth.js';
import { tripToApi, type Res } from '../utils/tripMapper.js';

export async function startTrip(trip_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip || trip.leader_id !== user.user_id) return [null, 'Only leader can start the trip'];
  if (trip.status === 'active') return [{ ok: true }, null];
  if (trip.status === 'completed' || trip.status === 'cancelled') {
    return [null, `Cannot start a departure that is already ${trip.status}`];
  }
  await prisma.trip.update({ where: { trip_id }, data: { status: 'active' } });
  await addTripActivity(trip_id, 'trip_started', 'Trip started', user.user_id);
  const members = await prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved' } });
  for (const m of members) {
    if (m.user_id !== user.user_id) {
      await addNotification(
        m.user_id,
        trip_id,
        'trip_started',
        `"${trip.name}" has started — share your location!`,
      );
    }
  }
  return [{ ok: true }, null];
}

export async function reopenTrip(trip_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];

  const isLeader = trip.leader_id === user.user_id;
  const isAgencyOwner = trip.host_profile_id
    ? await prisma.hostProfile.findFirst({
      where: { host_id: trip.host_profile_id, user_id: user.user_id },
    })
    : null;

  if (!isLeader && !isAgencyOwner && !hasFullAdminAccess(user)) {
    return [null, 'Only leader or agency owner can reopen the departure'];
  }

  await prisma.trip.update({
    where: { trip_id },
    data: {
      status: 'planning',
      completed_at: null,
      cancelled_at: null,
      joining_open: true,
    },
  });

  await addTripActivity(trip_id, 'trip_reopened', `${user.name} reopened the departure for bookings`, user.user_id);
  return [{ ok: true }, null];
}

export async function completeTrip(trip_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];

  const isLeader = trip.leader_id === user.user_id;
  const isAgencyOwner = trip.host_profile_id
    ? await prisma.hostProfile.findFirst({
      where: { host_id: trip.host_profile_id, user_id: user.user_id },
    })
    : null;

  if (!isLeader && !isAgencyOwner && !hasFullAdminAccess(user)) {
    return [null, 'Only leader or agency owner can complete the trip'];
  }

  if (trip.status === 'completed') return [{ ok: true }, null];
  if (trip.status === 'cancelled') {
    return [null, 'Cannot complete a departure that has been cancelled'];
  }

  await prisma.trip.update({ where: { trip_id }, data: { status: 'completed', completed_at: new Date() } });
  
  // Auto-finalize trip settlement & create Payout record for agency commercial trips
  if (trip.host_profile_id || trip.creator_type === 'PROFESSIONAL') {
    try {
      const { AgencySettlementFinalizerService } = await import('../../agency/agency-settlement-finalizer.service.js');
      await AgencySettlementFinalizerService.finalizeTripSettlementAndCreatePayout(trip_id);
    } catch (err: any) {
      console.error(`[TripLifecycle] CRITICAL: Failed to finalize payout settlement for completed agency trip ${trip_id}:`, err?.message || err);
    }
  }

  await addTripActivity(trip_id, 'trip_completed', `${user.name} marked the trip as completed`, user.user_id);
  const members = await prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved' } });
  for (const m of members) {
    if (m.user_id !== user.user_id) {
      await addNotification(
        m.user_id,
        trip_id,
        'trip_completed',
        `🏁 "${trip.name}" was marked completed by ${user.name}`,
      );
    }
  }
  return [{ ok: true }, null];
}

export async function cancelTrip(trip_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];

  const isLeader = trip.leader_id === user.user_id;
  const isAgencyOwner = trip.host_profile_id
    ? await prisma.hostProfile.findFirst({
      where: { host_id: trip.host_profile_id, user_id: user.user_id },
    })
    : null;

  if (!isLeader && !isAgencyOwner && !hasFullAdminAccess(user)) {
    return [null, 'Only leader or agency owner can cancel the trip'];
  }

  if (trip.status === 'cancelled') return [{ ok: true }, null];
  if (trip.status === 'completed') {
    return [null, 'Cannot cancel a departure that has already been completed'];
  }
  await prisma.trip.update({ where: { trip_id }, data: { status: 'cancelled', cancelled_at: new Date() } });
  
  // Auto-cancel and refund any paid confirmed payment orders for this cancelled departure
  try {
    const paidOrders = await prisma.paymentOrder.findMany({
      where: { event_id: trip_id, status: 'paid' },
    });
    for (const order of paidOrders) {
      await prisma.paymentOrder.update({
        where: { order_id: order.order_id },
        data: { status: 'refunded', reservation_status: 'released' },
      });
      await addNotification(
        order.user_id,
        trip_id,
        'booking_refunded',
        `Departure "${trip.name}" was cancelled by the organizer. Full refund of ₹${order.amount} has been initiated.`
      );
    }
  } catch (err: any) {
    console.error(`[TripLifecycle] Error auto-refunding orders for cancelled trip ${trip_id}:`, err?.message || err);
  }

  await addTripActivity(trip_id, 'trip_cancelled', `${user.name} cancelled the trip`, user.user_id);
  const members = await prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved' } });
  for (const m of members) {
    if (m.user_id !== user.user_id) {
      await addNotification(
        m.user_id,
        trip_id,
        'trip_cancelled',
        `❌ "${trip.name}" was cancelled by ${user.name}`,
      );
    }
  }
  await trackManager.broadcast(trip_id, {
    type: 'trip_cancelled',
    data: { trip_id, cancelled_by: user.user_id },
  });
  await chatManager.broadcast(trip_id, {
    type: 'trip_cancelled',
    data: { trip_id, cancelled_by: user.user_id },
  });
  return [{ ok: true }, null];
}

export async function setAttendance(
  trip_id: string,
  going: boolean,
  user: AuthenticatedUser,
): Promise<Res<{ ok: true; status: string }>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } });
  }
  if (!trip) return [null, 'Trip not found'];

  const canonicalTripId = trip.trip_id;

  if (trip.leader_id === user.user_id && !going) {
    return [null, 'Trip organizers cannot mark themselves as not going.'];
  }

  const member = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: user.user_id } },
  });
  if (!member || member.request_status !== 'approved') return [null, 'Not a member'];

  const newStatus = going ? 'active' : 'not_going';
  const msgEvent = going ? `${user.name} is coming along again` : `${user.name} marked themselves as not going`;
  const notif = going
    ? `✅ ${user.name} is back in for "${trip.name}"`
    : `🚫 ${user.name} is not going on "${trip.name}"`;
  await prisma.tripMember.update({
    where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: user.user_id } },
    data: { status: newStatus },
  });
  await addTripActivity(canonicalTripId, 'attendance_changed', msgEvent, user.user_id);
  if (trip.leader_id !== user.user_id) {
    await addNotification(trip.leader_id, canonicalTripId, 'attendance_changed', notif);
  }
  return [{ ok: true, status: newStatus }, null];
}

export async function tripRecap(trip_id: string): Promise<Res<Record<string, unknown>>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];
  const members = await prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved' } });
  if (members.length === 0) {
    const events_count = await prisma.tripActivity.count({ where: { trip_id } });
    return [
      {
        trip: tripToApi(trip),
        member_stats: [],
        total_distance_km: 0.0,
        first_arrived: null,
        last_arrived: null,
        events_count,
      },
      null,
    ];
  }
  const allLocs = await prisma.location.findMany({ where: { trip_id }, orderBy: { ts: 'asc' } });
  const byUser: Record<string, Location[]> = {};
  for (const l of allLocs) (byUser[l.user_id] ??= []).push(l);
  const stats: Array<Record<string, unknown>> = [];
  let totalKm = 0;
  for (const m of members) {
    const locs = byUser[m.user_id] ?? [];
    let dist = 0;
    let maxSpeed = 0;
    for (let i = 1; i < locs.length; i++) {
      dist += haversineKm(locs[i - 1].lat, locs[i - 1].lng, locs[i].lat, locs[i].lng);
      const s = locs[i].speed ?? 0;
      if (s > maxSpeed) maxSpeed = s;
    }
    stats.push({
      user_id: m.user_id,
      name: m.name,
      vehicle_type: m.vehicle_type,
      status: m.status,
      distance_km: Math.round(dist * 10) / 10,
      max_speed_kmh: maxSpeed ? Math.round(maxSpeed * 3.6) : 0,
      ping_count: locs.length,
      first_seen: locs[0] ? locs[0].ts.toISOString() : null,
      last_seen: locs.length > 0 ? locs[locs.length - 1].ts.toISOString() : null,
    });
    totalKm += dist;
  }
  const arrivedSorted = stats
    .filter((s) => s.status === 'arrived' && s.last_seen)
    .sort((a, b) => String(a.last_seen).localeCompare(String(b.last_seen)));
  const first_arrived = arrivedSorted[0]?.name ?? null;
  const last_arrived = arrivedSorted.length ? arrivedSorted[arrivedSorted.length - 1].name : null;
  const events_count = await prisma.tripActivity.count({ where: { trip_id } });
  return [
    {
      trip: tripToApi(trip),
      member_stats: stats,
      total_distance_km: Math.round(totalKm * 10) / 10,
      first_arrived,
      last_arrived,
      events_count,
    },
    null,
  ];
}

export async function listTripEvents(trip_id: string, limit: number | undefined = undefined): Promise<Array<Record<string, unknown>>> {
  const events = await prisma.tripActivity.findMany({
    where: { trip_id },
    orderBy: { created_at: 'desc' },
    take: limit,
  });
  return events.map((e) => ({
    event_id: e.activity_id,
    trip_id: e.trip_id,
    kind: e.kind,
    message: e.message,
    user_id: e.user_id,
    created_at: e.created_at.toISOString(),
  }));
}
