import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const sentOtps = vi.hoisted(() => [] as string[]);

vi.mock('../src/middleware/auth.js', () => ({
  authGuard: async (request: any) => {
    request.user = { user_id: request.headers['x-test-user'] };
  },
  requireUser: (request: any) => request.user,
  clearAuthCookie: () => {},
  setAuthCookie: () => {},
}));
vi.mock('../src/services/emailService.js', () => ({
  sendSecurityOtpEmail: async (_email: string, otp: string) => {
    sentOtps.push(otp);
  },
}));
vi.mock('../src/utils/rateLimit.js', () => ({ rateLimit: async () => {} }));
vi.mock('../src/modules/auth/session-revocation.service.js', () => ({
  revokeAllUserSessions: async () => {},
}));

import { prisma } from '../src/shared/database/prisma.client.js';
import accountRoutes from '../src/routes/account.js';

describe('Account deletion requires a server-verified OTP', () => {
  let app: FastifyInstance;
  let userCounter = 0;
  let userId: string;

  const requestOtp = async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/account/delete/request-otp',
      headers: { 'x-test-user': userId },
    });
    expect(res.statusCode).toBe(200);
    return sentOtps[sentOtps.length - 1];
  };

  const confirmDelete = (otp: string) =>
    app.inject({
      method: 'POST',
      url: '/account/delete/confirm',
      headers: { 'x-test-user': userId },
      payload: { confirmation_text: 'DELETE', otp },
    });

  const wrongOtp = (otp: string) => (otp === '000000' ? '111111' : '000000');

  beforeEach(async () => {
    vi.restoreAllMocks();
    sentOtps.length = 0;
    userId = `usr_otp_test_${++userCounter}`;

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: userId,
      email: 'traveler@example.test',
      account_status: 'ACTIVE',
    } as any);
    vi.spyOn(prisma.accountDeletionRequest, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.trip, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma, '$transaction').mockResolvedValue(undefined as any);

    app = Fastify();
    await app.register(accountRoutes, { prefix: '/account' });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('rejects /delete/confirm without an OTP', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/account/delete/confirm',
      headers: { 'x-test-user': userId },
      payload: { confirmation_text: 'DELETE' },
    });
    expect(res.statusCode).not.toBe(200);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects /delete/confirm when no OTP was requested', async () => {
    const res = await confirmDelete('123456');
    expect(res.statusCode).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a wrong OTP and accepts the issued one exactly once', async () => {
    const otp = await requestOtp();
    expect(otp).toMatch(/^\d{6}$/);

    const wrong = await confirmDelete(wrongOtp(otp));
    expect(wrong.statusCode).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const ok = await confirmDelete(otp);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ success: true, status: 'PENDING_DELETION' });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);

    const replay = await confirmDelete(otp);
    expect(replay.statusCode).toBe(400);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('rejects an expired OTP', async () => {
    const otp = await requestOtp();
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 11 * 60 * 1000);

    const res = await confirmDelete(otp);
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/expired/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('discards the OTP after repeated wrong guesses', async () => {
    const otp = await requestOtp();
    for (let i = 0; i < 5; i++) {
      expect((await confirmDelete(wrongOtp(otp))).statusCode).toBe(400);
    }

    const res = await confirmDelete(otp);
    expect(res.statusCode).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects the legacy hard delete without a valid OTP', async () => {
    const noOtp = await app.inject({
      method: 'DELETE',
      url: '/account',
      headers: { 'x-test-user': userId },
    });
    expect(noOtp.statusCode).not.toBe(200);

    const otp = await requestOtp();
    const wrong = await app.inject({
      method: 'DELETE',
      url: '/account',
      headers: { 'x-test-user': userId },
      payload: { otp: wrongOtp(otp) },
    });
    expect(wrong.statusCode).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const ok = await app.inject({
      method: 'DELETE',
      url: '/account',
      headers: { 'x-test-user': userId },
      payload: { otp },
    });
    expect(ok.statusCode).toBe(200);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('keeps reversible /deactivate available without an OTP', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/account/deactivate',
      headers: { 'x-test-user': userId },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});
