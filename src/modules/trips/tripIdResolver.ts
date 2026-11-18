import type { FastifyRequest } from 'fastify';
import { prisma } from '../../shared/database/prisma.client.js';
import { isValidTripId } from '../../utils/ids.js';

/**
 * Clients receive community trips with `trip_id` set to the public slug and the real primary
 * key in `db_trip_id`. Returns the primary key for either form; only an unambiguous slug match
 * is resolved, otherwise the input is returned unchanged.
 */
export async function resolveCanonicalTripId(raw: string): Promise<string> {
  if (!raw || isValidTripId(raw)) return raw;

  const direct = await prisma.trip.findUnique({ where: { trip_id: raw }, select: { trip_id: true } }).catch(() => null);
  if (direct) return raw;

  const matches = await prisma.trip
    .findMany({ where: { slug: raw }, select: { trip_id: true }, take: 2 })
    .catch(() => []);
  return matches.length === 1 ? matches[0].trip_id : raw;
}

/** preValidation hook: rewrites a slug `:trip_id` route param to the primary key for every `/api` route. */
export async function resolveTripIdParam(request: FastifyRequest): Promise<void> {
  const params = request.params as Record<string, string> | undefined;
  if (!params?.trip_id) return;
  params.trip_id = await resolveCanonicalTripId(params.trip_id);
}
