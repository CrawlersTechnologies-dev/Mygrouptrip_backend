import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { registerUser } from '../src/modules/auth/auth.service.js';
import { buildApp } from '../src/app.js';
import { Msg91Service } from '../src/services/msg91.service.js';

const phone = '+919812345678';
const email = 'newbie@example.com';
const password = undefined;
const profile = { dateOfBirth: '1998-05-14', gender: 'male' };
const name = 'New Traveler';

type Proof = {
  id: string;
  email: string | null;
  phone: string | null;
  otp_verified: boolean;
  registration_token: string;
  token_expires_at: Date;
  consumed: boolean;
};

function proof(token: string, fields: { email?: string; phone?: string }): Proof {
  return {
    id: `pend_${token}`,
    email: fields.email ?? null,
    phone: fields.phone ?? null,
    otp_verified: true,
    registration_token: token,
    token_expires_at: new Date(Date.now() + 10 * 60 * 1000),
    consumed: false,
  };
}

describe('Sign-up step two: email signups verify a phone, phone signups may verify an email', () => {
  let proofs: Map<string, Proof>;
  let createdUser: any;

  beforeEach(() => {
    proofs = new Map();
    createdUser = null;
    const p = prisma as any;

    p.user = p.user || {};
    p.user.findUnique = (async () => null) as any;
    p.user.findFirst = (async () => null) as any;

    p.pendingRegistration = p.pendingRegistration || {};
    p.pendingRegistration.findUnique = (async ({ where }: any) => proofs.get(where.registration_token) ?? null) as any;
    p.pendingRegistration.findFirst = (async () => null) as any;
    p.pendingRegistration.deleteMany = (async () => ({ count: 0 })) as any;
    p.pendingRegistration.create = (async ({ data }: any) => {
      const row = { id: 'pend_new', ...data };
      if (data.registration_token) proofs.set(data.registration_token, row);
      return row;
    }) as any;
    p.pendingRegistration.update = (async ({ data }: any) => ({ id: 'pend_new', ...data })) as any;

    p.userSession = p.userSession || {};
    p.userSession.upsert = (async () => ({})) as any;
    p.userAttribution = p.userAttribution || {};
    p.userAttribution.upsert = (async () => ({})) as any;
    p.analyticsSession = p.analyticsSession || {};
    p.analyticsSession.upsert = (async () => ({})) as any;

    const tx = {
      pendingRegistration: {
        updateMany: async ({ where }: any) => {
          const row = proofs.get(where.registration_token);
          if (!row || row.consumed) return { count: 0 };
          row.consumed = true;
          return { count: 1 };
        },
      },
      user: {
        findFirst: async () => null,
        findUnique: async () => null,
        create: async ({ data }: any) => {
          createdUser = { user_id: 'usr_new', ...data };
          return createdUser;
        },
      },
      hostProfile: { create: async () => ({ host_id: 'hp_1' }) },
    };
    p.$transaction = (async (cb: any) => cb(tx)) as any;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('email signup', () => {
    it('rejects finishing without a verified mobile number', async () => {
      proofs.set('email_primary', proof('email_primary', { email }));

      const [result, err] = await registerUser(email, password, name, undefined, 'USER', undefined, undefined, 'email_primary');

      expect(result).toBeNull();
      expect(err).toMatch(/verify your mobile number/i);
      expect(proofs.get('email_primary')!.consumed).toBe(false);
    });

    it('creates the account with both email and phone verified, consuming both proofs', async () => {
      proofs.set('email_primary', proof('email_primary', { email }));
      proofs.set('phone_second', proof('phone_second', { phone }));

      const [result, err] = await registerUser(
        email, password, name, undefined, 'USER', phone, undefined, 'email_primary', { phoneToken: 'phone_second' }, profile,
      );

      expect(err).toBeNull();
      expect(result?.token).toBeTruthy();
      expect(createdUser.email).toBe(email);
      expect(createdUser.email_verified).toBe(true);
      expect(createdUser.phone).toBe(phone);
      expect(createdUser.phone_verified_at).toBeInstanceOf(Date);
      expect(createdUser.auth_provider).toBe('email');
      expect(proofs.get('email_primary')!.consumed).toBe(true);
      expect(proofs.get('phone_second')!.consumed).toBe(true);
    });

    it('rejects a phone that differs from the verified phone proof', async () => {
      proofs.set('email_primary', proof('email_primary', { email }));
      proofs.set('phone_second', proof('phone_second', { phone }));

      const [result, err] = await registerUser(
        email, password, name, undefined, 'USER', '+919999999999', undefined, 'email_primary', { phoneToken: 'phone_second' }, profile,
      );

      expect(result).toBeNull();
      expect(err).toMatch(/does not match/i);
    });

    it('rejects an email proof passed off as the phone proof', async () => {
      proofs.set('email_primary', proof('email_primary', { email }));
      proofs.set('fake_phone', proof('fake_phone', { email: 'other@example.com' }));

      const [result, err] = await registerUser(
        email, password, name, undefined, 'USER', undefined, undefined, 'email_primary', { phoneToken: 'fake_phone' },
      );

      expect(result).toBeNull();
      expect(err).toMatch(/mobile number verification is invalid/i);
    });
  });

  describe('phone signup', () => {
    it('creates the account without an email', async () => {
      proofs.set('phone_primary', proof('phone_primary', { phone }));

      const [result, err] = await registerUser(null, password, name, undefined, 'USER', phone, undefined, 'phone_primary', {}, profile);

      expect(err).toBeNull();
      expect(result).toBeDefined();
      expect(createdUser.email).toBeNull();
      expect(createdUser.email_verified).toBe(false);
      expect(createdUser.phone).toBe(phone);
      expect(createdUser.auth_provider).toBe('phone');
    });

    it('rejects an entered email that was not verified', async () => {
      proofs.set('phone_primary', proof('phone_primary', { phone }));

      const [result, err] = await registerUser(email, password, name, undefined, 'USER', phone, undefined, 'phone_primary', {}, profile);

      expect(result).toBeNull();
      expect(err).toMatch(/verify your email address/i);
    });

    it('creates the account with a verified optional email', async () => {
      proofs.set('phone_primary', proof('phone_primary', { phone }));
      proofs.set('email_second', proof('email_second', { email }));

      const [result, err] = await registerUser(
        email, password, name, undefined, 'USER', phone, undefined, 'phone_primary', { emailToken: 'email_second' }, profile,
      );

      expect(err).toBeNull();
      expect(result).toBeDefined();
      expect(createdUser.email).toBe(email);
      expect(createdUser.email_verified).toBe(true);
      expect(createdUser.auth_provider).toBe('phone');
      expect(proofs.get('email_second')!.consumed).toBe(true);
    });

    it('rejects an email that differs from the verified email proof', async () => {
      proofs.set('phone_primary', proof('phone_primary', { phone }));
      proofs.set('email_second', proof('email_second', { email }));

      const [result, err] = await registerUser(
        'someone.else@example.com', password, name, undefined, 'USER', phone, undefined, 'phone_primary', { emailToken: 'email_second' }, profile,
      );

      expect(result).toBeNull();
      expect(err).toMatch(/does not match the verified email/i);
    });

    it('rejects a consumed email proof', async () => {
      proofs.set('phone_primary', proof('phone_primary', { phone }));
      proofs.set('email_second', { ...proof('email_second', { email }), consumed: true });

      const [result, err] = await registerUser(
        email, password, name, undefined, 'USER', phone, undefined, 'phone_primary', { emailToken: 'email_second' }, profile,
      );

      expect(result).toBeNull();
      expect(err).toMatch(/invalid or expired/i);
    });
  });

  describe('HTTP endpoints', () => {
    it('POST /api/auth/register/phone/send texts a new number and returns the request id', async () => {
      const send = vi.spyOn(Msg91Service, 'sendOtp').mockResolvedValue({ reqId: 'req_new', message: 'sent', expires_in: 300 });
      const app = await buildApp();

      const res = await app.inject({ method: 'POST', url: '/api/auth/register/phone/send', payload: { phone } });

      expect(res.statusCode).toBe(200);
      expect(res.json().reqId).toBe('req_new');
      expect(send).toHaveBeenCalledWith(phone);
      await app.close();
    });

    it('POST /api/auth/register/phone/send refuses a registered number without sending an SMS', async () => {
      const send = vi.spyOn(Msg91Service, 'sendOtp');
      (prisma as any).user.findUnique = (async () => ({
        user_id: 'usr_existing', phone, name: 'Existing', password_hash: 'x', profile_completed_at: new Date(),
      })) as any;
      const app = await buildApp();

      const res = await app.inject({ method: 'POST', url: '/api/auth/register/phone/send', payload: { phone } });

      expect(res.statusCode).toBe(409);
      expect(res.json().detail).toMatch(/already registered/i);
      expect(send).not.toHaveBeenCalled();
      await app.close();
    });

    it('POST /api/auth/register/phone/verify issues a phone proof without signing in', async () => {
      vi.spyOn(Msg91Service, 'verifyOtp').mockResolvedValue({ phone, verified: true });
      const app = await buildApp();

      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register/phone/verify',
        payload: { phone, code: '123456', reqId: 'req_1' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.verified).toBe(true);
      expect(body.phone).toBe(phone);
      expect(body.phone_token).toMatch(/^reg_/);
      expect(body.token).toBeUndefined();
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(proofs.get(body.phone_token)?.phone).toBe(phone);
      await app.close();
    });

    it('POST /api/auth/register/phone/verify returns 409 for a registered number', async () => {
      vi.spyOn(Msg91Service, 'verifyOtp').mockResolvedValue({ phone, verified: true });
      (prisma as any).user.findUnique = (async () => ({
        user_id: 'usr_existing', phone, name: 'Existing', password_hash: 'x', profile_completed_at: new Date(),
      })) as any;
      const app = await buildApp();

      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register/phone/verify',
        payload: { phone, code: '123456', reqId: 'req_1' },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().detail).toMatch(/already registered/i);
      await app.close();
    });

    it('POST /api/auth/register/email/send returns 409 for a registered email', async () => {
      (prisma as any).user.findUnique = (async ({ where }: any) =>
        where?.email === email ? { user_id: 'usr_existing', email } : null) as any;
      const app = await buildApp();

      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register/email/send',
        payload: { email },
      });

      expect(res.statusCode).toBe(409);
      await app.close();
    });

    it('POST /api/auth/register/email/verify returns an email proof for a correct code', async () => {
      (prisma as any).pendingRegistration.findFirst = (async () => ({
        id: 'pend_email', email, otp: '654321', otp_expires_at: new Date(Date.now() + 60_000), consumed: false,
      })) as any;
      const app = await buildApp();

      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register/email/verify',
        payload: { email, code: '654321' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.verified).toBe(true);
      expect(body.email).toBe(email);
      expect(body.email_token).toBeTruthy();
      await app.close();
    });

    it('POST /api/auth/register/email/verify rejects a wrong code', async () => {
      const app = await buildApp();

      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register/email/verify',
        payload: { email, code: '000000' },
      });

      expect(res.statusCode).toBe(400);
      await app.close();
    });
  });
});
