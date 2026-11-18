import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BankSecurityOtpService } from '../src/services/bank-security-otp.service.js';
import { Msg91Service } from '../src/services/msg91.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import * as email from '../src/services/emailService.js';

let accountId = 0;
const userId = 'bank_otp_owner';
const phone = '+919123456789';
const params = () => ({ userId, accountId: `otp_account_${++accountId}`, preferredChannel: 'phone' as const });
beforeEach(() => {
  vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({ user_id: userId, email: 'owner@example.invalid', phone, host_profile: null } as any);
});
afterEach(() => vi.restoreAllMocks());
describe('bank removal OTP uses MSG91 and fails closed', () => {
  it('does not report sent when MSG91 rejects delivery, or retain a usable challenge', async () => {
    const input = params();
    vi.spyOn(Msg91Service, 'sendOtp').mockRejectedValue(new Error('SMS unavailable'));
    await expect(BankSecurityOtpService.requestDeleteOtp(input)).rejects.toThrow('SMS unavailable');
    await expect(BankSecurityOtpService.verifyDeleteOtp(input.accountId, userId, '123456')).rejects.toThrow(/expired|not requested/);
  });
  it('verifies the provider request and destination, consumes it once, and binds it to account/user', async () => {
    const input = params();
    const send = vi.spyOn(Msg91Service, 'sendOtp').mockResolvedValue({ reqId: 'provider_req', message: 'Accepted', expires_in: 900 });
    const check = vi.spyOn(Msg91Service, 'verifyOtp').mockResolvedValue({ verified: true, phone });
    await expect(BankSecurityOtpService.requestDeleteOtp(input)).resolves.toMatchObject({ ok: true, channel: 'phone', destination: '+91 ******6789' });
    expect(send).toHaveBeenCalledWith(phone);
    await expect(BankSecurityOtpService.verifyDeleteOtp('foreign_account', userId, '123456')).rejects.toThrow();
    await expect(BankSecurityOtpService.verifyDeleteOtp(input.accountId, 'foreign_user', '123456')).rejects.toThrow();
    expect(check).not.toHaveBeenCalled();
    await BankSecurityOtpService.verifyDeleteOtp(input.accountId, userId, '123456');
    expect(check).toHaveBeenCalledWith('provider_req', '123456', phone);
    await expect(BankSecurityOtpService.verifyDeleteOtp(input.accountId, userId, '123456')).rejects.toThrow();
    expect(check).toHaveBeenCalledOnce();
  });
  it('does not allow deletion after an invalid provider result or a mismatched phone', async () => {
    const input = params();
    vi.spyOn(Msg91Service, 'sendOtp').mockResolvedValue({ reqId: 'provider_req', message: 'Accepted', expires_in: 900 });
    const check = vi.spyOn(Msg91Service, 'verifyOtp').mockResolvedValue({ verified: false, phone });
    await BankSecurityOtpService.requestDeleteOtp(input);
    await expect(BankSecurityOtpService.verifyDeleteOtp(input.accountId, userId, '123456')).rejects.toThrow('Invalid verification code');
    check.mockResolvedValue({ verified: true, phone: '+919999999999' });
    await expect(BankSecurityOtpService.verifyDeleteOtp(input.accountId, userId, '123456')).rejects.toThrow('Invalid verification code');
  });
  it('expires challenges and limits failed attempts', async () => {
    const input = params();
    vi.spyOn(Msg91Service, 'sendOtp').mockResolvedValue({ reqId: 'provider_req', message: 'Accepted', expires_in: 900 });
    const check = vi.spyOn(Msg91Service, 'verifyOtp').mockRejectedValue(new Error('Incorrect code'));
    await BankSecurityOtpService.requestDeleteOtp(input);
    for (let i = 0; i < 5; i++) await expect(BankSecurityOtpService.verifyDeleteOtp(input.accountId, userId, '123456')).rejects.toThrow('Incorrect code');
    await expect(BankSecurityOtpService.verifyDeleteOtp(input.accountId, userId, '123456')).rejects.toThrow(/expired|not requested/);
    expect(check).toHaveBeenCalledTimes(5);
    const next = params();
    await BankSecurityOtpService.requestDeleteOtp(next);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600001);
    await expect(BankSecurityOtpService.verifyDeleteOtp(next.accountId, userId, '123456')).rejects.toThrow(/expired/);
  });
  it('does not create a challenge if security email delivery fails', async () => {
    const input = { ...params(), preferredChannel: 'email' as const };
    vi.spyOn(email, 'sendSecurityOtpEmail').mockRejectedValue(new Error('Email unavailable'));
    await expect(BankSecurityOtpService.requestDeleteOtp(input)).rejects.toThrow('Email unavailable');
    await expect(BankSecurityOtpService.verifyDeleteOtp(input.accountId, userId, '123456')).rejects.toThrow();
  });
});

it('HTTP removal awaits provider verification and never deletes after verification fails', async () => {
  const { buildApp } = await import('../src/app.js');
  const { signAccessToken } = await import('../src/utils/jwt.js');
  const { BusinessTeamService } = await import('../src/modules/business/business-team.service.js');
  const { BankService } = await import('../src/modules/hosts/bank.service.js');
  const { httpError } = await import('../src/utils/httpError.js');
  vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
  vi.mocked(prisma.user.findUnique).mockResolvedValue({ user_id: userId, email: 'owner@example.invalid', role: 'host', account_status: 'ACTIVE', created_at: new Date(), profile_completed_at: new Date() } as any);
  vi.spyOn(BusinessTeamService, 'assertPermission').mockResolvedValue({} as any);
  vi.spyOn(BankSecurityOtpService, 'verifyDeleteOtp').mockRejectedValue(httpError(400, 'Incorrect verification code. Please try again.'));
  const remove = vi.spyOn(BankService, 'deleteAccount');
  const app = await buildApp();
  try {
    const response = await app.inject({ method: 'DELETE', url: '/api/business/host_otp/bank-accounts/account_otp', headers: { authorization: `Bearer ${signAccessToken(userId, 'owner@example.invalid')}` }, payload: { otp: '123456' } });
    expect(response.statusCode).toBe(400);
    expect(response.json().detail).toContain('Incorrect verification code');
    expect(remove).not.toHaveBeenCalled();
  } finally { await app.close(); }
});
