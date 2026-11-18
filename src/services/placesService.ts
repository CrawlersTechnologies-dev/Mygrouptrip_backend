import { request as httpRequest } from 'undici';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

const GOOGLE_TYPE_MAP: Record<string, string> = { hospital: 'hospital', police: 'police' };
const OSM_AMENITY_MAP: Record<string, string> = { hospital: 'hospital', police: 'police' };

function distMeters(a_lat: number, a_lng: number, b_lat: number, b_lng: number): number {
  const R = 6371.0;
  const d_lat = ((b_lat - a_lat) * Math.PI) / 180;
  const d_lng = ((b_lng - a_lng) * Math.PI) / 180;
  const a =
    Math.sin(d_lat / 2) ** 2 +
    Math.cos((a_lat * Math.PI) / 180) * Math.cos((b_lat * Math.PI) / 180) * Math.sin(d_lng / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a)) * 1000;
}

async function googleNearby(lat: number, lng: number, place_type: string, radius_m: number): Promise<Array<Record<string, unknown>>> {
  if (!env.GOOGLE_MAPS_API_KEY) return [];
  try {
    const url = new URL('https://maps.googleapis.com/maps/api/place/nearbysearch/json');
    url.searchParams.set('location', `${lat},${lng}`);
    url.searchParams.set('radius', String(radius_m));
    url.searchParams.set('type', GOOGLE_TYPE_MAP[place_type] ?? place_type);
    url.searchParams.set('key', env.GOOGLE_MAPS_API_KEY);
    const resp = await httpRequest(url.toString(), { method: 'GET', headersTimeout: 8000, bodyTimeout: 8000 });
    const data = (await resp.body.json()) as { status?: string; results?: Array<Record<string, unknown>> };
    if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') return [];
    const results: Array<Record<string, unknown>> = [];
    for (const p of (data.results ?? []).slice(0, 20)) {
      const geom = ((p.geometry as { location?: { lat: number; lng: number } } | undefined)?.location ?? {}) as { lat?: number; lng?: number };
      results.push({
        name: p.name,
        lat: geom.lat,
        lng: geom.lng,
        address: p.vicinity ?? p.formatted_address ?? '',
        rating: p.rating,
        place_id: p.place_id,
        source: 'google',
        place_type,
      });
    }
    return results;
  } catch (err) {
    logger.warn({ err }, 'Google nearby search failed');
    return [];
  }
}

async function osmNearby(lat: number, lng: number, place_type: string, radius_m: number): Promise<Array<Record<string, unknown>>> {
  const amenity = OSM_AMENITY_MAP[place_type] ?? place_type;
  const query = `
    [out:json][timeout:25];
    (
      node["amenity"="${amenity}"](around:${radius_m},${lat},${lng});
      way["amenity"="${amenity}"](around:${radius_m},${lat},${lng});
      relation["amenity"="${amenity}"](around:${radius_m},${lat},${lng});
    );
    out center;
  `;
  try {
    const url = new URL(env.OVERPASS_URL);
    url.searchParams.set('data', query);
    const resp = await httpRequest(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'mygrouptrip/1.0' },
      headersTimeout: 20_000,
      bodyTimeout: 20_000,
    });
    if (resp.statusCode < 200 || resp.statusCode >= 300) {
      logger.warn({ status: resp.statusCode }, 'Overpass returned non-2xx');
      return [];
    }
    const data = (await resp.body.json()) as { elements?: Array<Record<string, unknown>> };
    const out: Array<Record<string, unknown>> = [];
    for (const el of (data.elements ?? []).slice(0, 20)) {
      const tags = ((el.tags as Record<string, string>) ?? {}) as Record<string, string>;
      let p_lat: number | undefined;
      let p_lng: number | undefined;
      if (el.type === 'node') {
        p_lat = el.lat as number;
        p_lng = el.lon as number;
      } else {
        const center = (el.center as { lat?: number; lon?: number }) ?? {};
        p_lat = center.lat;
        p_lng = center.lon;
      }
      if (p_lat == null || p_lng == null) continue;
      const parts = [tags['addr:housenumber'], tags['addr:street'], tags['addr:city'], tags['addr:state']].filter(Boolean);
      out.push({
        name: tags.name ?? tags.operator ?? amenity[0].toUpperCase() + amenity.slice(1),
        lat: p_lat,
        lng: p_lng,
        address: parts.join(', '),
        phone: tags.phone ?? tags['contact:phone'],
        source: 'osm',
        place_type,
      });
    }
    return out;
  } catch (err) {
    logger.warn({ err }, 'Overpass nearby search failed');
    return [];
  }
}

export async function nearby(lat: number, lng: number, types: string[], radius_m = 5000): Promise<Record<string, Array<Record<string, unknown>>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const t of types) {
    const google_results = await googleNearby(lat, lng, t, radius_m);
    let results = google_results;
    if (results.length === 0) results = await osmNearby(lat, lng, t, radius_m);
    for (const r of results) {
      if (r.lat != null && r.lng != null) {
        r.distance_m = Math.round(distMeters(lat, lng, r.lat as number, r.lng as number));
      }
    }
    results.sort((a, b) => ((a.distance_m as number) ?? 1e9) - ((b.distance_m as number) ?? 1e9));
    out[t] = results.slice(0, 15);
  }
  return out;
}
