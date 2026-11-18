import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Msg91Service } from '../src/services/msg91.service.js';
import { redisManager } from '../src/utils/redisManager.js';

import { env } from '../src/config/env.js';

describe('Msg91Service Test Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    (env as any).MSG91_AUTH_KEY = 'test_msg91_auth_key';
    (env as any).MSG91_WIDGET_ID = 'test_msg91_widget_id';
  });

  it('normalizes 10-digit Indian numbers to E.164 and MSG91 identifier', () => {
    const res = Msg91Service.normalizePhone('8328157703');
    expect(res.e164Phone).toBe('+918328157703');
    expect(res.msg91Identifier).toBe('918328157703');

    const withPlus = Msg91Service.normalizePhone('+918328157703');
    expect(withPlus.e164Phone).toBe('+918328157703');
    expect(withPlus.msg91Identifier).toBe('918328157703');
  });

  it('rejects invalid or too short phone numbers', () => {
    expect(() => Msg91Service.normalizePhone('12345')).toThrow('Invalid mobile number');
    expect(() => Msg91Service.normalizePhone('abcdefghij')).toThrow('Invalid mobile number');
  });

  it('sends OTP via MSG91 widget API and creates server session with 15-minute TTL', async () => {
    const mockSendResponse = {
      type: 'success',
      message: 'OTP sent successfully',
      reqId: 'test_req_id_12345',
    };

    vi.spyOn(Msg91Service as any, 'isMockTestPhone').mockReturnValue(false);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify(mockSendResponse), { status: 200 }),
    );

    const sendRes = await Msg91Service.sendOtp('8328157703');
    expect(sendRes.reqId).toBe('test_req_id_12345');
    expect(sendRes.expires_in).toBe(900); // 15-minute minimum expiry

    // Session exists in server-side cache
    const sessionRaw = await redisManager.get(`msg91:session:test_req_id_12345`);
    expect(sessionRaw).not.toBeNull();
    const session = JSON.parse(sessionRaw!);
    expect(session.phone).toBe('+918328157703');
    expect(session.identifier).toBe('918328157703');
  });

  it('verifies OTP via MSG91 widget API, validates access token, and destroys session', async () => {
    // Seed an active session
    await redisManager.set(
      'msg91:session:test_req_id_verify',
      JSON.stringify({
        reqId: 'test_req_id_verify',
        phone: '+918328157703',
        identifier: '918328157703',
        createdAt: Date.now(),
        attempts: 0,
        retryCount: 0,
        isMock: false,
      }),
      900,
    );

    const mockVerifyResponse = {
      type: 'success',
      message: 'OTP verified successfully',
      'access-token': 'mock_jwt_access_token_from_msg91_service',
    };

    const mockTokenValidateResponse = {
      type: 'success',
      message: 'Token is valid',
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(mockVerifyResponse), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(mockTokenValidateResponse), { status: 200 }));

    const verifyRes = await Msg91Service.verifyOtp('test_req_id_verify', '123456', '+918328157703');
    expect(verifyRes.verified).toBe(true);
    expect(verifyRes.phone).toBe('+918328157703');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Session deleted after verification to prevent replay
    const sessionAfter = await redisManager.get('msg91:session:test_req_id_verify');
    expect(sessionAfter).toBeNull();
  });

  it('rejects verification if phone number does not match session', async () => {
    await redisManager.set(
      'msg91:session:test_req_id_mismatch',
      JSON.stringify({
        reqId: 'test_req_id_mismatch',
        phone: '+918328157703',
        identifier: '918328157703',
        createdAt: Date.now(),
        attempts: 0,
        retryCount: 0,
        isMock: false,
      }),
      900,
    );

    await expect(
      Msg91Service.verifyOtp('test_req_id_mismatch', '123456', '+919999999999'),
    ).rejects.toThrow('Phone number does not match verification session');
  });

  it('rejects expired or non-existent reqId', async () => {
    await expect(
      Msg91Service.verifyOtp('non_existent_req_id', '123456'),
    ).rejects.toThrow('Verification session has expired or is invalid');
  });

  it('rejects verification if MSG91 returns failure response', async () => {
    await redisManager.set(
      'msg91:session:test_req_id_fail',
      JSON.stringify({
        reqId: 'test_req_id_fail',
        phone: '+918328157703',
        identifier: '918328157703',
        createdAt: Date.now(),
        attempts: 0,
        retryCount: 0,
        isMock: false,
      }),
      900,
    );

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ type: 'error', message: 'OTP not match' }), { status: 400 }),
    );

    await expect(
      Msg91Service.verifyOtp('test_req_id_fail', '999999', '+918328157703'),
    ).rejects.toThrow('Invalid OTP');
  });

  it('rejects verification if returned access token fails formal verification', async () => {
    await redisManager.set(
      'msg91:session:test_req_id_bad_token',
      JSON.stringify({
        reqId: 'test_req_id_bad_token',
        phone: '+918328157703',
        identifier: '918328157703',
        createdAt: Date.now(),
        attempts: 0,
        retryCount: 0,
        isMock: false,
      }),
      900,
    );

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'success',
            message: 'OTP verified successfully',
            'access-token': 'mock_jwt_access_token_that_fails_validation',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'error',
            message: 'Invalid access token signature',
          }),
          { status: 400 },
        ),
      );

    await expect(
      Msg91Service.verifyOtp('test_req_id_bad_token', '123456', '+918328157703'),
    ).rejects.toThrow(/access token/i);
  });

  it('refuses a client reqId without a server session even when a phone is claimed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(
      Msg91Service.verifyOtp('req_sent_to_attacker_phone', '123456', '+919999999999'),
    ).rejects.toThrow('Verification session has expired or is invalid');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps counting wrong guesses after the session is deleted', async () => {
    const reqId = `test_req_id_attempts_${Date.now()}`;
    const session = {
      reqId,
      phone: '+918328157703',
      identifier: '918328157703',
      createdAt: Date.now(),
      retryCount: 0,
      isMock: false,
    };
    await redisManager.set(`msg91:session:${reqId}`, JSON.stringify(session), 900);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ type: 'error', message: 'OTP not match' }), { status: 400 }),
    );

    for (let i = 0; i < 5; i++) {
      await expect(Msg91Service.verifyOtp(reqId, '999999', '+918328157703')).rejects.toThrow('Invalid OTP');
    }
    await expect(Msg91Service.verifyOtp(reqId, '999999', '+918328157703')).rejects.toThrow(/Too many incorrect attempts/);

    // Re-seeding the same request (or a retry recreating it) must not reset the counter.
    await redisManager.set(`msg91:session:${reqId}`, JSON.stringify(session), 900);
    await expect(Msg91Service.verifyOtp(reqId, '123456', '+918328157703')).rejects.toThrow(/Too many incorrect attempts/);
  });

  it('verifyServerBoundOtp verifies a server-stored reqId when the Redis session is gone, for that phone only', async () => {
    const reqId = `test_req_id_bound_${Date.now()}`;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ type: 'success', message: 'OTP verified successfully' }), { status: 200 }),
    );

    const res = await Msg91Service.verifyServerBoundOtp(reqId, '123456', '8328157703');
    expect(res).toEqual({ phone: '+918328157703', verified: true });

    const otherReqId = `${reqId}_other`;
    await redisManager.set(
      `msg91:session:${otherReqId}`,
      JSON.stringify({ reqId: otherReqId, phone: '+918328157703', identifier: '918328157703', createdAt: Date.now(), retryCount: 0, isMock: false }),
      900,
    );
    await expect(
      Msg91Service.verifyServerBoundOtp(otherReqId, '123456', '+919999999999'),
    ).rejects.toThrow('Phone number does not match verification session');
  });

  it('verifyAccessToken fails closed and returns valid: false on network error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('Simulated network timeout'));
    const result = await Msg91Service.verifyAccessToken('some_access_token_value_32bytes_long');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/unreachable|error/i);
  });
});
