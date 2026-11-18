// Backend Routes API proxy with in-memory cache.
// GET /api/maps/route?from_lat=..&from_lng=..&to_lat=..&to_lng=..&mode=driving
//
// Returns cached driving route + traffic-aware ETA. Cache TTL is short (2 min)
// to keep traffic reasonably fresh while dramatically cutting Google spend when
// many trip members request the same route.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { request as httpRequest } from 'undici';
import { authGuard } from '../middleware/auth.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { httpError } from '../utils/httpError.js';

const RouteQuery = z.object({
  from_lat: z.coerce.number(),
  from_lng: z.coerce.number(),
  to_lat: z.coerce.number(),
  to_lng: z.coerce.number(),
  mode: z.enum(['driving', 'walking', 'bicycling', 'transit']).optional().default('driving'),
});

interface RouteResult {
  distance_km: number | null;
  duration_min: number | null;
  duration_in_traffic_min: number | null;
  summary: string;
  polyline: string;
  from: { lat: number; lng: number };
  to: { lat: number; lng: number };
  source: 'google' | 'straight-line';
  cached_at: string;
}

const cache = new Map<string, { at: number; result: RouteResult }>();
const TTL_MS = 2 * 60 * 1000;

function keyFor(f: number, g: number, t: number, u: number, m: string): string {
  return `${f.toFixed(4)}|${g.toFixed(4)}|${t.toFixed(4)}|${u.toFixed(4)}|${m}`;
}

function straightLineFallback(fLat: number, fLng: number, tLat: number, tLng: number): RouteResult {
  const R = 6371;
  const dLat = ((tLat - fLat) * Math.PI) / 180;
  const dLng = ((tLng - fLng) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((fLat * Math.PI) / 180) * Math.cos((tLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  const km = R * 2 * Math.asin(Math.sqrt(a));
  return {
    distance_km: Math.round(km * 10) / 10,
    duration_min: Math.round((km / 45) * 60), // rough 45km/h avg
    duration_in_traffic_min: null,
    summary: 'Straight-line estimate',
    polyline: '',
    from: { lat: fLat, lng: fLng },
    to: { lat: tLat, lng: tLng },
    source: 'straight-line',
    cached_at: new Date().toISOString(),
  };
}

async function googleRoute(
  fLat: number, fLng: number, tLat: number, tLng: number, mode: string,
): Promise<RouteResult | null> {
  if (!env.GOOGLE_MAPS_API_KEY) return null;
  try {
    const url = new URL('https://maps.googleapis.com/maps/api/directions/json');
    url.searchParams.set('origin', `${fLat},${fLng}`);
    url.searchParams.set('destination', `${tLat},${tLng}`);
    url.searchParams.set('mode', mode);
    if (mode === 'driving') url.searchParams.set('departure_time', 'now');
    url.searchParams.set('key', env.GOOGLE_MAPS_API_KEY);
    const resp = await httpRequest(url.toString(), {
      method: 'GET',
      headersTimeout: 8000,
      bodyTimeout: 8000,
    });
    const data = (await resp.body.json()) as {
      status?: string;
      routes?: Array<{
        summary?: string;
        overview_polyline?: { points?: string };
        legs?: Array<{
          distance?: { value?: number };
          duration?: { value?: number };
          duration_in_traffic?: { value?: number };
        }>;
      }>;
      error_message?: string;
    };
    if (data.status !== 'OK' || !data.routes?.length) {
      if (data.error_message) logger.warn({ err: data.error_message, status: data.status }, 'Google Directions failed');
      return null;
    }
    const route = data.routes[0];
    const leg = route.legs?.[0];
    return {
      distance_km: leg?.distance?.value != null ? Math.round((leg.distance.value / 1000) * 10) / 10 : null,
      duration_min: leg?.duration?.value != null ? Math.round(leg.duration.value / 60) : null,
      duration_in_traffic_min: leg?.duration_in_traffic?.value != null
        ? Math.round(leg.duration_in_traffic.value / 60)
        : null,
      summary: route.summary ?? '',
      polyline: route.overview_polyline?.points ?? '',
      from: { lat: fLat, lng: fLng },
      to: { lat: tLat, lng: tLng },
      source: 'google',
      cached_at: new Date().toISOString(),
    };
  } catch (err) {
    logger.warn({ err }, 'Google Directions request threw');
    return null;
  }
}

export default async function mapsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/route', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const q = RouteQuery.parse(request.query);
    if (
      !Number.isFinite(q.from_lat) || !Number.isFinite(q.from_lng) ||
      !Number.isFinite(q.to_lat) || !Number.isFinite(q.to_lng)
    ) {
      throw httpError(400, 'Invalid coordinates');
    }
    const key = keyFor(q.from_lat, q.from_lng, q.to_lat, q.to_lng, q.mode);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) {
      return { ...hit.result, cache_hit: true };
    }
    const result =
      (await googleRoute(q.from_lat, q.from_lng, q.to_lat, q.to_lng, q.mode)) ??
      straightLineFallback(q.from_lat, q.from_lng, q.to_lat, q.to_lng);
    cache.set(key, { at: Date.now(), result });
    // simple LRU bound
    if (cache.size > 500) {
      const oldestKey = cache.keys().next().value as string | undefined;
      if (oldestKey) cache.delete(oldestKey);
    }
    return { ...result, cache_hit: false };
  });
}
