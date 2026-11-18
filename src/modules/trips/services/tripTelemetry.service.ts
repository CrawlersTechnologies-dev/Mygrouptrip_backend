import { prisma } from '../../../shared/database/prisma.client.js';
import { haversineKm } from '../../../utils/geo.js';
import { trackManager } from '../../../websocket/manager.js';
import type { LocationInput } from '../trips.types.js';
import { locToApi } from '../utils/tripMapper.js';
import { getTripMembers } from './tripMembership.service.js';

export async function postLocation(trip_id: string, data: LocationInput, user_id: string): Promise<Record<string, unknown>> {
  const now = new Date();
  const created = await prisma.location.create({
    data: {
      trip_id,
      user_id,
      lat: data.lat,
      lng: data.lng,
      speed: data.speed ?? 0,
      heading: data.heading ?? 0,
      ts: now,
    },
  });
  try {
    const member = await prisma.tripMember.findUnique({
      where: { trip_id_user_id: { trip_id, user_id } },
    });
    await trackManager.broadcast(trip_id, {
      type: 'location',
      data: {
        trip_id,
        user_id,
        name: member?.name,
        lat: data.lat,
        lng: data.lng,
        speed: data.speed ?? 0,
        heading: data.heading ?? 0,
        ts: now.toISOString(),
      },
    });
  } catch {
    /* fanout errors never block the write */
  }
  return locToApi(created);
}

export async function tripDashboard(trip_id: string): Promise<Record<string, unknown>> {
  const members = await getTripMembers(trip_id);
  const total = members.length;
  const active = members.filter((m) => m.status === 'active').length;
  const delayed = members.filter((m) => m.status === 'delayed').length;
  const arrived = members.filter((m) => m.status === 'arrived').length;
  const etas = members
    .map((m) => m.eta_minutes as number | null)
    .filter((v): v is number => v != null);
  const progresses = members.map((m) => (m.progress_pct as number) ?? 0);
  const avg_eta = etas.length ? Math.round(etas.reduce((a, b) => a + b, 0) / etas.length) : null;
  const avg_progress =
    progresses.length > 0 ? Math.round((progresses.reduce((a, b) => a + b, 0) / progresses.length) * 10) / 10 : 0;
  return { total, active, delayed, arrived, avg_eta_minutes: avg_eta, group_progress_pct: avg_progress };
}

export async function distanceAnalysis(trip_id: string): Promise<Array<Record<string, unknown>>> {
  const members = await getTripMembers(trip_id);
  const pairs: Array<{ ahead: string; behind: string; gap_km: number }> = [];
  for (let i = 0; i < members.length; i++) {
    const a = members[i];
    if (!a.location) continue;
    for (let j = i + 1; j < members.length; j++) {
      const b = members[j];
      if (!b.location) continue;
      const aLoc = a.location as { lat: number; lng: number };
      const bLoc = b.location as { lat: number; lng: number };
      const d = haversineKm(aLoc.lat, aLoc.lng, bLoc.lat, bLoc.lng);
      const aDist = a.distance_remaining as number;
      const bDist = b.distance_remaining as number;
      const ahead = aDist < bDist ? a : b;
      const behind = ahead === a ? b : a;
      pairs.push({ ahead: ahead.name as string, behind: behind.name as string, gap_km: Math.round(d * 100) / 100 });
    }
  }
  pairs.sort((x, y) => y.gap_km - x.gap_km);
  return pairs.slice(0, 10);
}

export async function regroupSuggestions(trip_id: string): Promise<Array<Record<string, unknown>>> {
  const members = await getTripMembers(trip_id);
  const with_loc = members.filter((m) => m.location);
  if (with_loc.length < 2) return [];
  const avg_lat = with_loc.reduce((s, m) => s + (m.location as { lat: number }).lat, 0) / with_loc.length;
  const avg_lng = with_loc.reduce((s, m) => s + (m.location as { lng: number }).lng, 0) / with_loc.length;
  const suggestions = [
    { name: 'Group Midpoint', type: 'midpoint', lat: avg_lat, lng: avg_lng, icon: 'MapPin' },
    { name: 'Nearest Restaurant', type: 'restaurant', lat: avg_lat + 0.005, lng: avg_lng + 0.005, icon: 'UtensilsCrossed' },
    { name: 'Fuel Station', type: 'fuel', lat: avg_lat - 0.004, lng: avg_lng + 0.003, icon: 'Fuel' },
    { name: 'Tea Stop', type: 'tea', lat: avg_lat + 0.003, lng: avg_lng - 0.004, icon: 'Coffee' },
    { name: 'Rest Area', type: 'rest', lat: avg_lat - 0.005, lng: avg_lng - 0.005, icon: 'Bed' },
  ];
  return suggestions.map((s) => ({
    ...s,
    per_member: with_loc.map((m) => {
      const loc = m.location as { lat: number; lng: number };
      return { name: m.name, distance_km: Math.round(haversineKm(loc.lat, loc.lng, s.lat, s.lng) * 100) / 100 };
    }),
  }));
}

export async function updateVehicle(trip_id: string, user_id: string, vehicle_type: string): Promise<{ ok: true; vehicle_type: string }> {
  await prisma.tripMember.update({
    where: { trip_id_user_id: { trip_id, user_id } },
    data: { vehicle_type },
  });
  return { ok: true, vehicle_type };
}
