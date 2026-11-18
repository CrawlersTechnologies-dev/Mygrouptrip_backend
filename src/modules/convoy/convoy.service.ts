import { prisma } from '../../shared/database/prisma.client.js';
import { addTripActivity } from '../../services/tripActivityService.js';
import { addNotification } from '../notifications/notifications.service.js';
import { haversineKm } from '../../utils/geo.js';
import { trackManager } from '../../websocket/manager.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';
import type { Res } from './convoy.types.js';

const REGROUP_GAP_THRESHOLD_KM = 5.0;
const OFFROUTE_KM = 3.0;

function perpendicularKm(
  point_lat: number,
  point_lng: number,
  a_lat: number,
  a_lng: number,
  b_lat: number,
  b_lng: number,
): number {
  const mid_lat = (a_lat + b_lat) / 2;
  const km_per_deg_lat = 111.0;
  const km_per_deg_lng = 111.0 * Math.abs(Math.cos((mid_lat * Math.PI) / 180));
  const ax = (a_lng - point_lng) * km_per_deg_lng;
  const ay = (a_lat - point_lat) * km_per_deg_lat;
  const bx = (b_lng - point_lng) * km_per_deg_lng;
  const by = (b_lat - point_lat) * km_per_deg_lat;
  const seg_x = bx - ax;
  const seg_y = by - ay;
  const seg_len = Math.sqrt(seg_x * seg_x + seg_y * seg_y) || 1e-9;
  return Math.abs(ax * by - ay * bx) / seg_len;
}

async function latestLocationsByUser(trip_id: string, user_ids: string[]): Promise<Record<string, Record<string, unknown>>> {
  if (user_ids.length === 0) return {};
  const rows = await prisma.$queryRawUnsafe<
    Array<{ trip_id: string; user_id: string; lat: number; lng: number; speed: number; heading: number; ts: Date }>
  >(
    `SELECT DISTINCT ON (user_id) trip_id, user_id, lat, lng, speed, heading, ts
     FROM locations
     WHERE trip_id = $1 AND user_id = ANY($2::text[])
     ORDER BY user_id, ts DESC`,
    trip_id,
    user_ids,
  );
  const out: Record<string, Record<string, unknown>> = {};
  for (const r of rows) {
    out[r.user_id] = {
      trip_id: r.trip_id,
      user_id: r.user_id,
      lat: r.lat,
      lng: r.lng,
      speed: r.speed,
      heading: r.heading,
      ts: r.ts.toISOString(),
    };
  }
  return out;
}

export async function getState(trip_id: string): Promise<Record<string, unknown>> {
  const state = await prisma.convoyState.findUnique({ where: { trip_id } });
  if (!state) {
    return { trip_id, active: false, order: [], started_at: null, stopped_at: null };
  }
  return {
    trip_id: state.trip_id,
    active: state.active,
    order: state.order as string[],
    started_at: state.started_at ? state.started_at.toISOString() : null,
    stopped_at: state.stopped_at ? state.stopped_at.toISOString() : null,
    started_by: state.started_by ?? undefined,
    stopped_by: state.stopped_by ?? undefined,
  };
}

export async function startConvoy(trip_id: string, user: AuthenticatedUser): Promise<Res<Record<string, unknown>>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];
  if (trip.leader_id !== user.user_id) return [null, 'Only the leader can start convoy mode'];
  const members = await prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved', NOT: { status: 'not_going' } } });
  const order = members.map((m) => m.user_id);
  const now = new Date();
  await prisma.convoyState.upsert({
    where: { trip_id },
    create: { trip_id, active: true, order, started_at: now, started_by: user.user_id },
    update: { active: true, order, started_at: now, started_by: user.user_id },
  });
  await addTripActivity(trip_id, 'convoy_started', `${user.name} started convoy mode`, user.user_id);
  for (const m of members) {
    if (m.user_id !== user.user_id) {
      await addNotification(m.user_id, trip_id, 'convoy_started', `🚗 Convoy mode started for "${trip.name}"`);
    }
  }
  try {
    await trackManager.broadcast(trip_id, { type: 'convoy_started', data: { trip_id, by: user.user_id } });
  } catch {
    /* ignore */
  }
  return [await getState(trip_id), null];
}

