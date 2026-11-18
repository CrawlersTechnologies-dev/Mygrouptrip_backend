import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { IdentityService } from '../src/modules/auth/identity.service.js';
import { registerUser } from '../src/modules/auth/auth.service.js';
import { buildApp } from '../src/app.js';
import { Msg91Service } from '../src/services/msg91.service.js';

describe('S01 Comprehensive Regression Suite: OTP Authentication & Registration Lifecycle', () => {
  const testPhone = '+919876543210';
  const testEmail = 'traveler@example.com';
  const testPassword = 'SecurePassword123!';
  const testName = 'Traveler Test';

  const defaultValidProof = {
    id: 'pend_1',
    phone: testPhone,
    otp_verified: true,
    registration_token: 'valid_token_123',
    token_expires_at: new Date(Date.now() + 10 * 60 * 1000),
    consumed: false,
  };

  beforeEach(() => {
    const p = prisma as any;
    p.user = p.user || {};
    p.user.findUnique = (async () => null) as any;
    p.user.findFirst = (async () => null) as any;
    p.user.create = (async ({ data }: any) => ({ user_id: 'usr_default', ...data })) as any;
    p.user.update = (async ({ data }: any) => ({ user_id: 'usr_default', ...data })) as any;

    p.pendingRegistration = p.pendingRegistration || {};
    p.pendingRegistration.findUnique = (async () => null) as any;
    p.pendingRegistration.findFirst = (async () => null) as any;
    p.pendingRegistration.deleteMany = (async () => ({ count: 0 })) as any;
    p.pendingRegistration.create = (async ({ data }: any) => ({ id: 'pend_1', ...data })) as any;
    p.pendingRegistration.updateMany = (async () => ({ count: 1 })) as any;
    p.pendingRegistration.update = (async ({ data }: any) => ({ id: 'pend_1', ...data })) as any;

    p.hostProfile = p.hostProfile || {};
    p.hostProfile.create = (async ({ data }: any) => ({ host_id: 'hp_1', ...data })) as any;

    p.userSession = p.userSession || {};
    p.userSession.upsert = (async () => ({})) as any;
    p.userAttribution = p.userAttribution || {};
    p.userAttribution.upsert = (async () => ({})) as any;
    p.analyticsSession = p.analyticsSession || {};
    p.analyticsSession.upsert = (async () => ({})) as any;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ===========================================================================
  // SECTION 1: EXACT REPORTED REGISTRATION JOURNEY [HTTP API / INTEGRATION]
  // ===========================================================================
  describe('1. Exact Reported Registration Journey [HTTP API / INTEGRATION]', () => {
    it('executes full journey: new phone -> OTP verify (proof only, no session) -> register (atomic user creation & session) -> replay rejected -> duplicate rejected', async () => {
      let registeredUser: any = null;
      let proofConsumed = false;

      // Mock database state for lifecycle progression
      prisma.user.findUnique = (async ({ where }: any) => {
        if (where?.email === testEmail && registeredUser) return registeredUser;
        if (where?.phone === testPhone && registeredUser) return registeredUser;
        return null;
      }) as any;

      prisma.user.findFirst = (async ({ where }: any) => {
        if (where?.phone === testPhone && registeredUser) return registeredUser;
        return null;
      }) as any;

      const issuedProof = {
        id: 'pend_journey_1',
        phone: testPhone,
        otp_verified: true,
        registration_token: 'reg_proof_journey_abc1234567890',
        token_expires_at: new Date(Date.now() + 15 * 60 * 1000),
        consumed: false,
      };

      prisma.pendingRegistration.create = (async ({ data }: any) => {
        issuedProof.registration_token = data.registration_token || issuedProof.registration_token;
        return { id: 'pend_journey_1', ...data };
      }) as any;

      prisma.pendingRegistration.findUnique = (async ({ where }: any) => {
        if (where.registration_token === issuedProof.registration_token) {
          return { ...issuedProof, consumed: proofConsumed };
        }
        return null;
      }) as any;

      const txMock = {
        pendingRegistration: {
          updateMany: async ({ where }: any) => {
            if (where.registration_token === issuedProof.registration_token && !proofConsumed) {
              proofConsumed = true;
              return { count: 1 };
            }
            return { count: 0 };
          },
          findUnique: async () => ({ ...issuedProof, consumed: proofConsumed }),
        },
        user: {
          findUnique: async ({ where }: any) => {
            if (where.phone === testPhone) return registeredUser;
            return null;
          },
          findFirst: async ({ where }: any) => {
            if (where.phone === testPhone) return registeredUser;
            return null;
          },
          create: async ({ data }: any) => {
            registeredUser = { user_id: 'usr_journey_created', ...data };
            return registeredUser;
          },
        },
        hostProfile: {
          create: async () => ({ host_id: 'hp_1' }),
        },
      };
      prisma.$transaction = (async (cb: any) => cb(txMock)) as any;

      vi.spyOn(Msg91Service, 'verifyAccessToken').mockResolvedValue({
        valid: true,
        phone: testPhone,
      });

      const app = await buildApp();

      // Step A: Phone OTP verification via /api/auth/otp/verify
      const verifyRes = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { phone: testPhone, access_token: 'valid-widget-token-fixture-32bytes' },
      });

      expect(verifyRes.statusCode).toBe(200);
      const verifyData = verifyRes.json();
      expect(verifyData.success).toBe(true);
      expect(verifyData.is_new_user).toBe(true);
      expect(verifyData.profile_complete).toBe(false);
      expect(verifyData.registration_token).toBeDefined();

      // Invariant: No usable access session for a not-yet-created user
      expect(verifyData.token).toBeNull();
      expect(verifyData.user).toBeNull();
      const verifyCookies = verifyRes.headers['set-cookie'];
      if (verifyCookies) {
        const cStr = Array.isArray(verifyCookies) ? verifyCookies.join(';') : String(verifyCookies);
        expect(cStr).not.toContain('access_token=');
      }

      // Step B: Submit registration details with verified proof via /api/auth/register
      const registerRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          name: testName,
          password: testPassword,
          phone: testPhone,
          registration_token: verifyData.registration_token,
          date_of_birth: '1998-05-14', gender: 'male',
          account_type: 'USER',
        },
      });

      expect(registerRes.statusCode).toBe(200);
      const registerData = registerRes.json();
      expect(registerData.token).toBeDefined();
      expect(registerData.user).toBeDefined();
      expect(registerData.user.name).toBe(testName);
      expect(registerData.user.email).toBeFalsy();

      // Invariant: User was created with verified phone
      expect(registeredUser).toBeDefined();
      expect(registeredUser.phone).toBe(testPhone);
      expect(registeredUser.phone_verified_at).toBeDefined();

      // Step C: Replay attack — attempt to register again with same registration proof
      const replayRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          name: 'Attacker Replay',
          email: 'replay@example.com',
          password: testPassword,
          phone: testPhone,
          registration_token: verifyData.registration_token,
          date_of_birth: '1998-05-14', gender: 'male',
          account_type: 'USER',
        },
      });
      expect(replayRes.statusCode).toBe(400);
      expect(replayRes.json().detail).toMatch(/already registered|invalid|expired|consumed/i);

      // Step D: Duplicate phone attempt without proof or after registration
      const dupRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          name: 'Another User',
          email: 'another@example.com',
          password: testPassword,
          phone: testPhone,
          account_type: 'USER',
        },
      });
      expect(dupRes.statusCode).toBe(400);
    });
  });

  // ===========================================================================
  // SECTION 2: WIDGET TOKEN & PROVIDER FAIL-CLOSED GUARDS [MOCKED PROVIDER]
  // ===========================================================================
  describe('2. Widget Token & Provider Verification Edge Cases [MOCKED PROVIDER]', () => {
    it('rejects verification when token and code are completely missing', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { phone: testPhone },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().token).toBeUndefined();
    });

    it('strictly rejects verification with short access_token (< 20 characters)', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { phone: testPhone, access_token: 'short' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().detail).toMatch(/invalid or missing/i);
    });

    it('strictly rejects verification with empty or malformed msg91_response object', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { phone: testPhone, msg91_response: {} },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().detail).toMatch(/invalid or missing/i);
    });

    it('strictly rejects verification with invalid OTP code (provider verification failure)', async () => {
      vi.spyOn(Msg91Service, 'verifyOtpByPhone').mockResolvedValueOnce({
        verified: false,
        phone: testPhone,
      });
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { phone: testPhone, code: '123456' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().detail).toMatch(/invalid verification code/i);
    });

    it('fails closed with HTTP 400 when verification provider encounters network outage/timeout', async () => {
      vi.spyOn(Msg91Service, 'verifyAccessToken').mockRejectedValueOnce(
        new Error('Network timeout connecting to MSG91')
      );
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { phone: testPhone, access_token: 'network-outage-token-fixture-32bytes' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().detail).toMatch(/unreachable|retry/i);
    });

    it('strictly rejects verification when provider succeeds but returns no verified phone', async () => {
      vi.spyOn(Msg91Service, 'verifyAccessToken').mockResolvedValueOnce({
        valid: true,
        phone: undefined,
      });
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { phone: testPhone, access_token: 'no-phone-token-fixture-32bytes' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().detail).toMatch(/could not be determined/i);
    });

    it('strictly rejects verification when caller-supplied phone mismatches verified token phone', async () => {
      vi.spyOn(Msg91Service, 'verifyAccessToken').mockResolvedValueOnce({
        valid: true,
        phone: '+919999999999',
      });
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { phone: testPhone, access_token: 'mismatched-phone-token-fixture-32bytes' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().detail).toMatch(/does not match/i);
    });
  });

  // ===========================================================================
  // SECTION 3: REGISTRATION PROOF ENFORCEMENT [DISPOSABLE DB MOCKS]
  // ===========================================================================
  describe('3. Registration Proof Security & Tamper Protection [DISPOSABLE DB MOCKS]', () => {
    it('rejects registration attempt with phone when registration_token is missing (Auth Bypass Guard)', async () => {
      const [result, err] = await registerUser(
        testEmail,
        testPassword,
        testName,
        undefined,
        'USER',
        testPhone
      );
      expect(result).toBeNull();
      expect(err).toMatch(/verification proof|registration token/i);
    });

    it('rejects registration attempt if caller supplies a phone that mismatches the verified proof', async () => {
      prisma.pendingRegistration.findUnique = (async () => defaultValidProof) as any;

      const [result, err] = await registerUser(
        testEmail,
        testPassword,
        testName,
        undefined,
        'USER',
        '+919999999999', // Mismatched
        undefined,
        'valid_token_123', {}, { dateOfBirth: '1998-05-14', gender: 'male' }
      );
      expect(result).toBeNull();
      expect(err).toMatch(/does not match/i);
    });

    it('rejects registration attempt with an expired registration_token', async () => {
      prisma.pendingRegistration.findUnique = (async () => ({
        ...defaultValidProof,
        token_expires_at: new Date(Date.now() - 5000), // Expired
      })) as any;

      const [result, err] = await registerUser(
        testEmail,
        testPassword,
        testName,
        undefined,
        'USER',
        testPhone,
        undefined,
        'expired_token_123'
      );
      expect(result).toBeNull();
      expect(err).toMatch(/expired/i);
    });

    it('rejects registration attempt with an already-consumed registration_token (Single Use / Replay Guard)', async () => {
      prisma.pendingRegistration.findUnique = (async () => ({
        ...defaultValidProof,
        consumed: true, // Consumed
      })) as any;

      const [result, err] = await registerUser(
        testEmail,
        testPassword,
        testName,
        undefined,
        'USER',
        testPhone,
        undefined,
        'consumed_token_123'
      );
      expect(result).toBeNull();
      expect(err).toMatch(/invalid|expired/i);
    });

    it('refuses a partner TOUR_OPERATOR registration whose email was not verified', async () => {
      const createSpy = vi.fn();
      prisma.$transaction = (async () => createSpy()) as any;

      const [result, err] = await registerUser(
        'victim@example.com',
        testPassword,
        'Squatter Agency',
        undefined,
        'TOUR_OPERATOR',
        '+919876543210'
      );

      expect(result).toBeNull();
      expect(err).toMatch(/Verify your email address/);
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('allows partner TOUR_OPERATOR to register with a verified email but no phone proof, leaving User.phone null (never binding unverified phone)', async () => {
      prisma.pendingRegistration.findUnique = (async ({ where }: any) => (where?.registration_token === 'email_proof_partner'
        ? {
          id: 'pend_partner_email',
          email: 'partner@example.com',
          otp_verified: true,
          registration_token: 'email_proof_partner',
          token_expires_at: new Date(Date.now() + 10 * 60 * 1000),
          consumed: false,
        }
        : null)) as any;
      let createdUserData: any = null;
      let createdHostData: any = null;

      const txMock = {
        pendingRegistration: {
          updateMany: async ({ where }: any) => ({ count: where?.registration_token === 'email_proof_partner' ? 1 : 0 }),
        },
        user: {
          findUnique: async () => null,
          findFirst: async () => null,
          create: async ({ data }: any) => {
            createdUserData = data;
            return { user_id: 'usr_partner_1', ...data };
          },
        },
        hostProfile: {
          create: async ({ data }: any) => {
            createdHostData = data;
            return { host_id: 'hp_partner_1', ...data };
          },
        },
      };
      prisma.$transaction = (async (cb: any) => cb(txMock)) as any;

      const [result, err] = await registerUser(
        'partner@example.com',
        testPassword,
        'Apex Agency',
        undefined,
        'TOUR_OPERATOR',
        '+919876543210',
        undefined,
        undefined,
        { emailToken: 'email_proof_partner' }
      );

      expect(err).toBeNull();
      expect(createdUserData.email_verified).toBe(true);
      expect(result).toBeDefined();
      expect(createdUserData).toBeDefined();
      // Security invariant: unverified caller-supplied phone must NOT be bound to User.phone
      expect(createdUserData.phone).toBeNull();
      expect(createdUserData.phone_verified_at).toBeNull();
      expect(createdUserData.auth_provider).toBe('email');
      // Contact phone is stored in hostProfile for partner communications until verified in onboarding
      expect(createdHostData).toBeDefined();
      expect(createdHostData.contact_phone).toBe('+919876543210');
    });
  });

  // ===========================================================================
  // SECTION 4: CONCURRENCY & ATOMIC SINGLE USE [MOCKED TRANSACTION / CONCURRENCY]
  // ===========================================================================
  describe('4. Transactional Concurrency & Atomic Single-Use Isolation [MOCKED TRANSACTION / CONCURRENCY]', () => {
    it('simultaneous double-submit with the same token results in exactly one success and exactly one failure', async () => {
      let tokenConsumed = false;
      let userAccountsCreated = 0;

      prisma.pendingRegistration.findUnique = (async () => ({
        ...defaultValidProof,
        consumed: false,
      })) as any;

      const txMock = {
        pendingRegistration: {
          updateMany: async () => {
            // Atomic DB single-use test: first transaction sets consumed, second gets count: 0
            if (!tokenConsumed) {
              tokenConsumed = true;
              return { count: 1 };
            }
            return { count: 0 };
          },
          findUnique: async () => ({
            ...defaultValidProof,
            consumed: tokenConsumed,
          }),
        },
        user: {
          findUnique: async () => null,
          findFirst: async () => null,
          create: async ({ data }: any) => {
            userAccountsCreated++;
            return { user_id: `usr_${userAccountsCreated}`, ...data };
          },
        },
        hostProfile: {
          create: async () => ({ host_id: 'hp_1' }),
        },
      };

      prisma.$transaction = (async (cb: any) => cb(txMock)) as any;

      // Execute two simultaneous completion requests
      const [res1, res2] = await Promise.all([
        registerUser(null, testPassword, testName, undefined, 'USER', testPhone, undefined, 'valid_token_123', {}, { dateOfBirth: '1998-05-14', gender: 'male' }),
        registerUser(null, testPassword, testName, undefined, 'USER', testPhone, undefined, 'valid_token_123', {}, { dateOfBirth: '1998-05-14', gender: 'male' }),
      ]);

      const successes = [res1, res2].filter(([result, err]) => result !== null && err === null);
      const failures = [res1, res2].filter(([result, err]) => result === null && err !== null);

      // Invariant: Exactly one must succeed, exactly one must fail
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(failures[0][1]).toMatch(/invalid|expired|consumed/i);
      expect(userAccountsCreated).toBe(1);
    });
  });

  // ===========================================================================
  // SECTION 5: ACCOUNT INTEGRITY & RECOVERY [DISPOSABLE DB MOCKS]
  // ===========================================================================
  describe('5. Account Integrity, Strict Provisional Recovery & Login [DISPOSABLE DB MOCKS]', () => {
    it('existing completed account remains unchanged and registration is rejected', async () => {
      prisma.pendingRegistration.findUnique = (async () => defaultValidProof) as any;

      const existingCompletedUser = {
        user_id: 'usr_existing_protected',
        phone: testPhone,
        name: 'Original Account Holder',
        email: 'original@example.com',
        password_hash: 'existing_hash_secret',
        profile_completed_at: new Date('2025-06-01'),
      };

      let userUpdated = false;
      const txMock = {
        pendingRegistration: {
          updateMany: async () => ({ count: 1 }),
          findUnique: async () => defaultValidProof,
        },
        user: {
          findUnique: async ({ where }: any) => {
            if (where.phone === testPhone) return existingCompletedUser;
            return null;
          },
          findFirst: async ({ where }: any) => {
            if (where.phone === testPhone) return existingCompletedUser;
            return null;
          },
          update: async () => {
            userUpdated = true;
            return existingCompletedUser;
          },
        },
      };
      prisma.$transaction = (async (cb: any) => cb(txMock)) as any;

      const [result, err] = await registerUser(
        null,
        testPassword,
        'Imposter',
        undefined,
        'USER',
        testPhone,
        undefined,
        'valid_token_123', {}, { dateOfBirth: '1998-05-14', gender: 'male' }
      );

      expect(result).toBeNull();
      expect(err).toMatch(/already registered|log in/i);
      expect(userUpdated).toBe(false);
      expect(existingCompletedUser.name).toBe('Original Account Holder');
      expect(existingCompletedUser.email).toBe('original@example.com');
    });

    it('recovers legacy provisional stub when request satisfies strict empty phone-only provisional criteria with fresh proof', async () => {
      prisma.pendingRegistration.findUnique = (async () => defaultValidProof) as any;

      // Strict empty phone-only provisional stub created by old system
      const emptyProvisionalUser = {
        user_id: 'usr_legacy_provisional',
        phone: testPhone,
        name: '',
        email: null,
        password_hash: null,
        profile_completed_at: null,
        google_sub: null,
        role: 'user',
      };

      let upgradedUser: any = null;
      const txMock = {
        pendingRegistration: {
          updateMany: async () => ({ count: 1 }),
          findUnique: async () => defaultValidProof,
        },
        user: {
          findUnique: async ({ where }: any) => {
            if (where.phone === testPhone) return emptyProvisionalUser;
            return null;
          },
          findFirst: async ({ where }: any) => {
            if (where.phone === testPhone) return emptyProvisionalUser;
            return null;
          },
          update: async ({ data }: any) => {
            upgradedUser = { ...emptyProvisionalUser, ...data };
            return upgradedUser;
          },
        },
        hostProfile: {
          create: async () => ({ host_id: 'hp_1' }),
        },
      };
      prisma.$transaction = (async (cb: any) => cb(txMock)) as any;

      const [result, err] = await registerUser(
        null,
        testPassword,
        testName,
        undefined,
        'USER',
        testPhone,
        undefined,
        'valid_token_123', {}, { dateOfBirth: '1998-05-14', gender: 'male' }
      );

      expect(err).toBeNull();
      expect(result).toBeDefined();
      expect(upgradedUser).toBeDefined();
      expect(upgradedUser.user_id).toBe('usr_legacy_provisional');
      expect(upgradedUser.name).toBe(testName);
      expect(upgradedUser.email).toBeNull();
      expect(upgradedUser.profile_completed_at).toBeDefined();
      expect(upgradedUser.password_hash).toBeDefined();
    });

    it('missing profile_completed_at ALONE does not prove safe to overwrite: strictly rejects overwrite if row has name, email, or password', async () => {
      prisma.pendingRegistration.findUnique = (async () => defaultValidProof) as any;

      // Has profile_completed_at: null, but already has an email, name, and password
      const nonProvisionalRow = {
        user_id: 'usr_non_provisional_stub',
        phone: testPhone,
        name: 'Existing Name',
        email: 'existing@example.com',
        password_hash: 'existing_pwd_hash',
        profile_completed_at: null,
        role: 'user',
      };

      let updateAttempted = false;
      const txMock = {
        pendingRegistration: {
          updateMany: async () => ({ count: 1 }),
          findUnique: async () => defaultValidProof,
        },
        user: {
          findUnique: async ({ where }: any) => {
            if (where.phone === testPhone) return nonProvisionalRow;
            return null;
          },
          findFirst: async ({ where }: any) => {
            if (where.phone === testPhone) return nonProvisionalRow;
            return null;
          },
          update: async () => {
            updateAttempted = true;
            return nonProvisionalRow;
          },
        },
      };
      prisma.$transaction = (async (cb: any) => cb(txMock)) as any;

      const [result, err] = await registerUser(
        null,
        testPassword,
        'Other User',
        undefined,
        'USER',
        testPhone,
        undefined,
        'valid_token_123', {}, { dateOfBirth: '1998-05-14', gender: 'male' }
      );

      expect(result).toBeNull();
      expect(err).toMatch(/already registered|log in/i);
      expect(updateAttempted).toBe(false);
    });

    it('safely supports interrupted registration: re-verifying OTP replaces old unconsumed proof with fresh registration token', async () => {
      let deletedPhone: string | null = null;
      let createdToken: string | null = null;

      prisma.user.findUnique = (async () => null) as any;
      prisma.pendingRegistration.deleteMany = (async ({ where }: any) => {
        deletedPhone = where.phone;
        return { count: 1 };
      }) as any;
      prisma.pendingRegistration.create = (async ({ data }: any) => {
        createdToken = data.registration_token;
        return { id: 'pend_fresh', ...data };
      }) as any;

      const res = await IdentityService.resolvePhoneIdentity(testPhone);

      expect(deletedPhone).toBe(testPhone);
      expect(createdToken).toBe(res.registration_token);
      expect(res.is_new_user).toBe(true);
      expect(res.token).toBeNull();
    });

    it('valid existing-account login: authentic verification returns FULL_SESSION, user profile, and sets auth cookie', async () => {
      const existingUser = {
        user_id: 'usr_completed_login_123',
        phone: testPhone,
        name: 'Existing Traveler',
        email: 'traveler@mygrouptrip.in',
        role: 'user',
        account_status: 'ACTIVE',
        profile_completed_at: new Date('2025-01-01'),
      };

      prisma.user.findUnique = (async ({ where }: any) => {
        if (where?.phone === testPhone) return existingUser;
        return null;
      }) as any;

      vi.spyOn(Msg91Service, 'verifyAccessToken').mockResolvedValueOnce({
        valid: true,
        phone: testPhone,
      });

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/verify',
        payload: { phone: testPhone, access_token: 'valid-fixture-token-long-enough-32bytes' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.success).toBe(true);
      expect(body.is_new_user).toBe(false);
      expect(body.profile_complete).toBe(true);
      expect(body.registration_token).toBeUndefined();
      expect(body.token).toBeDefined();
      expect(body.user.user_id).toBe('usr_completed_login_123');

      // Auth cookie must be set for existing completed user
      const cookies = res.headers['set-cookie'];
      expect(cookies).toBeDefined();
      const cookieStr = Array.isArray(cookies) ? cookies.join(';') : String(cookies);
      expect(cookieStr).toContain('access_token=');
    });
  });
});
