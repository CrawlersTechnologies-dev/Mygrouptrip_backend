import { redisManager } from '../utils/redisManager.js';
import { randomInt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authGuard, requireUser, clearAuthCookie, setAuthCookie } from '../middleware/auth.js';
import { prisma } from '../shared/database/prisma.client.js';
import { revokeAllUserSessions } from '../modules/auth/session-revocation.service.js';
import { httpError } from '../utils/httpError.js';
import { sendSecurityOtpEmail } from '../services/emailService.js';
import { rateLimit } from '../utils/rateLimit.js';
import { signAccessToken } from '../utils/jwt.js';
import { hashSessionToken } from '../utils/sessionToken.js';
import { stripUser } from '../services/authService.js';
import { z } from 'zod';

// B23: security OTPs live in Redis (shared by every API instance, survives restarts).
// Without REDIS_URL, redisManager falls back to its in-process cache as before.
type StoredOtp = { code: string; expiresAt: number; failedAttempts: number };
const OTP_TTL_SECONDS = 10 * 60;
const MAX_OTP_FAILED_ATTEMPTS = 5;
const otpRedisKey = (key: string) => `secotp:${key}`;

const securityOtpStore = {
  async set(key: string, code: string): Promise<void> {
    const value: StoredOtp = { code, expiresAt: Date.now() + OTP_TTL_SECONDS * 1000, failedAttempts: 0 };
    await redisManager.set(otpRedisKey(key), JSON.stringify(value), OTP_TTL_SECONDS);
  },
  async get(key: string): Promise<StoredOtp | null> {
    let raw: string | null;
    try {
      raw = await redisManager.getStrict(otpRedisKey(key));
    } catch {
      throw httpError(503, 'Verification is temporarily unavailable. Please try again in a minute.');
    }
    if (!raw) return null;
    try { return JSON.parse(raw) as StoredOtp; } catch { return null; }
  },
  async update(key: string, value: StoredOtp): Promise<void> {
    const ttl = Math.max(1, Math.ceil((value.expiresAt - Date.now()) / 1000));
    await redisManager.set(otpRedisKey(key), JSON.stringify(value), ttl);
  },
  async delete(key: string): Promise<void> {
    await redisManager.del(otpRedisKey(key));
  },
};

function generateOtp(): string {
  return String(randomInt(100000, 1000000));
}

/**
 * Throws unless `otp` matches the live code stored under `key`. Does not consume the code;
 * callers delete it once the protected action succeeds. A code is discarded when it expires
 * or after MAX_OTP_FAILED_ATTEMPTS wrong guesses.
 */
async function verifySecurityOtp(key: string, otp: string): Promise<void> {
  const stored = await securityOtpStore.get(key);
  if (!stored) {
    throw httpError(400, 'Invalid or expired OTP code');
  }
  if (Date.now() > stored.expiresAt) {
    await securityOtpStore.delete(key);
    throw httpError(400, 'OTP code has expired. Please request a new code.');
  }

  const expected = Buffer.from(stored.code);
  const received = Buffer.from(otp);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    stored.failedAttempts += 1;
    if (stored.failedAttempts >= MAX_OTP_FAILED_ATTEMPTS) {
      await securityOtpStore.delete(key);
    } else {
      await securityOtpStore.update(key, stored);
    }
    throw httpError(400, 'Invalid or expired OTP code');
  }
}

const DeleteConfirmSchema = z.object({
  confirmation_text: z.string(),
  otp: z.string().length(6, 'OTP must be 6 digits'),
});

const OtpOnlySchema = z.object({
  otp: z.string().length(6, 'OTP must be 6 digits'),
});

const BankDeactivateSchema = OtpOnlySchema;

/**
 * Account Security & Removal Lifecycle Routes
 */
