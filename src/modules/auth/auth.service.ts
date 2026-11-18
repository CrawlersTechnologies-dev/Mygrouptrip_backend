import { OAuth2Client } from 'google-auth-library';
import { request as httpRequest } from 'undici';
import { prisma } from '../../shared/database/prisma.client.js';
import { env } from '../../config/env.js';
import { hashPassword, verifyPassword } from '../../utils/password.js';
import { signAccessToken, verifyAccessToken } from '../../utils/jwt.js';
import { hashSessionToken } from '../../utils/sessionToken.js';
import { inferBrand, normalizeBrand, splitOsModel } from '../../utils/deviceLabel.js';
import { genUserId } from '../../utils/ids.js';
import { runBackground } from '../../utils/background.js';
import { logger } from '../../utils/logger.js';
import { sendOtpEmail, sendWelcomeEmail, sendVerificationOtpEmail, isConfigured as emailIsConfigured } from '../../services/emailService.js';
import { AgencyEmailService } from '../agency/agency-email.service.js';
import { Msg91Service } from '../../services/msg91.service.js';
import { redisManager } from '../../utils/redisManager.js';
import { ACCOUNT_TYPES, AccountType, resolveHostClassification } from './auth.constants.js';
import { revokeAllUserSessions, markSessionTracked } from './session-revocation.service.js';

import crypto from 'node:crypto';
import { httpError } from '../../utils/httpError.js';
import { ACCOUNT_STATUSES, USER_ROLES, isAdminRole, isHostRole, isBlockedAccountStatus, normalizeRole, resolveAdminPermissions, resolveAdminRole } from '../../utils/roles.js';
import { validateEmailAddress } from '../../validators/email.validator.js';

export type ServiceResult<T> = [T | null, string | null, number?];

export interface ClientMetadata {
  platform?: string; // 'web' | 'android' | 'ios'
  device_type?: string; // 'desktop' | 'mobile' | 'tablet'
  os?: string; // 'iOS' | 'Android' | 'macOS' | 'Windows' | etc.
  device_model?: string; // e.g. 'Samsung SM-S918B', 'iPhone 15 Pro' (app only)
  device_brand?: string; // phone maker, e.g. 'Samsung', 'Apple' (app only)
  browser?: string; // 'Chrome' | 'Safari' | etc.
  app_version?: string;
  user_agent?: string;
  ip_address?: string;
  session_id?: string;
  anonymous_id?: string;
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
  landing_page?: string;
  referrer?: string;
  first_source?: string;
  first_medium?: string;
  first_campaign?: string;
  first_referrer?: string;
  first_landing_page?: string;
  first_device?: string;
  first_os?: string;
  first_browser?: string;
}

export type LoginMethod = 'google' | 'google_link' | 'password' | 'email_otp' | 'phone_otp' | 'password_reset' | 'apple' | 'apple_link';

export interface LoginInfo {
  method: LoginMethod;
  is_signup?: boolean;
  google_client?: GoogleClientKind | null;
}

const APP_PLATFORMS = new Set(['android', 'ios']);

export function loginClientOf(meta?: ClientMetadata): 'app' | 'web' {
  return APP_PLATFORMS.has(String(meta?.platform ?? '').toLowerCase()) ? 'app' : 'web';
}

export async function recordLoginEvent(userId: string, login: LoginInfo, meta?: ClientMetadata): Promise<void> {
  const { os, model: modelFromOs } = splitOsModel(meta?.os);
  const model = meta?.device_model?.trim() || modelFromOs;
  const brand = normalizeBrand(meta?.device_brand) || inferBrand(model);
  try {
    await prisma.userLoginEvent.create({
      data: {
        user_id: userId,
        method: login.method,
        is_signup: Boolean(login.is_signup),
        client: loginClientOf(meta),
        platform: meta?.platform?.slice(0, 32) || null,
        google_client: login.google_client ?? null,
        device_type: meta?.device_type?.slice(0, 32) || null,
        os: os?.slice(0, 64) || null,
        device_model: model?.slice(0, 80) || null,
        device_brand: brand?.slice(0, 40) || null,
        browser: meta?.browser?.slice(0, 64) || null,
        app_version: meta?.app_version?.slice(0, 32) || null,
      },
    });
  } catch (err) {
    logger.warn({ err, userId, method: login.method }, 'Failed to record login event');
  }
}

export async function recordUserSessionAndAttribution(
  userId: string,
  token: string,
  meta?: ClientMetadata,
  login?: LoginInfo
): Promise<void> {
  if (login) await recordLoginEvent(userId, login, meta);

  const now = new Date();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  try {
    const payload = verifyAccessToken(token);
    const sid = payload?.sid;

    // 1. Create / Update UserSession record
    // Store only a SHA-256 digest of the token, not the token itself, so a DB
    // compromise cannot replay live sessions.
    const storedToken = hashSessionToken(token);
    await prisma.userSession.upsert({
      where: { session_token: storedToken },
      create: {
        session_token: storedToken,
        user_id: userId,
        expires_at: expiresAt,
        created_at: now,
      },
      update: {
        expires_at: expiresAt,
      },
    });

    // Mark session as actively tracked in DB
    await markSessionTracked(token, sid);

    // 2. Record or Update UserAttribution
    const isMobile = meta?.device_type === 'mobile' || meta?.platform === 'android' || meta?.platform === 'ios';
    const source = meta?.source || (isMobile ? 'mobile_app' : 'direct');
    const medium = meta?.medium || (isMobile ? 'app' : 'none');
    const campaign = meta?.campaign || null;
    const term = meta?.term || null;
    const content = meta?.content || null;
    const landing_page = meta?.landing_page || (isMobile ? '/app' : '/');
    const referrer = meta?.referrer || null;

    const firstSource = meta?.first_source || source;
    const firstMedium = meta?.first_medium || medium;
    const firstCampaign = meta?.first_campaign || campaign;
    const firstLandingPage = meta?.first_landing_page || landing_page;
    const firstReferrer = meta?.first_referrer || referrer;

    await prisma.userAttribution.upsert({
      where: { user_id: userId },
      create: {
        user_id: userId,
        first_source: firstSource,
        first_medium: firstMedium,
        first_campaign: firstCampaign,
        first_term: term,
        first_content: content,
        first_landing_page: firstLandingPage,
        first_referrer: firstReferrer,
        last_source: source,
        last_medium: medium,
        last_campaign: campaign,
        last_term: term,
        last_content: content,
        last_landing_page: landing_page,
        last_referrer: referrer,
      },
      update: {
        last_source: source,
        last_medium: medium,
        last_campaign: campaign,
        last_term: term,
        last_content: content,
        last_landing_page: landing_page,
        last_referrer: referrer,
      },
    });

    // 3. Record or Update AnalyticsSession with device and user linking
    // Do not use token.substring(0, 16) - all HS256 JWTs share the identical 'eyJhbGciOiJIUzI1' header prefix.
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const sessionId = meta?.session_id || sid || `sess_${tokenHash.substring(0, 24)}`;
    const anonId = meta?.anonymous_id || `anon_${userId}`;

    await prisma.analyticsSession.upsert({
      where: { session_id: sessionId },
      create: {
        session_id: sessionId,
        anonymous_id: anonId,
        user_id: userId,
        landing_page: landing_page,
        landing_page_path: landing_page.split('?')[0] || '/',
        source: source,
        medium: medium,
        campaign: campaign,
        term: term,
        content: content,
        referrer: referrer,
        device_type: meta?.device_type || (isMobile ? 'mobile' : 'desktop'),
        browser: meta?.browser || (isMobile ? 'Mobile App' : null),
        os: meta?.os || (isMobile ? 'Mobile' : null),
        created_at: now,
        last_active_at: now,
      },
      update: {
        user_id: userId,
        last_active_at: now,
        source: meta?.source || (isMobile ? 'mobile_app' : undefined),
        device_type: meta?.device_type ? meta.device_type : (isMobile ? 'mobile' : undefined),
        browser: meta?.browser ? meta.browser : (isMobile ? 'Mobile App' : undefined),
        os: meta?.os ? meta.os : (isMobile ? 'Mobile' : undefined),
      },
    });
  } catch (err) {
    logger.warn({ err, userId }, 'Failed to record user session & attribution metadata');
  }
}

export function stripUser<T extends { password_hash?: string | null; created_at?: Date | string }>(u: T, hostProfile?: Record<string, unknown> | null): Omit<T, 'password_hash'> & { created_at: string } {
  const { password_hash: _pw, ...rest } = u as Record<string, unknown>;
  const created_at =
    (rest as { created_at?: unknown }).created_at instanceof Date
      ? ((rest as { created_at: Date }).created_at.toISOString())
      : ((rest as { created_at?: string }).created_at ?? new Date().toISOString());

  const hp = (hostProfile || (rest.host_profile as Record<string, unknown>) || null) as any;
  const rawHf = (rest.hidden_features as Record<string, unknown>) || {};
  const hiddenList = Array.isArray(rawHf) ? rawHf : (((rawHf.hidden as string[]) || []));
  const bio = (typeof rawHf.bio === 'string' ? rawHf.bio : '') || (hp?.bio as string) || (rest.bio as string) || '';
  const location = (typeof rawHf.location === 'string' ? rawHf.location : '') || (rest.location as string) || (rest.city ? `${rest.city}${rest.country ? ', ' + rest.country : ''}` : '');
  const travelStyle = Array.isArray(rawHf.travel_style) ? rawHf.travel_style : [];

  const rawRole = String(rest.role || 'user').trim().toUpperCase();
  const isAdmin = rawRole === 'ADMIN';
  const role: 'USER' | 'HOST' | 'ADMIN' = isAdmin ? 'ADMIN' : (hp || rawRole === 'HOST' ? 'HOST' : 'USER');

  const classification = resolveHostClassification(hp);
  const isHostApproved = classification.isApproved;
  const isVerified = Boolean(isAdmin || isHostApproved || rawHf.is_verified || rest.email_verified);

  const cleanHostProfile = hp ? {
    host_id: hp.host_id,
    display_name: hp.display_name || '',
    legal_business_name: hp.legal_business_name || '',
    professional_type: (hp.professional_type || (hp.host_type === 'event_organizer' ? 'EVENT_HOST' : 'TOUR_OPERATOR')).toUpperCase(),
    status: (hp.status || 'DRAFT').toUpperCase(),
    logo_url: hp.logo_url || '',
    city: hp.city || '',
    state: hp.state || '',
    country: hp.country || 'India',
    rejection_reason: hp.rejection_reason || null,
  } : null;

  const isEventHost = cleanHostProfile?.professional_type === 'EVENT_HOST' || hp?.host_type === 'event_organizer';
  const isTourOperator = !isEventHost && (
    cleanHostProfile?.professional_type === 'TOUR_OPERATOR' ||
    hp?.host_type === 'business' ||
    role === 'HOST' ||
    Boolean(hp)
  );
  const accountType: 'ADMIN' | 'TOUR_OPERATOR' | 'EVENT_ORGANIZER' | 'USER' = isAdmin
    ? 'ADMIN'
    : isTourOperator
      ? 'TOUR_OPERATOR'
      : isEventHost
        ? 'EVENT_ORGANIZER'
        : 'USER';

  const phoneVerifiedAt = (rest as { phone_verified_at?: Date | string | null }).phone_verified_at;
  const phoneVerifiedAtStr = phoneVerifiedAt instanceof Date
    ? phoneVerifiedAt.toISOString()
    : (phoneVerifiedAt ? String(phoneVerifiedAt) : null);

  return {
    user_id: String(rest.user_id || ''),
    email: String(rest.email || ''),
    email_verified: rest.email_verified === true,
    name: String(rest.name || ''),
    picture: (rest.picture as string) || '',
    phone: (rest.phone as string) || null,
    phone_verified: Boolean(phoneVerifiedAt),
    phone_verified_at: phoneVerifiedAtStr,
    gender: (rest.gender as string) || null,
    date_of_birth: (rest.date_of_birth instanceof Date)
      ? rest.date_of_birth.toISOString().split('T')[0]
      : (rest.date_of_birth ? String(rest.date_of_birth).split('T')[0] : null),
    bio,
    location,
    travel_style: travelStyle,
    role,
    admin_role: resolveAdminRole(rawRole, rest.admin_role, rest.admin_role_id),
    admin_role_name: (rest.admin_role_name as string) || (rest.admin_role_definition as { name?: string } | null)?.name || null,
    admin_permissions: resolveAdminPermissions(
      { role: rawRole, admin_role: rest.admin_role, admin_role_id: rest.admin_role_id },
      rest.admin_permissions ?? (rest.admin_role_definition as { permissions?: unknown } | null)?.permissions,
    ),
    account_type: accountType,
    is_verified: isVerified,
    host_profile: cleanHostProfile,
    created_at,
  } as unknown as Omit<T, 'password_hash'> & { created_at: string };
}

