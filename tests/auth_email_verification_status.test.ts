import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import * as auth from '../src/modules/auth/auth.service.js';
import { recordSystemAudit } from '../src/modules/admin/audit.service.js';

vi.mock('../src/modules/admin/audit.service.js', () => ({ recordSystemAudit: vi.fn() }));

const user = {
  user_id: 'usr_email_badge', name: 'Traveler', email: 'traveler@example.com',
  email_verified: false, role: 'USER', account_status: 'ACTIVE', host_profile: null,
};

beforeEach(() => {
  vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({ ...user } as any);
  vi.spyOn(prisma.user, 'update').mockImplementation(async ({ data }: any) => ({ ...user, ...data }) as any);
  vi.spyOn(auth, 'verifyResetOtp').mockResolvedValue([{ ok: true, reset_token: 'mock-reset-proof' }, null]);
  vi.spyOn(auth, 'recordUserSessionAndAttribution').mockResolvedValue();
});
afterEach(() => { vi.restoreAllMocks(); vi.mocked(recordSystemAudit).mockClear(); });

it.each([true, false, undefined])('auth responses preserve explicit email verification: %s', value => {
  const serialized = auth.stripUser({ ...user, email_verified: value });
  expect(serialized).toHaveProperty('email_verified', value === true);
});

describe('email OTP verification status', () => {
  it('persists inbox ownership and returns Verified in the login user payload', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({ method: 'POST', url: '/api/auth/otp/verify', payload: { email: user.email, code: '123456' } });
      expect(response.statusCode).toBe(200);
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { user_id: user.user_id, email: user.email },
        data: { email_verified: true }, include: { host_profile: true },
      });
      expect(response.json().user.email_verified).toBe(true);
      expect(response.json().token).toBeTruthy();
    } finally { await app.close(); }
  });

  it('does not mark email verified or issue a session when the OTP is invalid', async () => {
    vi.mocked(auth.verifyResetOtp).mockResolvedValue([null, 'Incorrect or expired verification code.']);
    const app = await buildApp();
    try {
      const response = await app.inject({ method: 'POST', url: '/api/auth/otp/verify', payload: { email: user.email, code: '654321' } });
      expect(response.statusCode).toBe(400);
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(response.json().token).toBeUndefined();
      expect(response.headers['set-cookie']).toBeUndefined();
    } finally { await app.close(); }
  });

  it('does not issue a session if saving inbox verification fails', async () => {
    vi.mocked(prisma.user.update).mockRejectedValue(new Error('database write failed'));
    const app = await buildApp();
    try {
      const response = await app.inject({ method: 'POST', url: '/api/auth/otp/verify', payload: { email: user.email, code: '123456' } });
      expect(response.statusCode).toBe(500);
      expect(response.json().token).toBeUndefined();
      expect(response.headers['set-cookie']).toBeUndefined();
    } finally { await app.close(); }
  });
});
