import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { registerWebSocketRoutes } from '../src/websocket/routes.js';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';

describe('[AUDIT-S06] Trip Privacy & Realtime WebSocket Access Enforcement', () => {
  const tripId = 'trip_privacy_test_1';
  const leaderId = 'usr_leader_1';
  const approvedMemberId = 'usr_approved_1';
  const pendingMemberId = 'usr_pending_1';
  const rejectedMemberId = 'usr_rejected_1';
  const notGoingMemberId = 'usr_not_going_1';
  const strangerId = 'usr_stranger_1';

  const mockTrip = {
    trip_id: tripId,
    leader_id: leaderId,
    name: 'Secret Himalayan Expedition',
    destination: 'Ladakh',
    host_profile_id: null,
    host_profile: null,
  };

  const membersDb: Record<string, any> = {
    [approvedMemberId]: {
      trip_id: tripId,
      user_id: approvedMemberId,
      name: 'Approved Member',
      role: 'member',
      status: 'active',
      request_status: 'approved',
    },
    [pendingMemberId]: {
      trip_id: tripId,
      user_id: pendingMemberId,
      name: 'Pending Member',
      role: 'member',
      status: 'active',
      request_status: 'pending',
    },
    [rejectedMemberId]: {
      trip_id: tripId,
      user_id: rejectedMemberId,
      name: 'Rejected Member',
      role: 'member',
      status: 'active',
      request_status: 'rejected',
    },
    [notGoingMemberId]: {
      trip_id: tripId,
      user_id: notGoingMemberId,
      name: 'Dropped Out Member',
      role: 'member',
      status: 'not_going',
      request_status: 'approved',
    },
  };

  beforeEach(() => {
    vi.restoreAllMocks();

    vi.spyOn(prisma.trip, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where?.trip_id === tripId) return mockTrip as any;
      return null;
    });

    vi.spyOn(prisma.tripMember, 'findUnique').mockImplementation(async ({ where }: any) => {
      const uid = where?.trip_id_user_id?.user_id;
      if (where?.trip_id_user_id?.trip_id === tripId && uid && membersDb[uid]) {
        return membersDb[uid];
      }
      return null;
    });

    vi.spyOn(prisma.user, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where?.user_id) {
        return {
          user_id: where.user_id,
          email: `${where.user_id}@mygrouptrip.in`,
          name: membersDb[where.user_id]?.name || 'Test User',
          role: 'user',
          account_status: 'ACTIVE',
          created_at: new Date(),
          host_profile: null,
          business_memberships: [],
        } as any;
      }
      return null;
    });

    vi.spyOn(prisma.galleryImage, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
  });

  // --------------------------------------------------------------------------
  // 1. Gallery Access Controls (HTTP)
  // --------------------------------------------------------------------------
  it('rejects unapproved, pending, rejected, and not_going members from GET /api/trips/:trip_id/gallery with 403', async () => {
    const app = await buildApp();

    // Pending member -> 403
    const resPending = await app.inject({
      method: 'GET',
      url: `/api/trips/${tripId}/gallery`,
      headers: { authorization: `Bearer ${signAccessToken(pendingMemberId, 'pending@test.com')}` },
    });
    expect(resPending.statusCode).toBe(403);
    const bodyPending = JSON.parse(resPending.body);
    expect(bodyPending.detail || bodyPending.message).toMatch(/approved trip member/i);

    // Rejected member -> 403
    const resRejected = await app.inject({
      method: 'GET',
      url: `/api/trips/${tripId}/gallery`,
      headers: { authorization: `Bearer ${signAccessToken(rejectedMemberId, 'rejected@test.com')}` },
    });
    expect(resRejected.statusCode).toBe(403);

    // Not going member -> 403
    const resNotGoing = await app.inject({
      method: 'GET',
      url: `/api/trips/${tripId}/gallery`,
      headers: { authorization: `Bearer ${signAccessToken(notGoingMemberId, 'notgoing@test.com')}` },
    });
    expect(resNotGoing.statusCode).toBe(403);

    // Stranger -> 403
    const resStranger = await app.inject({
      method: 'GET',
      url: `/api/trips/${tripId}/gallery`,
      headers: { authorization: `Bearer ${signAccessToken(strangerId, 'stranger@test.com')}` },
    });
    expect(resStranger.statusCode).toBe(403);
  });

  it('permits approved members and trip leader to access GET /api/trips/:trip_id/gallery', async () => {
    const app = await buildApp();

    // Approved member -> 200
    const resApproved = await app.inject({
      method: 'GET',
      url: `/api/trips/${tripId}/gallery`,
      headers: { authorization: `Bearer ${signAccessToken(approvedMemberId, 'approved@test.com')}` },
    });
    expect(resApproved.statusCode).toBe(200);

    // Leader -> 200
    const resLeader = await app.inject({
      method: 'GET',
      url: `/api/trips/${tripId}/gallery`,
      headers: { authorization: `Bearer ${signAccessToken(leaderId, 'leader@test.com')}` },
    });
    expect(resLeader.statusCode).toBe(200);
  });

  // --------------------------------------------------------------------------
  // 2. Gallery Summary Filters Out Non-Approved Memberships
  // --------------------------------------------------------------------------
  it('gallerySummaryForUser excludes pending and rejected memberships', async () => {
    const findManySpy = vi.spyOn(prisma.tripMember, 'findMany').mockResolvedValue([]);

    const { gallerySummaryForUser } = await import('../src/modules/gallery/gallery.service.js');
    await gallerySummaryForUser(pendingMemberId);

    expect(findManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          user_id: pendingMemberId,
          request_status: { in: ['approved', 'active'] },
          status: { not: 'not_going' },
        }),
      })
    );
  });

  // --------------------------------------------------------------------------
  // 3. Realtime Location Telemetry WebSocket Authorization
  // --------------------------------------------------------------------------
  it('tracking WebSocket denies unauthenticated callers with 4401', async () => {
    const { handleTracking } = await import('../src/websocket/routes.js');
    let closedCode: number | null = null;
    const mockWs = {
      close: (code: number) => {
        closedCode = code;
      },
      on: vi.fn(),
      send: vi.fn(),
    } as any;

    await handleTracking(mockWs, tripId, 'invalid_token');
    expect(closedCode).toBe(4401);
  });

  it('tracking WebSocket denies pending, rejected, not-going members and strangers with 4403', async () => {
    const { handleTracking } = await import('../src/websocket/routes.js');

    // 1. Pending member -> denied 4403
    let closedCodePending: number | null = null;
    let errorSentPending: any = null;
    const mockWsPending = {
      send: (data: string) => {
        errorSentPending = JSON.parse(data);
      },
      close: (code: number) => {
        closedCodePending = code;
      },
      on: vi.fn(),
    } as any;

    await handleTracking(mockWsPending, tripId, signAccessToken(pendingMemberId, 'pending@test.com'));
    expect(closedCodePending).toBe(4403);
    expect(errorSentPending?.error).toBe('Forbidden');

    // 2. Rejected member -> denied 4403
    let closedCodeRejected: number | null = null;
    const mockWsRejected = {
      send: vi.fn(),
      close: (code: number) => {
        closedCodeRejected = code;
      },
      on: vi.fn(),
    } as any;

    await handleTracking(mockWsRejected, tripId, signAccessToken(rejectedMemberId, 'rejected@test.com'));
    expect(closedCodeRejected).toBe(4403);

    // 3. Not going member -> denied 4403
    let closedCodeNotGoing: number | null = null;
    const mockWsNotGoing = {
      send: vi.fn(),
      close: (code: number) => {
        closedCodeNotGoing = code;
      },
      on: vi.fn(),
    } as any;

    await handleTracking(mockWsNotGoing, tripId, signAccessToken(notGoingMemberId, 'notgoing@test.com'));
    expect(closedCodeNotGoing).toBe(4403);

    // 4. Stranger -> denied 4403
    let closedCodeStranger: number | null = null;
    const mockWsStranger = {
      send: vi.fn(),
      close: (code: number) => {
        closedCodeStranger = code;
      },
      on: vi.fn(),
    } as any;

    await handleTracking(mockWsStranger, tripId, signAccessToken(strangerId, 'stranger@test.com'));
    expect(closedCodeStranger).toBe(4403);
  });

  it('tracking WebSocket permits approved members and trip leader', async () => {
    const { handleTracking } = await import('../src/websocket/routes.js');

    // 1. Approved member -> connects
    let messageSentApproved: any = null;
    let closedApproved = false;
    const mockWsApproved = {
      send: (data: string) => {
        messageSentApproved = JSON.parse(data);
      },
      close: () => {
        closedApproved = true;
      },
      on: vi.fn(),
    } as any;

    await handleTracking(mockWsApproved, tripId, signAccessToken(approvedMemberId, 'approved@test.com'));
    expect(closedApproved).toBe(false);
    expect(messageSentApproved).toMatchObject({
      type: 'connected',
      user_id: approvedMemberId,
    });

    // 2. Trip Leader -> connects
    let messageSentLeader: any = null;
    let closedLeader = false;
    const mockWsLeader = {
      send: (data: string) => {
        messageSentLeader = JSON.parse(data);
      },
      close: () => {
        closedLeader = true;
      },
      on: vi.fn(),
    } as any;

    await handleTracking(mockWsLeader, tripId, signAccessToken(leaderId, 'leader@test.com'));
    expect(closedLeader).toBe(false);
    expect(messageSentLeader).toMatchObject({
      type: 'connected',
      user_id: leaderId,
    });
  });
});