type RegistrationProof = {
  id: string;
  email: string | null;
  phone: string | null;
  registration_token: string | null;
};

async function loadRegistrationProof(token: string): Promise<ServiceResult<RegistrationProof>> {
  const proof = await prisma.pendingRegistration.findUnique({ where: { registration_token: token } });
  if (!proof || proof.consumed || !proof.otp_verified) {
    return [null, 'Invalid or expired registration token'];
  }
  if (proof.token_expires_at && proof.token_expires_at.getTime() < Date.now()) {
    return [null, 'Registration token expired — please restart signup'];
  }
  return [proof as RegistrationProof, null];
}

export interface RegisterProofTokens {
  /** Proof of the phone number, required when signup started with an email OTP. */
  phoneToken?: string;
  /** Proof of the optional email, required when one is entered after a phone OTP signup. */
  emailToken?: string;
}

export interface RegisterProfile {
  /** Calendar date as YYYY-MM-DD. */
  dateOfBirth?: string | null;
  gender?: string | null;
}

export const MIN_TRAVELER_AGE = 18;

export function parseDateOfBirth(value: string | null | undefined, now = new Date()): [Date | null, string | null] {
  if (!value) return [null, null];
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return [null, 'Please enter a valid date of birth.'];
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const dob = new Date(Date.UTC(year, month - 1, day));
  if (dob.getUTCFullYear() !== year || dob.getUTCMonth() !== month - 1 || dob.getUTCDate() !== day) {
    return [null, 'Please enter a valid date of birth.'];
  }
  let age = now.getUTCFullYear() - year;
  if (now.getUTCMonth() < month - 1 || (now.getUTCMonth() === month - 1 && now.getUTCDate() < day)) age -= 1;
  if (dob.getTime() > now.getTime() || age > 120) return [null, 'Please enter a valid date of birth.'];
  if (age < MIN_TRAVELER_AGE) return [null, `You must be at least ${MIN_TRAVELER_AGE} years old to create an account.`];
  return [dob, null];
}

export async function registerUser(
  email: string | null | undefined,
  password: string | null | undefined,
  name: string,
  meta?: ClientMetadata,
  accountType?: 'USER' | 'TOUR_OPERATOR',
  phone?: string,
  agencyName?: string,
  registrationToken?: string,
  proofTokens: RegisterProofTokens = {},
  profile: RegisterProfile = {}
): Promise<ServiceResult<{ user: Record<string, unknown>; token: string }>> {
  let lower: string | null = (email || '').toLowerCase().trim() || null;
  const userId = genUserId();
  const now = new Date();
  const isOperator = accountType === 'TOUR_OPERATOR';

  if (isOperator && (!phone || !phone.trim())) {
    return [null, 'Mobile phone number is mandatory for partner accounts'];
  }

  let normalizedPhone: string | null = null;
  if (phone && phone.trim()) {
    try {
      const { e164Phone } = Msg91Service.normalizePhone(phone.trim());
      normalizedPhone = e164Phone || null;
    } catch {
      return [null, 'Please provide a valid mobile phone number'];
    }

    if (isOperator && (!normalizedPhone || normalizedPhone.length < 7)) {
      return [null, 'Please provide a valid mobile phone number'];
    }

    if (!registrationToken && !proofTokens.phoneToken && !isOperator) {
      return [null, 'Missing OTP verification proof: phone registration requires a valid registration token'];
    }
  }

  // Every proof is a server-issued pendingRegistration row created only after an OTP check.
  let primaryProof: RegistrationProof | null = null;
  let phoneProof: RegistrationProof | null = null;
  let emailProof: RegistrationProof | null = null;

  if (registrationToken) {
    const [proof, err] = await loadRegistrationProof(registrationToken);
    if (err || !proof) return [null, err || 'Invalid or expired registration token'];
    primaryProof = proof;
    if (proof.phone) phoneProof = proof;
    if (proof.email) emailProof = proof;
  }
  if (proofTokens.phoneToken) {
    const [proof, err] = await loadRegistrationProof(proofTokens.phoneToken);
    if (err || !proof) return [null, err || 'Mobile number verification expired. Please verify it again.'];
    if (!proof.phone) return [null, 'Mobile number verification is invalid. Please verify it again.'];
    phoneProof = proof;
  }
  if (proofTokens.emailToken) {
    const [proof, err] = await loadRegistrationProof(proofTokens.emailToken);
    if (err || !proof) return [null, err || 'Email verification expired. Please verify it again.'];
    if (!proof.email) return [null, 'Email verification is invalid. Please verify it again.'];
    emailProof = proof;
  }

  if (phoneProof) {
    if (normalizedPhone && phoneProof.phone && normalizedPhone !== phoneProof.phone) {
      return [null, 'Phone number does not match verified OTP proof'];
    }
    // Authoritatively derive phone from verified server proof
    normalizedPhone = phoneProof.phone;
  } else if (primaryProof) {
    normalizedPhone = null;
  }

  if (emailProof) {
    if (lower && lower !== emailProof.email) {
      return [null, 'Email does not match the verified email address'];
    }
    lower = emailProof.email;
  }

  // OTP signup rules (website + app): email signups must verify a phone; an email
  // added to a phone signup is optional but must be verified when present.
  if (primaryProof && !isOperator) {
    if (primaryProof.email && !phoneProof) {
      return [null, 'Verify your mobile number to finish creating your account.'];
    }
    if (primaryProof.phone && lower && !emailProof) {
      return [null, 'Verify your email address with the code we sent, or leave it empty.'];
    }
  }
  if (isOperator && lower && !emailProof) {
    return [null, 'Verify your email address with the code we sent.'];
  }

  if (!lower && !phoneProof) return [null, 'Email address is required'];

  if (!isOperator && !primaryProof) {
    return [null, 'Missing OTP verification proof. Please verify your email or mobile number to create an account.'];
  }
  // Both email-first and phone-first traveler signups require verified mobile ownership.
  const isPasswordlessSignup = !isOperator && Boolean(primaryProof && phoneProof?.phone);
  const cleanPassword = isPasswordlessSignup ? null : password || null;
  if (!cleanPassword && !isPasswordlessSignup) {
    return [null, 'Password must be at least 5 characters long.'];
  }
  if (cleanPassword && cleanPassword.length < 5) {
    return [null, 'Password must be at least 5 characters long.'];
  }
  const [dateOfBirth, dobErr] = parseDateOfBirth(profile.dateOfBirth);
  if (dobErr) return [null, dobErr];
  const gender = profile.gender?.trim() || null;
  if (isPasswordlessSignup && (!dateOfBirth || !gender || !['male', 'female', 'other'].includes(gender.toLowerCase()) || name.trim().length < 2)) {
    return [null, 'Please provide your full name, date of birth, and gender to finish creating your account.'];
  }
  const passwordHash = cleanPassword ? await hashPassword(cleanPassword) : null;

  if (lower) {
    const existing = await prisma.user.findUnique({ where: { email: lower } });
    if (existing) return [null, 'Email already registered'];
  }

  const isPhoneVerified = Boolean(phoneProof?.phone);
  const phoneToBind = isPhoneVerified ? (phoneProof!.phone as string) : null;
  const phoneVerifiedAt = isPhoneVerified ? now : null;
  const authProvider = primaryProof?.email ? 'email' : isPhoneVerified ? 'phone' : 'email';
  const isEmailVerified = Boolean(emailProof);
  const proofTokensToConsume = Array.from(new Set(
    [registrationToken, proofTokens.phoneToken, proofTokens.emailToken].filter((t): t is string => Boolean(t))
  ));

  let created: { user: any; hostProfile: any; userId: string };
  try {
    created = await prisma.$transaction(async (tx) => {
      // 1. Single-use enforcement: Atomically consume every proof inside transaction
      for (const token of proofTokensToConsume) {
        const consumeResult = await tx.pendingRegistration.updateMany({
          where: {
            registration_token: token,
            consumed: false,
            otp_verified: true,
            token_expires_at: { gt: new Date() },
          },
          data: { consumed: true },
        });

        if (consumeResult.count !== 1) {
          throw new Error('Invalid or expired registration token (already consumed)');
        }
      }

      // 2. Check for existing phone inside transaction for concurrency safety
      // ONLY check and bind phone if it has been verified with proof. Unverified caller-supplied phones
      // (e.g. partner registration contact phones) must never bind to User.phone.
      if (phoneToBind) {
        const existingPhoneUser = tx.user.findFirst
          ? await tx.user.findFirst({ where: { phone: phoneToBind } })
          : await tx.user.findUnique({ where: { phone: phoneToBind } });

        if (existingPhoneUser) {
          // Missing profile_completed_at ALONE does not prove a legacy row is safe to overwrite.
          // Require fresh verified proof (isPhoneVerified) and strict empty phone-only provisional criteria.
          const isStrictEmptyProvisional =
            !existingPhoneUser.profile_completed_at &&
            !existingPhoneUser.password_hash &&
            (!existingPhoneUser.name || existingPhoneUser.name.trim() === '') &&
            (!existingPhoneUser.email || existingPhoneUser.email.trim() === '') &&
            !existingPhoneUser.google_sub &&
            (!existingPhoneUser.role || existingPhoneUser.role === 'user');

          if (!isStrictEmptyProvisional || !isPhoneVerified) {
            throw new Error('Phone number already registered. Please log in.');
          }

          // Recover legacy provisional stub: upgrade the record atomically
          const upgradedUser = await tx.user.update({
            where: { user_id: existingPhoneUser.user_id },
            data: {
              name,
              email: lower,
              email_verified: isEmailVerified,
              password_hash: passwordHash,
              ...(dateOfBirth ? { date_of_birth: dateOfBirth } : {}),
              ...(gender ? { gender } : {}),
              role: isOperator ? 'host' : (existingPhoneUser.role || 'user'),
              auth_provider: authProvider,
              profile_completed_at: now,
              phone_verified_at: now,
            },
          });

          let hp = null;
          if (isOperator) {
            hp = await tx.hostProfile.create({
              data: {
                user_id: existingPhoneUser.user_id,
                display_name: agencyName?.trim() || name,
                legal_business_name: agencyName?.trim() || name,
                contact_email: lower || '',
                contact_phone: normalizedPhone || '',
                status: 'draft',
                host_type: 'business',
                professional_type: 'TOUR_OPERATOR',
                step_completed: 1,
              },
            });
          }

          return { user: upgradedUser, hostProfile: hp, userId: existingPhoneUser.user_id };
        }
      }

      // 3. Create fresh user row (never bind unverified phone to User.phone)
      const user = await tx.user.create({
        data: {
          user_id: userId,
          email: lower,
          name,
          phone: phoneToBind,
          password_hash: passwordHash,
          date_of_birth: dateOfBirth,
          gender,
          picture: '',
          role: isOperator ? 'host' : 'user',
          auth_provider: authProvider,
          email_verified: isEmailVerified,
          phone_verified_at: phoneVerifiedAt,
          profile_completed_at: now,
          created_at: now,
        },
      });

      let hp = null;
      if (isOperator) {
        hp = await tx.hostProfile.create({
          data: {
            user_id: userId,
            display_name: agencyName?.trim() || name,
            legal_business_name: agencyName?.trim() || name,
            contact_email: lower || '',
            contact_phone: normalizedPhone || '',
            status: 'draft',
            host_type: 'business',
            professional_type: 'TOUR_OPERATOR',
            step_completed: 1,
          },
        });
      }

      return { user, hostProfile: hp, userId };
    });
  } catch (txErr: any) {
    return [null, txErr?.message || 'Registration failed'];
  }

  const token = signAccessToken(created.userId, lower || '');
  await recordUserSessionAndAttribution(created.userId, token, meta, { method: passwordHash ? 'password' : 'phone_otp', is_signup: true });
  // Fire-and-forget welcome email — never blocks registration
  if (lower) {
    if (isOperator) {
      runBackground(AgencyEmailService.sendOperatorWelcomeEmail({ to: lower, operatorName: name }), `Operator welcome email failed for ${lower}`);
    } else {
      runBackground(sendWelcomeEmail(lower, name), `Welcome email failed for ${lower}`);
    }
  }
  return [{ user: stripUser(created.user, created.hostProfile), token }, null];
}

