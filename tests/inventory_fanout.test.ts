import { afterEach, describe, expect, it, vi } from 'vitest';
import { tripInventoryManager } from '../src/websocket/manager.js';
import { publishWsEvent } from '../src/websocket/redisPubSub.js';
afterEach(() => vi.restoreAllMocks());
describe('local inventory fanout matches Redis envelope and routing', () => {
  it('forwards the tour frame to aggregate once and suppresses the departure duplicate', async () => {
    const broadcast = vi.spyOn(tripInventoryManager, 'broadcastLocal').mockImplementation(() => {});
    await publishWsEvent('trip_inventory', 'tour', {
      type: 'TRIP_INVENTORY_UPDATED',
      event_id: 'change-one',
    });
    await publishWsEvent('trip_inventory', 'dep', {
      type: 'TRIP_INVENTORY_UPDATED',
      event_id: 'change-one',
      suppress_aggregate: true,
    });
    expect(broadcast.mock.calls.map((call) => call[0])).toEqual(['tour', 'all', 'dep']);
    expect(broadcast.mock.calls[0][1]).toMatchObject({
      version: 1,
      timestamp: expect.any(String),
      event_id: 'change-one',
    });
  });
});
