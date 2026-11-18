import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import {
  appleAuth,
  linkAppleAccount,
  verifyAppleIdToken,
  resolveAppleIdentityCore,
  getApplePublicKeys,
} from '../src/modules/auth/auth.service.js';
import { IdentityService } from '../src/modules/auth/identity.service.js';
import { Msg91Service } from '../src/services/msg91.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { env } from '../src/config/env.js';
import { buildApp } from '../src/app.js';
import * as authService from '../src/modules/auth/auth.service.js';

describe('[APPLE AUTH] Identity Verification & Account Resolution', () => {
  // Generate real RSA test keys for valid signature generation
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const testJwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid: 'test_apple_kid_1',
    alg: 'RS256',
    use: 'sig',
  };

  function createAppleJwt(payload: Record<string, unknown>, kid = 'test_apple_kid_1', signKey = privateKey): string {
    const header = { alg: 'RS256', kid };
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const claims = { iat: Math.floor(Date.now() / 1000), ...payload };
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${h}.${p}`);
    const sig = signer.sign(signKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      if (String(url).includes('appleid.apple.com/auth/keys')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ keys: [testJwk] }),
        } as any;
      }
      return { ok: false, status: 404 } as any;
    });
    vi.spyOn(prisma.userSession, 'upsert').mockResolvedValue({} as any);
    vi.spyOn(prisma.userAttribution, 'upsert').mockResolvedValue({} as any);
    vi.spyOn(prisma.analyticsSession, 'upsert').mockResolvedValue({} as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves valid returning user by immutable provider subject (apple_sub)', async () => {
    const token = createAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'com.mygrouptrip.app',
      sub: 'apple_sub_returning_456',
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'returning@example.com',
      email_verified: 'true',
    });

    const returningUser = {
      user_id: 'usr_apple_ret_456',
      email: 'returning@example.com',
      name: 'Returning Apple Traveler',
      apple_sub: 'apple_sub_returning_456',
      account_status: 'ACTIVE',
      host_profile: null,
      phone: '+919876543210',
      phone_verified_at: new Date(),
    };

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(returningUser as any);
    vi.spyOn(prisma.user, 'update').mockResolvedValue({
      ...returningUser,
      last_login_at: new Date(),
    } as any);

    const [result, err, statusCode] = await appleAuth(token);
    expect(err).toBeNull();
    expect(statusCode).toBe(200);
    expect(result).toBeDefined();
    expect(result?.user?.user_id).toBe('usr_apple_ret_456');
  });

  it('auto-links existing account matching verified email claim', async () => {
    const token = createAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'com.mygrouptrip.app',
      sub: 'apple_sub_new_link_789',
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'existing@example.com',
      email_verified: true,
    });

    const existingPasswordUser = {
      user_id: 'usr_pwd_789',
      email: 'existing@example.com',
      name: 'Existing Member',
      apple_sub: null,
      email_verified: true,
      account_status: 'ACTIVE',
      host_profile: null,
      phone: '+919876543210',
      phone_verified_at: new Date(),
    };

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // Not found by apple_sub
      .mockResolvedValueOnce(existingPasswordUser as any); // Found by email

    vi.spyOn(prisma.user, 'update').mockResolvedValue({
      ...existingPasswordUser,
      apple_sub: 'apple_sub_new_link_789',
    } as any);

    const [result, err, statusCode] = await appleAuth(token);
    expect(err).toBeNull();
    expect(statusCode).toBe(200);
    expect(result?.user?.user_id).toBe('usr_pwd_789');
  });

  it('refuses to auto-link an account someone pre-registered with an unverified email', async () => {
    const token = createAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'com.mygrouptrip.app',
      sub: 'apple_sub_real_owner',
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'victim@example.com',
      email_verified: true,
    });

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        user_id: 'usr_squatter',
        email: 'victim@example.com',
        email_verified: false,
        password_hash: '$2a$10$attackerchosen',
        apple_sub: null,
        account_status: 'ACTIVE',
        host_profile: null,
      } as any);
    const updateSpy = vi.spyOn(prisma.user, 'update');

    const [result, err, statusCode] = await appleAuth(token);
    expect(result).toBeNull();
    expect(statusCode).toBe(409);
    expect(err).toMatch(/hasn't been verified/);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('creates fresh user when neither apple_sub nor email exists', async () => {
    const token = createAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'com.mygrouptrip.app',
      sub: 'apple_sub_fresh_999',
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'brandnew@privaterelay.appleid.com',
      email_verified: true,
    });

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // Not found by apple_sub
      .mockResolvedValueOnce(null); // Not found by email

    vi.spyOn(prisma.user, 'create').mockResolvedValue({
      user_id: 'usr_fresh_999',
      email: 'brandnew@privaterelay.appleid.com',
      name: 'John Appleseed',
      auth_provider: 'apple',
      apple_sub: 'apple_sub_fresh_999',
      account_status: 'ACTIVE',
      host_profile: null,
    } as any);

    const [result, err, statusCode] = await appleAuth(token, { name: 'John Appleseed' });
    expect(err).toBeNull();
    expect(statusCode).toBe(200);
    expect(result?.user?.user_id).toBe('usr_fresh_999');
    expect(result?.is_new_user).toBe(true);
  });

  it('rejects authentication when email is already linked to a different apple_sub', async () => {
    const token = createAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'com.mygrouptrip.app',
      sub: 'apple_sub_ATTACKER',
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'victim@example.com',
      email_verified: true,
    });

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // Not found by apple_sub_ATTACKER
      .mockResolvedValueOnce({
        user_id: 'usr_victim',
        email: 'victim@example.com',
        apple_sub: 'apple_sub_LEGIT',
        account_status: 'ACTIVE',
      } as any); // Found by email with conflicting apple_sub

    const [result, err, statusCode] = await appleAuth(token);
    expect(result).toBeNull();
    expect(statusCode).toBe(409);
    expect(err).toMatch(/already associated with another Apple account/i);
  });

  it('rejects expired Apple ID tokens with 401', async () => {
    const expiredToken = createAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'com.mygrouptrip.app',
      sub: 'apple_sub_123',
      exp: Math.floor(Date.now() / 1000) - 60, // expired 1 min ago
      email: 'expired@example.com',
    });

    const [result, err, statusCode] = await appleAuth(expiredToken);
    expect(result).toBeNull();
    expect(statusCode).toBe(401);
    expect(err).toMatch(/expired/i);
  });

  it('rejects tokens with invalid signature with 401', async () => {
    // Generate different key pair
    const { privateKey: otherPrivateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forgedToken = createAppleJwt(
      {
        iss: 'https://appleid.apple.com',
        aud: 'com.mygrouptrip.app',
        sub: 'apple_sub_forged',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      'test_apple_kid_1',
      otherPrivateKey
    );

    const [result, err, statusCode] = await appleAuth(forgedToken);
    expect(result).toBeNull();
    expect(statusCode).toBe(401);
  });

  it('rejects tokens with mismatched audience with 401', async () => {
    const wrongAudToken = createAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'com.wrong.bundle.id',
      sub: 'apple_sub_123',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const [result, err, statusCode] = await appleAuth(wrongAudToken);
    expect(result).toBeNull();
    expect(statusCode).toBe(401);
    expect(err).toMatch(/audience mismatch/i);
  });

  it('rejects tokens with mismatched issuer with 401', async () => {
    const wrongIssToken = createAppleJwt({
      iss: 'https://fake-issuer.com',
      aud: 'com.mygrouptrip.app',
      sub: 'apple_sub_123',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const [result, err, statusCode] = await appleAuth(wrongIssToken);
    expect(result).toBeNull();
    expect(statusCode).toBe(401);
    expect(err).toMatch(/issuer/i);
  });

  // Fastify Route Integration
  it('[ROUTE INTEGRATION] POST /api/auth/apple returns 200 and auth cookie for valid token', async () => {
    const app = await buildApp();

    const token = createAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'com.mygrouptrip.app',
      sub: 'apple_sub_route_test',
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'routetest@example.com',
      email_verified: true,
    });

    const returningUser = {
      user_id: 'usr_route_test',
      email: 'routetest@example.com',
      name: 'Route Tester',
      apple_sub: 'apple_sub_route_test',
      account_status: 'ACTIVE',
      host_profile: null,
      phone: null,
      phone_verified_at: null,
    };

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(returningUser as any);
    vi.spyOn(prisma.user, 'update').mockResolvedValue({
      ...returningUser,
      last_login_at: new Date(),
    } as any);

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/apple',
      payload: { credential: token },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user.user_id).toBe('usr_route_test');
    expect(body.token).toBeDefined();
    expect(res.headers['set-cookie']).toBeDefined();
  });

  it('stores and auto-verifies phone, gender, and date_of_birth on Apple auth without requiring OTP', async () => {
    const token = createAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'com.mygrouptrip.app',
      sub: 'apple_sub_phone_direct',
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'phonedirect@example.com',
      email_verified: true,
    });

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(null);
    vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(null);

    let createdData: any = null;
    vi.spyOn(prisma.user, 'create').mockImplementation(async (args: any) => {
      createdData = args.data;
      return {
        ...args.data,
        host_profile: null,
      } as any;
    });

    const [result, err, statusCode] = await appleAuth(token, {
      name: 'Phone User',
      email: 'phonedirect@example.com',
      phone: '9876543210',
      gender: 'male',
      date_of_birth: '1995-05-15',
    });

    expect(err).toBeNull();
    expect(statusCode).toBe(200);
    expect(result).toBeDefined();
    expect(createdData.phone).toBe('+919876543210');
    expect(createdData.phone_verified_at).toBeInstanceOf(Date);
    expect(createdData.gender).toBe('male');
    expect(createdData.date_of_birth).toEqual(new Date('1995-05-15'));
    expect(result?.user.phone).toBe('+919876543210');
    expect(result?.user.phone_verified).toBe(true);
    expect(result?.user.gender).toBe('male');
    expect(result?.user.date_of_birth).toBe('1995-05-15');
  });

  it('setUserPhoneDirect refuses a phone whose OTP does not verify', async () => {
    vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(null);
    const verifySpy = vi.spyOn(Msg91Service, 'verifyOtp').mockRejectedValue(
      Object.assign(new Error('Phone number does not match verification session.'), { statusCode: 400 }),
    );
    const updateSpy = vi.spyOn(prisma.user, 'update');

    const [res, err, status] = await authService.setUserPhoneDirect(
      'usr_test_direct',
      '9988776655',
      { reqId: 'req_for_someone_else', code: '123456' },
    );

    expect(res).toBeNull();
    expect(status).toBe(400);
    expect(err).toBe('Phone number does not match verification session.');
    expect(verifySpy).toHaveBeenCalledWith('req_for_someone_else', '123456', '+919988776655');
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('setUserPhoneDirect stores the phone only after its OTP verifies', async () => {
    vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(null);
    vi.spyOn(Msg91Service, 'verifyOtp').mockResolvedValue({ phone: '+919988776655', verified: true });

    let updatedData: any = null;
    vi.spyOn(prisma.user, 'update').mockImplementation(((async (args: any) => {
      updatedData = args.data;
      return {
        user_id: args.where.user_id,
        email: 'test@example.com',
        name: 'Direct Phone',
        ...args.data,
        host_profile: null,
      } as any;
    }) as any));

    const [res, err, status] = await authService.setUserPhoneDirect('usr_test_direct', '9988776655', {
      reqId: 'req_direct',
      code: '123456',
    }, {
      gender: 'female',
      date_of_birth: '1998-10-20',
    });

    expect(err).toBeNull();
    expect(status).toBe(200);
    expect(updatedData.phone).toBe('+919988776655');
    expect(updatedData.phone_verified_at).toBeInstanceOf(Date);
    expect(updatedData.gender).toBe('female');
    expect(updatedData.date_of_birth).toEqual(new Date('1998-10-20'));
    expect(res?.user.phone).toBe('+919988776655');
    expect(res?.user.phone_verified).toBe(true);
  });
});