const PHONE_ALREADY_REGISTERED = 'This mobile number is already registered. Sign in with it instead.';

/** True when the number belongs to a real account (empty legacy phone stubs can still be claimed). */
async function isPhoneRegistered(e164Phone: string): Promise<boolean> {
  const owner = await prisma.user.findUnique({ where: { phone: e164Phone } });
  if (!owner) return false;
  const isEmptyStub =
    !owner.profile_completed_at &&
    !owner.password_hash &&
    !owner.google_sub &&
    !(owner.name || '').trim() &&
    !(owner.email || '').trim();
  return !isEmptyStub;
}

/** Sends the SMS code for the phone number added during an email-OTP signup. */
export async function sendRegistrationPhoneOtp(
  phone: string,
): Promise<ServiceResult<{ phone: string; reqId: string; expires_in?: number }>> {
  let e164Phone: string;
  try {
    e164Phone = Msg91Service.normalizePhone(phone).e164Phone;
  } catch {
    return [null, 'Please provide a valid mobile phone number'];
  }
  if (!e164Phone) return [null, 'Please provide a valid mobile phone number'];
  if (await isPhoneRegistered(e164Phone)) return [null, PHONE_ALREADY_REGISTERED];

  const result = await Msg91Service.sendOtp(e164Phone);
  return [{ phone: e164Phone, reqId: result.reqId, expires_in: result.expires_in }, null];
}

/**
 * Verifies the SMS code for the phone number added during an email-OTP signup.
 * Returns a single-use phone proof for /register; never signs anyone in.
 */
export async function verifyRegistrationPhone(
  phone: string,
  code: string,
  reqId: string,
): Promise<ServiceResult<{ phone: string; phone_token: string }>> {
  let e164Phone: string;
  try {
    e164Phone = Msg91Service.normalizePhone(phone).e164Phone;
  } catch {
    return [null, 'Please provide a valid mobile phone number'];
  }
  if (!e164Phone) return [null, 'Please provide a valid mobile phone number'];
  const result = await Msg91Service.verifyOtp(reqId, code, e164Phone);
  if (!result?.verified || !result.phone) return [null, 'Invalid or expired verification code.'];
  const verifiedPhone = Msg91Service.normalizePhone(result.phone).e164Phone;
  if (verifiedPhone !== e164Phone) return [null, 'Phone number does not match the verified code.'];

  if (await isPhoneRegistered(verifiedPhone)) {
    return [null, PHONE_ALREADY_REGISTERED];
  }

  const phoneToken = `reg_${crypto.randomBytes(32).toString('base64url')}`;
  await prisma.pendingRegistration.deleteMany({ where: { phone: verifiedPhone, consumed: false } });
  await prisma.pendingRegistration.create({
    data: {
      phone: verifiedPhone,
      otp_verified: true,
      registration_token: phoneToken,
      token_expires_at: new Date(Date.now() + 15 * 60 * 1000),
      consumed: false,
    },
  });
  return [{ phone: verifiedPhone, phone_token: phoneToken }, null];
}

export function maskIdentifier(identifier: string, _type?: 'email' | 'phone'): string {
  const trimmed = identifier.trim();
  if (trimmed.includes('@')) {
    const [local, domain] = trimmed.split('@');
    if (local.length <= 2) {
      return `${local[0] || '*'}***@${domain}`;
    }
    const visibleStart = local.slice(0, 1);
    const visibleEnd = local.slice(-1);
    return `${visibleStart}*****${visibleEnd}@${domain}`;
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length >= 10) {
    const last2 = digits.slice(-2);
    const countryPrefix = trimmed.startsWith('+') ? `+${digits.slice(0, digits.length - 10)} ` : (digits.length > 10 ? `+${digits.slice(0, digits.length - 10)} ` : '');
    return `${countryPrefix}••••• ••${last2}`;
  }
  return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
}

export async function lookupIdentifier(rawIdentifier: string, partnerPortal = false): Promise<ServiceResult<{
  flow: 'PASSWORD' | 'OTP' | 'REGISTER';
  identifier_type: 'email' | 'phone';
  masked_identifier?: string;
  admin_password_login?: boolean;
}>> {
  const trimmed = rawIdentifier.trim();
  const isEmail = trimmed.includes('@');
  let user: { user_id: string; password_hash: string | null; account_status: string; email?: string | null; role?: string | null; host_profile?: { host_id: string } | null } | null = null;

  if (isEmail) {
    const emailCheck = validateEmailAddress(trimmed);
    if (!emailCheck.valid) {
      return [null, emailCheck.error || 'Please enter a valid email address.'];
    }
    const cleanLower = (emailCheck.normalized || trimmed).toLowerCase();
    user = await prisma.user.findUnique({
      where: { email: cleanLower },
      select: { user_id: true, password_hash: true, account_status: true, email: true, role: true, host_profile: { select: { host_id: true } } },
    });
  } else {
    try {
      const { e164Phone } = Msg91Service.normalizePhone(trimmed);
      user = await prisma.user.findFirst({
        where: {
          OR: [
            { phone: e164Phone },
            { phone: trimmed },
          ],
        },
        select: { user_id: true, password_hash: true, account_status: true, email: true, role: true, host_profile: { select: { host_id: true } } },
      });
    } catch {
      user = await prisma.user.findFirst({
        where: {
          OR: [
            { email: trimmed.toLowerCase() },
            { phone: trimmed },
          ],
        },
        select: { user_id: true, password_hash: true, account_status: true, email: true, role: true, host_profile: { select: { host_id: true } } },
      });
    }
  }

  const identifierType: 'email' | 'phone' = isEmail ? 'email' : 'phone';
  const masked = maskIdentifier(trimmed, identifierType);

  // If user does not exist or account is DELETED -> REGISTER (New account flow)
  if (!user || user.account_status === 'DELETED') {
    return [{
      flow: 'REGISTER',
      identifier_type: identifierType,
      masked_identifier: masked,
    }, null];
  }

  // The portal hint cannot grant password access: persisted role or partner ownership must allow it.
  // Traveler lookups retain the exact configured test-email exception.
  const adminPasswordLogin = isAdminRole(user.role) && Boolean(user.password_hash);
  const canUsePassword = adminPasswordLogin || (partnerPortal && allowsPasswordLogin(trimmed, user)) ||
    (isEmail && trimmed.toLowerCase() === env.TEST_TRAVELER_EMAIL.toLowerCase());
  return [{
    flow: canUsePassword && user.password_hash ? 'PASSWORD' : 'OTP',
    identifier_type: identifierType,
    masked_identifier: masked,
    admin_password_login: adminPasswordLogin,
  }, null];
}

/**
 * Account-status rules for OTP sign-in, matching loginUser: deleted and suspended accounts are refused,
 * and accounts pending deletion get a recovery payload instead of a session.
 */
export function checkOtpLoginStatus(user: {
  user_id: string;
  email?: string | null;
  account_status?: string | null;
  deletion_scheduled_at?: Date | string | null;
  password_hash?: string | null;
  created_at?: Date | string;
}, hostProfile?: Record<string, unknown> | null): ServiceResult<Record<string, unknown> | null> {
  const status = normalizeRole(user.account_status);
  if (status === ACCOUNT_STATUSES.DELETED) return [null, 'This account has been permanently deleted.'];
  if (isBlockedAccountStatus(status)) return [null, 'Your account has been suspended. Please contact support.'];
  if (status !== ACCOUNT_STATUSES.PENDING_DELETION) return [null, null];

  const deletionAt = user.deletion_scheduled_at ? new Date(user.deletion_scheduled_at) : null;
  if (deletionAt && deletionAt.getTime() <= Date.now()) {
    return [null, 'The 30-day recovery window for this account has expired.'];
  }
  const recoveryToken = signAccessToken(user.user_id, user.email || '');
  return [{
    account_deactivation: true,
    status: ACCOUNT_STATUSES.PENDING_DELETION,
    recovery_until: deletionAt ? deletionAt.toISOString() : null,
    recovery_token: recoveryToken,
    user_id: user.user_id,
    user: stripUser(user as any, hostProfile),
  }, null];
}

/** Only the exact configured email can use a traveler password, never its phone alias. */
export function allowsPasswordLogin(identifier: string, user: { email?: string | null; role?: string | null; host_profile?: { host_id: string } | null }): boolean {
  if (isAdminRole(user.role) || isHostRole(user.role) || normalizeRole(user.role) === USER_ROLES.TOUR_OPERATOR || user.host_profile?.host_id) return true;
  const normalized = identifier.trim().toLowerCase();
  return normalized.includes('@') && normalized === env.TEST_TRAVELER_EMAIL.toLowerCase() &&
    normalized === user.email?.trim().toLowerCase();
}

