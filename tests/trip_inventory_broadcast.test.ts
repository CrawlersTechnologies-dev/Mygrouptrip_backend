import { describe, it, expect, vi, afterEach } from 'vitest';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { publishWsEvent } from '../src/websocket/redisPubSub.js';

vi.mock('../src/websocket/redisPubSub.js', () => ({ publishWsEvent: vi.fn().mockResolvedValue(undefined) }));

describe('Agency trip inventory broadcast', () => {
  afterEach(() => vi.restoreAllMocks());
  it('publishes booking changes to detail and aggregate inventory subscribers, not the tracking channel', async () => {
    vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue({ trip_id: 'internal-id', max_members: 10, members: [], joining_open: true, status: 'planning', travel_date: '2099-12-01', price_per_person: 1000 } as any);
    vi.spyOn(prisma.paymentOrder, 'aggregate').mockResolvedValueOnce({ _sum: { ticket_count: 3 } } as any).mockResolvedValueOnce({ _sum: { ticket_count: 2 } } as any);
    await (AgencyBookingService as any).broadcastInventoryUpdate('internal-id');
    expect(publishWsEvent).toHaveBeenCalledWith('trip_inventory', 'internal-id', expect.objectContaining({
      type: 'TRIP_INVENTORY_UPDATED', payload: expect.objectContaining({ tripId: 'internal-id', bookedQuantity: 3, heldQuantity: 2, availableQuantity: 5 }),
    }));
  });
});
