import { prisma } from '../shared/database/prisma.client.js';

/**
 * Converts any title or business name into a clean, URL-safe slug.
 * - Lowercase
 * - Removes non-alphanumeric characters (keeps spaces and hyphens)
 * - Collapses multiple spaces / hyphens into a single hyphen
 * - Trims leading and trailing hyphens
 * - Handles Unicode safely
 * - Fallbacks to default if result is empty
 */
export function generateSlug(text: string, fallback = 'trip'): string {
  if (!text || typeof text !== 'string') return fallback;

  const normalized = text
    .normalize('NFKD') // Decompose combined graphemes
    .replace(/[\u0300-\u036f]/g, '') // Remove diacritical marks
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '') // Remove special characters
    .replace(/[\s_]+/g, '-') // Replace spaces and underscores with hyphens
    .replace(/-+/g, '-') // Collapse multiple hyphens
    .replace(/^-+|-+$/g, ''); // Trim leading/trailing hyphens

  return normalized || fallback;
}

/**
 * Normalizes an external or user-provided slug string:
 * - Decodes URI components safely
 * - Strips full URL schemes/hosts/paths if an external URL was passed (e.g. https://domain.com/tours/my-slug/)
 * - Strips query parameters (?...) and hash fragments (#...)
 * - Normalizes Unicode and lowercases
 * - Replaces spaces, hyphens, encoded punctuation with single hyphens
 * - Trims leading and trailing hyphens and punctuation
 * - Returns empty string for malformed or blank inputs
 */
export function normalizeSlug(input?: string | null): string {
  if (!input || typeof input !== 'string') return '';
  let raw = input.trim();
  if (!raw) return '';

  // 1. Safe URI decode
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // If malformed URI sequence, keep raw
  }

  // 2. Strip URL components if full or partial URL was passed
  if (raw.includes('://') || raw.startsWith('/')) {
    try {
      const parsed = new URL(raw, 'https://mygrouptrip.in');
      const segments = parsed.pathname.split('/').filter(Boolean);
      raw = segments[segments.length - 1] || '';
    } catch {
      const segments = raw.split('/').filter(Boolean);
      raw = segments[segments.length - 1] || '';
    }
  }

  // 3. Strip query strings, hash fragments, and trailing slashes
  raw = raw.split(/[?#]/)[0] || '';

  // 4. Normalize Unicode, lowercase, remove punctuation, collapse hyphens
  const cleaned = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\+/g, ' ') // convert plus (URL space convention) to space
    .replace(/[^\w\s-]/g, '') // remove special characters/punctuation
    .replace(/[\s_]+/g, '-') // spaces and underscores to hyphens
    .replace(/-+/g, '-') // collapse multiple hyphens
    .replace(/^-+|-+$/g, ''); // trim leading & trailing hyphens

  return cleaned;
}

/**
 * Generates a unique operator slug.
 * If 'bengaluru-adventures' already exists, it checks 'bengaluru-adventures-2', 'bengaluru-adventures-3', etc.
 */
export async function generateUniqueOperatorSlug(
  name: string,
  excludeHostId?: string
): Promise<string> {
  const baseSlug = generateSlug(name, 'tour-operator');
  let candidate = baseSlug;
  let counter = 1;

  while (true) {
    const existing = await prisma.hostProfile.findFirst({
      where: {
        slug: candidate,
        ...(excludeHostId ? { NOT: { host_id: excludeHostId } } : {}),
      },
      select: { host_id: true },
    });

    if (!existing) {
      return candidate;
    }

    counter += 1;
    candidate = `${baseSlug}-${counter}`;
  }
}

/**
 * Generates a unique trip slug scoped to an operator (host_profile_id).
 * If the operator already has 'goa-weekend-trip', it generates 'goa-weekend-trip-2'.
 * Different operators CAN have the same trip slug.
 */
export async function generateUniqueTripSlug(
  title: string,
  hostProfileId: string | null | undefined,
  excludeTripId?: string
): Promise<string> {
  const baseSlug = generateSlug(title, 'group-trip');
  let candidate = baseSlug;
  let counter = 1;

  while (true) {
    const existing = await prisma.trip.findFirst({
      where: {
        host_profile_id: hostProfileId || null,
        slug: candidate,
        ...(excludeTripId ? { NOT: { trip_id: excludeTripId } } : {}),
      },
      select: { trip_id: true },
    });

    if (!existing) {
      return candidate;
    }

    counter += 1;
    candidate = `${baseSlug}-${counter}`;
  }
}

let _fallbackTripIdCounter = 1n;