export async function loginUser(
  identifierOrEmail: string,
  password: string,
  meta?: ClientMetadata
): Promise<ServiceResult<{ user: Record<string, unknown>; token: string; account_deactivation?: boolean; status?: string; recovery_until?: string | null; recovery_token?: string; user_id?: string }>> {
  const trimmed = identifierOrEmail.trim();
  let user: any = null;

  if (trimmed.includes('@')) {
    user = await prisma.user.findUnique({
      where: { email: trimmed.toLowerCase() },
      include: { host_profile: true },
    });
  } else {
    try {
      const { e164Phone } = Msg91Service.normalizePhone(trimmed);
      user = await prisma.user.findFirst({
        where: {
          OR: [
            { phone: e164Phone },
            { phone: trimmed },
            { email: trimmed.toLowerCase() },
          ],
        },
        include: { host_profile: true },
      });
    } catch {
      user = await prisma.user.findFirst({
        where: {
          OR: [
            { email: trimmed.toLowerCase() },
            { phone: trimmed },
          ],
        },
        include: { host_profile: true },
      });
    }
  }

  if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash))) {
    return [null, trimmed.includes('@') ? 'Invalid email or password' : 'Invalid phone number or password'];
  }

  if (user.account_status === 'DELETED') {
    return [null, 'This account has been permanently deleted.'];
  }

  if (user.account_status === 'SUSPENDED' || user.account_status === 'BANNED') {
    return [null, 'Your account has been suspended. Please contact support.'];
  }

  if (user && !allowsPasswordLogin(trimmed, user)) {
    return [null, 'Please sign in with a verification code. Password login is unavailable for this account.'];
  }

  if (user.account_status === 'PENDING_DELETION') {
    const isWithinRecovery = user.deletion_scheduled_at ? user.deletion_scheduled_at.getTime() > Date.now() : true;
    if (!isWithinRecovery) {
      return [null, 'The 30-day recovery window for this account has expired.'];
    }
    const recoveryToken = signAccessToken(user.user_id, user.email || '');
    return [{
      account_deactivation: true,
      status: 'PENDING_DELETION',
      recovery_until: user.deletion_scheduled_at ? user.deletion_scheduled_at.toISOString() : null,
      recovery_token: recoveryToken,
      user_id: user.user_id,
      user: stripUser(user, user.host_profile),
      token: recoveryToken,
    }, null];
  }

  const token = signAccessToken(user.user_id, user.email || '');
  // Record login timestamp
  await prisma.user.update({
    where: { user_id: user.user_id },
    data: { last_login_at: new Date() },
  }).catch(() => { });
  await recordUserSessionAndAttribution(user.user_id, token, meta, { method: 'password' });
  return [{ user: stripUser(user, user.host_profile), token }, null];
}

const MAX_LOCAL_OTP_ATTEMPTS = 5;
// Outlives the 10-minute codes it guards, so the cap holds for a code's whole life.
const LOCAL_OTP_ATTEMPT_WINDOW_SECONDS = 15 * 60;
const TOO_MANY_OTP_ATTEMPTS = 'Too many incorrect attempts. Please request a new code.';

/** Counts guesses per account rather than per IP; false once the cap is passed. */
async function countLocalOtpAttempt(scope: 'reset' | 'register', subject: string): Promise<boolean> {
  const attempts = await redisManager.incr(`auth:otp_attempts:${scope}:${subject}`, LOCAL_OTP_ATTEMPT_WINDOW_SECONDS);
  return attempts <= MAX_LOCAL_OTP_ATTEMPTS;
}

async function clearLocalOtpAttempts(scope: 'reset' | 'register', subject: string): Promise<void> {
  await redisManager.del(`auth:otp_attempts:${scope}:${subject}`).catch(() => { });
}

