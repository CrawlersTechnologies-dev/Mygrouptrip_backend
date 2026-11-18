import { prisma } from '../shared/database/prisma.client.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { sessionTokenMatchVariants } from '../utils/sessionToken.js';
import type { AuthenticatedUser } from '../middleware/auth.js';
import { checkTokenRevocation, type RevocationStatus } from '../modules/auth/session-revocation.service.js';
import { ACCOUNT_STATUSES, isBlockedAccountStatus, normalizeRole } from '../utils/roles.js';

export interface WsAuthOptions {
  /** Reject when revocation state is unknown (Redis unavailable). Use for sockets that accept writes. */
  failClosedWhenRevocationUnknown?: boolean;
}

/**
 * Authenticate a WebSocket via its `token` query param.
 * Same dual-path logic as the HTTP auth guard:
 *   1) HS256 JWT (sub = user_id)
 *   2) Emergent session_token stored in `user_sessions`
 */
export async function wsAuthenticate(token: string, options: WsAuthOptions = {}): Promise<AuthenticatedUser | null> {
  if (!token) return null;
  const rejects = (status: RevocationStatus) =>
    status === 'revoked' || (status === 'unknown' && Boolean(options.failClosedWhenRevocationUnknown));

  const payload = verifyAccessToken(token);
  if (payload && typeof payload.sub === 'string') {
    const revocation = await checkTokenRevocation(
      token,
      payload.sub,
      payload.iat as number | undefined,
      payload.sid as string | undefined
    );
    if (rejects(revocation)) {
      return null;
    }
    const u = await prisma.user.findUnique({ where: { user_id: payload.sub } });
    if (u) return canUseSocket(u) ? serialize(u) : null;
  }

  try {
    const variants = sessionTokenMatchVariants(token);
    const session = await prisma.userSession.findFirst({ where: { session_token: { in: variants } } });
    if (session && session.expires_at.getTime() >= Date.now()) {
      if (rejects(await checkTokenRevocation(token, session.user_id))) {
        return null;
      }
      const u = await prisma.user.findUnique({ where: { user_id: session.user_id } });
      if (u) return canUseSocket(u) ? serialize(u) : null;
    }
  } catch {
    // Fail closed if session store is unreachable
  }

  return null;
}

/** Sockets have no recovery routes, so every restricted status the HTTP guard blocks is rejected here. */
function canUseSocket(u: { account_status?: string | null }): boolean {
  const status = normalizeRole(u.account_status || ACCOUNT_STATUSES.ACTIVE);
  return !isBlockedAccountStatus(status) && !SOCKET_RESTRICTED_STATUSES.has(status);
}

const SOCKET_RESTRICTED_STATUSES: ReadonlySet<string> = new Set([
  ACCOUNT_STATUSES.PENDING_DELETION,
  ACCOUNT_STATUSES.DEACTIVATED,
  ACCOUNT_STATUSES.DELETED,
]);

function serialize(u: Record<string, unknown>): AuthenticatedUser {
  const out = { ...u } as Record<string, unknown>;
  delete out.password_hash;
  if (out.created_at instanceof Date) out.created_at = (out.created_at as Date).toISOString();
  return out as unknown as AuthenticatedUser;
}
