import { v4 as uuid } from 'uuid';
import { prisma } from '../../shared/database/prisma.client.js';
import { env } from '../../config/env.js';
import { httpError } from '../../utils/httpError.js';
import { signAccessToken } from '../../utils/jwt.js';
import { Msg91Service } from '../../services/msg91.service.js';
import {
  verifyGoogleIdToken,
  resolveGoogleIdentityCore,
  linkGoogleAccount as linkGoogleAccountCore,
  type ExplicitLinkGoogleParams,
  type GoogleResolutionResult,
  verifyAppleIdToken,
  resolveAppleIdentityCore,
  linkAppleAccount as linkAppleAccountCore,
  type ExplicitLinkAppleParams,
  type AppleResolutionResult,
} from './auth.service.js';
import { isOperableHostStatus } from '../../utils/roles.js';

export {
  verifyGoogleIdToken,
  resolveGoogleIdentityCore,
  type ExplicitLinkGoogleParams,
  type GoogleResolutionResult,
  verifyAppleIdToken,
  resolveAppleIdentityCore,
  type ExplicitLinkAppleParams,
  type AppleResolutionResult,
};

import bcrypt from 'bcryptjs';

export interface PhoneResolutionResult {
  user: any;
  token: string | null;
  is_new_user: boolean;
  profile_complete: boolean;
  registration_token?: string;
}

export interface ProfileCompletionResult {
  conflict: boolean;
  user?: any;
  token?: string;
  existing_email?: string | null;
  has_google?: boolean;
  has_password?: boolean;
  first_completion?: boolean;
}