export async function createResetOtp(identifier: string): Promise<boolean> {
  const trimmed = identifier.trim();
  const isEmail = trimmed.includes('@');
  let user: any = null;
  let targetKey = trimmed.toLowerCase();

  let e164Phone = '';
  const digitsOnly = trimmed.replace(/\D/g, '');

  if (isEmail) {
    const emailCheck = validateEmailAddress(trimmed);
    if (!emailCheck.valid) {
      return false;
    }
    targetKey = (emailCheck.normalized || targetKey).toLowerCase();
    user =
      (await prisma.user.findUnique({ where: { email: targetKey } }).catch(() => null)) ||
      (await prisma.user.findFirst({
        where: { email: { equals: targetKey, mode: 'insensitive' } },
      }).catch(() => null));
  } else {
    try {
      const norm = Msg91Service.normalizePhone(trimmed);
      e164Phone = norm.e164Phone;
      targetKey = e164Phone;
    } catch {
      e164Phone = trimmed.startsWith('+') ? trimmed : `+91${digitsOnly}`;
      targetKey = e164Phone;
    }

    user = await prisma.user.findFirst({
      where: {
        OR: [
          { phone: e164Phone },
          { phone: trimmed },
          { phone: digitsOnly },
          { phone: digitsOnly.slice(-10) },
        ],
      },
    }).catch(() => null);
  }

  // eslint-disable-next-line no-console
  console.log('[createResetOtp]', { identifier: trimmed, isEmail, userFound: Boolean(user), userId: user?.user_id });

  if (!user) return true; // never reveal existence

  const otp = String(crypto.randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await prisma.passwordResetOtp.deleteMany({ where: { user_id: user.user_id } });
  await clearLocalOtpAttempts('reset', user.user_id);
  await prisma.passwordResetOtp.create({
    data: {
      email: (user.email || targetKey).toLowerCase().trim(),
      otp,
      user_id: user.user_id,
      expires_at: expiresAt,
      verified: false,
    },
  });

  if (isEmail && !emailIsConfigured() && env.NODE_ENV === 'development') {
    // Local stack without Resend: match registration OTPs and log the code instead of
    // failing every email sign-in with a 502. Production with email missing still fails closed.
    logger.warn({ email: targetKey, otp }, '[DEV] Password reset OTP (email not configured)');
  } else if (isEmail) {
    try {
      await sendOtpEmail(targetKey, otp);
      logger.info(`Password reset OTP sent to ${targetKey}`);
    } catch (err) {
      logger.error({ err }, 'Failed to send OTP email');
      if (env.NODE_ENV !== 'test') {
        throw httpError(502, 'Failed to send the verification email. Please try again.');
      }
      logger.warn({ email: targetKey, otp }, '[DEV] Password reset OTP (email send failed)');
    }
  } else {
    try {
      const sendRes = await Msg91Service.sendOtp(targetKey);
      logger.info({ sendRes }, `Password reset OTP sent via SMS to ${targetKey}`);
      // eslint-disable-next-line no-console
      console.log('[createResetOtp] SMS dispatched:', { targetKey, sendRes });
      if (sendRes?.reqId) {
        await prisma.passwordResetOtp.updateMany({
          where: { user_id: user.user_id, verified: false },
          data: { otp: sendRes.reqId },
        }).catch(() => { });
      }
    } catch (err: any) {
      logger.error({ err }, 'Failed to send reset SMS OTP');
      // eslint-disable-next-line no-console
      console.error('[createResetOtp] SMS send error:', err);
      if (env.NODE_ENV !== 'test') {
        const errorMsg = err?.message || err?.detail || 'Failed to send the verification SMS. Please try again.';
        throw httpError(502, typeof errorMsg === 'string' ? errorMsg : 'Failed to send verification SMS.');
      }
    }
  }
  return true;
}

export async function verifyResetOtp(
  identifier: string,
  otp: string
): Promise<ServiceResult<{ ok: true; reset_token: string }>> {
  const cleanOtp = otp.trim();
  const trimmed = identifier.trim();
  const lower = trimmed.toLowerCase();
  const isEmail = lower.includes('@');

  // 1. Resolve user if possible (case-insensitive email or normalized phone)
  let user: any = null;
  let e164Phone = '';
  const digitsOnly = trimmed.replace(/\D/g, '');
  try {
    if (isEmail) {
      user =
        (await prisma.user.findUnique({ where: { email: lower } }).catch(() => null)) ||
        (await prisma.user.findFirst({
          where: { email: { equals: lower, mode: 'insensitive' } },
        }).catch(() => null));
    } else {
      try {
        const norm = Msg91Service.normalizePhone(trimmed);
        e164Phone = norm.e164Phone;
      } catch {
        e164Phone = trimmed.startsWith('+') ? trimmed : `+91${digitsOnly}`;
      }
      user = await prisma.user.findFirst({
        where: {
          OR: [
            { phone: e164Phone },
            { phone: trimmed },
            { phone: digitsOnly },
            { phone: digitsOnly.slice(-10) },
          ],
        },
      }).catch(() => null);
    }
  } catch {
    user = null;
  }

  const attemptSubject = user?.user_id ?? (isEmail ? lower : e164Phone || lower);
  if (!(await countLocalOtpAttempt('reset', attemptSubject))) {
    return [null, TOO_MANY_OTP_ATTEMPTS];
  }

  // 2. Query passwordResetOtp by user_id first (most accurate), or fallback to email match.
  // Only unused codes: a code that already verified must not mint another reset token or login.
  let record: any = null;
  if (user) {
    record = await prisma.passwordResetOtp.findFirst({
      where: {
        user_id: user.user_id,
        otp: cleanOtp,
        verified: false,
      },
      orderBy: { created_at: 'desc' },
    });
  }

  if (!record) {
    record = await prisma.passwordResetOtp.findFirst({
      where: {
        otp: cleanOtp,
        verified: false,
        OR: [
          { email: { equals: lower, mode: 'insensitive' } },
          { email: { equals: trimmed, mode: 'insensitive' } },
          ...(e164Phone ? [{ email: { equals: e164Phone, mode: 'insensitive' as const } }] : []),
        ],
      },
      orderBy: { created_at: 'desc' },
    });
  }

  if (!record && !isEmail) {
    try {
      const verifyTargetPhone = e164Phone || trimmed;
      let directReqId: string | null = null;
      if (user) {
        const pendingOtpRecord = await prisma.passwordResetOtp.findFirst({
          where: {
            user_id: user.user_id,
            verified: false,
            expires_at: { gt: new Date() },
          },
          orderBy: { created_at: 'desc' },
        });
        if (pendingOtpRecord?.otp && pendingOtpRecord.otp.length > 8) {
          directReqId = pendingOtpRecord.otp;
        }
      }

      const verifyRes = directReqId
        ? await Msg91Service.verifyServerBoundOtp(directReqId, cleanOtp, verifyTargetPhone)
        : await Msg91Service.verifyOtpByPhone(verifyTargetPhone, cleanOtp);
      if (verifyRes.verified) {
        const u = user || (await prisma.user.findFirst({
          where: {
            OR: [
              { phone: e164Phone },
              { phone: trimmed },
              { phone: digitsOnly },
              { phone: digitsOnly.slice(-10) },
            ],
          },
        }));
        if (u) {
          const resetToken = crypto.randomBytes(32).toString('base64url');
          await prisma.passwordResetToken.create({
            data: {
              token: resetToken,
              user_id: u.user_id,
              expires_at: new Date(Date.now() + 15 * 60 * 1000),
              used: false,
            },
          });
          await prisma.passwordResetOtp.updateMany({
            where: { user_id: u.user_id, verified: false },
            data: { verified: true },
          }).catch(() => { });
          await clearLocalOtpAttempts('reset', attemptSubject);
          return [{ ok: true, reset_token: resetToken }, null];
        }
      }
    } catch (err: any) {
      logger.warn({ err, identifier }, 'MSG91 phone reset OTP verification error');
      const msg = err?.message || err?.detail;
      if (typeof msg === 'string' && !msg.includes('status code') && !msg.includes('HttpError')) {
        return [null, msg];
      }
    }
  }

  if (!record) return [null, 'Invalid OTP'];
  if (record.expires_at.getTime() < Date.now()) return [null, 'OTP has expired'];

  await prisma.passwordResetOtp.update({ where: { id: record.id }, data: { verified: true } });
  await clearLocalOtpAttempts('reset', attemptSubject);

  const resetToken = crypto.randomBytes(32).toString('base64url');
  await prisma.passwordResetToken.create({
    data: {
      token: resetToken,
      user_id: record.user_id,
      expires_at: new Date(Date.now() + 15 * 60 * 1000),
      used: false,
    },
  });
  // The code went to this inbox, so finishing the reset also proves the email address.
  if (isEmail && user && user.user_id === record.user_id && (user.email || '').toLowerCase() === lower) {
    await redisManager.set(resetEmailProofKey(resetToken), lower, RESET_TOKEN_TTL_SECONDS).catch(() => { });
  }
  return [{ ok: true, reset_token: resetToken }, null];
}

const RESET_TOKEN_TTL_SECONDS = 15 * 60;

function resetEmailProofKey(resetToken: string): string {
  return `auth:reset_email_proof:${resetToken}`;
}

export async function resetPassword(
  token: string,
  password: string
): Promise<ServiceResult<{ ok: true; token?: string; user?: Record<string, unknown> }>> {
  const rec = await prisma.passwordResetToken.findFirst({ where: { token, used: false } });
  if (!rec) return [null, 'Invalid or used token'];
  if (rec.expires_at.getTime() < Date.now()) return [null, 'Reset token expired'];

  const passwordOwner = await prisma.user.findUnique({
    where: { user_id: rec.user_id },
    include: { host_profile: true },
  });
  if (!passwordOwner || !allowsPasswordLogin(passwordOwner.email || '', passwordOwner)) {
    return [null, 'Please sign in with a verification code. Password reset is unavailable for this account.'];
  }

  const provenEmail = await redisManager.get(resetEmailProofKey(token)).catch(() => null);
  let markEmailVerified = false;
  if (provenEmail) {
    const owner = await prisma.user.findUnique({ where: { user_id: rec.user_id }, select: { email: true } });
    markEmailVerified = Boolean(owner?.email && owner.email.toLowerCase() === provenEmail);
  }

  const hashedPassword = await hashPassword(password);
  const [user] = await prisma.$transaction([
    prisma.user.update({
      where: { user_id: rec.user_id },
      data: { password_hash: hashedPassword, ...(markEmailVerified ? { email_verified: true } : {}) },
      include: { host_profile: true },
    }),
    prisma.passwordResetToken.update({ where: { token }, data: { used: true } }),
    prisma.passwordResetOtp.deleteMany({ where: { user_id: rec.user_id } }),
  ]);

  await revokeAllUserSessions(rec.user_id);
  if (provenEmail) await redisManager.del(resetEmailProofKey(token)).catch(() => { });

  const authToken = signAccessToken(user.user_id, user.email || '');
  return [{ ok: true, token: authToken, user: stripUser(user, user.host_profile) }, null];
}

/**
 * Direct Google OAuth & Identity Resolution Engine
 *
 * Rules:
 * 1. Resolve returning users by immutable provider subject (google_sub).
 * 2. Reject subject conflicts (email already linked to a different google_sub -> 409).
 * 3. Auto-link an existing account matching the Google email (verified in
 *    verifyGoogleIdToken). Google is authoritative for an email_verified claim,
 *    so the verified email is proof of ownership — sign-in succeeds and the
 *    account becomes Google-enabled for future sign-ins.
 * 4. linkGoogleAccount (used elsewhere) only accepts the same verified Google
 *    identity; linking a Google account already owned by another user -> 409.
 */

export type GoogleClientKind = 'web' | 'native_app';

export interface GoogleAuthPayload {
  sub: string;
  email: string;
  email_verified: boolean;
  name: string;
  picture: string;
  google_client?: GoogleClientKind;
}

// Native Android/iOS sign-in requests the ID token for the web client ID, so
// `aud` is always the web client; `azp` names the client that actually signed in.
export function googleClientKindOf(azp: unknown, webClientId: string | undefined): GoogleClientKind {
  const authorizedParty = typeof azp === 'string' ? azp.trim() : '';
  return !authorizedParty || authorizedParty === webClientId ? 'web' : 'native_app';
}

export interface GoogleResolutionResult {
  user: any;
  token: string;
  has_phone: boolean;
  is_new_user: boolean;
}

function googleAllowedClientIds(): string[] {
  return [env.GOOGLE_CLIENT_ID, ...env.GOOGLE_ALLOWED_CLIENT_IDS.split(',')]
    .map((id) => (id || '').trim())
    .filter(Boolean);
}

function isTrueClaim(value: unknown): boolean {
  return value === true || value === 'true';
}

export async function verifyGoogleIdToken(credential: string): Promise<GoogleAuthPayload> {
  if (!credential || typeof credential !== 'string' || !credential.trim()) {
    throw httpError(400, 'Google credential token is required.');
  }

  if (!env.GOOGLE_CLIENT_ID) {
    throw httpError(500, 'GOOGLE_CLIENT_ID not configured');
  }

  const client = new OAuth2Client(env.GOOGLE_CLIENT_ID);
  let payload: Record<string, unknown> | undefined;
  try {
    const ticket = await client.verifyIdToken({
      idToken: credential.trim(),
      audience: env.GOOGLE_CLIENT_ID,
    });
    payload = ticket.getPayload() as unknown as Record<string, unknown>;
  } catch (err: any) {
    // If not a standard ID token, attempt verification as an OAuth2 access token
    try {
      let tokenInfo: any;
      try {
        tokenInfo = await client.getTokenInfo(credential.trim());
      } catch {
        // Direct endpoint fallback if client.getTokenInfo encounters transporter issues
        try {
          const directRes = await fetch(
            `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(credential.trim())}`
          );
          if (directRes.ok) {
            tokenInfo = (await directRes.json()) as any;
          }
        } catch {
          // best-effort direct fetch
        }
      }

      if (!tokenInfo) {
        throw httpError(401, 'Invalid Google ID token.');
      }

      // An access token only proves identity to the app it was issued to. A token naming no app,
      // or another app, could have been handed to someone else's site and replayed here.
      const aud = String(tokenInfo.aud || tokenInfo.audience || tokenInfo.issued_to || tokenInfo.azp || '').trim();
      if (!aud || !googleAllowedClientIds().includes(aud)) {
        throw httpError(401, 'Google access token audience mismatch.');
      }

      let userId = tokenInfo.user_id || tokenInfo.sub;
      let userEmail = String(tokenInfo.email || '').toLowerCase().trim();
      let emailVerified = userEmail ? isTrueClaim(tokenInfo.email_verified) : false;
      let userName = userEmail ? userEmail.split('@')[0] : '';
      let userPicture = '';

      try {
        const userinfoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { Authorization: `Bearer ${credential.trim()}` },
        });
        if (userinfoRes.ok) {
          const userinfo = (await userinfoRes.json()) as any;
          if (userinfo.name) userName = userinfo.name;
          if (userinfo.picture) userPicture = userinfo.picture;
          if (userinfo.sub && !userId) userId = userinfo.sub;
          if (userinfo.email && !userEmail) {
            userEmail = String(userinfo.email).toLowerCase().trim();
            emailVerified = isTrueClaim(userinfo.email_verified);
          }
        }
      } catch {
        // Fallback to tokenInfo if userinfo fetch fails
      }

      if (!userEmail) {
        throw httpError(400, 'Email missing in Google token.');
      }

      if (!userId) {
        throw httpError(401, 'Google user identifier missing.');
      }

      payload = {
        sub: String(userId),
        email: userEmail,
        email_verified: emailVerified,
        name: userName,
        picture: userPicture,
        azp: aud,
      };
    } catch (fallbackErr: any) {
      if (fallbackErr.statusCode) throw fallbackErr;
      logger.warn({ err, fallbackErr }, 'Google token verify failed');
      throw httpError(401, 'Invalid Google ID token.');
    }
  }

  const sub = String(payload?.sub ?? '').trim();
  if (!sub) {
    throw httpError(401, 'Google user identifier (sub) missing in token.');
  }

  const email = String(payload?.email ?? '').toLowerCase().trim();
  if (!email) {
    throw httpError(400, 'Email missing in Google token.');
  }

  if (!isTrueClaim(payload?.email_verified)) {
    throw httpError(401, 'Google email address is unverified.');
  }

  const name = String(payload?.name ?? email.split('@')[0]).trim();
  const picture = String(payload?.picture ?? '');

  return {
    sub,
    email,
    email_verified: true,
    name,
    picture,
    google_client: googleClientKindOf(payload?.azp, env.GOOGLE_CLIENT_ID),
  };
}

export interface SocialProfileExtra {
  phone?: string | null;
  gender?: string | null;
  date_of_birth?: string | null;
}

export function parseSocialProfileExtra(extra?: SocialProfileExtra) {
  let normalizedPhone: string | null = null;
  if (extra?.phone && extra.phone.trim()) {
    try {
      normalizedPhone = Msg91Service.normalizePhone(extra.phone.trim()).e164Phone;
    } catch {
      normalizedPhone = null;
    }
  }

  const gender = extra?.gender && extra.gender.trim() ? extra.gender.trim() : null;

  let dob: Date | null = null;
  if (extra?.date_of_birth && extra.date_of_birth.trim()) {
    const parsed = new Date(extra.date_of_birth.trim());
    if (!isNaN(parsed.getTime())) dob = parsed;
  }

  return { normalizedPhone, gender, dob };
}

const UNVERIFIED_EMAIL_ACCOUNT_EXISTS =
  "An account with this email already exists, but its email address hasn't been verified. " +
  'Sign in with your password or mobile number instead, or reset your password with a code sent to this email ' +
  'to turn on Google and Apple sign-in.';

/**
 * Whether a Google/Apple sign-in may attach itself to an existing account found by email.
 * If the account's email was never proven and someone can already sign in to it (password,
 * verified phone or the other social login), that person may have registered the address in
 * advance; linking would hand the real owner an account the other person still controls.
 * Operator-created guest accounts have none of these, so the proven email owner may claim them.
 */
function mayAutoLinkByEmail(
  user: { email_verified?: boolean | null; password_hash?: string | null; phone_verified_at?: Date | null; google_sub?: string | null; apple_sub?: string | null },
  provider: 'google' | 'apple',
): boolean {
  if (user.email_verified) return true;
  const otherSocial = provider === 'google' ? user.apple_sub : user.google_sub;
  return !(user.password_hash || user.phone_verified_at || otherSocial);
}

