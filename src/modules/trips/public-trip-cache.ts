import { overlayDepartureInventory } from '../tours/seat-inventory.js';
import { tourDepartureFields } from './utils/tourDeparture.js';
import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { prisma } from "../../shared/database/prisma.client.js";
import { redisManager } from "../../utils/redisManager.js";
import { operableHostStatusFilter, TOUR_STATUSES, HOST_STATUSES } from "../../utils/roles.js";

const PREFIX = "cache:public-tour-detail:v1";
const GENERATION_KEY = `${PREFIX}:generation`;
const TTL_SECONDS = 30;
const CACHE_BUDGET_MS = 75;
type Summary = Record<string, unknown>;
type Envelope = {
  tourId: string;
  hostId: string;
  revision: string;
  data: Summary;
};
const inFlight = new Map<string, Promise<Summary | null>>();

// An optional cache must never extend a request by a Redis retry/connection timeout.
async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Public trip cache timed out")),
          CACHE_BUDGET_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const generation = () => bounded(redisManager.getStrict(GENERATION_KEY));
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Small authoritative gate; never trust cached publication, host access or inventory. */
async function currentRevision(
  tourId: string,
  hostId: string,
): Promise<string | null> {
  const tour = await prisma.tour.findFirst({
    where: {
      tour_id: tourId,
      host_id: hostId,
      status: { equals: TOUR_STATUSES.PUBLISHED, mode: "insensitive" },
      host: operableHostStatusFilter(),
    },
    select: {
      updated_at: true,
      host: { select: { updated_at: true } },
      departures: {
        orderBy: { departure_id: "asc" },
        select: {
          departure_id: true,
          status: true,
          start_date: true,
          end_date: true,
          price_paise: true,
          total_seats: true,
          booked_seats: true,
        },
      },
    },
  });
  if (!tour) return null;
  return hash([
    tour.updated_at,
    tour.host.updated_at,
    new Date().toISOString().slice(0, 10),
    tour.departures.map((d) => [
      d.departure_id,
      d.status,
      d.start_date,
      d.end_date,
      String(d.price_paise),
      d.total_seats,
      d.booked_seats,
    ]),
  ]);
}

/** Shared Redis cache for canonical anonymous tours only; private/member responses bypass it. */
async function readCachedPublicTripDetail(
  identity: string[],
  userId: string | undefined,
  load: () => Promise<Summary | null>,
): Promise<Summary | null> {
  if (userId) return load();
  let version: string;
  try {
    version = (await generation()) || "initial";
  } catch {
    return load();
  }
  const key = `${PREFIX}:${version}:${hash(identity)}`;
  try {
    const raw = await bounded(redisManager.getStrict(key));
    if (raw) {
      const cached = JSON.parse(raw) as Envelope;
      if (
        typeof cached.tourId === "string" &&
        typeof cached.hostId === "string" &&
        cached.data?.tour_id === cached.tourId &&
        cached.data?.is_agency_trip === true &&
        !cached.data?.user_booking
      ) {
        const revision = await currentRevision(cached.tourId, cached.hostId);
        if (!revision) return null;
        if (revision === cached.revision) return cached.data;
      }
    }
  } catch {
    // Redis failure or malformed cache -> authoritative lookup, never a cached error.
  }
  const pending = inFlight.get(key);
  if (pending) return structuredClone(await pending);
  const task = (async () => {
    const data = await load();
    if (
      !data ||
      data.is_agency_trip !== true ||
      typeof data.tour_id !== "string" ||
      typeof data.host_id !== "string" ||
      data.user_booking ||
      data.visibility === "private"
    )
      return data;
    const revision = await currentRevision(data.tour_id, data.host_id);
    if (!revision) return null;
    try {
      // A slow fill that overlaps an edit must not repopulate the new generation.
      if (((await generation()) || "initial") === version) {
        const envelope: Envelope = {
          tourId: data.tour_id,
          hostId: data.host_id,
          revision,
          data,
        };
        await bounded(
          redisManager.set(key, JSON.stringify(envelope), TTL_SECONDS),
        );
      }
    } catch {
      /* cache failures do not fail a public trip request */
    }
    return data;
  })();
  inFlight.set(key, task);
  try {
    return structuredClone(await task);
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}

/** Rotate a namespace instead of scanning Redis or maintaining alias key lists. */
export async function invalidatePublicTripDetails(): Promise<void> {
  try {
    await bounded(
      redisManager.set(GENERATION_KEY, randomUUID(), TTL_SECONDS * 10),
    );
  } catch {
    /* fresh DB gates and TTL still apply */
  }
}

export function attachPublicTripCacheInvalidation(app: FastifyInstance): void {
  app.addHook("onSend", async (request, reply, payload) => {
    const path = request.routeOptions.url || request.url.split("?")[0];
    if (
      ["POST", "PUT", "PATCH", "DELETE"].includes(request.method) &&
      reply.statusCode >= 200 &&
      reply.statusCode < 300 &&
      /^\/api\/(trips|tours|agency|admin|bookings|payments|host|profile|account)(\/|$)/.test(
        path,
      )
    ) {
      await invalidatePublicTripDetails();
    }
    return payload;
  });
}

export async function readPublicTripDetail(
  identity: string[], userId: string | undefined, load: () => Promise<Summary | null>,
): Promise<Summary | null> {
  const data = await readCachedPublicTripDetail(identity, userId, load);
  if (!data || data.is_agency_trip !== true || !Array.isArray(data.departures)) return data;
  const departures = await overlayDepartureInventory(data.departures);
  const selected = departures.find(d => d.departure_id === data.departure_id);
  const serialized = departures.map(d => ({ ...d, price_paise: String(d.price_paise), price_inr: Number(d.price_paise) / 100 }));
  if (!selected) return { ...data, departures: serialized, online_booking_enabled: false };
  const fields = tourDepartureFields({ host: { status: data.agency_verified ? HOST_STATUSES.APPROVED : '' } }, selected, { isCompleted: false });
  return { ...data, ...fields, booking_status: selected.status, departures: serialized,
    start_date: selected.start_date.toISOString().slice(0, 10),
    travel_date: selected.start_date.toISOString().slice(0, 10), end_date: selected.end_date.toISOString().slice(0, 10),
    price: Number(selected.price_paise) / 100, price_per_person: Number(selected.price_paise) / 100, unit_price: Number(selected.price_paise) / 100,
  };
}
