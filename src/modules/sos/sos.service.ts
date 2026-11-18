import { addTripActivity } from '../../services/tripActivityService.js';
import { addNotification } from '../notifications/notifications.service.js';
import { genSosId } from '../../utils/ids.js';
import { trackManager, notifManager } from '../../websocket/manager.js';
import * as placesService from '../../services/placesService.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';
import type { Res, SOSInput } from './sos.types.js';
import * as repo from './sos.repository.js';

const VALID_TYPES = new Set(['accident', 'medical', 'vehicle_breakdown', 'unsafe_situation', 'general', 'police', 'hospital', 'fire', 'breakdown', 'other']);
const PLACES_FOR: Record<string, string[]> = {
  accident: ['hospital', 'police'],
  medical: ['hospital', 'police'],
  hospital: ['hospital'],
  police: ['police'],
  fire: ['police'],
  breakdown: ['police'],
  other: ['police'],
  vehicle_breakdown: ['police'],
  unsafe_situation: ['police'],
  general: ['police'],
};
const EMERGENCY_LABEL: Record<string, string> = {
  accident: '🚨 ACCIDENT',
  medical: '🚑 MEDICAL EMERGENCY',
  hospital: '🚑 MEDICAL EMERGENCY',
  police: '👮 POLICE ASSISTANCE',
  fire: '🚒 FIRE EMERGENCY',
  breakdown: '🛠️ VEHICLE BREAKDOWN',
  other: '🆘 EMERGENCY',
  vehicle_breakdown: '🛠️ VEHICLE BREAKDOWN',
  unsafe_situation: '⚠️ UNSAFE SITUATION',
  general: '🆘 EMERGENCY',
};

function serialize(s: {
  sos_id: string;
  trip_id: string;
  user_id: string;
  user_name: string | null;
  emergency_type: string;
  lat: number;
  lng: number;
  note: string;
  status: string;
  resolved_at: Date | null;
  resolved_by: string | null;
  created_at: Date;
}): Record<string, unknown> {
  return {
    sos_id: s.sos_id,
    trip_id: s.trip_id,
    user_id: s.user_id,
    user_name: s.user_name,
    emergency_type: s.emergency_type,
    lat: s.lat,
    lng: s.lng,
    note: s.note,
    status: s.status,
    resolved_at: s.resolved_at ? s.resolved_at.toISOString() : null,
    resolved_by: s.resolved_by,
    created_at: s.created_at.toISOString(),
  };
}

export async function triggerSos(
  trip_id: string,
  user: AuthenticatedUser,
  payload: SOSInput,
): Promise<Res<Record<string, unknown>>> {
  const et = (payload.emergency_type ?? 'general').toLowerCase();
  if (!VALID_TYPES.has(et)) return [null, 'Invalid emergency_type'];
  if (payload.lat == null || payload.lng == null) return [null, 'Location is required for SOS'];

  const created = await repo.createSOSEvent({
    sos_id: genSosId(),
    trip_id,
    user_id: user.user_id,
    user_name: user.name,
    emergency_type: et,
    lat: Number(payload.lat),
    lng: Number(payload.lng),
    note: (payload.note ?? '').slice(0, 500),
    status: 'active',
  });
  const doc = serialize(created);

  const label = EMERGENCY_LABEL[et] ?? '🆘 EMERGENCY';
  const msg = `${label} — ${user.name} needs help in this trip`;
  try {
    await trackManager.broadcast(trip_id, { type: 'sos', data: doc });
  } catch {
    /* ignore */
  }
  const members = await repo.findTripMembers(trip_id);
  for (const m of members) {
    if (m.user_id !== user.user_id) {
      await addNotification(m.user_id, trip_id, 'sos_triggered', msg);
      try {
        await notifManager.sendToUser(m.user_id, { type: 'sos_alert', data: doc });
      } catch {
        /* ignore */
      }
    }
  }
  await addTripActivity(trip_id, 'sos_triggered', `${user.name} triggered SOS (${et})`, user.user_id);
  return [doc, null];
}

export async function listSos(trip_id: string): Promise<Array<Record<string, unknown>>> {
  const rows = await repo.findTripSOSEvents(trip_id);
  return rows.map(serialize);
}

export async function getSos(sos_id: string, trip_id: string): Promise<Record<string, unknown> | null> {
  const s = await repo.findSOSById(sos_id, trip_id);
  return s ? serialize(s) : null;
}

export async function resolveSos(trip_id: string, sos_id: string, user: AuthenticatedUser): Promise<Res<Record<string, unknown>>> {
  const sos = await repo.findSOSById(sos_id, trip_id);
  if (!sos) return [null, 'SOS not found'];
  if (sos.status === 'resolved') return [serialize(sos), null];
  const updated = await repo.resolveSOSEvent(sos_id, user.user_id);
  await addTripActivity(trip_id, 'sos_resolved', `${user.name} marked SOS as resolved`, user.user_id);
  try {
    await trackManager.broadcast(trip_id, {
      type: 'sos_resolved',
      data: { sos_id, trip_id, resolved_by: user.user_id },
    });
  } catch {
    /* ignore */
  }
  return [serialize(updated), null];
}

export async function nearbyEmergencyPlaces(emergency_type: string, lat: number, lng: number, radius_m = 5000): Promise<Record<string, unknown>> {
  const et = VALID_TYPES.has(emergency_type) ? emergency_type : 'general';
  return placesService.nearby(lat, lng, PLACES_FOR[et] ?? ['police'], radius_m);
}
