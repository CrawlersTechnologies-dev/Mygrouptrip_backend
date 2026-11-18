import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { registerUser, parseDateOfBirth, checkOtpLoginStatus } from '../src/modules/auth/auth.service.js';
import { IdentityService } from '../src/modules/auth/identity.service.js';

const phone = '+919812345678';
const email = 'traveler@example.com';
const name = 'Rahul Sharma';

function proof(token: string, fields: { email?: string; phone?: string }) {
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

describe('Passwordless phone OTP signup', () => {
  let proofs: Map<string, ReturnType<typeof proof>>;
  let createdUser: any;

  beforeEach(() => {
    proofs = new Map();
    createdUser = null;
    const p = prisma as any;
    p.user = p.user || {};
    p.user.findUnique = (async () => null) as any;
    p.user.findFirst = (async () => null) as any;
    p.user.update = (async ({ data }: any) => data) as any;
    p.pendingRegistration = p.pendingRegistration || {};
    p.pendingRegistration.findUnique = (async ({ where }: any) => proofs.get(where.registration_token) ?? null) as any;
    p.pendingRegistration.deleteMany = (async () => ({ count: 0 })) as any;
    p.pendingRegistration.create = (async ({ data }: any) => ({ id: 'pend_new', ...data })) as any;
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

  it('creates a traveler from a phone OTP proof with name, date of birth and gender, without a password', async () => {
    proofs.set('phone_primary', proof('phone_primary', { phone }));

    const [result, err] = await registerUser(
      null, undefined, name, undefined, 'USER', phone, undefined, 'phone_primary', {},
      { dateOfBirth: '1998-05-14', gender: 'male' },
    );

    expect(err).toBeNull();
    expect(result?.token).toBeTruthy();
    expect(createdUser.password_hash).toBeNull();
    expect(createdUser.phone).toBe(phone);
    expect(createdUser.auth_provider).toBe('phone');
    expect(createdUser.date_of_birth).toEqual(new Date(Date.UTC(1998, 4, 14)));
    expect(createdUser.gender).toBe('male');
    expect(createdUser.profile_completed_at).toBeInstanceOf(Date);
    expect(proofs.get('phone_primary')!.consumed).toBe(true);
  });

  it('creates an email-first traveler without a password after both identities are verified', async () => {
    proofs.set('email_primary', proof('email_primary', { email }));
    proofs.set('phone_second', proof('phone_second', { phone }));

    const [result, err] = await registerUser(
      email, undefined, name, undefined, 'USER', phone, undefined, 'email_primary', { phoneToken: 'phone_second' }, { dateOfBirth: '1998-05-14', gender: 'female' },
    );

    expect(err).toBeNull();
    expect(result?.token).toBeTruthy();
    expect(createdUser.password_hash).toBeNull();
    expect(proofs.get('email_primary')!.consumed).toBe(true);
    expect(proofs.get('phone_second')!.consumed).toBe(true);
  });

  it('still requires a password for tour operator accounts', async () => {
    proofs.set('operator_email', proof('operator_email', { email }));
    const [result, err] = await registerUser(
      email, undefined, name, undefined, 'TOUR_OPERATOR', phone, 'Agency', undefined, { emailToken: 'operator_email' },
    );

    expect(result).toBeNull();
    expect(err).toMatch(/password must be at least 5 characters/i);
  });

  it('rejects a traveler under 18 without consuming the proof', async () => {
    proofs.set('phone_primary', proof('phone_primary', { phone }));
    const year = new Date().getUTCFullYear() - 10;

    const [result, err] = await registerUser(
      null, undefined, name, undefined, 'USER', phone, undefined, 'phone_primary', {},
      { dateOfBirth: `${year}-01-01`, gender: 'female' },
    );

    expect(result).toBeNull();
    expect(err).toMatch(/at least 18/i);
    expect(proofs.get('phone_primary')!.consumed).toBe(false);
  });
});

describe('parseDateOfBirth', () => {
  const now = new Date(Date.UTC(2026, 9, 29));

  it('accepts someone turning 18 today', () => {
    const [dob, err] = parseDateOfBirth('2008-10-29', now);
    expect(err).toBeNull();
    expect(dob).toEqual(new Date(Date.UTC(2008, 9, 29)));
  });

  it('rejects someone turning 18 tomorrow', () => {
    expect(parseDateOfBirth('2008-10-30', now)[1]).toMatch(/at least 18/i);
  });

  it('rejects impossible and future dates', () => {
    expect(parseDateOfBirth('2001-02-30', now)[1]).toMatch(/valid date of birth/i);
    expect(parseDateOfBirth('2030-01-01', now)[1]).toMatch(/valid date of birth/i);
    expect(parseDateOfBirth('14/05/1998', now)[1]).toMatch(/valid date of birth/i);
  });

  it('treats a missing date as not provided', () => {
    expect(parseDateOfBirth(undefined, now)).toEqual([null, null]);
  });
});

describe('checkOtpLoginStatus', () => {
  it('refuses suspended, banned and deleted accounts regardless of stored casing', () => {
    expect(checkOtpLoginStatus({ user_id: 'u1', account_status: 'suspended' })[1]).toMatch(/suspended/i);
    expect(checkOtpLoginStatus({ user_id: 'u1', account_status: 'BANNED' })[1]).toMatch(/suspended/i);
    expect(checkOtpLoginStatus({ user_id: 'u1', account_status: 'deleted' })[1]).toMatch(/permanently deleted/i);
  });

  it('returns a recovery payload for accounts pending deletion inside the window', () => {
    const until = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
    const [recovery, err] = checkOtpLoginStatus({
      user_id: 'u1', account_status: 'PENDING_DELETION', deletion_scheduled_at: until, created_at: new Date(),
    });
    expect(err).toBeNull();
    expect(recovery?.account_deactivation).toBe(true);
    expect(recovery?.recovery_token).toBeTruthy();
    expect(recovery?.recovery_until).toBe(until.toISOString());
  });

  it('refuses accounts whose recovery window has passed', () => {
    const [, err] = checkOtpLoginStatus({
      user_id: 'u1', account_status: 'PENDING_DELETION', deletion_scheduled_at: new Date(Date.now() - 1000),
    });
    expect(err).toMatch(/recovery window/i);
  });

  it('allows active accounts', () => {
    expect(checkOtpLoginStatus({ user_id: 'u1', account_status: 'ACTIVE' })).toEqual([null, null]);
  });
});

describe('Phone OTP login for accounts without an email', () => {
  it('signs in a phone user whose profile is complete even with no email', async () => {
    const p = prisma as any;
    p.user = p.user || {};
    p.user.findUnique = (async () => ({
      user_id: 'usr_phone', phone, name, email: null, profile_completed_at: new Date(),
      host_profile: null, business_memberships: [],
    })) as any;
    p.user.update = (async () => ({})) as any;

    const result = await IdentityService.resolvePhoneIdentity(phone);

    expect(result.is_new_user).toBe(false);
    expect(result.profile_complete).toBe(true);
    expect(result.token).toBeTruthy();
    expect(result.registration_token).toBeUndefined();
  });
});