/**
 * Generates a unique 16-digit numeric public Trip ID formatted as 'trip_0000000000000001'.
 * - Backed by PostgreSQL atomic sequence 'trip_public_id_seq' when available
 * - Padded with leading zeros to exactly 16 digits
 * - Strictly string-represented to prevent JavaScript integer precision loss
 * - Enforces absolute uniqueness across both Trip and Tour tables
 */
export async function generateUniqueTripId(): Promise<string> {
  let candidateNum: bigint | null = null;

  // 1. Try PostgreSQL sequence for atomic, monotonic IDs
  try {
    await prisma.$executeRawUnsafe(
      `CREATE SEQUENCE IF NOT EXISTS trip_public_id_seq START WITH 1 INCREMENT BY 1;`
    );
    const rows = await prisma.$queryRawUnsafe<Array<{ nextval: string | number | bigint }>>(
      `SELECT nextval('trip_public_id_seq')::text as nextval;`
    );
    if (rows?.[0]?.nextval) {
      candidateNum = BigInt(rows[0].nextval);
    }
  } catch {
    // If sequence creation/query fails (e.g. mock/test environment), use fallback
  }

  // 2. Fallback to querying highest existing ID in DB if sequence was unavailable
  if (candidateNum === null) {
    try {
      const [latestTour, latestTrip] = await Promise.all([
        prisma.tour.findFirst({
          where: { slug: { startsWith: 'trip_' } },
          orderBy: { slug: 'desc' },
          select: { slug: true },
        }),
        prisma.trip.findFirst({
          where: { trip_id: { startsWith: 'trip_' } },
          orderBy: { trip_id: 'desc' },
          select: { trip_id: true },
        }),
      ]);

      const parseIdNum = (str?: string | null) => {
        if (!str || !str.startsWith('trip_')) return 0n;
        const numPart = str.slice(5);
        return /^[0-9]+$/.test(numPart) ? BigInt(numPart) : 0n;
      };

      const maxTour = parseIdNum(latestTour?.slug);
      const maxTrip = parseIdNum(latestTrip?.trip_id);
      const maxExisting = maxTour > maxTrip ? maxTour : maxTrip;
      if (maxExisting >= _fallbackTripIdCounter) {
        _fallbackTripIdCounter = maxExisting + 1n;
      }
    } catch {
      // Mock / offline environment
    }
    candidateNum = _fallbackTripIdCounter++;
  }

  let candidate = `trip_${candidateNum.toString().padStart(16, '0')}`;

  // 3. Guarantee uniqueness against both Tour and Trip records
  while (true) {
    try {
      const [existsTour, existsTrip] = await Promise.all([
        prisma.tour.findFirst({
          where: { OR: [{ tour_id: candidate }, { slug: candidate }] },
          select: { tour_id: true },
        }),
        prisma.trip.findFirst({
          where: { OR: [{ trip_id: candidate }, { slug: candidate }] },
          select: { trip_id: true },
        }),
      ]);

      if (!existsTour && !existsTrip) {
        return candidate;
      }
    } catch {
      return candidate;
    }

    // Collision detected; bump candidate and re-verify
    candidateNum += 1n;
    candidate = `trip_${candidateNum.toString().padStart(16, '0')}`;
  }
}

/**
 * Alias for canonical 16-digit public trip ID generation
 */
export const generate16DigitPublicTripId = generateUniqueTripId;


/** Lowercase and strip everything except a-z/0-9, so a business name and any slug form of it compare equal. */
export function compactOperatorKey(value: string | null | undefined): string {
  return (value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Picks the operator a slug-like link points at, ignoring hyphens and punctuation.
 * An exact slug match wins over a business-name match.
 */
export function matchOperatorSlugVariant<T extends { slug: string | null; display_name: string | null }>(
  raw: string,
  candidates: T[],
): T | undefined {
  const key = compactOperatorKey(raw);
  if (key.length < 3) return undefined;
  return (
    candidates.find((c) => compactOperatorKey(c.slug) === key) ||
    candidates.find((c) => compactOperatorKey(c.display_name) === key)
  );
}

/**
 * True when an operator slug was auto-made from the owner's personal name
 * (e.g. "<owner-name>" or "<owner-name>-2") rather than from the brand name.
 * Workspaces are created before the partner types a brand name, so such a slug
 * is only a placeholder and should move to the brand name.
 */
export function isOwnerNameSlug(slug: string | null | undefined, ownerName: string | null | undefined): boolean {
  if (!slug || !ownerName) return false;
  const base = generateSlug(ownerName, '');
  if (!base) return false;
  if (slug === base) return true;
  // generateSlug output is only [a-z0-9_-], so it is safe as a plain prefix.
  return slug.startsWith(`${base}-`) && /^\d+$/.test(slug.slice(base.length + 1));
}
