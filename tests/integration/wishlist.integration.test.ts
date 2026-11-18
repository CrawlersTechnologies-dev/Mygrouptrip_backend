import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { buildApp } from '../../src/app.js';
import { prisma } from '../../src/shared/database/prisma.client.js';
import { signAccessToken } from '../../src/utils/jwt.js';

/**
 * Runs against a real Postgres. Opt-in only, and refuses anything that is not a
 * loopback database so it can never touch Supabase or production.
 */
function isLocalDatabase(): boolean {
  try {
    const host = new URL(process.env.DATABASE_URL || '').hostname;
    return host === '127.0.0.1' || host === 'localhost';
  } catch {
    return false;
  }
}
const enabled = process.env.RUN_DB_INTEGRATION === '1' && isLocalDatabase();

const P = `itwl${Date.now().toString(36)}`;
const TRAVELER = `user_${P}a`;
const OTHER = `user_${P}b`;
const OPERATOR = `user_${P}op`;
const HOST = `host_${P}`;
const TOUR_ID = `${P}tour`;
const TOUR_SLUG = `${P}-goa-escape`;
const HIDDEN_TOUR_ID = `${P}draft`;
const PUBLIC_TRIP = `trip_${P}pub`;
const PUBLIC_TRIP_SLUG = `${P}-spiti-ride`;
const PRIVATE_TRIP = `trip_${P}priv`;

let app: Awaited<ReturnType<typeof buildApp>>;
const auth = (userId: string) => ({ authorization: `Bearer ${signAccessToken(userId, `${userId}@example.test`)}` });

