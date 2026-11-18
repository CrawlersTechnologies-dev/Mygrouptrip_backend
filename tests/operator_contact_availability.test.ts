import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { assertOperatorContactsAvailable } from '../src/modules/auth/operator-contact.service.js';
import { buildApp } from '../src/app.js';
import { Msg91Service } from '../src/services/msg91.service.js';
import * as auth from '../src/modules/auth/auth.service.js';

vi.mock('../src/middleware/auth.js', async original => ({
  ...await original<typeof import('../src/middleware/auth.js')>(),
  authGuard: async () => {},
  requireUser: () => ({ user_id: 'applicant', email: 'owner@example.com' }),
}));

beforeEach(() => {
  vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(null);
  vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(null);
  vi.spyOn(Msg91Service, 'sendOtp').mockResolvedValue({ reqId: 'request-1', message: 'Code sent', expires_in: 600 } as any);
  vi.spyOn(Msg91Service, 'verifyOtp').mockResolvedValue({ phone: '+919812345678' } as any);
  vi.spyOn(auth, 'createResetOtp').mockResolvedValue(true);
  vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({ user_id: 'applicant' } as any);
});
afterEach(() => vi.restoreAllMocks());

describe('partner contact conflicts before OTP', () => {
  it('normalizes contacts and excludes the authenticated applicant', async () => {
    await assertOperatorContactsAvailable('applicant', { email: ' Owner@Example.com ', phone: '+91 98123 45678' });
    expect(prisma.user.findFirst).toHaveBeenCalledWith({ where: {
      user_id: { not: 'applicant' }, OR: [
        { email: { equals: 'owner@example.com', mode: 'insensitive' } },
        { phone: { in: ['+919812345678', '919812345678', '9812345678', '09812345678'] } },
      ],
    }, select: { user_id: true } });
  });
  it('rejects invalid country-specific mobile numbers', async () => {
    await expect(assertOperatorContactsAvailable('applicant', { phone: '+91123' })).rejects.toThrow('valid mobile');
  });
  it('rejects a contact saved on a different business', async () => {
    vi.mocked(prisma.hostProfile.findFirst).mockResolvedValue({ host_id: 'other' } as any);
    await expect(assertOperatorContactsAvailable('applicant', { email: 'other@example.com' })).rejects.toThrow('another account');
  });
  it.each([
    { identifier: '+919812345678', phone: '+919812345678', email: 'other@example.com' },
    { identifier: 'other@example.com', email: 'other@example.com', phone: '+919812345678' },
  ])('does not send SMS or email when either contact conflicts: $identifier', async payload => {
    vi.mocked(prisma.user.findFirst).mockResolvedValue({ user_id: 'another-user' } as any);
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/auth/operator/contact-otp/send', payload });
      expect(res.statusCode).toBe(409);
      expect(Msg91Service.sendOtp).not.toHaveBeenCalled();
      expect(auth.createResetOtp).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it('allows an available number and sends to the selected phone', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/auth/operator/contact-otp/send', payload: {
        identifier: '+919812345678', phone: '+919812345678', email: 'owner@example.com',
      } });
      expect(res.statusCode).toBe(200);
      expect(Msg91Service.sendOtp).toHaveBeenCalledWith('+919812345678');
    } finally { await app.close(); }
  });
  it('sends to the selected email even when a phone is also provided', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/auth/operator/contact-otp/send', payload: {
        identifier: 'owner@example.com', email: 'owner@example.com', phone: '+919812345678',
      } });
      expect(res.statusCode).toBe(200);
      expect(auth.createResetOtp).toHaveBeenCalledWith('owner@example.com');
      expect(Msg91Service.sendOtp).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it('rechecks conflicts before consuming an SMS OTP', async () => {
    vi.mocked(prisma.user.findFirst).mockResolvedValue({ user_id: 'another-user' } as any);
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/auth/operator/verify-mobile', payload: {
        phone: '+919812345678', code: '123456', reqId: 'request-1',
      } });
      expect(res.statusCode).toBe(409);
      expect(Msg91Service.verifyOtp).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it('checks the actual verification identifier, not a different email in the body', async () => {
    vi.mocked(prisma.user.findFirst).mockResolvedValue({ user_id: 'another-user' } as any);
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/auth/operator/contact-otp/verify', payload: {
        identifier: 'other@example.com', email: 'owner@example.com', code: '123456',
      } });
      expect(res.statusCode).toBe(409);
      expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
        OR: [{ email: { equals: 'other@example.com', mode: 'insensitive' } }],
      }) }));
    } finally { await app.close(); }
  });
});