export async function resolveGoogleIdentityCore(
  payload: GoogleAuthPayload,
  meta?: ClientMetadata,
  extra?: SocialProfileExtra
): Promise<GoogleResolutionResult> {
  const { normalizedPhone, gender, dob } = parseSocialProfileExtra(extra);

  // 1. Check if user already exists by immutable google_sub (Returning User)
  let user = await prisma.user.findUnique({
    where: { google_sub: payload.sub },
    include: { host_profile: true },
  });

  if (user) {
    if (user.account_status && user.account_status !== 'ACTIVE') {
      throw httpError(403, 'Account is suspended or deactivated');
    }

    logger.info(`Existing account login via immutable Google sub for ${user.email || payload.email}`);
    const update: Record<string, unknown> = {
      last_login_at: new Date(),
    };
    if (!user.picture && payload.picture) update.picture = payload.picture;
    if (!user.name && payload.name) update.name = payload.name;
    if (!user.email_verified) update.email_verified = true;
    if (normalizedPhone && !user.phone) {
      const conflict = await prisma.user.findFirst({
        where: { phone: normalizedPhone, user_id: { not: user.user_id } },
        select: { user_id: true },
      });
      if (!conflict) {
        update.phone = normalizedPhone;
        update.phone_verified_at = new Date();
      }
    }
    if (gender && !user.gender) update.gender = gender;
    if (dob && !user.date_of_birth) update.date_of_birth = dob;

    user = await prisma.user.update({
      where: { user_id: user.user_id },
      data: update,
      include: { host_profile: true },
    });

    const token = signAccessToken(user.user_id, user.email || payload.email, 'FULL_SESSION');
    if (meta) {
      await recordUserSessionAndAttribution(user.user_id, token, meta, { method: 'google', google_client: payload.google_client });
    }

    return {
      user,
      token,
      has_phone: Boolean(user.phone && user.phone_verified_at),
      is_new_user: false,
    };
  }

  // 2. Not found by google_sub. Check if account already exists by email.
  const existingByEmail = await prisma.user.findUnique({
    where: { email: payload.email },
    include: { host_profile: true },
  });

  if (existingByEmail) {
    // 2a. Reject conflicting subject
    if (existingByEmail.google_sub && existingByEmail.google_sub !== payload.sub) {
      throw httpError(409, 'This email is already associated with another Google account.');
    }

    if (existingByEmail.account_status && existingByEmail.account_status !== 'ACTIVE') {
      throw httpError(403, 'Account is suspended or deactivated');
    }

    if (!mayAutoLinkByEmail(existingByEmail, 'google')) {
      throw httpError(409, UNVERIFIED_EMAIL_ACCOUNT_EXISTS);
    }

    const update: Record<string, unknown> = {
      google_sub: payload.sub,
      last_login_at: new Date(),
    };
    if (!existingByEmail.picture && payload.picture) update.picture = payload.picture;
    if (!existingByEmail.name && payload.name) update.name = payload.name;
    if (!existingByEmail.email_verified) update.email_verified = true;
    if (normalizedPhone && !existingByEmail.phone) {
      const conflict = await prisma.user.findFirst({
        where: { phone: normalizedPhone, user_id: { not: existingByEmail.user_id } },
        select: { user_id: true },
      });
      if (!conflict) {
        update.phone = normalizedPhone;
        update.phone_verified_at = new Date();
      }
    }
    if (gender && !existingByEmail.gender) update.gender = gender;
    if (dob && !existingByEmail.date_of_birth) update.date_of_birth = dob;

    const linkedAccount = await prisma.user.update({
      where: { user_id: existingByEmail.user_id },
      data: update,
      include: { host_profile: true },
    }) as any;

    const linkedEmail = linkedAccount.email || payload.email;
    logger.info(`Auto-linked Google identity to existing account for ${linkedEmail}`);

    const token = signAccessToken(linkedAccount.user_id, linkedEmail, 'FULL_SESSION');
    if (meta) {
      await recordUserSessionAndAttribution(linkedAccount.user_id, token, meta, { method: 'google', google_client: payload.google_client });
    }

    return {
      user: linkedAccount,
      token,
      has_phone: Boolean(linkedAccount.phone && linkedAccount.phone_verified_at),
      is_new_user: false,
    };
  }

  // 3. Neither google_sub nor email exists: Create fresh Google user
  const newUserId = genUserId();
  let safePhone: string | null = null;
  if (normalizedPhone) {
    const conflict = await prisma.user.findFirst({
      where: { phone: normalizedPhone },
      select: { user_id: true },
    });
    if (!conflict) safePhone = normalizedPhone;
  }

  user = await prisma.user.create({
    data: {
      user_id: newUserId,
      email: payload.email,
      name: payload.name,
      picture: payload.picture,
      role: 'user',
      auth_provider: 'google',
      google_sub: payload.sub,
      email_verified: true,
      phone: safePhone,
      phone_verified_at: safePhone ? new Date() : null,
      gender: gender || null,
      date_of_birth: dob || null,
      profile_completed_at: new Date(),
      last_login_at: new Date(),
    },
    include: { host_profile: true },
  });

  logger.info(`New Google account created for ${payload.email} — queuing welcome email`);
  runBackground(sendWelcomeEmail(payload.email, payload.name), `Welcome email failed for ${payload.email}`);

  const token = signAccessToken(user.user_id, user.email || payload.email, 'FULL_SESSION');
  if (meta) {
    await recordUserSessionAndAttribution(user.user_id, token, meta, {
      method: 'google',
      is_signup: true,
      google_client: payload.google_client,
    });
  }

  return {
    user,
    token,
    has_phone: Boolean(user.phone && user.phone_verified_at),
    is_new_user: true,
  };
}

export async function googleAuth(
  credential: string,
  extraOrMeta?: SocialProfileExtra | ClientMetadata,
  possibleMeta?: ClientMetadata
): Promise<ServiceResult<{ user: Record<string, unknown>; token: string }>> {
  let extra: SocialProfileExtra | undefined;
  let meta: ClientMetadata | undefined;

  if (extraOrMeta && ('phone' in extraOrMeta || 'gender' in extraOrMeta || 'date_of_birth' in extraOrMeta)) {
    extra = extraOrMeta as SocialProfileExtra;
    meta = possibleMeta;
  } else {
    meta = extraOrMeta as ClientMetadata;
  }

  try {
    const payload = await verifyGoogleIdToken(credential);
    const result = await resolveGoogleIdentityCore(payload, meta, extra);
    return [{ user: stripUser(result.user, result.user.host_profile), token: result.token }, null, 200];
  } catch (err: any) {
    const statusCode = err.statusCode || 401;
    const message = err.message || 'Google authentication failed';
    return [null, message, statusCode];
  }
}

export interface ExplicitLinkGoogleParams {
  userId?: string;
  email?: string;
  password?: string;
  credential: string;
  meta?: ClientMetadata;
}

export async function linkGoogleAccount(
  params: ExplicitLinkGoogleParams
): Promise<ServiceResult<{ user: Record<string, unknown>; token: string }>> {
  try {
    const payload = await verifyGoogleIdToken(params.credential);

    let user: any = null;
    if (params.userId) {
      user = await prisma.user.findUnique({
        where: { user_id: params.userId },
        include: { host_profile: true },
      });
      if (!user) {
        throw httpError(404, 'User account not found.');
      }
    } else if (params.email && params.password) {
      const normalizedEmail = params.email.toLowerCase().trim();
      user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
        include: { host_profile: true },
      });
      if (!user || !user.password_hash) {
        throw httpError(401, 'Invalid email or password.');
      }
      const valid = await verifyPassword(params.password, user.password_hash);
      if (!valid) {
        throw httpError(401, 'Invalid email or password.');
      }
    } else {
      throw httpError(400, 'Appropriate ownership proof (active session or password) is required to link this account.');
    }

    if (user.account_status && user.account_status !== 'ACTIVE') {
      throw httpError(403, 'Account is suspended or deactivated');
    }

    if (user.email && user.email.toLowerCase().trim() !== payload.email.toLowerCase().trim()) {
      throw httpError(400, 'Google account email does not match your account email.');
    }

    if (user.google_sub && user.google_sub !== payload.sub) {
      throw httpError(409, 'Your account is already linked to a different Google account.');
    }

    const existingWithSub = await prisma.user.findUnique({
      where: { google_sub: payload.sub },
    });
    if (existingWithSub && existingWithSub.user_id !== user.user_id) {
      throw httpError(409, 'This Google account is already linked to another user.');
    }

    const updatedUser = await prisma.user.update({
      where: { user_id: user.user_id },
      data: {
        google_sub: payload.sub,
        email_verified: true,
        ...(user.email ? {} : { email: payload.email }),
        ...(user.picture || !payload.picture ? {} : { picture: payload.picture }),
        last_login_at: new Date(),
      },
      include: { host_profile: true },
    });

    const token = signAccessToken(updatedUser.user_id, updatedUser.email || payload.email, 'FULL_SESSION');
    if (params.meta) {
      await recordUserSessionAndAttribution(updatedUser.user_id, token, params.meta, {
        method: 'google_link',
        google_client: payload.google_client,
      });
    }

    return [{ user: stripUser(updatedUser, updatedUser.host_profile), token }, null, 200];
  } catch (err: any) {
    const statusCode = err.statusCode || 400;
    const message = err.message || 'Failed to link Google account.';
    return [null, message, statusCode];
  }
}

/**
 * Direct Apple OAuth & Identity Resolution Engine
 *
 * Rules:
 * 1. Resolve returning users by immutable provider subject (apple_sub).
 * 2. Reject subject conflicts (email already linked to a different apple_sub -> 409).
 * 3. Auto-link an existing account matching the Apple email (verified in verifyAppleIdToken).
 * 4. Create fresh user if neither apple_sub nor email matches.
 */

export interface AppleAuthPayload {
  sub: string;
  email?: string;
  email_verified: boolean;
  name?: string;
}

export interface AppleResolutionResult {
  user: any;
  token: string;
  has_phone: boolean;
  is_new_user: boolean;
}

interface AppleJwkKey {
  kty: string;
  kid: string;
  use: string;
  alg: string;
  n: string;
  e: string;
}

let appleJwksCache: { keys: AppleJwkKey[]; fetchedAt: number } | null = null;
const APPLE_JWKS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export async function getApplePublicKeys(forceRefresh = false): Promise<AppleJwkKey[]> {
  const now = Date.now();
  if (!forceRefresh && appleJwksCache && now - appleJwksCache.fetchedAt < APPLE_JWKS_CACHE_TTL_MS) {
    return appleJwksCache.keys;
  }
  try {
    const res = await fetch('https://appleid.apple.com/auth/keys', {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`Apple JWKS fetch failed with status ${res.status}`);
    }
    const data = (await res.json()) as { keys?: AppleJwkKey[] };
    if (!Array.isArray(data?.keys) || data.keys.length === 0) {
      throw new Error('Apple JWKS response contains no keys');
    }
    appleJwksCache = { keys: data.keys, fetchedAt: now };
    return data.keys;
  } catch (err) {
    if (appleJwksCache?.keys?.length) {
      return appleJwksCache.keys;
    }
    logger.warn({ err }, 'Unable to retrieve Apple signing keys');
    throw httpError(503, 'Apple Sign-In is temporarily unavailable. Please try again shortly.');
  }
}

