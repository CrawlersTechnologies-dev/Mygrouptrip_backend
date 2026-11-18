import { prisma } from '../../../shared/database/prisma.client.js';
import type { TripMember, Location } from '@prisma/client';
import { normalizeTripRole } from '../../../shared/auth/rbac.service.js';
import { evaluateTripBookingStatus } from '../services/tripBooking.service.js';

export type Res<T> = [T | null, string | null];

export function tripToApi(t: any, options?: { includeInviteCode?: boolean }) {
  const isAgency = t.creator_type === 'PROFESSIONAL' || Boolean(t.host_profile_id);
  const agencyName = t.host_profile?.display_name || null;
  const agencyLogo = t.host_profile?.logo_url || null;
  const bookingEvaluation = evaluateTripBookingStatus(t);

  const primaryTripId = t.slug || t.trip_id;
  const res = {
    trip_id: primaryTripId,
    id: primaryTripId,
    db_trip_id: t.trip_id,
    ...(options?.includeInviteCode ? { invite_code: t.invite_code } : {}),
    leader_id: t.leader_id,
    status: t.status,
    visibility: t.visibility,
    join_mode: t.join_mode,
    max_members: t.max_members,
    joining_open: bookingEvaluation.joining_open,
    booking_status: bookingEvaluation.booking_status,
    booking_close_reason: bookingEvaluation.booking_close_reason,
    booking_close_label: bookingEvaluation.booking_close_label,
    is_auto_closed: bookingEvaluation.booking_status === 'CLOSED' && bookingEvaluation.booking_close_reason !== 'AGENCY_CLOSED',
    waitlist_enabled: t.waitlist_enabled,
    invite_link_enabled: t.invite_link_enabled,
    trip_code_enabled: t.trip_code_enabled,
    name: t.name,
    start_location: t.start_location,
    start_lat: t.start_lat,
    start_lng: t.start_lng,
    destination: t.destination,
    dest_lat: t.dest_lat,
    dest_lng: t.dest_lng,
    travel_date: t.travel_date,
    travel_time: t.travel_time,
    description: t.description,
    vehicle_type: t.vehicle_type,
    cover_url: t.cover_url,
    images: t.images || [],
    disabled_features: t.disabled_features || [],
    creator_type: t.creator_type || 'INDIVIDUAL',
    professional_type: t.professional_type || null,
    host_profile_id: t.host_profile_id || null,
    is_agency_trip: isAgency,
    agency_name: agencyName,
    agency_logo: agencyLogo,
    operator_slug: t.host_profile?.slug || null,
    host_display_name: agencyName,
    host_logo_url: agencyLogo,
    slug: t.slug || t.trip_id || null,
    public_trip_id: t.slug || t.trip_id || null,
    price_per_person: t.price_per_person,
    original_price: t.original_price != null ? Number(t.original_price) : 0,
    end_date: t.end_date,
    min_members: t.min_members,
    inclusions: t.inclusions || [],
    exclusions: t.exclusions || [],
    cancellation_policy: t.cancellation_policy,
    refund_policy: t.refund_policy,
    booking_deadline: t.booking_deadline,
    difficulty_level: t.difficulty_level,
    age_requirement: t.age_requirement,
    itinerary: t.itinerary,
    created_at: t.created_at,
  };
  return res;
}

export function memberToApi(m: TripMember) {
  return {
    trip_id: m.trip_id,
    user_id: m.user_id,
    name: m.name,
    picture: m.picture,
    role: normalizeTripRole(m.role),
    status: m.status,
    request_status: m.request_status ?? 'approved',
    vehicle_type: m.vehicle_type,
    joined_at: m.joined_at.toISOString(),
    requested_at: m.requested_at ? m.requested_at.toISOString() : m.joined_at.toISOString(),
  };
}

export function locToApi(l: Pick<Location, 'trip_id' | 'user_id' | 'lat' | 'lng' | 'speed' | 'heading' | 'ts'>) {
  return {
    trip_id: l.trip_id,
    user_id: l.user_id,
    lat: l.lat,
    lng: l.lng,
    speed: l.speed,
    heading: l.heading,
    ts: (l.ts instanceof Date ? l.ts : new Date(l.ts)).toISOString(),
  };
}

export async function latestLocationsByUser(trip_id: string, user_ids: string[]): Promise<Record<string, Record<string, unknown>>> {
  if (user_ids.length === 0) return {};
  const rows = await prisma.$queryRawUnsafe<Array<Location>>(
    `SELECT DISTINCT ON (user_id) trip_id, user_id, lat, lng, speed, heading, ts
     FROM locations
     WHERE trip_id = $1 AND user_id = ANY($2::text[])
     ORDER BY user_id, ts DESC`,
    trip_id,
    user_ids,
  );
  const out: Record<string, Record<string, unknown>> = {};
  for (const r of rows) {
    out[r.user_id] = locToApi(r);
  }
  return out;
}
