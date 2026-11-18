import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { ItemIn, ItemUpdate, ToggleIn, TemplateIn } from './checklist.schema.js';
import * as ck from './checklist.service.js';
import { assertApprovedTripAccess } from '../../utils/tripAccess.js';

async function verifyMember(trip_id: string, user_id: string): Promise<string> {
  const trip = await assertApprovedTripAccess(trip_id, user_id);
  return trip.trip_id;
}

export async function listItemsHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  return ck.listItems(resolvedTripId);
}

export async function createItemHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = ItemIn.parse(request.body);
  const [result, err] = await ck.createItem(resolvedTripId, data, user);
  if (err || !result) throw httpError(400, err ?? 'Invalid item');
  return result;
}

export async function toggleCompletionHandler(request: FastifyRequest) {
  const { trip_id, item_id } = request.params as { trip_id: string; item_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = ToggleIn.parse(request.body);
  const [result, err] = await ck.toggleCompletion(resolvedTripId, item_id, user, data.done);
  if (err || !result) throw httpError(404, err ?? 'Item not found');
  return result;
}

export async function updateItemHandler(request: FastifyRequest) {
  const { trip_id, item_id } = request.params as { trip_id: string; item_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = ItemUpdate.parse(request.body);
  const cleaned: { title?: string; category?: string } = {};
  if (data.title != null) cleaned.title = data.title;
  if (data.category != null) cleaned.category = data.category;
  const [result, err] = await ck.updateItem(resolvedTripId, item_id, cleaned, user);
  if (err || !result) {
    const low = (err ?? '').toLowerCase();
    throw httpError(low.includes('creator') || low.includes('leader') ? 403 : 404, err ?? 'Item not found');
  }
  return result;
}

export async function deleteItemHandler(request: FastifyRequest) {
  const { trip_id, item_id } = request.params as { trip_id: string; item_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const [result, err] = await ck.deleteItem(resolvedTripId, item_id, user);
  if (err || !result) {
    const low = (err ?? '').toLowerCase();
    throw httpError(low.includes('creator') || low.includes('leader') ? 403 : 404, err ?? 'Item not found');
  }
  return result;
}

export async function applyTemplateHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = TemplateIn.parse(request.body);
  const templateName = data.template || data.template_id || data.name || '';
  const [result, err] = await ck.applyTemplate(resolvedTripId, templateName, user);
  if (err || !result) throw httpError(400, err ?? 'Invalid template');
  return result;
}

export async function listTemplatesHandler() {
  return ck.listTemplates();
}
