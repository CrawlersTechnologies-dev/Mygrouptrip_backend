import { describe, it, expect, vi, beforeEach } from 'vitest';
import { authGuard, optionalAuth, authenticateFromToken } from '../src/middleware/auth.js';
import { loginUser } from '../src/modules/auth/auth.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';
import bcrypt from 'bcryptjs';

describe('[AUDIT-S04] Account Status & Restrictions Enforcement', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // --------------------------------------------------------------------------
  // 1. authenticateFromToken & Account Status Serialization
  // --------------------------------------------------------------------------
  it('authenticateFromToken returns null for DELETED accounts', async () => {
    const token = signAccessToken('usr_deleted_1', 'deleted@mygrouptrip.in');

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_deleted_1',
      email: 'deleted@mygrouptrip.in',
      name: 'Deleted User',
      account_status: 'DELETED',
      created_at: new Date(),
    } as any);

    const user = await authenticateFromToken(token);
    expect(user).toBeNull();
  });

  it('authenticateFromToken attaches account_status for SUSPENDED accounts', async () => {
    const token = signAccessToken('usr_suspended_1', 'suspended@mygrouptrip.in');

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_suspended_1',
      email: 'suspended@mygrouptrip.in',
      name: 'Suspended User',
      account_status: 'SUSPENDED',
      created_at: new Date(),
    } as any);

    const user = await authenticateFromToken(token);
    expect(user).not.toBeNull();
    expect(user?.account_status).toBe('SUSPENDED');
  });

  // --------------------------------------------------------------------------
  // 2. authGuard Enforcement on Restricted Accounts
  // --------------------------------------------------------------------------
  it('authGuard rejects SUSPENDED account with 403', async () => {
    const token = signAccessToken('usr_suspended_1', 'suspended@mygrouptrip.in');

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_suspended_1',
      email: 'suspended@mygrouptrip.in',
      name: 'Suspended User',
      account_status: 'SUSPENDED',
      created_at: new Date(),
    } as any);

    const mockReq = {
      headers: { authorization: `Bearer ${token}` },
      raw: { url: '/api/trips' },
    } as any;

    await expect(authGuard(mockReq, {} as any)).rejects.toMatchObject({
      statusCode: 403,
      message: 'Your account has been suspended.',
    });
  });

  it('authGuard rejects BANNED account with 403', async () => {
    const token = signAccessToken('usr_banned_1', 'banned@mygrouptrip.in');

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_banned_1',
      email: 'banned@mygrouptrip.in',
      name: 'Banned User',
      account_status: 'BANNED',
      created_at: new Date(),
    } as any);

    const mockReq = {
      headers: { authorization: `Bearer ${token}` },
      raw: { url: '/api/trips' },
    } as any;

    await expect(authGuard(mockReq, {} as any)).rejects.toMatchObject({
      statusCode: 403,
      message: 'Your account has been suspended.',
    });
  });

  it('authGuard rejects PENDING_DELETION account on general routes with 403', async () => {
    const token = signAccessToken('usr_pending_del', 'pending@mygrouptrip.in');

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_pending_del',
      email: 'pending@mygrouptrip.in',
      name: 'Pending User',
      account_status: 'PENDING_DELETION',
      created_at: new Date(),
    } as any);

    const mockReq = {
      headers: { authorization: `Bearer ${token}` },
      raw: { url: '/api/trips/join' },
    } as any;

    await expect(authGuard(mockReq, {} as any)).rejects.toMatchObject({
      statusCode: 403,
      message: 'Your account is deactivated and scheduled for deletion.',
    });
  });

  it('authGuard permits PENDING_DELETION account on recovery routes like /cancel-deletion', async () => {
    const token = signAccessToken('usr_pending_del', 'pending@mygrouptrip.in');

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_pending_del',
      email: 'pending@mygrouptrip.in',
      name: 'Pending User',
      account_status: 'PENDING_DELETION',
      created_at: new Date(),
    } as any);

    const mockReq = {
      headers: { authorization: `Bearer ${token}` },
      raw: { url: '/api/account/cancel-deletion' },
    } as any;

    await expect(authGuard(mockReq, {} as any)).resolves.not.toThrow();
    expect(mockReq.user).toBeDefined();
    expect(mockReq.user.account_status).toBe('PENDING_DELETION');
  });

  it('authGuard rejects DELETED account with 401', async () => {
    const token = signAccessToken('usr_deleted_1', 'deleted@mygrouptrip.in');

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_deleted_1',
      email: 'deleted@mygrouptrip.in',
      name: 'Deleted User',
      account_status: 'DELETED',
      created_at: new Date(),
    } as any);

    const mockReq = {
      headers: { authorization: `Bearer ${token}` },
      raw: { url: '/api/trips' },
    } as any;

    await expect(authGuard(mockReq, {} as any)).rejects.toMatchObject({
      statusCode: 401,
      message: 'Invalid or expired token',
    });
  });

  // --------------------------------------------------------------------------
  // 2b. Route exemptions match the route path, never the query string (SEC-01)
  // --------------------------------------------------------------------------
  const guardRequest = (token: string, url: string, routeUrl?: string) =>
    ({
      headers: { authorization: `Bearer ${token}` },
      raw: { url },
      ...(routeUrl ? { routeOptions: { url: routeUrl } } : {}),
    }) as any;

  const mockAccount = (userId: string, accountStatus: string) =>
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: userId,
      email: `${userId}@mygrouptrip.in`,
      name: 'Restricted User',
      account_status: accountStatus,
      created_at: new Date(),
    } as any);

  it('PENDING_DELETION accounts cannot unlock routes via a recovery path in the query string', async () => {
    const token = signAccessToken('usr_pending_qs', 'pending_qs@mygrouptrip.in');
    mockAccount('usr_pending_qs', 'PENDING_DELETION');

    for (const url of ['/api/trips?x=/cancel-deletion', '/api/trips?next=/logout', '/api/trips#/account-status']) {
      await expect(authGuard(guardRequest(token, url), {} as any)).rejects.toMatchObject({ statusCode: 403 });
    }
    await expect(
      authGuard(guardRequest(token, '/api/trips?x=/cancel-deletion', '/api/trips'), {} as any)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('PROFILE_SETUP tokens cannot unlock routes via the query string or look-alike segments', async () => {
    const token = signAccessToken('usr_setup_qs', '', 'PROFILE_SETUP');
    mockAccount('usr_setup_qs', 'ACTIVE');

    for (const url of [
      '/api/trips?x=/me',
      '/api/trips?x=/agency',
      '/api/trips/trip_1/members',
      '/api/trips/trip_1/meeting-points',
    ]) {
      await expect(authGuard(guardRequest(token, url), {} as any)).rejects.toMatchObject({
        statusCode: 403,
        message: 'Profile incomplete. Please complete your profile to access this feature.',
      });
    }
  });

  it('PROFILE_SETUP tokens keep access to setup routes', async () => {
    const token = signAccessToken('usr_setup_ok', '', 'PROFILE_SETUP');
    mockAccount('usr_setup_ok', 'ACTIVE');

    for (const url of [
      '/api/auth/me',
      '/api/agency/me',
      '/api/agency/draft',
      '/api/auth/profile/complete',
      '/api/auth/account/link-phone',
      '/api/auth/logout-all',
      '/api/business/memberships/my',
    ]) {
      const req = guardRequest(token, `${url}?ref=x`);
      await expect(authGuard(req, {} as any)).resolves.toBeUndefined();
      expect(req.user?.token_type).toBe('PROFILE_SETUP');
    }
  });

  // --------------------------------------------------------------------------
  // 3. optionalAuth Sanitization
  // --------------------------------------------------------------------------
  it('optionalAuth does not attach user when account is SUSPENDED', async () => {
    const token = signAccessToken('usr_suspended_2', 'suspended2@mygrouptrip.in');

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_suspended_2',
      email: 'suspended2@mygrouptrip.in',
      name: 'Suspended User 2',
      account_status: 'SUSPENDED',
      created_at: new Date(),
    } as any);

    const mockReq = {
      headers: { authorization: `Bearer ${token}` },
    } as any;

    await optionalAuth(mockReq, {} as any);
    expect(mockReq.user).toBeUndefined();
  });

  // --------------------------------------------------------------------------
  // 4. loginUser Restrictions
  // --------------------------------------------------------------------------
  it('loginUser rejects login when account is SUSPENDED', async () => {
    const hash = await bcrypt.hash('CorrectPassword123!', 10);

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_suspended_pwd',
      email: 'suspended_pwd@mygrouptrip.in',
      password_hash: hash,
      account_status: 'SUSPENDED',
      host_profile: null,
    } as any);

    const [result, err] = await loginUser('suspended_pwd@mygrouptrip.in', 'CorrectPassword123!');
    expect(result).toBeNull();
    expect(err).toBe('Your account has been suspended. Please contact support.');
  });
});
