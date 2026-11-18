import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../src/shared/database/prisma.client.js';
import { adminFinanceRoutes } from '../src/modules/admin/routes/admin-finance.routes.js';
vi.mock('../src/modules/admin/admin.middleware.js', () => ({ requireAdminUser: vi.fn(() => ({ user_id: 'admin', role: 'ADMIN' })) }));
afterEach(() => vi.restoreAllMocks());
it('reports archived package status independently of the open departure, preserving finance history', async () => {
  for (const model of [prisma.platformSetting, prisma.trip, prisma.paymentOrder, prisma.payout, prisma.departurePayoutPlan]) vi.spyOn(model as any, 'findMany').mockResolvedValue([]);
  vi.spyOn(prisma.departure, 'findMany').mockResolvedValue([{ departure_id: 'departure-old', tour_id: 'tour-old', status: 'OPEN', start_date: new Date('2099-11-01'), end_date: new Date('2099-11-04'), total_seats: 15, booked_seats: 0, booking_items: [], tour: { title: 'Rajasthan', status: 'archived', host_id: 'agency', host: { bank_accounts: [] } } }] as any);
  const app = Fastify(); await app.register(adminFinanceRoutes);
  try {
    const response = await app.inject('/finance/settlements');
    expect(response.statusCode).toBe(200);
    expect(response.json().settlements).toEqual([expect.objectContaining({ tour_id: 'tour-old', departure_id: 'departure-old', tour_status: 'ARCHIVED', trip_status: 'open', gross_sales: 0 })]);
  } finally { await app.close(); }
});