export async function verifyAppleIdToken(
  credential: string,
  extra?: { name?: string; email?: string }
): Promise<AppleAuthPayload> {
  if (!credential || typeof credential !== 'string' || !credential.trim()) {
    throw httpError(400, 'Apple credential token is required.');
  }

  const parts = credential.trim().split('.');
  if (parts.length !== 3) {
    throw httpError(400, 'Invalid Apple ID token format.');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  let header: { alg?: string; kid?: string };
  let payload: Record<string, unknown>;

  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw httpError(400, 'Malformed Apple token JSON.');
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw httpError(401, 'Unsupported or missing Apple token header key ID / algorithm.');
  }

  // Fetch Apple JWKS keys
  let keys = await getApplePublicKeys();
  let matchingKey = keys.find((k) => k.kid === header.kid);
  if (!matchingKey) {
    keys = await getApplePublicKeys(true);
    matchingKey = keys.find((k) => k.kid === header.kid);
  }

  if (!matchingKey) {
    throw httpError(401, 'Unknown Apple key ID in token.');
  }

  try {
    const keyObject = crypto.createPublicKey({
      key: matchingKey as any,
      format: 'jwk',
    });
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    const signatureBuf = Buffer.from(signatureB64, 'base64url');
    const isValid = verifier.verify(keyObject, signatureBuf);
    if (!isValid) {
      throw httpError(401, 'Invalid Apple ID token signature.');
    }
  } catch (err: any) {
    if (err.statusCode) throw err;
    logger.warn({ err }, 'Apple token cryptographic verification failed');
    throw httpError(401, 'Apple token verification failed.');
  }

  if (payload.iss !== 'https://appleid.apple.com') {
    throw httpError(401, 'Invalid Apple token issuer.');
  }

  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const allowedAudiences = [
    env.APPLE_BUNDLE_ID,
    env.APPLE_CLIENT_ID,
    'com.mygrouptrip.app',
  ].filter(Boolean) as string[];

  const audMatches = audList.some((aud) => allowedAudiences.includes(String(aud)));
  if (!audMatches) {
    logger.warn({ tokenAud: payload.aud, allowedAudiences }, 'Apple audience mismatch');
    throw httpError(401, 'Apple ID token audience mismatch.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
    throw httpError(401, 'Apple ID token is expired or missing an expiry time. Please try signing in again.');
  }
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSec + 300) {
    throw httpError(401, 'Apple ID token has an invalid issue time. Please try signing in again.');
  }

  const sub = String(payload.sub ?? '').trim();
  if (!sub) {
    throw httpError(401, 'Apple user identifier (sub) missing in token.');
  }

  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  // Only use an email attested by Apple's signed identity token. Request-body
  // email values are client-controlled and must never enable account linking.
  const tokenEmail = typeof payload.email === 'string' ? payload.email.toLowerCase().trim() : '';
  const email = emailVerified ? tokenEmail : '';

  const isPrivateRelay = email.endsWith('@privaterelay.appleid.com');
  const cleanExtraName = typeof extra?.name === 'string' ? extra.name.trim() : '';

  let name = cleanExtraName;
  if (!name) {
    if (email && !isPrivateRelay) {
      name = email.split('@')[0];
    } else {
      name = 'Apple User';
    }
  }

  return {
    sub,
    email: email || undefined,
    email_verified: emailVerified,
    name,
  };
}

function isApplePlaceholderName(currentName: string | null | undefined, email: string | null | undefined): boolean {
  if (!currentName || !currentName.trim()) return true;
  const trimmed = currentName.trim();
  if (trimmed === 'Apple User') return true;
  if (email && email.endsWith('@privaterelay.appleid.com') && trimmed === email.split('@')[0]) return true;
  return false;
}

export async function resolveAppleIdentityCore(
  payload: AppleAuthPayload,
  meta?: ClientMetadata,
  extra?: { name?: string | null; email?: string | null; phone?: string | null; gender?: string | null; date_of_birth?: string | null }
): Promise<AppleResolutionResult> {
  const { normalizedPhone, gender, dob } = parseSocialProfileExtra(extra);

  // 1. Check if user already exists by immutable apple_sub (Returning User)
  let user = await prisma.user.findUnique({
    where: { apple_sub: payload.sub },
    include: { host_profile: true },
  });

  if (user) {
    if (user.account_status && user.account_status !== 'ACTIVE') {
      throw httpError(403, 'Account is suspended or deactivated');
    }

    logger.info(`Existing account login via immutable Apple sub for ${user.email || payload.sub}`);
    const update: Record<string, unknown> = {
      last_login_at: new Date(),
    };
    const hasValidNewName = Boolean(payload.name && payload.name !== 'Apple User');
    if (hasValidNewName && isApplePlaceholderName(user.name, user.email || payload.email)) {
      update.name = payload.name;
    }
    if (!user.email && payload.email) update.email = payload.email;
    if (!user.email_verified && payload.email) update.email_verified = true;
    if (normalizedPhone && !user.phone) {
      const conflict = await prisma.user.findFirst({
        where: { phone: normalizedPhone, user_id: { not: user.user_id } },
        select: { user_id: true },
      });
      if (!conflict) {
        update.phone = normalizedPhone;
        update.phone_verified_at = new Date();
      }
    }
    if (gender && !user.gender) update.gender = gender;
    if (dob && !user.date_of_birth) update.date_of_birth = dob;

    user = await prisma.user.update({
      where: { user_id: user.user_id },
      data: update,
      include: { host_profile: true },
    });

    const token = signAccessToken(user.user_id, user.email || `${payload.sub}@appleid`, 'FULL_SESSION');
    if (meta) {
      await recordUserSessionAndAttribution(user.user_id, token, meta, { method: 'apple' });
    }

    return {
      user,
      token,
      has_phone: Boolean(user.phone && user.phone_verified_at),
      is_new_user: false,
    };
  }

  // 2. Not found by apple_sub. If email is provided, check if account already exists by email.
  if (payload.email) {
    const existingByEmail = await prisma.user.findUnique({
      where: { email: payload.email },
      include: { host_profile: true },
    });

    if (existingByEmail) {
      // 2a. Reject conflicting subject
      if (existingByEmail.apple_sub && existingByEmail.apple_sub !== payload.sub) {
        throw httpError(409, 'This email is already associated with another Apple account.');
      }

      if (existingByEmail.account_status && existingByEmail.account_status !== 'ACTIVE') {
        throw httpError(403, 'Account is suspended or deactivated');
      }

      if (!mayAutoLinkByEmail(existingByEmail, 'apple')) {
        throw httpError(409, UNVERIFIED_EMAIL_ACCOUNT_EXISTS);
      }

      // 2b. Auto-link the Apple identity to existing account
      const update: Record<string, unknown> = {
        apple_sub: payload.sub,
        last_login_at: new Date(),
      };
      const hasValidNewName = Boolean(payload.name && payload.name !== 'Apple User');
      if (hasValidNewName && isApplePlaceholderName(existingByEmail.name, existingByEmail.email || payload.email)) {
        update.name = payload.name;
      }
      if (!existingByEmail.email_verified) update.email_verified = true;
      if (normalizedPhone && !existingByEmail.phone) {
        const conflict = await prisma.user.findFirst({
          where: { phone: normalizedPhone, user_id: { not: existingByEmail.user_id } },
          select: { user_id: true },
        });
        if (!conflict) {
          update.phone = normalizedPhone;
          update.phone_verified_at = new Date();
        }
      }
      if (gender && !existingByEmail.gender) update.gender = gender;
      if (dob && !existingByEmail.date_of_birth) update.date_of_birth = dob;

      const linkedAccount = (await prisma.user.update({
        where: { user_id: existingByEmail.user_id },
        data: update,
        include: { host_profile: true },
      })) as any;

      const linkedEmail = linkedAccount.email || payload.email;
      logger.info(`Auto-linked Apple identity to existing account for ${linkedEmail}`);

      const token = signAccessToken(linkedAccount.user_id, linkedEmail, 'FULL_SESSION');
      if (meta) {
        await recordUserSessionAndAttribution(linkedAccount.user_id, token, meta, { method: 'apple' });
      }

      return {
        user: linkedAccount,
        token,
        has_phone: Boolean(linkedAccount.phone && linkedAccount.phone_verified_at),
        is_new_user: false,
      };
    }
  }

  // 3. Neither apple_sub nor email exists: Create fresh Apple user
  const newUserId = genUserId();
  const userEmail = payload.email || `${payload.sub.toLowerCase()}@privaterelay.appleid.com`;
  let safePhone: string | null = null;
  if (normalizedPhone) {
    const conflict = await prisma.user.findFirst({
      where: { phone: normalizedPhone },
      select: { user_id: true },
    });
    if (!conflict) safePhone = normalizedPhone;
  }

  user = await prisma.user.create({
    data: {
      user_id: newUserId,
      email: userEmail,
      name: payload.name || 'Apple User',
      picture: '',
      role: 'user',
      auth_provider: 'apple',
      apple_sub: payload.sub,
      email_verified: Boolean(payload.email),
      phone: safePhone,
      phone_verified_at: safePhone ? new Date() : null,
      gender: gender || null,
      date_of_birth: dob || null,
      profile_completed_at: new Date(),
      last_login_at: new Date(),
    },
    include: { host_profile: true },
  });

  logger.info(`New Apple account created for ${userEmail} — queuing welcome email`);
  if (payload.email) {
    runBackground(sendWelcomeEmail(payload.email, payload.name || 'Apple User'), `Welcome email failed for ${payload.email}`);
  }

  const token = signAccessToken(user.user_id, userEmail, 'FULL_SESSION');
  if (meta) {
    await recordUserSessionAndAttribution(user.user_id, token, meta, {
      method: 'apple',
      is_signup: true,
    });
  }

  return {
    user,
    token,
    has_phone: Boolean(user.phone && user.phone_verified_at),
    is_new_user: true,
  };
}

export async function appleAuth(
  credential: string,
  extra?: { name?: string | null; email?: string | null; phone?: string | null; gender?: string | null; date_of_birth?: string | null },
  meta?: ClientMetadata
): Promise<ServiceResult<{ user: Record<string, unknown>; token: string; is_new_user?: boolean }>> {
  try {
    const payload = await verifyAppleIdToken(credential, {
      name: extra?.name ?? undefined,
      email: extra?.email ?? undefined,
    });
    const result = await resolveAppleIdentityCore(payload, meta, extra);
    return [{ user: stripUser(result.user, result.user.host_profile), token: result.token, is_new_user: result.is_new_user }, null, 200];
  } catch (err: any) {
    const statusCode = err.statusCode || 401;
    const message = err.message || 'Apple authentication failed';
    return [null, message, statusCode];
  }
}

