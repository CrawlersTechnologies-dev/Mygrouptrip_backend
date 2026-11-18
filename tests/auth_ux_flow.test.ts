import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { hashPassword } from '../src/utils/password.js';

describe('Final MyGroupTrip Authentication UX Flow Tests', () => {
  let app: any;

  beforeEach(async () => {
    app = await buildApp();
  });

  // --------------------------------------------------------------------------
  // 1. LOOKUP ROUTING (Single Entry: Continue with email or mobile)
  // --------------------------------------------------------------------------
  describe('Account Lookup Routing (/api/auth/lookup)', () => {
    it('routes regular email account to OTP flow with masked identifier', async () => {
      const origFindUnique = prisma.user.findUnique;
      prisma.user.findUnique = (async ({ where }: any) => {
        if (where?.email === 'operator@mygrouptrip.in') {
          return {
            user_id: 'usr_existing_1',
            password_hash: await hashPassword('SecurePass123'),
            account_status: 'ACTIVE',
          };
        }
        return null;
      }) as any;

      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/lookup',
          payload: { identifier: 'operator@mygrouptrip.in' },
        });

        expect(response.statusCode).toBe(200);
        const data = JSON.parse(response.body);
        expect(data.flow).toBe('OTP');
        expect(data.identifier_type).toBe('email');
        expect(data.masked_identifier).toBe('o*****r@mygrouptrip.in');
        // Critical: no enumeration data leaked
        expect(data).not.toHaveProperty('user_id');
        expect(data).not.toHaveProperty('password_hash');
      } finally {
        prisma.user.findUnique = origFindUnique;
      }
    });

    it('routes existing phone account to OTP flow with masked identifier', async () => {
      const origFindFirst = prisma.user.findFirst;
      prisma.user.findFirst = (async () => {
        return {
          user_id: 'usr_existing_phone',
          password_hash: await hashPassword('SecretMobile123'),
          account_status: 'ACTIVE',
        };
      }) as any;

      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/lookup',
          payload: { identifier: '+919876543210' },
        });

        expect(response.statusCode).toBe(200);
        const data = JSON.parse(response.body);
        expect(data.flow).toBe('OTP');
        expect(data.identifier_type).toBe('phone');
        expect(data.masked_identifier).toContain('••••• ••10');
      } finally {
        prisma.user.findFirst = origFindFirst;
      }
    });

    it('routes non-existent account to REGISTER flow for new account creation', async () => {
      const origFindUnique = prisma.user.findUnique;
      const origFindFirst = prisma.user.findFirst;
      prisma.user.findUnique = (async () => null) as any;
      prisma.user.findFirst = (async () => null) as any;

      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/lookup',
          payload: { identifier: 'newuser@example.com' },
        });

        expect(response.statusCode).toBe(200);
        const data = JSON.parse(response.body);
        expect(data.flow).toBe('REGISTER');
        expect(data.identifier_type).toBe('email');
        expect(data.masked_identifier).toBe('n*****r@example.com');
      } finally {
        prisma.user.findUnique = origFindUnique;
        prisma.user.findFirst = origFindFirst;
      }
    });
  });

  // --------------------------------------------------------------------------
  // 2. EXISTING ACCOUNT: PASSWORD-ONLY PATH (/api/auth/login)
  // --------------------------------------------------------------------------
  describe('Existing Account Password-Only Login (/api/auth/login)', () => {
    it('successfully signs in existing user with correct password', async () => {
      const origFindUnique = prisma.user.findUnique;
      const hashedPassword = await hashPassword('CorrectPassword123');

      prisma.user.findUnique = (async ({ where }: any) => {
        if (where?.email === 'test.traveler@mygrouptrip.in') {
          return {
            user_id: 'usr_partner_login',
            email: 'test.traveler@mygrouptrip.in',
            name: 'Partner User',
            role: 'user',
            password_hash: hashedPassword,
            account_status: 'ACTIVE',
            created_at: new Date(),
            host_profile: null,
          };
        }
        return null;
      }) as any;

      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: {
            identifier: 'test.traveler@mygrouptrip.in',
            password: 'CorrectPassword123',
          },
        });

        expect(response.statusCode).toBe(200);
        const data = JSON.parse(response.body);
        expect(data.token).toBeDefined();
        expect(data.user.email).toBe('test.traveler@mygrouptrip.in');
        expect(data.user.name).toBe('Partner User');
        // Secrets must not be exposed
        expect(data.user).not.toHaveProperty('password_hash');
      } finally {
        prisma.user.findUnique = origFindUnique;
      }
    });

    it('rejects login with incorrect password and returns 401', async () => {
      const origFindUnique = prisma.user.findUnique;
      const hashedPassword = await hashPassword('CorrectPassword123');

      prisma.user.findUnique = (async () => {
        return {
          user_id: 'usr_partner_wrong_pw',
          email: 'test.traveler@mygrouptrip.in',
          password_hash: hashedPassword,
          account_status: 'ACTIVE',
        };
      }) as any;

      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: {
            identifier: 'test.traveler@mygrouptrip.in',
            password: 'WrongPassword999',
          },
        });

        expect(response.statusCode).toBe(401);
      } finally {
        prisma.user.findUnique = origFindUnique;
      }
    });
  });

  // --------------------------------------------------------------------------
  // 3. NEW ACCOUNT: OTP VERIFICATION & PASSWORD CREATION
  // --------------------------------------------------------------------------
  describe('New Account Creation Path (Send OTP -> Verify -> Create Password)', () => {
    it('dispatches OTP for new phone/email via /api/auth/otp/send', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/otp/send',
        payload: { phone: '+919876543210' },
      });

      expect(response.statusCode).toBe(200);
      const data = JSON.parse(response.body);
      expect(data.success).toBe(true);
      expect(data.reqId).toBeDefined();
    });

    it('verifies 6-digit code for new account registration', async () => {
      const origFindUnique = prisma.user.findUnique;
      const origCreate = prisma.user.create;
      const origPendingDeleteMany = prisma.pendingRegistration?.deleteMany;
      const origPendingCreate = prisma.pendingRegistration?.create;

      prisma.user.findUnique = (async () => null) as any;
      prisma.user.create = (async () => ({
        user_id: 'usr_new_phone_prov',
        phone: '+919876543210',
        name: 'Traveler',
        created_at: new Date(),
        phone_verified_at: new Date(),
      })) as any;

      prisma.pendingRegistration = (prisma.pendingRegistration || {}) as any;
      prisma.pendingRegistration.deleteMany = (async () => ({ count: 0 })) as any;
      prisma.pendingRegistration.create = (async ({ data }: any) => ({
        id: 'pend_1',
        phone: '+919876543210',
        otp_verified: true,
        registration_token: 'valid_token_123',
        ...data,
      })) as any;

      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/otp/verify',
          payload: {
            phone: '+919876543210',
            code: '000000',
          },
        });

        expect(response.statusCode).toBe(200);
        const data = JSON.parse(response.body);
        expect(data.success).toBe(true);
      } finally {
        prisma.user.findUnique = origFindUnique;
        prisma.user.create = origCreate;
        if (origPendingDeleteMany) prisma.pendingRegistration.deleteMany = origPendingDeleteMany;
        if (origPendingCreate) prisma.pendingRegistration.create = origPendingCreate;
      }
    });

    it('rejects password-only traveler account creation via /api/auth/register', async () => {
      const origFindUnique = prisma.user.findUnique;
      const origTransaction = prisma.$transaction;

      prisma.user.findUnique = (async () => null) as any;
      prisma.$transaction = (async (fn: any) => {
        const fakeTx = {
          user: {
            create: async () => ({
              user_id: 'usr_new_101',
              email: 'newuser101@example.com',
              name: 'New Traveler',
              role: 'user',
              created_at: new Date(),
            }),
          },
        };
        return fn(fakeTx);
      }) as any;

      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          payload: {
            email: 'newuser101@example.com',
            password: 'NewUserSecret123',
            name: 'New Traveler',
          },
        });

        expect(response.statusCode).toBe(400);
        const data = JSON.parse(response.body);
        expect(data.token).toBeUndefined();
        expect(data.detail).toMatch(/OTP verification proof/i);
      } finally {
        prisma.user.findUnique = origFindUnique;
        prisma.$transaction = origTransaction;
      }
    });
  });

  // --------------------------------------------------------------------------
  // 4. FORGOT PASSWORD RECOVERY (OTP Recovery -> New Password)
  // --------------------------------------------------------------------------
  describe('Forgot Password Recovery Flow (/forgot-password -> /verify-otp -> /reset-password)', () => {
    it('executes end-to-end recovery: request OTP -> verify 6-digit code -> set new password', async () => {
      const origFindUnique = prisma.user.findUnique;
      const origFindFirstUser = prisma.user.findFirst;
      const origDeleteMany = prisma.passwordResetOtp.deleteMany;
      const origCreateOtp = prisma.passwordResetOtp.create;
      const origFindFirstOtp = prisma.passwordResetOtp.findFirst;
      const origUpdateOtp = prisma.passwordResetOtp.update;
      const origCreateToken = prisma.passwordResetToken.create;
      const origFindFirstToken = prisma.passwordResetToken.findFirst;
      const origTransaction = prisma.$transaction;

      const mockUser = {
        user_id: 'usr_forgot_recovery',
        role: 'HOST',
        email: 'recovery@example.com',
        account_status: 'ACTIVE',
      };
      prisma.user.findUnique = (async () => mockUser) as any;
      prisma.user.findFirst = (async () => mockUser) as any;
      prisma.passwordResetOtp.deleteMany = (async () => ({})) as any;
      prisma.passwordResetOtp.create = (async () => ({})) as any;

      // 1. Forgot password request
      const forgotRes = await app.inject({
        method: 'POST',
        url: '/api/auth/forgot-password',
        payload: { identifier: 'recovery@example.com' },
      });
      expect(forgotRes.statusCode).toBe(200);

      // 2. Verify 6-digit recovery OTP
      prisma.passwordResetOtp.findFirst = (async () => ({
        id: 'otp_rec_1',
        user_id: 'usr_forgot_recovery',
        role: 'HOST',
        email: 'recovery@example.com',
        otp: '123456',
        expires_at: new Date(Date.now() + 600000),
      })) as any;
      prisma.passwordResetOtp.update = (async () => ({})) as any;
      prisma.passwordResetToken.create = (async () => ({})) as any;

      const verifyRes = await app.inject({
        method: 'POST',
        url: '/api/auth/verify-otp',
        payload: {
          identifier: 'recovery@example.com',
          otp: '123456',
        },
      });
      expect(verifyRes.statusCode).toBe(200);
      const verifyData = JSON.parse(verifyRes.body);
      expect(verifyData.ok).toBe(true);
      expect(verifyData.reset_token).toBeDefined();

      // 3. Reset password with generated token
      prisma.passwordResetToken.findFirst = (async () => ({
        id: 'tok_1',
        token: verifyData.reset_token,
        user_id: 'usr_forgot_recovery',
        expires_at: new Date(Date.now() + 600000),
        used: false,
      })) as any;
      prisma.$transaction = (async () => [{}, {}, {}]) as any;

      const resetRes = await app.inject({
        method: 'POST',
        url: '/api/auth/reset-password',
        payload: {
          token: verifyData.reset_token,
          password: 'BrandNewPassword123',
        },
      });
      expect(resetRes.statusCode).toBe(200);
      const resetData = JSON.parse(resetRes.body);
      expect(resetData.ok).toBe(true);

      // Restore prisma mocks
      prisma.user.findUnique = origFindUnique;
      prisma.user.findFirst = origFindFirstUser;
      prisma.passwordResetOtp.deleteMany = origDeleteMany;
      prisma.passwordResetOtp.create = origCreateOtp;
      prisma.passwordResetOtp.findFirst = origFindFirstOtp;
      prisma.passwordResetOtp.update = origUpdateOtp;
      prisma.passwordResetToken.create = origCreateToken;
      prisma.passwordResetToken.findFirst = origFindFirstToken;
      prisma.$transaction = origTransaction;
    });
  });
});
