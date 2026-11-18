import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { SOSIn, NearbyIn } from './sos.schema.js';
import * as sos from './sos.service.js';
import { assertApprovedTripAccess } from '../../utils/tripAccess.js';

async function verifyMember(trip_id: string, user_id: string): Promise<void> {
  await assertApprovedTripAccess(trip_id, user_id);
}

export async function triggerSosHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  await verifyMember(trip_id, user.user_id);
  const data = SOSIn.parse(request.body);
  const [result, err] = await sos.triggerSos(trip_id, user, data);
  if (err || !result) throw httpError(400, err ?? 'Invalid emergency_type');
  return result;
}

export async function listSosHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  await verifyMember(trip_id, requireUser(request).user_id);
  return sos.listSos(trip_id);
}

export async function resolveSosHandler(request: FastifyRequest) {
  const { trip_id, sos_id } = request.params as { trip_id: string; sos_id: string };
  const user = requireUser(request);
  await verifyMember(trip_id, user.user_id);
  const [result, err] = await sos.resolveSos(trip_id, sos_id, user);
  if (err || !result) throw httpError(404, err ?? 'SOS not found');
  return result;
}

export async function nearbyEmergencyPlacesHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  await verifyMember(trip_id, requireUser(request).user_id);
  const data = NearbyIn.parse(request.body);
  return sos.nearbyEmergencyPlaces(data.emergency_type, data.lat, data.lng, data.radius_m ?? 5000);
}
