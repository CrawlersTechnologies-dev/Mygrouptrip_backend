import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { redisManager, redisReconnectDelay, RedisUnavailableError } from '../src/utils/redisManager.js';
import {
  checkTokenRevocation,
  isTokenRevoked,
  revokeToken,
} from '../src/modules/auth/session-revocation.service.js';
import { authGuard, authenticateFromToken, isRevocationUnverified } from '../src/middleware/auth.js';
import { wsAuthenticate } from '../src/websocket/wsAuth.js';
import { signAccessToken } from '../src/utils/jwt.js';

const USER_ID = 'user_revocation_hybrid';

/** Simulates a deployment with REDIS_URL set whose Redis is currently unreachable. */
function simulateRedisOutage() {
  (redisManager as unknown as { _configured: boolean })._configured = true;
  vi.spyOn(redisManager, 'available', 'get').mockReturnValue(false);
}

const guardRequest = (token: string, method: string, url: string) =>
  ({
    method,
    headers: { authorization: `Bearer ${token}` },
    raw: { url },
    routeOptions: { url },
  }) as any;

describe('Token revocation hybrid policy (SEC-08)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    redisManager.clearMemoryCache();
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: USER_ID,
      email: 'hybrid@mygrouptrip.in',
      name: 'Hybrid User',
      role: 'user',
      account_status: 'ACTIVE',
      created_at: new Date(),
    } as any);
    vi.spyOn(prisma.userSession, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.userSession, 'deleteMany').mockResolvedValue({ count: 0 } as any);
  });

  afterEach(() => {
    (redisManager as unknown as { _configured: boolean })._configured = false;
    redisManager.clearMemoryCache();
  });

  describe('Redis reconnect strategy', () => {
    it('backs off exponentially, caps the delay, and never gives up', () => {
      expect(redisReconnectDelay(1)).toBe(200);
      expect(redisReconnectDelay(2)).toBe(400);
      expect(redisReconnectDelay(5)).toBe(3200);
      expect(redisReconnectDelay(50)).toBe(30_000);
      expect(redisReconnectDelay(10_000)).toBe(30_000);
    });
  });

  describe('revocation status', () => {
    it('reads the memory store normally when Redis is not configured', async () => {
      const token = signAccessToken(USER_ID, 'hybrid@mygrouptrip.in');
      expect(await checkTokenRevocation(token, USER_ID)).toBe('active');
      await revokeToken(token);
      expect(await checkTokenRevocation(token, USER_ID)).toBe('revoked');
    });

    it('reports unknown, not active, when configured Redis is unreachable', async () => {
      simulateRedisOutage();
      await expect(redisManager.getStrict('any')).rejects.toBeInstanceOf(RedisUnavailableError);

      const token = signAccessToken(USER_ID, 'hybrid@mygrouptrip.in');
      expect(await checkTokenRevocation(token, USER_ID)).toBe('unknown');
      expect(await isTokenRevoked(token, USER_ID)).toBe(false);
    });

    it('still honours revocations recorded locally during the outage', async () => {
      simulateRedisOutage();
      const token = signAccessToken(USER_ID, 'hybrid@mygrouptrip.in');
      await revokeToken(token);
      expect(await checkTokenRevocation(token, USER_ID)).toBe('revoked');
    });
  });

  describe('HTTP guard', () => {
    it('fails open for read-only traveler requests', async () => {
      simulateRedisOutage();
      const token = signAccessToken(USER_ID, 'hybrid@mygrouptrip.in');

      for (const url of ['/api/trips', '/api/tours/departures/dep_1', '/api/auth/me']) {
        const req = guardRequest(token, 'GET', url);
        await expect(authGuard(req, {} as any)).resolves.toBeUndefined();
        expect(req.user?.user_id).toBe(USER_ID);
      }
    });

    it('fails closed with 503 for writes and sensitive areas', async () => {
      simulateRedisOutage();
      const token = signAccessToken(USER_ID, 'hybrid@mygrouptrip.in');

      for (const [method, url] of [
        ['POST', '/api/trips'],
        ['PATCH', '/api/trips/:trip_id'],
        ['DELETE', '/api/account'],
        ['GET', '/api/admin/users'],
        ['GET', '/api/agency/me'],
        ['GET', '/api/business/memberships/my'],
        ['GET', '/api/account/account-status'],
        ['GET', '/api/user/payment-history'],
      ]) {
        const req = guardRequest(token, method, url);
        await expect(authGuard(req, {} as any)).rejects.toMatchObject({ statusCode: 503 });
        expect(req.user).toBeUndefined();
      }
    });

    it('does not flag users when Redis is healthy or not configured', async () => {
      const token = signAccessToken(USER_ID, 'hybrid@mygrouptrip.in');
      const user = await authenticateFromToken(token);
      expect(user).not.toBeNull();
      expect(isRevocationUnverified(user!)).toBe(false);
      expect(Object.keys(user!).filter((key) => /revocation/i.test(key))).toEqual([]);

      const req = guardRequest(token, 'POST', '/api/trips');
      await expect(authGuard(req, {} as any)).resolves.toBeUndefined();
    });
  });

  describe('WebSockets', () => {
    it('lets fail-open sockets through and rejects write sockets while revocation is unknown', async () => {
      simulateRedisOutage();
      const token = signAccessToken(USER_ID, 'hybrid@mygrouptrip.in');

      expect(await wsAuthenticate(token)).not.toBeNull();
      expect(await wsAuthenticate(token, { failClosedWhenRevocationUnknown: true })).toBeNull();
    });
  });
});
