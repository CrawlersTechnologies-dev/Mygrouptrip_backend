import { genChecklistItemId } from '../../utils/ids.js';
import { tripManager } from '../../websocket/manager.js';
import { redisManager } from '../../utils/redisManager.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';
import type { Res, ItemInput, ItemUpdateInput } from './checklist.types.js';
import * as repo from './checklist.repository.js';

async function invalidateChecklistCache(trip_id: string): Promise<void> {
  await redisManager.del(`cache:trip:${trip_id}:checklist`).catch(() => {});
}

const TEMPLATES: Record<string, Array<[string, string]>> = {
  road_trip: [
    ['Fuel full tank', 'vehicle'],
    ['Tyre pressure check', 'vehicle'],
    ['First aid kit', 'safety'],
    ['Phone chargers', 'essentials'],
    ['Snacks & water', 'food'],
    ['Music playlist', 'fun'],
    ['Insurance & RC papers', 'documents'],
  ],
  trekking: [
    ['Hiking shoes', 'gear'],
    ['Trekking pole', 'gear'],
    ['Rain jacket', 'clothing'],
    ['Water 3L', 'food'],
    ['Torch + spare batteries', 'gear'],
    ['Sunscreen + cap', 'essentials'],
    ['First aid & meds', 'safety'],
  ],
  family_trip: [
    ["Kids' clothes & extras", 'clothing'],
    ['Milk / snacks for kids', 'food'],
    ['Medicines', 'safety'],
    ['Wet wipes', 'essentials'],
    ['Toys / entertainment', 'fun'],
    ['Documents (ID / bookings)', 'documents'],
  ],
  bike_ride: [
    ['Helmet & gloves', 'safety'],
    ['Rain gear', 'clothing'],
    ['Toolkit + puncture kit', 'vehicle'],
    ['Extra fuel bottle', 'vehicle'],
    ['Bungee cords', 'gear'],
    ['First aid', 'safety'],
  ],
  beach_trip: [
    ['Swimwear & towels', 'clothing'],
    ['Sunscreen SPF 50+', 'essentials'],
    ['Sunglasses & hat', 'essentials'],
    ['Waterproof phone pouch', 'gear'],
    ['Flip flops', 'clothing'],
  ],
  camping: [
    ['Tent & sleeping bag', 'gear'],
    ['Flashlight / Lantern', 'gear'],
    ['Fire starter / Lighter', 'gear'],
    ['Portable stove & cookset', 'food'],
    ['Bug spray / Insect repellent', 'safety'],
  ],
  general: [
    ['ID Cards / Passport', 'documents'],
    ['Phone & Chargers', 'essentials'],
    ['Clothes & Toiletries', 'clothing'],
    ['First Aid & Medications', 'safety'],
    ['Cash & Cards', 'essentials'],
  ],
};

async function broadcast(trip_id: string, event: string, data: Record<string, unknown>): Promise<void> {
  try {
    await tripManager.broadcast(trip_id, { type: event, data });
  } catch {
    /* ignore */
  }
}

async function isLeader(trip_id: string, user_id: string): Promise<boolean> {
  const trip = await repo.findTripById(trip_id);
  return Boolean(trip && trip.leader_id === user_id);
}

function serialize(i: {
  item_id: string;
  trip_id: string;
  title: string;
  category: string;
  created_by: string;
  created_by_name: string | null;
  created_at: Date;
  completions: unknown;
}): Record<string, unknown> {
  const comp = Array.isArray(i.completions) ? (i.completions as string[]) : [];
  return {
    item_id: i.item_id,
    trip_id: i.trip_id,
    title: i.title,
    category: i.category,
    created_by: i.created_by,
    created_by_name: i.created_by_name,
    created_at: i.created_at.toISOString(),
    completions: comp,
  };
}

function newItem(trip_id: string, title: string, category: string, user: AuthenticatedUser) {
  return {
    item_id: genChecklistItemId(),
    trip_id,
    title: title.trim().slice(0, 120),
    category: (category || 'General').toLowerCase().slice(0, 32),
    created_by: user.user_id,
    created_by_name: user.name,
    created_at: new Date(),
    completions: [],
  };
}

