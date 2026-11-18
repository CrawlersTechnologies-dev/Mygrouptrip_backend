import { z } from 'zod';
import type { WishlistItemType } from '@prisma/client';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { DEPARTURE_STATUSES, operableHostStatusFilter } from '../../utils/roles.js';
import { resolveCanonicalTripId } from '../trips/tripIdResolver.js';

export const MAX_WISHLIST_MERGE_ITEMS = 100;

const ItemIdSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, 'Invalid item id');

export const WishlistItemInputSchema = z.object({
  item_type: z.enum(['TOUR', 'TRIP']),
  item_id: ItemIdSchema,
});

export const WishlistMergeSchema = z.object({
  items: z.array(WishlistItemInputSchema).max(MAX_WISHLIST_MERGE_ITEMS),
});

export type WishlistItemInput = z.infer<typeof WishlistItemInputSchema>;

/** Public card data only. Trips are identified by their public slug when one exists. */
export interface WishlistEntry {
  key: string;
  item_type: WishlistItemType;
  item_id: string;
  title: string;
  image: string | null;
  price: number | null;
  slug: string | null;
  operator_slug: string | null;
  is_community: boolean;
  creator_type: string;
  saved_at: string;
}

// Trips visible to the public wishlist; private, draft, cancelled and archived trips are excluded.
const HIDDEN_TRIP_STATUSES = ['cancelled', 'archived', 'draft'];

const tourSelect = {
  tour_id: true,
  slug: true,
  title: true,
  cover_image_url: true,
  gallery_images: true,
  base_price: true,
  host: { select: { slug: true } },
} as const;

const tripSelect = {
  trip_id: true,
  slug: true,
  name: true,
  cover_url: true,
  images: true,
  price_per_person: true,
  creator_type: true,
  host_profile_id: true,
  host_profile: { select: { slug: true } },
} as const;

function visibleTourWhere() {
  return { status: 'PUBLISHED', host: operableHostStatusFilter() };
}

function visibleTripWhere() {
  return { visibility: 'public', status: { notIn: HIDDEN_TRIP_STATUSES } };
}

/** Lowest future OPEN departure price, else the tour's base price, else hidden. */
async function tourPrices(tourIds: string[]): Promise<Map<string, number>> {
  if (tourIds.length === 0) return new Map();
  const departures = await prisma.departure.findMany({
    where: { tour_id: { in: tourIds }, status: DEPARTURE_STATUSES.OPEN, start_date: { gt: new Date() } },
    select: { tour_id: true, price_paise: true },
  });
  const lowest = new Map<string, number>();
  for (const d of departures) {
    const inr = Number(d.price_paise) / 100;
    if (!(inr > 0)) continue;
    const current = lowest.get(d.tour_id);
    if (current === undefined || inr < current) lowest.set(d.tour_id, inr);
  }
  return lowest;
}

type TourRow = { tour_id: string; slug: string; title: string; cover_image_url: string; gallery_images: string[]; base_price: number; host: { slug: string | null } | null };
type TripRow = { trip_id: string; slug: string | null; name: string; cover_url: string | null; images: string[]; price_per_person: number | null; creator_type: string; host_profile_id: string | null; host_profile: { slug: string | null } | null };

function tourEntry(tour: TourRow, prices: Map<string, number>, savedAt: Date): WishlistEntry {
  const publicId = tour.slug || tour.tour_id;
  const fallback = tour.base_price > 0 ? tour.base_price : null;
  return {
    key: `tour:${publicId}`,
    item_type: 'TOUR',
    item_id: publicId,
    title: tour.title,
    image: tour.cover_image_url || tour.gallery_images[0] || null,
    price: prices.get(tour.tour_id) ?? fallback,
    slug: tour.slug || null,
    operator_slug: tour.host?.slug || null,
    is_community: false,
    creator_type: 'PROFESSIONAL',
    saved_at: savedAt.toISOString(),
  };
}

function tripEntry(trip: TripRow, savedAt: Date): WishlistEntry {
  const publicId = trip.slug || trip.trip_id;
  const isCommunity = trip.creator_type !== 'PROFESSIONAL' && !trip.host_profile_id;
  return {
    key: `trip:${publicId}`,
    item_type: 'TRIP',
    item_id: publicId,
    title: trip.name,
    image: trip.cover_url || trip.images[0] || null,
    price: trip.price_per_person && trip.price_per_person > 0 ? trip.price_per_person : null,
    slug: trip.slug || null,
    operator_slug: trip.host_profile?.slug || null,
    is_community: isCommunity,
    creator_type: trip.creator_type,
    saved_at: savedAt.toISOString(),
  };
}

