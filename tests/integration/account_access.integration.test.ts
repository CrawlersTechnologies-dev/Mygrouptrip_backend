import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { buildApp } from '../../src/app.js';
import { prisma } from '../../src/shared/database/prisma.client.js';
import { signAccessToken } from '../../src/utils/jwt.js';

/**
 * Traveler account access rules against a real Postgres: booking ownership, stable
 * booking references, private Community Trips and conversation isolation.
 * Opt-in only, and refuses anything that is not a loopback database.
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

const P = `itac${Date.now().toString(36)}`;
const TRAVELER = `user_${P}a`;
const OTHER = `user_${P}b`;
const OPERATOR = `user_${P}op`;
const HOST = `host_${P}`;
const TOUR_ID = `${P}tour`;
const AGENCY_TRIP = `trip_${P}agency`;
const PUBLIC_TRIP = `trip_${P}pub`;
const PRIVATE_TRIP = `trip_${P}priv`;
const PRIVATE_SLUG = `${P}-secret-ride`;
const ORDER_ID = `ord_${P}paid`;
const TOUR_MIRROR_ORDER = `ord_${P}tourmirror`;
const TOUR_BOOKING_ID = `${P}booking`;
const TOUR_BOOKING_REF = `MGT-${P.slice(-8).toUpperCase().padStart(8, '0')}`;
const CONVERSATION = `${P}conv`;

let app: Awaited<ReturnType<typeof buildApp>>;
const auth = (userId: string) => ({ authorization: `Bearer ${signAccessToken(userId, `${userId}@example.test`)}` });
const get = (url: string, userId?: string) => app.inject({ method: 'GET', url, headers: userId ? auth(userId) : {} });

describe.skipIf(!enabled)('Traveler account access (local Postgres integration)', () => {
  beforeAll(async () => {
    await prisma.user.createMany({
      data: [TRAVELER, OTHER, OPERATOR].map((user_id) => ({ user_id, email: `${user_id}@example.test`, name: user_id, profile_completed_at: new Date() })),
    });
    await prisma.hostProfile.create({
      data: { host_id: HOST, user_id: OPERATOR, status: 'APPROVED', professional_type: 'TOUR_OPERATOR', display_name: 'Access Tours', slug: `${P}-tours` },
    });
    const future = new Date(Date.now() + 30 * 86400_000);
    await prisma.tour.create({
      data: {
        tour_id: TOUR_ID, host_id: HOST, title: 'Access Tour', slug: `${P}-access-tour`, start_city: 'Pune', destination_city: 'Goa',
        status: 'PUBLISHED', base_price: 5000,
        departures: { create: [{ departure_id: `${P}dep`, start_date: future, end_date: future, price_paise: BigInt(700000), total_seats: 10, status: 'OPEN' }] },
      },
    });
    const tripBase = {
      leader_id: OTHER, start_location: 'Delhi', start_lat: 0, start_lng: 0, destination: 'Spiti',
      dest_lat: 0, dest_lng: 0, travel_date: '2099-06-01', travel_time: '06:00', status: 'planning',
    };
    await prisma.trip.create({ data: { ...tripBase, trip_id: PUBLIC_TRIP, invite_code: `${P}inv1`, name: 'Open Ride', slug: `${P}-open-ride`, visibility: 'public' } });
    await prisma.trip.create({ data: { ...tripBase, trip_id: PRIVATE_TRIP, invite_code: `${P}inv2`, name: 'Secret Ride', slug: PRIVATE_SLUG, visibility: 'private' } });
    await prisma.trip.create({
      data: {
        ...tripBase, leader_id: OPERATOR, trip_id: AGENCY_TRIP, invite_code: `${P}inv3`, name: 'Agency Ride', visibility: 'public',
        creator_type: 'PROFESSIONAL', host_profile_id: HOST, price_per_person: 2500,
      },
    });
    await prisma.paymentOrder.createMany({
      data: [
        { order_id: ORDER_ID, event_id: AGENCY_TRIP, user_id: TRAVELER, ticket_type_id: 'agency_seat', ticket_count: 2, amount: 5000, razorpay_order_id: `${P}rzp1`, status: 'paid', reservation_status: 'confirmed' },
        // Manual tour bookings also write a PaymentOrder mirror keyed by tour_id; it must not show up as a second booking.
        { order_id: TOUR_MIRROR_ORDER, event_id: TOUR_ID, user_id: TRAVELER, ticket_type_id: 'tour_seat', ticket_count: 1, amount: 7000, razorpay_order_id: `${P}rzp2`, status: 'paid', reservation_status: 'confirmed' },
      ],
    });
    await prisma.booking.create({
      data: {
        booking_id: TOUR_BOOKING_ID, user_id: TRAVELER, booking_reference: TOUR_BOOKING_REF, status: 'CONFIRMED', total_price_paise: BigInt(700000),
        items: { create: [{ departure_id: `${P}dep`, quantity: 1, unit_price_paise: BigInt(700000), total_price_paise: BigInt(700000) }] },
      },
    });
    await prisma.agencyConversation.create({
      data: { conversation_id: CONVERSATION, customer_id: TRAVELER, host_profile_id: HOST, trip_id: AGENCY_TRIP, trip_name: 'Agency Ride', last_message_text: 'Hello' },
    });

    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    if (!enabled) return;
    await prisma.paymentOrder.deleteMany({ where: { order_id: { in: [ORDER_ID, TOUR_MIRROR_ORDER] } } });
    await prisma.trip.deleteMany({ where: { trip_id: { in: [PUBLIC_TRIP, PRIVATE_TRIP, AGENCY_TRIP] } } });
    await prisma.user.deleteMany({ where: { user_id: { in: [TRAVELER, OTHER, OPERATOR] } } });
    await app?.close();
  });

  describe('booking ownership', () => {
    it('requires authentication for both booking feeds', async () => {
      expect((await get('/api/agency/bookings/my')).statusCode).toBe(401);
      expect((await get('/api/tours/bookings/my')).statusCode).toBe(401);
    });

    it('lists the owner’s agency booking once, and never the tour PaymentOrder mirror', async () => {
      const res = await get('/api/agency/bookings/my', TRAVELER);
      expect(res.statusCode).toBe(200);
      const rows = res.json() as Array<{ order_id: string }>;
      expect(rows.map((r) => r.order_id)).toEqual([ORDER_ID]);
    });

    it('does not show another user’s bookings in either feed', async () => {
      const agency = (await get('/api/agency/bookings/my', OTHER)).json() as unknown[];
      const tours = (await get('/api/tours/bookings/my', OTHER)).json() as unknown[];
      expect(JSON.stringify(agency)).not.toContain(ORDER_ID);
      expect(JSON.stringify(tours)).not.toContain(TOUR_BOOKING_ID);
    });

    it('refuses another user’s tour booking details and refund preview', async () => {
      const details = await get(`/api/tours/bookings/${TOUR_BOOKING_ID}`, OTHER);
      expect([403, 404]).toContain(details.statusCode);
      expect(details.body).not.toContain(TOUR_BOOKING_REF);
      const refund = await get(`/api/agency/bookings/${ORDER_ID}/refund-preview`, OTHER);
      expect([403, 404]).toContain(refund.statusCode);
      expect((await get(`/api/tours/bookings/${TOUR_BOOKING_ID}`, TRAVELER)).statusCode).toBe(200);
    });
  });

  describe('stable booking references', () => {
    it('returns the same stored references on every read', async () => {
      const first = (await get('/api/agency/bookings/my', TRAVELER)).json()[0];
      const second = (await get('/api/agency/bookings/my', TRAVELER)).json()[0];
      expect(first.order_reference).toMatch(/^P[0-9]{12}$/);
      expect(second.order_reference).toBe(first.order_reference);
      expect(first.booking_reference).toBe(`MGT-${ORDER_ID.slice(-8).toUpperCase()}`);
      const stored = await prisma.paymentOrder.findUnique({ where: { order_id: ORDER_ID } });
      expect(stored?.order_reference).toBe(first.order_reference);
    });

    it('returns the stored tour booking reference with the operator name', async () => {
      const rows = (await get('/api/tours/bookings/my', TRAVELER)).json() as any[];
      const row = rows.find((r) => r.booking_id === TOUR_BOOKING_ID);
      expect(row.booking_reference).toBe(TOUR_BOOKING_REF);
      expect(row.items[0].departure.tour.host).toEqual({ host_id: HOST, display_name: 'Access Tours', logo_url: '', status: 'APPROVED' });
    });
  });

  describe('private Community Trips', () => {
    it('are hidden from signed-out visitors and non-members by ID and slug', async () => {
      for (const id of [PRIVATE_TRIP, PRIVATE_SLUG]) {
        expect((await get(`/api/trips/public/${id}`)).statusCode).toBe(404);
        expect((await get(`/api/trips/public/${id}`, TRAVELER)).statusCode).toBe(404);
      }
      expect((await get(`/api/trips/public/${PUBLIC_TRIP}`)).statusCode).toBe(200);
    });

    it('stay visible to their leader', async () => {
      expect((await get(`/api/trips/public/${PRIVATE_TRIP}`, OTHER)).statusCode).toBe(200);
    });

    it('never appear in public discovery', async () => {
      const anonymous = await get('/api/trips/explore?limit=200');
      const signedIn = await get('/api/trips/explore?limit=200', TRAVELER);
      expect(anonymous.statusCode).toBe(200);
      expect(anonymous.body).not.toContain(PRIVATE_TRIP);
      expect(signedIn.body).not.toContain(PRIVATE_TRIP);
    });
  });

  describe('package discovery price', () => {
    it('shows the lowest future OPEN departure price as starting_price', async () => {
      const res = await get('/api/trips/explore?limit=200');
      const body = res.json();
      const items = (Array.isArray(body) ? body : body.trips || body.items || []) as any[];
      const tour = items.find((t) => t.tour_id === TOUR_ID);
      expect(tour).toBeDefined();
      expect(tour.starting_price).toBe(7000);
      expect(tour.base_price).toBe(5000);
    });
  });

  describe('messages', () => {
    it('lists a conversation only for its participants', async () => {
      const mine = (await get('/api/agency/conversations', TRAVELER)).json() as Array<{ conversation_id: string }>;
      const theirs = (await get('/api/agency/conversations', OTHER)).json() as Array<{ conversation_id: string }>;
      expect(mine.map((c) => c.conversation_id)).toContain(CONVERSATION);
      expect(theirs.map((c) => c.conversation_id)).not.toContain(CONVERSATION);
    });

    it('refuses message history to non-participants', async () => {
      expect((await get(`/api/agency/conversations/${CONVERSATION}/messages`, OTHER)).statusCode).toBe(403);
      expect((await get(`/api/agency/conversations/${CONVERSATION}/messages`, TRAVELER)).statusCode).toBe(200);
    });
  });
});