export default async function accountRoutes(app: FastifyInstance): Promise<void> {
  // ---------------------------------------------------------------------------
  // 1. Account Deletion OTP Request
  // ---------------------------------------------------------------------------
  app.post('/delete/request-otp', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    await rateLimit(`del_otp:${user.user_id}`, 5, 300, request);

    const fullUser = await prisma.user.findUnique({ where: { user_id: user.user_id } });
    if (!fullUser) throw httpError(404, 'User account not found');

    const otp = generateOtp();
    await securityOtpStore.set(`delete:${user.user_id}`, otp);

    if (!fullUser.email) {
      throw httpError(400, 'A registered email address is required to receive verification OTP.');
    }

    await sendSecurityOtpEmail(fullUser.email, otp, 'Permanent Account Deletion');
    return { ok: true, message: 'Account deletion OTP sent to your registered email address.' };
  });

  // ---------------------------------------------------------------------------
  // 1. Account Deactivation & 30-Day Recovery System
  // ---------------------------------------------------------------------------
  const handleDeactivate = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(request);
    const uid = user.user_id;
    const body = (request.body || {}) as { reason?: string; confirmation?: boolean };

    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';

    const fullUser = await prisma.user.findUnique({ where: { user_id: uid } });
    if (!fullUser) throw httpError(404, 'User account not found');

    if (fullUser.account_status === 'DELETED') {
      throw httpError(400, 'This account has already been permanently deleted.');
    }

    // Prevent duplicate active deletion requests
    const existingReq = await prisma.accountDeletionRequest.findFirst({
      where: { user_id: uid, status: 'pending' },
    });
    if (existingReq) {
      return {
        success: true,
        status: 'PENDING_DELETION',
        recovery_until: existingReq.scheduled_for.toISOString(),
        message: 'Account deactivation is already pending.',
      };
    }

    const now = new Date();
    const scheduledFor = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000); // +30 days

    await prisma.$transaction(async (tx) => {
      // 1. Create AccountDeletionRequest audit record
      await tx.accountDeletionRequest.create({
        data: {
          user_id: uid,
          reason,
          status: 'pending',
          requested_at: now,
          scheduled_for: scheduledFor,
        },
      });

      // 2. Update User account status to PENDING_DELETION
      await tx.user.update({
        where: { user_id: uid },
        data: {
          account_status: 'PENDING_DELETION',
          deletion_requested_at: now,
          deletion_scheduled_at: scheduledFor,
          deletion_reason: reason,
          deactivated_at: now,
        },
      });

      // 3. Invalidate active sessions
      await tx.userSession.deleteMany({ where: { user_id: uid } });
    });

    clearAuthCookie(reply);
    return {
      success: true,
      status: 'PENDING_DELETION',
      recovery_until: scheduledFor.toISOString(),
      message: 'Account has been deactivated. You have 30 days to recover it.',
    };
  };

  app.post('/deactivate', { preHandler: authGuard }, handleDeactivate);
  app.post('/users/me/deactivate', { preHandler: authGuard }, handleDeactivate);
  app.post('/delete/confirm', { preHandler: authGuard }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(request);
    const body = DeleteConfirmSchema.parse(request.body);
    const otpKey = `delete:${user.user_id}`;
    await verifySecurityOtp(otpKey, body.otp);

    const result = await handleDeactivate(request, reply);
    await securityOtpStore.delete(otpKey);
    return result;
  });

  // ---------------------------------------------------------------------------
  // 2. Account Recovery (/cancel-deletion)
  // ---------------------------------------------------------------------------
  const handleCancelDeletion = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(request);
    const uid = user.user_id;

    const fullUser = await prisma.user.findUnique({ where: { user_id: uid } });
    if (!fullUser) throw httpError(404, 'User account not found');

    if (fullUser.account_status === 'DELETED') {
      throw httpError(400, 'This account has been permanently deleted and cannot be recovered.');
    }

    if (fullUser.account_status === 'ACTIVE') {
      const token = signAccessToken(fullUser.user_id, fullUser.email || '');
      setAuthCookie(reply, token);
      return {
        success: true,
        status: 'ACTIVE',
        message: 'Account is already active.',
        token,
        user: stripUser(fullUser),
      };
    }

    if (fullUser.deletion_scheduled_at && fullUser.deletion_scheduled_at.getTime() <= Date.now()) {
      throw httpError(400, 'The 30-day recovery deadline for this account has passed.');
    }

    const now = new Date();
    const token = signAccessToken(fullUser.user_id, fullUser.email || '');

    const updatedUser = await prisma.$transaction(async (tx) => {
      // 1. Mark active deletion requests as cancelled
      await tx.accountDeletionRequest.updateMany({
        where: { user_id: uid, status: 'pending' },
        data: {
          status: 'cancelled',
          cancelled_at: now,
          cancelled_by: uid,
        },
      });

      // 2. Restore user account status to ACTIVE
      const res = await tx.user.update({
        where: { user_id: uid },
        data: {
          account_status: 'ACTIVE',
          deletion_requested_at: null,
          deletion_scheduled_at: null,
          deletion_reason: null,
          deactivated_at: null,
        },
      });

      // 3. Create a fresh active UserSession (token stored hashed — see utils/sessionToken.ts)
      await tx.userSession.create({
        data: {
          session_token: hashSessionToken(token),
          user_id: uid,
          expires_at: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
        },
      });

      return res;
    });

    setAuthCookie(reply, token);

    return {
      success: true,
      status: 'ACTIVE',
      message: 'Your account has been restored successfully.',
      token,
      user: stripUser(updatedUser),
    };
  };

  app.post('/cancel-deletion', { preHandler: authGuard }, handleCancelDeletion);
  app.post('/users/me/cancel-deletion', { preHandler: authGuard }, handleCancelDeletion);

  // ---------------------------------------------------------------------------
  // 3. Account Lifecycle Status (/account-status)
  // ---------------------------------------------------------------------------
  const handleAccountStatus = async (request: FastifyRequest) => {
    const user = requireUser(request);
    const fullUser = await prisma.user.findUnique({ where: { user_id: user.user_id } });
    if (!fullUser) throw httpError(404, 'User account not found');

    const scheduled = fullUser.deletion_scheduled_at;
    const daysRemaining = scheduled
      ? Math.max(0, Math.ceil((scheduled.getTime() - Date.now()) / (1000 * 60 * 60 * 24)))
      : 0;

    return {
      user_id: fullUser.user_id,
      email: fullUser.email,
      name: fullUser.name,
      account_status: fullUser.account_status,
      deletion_requested_at: fullUser.deletion_requested_at?.toISOString() || null,
      deletion_scheduled_at: fullUser.deletion_scheduled_at?.toISOString() || null,
      days_remaining: daysRemaining,
    };
  };

  app.get('/account-status', { preHandler: authGuard }, handleAccountStatus);
  app.get('/users/me/account-status', { preHandler: authGuard }, handleAccountStatus);

  // ---------------------------------------------------------------------------
  // 3. Bank Account Removal OTP Request
  // ---------------------------------------------------------------------------
  app.post('/bank-account/request-otp', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    await rateLimit(`bank_otp:${user.user_id}`, 5, 300, request);

    const fullUser = await prisma.user.findUnique({ where: { user_id: user.user_id } });
    if (!fullUser) throw httpError(404, 'User account not found');

    const otp = generateOtp();
    await securityOtpStore.set(`bank_delete:${user.user_id}`, otp);

    if (!fullUser.email) {
      throw httpError(400, 'A registered email address is required to receive verification OTP.');
    }

    await sendSecurityOtpEmail(fullUser.email, otp, 'Remove Payout Bank Account');
    return { ok: true, message: 'Bank removal OTP sent to your registered email address.' };
  });

  // ---------------------------------------------------------------------------
  // 4. Bank Account Deactivation & Settlement Check
  // ---------------------------------------------------------------------------
  app.post('/bank-account/deactivate', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const body = BankDeactivateSchema.parse(request.body);

    await verifySecurityOtp(`bank_delete:${user.user_id}`, body.otp);

    // Check pending settlement status before deactivating bank account
    const pendingBookingsCount = await prisma.eventBooking.count({
      where: {
        event: { host_id: user.user_id },
        payment_status: 'COMPLETED',
        status: 'CONFIRMED',
        checked_in: false, // Active un-settled tickets
      },
    });

    if (pendingBookingsCount > 0) {
      throw httpError(
        400,
        `Cannot deactivate bank account. You have ${pendingBookingsCount} active event bookings awaiting settlement. Please complete event payouts first.`,
      );
    }

    // Clear used OTP
    await securityOtpStore.delete(`bank_delete:${user.user_id}`);

    const { accountId } = (request.body || {}) as { accountId?: string };

    // Deactivate & mark status = "removed" in HostBankAccount table
    if (accountId) {
      await prisma.hostBankAccount.updateMany({
        where: { account_id: accountId, user_id: user.user_id },
        data: {
          verification_status: 'failed',
          rejection_reason: 'Removed by host',
          is_primary: false,
        },
      });
    } else {
      await prisma.hostBankAccount.updateMany({
        where: { user_id: user.user_id },
        data: {
          verification_status: 'failed',
          rejection_reason: 'Removed by host',
          is_primary: false,
        },
      });
    }

    // Update host bank account status
    await prisma.hostBankAccount.updateMany({
      where: { user_id: user.user_id },
      data: {
        verification_status: 'failed',
        rejection_reason: 'Bank account deactivated by host',
      },
    });

    return { ok: true, message: 'Payout bank account deactivated and removed successfully.' };
  });

  // Legacy endpoint kept for older clients. It used to hard-delete the user,
  // every trip they led (other members' chat/expenses/photos) and — through
  // cascades — their bookings and payment records (bug B16). It now follows the
  // same path as /delete/confirm: the account is deactivated and scheduled for
  // anonymisation after the 30-day recovery window, keeping financial records.
  app.delete('', { preHandler: authGuard }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(request);
    const body = OtpOnlySchema.parse(request.body ?? {});
    const otpKey = `delete:${user.user_id}`;
    await verifySecurityOtp(otpKey, body.otp);

    const result = await handleDeactivate(request, reply);
    await securityOtpStore.delete(otpKey);
    await revokeAllUserSessions(user.user_id);
    return result;
  });
}