export async function createItem(
  trip_id: string,
  input: ItemInput,
  user: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  const doc = newItem(trip_id, input.title, input.category || 'General', user);
  const created = await repo.createChecklistItem(doc);
  const payload = serialize(created);
  await invalidateChecklistCache(trip_id);
  await broadcast(trip_id, 'checklist_created', payload);
  return [payload, null];
}

export async function applyTemplate(trip_id: string, template: string, user: AuthenticatedUser): Promise<Res<Array<Record<string, unknown>>>> {
  const key = (template ?? '').trim().toLowerCase().replace(/\s+/g, '_').replace(/-/g, '_');
  if (!(key in TEMPLATES)) {
    return [null, `Unknown template. Choose from: ${Object.keys(TEMPLATES).join(', ')}`];
  }
  if (!(await isLeader(trip_id, user.user_id))) return [null, 'Only the leader can apply a template'];
  const docs = TEMPLATES[key].map(([t, c]) => newItem(trip_id, t, c, user));
  if (docs.length === 0) return [[], null];

  for (const doc of docs) {
    await repo.createChecklistItem(doc);
  }
  const items = await repo.findChecklistItems(trip_id);
  const filtered = items.filter(i => docs.some(d => d.item_id === i.item_id));
  const payloads = filtered.map(serialize);
  await invalidateChecklistCache(trip_id);
  for (const p of payloads) await broadcast(trip_id, 'checklist_created', p);
  return [payloads, null];
}

export async function listItems(trip_id: string): Promise<Array<Record<string, unknown>>> {
  const cacheKey = `cache:trip:${trip_id}:checklist`;
  try {
    const cached = await redisManager.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch {
    /* fallback to db */
  }

  const rows = await repo.findChecklistItems(trip_id);
  const payloads = rows.map(serialize);

  await redisManager.set(cacheKey, JSON.stringify(payloads), 600).catch(() => {});
  return payloads;
}

export async function toggleCompletion(
  trip_id: string,
  item_id: string,
  user: AuthenticatedUser,
  done: boolean,
): Promise<Res<Record<string, unknown>>> {
  const item = await repo.findChecklistItemById(item_id, trip_id);
  if (!item) return [null, 'Item not found'];
  const completions = new Set(((item.completions as string[]) ?? []) as string[]);
  if (done) completions.add(user.user_id);
  else completions.delete(user.user_id);
  const updated = await repo.updateChecklistItem(item_id, { completions: Array.from(completions) });
  const payload = serialize(updated);
  await invalidateChecklistCache(trip_id);
  await broadcast(trip_id, 'checklist_updated', payload);
  return [payload, null];
}

export async function updateItem(
  trip_id: string,
  item_id: string,
  data: ItemUpdateInput,
  user: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  const item = await repo.findChecklistItemById(item_id, trip_id);
  if (!item) return [null, 'Item not found'];
  if (item.created_by !== user.user_id && !(await isLeader(trip_id, user.user_id))) {
    return [null, 'Only the creator or leader can edit this item'];
  }
  const update: Record<string, unknown> = {};
  if (data.title) update.title = String(data.title).trim().slice(0, 120);
  if (data.category) update.category = String(data.category).toLowerCase().slice(0, 32);
  if (Object.keys(update).length > 0) await repo.updateChecklistItem(item_id, update);
  const fresh = await repo.findChecklistItemById(item_id, trip_id);
  if (!fresh) return [null, 'Item not found'];
  const payload = serialize(fresh);
  await invalidateChecklistCache(trip_id);
  await broadcast(trip_id, 'checklist_updated', payload);
  return [payload, null];
}

export async function deleteItem(trip_id: string, item_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  const item = await repo.findChecklistItemById(item_id, trip_id);
  if (!item) return [null, 'Item not found'];
  if (item.created_by !== user.user_id && !(await isLeader(trip_id, user.user_id))) {
    return [null, 'Only the creator or leader can delete this item'];
  }
  await repo.deleteChecklistItem(item_id);
  await invalidateChecklistCache(trip_id);
  await broadcast(trip_id, 'checklist_deleted', { item_id });
  return [{ ok: true }, null];
}

export function listTemplates(): Record<string, Array<{ title: string; category: string }>> {
  const out: Record<string, Array<{ title: string; category: string }>> = {};
  for (const [k, items] of Object.entries(TEMPLATES)) {
    out[k] = items.map(([title, category]) => ({ title, category }));
  }
  return out;
}
