import { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../shared/database/prisma.client.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { sessionTokenMatchVariants } from '../utils/sessionToken.js';
import { httpError } from '../utils/httpError.js';
import { env } from '../config/env.js';
import { checkTokenRevocation, type RevocationStatus } from '../modules/auth/session-revocation.service.js';
import {
  ADMIN_ROLES,
  isAdminRole,
  isBlockedAccountStatus,
  isOperableHostStatus,
  normalizeRole,
  resolveAdminPermissions,
  resolveAdminRole,
  type AdminPermission,
  type AdminRole,
} from '../utils/roles.js';
import { logger } from '../utils/logger.js';

/** Users authenticated while revocation state was unknown (Redis configured but unreachable). */
const revocationUnverified = new WeakSet<AuthenticatedUser>();

export function isRevocationUnverified(user: AuthenticatedUser): boolean {
  return revocationUnverified.has(user);
}

function withRevocationStatus(user: AuthenticatedUser, status: RevocationStatus): AuthenticatedUser {
  if (status === 'unknown') revocationUnverified.add(user);
  return user;
}

/**
 * Preserves the exact Python behavior:
 *  1. Look up `access_token` cookie, fall back to Authorization: Bearer.
 *  2. First try JWT (HS256, `{ sub, email, ... }`).
 *  3. If JWT fails, treat the token as an Emergent `session_token` and check
 *     `user_sessions` for a non-expired row.
 *  4. Return the user (without password_hash) or throw 401.
 */
export interface AuthenticatedUser {
  user_id: string;
  email: string;
  name: string;
  picture: string;
  role: string;
  admin_role?: AdminRole | null;
  admin_role_id?: string | null;
  admin_role_name?: string | null;
  admin_permissions?: AdminPermission[];
  auth_provider: string;
  account_status?: string | null;
  google_sub?: string | null;
  email_verified?: boolean;
  theme?: string | null;
  phone?: string | null;
  gender?: string | null;
  phone_verified_at?: Date | string | null;
  profile_completed_at?: Date | string | null;
  token_type?: 'FULL_SESSION' | 'PROFILE_SETUP';
  bio?: string | null;
  location?: string | null;
  travel_style?: string[];
  is_verified?: boolean;
  is_verified_host?: boolean;
  hidden_features?: unknown;
  created_at: string;
}

function serializeUser(u: Record<string, unknown>): AuthenticatedUser {
  const out = { ...u } as Record<string, unknown>;
  delete out.password_hash;
  // Coerce Date -> ISO string for API compatibility.
  if (out.created_at instanceof Date) out.created_at = out.created_at.toISOString();

  const rawHf = (out.hidden_features as Record<string, unknown>) || {};
  const hiddenList = Array.isArray(rawHf) ? rawHf : (((rawHf.hidden as string[]) || []));
  const bio = (typeof rawHf.bio === 'string' ? rawHf.bio : '') || ((out.host_profile as any)?.bio as string) || '';
  const location = (typeof rawHf.location === 'string' ? rawHf.location : '') || (out.city ? `${out.city}${out.country ? ', ' + out.country : ''}` : '');
  const travelStyle = Array.isArray(rawHf.travel_style) ? rawHf.travel_style : [];

  const rawRole = normalizeRole(String(out.role || 'user'));
  const isAdmin = isAdminRole(rawRole);
  const isDirectHostApproved = isOperableHostStatus((out.host_profile as any)?.status);
  const isMemberHostApproved = Boolean(
    (out.business_memberships as any[])?.some((m) => isOperableHostStatus(m?.host?.status))
  );
  const isHostApproved = isDirectHostApproved || isMemberHostApproved;
  const isVerified = Boolean(isAdmin || isHostApproved || rawHf.is_verified);

  const roleDefinition = out.admin_role_definition as { name?: string; permissions?: unknown } | null | undefined;
  delete out.admin_role_definition;
  out.role = rawRole;
  out.admin_role = resolveAdminRole(rawRole, out.admin_role, out.admin_role_id);
  out.admin_role_name = out.admin_role === ADMIN_ROLES.CUSTOM ? (roleDefinition?.name ?? null) : null;
  out.admin_permissions = resolveAdminPermissions(
    { role: rawRole, admin_role: out.admin_role, admin_role_id: out.admin_role_id },
    roleDefinition?.permissions,
  );
  out.bio = bio;
  out.location = location;
  out.travel_style = travelStyle;
  out.hidden_features = hiddenList;
  out.is_verified = isVerified;
  out.is_verified_host = isHostApproved;
  out.account_status = (u.account_status as string) || 'ACTIVE';

  return out as unknown as AuthenticatedUser;
}

export async function authenticateFromToken(
  token: string | null,
): Promise<AuthenticatedUser | null> {
  if (!token) return null;

  // 1) JWT
  const payload = verifyAccessToken(token);
  if (payload && typeof payload.sub === 'string') {
    const revocation = await checkTokenRevocation(
      token,
      payload.sub,
      payload.iat as number | undefined,
      payload.sid as string | undefined
    );
    if (revocation === 'revoked') {
      return null;
    }
    const user = await prisma.user.findUnique({
      where: { user_id: payload.sub },
      include: {
        host_profile: {
          select: { host_id: true, status: true, bio: true },
        },
        business_memberships: {
          where: { status: 'ACTIVE' },
          select: {
            host: {
              select: { host_id: true, status: true },
            },
          },
        },
        admin_role_definition: { select: { name: true, permissions: true } },
      },
    });
    if (user) {
      if (user.account_status === 'DELETED') {
        return null;
      }
      const sUser = serializeUser(user as unknown as Record<string, unknown>);
      // A setup token is deliberately restricted until the user completes their
      // profile.  Agency approval is a server-authoritative completion event,
      // though, and can happen after the browser has stored the original setup
      // token.  Do not leave an approved operator locked out until that old
      // token expires: re-evaluate the current HostProfile status on every
      // authenticated request and promote only an actually approved host.
      //
      // This is not a permission bypass.  The database remains the authority;
      // unapproved profiles retain PROFILE_SETUP restrictions.
      sUser.token_type =
        payload.token_type === 'PROFILE_SETUP' && sUser.is_verified_host
          ? 'FULL_SESSION'
          : (payload.token_type || 'FULL_SESSION');
      return withRevocationStatus(sUser, revocation);
    }
  }

  // 2) Emergent session token
  const sessionVariants = sessionTokenMatchVariants(token);
  const session = await prisma.userSession.findFirst({ where: { session_token: { in: sessionVariants } } });
  if (session && session.expires_at.getTime() >= Date.now()) {
    const revocation = await checkTokenRevocation(token, session.user_id);
    if (revocation === 'revoked') {
      return null;
    }
    const user = await prisma.user.findUnique({
      where: { user_id: session.user_id },
      include: {
        host_profile: {
          select: { host_id: true, status: true, bio: true },
        },
        business_memberships: {
          where: { status: 'ACTIVE' },
          select: {
            host: {
              select: { host_id: true, status: true },
            },
          },
        },
        admin_role_definition: { select: { name: true, permissions: true } },
      },
    });
    if (user) {
      if (user.account_status === 'DELETED') {
        return null;
      }
      const sUser = serializeUser(user as unknown as Record<string, unknown>);
      sUser.token_type = 'FULL_SESSION';
      return withRevocationStatus(sUser, revocation);
    }
  }

  return null;
}

export function extractToken(request: FastifyRequest): string | null {
  const cookie = (request as unknown as { cookies?: Record<string, string> }).cookies?.access_token;
  if (cookie) return cookie;
  const auth = request.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  return null;
}

/**
 * Path used for route-based exemptions. Prefers the matched route pattern so client-controlled
 * query strings and param values can never satisfy an allowlist entry.
 */
function routePath(request: FastifyRequest): string {
  const pattern = request.routeOptions?.url;
  if (pattern) return pattern;
  const raw = request.raw?.url || '';
  const end = raw.search(/[?#]/);
  return end === -1 ? raw : raw.slice(0, end);
}

/** True when `segments` (e.g. '/me', '/account/link-phone') appears in `path` on segment boundaries. */
function hasPathSegments(path: string, segments: string): boolean {
  return path.endsWith(segments) || path.includes(`${segments}/`);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Read requests here still need verified revocation state: admin, partner, payment and account data.
const REVOCATION_REQUIRED_PREFIXES = [
  '/api/admin',
  '/api/agency',
  '/api/business',
  '/api/host',
  '/api/tours/business',
  '/api/account',
  '/api/tickets',
  '/api/user/payment-history',
];

/** Hybrid policy: when revocation state is unknown, fail closed for writes and sensitive areas. */
function requiresVerifiedRevocation(method: string, path: string): boolean {
  if (!SAFE_METHODS.has(method.toUpperCase())) return true;
  return REVOCATION_REQUIRED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

const FAIL_OPEN_LOG_INTERVAL_MS = 60_000;
let lastFailOpenLogAt = 0;

function logRevocationFailOpen(path: string): void {
  const now = Date.now();
  if (now - lastFailOpenLogAt < FAIL_OPEN_LOG_INTERVAL_MS) return;
  lastFailOpenLogAt = now;
  logger.warn({ path }, 'token revocation state unknown (Redis unavailable); allowing read-only traveler request');
}

const RECOVERY_ROUTE_SEGMENTS = ['/cancel-deletion', '/account-status', '/logout', '/logout-all'];
const PROFILE_SETUP_ROUTE_SEGMENTS = [
  '/profile/complete',
  '/logout',
  '/logout-all',
  '/me',
  '/account/link-phone',
  '/agency',
  '/business/memberships/my',
];

/**
 * Fastify preHandler — attaches `request.user` on success, else throws 401.
 * Use via `{ preHandler: authGuard }` on a route.
 */
export async function authGuard(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = extractToken(request);
  if (!token) throw httpError(401, 'Not authenticated');
  const user = await authenticateFromToken(token);
  if (!user) throw httpError(401, 'Invalid or expired token');

  // Check Account Status & Restrictions
  const accountStatus = (user.account_status || 'ACTIVE').toUpperCase();
  const path = routePath(request);
  const isRecoveryRoute = RECOVERY_ROUTE_SEGMENTS.some((s) => hasPathSegments(path, s));

  if (isBlockedAccountStatus(accountStatus)) {
    throw httpError(403, 'Your account has been suspended.');
  }

  if ((accountStatus === 'PENDING_DELETION' || accountStatus === 'DEACTIVATED' || accountStatus === 'DELETED') && !isRecoveryRoute) {
    throw httpError(403, 'Your account is deactivated and scheduled for deletion.');
  }

  if (accountStatus !== 'ACTIVE' && !isRecoveryRoute) {
    throw httpError(403, 'Your account is not active.');
  }

  // Enforce Scoped PROFILE_SETUP token limits
  if (user.token_type === 'PROFILE_SETUP') {
    const isAllowedForSetup = PROFILE_SETUP_ROUTE_SEGMENTS.some((s) => hasPathSegments(path, s));
    if (!isAllowedForSetup) {
      throw httpError(403, 'Profile incomplete. Please complete your profile to access this feature.');
    }
  }

  if (isRevocationUnverified(user)) {
    if (requiresVerifiedRevocation(request.method || 'GET', path)) {
      throw httpError(503, 'Session verification is temporarily unavailable. Please try again shortly.');
    }
    logRevocationFailOpen(path);
  }

  (request as unknown as { user: AuthenticatedUser }).user = user;
}

export async function optionalAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = extractToken(request);
  if (token) {
    const user = await authenticateFromToken(token);
    if (user) {
      const status = (user.account_status || 'ACTIVE').toUpperCase();
      if (!isBlockedAccountStatus(status) && status !== 'DELETED') {
        (request as unknown as { user: AuthenticatedUser }).user = user;
      }
    }
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
  }
}

export function requireUser(request: FastifyRequest): AuthenticatedUser {
  if (!request.user) throw httpError(401, 'Not authenticated');
  return request.user;
}

const AUTH_COOKIE_NAME = 'access_token';
const AUTH_COOKIE_MAX_AGE = 7 * 24 * 3600;

export function setAuthCookie(reply: FastifyReply, token: string, maxAge = AUTH_COOKIE_MAX_AGE): void {
  reply.setCookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    secure: true,
    sameSite: (env.AUTH_COOKIE_SAME_SITE as 'lax' | 'strict' | 'none') || 'lax',
    maxAge,
    path: '/',
  });
}

export function clearAuthCookie(reply: FastifyReply): void {
  reply.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
}
