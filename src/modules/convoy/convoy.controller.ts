import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { assertApprovedTripAccess } from '../../utils/tripAccess.js';
import { ConvoyOrderIn } from './convoy.schema.js';
import * as cs from './convoy.service.js';

async function verifyMember(trip_id: string, user_id: string): Promise<string> {
  const trip = await assertApprovedTripAccess(trip_id, user_id);
  return trip.trip_id;
}

export async function convoySummaryHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  return cs.convoySummary(resolvedTripId);
}

export async function startConvoyHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  const [result, err] = await cs.startConvoy(resolvedTripId, requireUser(request));
  if (err || !result) throw httpError(403, err ?? 'Only the leader can start convoy mode');
  return result;
}

export async function stopConvoyHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  const [result, err] = await cs.stopConvoy(resolvedTripId, requireUser(request));
  if (err || !result) throw httpError(403, err ?? 'Only the leader can stop convoy mode');
  return result;
}

export async function updateOrderHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  const data = ConvoyOrderIn.parse(request.body);
  const [result, err] = await cs.updateOrder(resolvedTripId, data.order, requireUser(request));
  if (err || !result) throw httpError(403, err ?? 'Only the leader can change convoy order');
  return result;
}

export async function listEventsHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  return cs.listEvents(resolvedTripId);
}
