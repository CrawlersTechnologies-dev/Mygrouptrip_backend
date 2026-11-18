import { afterEach, describe, expect, it, vi } from 'vitest';
import { allowsPasswordLogin, loginUser, lookupIdentifier, registerUser, resetPassword } from '../src/modules/auth/auth.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { hashPassword } from '../src/utils/password.js';
import { env } from '../src/config/env.js';
import { USER_ROLES } from '../src/utils/roles.js';

afterEach(() => vi.restoreAllMocks());

describe('traveler password policy', () => {
  it('allows only the exact configured email, never a phone or similar email', () => {
    const user = { email: env.TEST_TRAVELER_EMAIL, role: USER_ROLES.USER };
    expect(allowsPasswordLogin(` ${env.TEST_TRAVELER_EMAIL.toUpperCase()} `, user)).toBe(true);
    for (const identity of ['+919182885678', '9182885678', 'test.travel@mygrouptrip.in', 'test.traveler@other.example']) {
      expect(allowsPasswordLogin(identity, user)).toBe(false);
    }
    expect(allowsPasswordLogin('traveler@example.com', { email: 'traveler@example.com', role: 'user' })).toBe(false);
  });

  it('preserves partner and admin password authentication independent of stored role casing', () => {
    for (const role of ['host', 'admin', 'tour_operator']) {
      expect(allowsPasswordLogin('partner@example.com', { email: 'partner@example.com', role })).toBe(true);
    }
  });

  it('recognizes persisted partner ownership without changing traveler lookup policy', async () => {
    const user = { user_id: 'partner_owner', email: 'partner@example.com', role: USER_ROLES.USER,
      password_hash: 'hash', account_status: 'ACTIVE', host_profile: { host_id: 'host_owner' } };
    expect(allowsPasswordLogin(user.email, user)).toBe(true);
    const lookup = vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(user as any);
    expect((await lookupIdentifier(user.email, true))[0]?.flow).toBe('PASSWORD');
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ host_profile: { select: { host_id: true } } }),
    }));
    expect((await lookupIdentifier(user.email))[0]?.flow).toBe('OTP');
  });

  it('keeps regular traveler password reset blocked before writing a password', async () => {
    vi.spyOn(prisma.passwordResetToken, 'findFirst').mockResolvedValue({
      user_id: 'regular', expires_at: new Date(Date.now() + 60000), used: false,
    } as any);
    const owner = vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'regular', email: 'regular@example.com', role: USER_ROLES.USER, host_profile: null,
    } as any);
    const update = vi.spyOn(prisma.user, 'update');
    const [result, error] = await resetPassword('valid-test-token', 'test-password');
    expect(result).toBeNull();
    expect(error).toMatch(/verification code/i);
    expect(owner).toHaveBeenCalledWith({ where: { user_id: 'regular' }, include: { host_profile: true } });
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects a direct password request for a regular traveler without issuing a session', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({ user_id: 'usr_regular', email: 'traveler@example.com', role: 'user', password_hash: await hashPassword('any-password') } as any);
    const [result, error] = await loginUser('traveler@example.com', 'any-password');
    expect(result).toBeNull();
    expect(error).toMatch(/verification code/i);
  });

  it('advertises OTP for regular email and password for the exact configured test email', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({ user_id: 'usr_fixture', password_hash: 'existing-hash', account_status: 'ACTIVE' } as any);
    expect((await lookupIdentifier('traveler@example.com'))[0]?.flow).toBe('OTP');
    expect((await lookupIdentifier(env.TEST_TRAVELER_EMAIL))[0]?.flow).toBe('PASSWORD');
  });

  it('offers partner passwords only for eligible stored roles with an existing password', async () => {
    const lookup = vi.spyOn(prisma.user, 'findUnique');
    for (const role of ['host', 'tour_operator']) {
      lookup.mockResolvedValue({ user_id: 'usr_partner', email: 'partner@example.com', role, password_hash: 'hash', account_status: 'ACTIVE' } as any);
      expect((await lookupIdentifier('partner@example.com', true))[0]?.flow).toBe('PASSWORD');
      expect((await lookupIdentifier('partner@example.com'))[0]?.flow).toBe('OTP');
    }
    lookup.mockResolvedValue({ user_id: 'usr_regular', email: 'regular@example.com', role: USER_ROLES.USER, password_hash: 'hash', account_status: 'ACTIVE' } as any);
    expect((await lookupIdentifier('regular@example.com', true))[0]?.flow).toBe('OTP');
    lookup.mockResolvedValue({ user_id: 'usr_partner', role: USER_ROLES.HOST, password_hash: null, account_status: 'ACTIVE' } as any);
    expect((await lookupIdentifier('partner@example.com', true))[0]?.flow).toBe('OTP');
    lookup.mockResolvedValue(null);
    expect((await lookupIdentifier('new@example.com', true))[0]?.flow).toBe('REGISTER');
  });

  it('offers admin password login from the shared entry only for a stored admin account', async () => {
    const lookup = vi.spyOn(prisma.user, 'findUnique');
    for (const role of ['admin', 'ADMIN']) {
      lookup.mockResolvedValue({ user_id: 'usr_admin', email: 'admin@mygrouptrip.in', role, password_hash: 'hash', account_status: 'ACTIVE' } as any);
      const [result] = await lookupIdentifier('admin@mygrouptrip.in');
      expect(result?.flow).toBe('PASSWORD');
      expect(result?.admin_password_login).toBe(true);
    }
    lookup.mockResolvedValue({ user_id: 'usr_regular', email: 'admin@mygrouptrip.in', role: USER_ROLES.USER, password_hash: 'hash', account_status: 'ACTIVE' } as any);
    const [result] = await lookupIdentifier('admin@mygrouptrip.in');
    expect(result?.flow).toBe('OTP');
    expect(result?.admin_password_login).toBe(false);
  });

  it('rejects creating a traveler with only a password and no OTP proof', async () => {
    const [result, error] = await registerUser('traveler@example.com', 'any-password', 'Traveler');
    expect(result).toBeNull();
    expect(error).toMatch(/OTP verification proof/i);
  });
});