export async function setUserPhoneDirect(
  userId: string,
  rawPhone: string,
  otp: { reqId: string; code: string },
  extra?: { gender?: string | null; date_of_birth?: string | null }
): Promise<ServiceResult<{ user: Record<string, unknown> }>> {
  try {
    const { normalizedPhone, gender, dob } = parseSocialProfileExtra({
      phone: rawPhone,
      gender: extra?.gender,
      date_of_birth: extra?.date_of_birth,
    });

    if (!normalizedPhone) {
      throw httpError(400, 'Invalid mobile phone number.');
    }

    const conflict = await prisma.user.findFirst({
      where: { phone: normalizedPhone, user_id: { not: userId } },
      select: { user_id: true },
    });
    if (conflict) {
      throw httpError(409, 'This mobile number is already linked to another account.');
    }

    // A stored phone is a login identity, so it must be proven by OTP.
    const verified = await Msg91Service.verifyOtp(otp.reqId, otp.code, normalizedPhone);
    const verifiedPhone = verified.phone || normalizedPhone;

    const update: Record<string, unknown> = {
      phone: verifiedPhone,
      phone_verified_at: new Date(),
    };
    if (gender) update.gender = gender;
    if (dob) update.date_of_birth = dob;

    const user = await prisma.user.update({
      where: { user_id: userId },
      data: update,
      include: { host_profile: true },
    });

    return [{ user: stripUser(user, user.host_profile) }, null, 200];
  } catch (err: any) {
    const statusCode = err.statusCode || 400;
    const message = err.message || 'Failed to update mobile number.';
    return [null, message, statusCode];
  }
}

export interface ExplicitLinkAppleParams {
  userId?: string;
  email?: string;
  password?: string;
  credential: string;
  extra?: { name?: string; email?: string };
  meta?: ClientMetadata;
}

export async function linkAppleAccount(
  params: ExplicitLinkAppleParams
): Promise<ServiceResult<{ user: Record<string, unknown>; token: string }>> {
  try {
    const payload = await verifyAppleIdToken(params.credential, params.extra);

    let user: any = null;
    if (params.userId) {
      user = await prisma.user.findUnique({
        where: { user_id: params.userId },
        include: { host_profile: true },
      });
      if (!user) {
        throw httpError(404, 'User account not found.');
      }
    } else if (params.email && params.password) {
      const normalizedEmail = params.email.toLowerCase().trim();
      user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
        include: { host_profile: true },
      });
      if (!user || !user.password_hash) {
        throw httpError(401, 'Invalid email or password.');
      }
      const valid = await verifyPassword(params.password, user.password_hash);
      if (!valid) {
        throw httpError(401, 'Invalid email or password.');
      }
    } else {
      throw httpError(400, 'Appropriate ownership proof (active session or password) is required to link this account.');
    }

    if (user.account_status && user.account_status !== 'ACTIVE') {
      throw httpError(403, 'Account is suspended or deactivated');
    }

    if (user.apple_sub && user.apple_sub !== payload.sub) {
      throw httpError(409, 'Your account is already linked to a different Apple account.');
    }

    const existingWithSub = await prisma.user.findUnique({
      where: { apple_sub: payload.sub },
    });
    if (existingWithSub && existingWithSub.user_id !== user.user_id) {
      throw httpError(409, 'This Apple account is already linked to another user.');
    }

    const updatedUser = await prisma.user.update({
      where: { user_id: user.user_id },
      data: {
        apple_sub: payload.sub,
        email_verified: true,
        ...(user.email || !payload.email ? {} : { email: payload.email }),
        last_login_at: new Date(),
      },
      include: { host_profile: true },
    });

    const token = signAccessToken(updatedUser.user_id, updatedUser.email || payload.email || `${payload.sub}@appleid`, 'FULL_SESSION');
    if (params.meta) {
      await recordUserSessionAndAttribution(updatedUser.user_id, token, params.meta, {
        method: 'apple_link',
      });
    }

    return [{ user: stripUser(updatedUser, updatedUser.host_profile), token }, null, 200];
  } catch (err: any) {
    const statusCode = err.statusCode || 400;
    const message = err.message || 'Failed to link Apple account.';
    return [null, message, statusCode];
  }
}

// -----------------------------------------------------------------------------
// Registration with OTP verification
//
// Contract:
//   1) initiateRegistration({email,name})  { pending_id, ok } (sends OTP)
//   2) verifyRegistrationOtp({email,otp})  { registration_token }
//   3) completeRegistration({registration_token, password})  { user, token }
//
// Registration state lives in `pending_registrations`. A single row per email
// is reused (previous unconsumed rows are deleted on re-initiate) so users
// can restart the flow at any time. OTP expires in 10 min, registration_token
// in 15 min after verification. Both are single-use.
// -----------------------------------------------------------------------------

function generateOtp(): string {
  return String(crypto.randomInt(100000, 1000000));
}

export async function initiateRegistration(
  email: string,
  name: string,
): Promise<ServiceResult<{ ok: true; delivery: 'email' | 'log' }>> {
  const emailCheck = validateEmailAddress(email);
  if (!emailCheck.valid) {
    return [null, emailCheck.error || 'Please enter a valid email address.'];
  }
  const lower = (emailCheck.normalized || email).trim().toLowerCase();
  const existingUser = await prisma.user.findUnique({ where: { email: lower } });
  if (existingUser) return [null, 'Email already registered'];

  const otp = generateOtp();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  // Wipe any prior pending row for this email — single-flight per address.
  await prisma.pendingRegistration.deleteMany({ where: { email: lower } });
  await clearLocalOtpAttempts('register', lower);
  await prisma.pendingRegistration.create({
    data: {
      email: lower,
      name: name.trim(),
      otp,
      otp_expires_at: expiresAt,
    },
  });

  // If Resend is configured, send the email. Otherwise log so tests + local
  // dev still work without external configuration. Never expose the OTP in
  // the API response body regardless of delivery mode.
  if (emailIsConfigured()) {
    try {
      await sendVerificationOtpEmail(lower, otp);
      logger.info({ email: lower }, 'Registration OTP sent via Resend');
      return [{ ok: true, delivery: 'email' }, null];
    } catch (err) {
      logger.error({ err }, 'Failed to send registration OTP email');
      // Never silently claim "sent" in real environments — surface the failure
      // so the UI can show it. Only the test sandbox falls back to logs.
      if (env.NODE_ENV !== 'test') {
        return [null, 'Failed to send the verification email. Please try again.'];
      }
    }
  }
  logger.warn({ email: lower, otp }, '[DEV] Registration OTP (email not configured)');
  return [{ ok: true, delivery: 'log' }, null];
}

export async function verifyRegistrationOtp(
  email: string,
  otp: string,
): Promise<ServiceResult<{ registration_token: string }>> {
  const lower = email.trim().toLowerCase();
  if (!(await countLocalOtpAttempt('register', lower))) {
    return [null, TOO_MANY_OTP_ATTEMPTS];
  }
  const pending = await prisma.pendingRegistration.findFirst({
    where: { email: lower, otp, consumed: false },
    orderBy: { created_at: 'desc' },
  });
  if (!pending) return [null, 'Invalid OTP'];
  await clearLocalOtpAttempts('register', lower);
  if (!pending.otp_expires_at || pending.otp_expires_at.getTime() < Date.now()) return [null, 'OTP has expired'];

  const token = crypto.randomBytes(32).toString('base64url');
  const tokenExpiry = new Date(Date.now() + 15 * 60 * 1000);
  await prisma.pendingRegistration.update({
    where: { id: pending.id },
    data: {
      otp_verified: true,
      registration_token: token,
      token_expires_at: tokenExpiry,
    },
  });
  return [{ registration_token: token }, null];
}

export async function completeRegistration(
  registrationToken: string,
  password: string,
  meta?: ClientMetadata,
  accountType?: 'USER' | 'TOUR_OPERATOR'
): Promise<ServiceResult<{ user: Record<string, unknown>; token: string }>> {
  const pending = await prisma.pendingRegistration.findUnique({
    where: { registration_token: registrationToken },
  });
  if (!pending || pending.consumed || !pending.otp_verified) {
    return [null, 'Invalid or expired registration token'];
  }
  if (!pending.token_expires_at || pending.token_expires_at.getTime() < Date.now()) {
    return [null, 'Registration token expired — please restart signup'];
  }

  if (!pending.email || !pending.name) {
    return [null, 'Invalid registration record'];
  }

  // The legacy password setup endpoint cannot create regular traveler accounts.
  if (accountType !== 'TOUR_OPERATOR') {
    return [null, 'Please complete OTP signup with a verified mobile number and your profile details.'];
  }

  // Race guard: email might have been claimed between OTP verify + completion.
  const already = await prisma.user.findUnique({ where: { email: pending.email } });
  if (already) {
    await prisma.pendingRegistration.update({
      where: { id: pending.id },
      data: { consumed: true },
    });
    return [null, 'Email already registered'];
  }

  const isOperator = accountType === 'TOUR_OPERATOR';
  const userId = genUserId();
  const now = new Date();
  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      if (typeof tx.pendingRegistration?.updateMany === 'function') {
        const consumeRes = await tx.pendingRegistration.updateMany({
          where: { id: pending.id, consumed: false },
          data: { consumed: true },
        });
        if (consumeRes.count !== 1) {
          throw new Error('Invalid or expired registration token (already consumed)');
        }
      } else if (tx.pendingRegistration?.update) {
        await tx.pendingRegistration.update({
          where: { id: pending.id },
          data: { consumed: true },
        });
      }

      const user = await tx.user.create({
        data: {
          user_id: userId,
          email: pending.email!,
          name: pending.name!,
          password_hash: await hashPassword(password),
          picture: '',
          role: isOperator ? 'host' : 'user',
          auth_provider: 'email',
          email_verified: true, // OTP == proof of email ownership
          profile_completed_at: now,
          created_at: now,
        },
      });

      let hp = null;
      if (isOperator) {
        hp = await tx.hostProfile.create({
          data: {
            user_id: userId,
            status: 'draft',
            host_type: 'business',
            professional_type: 'TOUR_OPERATOR',
            step_completed: 1,
          },
        });
      }

      return { user, hostProfile: hp };
    });
  } catch (txErr: any) {
    return [null, txErr?.message || 'Registration completion failed'];
  }

  const token = signAccessToken(userId, pending.email);
  await recordUserSessionAndAttribution(userId, token, meta, { method: 'password', is_signup: true });
  if (isOperator) {
    runBackground(AgencyEmailService.sendOperatorWelcomeEmail({ to: pending.email, operatorName: pending.name }), `Operator welcome email failed for ${pending.email}`);
  } else {
    runBackground(sendWelcomeEmail(pending.email, pending.name), `Welcome email failed for ${pending.email}`);
  }
  return [{ user: stripUser(created.user, created.hostProfile), token }, null];
}

export async function resendRegistrationOtp(email: string): Promise<ServiceResult<{ ok: true; delivery: 'email' | 'log' }>> {
  const lower = email.trim().toLowerCase();
  const pending = await prisma.pendingRegistration.findFirst({
    where: { email: lower, consumed: false },
    orderBy: { created_at: 'desc' },
  });
  if (!pending) return [null, 'No registration in progress — start again'];

  const otp = generateOtp();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await prisma.pendingRegistration.update({
    where: { id: pending.id },
    data: { otp, otp_expires_at: expiresAt, otp_verified: false, registration_token: null, token_expires_at: null },
  });

  if (emailIsConfigured()) {
    try {
      await sendVerificationOtpEmail(lower, otp);
      return [{ ok: true, delivery: 'email' }, null];
    } catch (err) {
      logger.error({ err }, 'Failed to resend registration OTP email');
      if (env.NODE_ENV !== 'test') {
        return [null, 'Failed to send the verification email. Please try again.'];
      }
    }
  }
  logger.warn({ email: lower, otp }, '[DEV] Resent registration OTP (email not configured)');
  return [{ ok: true, delivery: 'log' }, null];
}
