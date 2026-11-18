import { describe, it, expect, vi } from 'vitest';
import {
  RegisterIn,
  LoginIn,
  ForgotIn,
  VerifyOtpIn,
  ResetIn,
  RegisterInitiateIn,
  RegisterVerifyOtpIn,
  RegisterCompleteIn,
} from '../src/validators/schemas.js';
import {
  registerUser,
  loginUser,
  createResetOtp,
  verifyResetOtp,
  resetPassword,
  initiateRegistration,
  verifyRegistrationOtp,
  completeRegistration,
  resendRegistrationOtp,
  stripUser,
  recordUserSessionAndAttribution,
  lookupIdentifier,
} from '../src/modules/auth/auth.service.js';
import { ACCOUNT_TYPES } from '../src/modules/auth/auth.constants.js';
import { hashPassword, verifyPassword } from '../src/utils/password.js';
import { verifyAccessToken } from '../src/utils/jwt.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { env } from '../src/config/env.js';

describe('Auth Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[AUT-VAL-01] validates registration, login, and OTP schemas with edge cases', () => {
    // Valid registration schema
    const validReg = RegisterIn.parse({
      email: 'TRAVELER@Example.COM',
      password: 'strongPassword123',
      name: 'Aarav Patel',
    });
    expect(validReg.email).toBe('TRAVELER@Example.COM');

    // Invalid email
    expect(() => RegisterIn.parse({
      email: 'invalid-email',
      password: 'password123',
      name: 'Aarav',
    })).toThrow();

    // Password too short (< 6 chars)
    expect(() => RegisterIn.parse({
      email: 'test@example.com',
      password: '123',
      name: 'Aarav',
    })).toThrow();

    // Valid OTP schemas
    const validOtp = VerifyOtpIn.parse({ email: 'test@example.com', otp: '123456' });
    expect(validOtp.otp).toBe('123456');

    // OTP wrong length
    expect(() => VerifyOtpIn.parse({ email: 'test@example.com', otp: '123' })).toThrow();
  });

  // --------------------------------------------------------------------------
  // 2. User Serialization & Role/Account Type Computations
  // --------------------------------------------------------------------------
  it('[AUT-SER-01] strips password_hash and computes accurate AccountType', () => {
    const rawUser = {
      user_id: 'usr_admin_1',
      email: 'admin@mygrouptrip.in',
      name: 'Super Admin',
      role: 'admin',
      password_hash: '$2a$10$abcdefghijklmnopqrstuvwxyz',
      created_at: new Date('2026-01-01T00:00:00Z'),
      hidden_features: { bio: 'Platform admin', is_verified: true },
    };

    const strippedAdmin = stripUser(rawUser);
    expect((strippedAdmin as any).password_hash).toBeUndefined();
    expect((strippedAdmin as any).role).toBe('ADMIN');
    expect((strippedAdmin as any).is_verified).toBe(true);

    // Agency account
    const rawAgencyUser = {
      user_id: 'usr_agency_1',
      email: 'contact@apexadventures.com',
      name: 'Apex Host',
      role: 'user',
      created_at: new Date('2026-01-01T00:00:00Z'),
    };
    const agencyProfile = {
      host_id: 'host_agency_1',
      status: 'approved',
      professional_type: 'TOUR_OPERATOR',
      display_name: 'Apex Adventures',
    };

    const strippedAgency = stripUser(rawAgencyUser, agencyProfile);
    expect((strippedAgency as any).role).toBe('HOST');
    expect((strippedAgency as any).host_profile?.status).toBe('APPROVED');
    expect((strippedAgency as any).host_profile?.professional_type).toBe('TOUR_OPERATOR');
    expect((strippedAgency as any).host_profile?.display_name).toBe('Apex Adventures');

  });

  // --------------------------------------------------------------------------
  // 3. User Registration & Login Services
  // --------------------------------------------------------------------------
  it('[AUT-SRV-01] rejects password-only traveler registration and verifies the exact test email password', async () => {
    const original = prisma.user.findUnique;
    const originalUpdate = prisma.user.update;
    const passwordHash = await hashPassword('SecurePass123!');
    prisma.user.findUnique = (async () => ({ user_id: 'usr_test', email: env.TEST_TRAVELER_EMAIL,
      name: 'Test Traveler', role: 'USER', account_status: 'ACTIVE', password_hash: passwordHash })) as any;
    prisma.user.update = (async () => ({})) as any;
    try {
      const [registration, error] = await registerUser('neha@example.com', 'SecurePass123!', 'Neha Gupta');
      expect(registration).toBeNull();
      expect(error).toMatch(/OTP verification proof/i);
      const [login, loginError] = await loginUser(env.TEST_TRAVELER_EMAIL, 'SecurePass123!');
      expect(loginError).toBeNull();
      expect(login?.token).toBeDefined();
      expect((await loginUser(env.TEST_TRAVELER_EMAIL, 'WrongPassword!'))[1]).toMatch(/invalid email or password/i);
    } finally {
      prisma.user.findUnique = original;
      prisma.user.update = originalUpdate;
    }
  });

  it('[AUT-SRV-02] enforces deleted and pending deletion account status guards', async () => {
    const origFindUnique = prisma.user.findUnique;

    const pwHash = await hashPassword('ValidPass123!');

    prisma.user.findUnique = (async ({ where }: any) => {
      if (where.email === 'deleted@example.com') {
        return {
          user_id: 'usr_del',
          email: 'deleted@example.com',
          password_hash: pwHash,
          account_status: 'DELETED',
        };
      }
      if (where.email === 'pending@example.com') {
        return {
          user_id: 'usr_pending',
          email: 'pending@example.com',
          role: 'HOST',
          password_hash: pwHash,
          account_status: 'PENDING_DELETION',
          deletion_scheduled_at: new Date(Date.now() + 10 * 24 * 3600 * 1000), // 10 days left in recovery
        };
      }
      return null;
    }) as any;

    try {
      // Deleted account rejected
      const [resDel, errDel] = await loginUser('deleted@example.com', 'ValidPass123!');
      expect(resDel).toBeNull();
      expect(errDel).toMatch(/permanently deleted/i);

      // Pending deletion account returns recovery payload
      const [resPending, errPending] = await loginUser('pending@example.com', 'ValidPass123!');
      expect(errPending).toBeNull();
      expect(resPending?.account_deactivation).toBe(true);
      expect(resPending?.status).toBe('PENDING_DELETION');
      expect(resPending?.recovery_token).toBeDefined();
    } finally {
      prisma.user.findUnique = origFindUnique;
    }
  });

  // --------------------------------------------------------------------------
  // 4. Password Reset OTP Flow
  // --------------------------------------------------------------------------
  it('[AUT-RST-01] executes complete password reset lifecycle (OTP -> Token -> Reset)', async () => {
    const origUserFindUnique = prisma.user.findUnique;
    const origUserFindFirst = prisma.user.findFirst;
    const origUserUpdate = prisma.user.update;
    const origOtpDeleteMany = prisma.passwordResetOtp.deleteMany;
    const origOtpCreate = prisma.passwordResetOtp.create;
    const origOtpFindFirst = prisma.passwordResetOtp.findFirst;
    const origOtpUpdate = prisma.passwordResetOtp.update;
    const origTokenCreate = prisma.passwordResetToken.create;
    const origTokenFindFirst = prisma.passwordResetToken.findFirst;
    const origTokenUpdate = prisma.passwordResetToken.update;
    const origTransaction = prisma.$transaction;

    let savedOtp: any = null;
    let savedToken: any = null;

    prisma.user.findUnique = (async () => ({ user_id: 'usr_reset_1', role: 'USER', host_profile: { host_id: 'host_reset_1' }, email: 'reset@example.com' })) as any;
    prisma.user.findFirst = (async () => ({ user_id: 'usr_reset_1', role: 'USER', host_profile: { host_id: 'host_reset_1' }, email: 'reset@example.com' })) as any;
    prisma.passwordResetOtp.deleteMany = (async () => ({})) as any;
    prisma.passwordResetOtp.create = (async ({ data }: any) => {
      savedOtp = { ...data, id: 'otp_rec_1' };
      return savedOtp;
    }) as any;
    prisma.passwordResetOtp.findFirst = (async () => savedOtp) as any;
    prisma.passwordResetOtp.update = (async () => ({})) as any;

    prisma.passwordResetToken.create = (async ({ data }: any) => {
      savedToken = { ...data, id: 'token_rec_1' };
      return savedToken;
    }) as any;
    prisma.passwordResetToken.findFirst = (async () => savedToken) as any;

    prisma.$transaction = (async (actions: any[]) => actions) as any;
    let userUpdateData: any = null;
    prisma.user.update = (async ({ data }: any) => { userUpdateData = data; return {}; }) as any;
    prisma.passwordResetToken.update = (async () => ({})) as any;
    const origResendKey = env.RESEND_API_KEY;
    (env as any).RESEND_API_KEY = '';

    try {
      // 1. Create OTP
      const created = await createResetOtp('reset@example.com');
      expect(created).toBe(true);
      expect(savedOtp.otp).toBeDefined();

      // 2. Verify OTP
      const [resVerify, errVerify] = await verifyResetOtp('reset@example.com', savedOtp.otp);
      expect(errVerify).toBeNull();
      expect(resVerify?.reset_token).toBeDefined();

      // 3. Reset password
      const [resReset, errReset] = await resetPassword(resVerify!.reset_token, 'BrandNewSecurePass123!');
      expect(errReset).toBeNull();
      expect(resReset?.ok).toBe(true);
      // The code reached the account's inbox, so the email now counts as verified.
      expect(userUpdateData.email_verified).toBe(true);
    } finally {
      (env as any).RESEND_API_KEY = origResendKey;
      prisma.user.findUnique = origUserFindUnique;
      prisma.user.findFirst = origUserFindFirst;
      prisma.user.update = origUserUpdate;
      prisma.passwordResetOtp.deleteMany = origOtpDeleteMany;
      prisma.passwordResetOtp.create = origOtpCreate;
      prisma.passwordResetOtp.findFirst = origOtpFindFirst;
      prisma.passwordResetOtp.update = origOtpUpdate;
      prisma.passwordResetToken.create = origTokenCreate;
      prisma.passwordResetToken.findFirst = origTokenFindFirst;
      prisma.passwordResetToken.update = origTokenUpdate;
      prisma.$transaction = origTransaction;
    }
  });

  it('[AUT-RST-03] a used reset code cannot be reused, and wrong guesses are capped per account', async () => {
    const origResendKey = env.RESEND_API_KEY;
    (env as any).RESEND_API_KEY = '';
    const email = `reuse_${Date.now()}@example.com`;
    const user = { user_id: `usr_reuse_${Date.now()}`, email };
    let row: any = null;
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(user as any);
    vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(user as any);
    vi.spyOn(prisma.passwordResetOtp, 'deleteMany').mockResolvedValue({ count: 0 } as any);
    vi.spyOn(prisma.passwordResetOtp, 'create').mockImplementation((async ({ data }: any) => {
      row = { ...data, id: 'otp_reuse', created_at: new Date() };
      return row;
    }) as any);
    vi.spyOn(prisma.passwordResetOtp, 'findFirst').mockImplementation((async ({ where }: any) =>
      row && where.otp === row.otp && (where.verified === undefined || where.verified === row.verified) ? row : null) as any);
    vi.spyOn(prisma.passwordResetOtp, 'update').mockImplementation((async ({ data }: any) => Object.assign(row, data)) as any);
    vi.spyOn(prisma.passwordResetToken, 'create').mockResolvedValue({} as any);

    try {
      await createResetOtp(email);
      const usedCode = row.otp;
      const [first, firstErr] = await verifyResetOtp(email, usedCode);
      expect(firstErr).toBeNull();
      expect(first?.reset_token).toBeDefined();
      const [reuse, reuseErr] = await verifyResetOtp(email, usedCode);
      expect(reuse).toBeNull();
      expect(reuseErr).toBe('Invalid OTP');

      await createResetOtp(email);
      const wrong = row.otp === '111111' ? '222222' : '111111';
      for (let i = 0; i < 5; i++) {
        const [, err] = await verifyResetOtp(email, wrong);
        expect(err).toBe('Invalid OTP');
      }
      const [, lockedErr] = await verifyResetOtp(email, row.otp);
      expect(lockedErr).toMatch(/Too many incorrect attempts/);

      // A new code starts a fresh count.
      await createResetOtp(email);
      const [fresh, freshErr] = await verifyResetOtp(email, row.otp);
      expect(freshErr).toBeNull();
      expect(fresh?.reset_token).toBeDefined();
    } finally {
      (env as any).RESEND_API_KEY = origResendKey;
      vi.restoreAllMocks();
    }
  });

  it('[AUT-REG-OTP-CAP] caps wrong registration code guesses per email', async () => {
    const email = `cap_${Date.now()}@example.com`;
    const pending = {
      id: 'pend_cap',
      email,
      name: 'Cap Test',
      otp: '654321',
      otp_expires_at: new Date(Date.now() + 10 * 60 * 1000),
      consumed: false,
      created_at: new Date(),
    };
    vi.spyOn(prisma.pendingRegistration, 'findFirst').mockImplementation((async ({ where }: any) =>
      where.otp === pending.otp ? pending : null) as any);
    vi.spyOn(prisma.pendingRegistration, 'update').mockResolvedValue({} as any);

    try {
      for (let i = 0; i < 5; i++) {
        const [, err] = await verifyRegistrationOtp(email, '111111');
        expect(err).toBe('Invalid OTP');
      }
      const [res, err] = await verifyRegistrationOtp(email, pending.otp);
      expect(res).toBeNull();
      expect(err).toMatch(/Too many incorrect attempts/);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('[AUT-RST-02] executes phone password reset lifecycle via MSG91 OTP', async () => {
    const origUserFindUnique = prisma.user.findUnique;
    prisma.user.findUnique = (async () => ({ user_id: "usr_phone_reset_1", email: "phoneuser@example.com", role: "HOST" })) as any;
    const origUserFindFirst = prisma.user.findFirst;
    const origUserUpdate = prisma.user.update;
    const origOtpDeleteMany = prisma.passwordResetOtp.deleteMany;
    const origOtpCreate = prisma.passwordResetOtp.create;
    const origOtpFindFirst = prisma.passwordResetOtp.findFirst;
    const origOtpUpdate = prisma.passwordResetOtp.update;
    const origOtpUpdateMany = prisma.passwordResetOtp.updateMany;
    const origTokenCreate = prisma.passwordResetToken.create;
    const origTokenFindFirst = prisma.passwordResetToken.findFirst;
    const origTokenUpdate = prisma.passwordResetToken.update;
    const origTransaction = prisma.$transaction;

    let savedOtp: any = null;
    let savedToken: any = null;

    prisma.user.findFirst = (async () => ({ user_id: 'usr_phone_reset_1', phone: '+918328157703', email: 'phoneuser@example.com' })) as any;
    let userUpdateData: any = null;
    prisma.user.update = (async ({ data }: any) => {
      userUpdateData = data;
      return { user_id: 'usr_phone_reset_1', email: 'phoneuser@example.com' };
    }) as any;
    prisma.passwordResetOtp.deleteMany = (async () => ({})) as any;
    prisma.passwordResetOtp.create = (async ({ data }: any) => {
      savedOtp = { ...data, id: 'otp_rec_phone_1' };
      return savedOtp;
    }) as any;
    prisma.passwordResetOtp.findFirst = (async ({ where }: any) => (where?.otp === savedOtp?.otp ? savedOtp : null)) as any;
    prisma.passwordResetOtp.update = (async () => ({})) as any;
    prisma.passwordResetOtp.updateMany = (async () => ({})) as any;

    prisma.passwordResetToken.create = (async ({ data }: any) => {
      savedToken = { ...data, id: 'token_rec_phone_1' };
      return savedToken;
    }) as any;
    prisma.passwordResetToken.findFirst = (async () => savedToken) as any;
    prisma.passwordResetToken.update = (async () => ({})) as any;
    prisma.$transaction = (async () => [{ user_id: 'usr_phone_reset_1', email: 'phoneuser@example.com' }]) as any;

    try {
      // 1. Create OTP for phone
      const created = await createResetOtp('+918328157703');
      expect(created).toBe(true);

      // 2. Verify with mock OTP code '000000' (or dev mock code)
      const [resVerify, errVerify] = await verifyResetOtp('+918328157703', '000000');
      expect(errVerify).toBeNull();
      expect(resVerify?.ok).toBe(true);
      expect(resVerify?.reset_token).toBeDefined();

      // 3. Reset password using token
      const [resReset, errReset] = await resetPassword(resVerify!.reset_token, 'BrandNewSecurePass123!');
      expect(errReset).toBeNull();
      expect(resReset?.ok).toBe(true);
      // An SMS code proves the phone, not the email.
      expect(userUpdateData.email_verified).toBeUndefined();
    } finally {
      prisma.user.findUnique = origUserFindUnique;
      prisma.user.findFirst = origUserFindFirst;
      prisma.user.update = origUserUpdate;
      prisma.passwordResetOtp.deleteMany = origOtpDeleteMany;
      prisma.passwordResetOtp.create = origOtpCreate;
      prisma.passwordResetOtp.findFirst = origOtpFindFirst;
      prisma.passwordResetOtp.update = origOtpUpdate;
      prisma.passwordResetOtp.updateMany = origOtpUpdateMany;
      prisma.passwordResetToken.create = origTokenCreate;
      prisma.passwordResetToken.findFirst = origTokenFindFirst;
      prisma.passwordResetToken.update = origTokenUpdate;
      prisma.$transaction = origTransaction;
    }
  });

  // --------------------------------------------------------------------------
  // 5. Registration with OTP Verification Flow
  // --------------------------------------------------------------------------
  it('[AUT-OTP-01] executes 3-step manual registration flow with OTP validation', async () => {
    const origUserFindUnique = prisma.user.findUnique;
    const origPendingDeleteMany = prisma.pendingRegistration.deleteMany;
    const origPendingCreate = prisma.pendingRegistration.create;
    const origPendingFindFirst = prisma.pendingRegistration.findFirst;
    const origPendingFindUnique = prisma.pendingRegistration.findUnique;
    const origPendingUpdate = prisma.pendingRegistration.update;
    const origTransaction = prisma.$transaction;
    const origUserSessionUpsert = prisma.userSession.upsert;
    const origUserAttributionUpsert = prisma.userAttribution.upsert;
    const origAnalyticsSessionUpsert = prisma.analyticsSession.upsert;

    let pendingRow: any = null;

    prisma.user.findUnique = (async () => null) as any;
    prisma.pendingRegistration.deleteMany = (async () => ({})) as any;
    prisma.pendingRegistration.create = (async ({ data }: any) => {
      pendingRow = {
        id: 'pend_1',
        ...data,
        consumed: false,
        otp_verified: false,
        created_at: new Date(),
      };
      return pendingRow;
    }) as any;
    prisma.pendingRegistration.findFirst = (async () => pendingRow) as any;
    prisma.pendingRegistration.findUnique = (async () => pendingRow) as any;
    prisma.pendingRegistration.update = (async ({ data }: any) => {
      pendingRow = { ...pendingRow, ...data };
      return pendingRow;
    }) as any;

    prisma.$transaction = (async (cb: any) => {
      return cb({
        user: {
          create: async ({ data }: any) => ({
            user_id: 'usr_otp_reg_1',
            ...data,
          }),
        },
        pendingRegistration: {
          update: async () => ({}),
        },
      });
    }) as any;

    prisma.userSession.upsert = (async () => ({})) as any;
    prisma.userAttribution.upsert = (async () => ({})) as any;
    prisma.analyticsSession.upsert = (async () => ({})) as any;

    try {
      // Step 1: Initiate registration
      const [resInit, errInit] = await initiateRegistration('vikram@example.com', 'Vikram Singh');
      expect(errInit).toBeNull();
      expect(resInit?.ok).toBe(true);
      expect(pendingRow.otp).toBeDefined();

      // Step 2: Verify OTP
      const [resVer, errVer] = await verifyRegistrationOtp('vikram@example.com', pendingRow.otp);
      expect(errVer).toBeNull();
      expect(resVer?.registration_token).toBeDefined();

      // Step 3: Complete registration
      const [resComp, errComp] = await completeRegistration(resVer!.registration_token, 'MySecurePassword999!');
      expect(resComp).toBeNull();
      expect(errComp).toMatch(/complete OTP signup/i);
    } finally {
      prisma.user.findUnique = origUserFindUnique;
      prisma.pendingRegistration.deleteMany = origPendingDeleteMany;
      prisma.pendingRegistration.create = origPendingCreate;
      prisma.pendingRegistration.findFirst = origPendingFindFirst;
      prisma.pendingRegistration.findUnique = origPendingFindUnique;
      prisma.pendingRegistration.update = origPendingUpdate;
      prisma.$transaction = origTransaction;
      prisma.userSession.upsert = origUserSessionUpsert;
      prisma.userAttribution.upsert = origUserAttributionUpsert;
      prisma.analyticsSession.upsert = origAnalyticsSessionUpsert;
    }
  });

  // --------------------------------------------------------------------------
  // 6. Fastify Route Integration & Auth Guard Verification
  // --------------------------------------------------------------------------
  it('[AUT-RTE-01] verifies auth routes endpoints and authentication enforcement', async () => {
    const app = await buildApp();

    // 1. /api/auth/me without token -> 401
    const resMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
    });
    expect(resMe.statusCode).toBe(401);

    // 2. /api/auth/logout succeeds and clears cookie
    const resLogout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
    });
    expect(resLogout.statusCode).toBe(200);
    const body = JSON.parse(resLogout.body);
    expect(body.ok).toBe(true);

    // 3. /api/auth/register with invalid payload -> 422
    const resBadReg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'not-an-email', password: '123' },
    });
    expect(resBadReg.statusCode).toBe(422);
  });

  // --------------------------------------------------------------------------
  // 7. Error Handling & Edge Cases
  // --------------------------------------------------------------------------
  it('[AUT-ERR-01] rejects login for non-existent user and incorrect password', async () => {
    const origFindUnique = prisma.user.findUnique;
    prisma.user.findUnique = (async ({ where }: any) => {
      if (where?.email === 'existing@example.com') {
        const hash = await hashPassword('CorrectPass123!');
        return {
          user_id: 'usr_exist_1',
          email: 'existing@example.com',
          name: 'Existing User',
          password_hash: hash,
          role: 'user',
          account_status: 'ACTIVE',
          created_at: new Date(),
        };
      }
      return null;
    }) as any;

    try {
      // Non-existent user
      const [resNone, errNone] = await loginUser('nobody@example.com', 'SomePass123!');
      expect(resNone).toBeNull();
      expect(errNone).toBe('Invalid email or password');

      // Wrong password
      const [resWrong, errWrong] = await loginUser('existing@example.com', 'WrongPass123!');
      expect(resWrong).toBeNull();
      expect(errWrong).toBe('Invalid email or password');
    } finally {
      prisma.user.findUnique = origFindUnique;
    }
  });

  it('[AUT-ERR-02] handles expired and invalid OTPs gracefully in password reset', async () => {
    const origUserFindFirst = prisma.user.findFirst;
    const origUserFindUnique = prisma.user.findUnique;
    const origOtpFindFirst = prisma.passwordResetOtp.findFirst;
    const origTokenFindFirst = prisma.passwordResetToken.findFirst;

    prisma.user.findUnique = (async () => null) as any;
    prisma.user.findFirst = (async () => null) as any;
    prisma.passwordResetOtp.findFirst = (async () => null) as any;
    prisma.passwordResetToken.findFirst = (async () => null) as any;

    try {
      // Invalid OTP
      const [resOtp, errOtp] = await verifyResetOtp('test@example.com', '999999');
      expect(resOtp).toBeNull();
      expect(errOtp).toBe('Invalid OTP');

      // Invalid reset token
      const [resReset, errReset] = await resetPassword('invalid_token', 'NewPass123!');
      expect(resReset).toBeNull();
      expect(errReset).toBe('Invalid or used token');
    } finally {
      prisma.user.findUnique = origUserFindUnique;
      prisma.user.findFirst = origUserFindFirst;
      prisma.passwordResetOtp.findFirst = origOtpFindFirst;
      prisma.passwordResetToken.findFirst = origTokenFindFirst;
    }
  });

  it('[AUT-LOOKUP-01] smart identifier lookup routes password/otp without leaking account enumeration metadata', async () => {
    const origFindUnique = prisma.user.findUnique;
    const origFindFirst = prisma.user.findFirst;

    prisma.user.findUnique = (async ({ where }: any) => {
      if (where?.email === 'haspass@example.com') {
        return { user_id: 'usr_1', password_hash: '$2a$12$hashedpassword', account_status: 'ACTIVE' };
      }
      if (where?.email === 'nopass@example.com') {
        return { user_id: 'usr_2', password_hash: null, account_status: 'ACTIVE' };
      }
      return null;
    }) as any;

    prisma.user.findFirst = (async ({ where }: any) => {
      const orList = where?.OR || [];
      const hasKnownPhone = orList.some((cond: any) => cond.phone === '+919876543210');
      if (hasKnownPhone) {
        return { user_id: 'usr_3', password_hash: '$2a$12$hashedpassword', account_status: 'ACTIVE' };
      }
      return null;
    }) as any;

    try {
      // 1. Existing user with password -> PASSWORD flow
      const [res1, err1] = await lookupIdentifier('haspass@example.com');
      expect(err1).toBeNull();
      expect(res1?.flow).toBe('OTP');
      expect(res1?.identifier_type).toBe('email');
      expect(res1?.masked_identifier).toBeDefined();
      expect(res1).not.toHaveProperty('exists');
      expect(res1).not.toHaveProperty('name');

      // 2. Existing user -> PASSWORD flow
      const [res2, err2] = await lookupIdentifier('nopass@example.com');
      expect(err2).toBeNull();
      expect(res2?.flow).toBe('OTP');
      expect(res2?.identifier_type).toBe('email');

      // 3. Unknown identifier -> New account routes to REGISTER
      const [res3, err3] = await lookupIdentifier('unknown@example.com');
      expect(err3).toBeNull();
      expect(res3?.flow).toBe('REGISTER');
      expect(res3?.identifier_type).toBe('email');

      // 4. Phone lookup with existing account -> PASSWORD flow
      const [res4, err4] = await lookupIdentifier('+919876543210');
      expect(err4).toBeNull();
      expect(res4?.flow).toBe('OTP');
      expect(res4?.identifier_type).toBe('phone');
    } finally {
      prisma.user.findUnique = origFindUnique;
      prisma.user.findFirst = origFindFirst;
    }
  });
});

