import { describe, it, expect, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';

describe('Routes & Infrastructure Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Health & Status Endpoints
  // --------------------------------------------------------------------------
  it('[INF-HLT-01] verifies root health check and WebSocket path debug endpoints', async () => {
    const app = await buildApp();

    // 1. GET /api/ returns API welcome message
    const resRoot = await app.inject({
      method: 'GET',
      url: '/api',
    });
    expect(resRoot.statusCode).toBe(200);
    const bodyRoot = JSON.parse(resRoot.body);
    expect(bodyRoot.message).toBe('MyGroupTrip API');

    // 2. GET /api/debug/ws-path/:trip_id
    const resDebug = await app.inject({
      method: 'GET',
      url: '/api/debug/ws-path/trip_xyz_123',
    });
    expect(resDebug.statusCode).toBe(200);
    const bodyDebug = JSON.parse(resDebug.body);
    expect(bodyDebug.ok).toBe(true);
    expect(bodyDebug.expected_ws).toBe('/ws/trips/trip_xyz_123/chat');
  });

  // --------------------------------------------------------------------------
  // 2. Maps Proxy & Fallback Routing
  // --------------------------------------------------------------------------
  it('[INF-MAP-01] calculates straight-line route estimates when external maps API is unavailable', async () => {
    const origUserFindUnique = prisma.user.findUnique;
    prisma.user.findUnique = (async () => ({
      user_id: 'usr_mapper',
      email: 'map@example.com',
      name: 'Mapper',
      role: 'user',
      status: 'ACTIVE',
    })) as any;

    try {
      const app = await buildApp();
      const userToken = signAccessToken('usr_mapper', 'map@example.com');

      // GET /api/maps/route?from_lat=12.9716&from_lng=77.5946&to_lat=13.0827&to_lng=80.2707
      const resRoute = await app.inject({
        method: 'GET',
        url: '/api/maps/route?from_lat=12.9716&from_lng=77.5946&to_lat=13.0827&to_lng=80.2707',
        headers: {
          authorization: `Bearer ${userToken}`,
        },
      });

      expect(resRoute.statusCode).toBe(200);
      const body = JSON.parse(resRoute.body);
      expect(body.distance_km).toBeGreaterThan(200);
      expect(body.source).toBe('straight-line');
      expect(body.summary).toMatch(/straight-line/i);
    } finally {
      prisma.user.findUnique = origUserFindUnique;
    }
  });

  // --------------------------------------------------------------------------
  // 3. Account Deactivation & 30-Day Recovery Lifecycle
  // --------------------------------------------------------------------------
  it('[INF-ACC-01] manages account deactivation, scheduled deletion, and account recovery', async () => {
    let mockAccountStatus = 'ACTIVE';
    let mockDeletionRequests: any[] = [];

    const origUserFindUnique = prisma.user.findUnique;
    const origTransaction = prisma.$transaction;
    const origDelFind = prisma.accountDeletionRequest.findFirst;

    prisma.user.findUnique = (async ({ where }: any) => {
      if (where.user_id === 'usr_lifecycle') {
        return {
          user_id: 'usr_lifecycle',
          email: 'life@example.com',
          name: 'Lifecycle Tester',
          role: 'user',
          account_status: mockAccountStatus,
        };
      }
      return null;
    }) as any;

    prisma.accountDeletionRequest.findFirst = (async ({ where }: any) => {
      return mockDeletionRequests.find((r) => r.user_id === where.user_id && r.status === where.status) || null;
    }) as any;

    prisma.$transaction = (async (callback: any) => {
      const txMock = {
        accountDeletionRequest: {
          create: async ({ data }: any) => {
            mockDeletionRequests.push(data);
            return data;
          },
          updateMany: async ({ where, data }: any) => {
            mockDeletionRequests = mockDeletionRequests.map((r) =>
              r.user_id === where.user_id ? { ...r, ...data } : r,
            );
            return { count: 1 };
          },
        },
        user: {
          update: async ({ data }: any) => {
            if (data.account_status) mockAccountStatus = data.account_status;
            return { user_id: 'usr_lifecycle', account_status: mockAccountStatus };
          },
        },
        userSession: {
          deleteMany: async () => ({ count: 1 }),
          create: async ({ data }: any) => data,
        },
      };
      return callback(txMock);
    }) as any;

    try {
      const app = await buildApp();
      const userToken = signAccessToken('usr_lifecycle', 'life@example.com');

      // 1. Deactivate Account
      const resDeact = await app.inject({
        method: 'POST',
        url: '/api/account/deactivate',
        headers: {
          authorization: `Bearer ${userToken}`,
        },
        payload: { reason: 'Taking a travel break' },
      });

      expect(resDeact.statusCode).toBe(200);
      const bodyDeact = JSON.parse(resDeact.body);
      expect(bodyDeact.status).toBe('PENDING_DELETION');
      expect(mockAccountStatus).toBe('PENDING_DELETION');

      // 2. Cancel Deletion / Recover Account
      const resRecover = await app.inject({
        method: 'POST',
        url: '/api/account/cancel-deletion',
        headers: {
          authorization: `Bearer ${userToken}`,
        },
      });

      expect(resRecover.statusCode).toBe(200);
      const bodyRecover = JSON.parse(resRecover.body);
      expect(bodyRecover.success).toBe(true);
      expect(mockAccountStatus).toBe('ACTIVE');
    } finally {
      prisma.user.findUnique = origUserFindUnique;
      prisma.$transaction = origTransaction;
      prisma.accountDeletionRequest.findFirst = origDelFind;
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[INF-RTE-01] enforces authentication guards across protected infra routes', async () => {
    const app = await buildApp();

    // 1. GET /api/maps/route without auth -> 401
    const resMap = await app.inject({
      method: 'GET',
      url: '/api/maps/route?from_lat=12&from_lng=77&to_lat=13&to_lng=80',
    });
    expect(resMap.statusCode).toBe(401);

    // 2. POST /api/account/deactivate without auth -> 401
    const resDeact = await app.inject({
      method: 'POST',
      url: '/api/account/deactivate',
      payload: {},
    });
    expect(resDeact.statusCode).toBe(401);

    // 3. POST /api/account/cancel-deletion without auth -> 401
    const resCancel = await app.inject({
      method: 'POST',
      url: '/api/account/cancel-deletion',
    });
    expect(resCancel.statusCode).toBe(401);
  });

  // --------------------------------------------------------------------------
  // 5. Parameter Validation & Map Fallback Edge Cases
  // --------------------------------------------------------------------------
  it('[INF-MAP-02] returns 422 when missing required map query parameters', async () => {
    const origUserFindUnique = prisma.user.findUnique;
    prisma.user.findUnique = (async () => ({
      user_id: 'usr_mapper',
      email: 'map@example.com',
      name: 'Mapper',
      role: 'user',
      status: 'ACTIVE',
    })) as any;

    try {
      const app = await buildApp();
      const userToken = signAccessToken('usr_mapper', 'map@example.com');

      // Missing from_lat, to_lat etc -> 422 Unprocessable Entity
      const resBadCoords = await app.inject({
        method: 'GET',
        url: '/api/maps/route',
        headers: {
          authorization: `Bearer ${userToken}`,
        },
      });
      expect(resBadCoords.statusCode).toBe(422);
    } finally {
      prisma.user.findUnique = origUserFindUnique;
    }
  });
});

