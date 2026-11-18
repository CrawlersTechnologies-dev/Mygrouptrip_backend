import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken, verifyAccessToken } from '../src/utils/jwt.js';
import { redisManager } from '../src/utils/redisManager.js';
import { wsAuthenticate } from '../src/websocket/wsAuth.js';
import { authenticateFromToken } from '../src/middleware/auth.js';
import {
  revokeToken,
  revokeAllUserSessions,
  isTokenRevoked,
  markSessionTracked,
} from '../src/modules/auth/session-revocation.service.js';

describe('[AUDIT-S05] Session Security & Token Revocation Enforcement', () => {
  const mockUser = {
    user_id: 'usr_audit_s05_1',
    email: 'session_test@mygrouptrip.in',
    name: 'Session Test User',
    role: 'user',
    auth_provider: 'email',
    account_status: 'ACTIVE',
    created_at: new Date(),
    host_profile: null,
    business_memberships: [],
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    redisManager.clearMemoryCache();
    vi.spyOn(prisma.user, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where?.user_id === mockUser.user_id || where?.email === mockUser.email) {
        return mockUser as any;
      }
      return null;
    });
    vi.spyOn(prisma.userSession, 'deleteMany').mockResolvedValue({ count: 1 } as any);
    vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(null);
  });

  // --------------------------------------------------------------------------
  // 1. Direct Revocation Service Unit Tests
  // --------------------------------------------------------------------------
  it('isTokenRevoked returns false for fresh unrevoked token and true after revokeToken', async () => {
    const token = signAccessToken(mockUser.user_id, mockUser.email);
    expect(await isTokenRevoked(token, mockUser.user_id)).toBe(false);

    await revokeToken(token);
    expect(await isTokenRevoked(token, mockUser.user_id)).toBe(true);
  });

  it('revokeAllUserSessions invalidates all prior tokens for user, allows fresh tokens', async () => {
    const oldToken = signAccessToken(mockUser.user_id, mockUser.email);
    expect(await isTokenRevoked(oldToken, mockUser.user_id)).toBe(false);

    // Wait 1 second to guarantee different iat seconds
    await new Promise((r) => setTimeout(r, 1100));

    await revokeAllUserSessions(mockUser.user_id);

    // Old token should now be considered revoked
    expect(await isTokenRevoked(oldToken, mockUser.user_id)).toBe(true);

    // Freshly issued token (iat > revocation epoch) is valid
    await new Promise((r) => setTimeout(r, 1100));
    const newToken = signAccessToken(mockUser.user_id, mockUser.email);
    expect(await isTokenRevoked(newToken, mockUser.user_id)).toBe(false);
  });

  // --------------------------------------------------------------------------
  // 2. HTTP Endpoint: /logout Invalidation with Authorization Header
  // --------------------------------------------------------------------------
  it('logged out Bearer token is immediately rejected with 401 on protected endpoints', async () => {
    const app = await buildApp();
    const token = signAccessToken(mockUser.user_id, mockUser.email);

    // 1. Token is active and can access /api/auth/me
    const resBefore = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resBefore.statusCode).toBe(200);

    // 2. User logs out
    const resLogout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resLogout.statusCode).toBe(200);
    expect(JSON.parse(resLogout.body).ok).toBe(true);

    // 3. Same token re-used -> 401 Unauthorized
    const resAfter = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resAfter.statusCode).toBe(401);
  });

  // --------------------------------------------------------------------------
  // 3. HTTP Endpoint: /logout Invalidation with Cookie Token
  // --------------------------------------------------------------------------
  it('logged out Cookie access_token is immediately rejected with 401 on protected endpoints', async () => {
    const app = await buildApp();
    const token = signAccessToken(mockUser.user_id, mockUser.email);

    // 1. Access /api/auth/me via Cookie
    const resBefore = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { access_token: token },
    });
    expect(resBefore.statusCode).toBe(200);

    // 2. Logout with Cookie
    const resLogout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: { access_token: token },
    });
    expect(resLogout.statusCode).toBe(200);

    // 3. Cookie re-used -> 401 Unauthorized
    const resAfter = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { access_token: token },
    });
    expect(resAfter.statusCode).toBe(401);
  });

  // --------------------------------------------------------------------------
  // 4. HTTP Endpoint: /logout-all Invalidates All Sessions
  // --------------------------------------------------------------------------
  it('/logout-all invalidates all active sessions for the user', async () => {
    const app = await buildApp();
    const device1Token = signAccessToken(mockUser.user_id, mockUser.email);

    // Wait 1 second before creating device 2 token
    const device2Token = signAccessToken(mockUser.user_id, mockUser.email);

    // Both devices can access /api/auth/me
    const resDev1 = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${device1Token}` },
    });
    expect(resDev1.statusCode).toBe(200);

    const resDev2 = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${device2Token}` },
    });
    expect(resDev2.statusCode).toBe(200);

    // Wait 1.1s so epoch is strictly > iat
    await new Promise((r) => setTimeout(r, 1100));

    // Device 1 calls /logout-all
    const resLogoutAll = await app.inject({
      method: 'POST',
      url: '/api/auth/logout-all',
      headers: { authorization: `Bearer ${device1Token}` },
    });
    expect(resLogoutAll.statusCode).toBe(200);
    expect(JSON.parse(resLogoutAll.body).ok).toBe(true);

    // Both devices are now rejected
    const resDev1After = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${device1Token}` },
    });
    expect(resDev1After.statusCode).toBe(401);

    const resDev2After = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${device2Token}` },
    });
    expect(resDev2After.statusCode).toBe(401);
  });

  // --------------------------------------------------------------------------
  // 5. WebSocket Authentication Rejection on Revocation
  // --------------------------------------------------------------------------
  it('wsAuthenticate rejects revoked session token', async () => {
    const token = signAccessToken(mockUser.user_id, mockUser.email);

    const wsUserBefore = await wsAuthenticate(token);
    expect(wsUserBefore).not.toBeNull();
    expect(wsUserBefore?.user_id).toBe(mockUser.user_id);

    await revokeToken(token);

    const wsUserAfter = await wsAuthenticate(token);
    expect(wsUserAfter).toBeNull();
  });

  // --------------------------------------------------------------------------
  // 6. Revocable Session Identity (sid) & Versioning in JWT
  // --------------------------------------------------------------------------
  it('signAccessToken embeds revocable session identity (sid) and version', () => {
    const token = signAccessToken(mockUser.user_id, mockUser.email);
    const decoded = verifyAccessToken(token);

    expect(decoded).not.toBeNull();
    expect(decoded?.sub).toBe(mockUser.user_id);
    expect(decoded?.email).toBe(mockUser.email);
    expect(decoded?.sid).toBeDefined();
    expect(typeof decoded?.sid).toBe('string');
    expect(decoded?.sid).toMatch(/^sess_[a-f0-9]{32}$/);
    expect(decoded?.session_version).toBe(1);

    // Custom sessionId and sessionVersion
    const customToken = signAccessToken(
      mockUser.user_id,
      mockUser.email,
      'FULL_SESSION',
      'sess_custom_id_123',
      4
    );
    const customDecoded = verifyAccessToken(customToken);
    expect(customDecoded?.sid).toBe('sess_custom_id_123');
    expect(customDecoded?.session_version).toBe(4);
  });

  // --------------------------------------------------------------------------
  // 7. Revocation via Session Identity (sid)
  // --------------------------------------------------------------------------
  it('isTokenRevoked checks session-level sid denylist directly', async () => {
    const token = signAccessToken(mockUser.user_id, mockUser.email);
    const payload = verifyAccessToken(token)!;
    expect(payload.sid).toBeDefined();

    expect(await isTokenRevoked(token, mockUser.user_id)).toBe(false);

    // Revoke the sid in Redis/cache
    await redisManager.set(`auth:revoked_session:${payload.sid}`, '1', 3600);

    // Token must be recognized as revoked via its sid
    expect(await isTokenRevoked(token, mockUser.user_id)).toBe(true);

    const user = await authenticateFromToken(token);
    expect(user).toBeNull();
  });

  // --------------------------------------------------------------------------
  // 8. Repeated revoke-all (e.g. two password resets in a week)
  // --------------------------------------------------------------------------
  it('a login after a second revoke-all is accepted while every earlier token stays revoked', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-29T10:00:00Z'));
      const firstToken = signAccessToken(mockUser.user_id, mockUser.email);
      vi.setSystemTime(new Date('2026-10-29T10:00:05Z'));
      await revokeAllUserSessions(mockUser.user_id);

      vi.setSystemTime(new Date('2026-10-29T10:00:10Z'));
      const secondToken = signAccessToken(mockUser.user_id, mockUser.email);
      vi.setSystemTime(new Date('2026-10-29T10:00:15Z'));
      await revokeAllUserSessions(mockUser.user_id);

      vi.setSystemTime(new Date('2026-10-29T10:00:20Z'));
      const freshToken = signAccessToken(mockUser.user_id, mockUser.email);

      expect(await isTokenRevoked(firstToken, mockUser.user_id)).toBe(true);
      expect(await isTokenRevoked(secondToken, mockUser.user_id)).toBe(true);
      expect(await isTokenRevoked(freshToken, mockUser.user_id)).toBe(false);
      expect(await authenticateFromToken(freshToken)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // --------------------------------------------------------------------------
  // 9. Session Table Consultation & Row Deletion Invalidation
  // --------------------------------------------------------------------------
  it('deleting tracked userSession row causes authenticateFromToken and isTokenRevoked to reject the token', async () => {
    const token = signAccessToken(mockUser.user_id, mockUser.email);
    const payload = verifyAccessToken(token)!;
    expect(payload.sid).toBeDefined();

    // 1. Simulate session recorded in database
    let sessionExists = true;
    vi.spyOn(prisma.userSession, 'findFirst').mockImplementation(async () => {
      if (sessionExists) {
        return {
          session_token: token,
          user_id: mockUser.user_id,
          expires_at: new Date(Date.now() + 3600 * 1000),
          created_at: new Date(),
        } as any;
      }
      return null;
    });
    await markSessionTracked(token, payload.sid);

    // Session exists and is unrevoked -> authentication succeeds
    expect(await isTokenRevoked(token, mockUser.user_id)).toBe(false);
    const userBefore = await authenticateFromToken(token);
    expect(userBefore).not.toBeNull();
    expect(userBefore?.user_id).toBe(mockUser.user_id);

    // 2. Simulate userSession row deletion (e.g. database session deletion / admin revocation)
    sessionExists = false;

    // Token is recognized as revoked because userSession row no longer exists
    expect(await isTokenRevoked(token, mockUser.user_id)).toBe(true);
    const userAfter = await authenticateFromToken(token);
    expect(userAfter).toBeNull();
  });
});
