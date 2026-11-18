import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { prisma } from "../src/shared/database/prisma.client.js";
import { redisManager } from "../src/utils/redisManager.js";
import {
  readPublicTripDetail,
  invalidatePublicTripDetails,
  attachPublicTripCacheInvalidation,
} from "../src/modules/trips/public-trip-cache.js";

const identity = ["operator", "agency", "tour"];
const data = {
  tour_id: "tour1",
  host_id: "host1",
  is_agency_trip: true,
  title: "Rajasthan",
  departures: [],
  online_booking_enabled: false,
  user_booking: null,
};
const gate = () => ({
  updated_at: new Date("2026-10-01"),
  host: { updated_at: new Date("2026-10-01") },
  departures: [
    {
      departure_id: "dep1",
      status: "OPEN",
      start_date: new Date("2099-01-01"),
      end_date: new Date("2099-01-02"),
      price_paise: 10000n,
      total_seats: 20,
      booked_seats: 2,
    },
  ],
});
beforeEach(() => {
  vi.restoreAllMocks();
  redisManager.clearMemoryCache();
  vi.spyOn(prisma.tour, "findFirst").mockResolvedValue(gate() as any);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  redisManager.clearMemoryCache();
});

describe("public tour detail cache", () => {
  it("serves a repeated anonymous request from cache while rechecking access and inventory", async () => {
    const load = vi.fn().mockResolvedValue(data);
    expect(await readPublicTripDetail(identity, undefined, load)).toEqual(data);
    expect(await readPublicTripDetail(identity, undefined, load)).toEqual(data);
    expect(load).toHaveBeenCalledOnce();
    expect(prisma.tour.findFirst).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(prisma.tour.findFirst).mock.calls[0][0]?.where,
    ).toMatchObject({
      tour_id: "tour1",
      host_id: "host1",
      status: { equals: "PUBLISHED", mode: "insensitive" },
    });
  });
  it("never shares an authenticated booking or a private/member summary", async () => {
    const load = vi
      .fn()
      .mockResolvedValue({
        ...data,
        user_booking: { passenger_email: "private@example.invalid" },
      });
    await readPublicTripDetail(identity, "member1", load);
    await readPublicTripDetail(
      identity,
      undefined,
      vi.fn().mockResolvedValue(data),
    );
    const other = await readPublicTripDetail(identity, "member2", load);
    expect(other).toHaveProperty("user_booking");
    expect(load).toHaveBeenCalledTimes(2);
    const privateLoad = vi
      .fn()
      .mockResolvedValue({ visibility: "private", members: ["owner"] });
    await readPublicTripDetail(["id", "private"], undefined, privateLoad);
    await readPublicTripDetail(["id", "private"], undefined, privateLoad);
    expect(privateLoad).toHaveBeenCalledTimes(2);
  });
  it("does not cache 404 results, errors, or community membership payloads", async () => {
    const missing = vi.fn().mockResolvedValue(null);
    await readPublicTripDetail(identity, undefined, missing);
    await readPublicTripDetail(identity, undefined, missing);
    expect(missing).toHaveBeenCalledTimes(2);
    const failure = vi
      .fn()
      .mockRejectedValue(new Error("database unavailable"));
    await expect(
      readPublicTripDetail(identity, undefined, failure),
    ).rejects.toThrow("database unavailable");
    const community = vi
      .fn()
      .mockResolvedValue({ trip_id: "community", members: ["member"] });
    await readPublicTripDetail(identity, undefined, community);
    await readPublicTripDetail(identity, undefined, community);
    expect(community).toHaveBeenCalledTimes(2);
  });
  it("does not return cached data after unpublishing or operator suspension", async () => {
    const load = vi.fn().mockResolvedValue(data);
    await readPublicTripDetail(identity, undefined, load);
    vi.mocked(prisma.tour.findFirst).mockResolvedValue(null);
    expect(await readPublicTripDetail(identity, undefined, load)).toBeNull();
    expect(load).toHaveBeenCalledOnce();
  });
  it("reloads when prices or seats change outside the HTTP invalidation hook", async () => {
    const load = vi.fn().mockResolvedValue(data);
    await readPublicTripDetail(identity, undefined, load);
    const changed = gate();
    changed.departures[0].booked_seats = 19;
    changed.departures[0].price_paise = 20000n;
    vi.mocked(prisma.tour.findFirst).mockResolvedValue(changed as any);
    await readPublicTripDetail(identity, undefined, load);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("reloads when a tour or operator profile is edited", async () => {
    const load = vi.fn().mockResolvedValue(data);
    await readPublicTripDetail(identity, undefined, load);
    const changed = gate();
    changed.host.updated_at = new Date("2026-10-02");
    vi.mocked(prisma.tour.findFirst).mockResolvedValue(changed as any);
    await readPublicTripDetail(identity, undefined, load);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("coalesces concurrent cache misses without sharing mutable result objects", async () => {
    const load = vi.fn().mockResolvedValue(data);
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        readPublicTripDetail(identity, undefined, load),
      ),
    );
    expect(load).toHaveBeenCalledOnce();
    expect(results[0]).not.toBe(results[1]);
  });
  it("invalidates all aliases and prevents a delayed fill from reviving edited data", async () => {
    let finish!: (value: typeof data) => void;
    const first = readPublicTripDetail(
      identity,
      undefined,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await invalidatePublicTripDetails();
    finish(data);
    await first;
    const load = vi.fn().mockResolvedValue({ ...data, title: "Updated title" });
    expect(
      await readPublicTripDetail(identity, undefined, load),
    ).toHaveProperty("title", "Updated title");
    expect(load).toHaveBeenCalledOnce();
  });
  it("expires cached summaries after 30 seconds", async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockResolvedValue(data);
    await readPublicTripDetail(identity, undefined, load);
    await vi.advanceTimersByTimeAsync(31000);
    await readPublicTripDetail(identity, undefined, load);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("bypasses configured Redis outages without masking a database error", async () => {
    vi.spyOn(redisManager, "getStrict").mockRejectedValue(
      new Error("Redis down"),
    );
    const load = vi.fn().mockResolvedValue(data);
    expect(await readPublicTripDetail(identity, undefined, load)).toEqual(data);
    await expect(
      readPublicTripDetail(
        identity,
        undefined,
        vi.fn().mockRejectedValue(new Error("DB down")),
      ),
    ).rejects.toThrow("DB down");
  });
  it("bounds a stalled cache read rather than waiting on Redis retries", async () => {
    vi.useFakeTimers();
    vi.spyOn(redisManager, "getStrict").mockImplementation(
      () => new Promise(() => {}),
    );
    const result = readPublicTripDetail(
      identity,
      undefined,
      vi.fn().mockResolvedValue(data),
    );
    await vi.advanceTimersByTimeAsync(76);
    expect(await result).toEqual(data);
  });
  it("ignores corrupt cache values", async () => {
    vi.spyOn(redisManager, "getStrict").mockImplementation(async (key) =>
      key.endsWith(":generation") ? null : "{broken",
    );
    expect(
      await readPublicTripDetail(
        identity,
        undefined,
        vi.fn().mockResolvedValue(data),
      ),
    ).toEqual(data);
  });
});

describe("successful mutation invalidation", () => {
  it.each([
    "/api/tours/tour1",
    "/api/agency/profile",
    "/api/admin/agencies/host1",
    "/api/bookings/pay",
    "/api/payments/webhook",
    "/api/trips/trip1",
  ])("rotates cached aliases after %s", async (path) => {
    const app = Fastify();
    attachPublicTripCacheInvalidation(app);
    app.patch(path, async () => ({ ok: true }));
    const load = vi.fn().mockResolvedValue(data);
    try {
      await readPublicTripDetail(identity, undefined, load);
      await app.inject({ method: "PATCH", url: path });
      await readPublicTripDetail(identity, undefined, load);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });
  it("does not invalidate on reads or rejected mutations", async () => {
    const app = Fastify();
    attachPublicTripCacheInvalidation(app);
    app.get("/api/tours/tour1", async () => ({ ok: true }));
    app.patch("/api/tours/tour1", async (_, reply) =>
      reply.status(403).send({ detail: "Denied" }),
    );
    const load = vi.fn().mockResolvedValue(data);
    try {
      await readPublicTripDetail(identity, undefined, load);
      await app.inject({ method: "GET", url: "/api/tours/tour1" });
      await app.inject({ method: "PATCH", url: "/api/tours/tour1" });
      await readPublicTripDetail(identity, undefined, load);
      expect(load).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });
});
