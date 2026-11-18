import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { publishWsEvent } from '../src/websocket/redisPubSub.js';
import { notifyDepartureInventory } from '../src/modules/tours/inventory-notifications.js';
import { redisManager } from '../src/utils/redisManager.js';
import { AgencyDashboardService } from '../src/modules/agency/agency-dashboard.service.js';
vi.mock('../src/websocket/redisPubSub.js', () => ({ publishWsEvent: vi.fn().mockResolvedValue(undefined) }));
beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(prisma));
  vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
    departure_id: 'dep',
    tour_id: 'tour',
    total_seats: 14,
    booked_seats: 12,
    status: 'OPEN',
  } as any);
  vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([]);
  vi.spyOn(prisma.seatHold, 'aggregate').mockResolvedValue({ _sum: { seats_count: 2 } } as any);
  vi.spyOn(prisma.tour, 'findUnique').mockResolvedValue({ host_id: 'agency' } as any);
  vi.spyOn(redisManager, 'del').mockResolvedValue(undefined as any);
  vi.spyOn(redisManager, 'set').mockResolvedValue(true as any);
  vi.spyOn(AgencyDashboardService, 'invalidateDashboardCache').mockResolvedValue(undefined);
});
describe('post-commit departure notifications', () => {
  it('invalidates all affected caches before notifying rooms with one logical, public event', async () => {
    await notifyDepartureInventory('dep');
    expect(vi.mocked(redisManager.del).mock.calls[0]).toEqual(
      expect.arrayContaining([
        'cache:agency:manifest:v4:agency:all',
        'cache:agency:manifest:v4:agency:tour',
        'cache:agency:manifest:v4:agency:dep',
        'cache:tours:bookings:v3:agency:20',
        'cache:tours:bookings:v3:agency:50',
        'cache:tours:bookings:v3:agency:100',
      ]),
    );
    const calls = vi.mocked(publishWsEvent).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject([
      'trip_inventory',
      'tour',
      { payload: { tripId: 'tour', departureId: 'dep', refresh_required: true } },
    ]);
    expect(calls[1]).toMatchObject([
      'trip_inventory',
      'dep',
      { suppress_aggregate: true, event_id: calls[0][2].event_id },
    ]);
    expect(Object.keys(calls[0][2].payload as object).sort()).toEqual(
      ['departureId', 'departure_id', 'refresh_required', 'tripId', 'trip_id'].sort(),
    );
    expect(vi.mocked(redisManager.del).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(publishWsEvent).mock.invocationCallOrder[0],
    );
  });
  it('does not turn a committed booking into an HTTP failure when notification delivery fails', async () => {
    vi.mocked(publishWsEvent).mockRejectedValue(new Error('notification unavailable'));
    await expect(notifyDepartureInventory('dep')).resolves.toBeUndefined();
  });
});