/** Canonical stored ID for a visible item, or null when it does not exist or is not public. */
async function resolveVisible(input: WishlistItemInput): Promise<{ canonicalId: string; entry: (savedAt: Date) => Promise<WishlistEntry> } | null> {
  if (input.item_type === 'TOUR') {
    const tour = await prisma.tour.findFirst({
      where: { OR: [{ tour_id: input.item_id }, { slug: input.item_id }], ...visibleTourWhere() },
      select: tourSelect,
    });
    if (!tour) return null;
    return {
      canonicalId: tour.tour_id,
      entry: async (savedAt) => tourEntry(tour, await tourPrices([tour.tour_id]), savedAt),
    };
  }
  const tripId = await resolveCanonicalTripId(input.item_id);
  const trip = await prisma.trip.findFirst({ where: { trip_id: tripId, ...visibleTripWhere() }, select: tripSelect });
  if (!trip) return null;
  return { canonicalId: trip.trip_id, entry: async (savedAt) => tripEntry(trip, savedAt) };
}

/** Canonical ID regardless of visibility, so hidden items can still be removed. */
async function resolveAnyCanonicalId(input: WishlistItemInput): Promise<string> {
  if (input.item_type === 'TOUR') {
    const tour = await prisma.tour.findFirst({
      where: { OR: [{ tour_id: input.item_id }, { slug: input.item_id }] },
      select: { tour_id: true },
    });
    return tour?.tour_id ?? input.item_id;
  }
  return resolveCanonicalTripId(input.item_id);
}

export class WishlistService {
  /** Saved items that are still public. Hidden or deleted items are omitted, not removed. */
  static async list(userId: string): Promise<WishlistEntry[]> {
    const rows = await prisma.wishlistItem.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      select: { item_type: true, item_id: true, created_at: true },
    });
    const tourIds = rows.filter((r) => r.item_type === 'TOUR').map((r) => r.item_id);
    const tripIds = rows.filter((r) => r.item_type === 'TRIP').map((r) => r.item_id);

    const [tours, trips, prices] = await Promise.all([
      tourIds.length
        ? prisma.tour.findMany({ where: { tour_id: { in: tourIds }, ...visibleTourWhere() }, select: tourSelect })
        : Promise.resolve([] as TourRow[]),
      tripIds.length
        ? prisma.trip.findMany({ where: { trip_id: { in: tripIds }, ...visibleTripWhere() }, select: tripSelect })
        : Promise.resolve([] as TripRow[]),
      tourPrices(tourIds),
    ]);
    const tourById = new Map(tours.map((t) => [t.tour_id, t]));
    const tripById = new Map(trips.map((t) => [t.trip_id, t]));

    const entries: WishlistEntry[] = [];
    for (const row of rows) {
      if (row.item_type === 'TOUR') {
        const tour = tourById.get(row.item_id);
        if (tour) entries.push(tourEntry(tour, prices, row.created_at));
      } else {
        const trip = tripById.get(row.item_id);
        if (trip) entries.push(tripEntry(trip, row.created_at));
      }
    }
    return entries;
  }

  static async add(userId: string, input: WishlistItemInput): Promise<WishlistEntry> {
    const resolved = await resolveVisible(input);
    if (!resolved) throw httpError(404, 'This trip is no longer available to save.');
    const row = await prisma.wishlistItem.upsert({
      where: { user_id_item_type_item_id: { user_id: userId, item_type: input.item_type, item_id: resolved.canonicalId } },
      create: { user_id: userId, item_type: input.item_type, item_id: resolved.canonicalId },
      update: {},
      select: { created_at: true },
    });
    return resolved.entry(row.created_at);
  }

  static async remove(userId: string, input: WishlistItemInput): Promise<{ removed: number }> {
    const canonicalId = await resolveAnyCanonicalId(input);
    const { count } = await prisma.wishlistItem.deleteMany({
      where: { user_id: userId, item_type: input.item_type, item_id: { in: [...new Set([canonicalId, input.item_id])] } },
    });
    return { removed: count };
  }

  /**
   * Idempotent guest-to-account merge. Unavailable items are reported back and never stored,
   * so the client can drop them; everything else is upserted on the unique key.
   */
  static async merge(userId: string, items: WishlistItemInput[]) {
    const seen = new Set<string>();
    const accepted: WishlistItemInput[] = [];
    const rejected: Array<WishlistItemInput & { reason: 'unavailable' }> = [];
    const toStore: Array<{ item_type: WishlistItemType; item_id: string }> = [];

    for (const item of items) {
      const dedupeKey = `${item.item_type}:${item.item_id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const resolved = await resolveVisible(item);
      if (!resolved) {
        rejected.push({ ...item, reason: 'unavailable' });
        continue;
      }
      accepted.push(item);
      toStore.push({ item_type: item.item_type, item_id: resolved.canonicalId });
    }

    if (toStore.length) {
      await prisma.wishlistItem.createMany({
        data: toStore.map((i) => ({ user_id: userId, ...i })),
        skipDuplicates: true,
      });
    }
    return { items: await WishlistService.list(userId), accepted, rejected };
  }
}
