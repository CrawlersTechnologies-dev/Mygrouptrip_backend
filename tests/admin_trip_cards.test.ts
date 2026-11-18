import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../src/shared/database/prisma.client.js';
import { adminTripsRoutes, mapTourToAdminTrip } from '../src/modules/admin/routes/admin-trips.routes.js';
vi.mock('../src/modules/admin/admin.middleware.js', () => ({ requireAdminUser: vi.fn(() => ({ user_id: 'admin', role: 'ADMIN' })) }));
afterEach(() => vi.restoreAllMocks());
const tours = [
 { tour_id: 'published', slug: 'published', title: 'Rajasthan', status: 'PUBLISHED', host: {}, departures: [] },
 { tour_id: 'archived', slug: 'archived', title: 'Rajasthan', status: 'ARCHIVED', host: {}, departures: [] },
];
describe('admin tour card lifecycle', () => {
 it('keeps distinct records but does not mislabel archived packages as completed', () => {
  expect(mapTourToAdminTrip(tours[0])).toMatchObject({ trip_id: 'published', status: 'active', invite_code: null });
  expect(mapTourToAdminTrip(tours[1])).toMatchObject({ trip_id: 'archived', status: 'archived', invite_code: null });
  expect(mapTourToAdminTrip({ ...tours[1], status: 'archived' }).status).toBe('archived');
 });
 it('uses the upcoming departure instead of an older first departure', () => {
  const future = new Date('2099-01-01');
  expect(mapTourToAdminTrip({ ...tours[0], departures: [{ start_date: new Date('2020-01-01'), status: 'COMPLETED' }, { start_date: future, status: 'OPEN' }] }).travel_date).toEqual(future);
 });
});
describe('admin package status filtering', () => {
 beforeEach(() => {
  vi.spyOn(prisma.trip, 'findMany').mockResolvedValue([]); vi.spyOn(prisma.trip, 'count').mockResolvedValue(0);
  vi.spyOn(prisma.tour, 'count').mockResolvedValue(1);
  vi.spyOn(prisma.tour, 'findMany').mockImplementation(async args => {
   const where = args?.where as any;
   if (where?.tour_id?.in?.length === 0) return [];
   return tours.filter(t => !where?.status || t.status === where.status.equals) as any;
  });
 });
 it.each([['active','published'], ['archived','archived']])('returns only the %s package, preserving history', async (status,id) => {
  const app = Fastify(); await app.register(adminTripsRoutes);
  try {
   const response = await app.inject(`/trips?type=agency&status=${status}`);
   expect(response.statusCode).toBe(200); const body = response.json();
   expect(body.trips.map((t: any) => t.trip_id)).toEqual([id]); expect(body.counts.archived).toBe(1); expect(body.counts.completed).toBe(0);
  } finally { await app.close(); }
 });
 it('does not include archived packages in completed departures', async () => {
  const app = Fastify(); await app.register(adminTripsRoutes);
  try { expect((await app.inject('/trips?type=agency&status=completed')).json().trips).toEqual([]); }
  finally { await app.close(); }
 });
});
