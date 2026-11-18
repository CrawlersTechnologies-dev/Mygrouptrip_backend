import { redisManager, RedisUnavailableError } from '../../utils/redisManager.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { verifyAccessToken } from '../../utils/jwt.js';
import { sessionTokenMatchVariants } from '../../utils/sessionToken.js';

const DEFAULT_REVOCATION_TTL_SECONDS = 7 * 24 * 3600; // 7 days

/**
 * Mark a session as actively registered in the database session table.
 */
export async function markSessionTracked(token: string, sid?: string): Promise<void> {
  const ttl = DEFAULT_REVOCATION_TTL_SECONDS;
  if (token) {
    await redisManager.set(`auth:tracked_session:${token}`, '1', ttl).catch(() => {});
  }
  if (sid) {
    await redisManager.set(`auth:tracked_session:${sid}`, '1', ttl).catch(() => {});
  }
}

/**
 * Explicitly revoke a specific session/token (e.g. on /logout).
 */
export async function revokeToken(token: string): Promise<void> {
  if (!token || typeof token !== 'string') return;

  // 1. Calculate remaining TTL based on JWT exp and extract sid
  let sid: string | undefined;
  let ttl = DEFAULT_REVOCATION_TTL_SECONDS;
  try {
    const payload = verifyAccessToken(token);
    if (payload) {
      if (typeof payload.exp === 'number') {
        const nowSec = Math.floor(Date.now() / 1000);
        ttl = Math.max(60, payload.exp - nowSec);
      }
      if (typeof payload.sid === 'string') {
        sid = payload.sid;
      }
    }
  } catch {
    // Keep default TTL if decode fails
  }

  // 2. Mark revoked in fast cache (Redis or in-memory fallback)
  const tokenKey = `auth:revoked_token:${token}`;
  await redisManager.set(tokenKey, '1', ttl).catch(() => {});
  await redisManager.del(`auth:tracked_session:${token}`).catch(() => {});

  if (sid) {
    const sessionKey = `auth:revoked_session:${sid}`;
    await redisManager.set(sessionKey, '1', ttl).catch(() => {});
    await redisManager.del(`auth:tracked_session:${sid}`).catch(() => {});
  }

  // 3. Delete from database userSession table if recorded
  try {
    const orConditions: Array<{ session_token: string }> = sessionTokenMatchVariants(token).map((t) => ({
      session_token: t,
    }));
    if (sid) {
      for (const s of sessionTokenMatchVariants(sid)) {
        orConditions.push({ session_token: s });
      }
    }
    await prisma.userSession.deleteMany({ where: { OR: orConditions } });
  } catch {
    // Ignore database session deletion failure (e.g. if mocked or table offline)
  }
}

/**
 * Revoke all active sessions and invalidate all issued tokens for a user
 * (e.g. on account deactivation, deletion, password reset, or admin revocation).
 */
export async function revokeAllUserSessions(userId: string): Promise<void> {
  if (!userId || typeof userId !== 'string') return;

  const nowSec = Math.floor(Date.now() / 1000);
  const userKey = `auth:revoked_user:${userId}`;

  // 1. Set user-level revocation epoch in fast cache. Every token issued at or before it is rejected,
  // while tokens issued afterwards stay valid however many times sessions are revoked.
  await redisManager.set(userKey, String(nowSec), DEFAULT_REVOCATION_TTL_SECONDS).catch(() => {});

  // 2. Delete all sessions for this user in DB
  try {
    await prisma.userSession.deleteMany({ where: { user_id: userId } });
  } catch {
    // Ignore database session deletion failure
  }
}

/**
 * - `revoked`: a denylist, epoch or session check rejects the token.
 * - `active`: every check passed.
 * - `unknown`: Redis is configured but unreachable, so revocations recorded there cannot be seen.
 *   Callers decide whether to fail open or closed.
 */
export type RevocationStatus = 'revoked' | 'active' | 'unknown';

type KeyReader = (key: string) => Promise<string | null>;

export async function checkTokenRevocation(
  token: string,
  userId?: string,
  iat?: number,
  sid?: string
): Promise<RevocationStatus> {
  if (!token || typeof token !== 'string') return 'revoked';

  try {
    const revoked = await evaluateRevocation((key) => redisManager.getStrict(key), token, userId, iat, sid);
    return revoked ? 'revoked' : 'active';
  } catch (err) {
    if (!(err instanceof RedisUnavailableError)) {
      // Unexpected evaluation errors keep the historical behavior of not blocking the user.
      return 'active';
    }
  }

  // Redis is down: still honour revocations this process recorded in its fallback cache.
  try {
    const revokedLocally = await evaluateRevocation((key) => redisManager.get(key), token, userId, iat, sid);
    return revokedLocally ? 'revoked' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Check whether a token or its associated user session has been revoked.
 * Fails open when revocation state is unknown; use checkTokenRevocation to choose otherwise.
 */
export async function isTokenRevoked(
  token: string,
  userId?: string,
  iat?: number,
  sid?: string
): Promise<boolean> {
  return (await checkTokenRevocation(token, userId, iat, sid)) === 'revoked';
}

async function evaluateRevocation(
  read: KeyReader,
  token: string,
  userId?: string,
  iat?: number,
  sid?: string
): Promise<boolean> {
  // 1. Check token-specific denylist
  const tokenKey = `auth:revoked_token:${token}`;
  const tokenRevoked = await read(tokenKey);
  if (tokenRevoked) {
    return true;
  }

  // 2. Check session-specific denylist (sid)
  let tokenSid = sid;
  let tokenIat = iat;

  if (!tokenSid || typeof tokenIat !== 'number') {
    const payload = verifyAccessToken(token);
    if (payload) {
      if (!tokenSid && typeof payload.sid === 'string') {
        tokenSid = payload.sid;
      }
      if (typeof tokenIat !== 'number' && typeof payload.iat === 'number') {
        tokenIat = payload.iat;
      }
    }
  }

  if (tokenSid) {
    const sessionKey = `auth:revoked_session:${tokenSid}`;
    const sessionRevoked = await read(sessionKey);
    if (sessionRevoked) {
      return true;
    }
  }

  // 3. Check user-level revocation epoch
  if (userId) {
    const userKey = `auth:revoked_user:${userId}`;
    const revokedAtStr = await read(userKey);
    if (revokedAtStr) {
      const revokedAtSec = parseInt(revokedAtStr, 10);
      if (typeof tokenIat === 'number') {
        if (tokenIat <= revokedAtSec) {
          return true;
        }
      } else {
        // If no iat available on legacy token, fail closed when user sessions were revoked
        return true;
      }
    }
  }

  // 4. Database session table check:
  // If a session was recorded in userSession, verify that it was not deleted or expired.
  const isTracked =
    (await read(`auth:tracked_session:${token}`)) ||
    (tokenSid ? await read(`auth:tracked_session:${tokenSid}`) : null);

  if (isTracked) {
    try {
      const orConditions: Array<{ session_token: string }> = sessionTokenMatchVariants(token).map((t) => ({
        session_token: t,
      }));
      if (tokenSid) {
        for (const s of sessionTokenMatchVariants(tokenSid)) {
          orConditions.push({ session_token: s });
        }
      }
      const sessionRow = await prisma.userSession.findFirst({
        where: { OR: orConditions },
      });
      if (!sessionRow || sessionRow.expires_at.getTime() < Date.now()) {
        return true;
      }
    } catch {
      // Fallback to cache denylists if DB call errors
    }
  }

  return false;
}