describe.skipIf(!enabled)('Wishlist API (local Postgres integration)', () => {
  beforeAll(async () => {
    const users = [TRAVELER, OTHER, OPERATOR].map((user_id) => ({
      user_id,
      email: `${user_id}@example.test`,
      name: user_id,
      profile_completed_at: new Date(),
    }));
    await prisma.user.createMany({ data: users });
    await prisma.hostProfile.create({
      data: { host_id: HOST, user_id: OPERATOR, status: 'APPROVED', professional_type: 'TOUR_OPERATOR', display_name: 'Wishlist Tours', slug: `${P}-tours` },
    });
    const future = new Date(Date.now() + 30 * 86400_000);
    await prisma.tour.create({
      data: {
        tour_id: TOUR_ID, host_id: HOST, title: 'Goa Escape', slug: TOUR_SLUG, start_city: 'Mumbai',
        destination_city: 'Goa', status: 'PUBLISHED', base_price: 9999,
        departures: {
          create: [
            { start_date: future, end_date: future, price_paise: BigInt(1250000), total_seats: 10, status: 'OPEN' },
            { start_date: future, end_date: future, price_paise: BigInt(990000), total_seats: 10, status: 'CANCELLED' },
          ],
        },
      },
    });
    await prisma.tour.create({
      data: { tour_id: HIDDEN_TOUR_ID, host_id: HOST, title: 'Draft Tour', slug: `${P}-draft`, start_city: 'A', destination_city: 'B', status: 'DRAFT' },
    });
    const tripBase = {
      leader_id: OTHER, start_location: 'Delhi', start_lat: 0, start_lng: 0, destination: 'Spiti',
      dest_lat: 0, dest_lng: 0, travel_date: '2099-06-01', travel_time: '06:00', status: 'planning',
    };
    await prisma.trip.create({ data: { ...tripBase, trip_id: PUBLIC_TRIP, invite_code: `${P}inv1`, name: 'Spiti Ride', slug: PUBLIC_TRIP_SLUG, visibility: 'public' } });
    await prisma.trip.create({ data: { ...tripBase, trip_id: PRIVATE_TRIP, invite_code: `${P}inv2`, name: 'Private Ride', visibility: 'private' } });

    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    if (!enabled) return;
    await prisma.trip.deleteMany({ where: { trip_id: { in: [PUBLIC_TRIP, PRIVATE_TRIP] } } });
    await prisma.user.deleteMany({ where: { user_id: { in: [TRAVELER, OTHER, OPERATOR] } } });
    await app?.close();
  });

  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/users/me/wishlist' });
    expect(res.statusCode).toBe(401);
  });

  it('saves a tour by slug, stores the canonical tour_id and prices from future OPEN departures', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/users/me/wishlist', headers: auth(TRAVELER),
      payload: { item_type: 'TOUR', item_id: TOUR_SLUG },
    });
    expect(res.statusCode).toBe(201);
    const { item } = res.json();
    expect(item).toMatchObject({ key: `tour:${TOUR_SLUG}`, item_type: 'TOUR', item_id: TOUR_SLUG, price: 12500, operator_slug: `${P}-tours`, is_community: false });

    const stored = await prisma.wishlistItem.findMany({ where: { user_id: TRAVELER } });
    expect(stored.map((s) => [s.item_type, s.item_id])).toEqual([['TOUR', TOUR_ID]]);
  });

  it('is idempotent: saving the same tour by ID or slug never duplicates', async () => {
    for (const id of [TOUR_ID, TOUR_SLUG]) {
      const res = await app.inject({ method: 'POST', url: '/api/users/me/wishlist', headers: auth(TRAVELER), payload: { item_type: 'TOUR', item_id: id } });
      expect(res.statusCode).toBe(201);
    }
    expect(await prisma.wishlistItem.count({ where: { user_id: TRAVELER } })).toBe(1);
  });

  it('rejects unpublished tours and private trips without storing them', async () => {
    const draft = await app.inject({ method: 'POST', url: '/api/users/me/wishlist', headers: auth(TRAVELER), payload: { item_type: 'TOUR', item_id: HIDDEN_TOUR_ID } });
    const priv = await app.inject({ method: 'POST', url: '/api/users/me/wishlist', headers: auth(TRAVELER), payload: { item_type: 'TRIP', item_id: PRIVATE_TRIP } });
    expect(draft.statusCode).toBe(404);
    expect(priv.statusCode).toBe(404);
    expect(await prisma.wishlistItem.count({ where: { user_id: TRAVELER } })).toBe(1);
  });

  it('rejects malformed input', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/users/me/wishlist', headers: auth(TRAVELER), payload: { item_type: 'EVENT', item_id: '../etc' } });
    expect(bad.statusCode).toBe(422);
  });

  it('merges guest items idempotently, reports unavailable ones and never duplicates', async () => {
    const payload = {
      items: [
        { item_type: 'TOUR', item_id: TOUR_SLUG },
        { item_type: 'TRIP', item_id: PUBLIC_TRIP_SLUG },
        { item_type: 'TRIP', item_id: PUBLIC_TRIP_SLUG },
        { item_type: 'TRIP', item_id: PRIVATE_TRIP },
        { item_type: 'TOUR', item_id: 'does-not-exist' },
      ],
    };
    const first = await app.inject({ method: 'POST', url: '/api/users/me/wishlist/merge', headers: auth(TRAVELER), payload });
    expect(first.statusCode).toBe(200);
    const body = first.json();
    expect(body.accepted).toHaveLength(2);
    expect(body.rejected.map((r: { item_id: string }) => r.item_id).sort()).toEqual(['does-not-exist', PRIVATE_TRIP].sort());
    expect(body.items.map((i: { key: string }) => i.key).sort()).toEqual([`tour:${TOUR_SLUG}`, `trip:${PUBLIC_TRIP_SLUG}`].sort());

    const second = await app.inject({ method: 'POST', url: '/api/users/me/wishlist/merge', headers: auth(TRAVELER), payload });
    expect(second.json().items).toHaveLength(2);
    expect(await prisma.wishlistItem.count({ where: { user_id: TRAVELER } })).toBe(2);
  });

  it('never exposes the internal trip_id of a slugged trip', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/users/me/wishlist', headers: auth(TRAVELER) });
    expect(res.body).not.toContain(PUBLIC_TRIP);
  });

  it('isolates accounts', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/users/me/wishlist', headers: auth(OTHER) });
    expect(res.json().items).toEqual([]);
    const del = await app.inject({ method: 'DELETE', url: `/api/users/me/wishlist/tour/${TOUR_SLUG}`, headers: auth(OTHER) });
    expect(del.json().removed).toBe(0);
    expect(await prisma.wishlistItem.count({ where: { user_id: TRAVELER } })).toBe(2);
  });

  it('hides items that become unavailable and still lets the owner remove them', async () => {
    await prisma.trip.update({ where: { trip_id: PUBLIC_TRIP }, data: { visibility: 'private' } });
    const list = await app.inject({ method: 'GET', url: '/api/users/me/wishlist', headers: auth(TRAVELER) });
    expect(list.json().items.map((i: { key: string }) => i.key)).toEqual([`tour:${TOUR_SLUG}`]);
    expect(await prisma.wishlistItem.count({ where: { user_id: TRAVELER } })).toBe(2);

    const del = await app.inject({ method: 'DELETE', url: `/api/users/me/wishlist/trip/${PUBLIC_TRIP_SLUG}`, headers: auth(TRAVELER) });
    expect(del.json().removed).toBe(1);
    await prisma.trip.update({ where: { trip_id: PUBLIC_TRIP }, data: { visibility: 'public' } });
  });

  it('removes by slug or canonical id', async () => {
    const del = await app.inject({ method: 'DELETE', url: `/api/users/me/wishlist/tour/${TOUR_SLUG}`, headers: auth(TRAVELER) });
    expect(del.statusCode).toBe(200);
    expect(del.json().removed).toBe(1);
    expect(await prisma.wishlistItem.count({ where: { user_id: TRAVELER } })).toBe(0);
  });
});