export class IdentityService {
  /**
   * Resolves identity from a verified phone number.
   * If phone exists and is complete: issues full session.
   * If phone does not exist: issues short-lived server-tracked registration proof.
   * No usable access session for a not-yet-created user.
   * Does NOT prematurely insert into User table.
   */
  static async resolvePhoneIdentity(phone: string): Promise<PhoneResolutionResult> {
    const e164Phone = Msg91Service.normalizePhone(phone).e164Phone;

    const existingUser = await prisma.user.findUnique({
      where: { phone: e164Phone },
      include: {
        host_profile: {
          select: { host_id: true, status: true },
        },
        business_memberships: {
          where: { status: 'ACTIVE' },
          select: {
            host: {
              select: { host_id: true, status: true },
            },
          },
        },
      },
    });

    if (existingUser) {
      const isDirectHostApproved =
        isOperableHostStatus(existingUser.host_profile?.status);
      const isMemberHostApproved = Boolean(
        existingUser.business_memberships?.some(
          (m) => isOperableHostStatus(m?.host?.status)
        )
      );
      const isApprovedHost = isDirectHostApproved || isMemberHostApproved;

      // Email is optional for phone signups, so it cannot be a completeness requirement.
      const hasName = Boolean(existingUser.name && existingUser.name.trim().length > 0);
      const isComplete = Boolean(
        hasName ||
        existingUser.profile_completed_at ||
        isApprovedHost
      );

      // If user profile is not complete, do not treat as a completed login.
      // Mint single-use registration proof token so they can safely complete registration.
      let registrationToken: string | undefined;
      if (!isComplete) {
        try {
          const crypto = await import('node:crypto');
          registrationToken = `reg_${crypto.randomBytes(32).toString('base64url')}`;
          const tokenExpiry = new Date(Date.now() + 15 * 60 * 1000);
          await prisma.pendingRegistration.deleteMany({
            where: { phone: e164Phone, consumed: false },
          }).catch(() => { });
          await prisma.pendingRegistration.create({
            data: {
              phone: e164Phone,
              otp_verified: true,
              registration_token: registrationToken,
              token_expires_at: tokenExpiry,
              consumed: false,
            },
          }).catch(() => { });
        } catch { /* best-effort: tolerate failure */ }

        return {
          user: existingUser,
          token: null,
          registration_token: registrationToken,
          is_new_user: false,
          profile_complete: false,
        };
      }

      // Record login timestamp for completed accounts & backfill profile_completed_at if missing
      const updateData: { last_login_at: Date; profile_completed_at?: Date } = {
        last_login_at: new Date(),
      };
      if (hasName && !existingUser.profile_completed_at) {
        updateData.profile_completed_at = new Date();
      }
      await prisma.user.update({
        where: { user_id: existingUser.user_id },
        data: updateData,
      }).catch(() => { });

      const token = signAccessToken(
        existingUser.user_id,
        existingUser.email || '',
        'FULL_SESSION'
      );

      return {
        user: existingUser,
        token,
        is_new_user: false,
        profile_complete: true,
      };
    }

    // Phone is new:
    // Generate server-tracked, single-use registration proof token (15-min TTL)
    // Invalidate any previous unconsumed pending registration for this phone (supports interrupted registration safely)
    const crypto = await import('node:crypto');
    const registrationToken = `reg_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenExpiry = new Date(Date.now() + 15 * 60 * 1000);

    await prisma.pendingRegistration.deleteMany({
      where: { phone: e164Phone, consumed: false },
    }).catch(() => { });

    await prisma.pendingRegistration.create({
      data: {
        phone: e164Phone,
        otp_verified: true,
        registration_token: registrationToken,
        token_expires_at: tokenExpiry,
        consumed: false,
      },
    });

    // Invariant: No usable access session for a not-yet-created user.
    return {
      user: null,
      token: null,
      registration_token: registrationToken,
      is_new_user: true,
      profile_complete: false,
    };
  }

  /**
   * Completes user profile (State 3).
   * Enforces Zero-Silent-Merge: If email belongs to another account, returns conflict details
   * rather than automatically merging or taking over the account.
   */
  static async completeProfile(
    userId: string,
    data: { name: string; email?: string | null; emailToken?: string | null; gender?: string | null; password?: string | null }
  ): Promise<ProfileCompletionResult> {
    const cleanName = (data.name || '').trim();
    const rawEmail = (data.email || '').trim().toLowerCase();
    const cleanEmail = rawEmail.length > 0 ? rawEmail : null;

    if (cleanName.length < 2) {
      throw httpError(400, 'Full name must be at least 2 characters long.');
    }

    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw httpError(400, 'Please enter a valid email address.');
    }

    // Fetch the current provisional user created during phone verification
    const currentUser = await prisma.user.findUnique({
      where: { user_id: userId },
    });

    if (!currentUser) {
      throw httpError(404, 'User session not found.');
    }

    // Finishing sign-up only. A completed account must not have its email or password replaced
    // here, where no current password or verification is asked for.
    if (currentUser.profile_completed_at) {
      throw httpError(409, 'Your profile is already complete.');
    }

    // If an email was provided, check if an existing account already has this email
    if (cleanEmail) {
      const existingByEmail = await prisma.user.findFirst({
        where: {
          email: { equals: cleanEmail, mode: 'insensitive' },
          user_id: { not: userId },
        },
      });

      if (existingByEmail) {
        return {
          conflict: true,
          existing_email: existingByEmail.email,
          has_google: Boolean(existingByEmail.google_sub),
          has_password: Boolean(existingByEmail.password_hash),
        };
      }
    }

    let passwordHash: string | undefined = undefined;
    if (data.password && data.password.trim()) {
      if (data.password.trim().length < 5) {
        throw httpError(400, 'Password must be at least 5 characters long.');
      }
      passwordHash = await bcrypt.hash(data.password.trim(), 12);
    }

    // A new email must be proven with the single-use token from the email code step;
    // an unproven address could be registered in advance and later claimed by its owner's Google sign-in.
    const isNewEmail = Boolean(cleanEmail && cleanEmail !== (currentUser.email || '').toLowerCase());
    if (isNewEmail) {
      const consumed = data.emailToken
        ? await prisma.pendingRegistration.updateMany({
          where: {
            registration_token: data.emailToken,
            email: cleanEmail,
            consumed: false,
            otp_verified: true,
            token_expires_at: { gt: new Date() },
          },
          data: { consumed: true },
        })
        : { count: 0 };
      if (consumed.count !== 1) {
        throw httpError(400, 'Verify your email address with the code we sent, or leave it empty.');
      }
    }

    const updatedUser = await prisma.user.update({
      where: { user_id: userId },
      data: {
        name: cleanName,
        ...(isNewEmail ? { email: cleanEmail, email_verified: true } : {}),
        ...(data.gender?.trim() ? { gender: data.gender.trim() } : {}),
        ...(passwordHash ? { password_hash: passwordHash } : {}),
        profile_completed_at: new Date(),
        last_login_at: new Date(),
      },
    });

    const fullToken = signAccessToken(updatedUser.user_id, updatedUser.email || '', 'FULL_SESSION');
    return {
      conflict: false,
      user: updatedUser,
      token: fullToken,
      first_completion: !currentUser.profile_completed_at,
    };
  }

  /**
   * Securely links a verified phone to an existing account after explicit authentication (State 4).
   */
  static async linkVerifiedPhone(
    existingUserId: string,
    phone: string,
    provisionalUserId?: string
  ): Promise<{ user: any; token: string }> {
    const e164Phone = Msg91Service.normalizePhone(phone).e164Phone;

    // Verify phone is not bound to another fully completed user
    const phoneOwner = await prisma.user.findUnique({
      where: { phone: e164Phone },
    });

    if (phoneOwner && phoneOwner.user_id !== existingUserId && phoneOwner.user_id !== provisionalUserId) {
      const isDisposableStub =
        !phoneOwner.name &&
        !phoneOwner.email &&
        !phoneOwner.password_hash &&
        !phoneOwner.google_sub &&
        phoneOwner.role === 'user' &&
        !phoneOwner.profile_completed_at &&
        !phoneOwner.phone_verified_at;

      if (!isDisposableStub) {
        throw httpError(409, 'This mobile number is already linked to another MyGroupTrip account.');
      }

      await prisma.user.delete({ where: { user_id: phoneOwner.user_id } }).catch(() => { });
    }

    // Clean up temporary provisional user if one was created during this OTP verification
    if (provisionalUserId && provisionalUserId !== existingUserId) {
      await prisma.user.delete({ where: { user_id: provisionalUserId } }).catch(() => { });
    }

    // Attach phone and verification stamp to the target account
    const linkedUser = await prisma.user.update({
      where: { user_id: existingUserId },
      data: {
        phone: e164Phone,
        phone_verified_at: new Date(),
      },
    });

    const token = signAccessToken(linkedUser.user_id, linkedUser.email || '', 'FULL_SESSION');
    return { user: linkedUser, token };
  }

  /**
   * Google Sign-In Identity Resolution using immutable `sub`.
   * Unifies resolution rules with auth.service.ts:
   * - Resolves returning users by immutable google_sub.
   * - Rejects conflicting subjects (409).
   * - Auto-links an existing account matching the verified Google email (sign-in succeeds).
   * - Creates fresh user only when neither google_sub nor email exists.
   */
  static async resolveGoogleIdentity(credential: string): Promise<GoogleResolutionResult> {
    const payload = await verifyGoogleIdToken(credential);
    return resolveGoogleIdentityCore(payload);
  }

  /**
   * Explicit authenticated linking for Google accounts with ownership proof.
   */
  static async linkGoogleAccount(params: ExplicitLinkGoogleParams) {
    const [result, err, statusCode] = await linkGoogleAccountCore(params);
    if (err || !result) throw httpError(statusCode || 400, err ?? 'Failed to link Google account.');
    return result;
  }

  /**
   * Apple Sign-In Identity Resolution using immutable `sub`.
   */
  static async resolveAppleIdentity(
    credential: string,
    extra?: { name?: string; email?: string }
  ): Promise<AppleResolutionResult> {
    const payload = await verifyAppleIdToken(credential, extra);
    return resolveAppleIdentityCore(payload);
  }

  /**
   * Explicit authenticated linking for Apple accounts with ownership proof.
   */
  static async linkAppleAccount(params: ExplicitLinkAppleParams) {
    const [result, err, statusCode] = await linkAppleAccountCore(params);
    if (err || !result) throw httpError(statusCode || 400, err ?? 'Failed to link Apple account.');
    return result;
  }
}