export async function stopConvoy(trip_id: string, user: AuthenticatedUser): Promise<Res<Record<string, unknown>>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];
  if (trip.leader_id !== user.user_id) return [null, 'Only the leader can stop convoy mode'];
  await prisma.convoyState.upsert({
    where: { trip_id },
    create: {
      trip_id,
      active: false,
      order: [],
      stopped_at: new Date(),
      stopped_by: user.user_id,
    },
    update: { active: false, stopped_at: new Date(), stopped_by: user.user_id },
  });
  await addTripActivity(trip_id, 'convoy_stopped', `${user.name} stopped convoy mode`, user.user_id);
  try {
    await trackManager.broadcast(trip_id, { type: 'convoy_stopped', data: { trip_id } });
  } catch {
    /* ignore */
  }
  return [await getState(trip_id), null];
}

export async function updateOrder(trip_id: string, order: string[], user: AuthenticatedUser): Promise<Res<Record<string, unknown>>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];
  if (trip.leader_id !== user.user_id) return [null, 'Only the leader can change convoy order'];
  await prisma.convoyState.upsert({
    where: { trip_id },
    create: { trip_id, active: false, order },
    update: { order },
  });
  try {
    await trackManager.broadcast(trip_id, { type: 'convoy_order', data: { order } });
  } catch {
    /* ignore */
  }
  return [await getState(trip_id), null];
}

export async function convoySummary(trip_id: string): Promise<Record<string, unknown>> {
  const state = await getState(trip_id);
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return state;
  const members = await prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved' } });
  const latest = await latestLocationsByUser(trip_id, members.map((m) => m.user_id));
  const statuses: Array<Record<string, unknown>> = [];
  let leader_dist: number | null = null;
  for (const m of members) {
    const base = {
      trip_id: m.trip_id,
      user_id: m.user_id,
      name: m.name,
      picture: m.picture,
      role: m.role,
      status: m.status,
      vehicle_type: m.vehicle_type,
      joined_at: m.joined_at.toISOString(),
    };
    const loc = latest[m.user_id] as { lat: number; lng: number } | undefined;
    if (!loc) {
      statuses.push({ ...base, convoy_status: 'no_signal', gap_km: null, location: null });
      continue;
    }
    const dist_to_dest = haversineKm(loc.lat, loc.lng, trip.dest_lat, trip.dest_lng);
    const perp = perpendicularKm(loc.lat, loc.lng, trip.start_lat, trip.start_lng, trip.dest_lat, trip.dest_lng);
    const off_route = perp > OFFROUTE_KM;
    if (m.user_id === trip.leader_id) leader_dist = dist_to_dest;
    statuses.push({
      ...base,
      location: loc,
      dist_to_dest_km: Math.round(dist_to_dest * 100) / 100,
      perp_km: Math.round(perp * 100) / 100,
      off_route,
      convoy_status: off_route ? 'off_route' : 'on_route',
    });
  }
  if (leader_dist !== null) {
    for (const s of statuses) {
      if (s.convoy_status === 'no_signal') continue;
      const gap = Math.round((leader_dist - (s.dist_to_dest_km as number)) * 100) / 100;
      s.gap_km = gap;
      if (!s.off_route) {
        if (Math.abs(gap) > REGROUP_GAP_THRESHOLD_KM) s.convoy_status = 'regroup_needed';
        else if (gap > 0.5) s.convoy_status = 'ahead';
        else if (gap < -0.5) s.convoy_status = 'behind';
        else s.convoy_status = 'with_leader';
      }
    }
  }
  const order = (state as { order: string[] }).order;
  if (order && order.length > 0) {
    const idx = new Map(order.map((uid, i) => [uid, i]));
    statuses.sort((a, b) => (idx.get(a.user_id as string) ?? 999) - (idx.get(b.user_id as string) ?? 999));
  }
  const alerts = statuses.filter((s) => s.convoy_status === 'regroup_needed' || s.convoy_status === 'off_route');
  return { ...state, members: statuses, alerts };
}

export async function listEvents(trip_id: string): Promise<Array<Record<string, unknown>>> {
  const events = await prisma.tripActivity.findMany({
    where: { trip_id, kind: { in: ['convoy_started', 'convoy_stopped', 'convoy_regroup_alert'] } },
    orderBy: { created_at: 'desc' },
    take: 500,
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
