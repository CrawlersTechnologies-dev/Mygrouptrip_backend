import { describe, it, expect, vi } from 'vitest';
import { ConvoyOrderIn } from '../src/modules/convoy/convoy.schema.js';
import {
  startConvoy,
  stopConvoy,
  updateOrder,
  getState,
  convoySummary,
  listEvents,
} from '../src/modules/convoy/convoy.service.js';
import { trackManager } from '../src/websocket/manager.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Convoy Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[CNV-VAL-01] validates convoy order schema', () => {
    const validOrder = ConvoyOrderIn.parse({
      order: ['usr_lead_1', 'usr_car_2', 'usr_sweep_3'],
    });
    expect(validOrder.order).toHaveLength(3);

    // Invalid non-array
    expect(() => ConvoyOrderIn.parse({ order: 'not-an-array' as any })).toThrow();
  });

  // --------------------------------------------------------------------------
  // 2. Convoy State & Lifecycle Services
  // --------------------------------------------------------------------------
  it('[CNV-SRV-01] handles start, stop, and order updates with leader authorization', async () => {
    const origTripFindUnique = prisma.trip.findUnique;
    const origMemberFindMany = prisma.tripMember.findMany;
    const origConvoyFindUnique = prisma.convoyState.findUnique;
    const origConvoyUpsert = prisma.convoyState.upsert;
    const origActivityCreate = prisma.tripActivity?.create;
    const origNotificationCreate = prisma.notification?.create;

    let mockConvoyState: any = null;

    prisma.trip.findUnique = (async () => ({
      trip_id: 'trip_cnv_1',
      name: 'Shimla Snow Convoy',
      leader_id: 'usr_lead_pilot',
      start_lat: 30.7333,
      start_lng: 76.7794,
      dest_lat: 31.1048,
      dest_lng: 77.1734,
    })) as any;

    prisma.tripMember.findMany = (async () => [
      { user_id: 'usr_lead_pilot', name: 'Lead Pilot', role: 'LEADER', status: 'active', vehicle_type: 'Thar 4x4', joined_at: new Date() },
      { user_id: 'usr_sweep_car', name: 'Sweep Car', role: 'MEMBER', status: 'active', vehicle_type: 'Scorpio-N', joined_at: new Date() },
    ]) as any;

    prisma.convoyState.findUnique = (async () => mockConvoyState) as any;
    prisma.convoyState.upsert = (async ({ create, update }: any) => {
      mockConvoyState = { ...(mockConvoyState || create), ...update };
      return mockConvoyState;
    }) as any;

    if (prisma.tripActivity) prisma.tripActivity.create = (async () => ({})) as any;
    if (prisma.notification) prisma.notification.create = (async () => ({})) as any;

    const trackBroadcastSpy = vi.spyOn(trackManager, 'broadcast').mockResolvedValue(undefined as any);

    try {
      const leaderUser = { user_id: 'usr_lead_pilot', name: 'Lead Pilot', role: 'user', email: 'pilot@example.com' } as any;
      const nonLeaderUser = { user_id: 'usr_imposter', name: 'Imposter', role: 'user', email: 'imp@example.com' } as any;

      // 1. Non-leader cannot start convoy
      const [resFail, errFail] = await startConvoy('trip_cnv_1', nonLeaderUser);
      expect(resFail).toBeNull();
      expect(errFail).toMatch(/only the leader can start convoy/i);

      // 2. Leader starts convoy
      const [resStart, errStart] = await startConvoy('trip_cnv_1', leaderUser);
      expect(errStart).toBeNull();
      expect(resStart?.active).toBe(true);
      expect(resStart?.order).toContain('usr_lead_pilot');
      expect(trackBroadcastSpy).toHaveBeenCalledWith('trip_cnv_1', expect.objectContaining({ type: 'convoy_started' }));

      // 3. Leader updates vehicle order
      const newOrder = ['usr_sweep_car', 'usr_lead_pilot'];
      const [resOrder, errOrder] = await updateOrder('trip_cnv_1', newOrder, leaderUser);
      expect(errOrder).toBeNull();
      expect(resOrder?.order).toEqual(newOrder);

      // 4. Leader stops convoy
      const [resStop, errStop] = await stopConvoy('trip_cnv_1', leaderUser);
      expect(errStop).toBeNull();
      expect(resStop?.active).toBe(false);
    } finally {
      prisma.trip.findUnique = origTripFindUnique;
      prisma.tripMember.findMany = origMemberFindMany;
      prisma.convoyState.findUnique = origConvoyFindUnique;
      prisma.convoyState.upsert = origConvoyUpsert;
      if (prisma.tripActivity) prisma.tripActivity.create = origActivityCreate;
      if (prisma.notification) prisma.notification.create = origNotificationCreate;
      trackBroadcastSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 3. Convoy Summary & Activity Events
  // --------------------------------------------------------------------------
  it('[CNV-SRV-02] computes convoy summary with member statuses and lists convoy events', async () => {
    const origTripFindUnique = prisma.trip.findUnique;
    const origMemberFindMany = prisma.tripMember.findMany;
    const origConvoyFindUnique = prisma.convoyState.findUnique;
    const origRawUnsafe = prisma.$queryRawUnsafe;
    const origActivityFindMany = prisma.tripActivity?.findMany;

    prisma.trip.findUnique = (async () => ({
      trip_id: 'trip_sum_1',
      name: 'Konkan Coast Drive',
      leader_id: 'usr_lead_1',
      start_lat: 18.5204,
      start_lng: 73.8567,
      dest_lat: 15.2993,
      dest_lng: 74.1240,
    })) as any;

    prisma.tripMember.findMany = (async () => [
      { trip_id: 'trip_sum_1', user_id: 'usr_lead_1', name: 'Leader', role: 'LEADER', status: 'active', vehicle_type: 'SUV', joined_at: new Date('2026-08-01') },
      { trip_id: 'trip_sum_1', user_id: 'usr_mem_2', name: 'Member 2', role: 'MEMBER', status: 'active', vehicle_type: 'Sedan', joined_at: new Date('2026-08-01') },
    ]) as any;

    prisma.convoyState.findUnique = (async () => ({
      trip_id: 'trip_sum_1',
      active: true,
      order: ['usr_lead_1', 'usr_mem_2'],
      started_at: new Date('2026-08-27T08:00:00Z'),
    })) as any;

    prisma.$queryRawUnsafe = (async () => [
      { trip_id: 'trip_sum_1', user_id: 'usr_lead_1', lat: 17.0000, lng: 73.5000, speed: 60, heading: 180, ts: new Date() },
      { trip_id: 'trip_sum_1', user_id: 'usr_mem_2', lat: 17.0500, lng: 73.5200, speed: 58, heading: 180, ts: new Date() },
    ]) as any;

    if (prisma.tripActivity) {
      prisma.tripActivity.findMany = (async () => [
        { activity_id: 'act_01', trip_id: 'trip_sum_1', kind: 'convoy_started', message: 'Leader started convoy mode', user_id: 'usr_lead_1', created_at: new Date('2026-08-27T08:00:00Z') },
      ]) as any;
    }

    try {
      // 1. Get convoy summary
      const summary = await convoySummary('trip_sum_1');
      expect(summary.active).toBe(true);
      expect(Array.isArray((summary as any).members)).toBe(true);
      expect((summary as any).members.length).toBe(2);

      // 2. List convoy events
      const events = await listEvents('trip_sum_1');
      expect(events).toHaveLength(1);
      expect(events[0].kind).toBe('convoy_started');
    } finally {
      prisma.trip.findUnique = origTripFindUnique;
      prisma.tripMember.findMany = origMemberFindMany;
      prisma.convoyState.findUnique = origConvoyFindUnique;
      prisma.$queryRawUnsafe = origRawUnsafe;
      if (prisma.tripActivity) prisma.tripActivity.findMany = origActivityFindMany;
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[CNV-RTE-01] enforces authentication guards across all convoy endpoints', async () => {
    const app = await buildApp();

    // 1. GET /api/trips/:trip_id/convoy without auth -> 401
    const resSummary = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_1/convoy',
    });
    expect(resSummary.statusCode).toBe(401);

    // 2. POST /api/trips/:trip_id/convoy/start without auth -> 401
    const resStart = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/convoy/start',
    });
    expect(resStart.statusCode).toBe(401);

    // 3. POST /api/trips/:trip_id/convoy/stop without auth -> 401
    const resStop = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/convoy/stop',
    });
    expect(resStop.statusCode).toBe(401);
  });
});
