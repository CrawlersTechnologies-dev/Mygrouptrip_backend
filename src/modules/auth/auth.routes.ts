import { createHash } from 'node:crypto';
import { assertOperatorContactsAvailable } from './operator-contact.service.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  RegisterIn,
  LoginIn,
  LookupIn,
  ForgotIn,
  VerifyOtpIn,
  ResetIn,
  GoogleAuthIn,
  GoogleLinkIn,
  AppleAuthIn,
  AppleLinkIn,
  SetDirectPhoneIn,
  RegisterInitiateIn,
  RegisterVerifyOtpIn,
  RegisterCompleteIn,
  RegisterPhoneSendIn,
  RegisterPhoneVerifyIn,
  RegisterEmailSendIn,
  RegisterEmailVerifyIn,
} from '../../validators/schemas.js';
import { validateEmailAddress } from '../../validators/email.validator.js';
import {
  registerUser,
  loginUser,
  lookupIdentifier,
  createResetOtp,
  verifyResetOtp,
  resetPassword,
  googleAuth,
  linkGoogleAccount,
  appleAuth,
  linkAppleAccount,
  setUserPhoneDirect,
  initiateRegistration,
  verifyRegistrationOtp,
  completeRegistration,
  resendRegistrationOtp,
  sendRegistrationPhoneOtp,
  verifyRegistrationPhone,
  recordUserSessionAndAttribution,
  recordLoginEvent,
  stripUser,
  checkOtpLoginStatus,
  type ClientMetadata,
} from './auth.service.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { ACCOUNT_TYPES, AccountType, resolveHostClassification } from './auth.constants.js';

import { setAuthCookie, clearAuthCookie, authGuard, requireUser, extractToken, authenticateFromToken } from '../../middleware/auth.js';
import { revokeToken, revokeAllUserSessions } from './session-revocation.service.js';
import { recordSystemAudit } from '../admin/audit.service.js';
import { signAccessToken } from '../../utils/jwt.js';
import { rateLimit } from '../../utils/rateLimit.js';
import { httpError } from '../../utils/httpError.js';

import bcrypt from 'bcryptjs';
import { env } from '../../config/env.js';
import { Msg91Service } from '../../services/msg91.service.js';
import { IdentityService } from './identity.service.js';

function extractClientMetadata(request: FastifyRequest): ClientMetadata {
  const body = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>;
  const userAgent = (request.headers['user-agent'] as string) || undefined;
  const ip = (request.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || request.ip || undefined;
  const referer = (request.headers['referer'] as string) || undefined;
  const platformHeader = ((request.headers['x-app-platform'] as string) || '').toLowerCase() || undefined;
  const appVersionHeader = (request.headers['x-app-version'] as string) || undefined;
  const osHeader = (request.headers['x-app-os'] as string) || undefined;
  const deviceModelHeader = (request.headers['x-device-model'] as string) || (body.device_model as string) || undefined;
  const deviceTypeHeader = ((request.headers['x-device-type'] as string) || '').toLowerCase() || undefined;

  let derivedDevice = deviceTypeHeader || (body.device_type as string) || 'desktop';
  let derivedOS: string | undefined = osHeader || (body.os as string);
  let derivedBrowser: string | undefined = (body.browser as string);

  const bodyPlatform = ((body.platform as string) || '').toLowerCase();
  const isMobilePlatform =
    platformHeader === 'android' ||
    platformHeader === 'ios' ||
    platformHeader === 'mobile' ||
    deviceTypeHeader === 'mobile' ||
    bodyPlatform === 'android' ||
    bodyPlatform === 'ios' ||
    body.device_type === 'mobile';

  if (isMobilePlatform) {
    derivedDevice = 'mobile';
    const osName = platformHeader === 'ios' || bodyPlatform === 'ios' ? 'iOS' : 'Android';
    const baseOS = (osHeader || (body.os as string) || osName).replace(/\s*\([^)]*\)\s*/g, '').trim();
    if (deviceModelHeader && !baseOS.toLowerCase().includes(deviceModelHeader.toLowerCase())) {
      derivedOS = `${baseOS} • ${deviceModelHeader}`;
    } else {
      derivedOS = baseOS;
    }
    derivedBrowser = appVersionHeader ? `App v${appVersionHeader}` : 'Mobile App';
  } else if (userAgent) {
    const ua = userAgent.toLowerCase();
    if (ua.includes('mygrouptrip-app') || ua.includes('okhttp') || ua.includes('cfnetwork') || ua.includes('expo') || ua.includes('reactnative')) {
      derivedDevice = 'mobile';
      derivedBrowser = appVersionHeader ? `Mobile App v${appVersionHeader}` : 'Mobile App';
      if (osHeader) derivedOS = osHeader;
      else if (ua.includes('ios') || ua.includes('iphone') || ua.includes('ipad') || ua.includes('cfnetwork') || ua.includes('darwin')) derivedOS = 'iOS';
      else if (ua.includes('android') || ua.includes('okhttp')) derivedOS = 'Android';
    } else {
      if (ua.includes('ipad') || ua.includes('tablet')) derivedDevice = 'tablet';
      else if (ua.includes('mobile') || ua.includes('android') || ua.includes('iphone')) derivedDevice = 'mobile';

      if (ua.includes('iphone') || ua.includes('ipad')) derivedOS = 'iOS';
      else if (ua.includes('android')) derivedOS = 'Android';
      else if (ua.includes('macintosh') || ua.includes('mac os')) derivedOS = 'macOS';
      else if (ua.includes('windows')) derivedOS = 'Windows';
      else if (ua.includes('linux')) derivedOS = 'Linux';

      if (ua.includes('edg')) derivedBrowser = 'Edge';
      else if (ua.includes('opr') || ua.includes('opera')) derivedBrowser = 'Opera';
      else if (ua.includes('chrome')) derivedBrowser = 'Chrome';
      else if (ua.includes('firefox')) derivedBrowser = 'Firefox';
      else if (ua.includes('safari') && !ua.includes('chrome')) derivedBrowser = 'Safari';
    }
  }

  return {
    platform: (body.platform as string) || platformHeader || (derivedDevice === 'mobile' ? 'mobile_web' : 'web'),
    device_type: (body.device_type as string) || derivedDevice,
    os: (body.os as string) || derivedOS,
    device_model: deviceModelHeader,
    device_brand: (request.headers['x-device-brand'] as string) || (body.device_brand as string) || undefined,
    browser: (body.browser as string) || derivedBrowser,
    app_version: (body.app_version as string) || appVersionHeader,
    user_agent: (body.user_agent as string) || userAgent,
    ip_address: ip,
    session_id: body.session_id as string | undefined,
    anonymous_id: body.anonymous_id as string | undefined,
    source: (body.source as string) || (isMobilePlatform ? 'mobile_app' : undefined),
    medium: (body.medium as string) || (isMobilePlatform ? 'app' : undefined),
    campaign: (body.campaign as string) || undefined,
    term: (body.term as string) || undefined,
    content: (body.content as string) || undefined,
    landing_page: (body.landing_page as string) || undefined,
    referrer: (body.referrer as string) || referer,
    first_source: body.first_source as string | undefined,
    first_medium: body.first_medium as string | undefined,
    first_campaign: body.first_campaign as string | undefined,
    first_referrer: body.first_referrer as string | undefined,
    first_landing_page: body.first_landing_page as string | undefined,
    first_device: body.first_device as string | undefined,
    first_os: body.first_os as string | undefined,
    first_browser: body.first_browser as string | undefined,
  };
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post('/register', async (request: FastifyRequest, reply: FastifyReply) => {
    await rateLimit('register', 5, 300, request);
    const data = RegisterIn.parse(request.body);
    const meta = extractClientMetadata(request);
    const [result, err] = await registerUser(
      data.email,
      data.password,
      data.name,
      meta,
      data.account_type,
      data.phone,
      data.agency_name,
      data.registration_token,
      { phoneToken: data.phone_token, emailToken: data.email_token },
      { dateOfBirth: data.date_of_birth, gender: data.gender }
    );
    if (err || !result) throw httpError(400, err ?? 'Registration failed');
    recordSystemAudit({
      action: 'REGISTER_COMPLETE',
      target_type: 'USER',
      target_id: String((result.user as any).user_id || data.email || ''),
      details: `Account created for ${(result.user as any).email || (result.user as any).phone || 'new user'}`,
      ip_address: request.ip,
    });
    setAuthCookie(reply, result.token);
    return result;
  });

  app.post('/lookup', async (request: FastifyRequest) => {
    await rateLimit('auth_lookup', 20, 60, request);
    const data = LookupIn.parse(request.body);
    const [result, err] = await lookupIdentifier(data.identifier, data.partner_portal);
    if (err || !result) throw httpError(400, err ?? 'Lookup failed');
    return result;
  });

  app.post('/login', async (request: FastifyRequest, reply: FastifyReply) => {
    await rateLimit('login', 10, 60, request, (request.body as { identifier?: string; email?: string })?.identifier || (request.body as { identifier?: string; email?: string })?.email);
    const data = LoginIn.parse(request.body);
    const meta = extractClientMetadata(request);
    const identifier = (data.identifier || data.email) as string;
    const [result, err] = await loginUser(identifier, data.password, meta);
    if (err || !result) {
      recordSystemAudit({
        action: 'LOGIN_FAILED',
        target_type: 'USER',
        target_id: identifier,
        details: err ?? undefined,
        ip_address: request.ip,
      });
      throw httpError(401, err ?? 'Invalid email, phone number, or password');
    }
    recordSystemAudit({
      action: 'LOGIN_SUCCESS',
      target_type: 'USER',
      target_id: String((result.user as any).user_id || identifier),
      details: `${identifier} authenticated`,
      ip_address: request.ip,
    });
    setAuthCookie(reply, result.token);
    return result;
  });

  app.post('/logout', async (request: FastifyRequest, reply: FastifyReply) => {
    const token = extractToken(request);
    if (token) {
      await revokeToken(token);
    }
    clearAuthCookie(reply);
    return { ok: true };
  });

  app.post('/logout-all', { preHandler: authGuard }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(request);
    await revokeAllUserSessions(user.user_id);
    clearAuthCookie(reply);
    return { ok: true, message: 'All active sessions have been invalidated.' };
  });

  app.get('/me', { preHandler: authGuard }, async (request) => {
    const user = requireUser(request);
    const meta = extractClientMetadata(request);
    const token = extractToken(request);
    if (token && meta) {
      recordUserSessionAndAttribution(user.user_id, token, meta).catch(() => { });
    }

    const hostProfile = await prisma.hostProfile.findFirst({ where: { user_id: user.user_id } });
    return stripUser(user, hostProfile);
  });

  app.post('/forgot-password', async (request: FastifyRequest) => {
    await rateLimit('forgot', 3, 300, request, (request.body as { identifier?: string; email?: string; phone?: string })?.identifier || (request.body as { identifier?: string; email?: string; phone?: string })?.email || (request.body as { identifier?: string; email?: string; phone?: string })?.phone);
    const data = ForgotIn.parse(request.body);
    const identifier = (data.identifier || data.email || data.phone) as string;
    if (identifier.includes('@')) {
      const emailCheck = validateEmailAddress(identifier);
      if (!emailCheck.valid) {
        throw httpError(400, emailCheck.error || 'Please enter a valid email address.');
      }
    }
    const ok = await createResetOtp(identifier);
    if (!ok) throw httpError(400, 'Failed to process request');
    return { ok: true, message: 'If an account exists, we have sent a verification code.' };
  });

  app.post('/verify-otp', async (request: FastifyRequest) => {
    await rateLimit('verify_otp', 5, 300, request, (request.body as { identifier?: string; email?: string; phone?: string })?.identifier || (request.body as { identifier?: string; email?: string; phone?: string })?.email || (request.body as { identifier?: string; email?: string; phone?: string })?.phone);
    const data = VerifyOtpIn.parse(request.body);
    const identifier = (data.identifier || data.email || data.phone) as string;
    const [result, err] = await verifyResetOtp(identifier, data.otp);
    if (err) throw httpError(400, err);
    return result;
  });

  app.post('/reset-password', async (request: FastifyRequest, reply: FastifyReply) => {
    await rateLimit('reset:ip', 20, 300, request);
    const data = ResetIn.parse(request.body);
    // Isolate verified reset sessions without storing raw reset tokens in limiter keys.
    const resetKey = createHash('sha256').update(data.token).digest('hex');
    await rateLimit('reset', 3, 300, request, resetKey);
    const [result, err] = await resetPassword(data.token, data.password);
    if (err || !result) throw httpError(400, err || 'Failed to reset password');
    if (result.token) {
      setAuthCookie(reply, result.token);
      const meta = extractClientMetadata(request);
      if (result.user && (result.user as any).user_id) {
        await recordUserSessionAndAttribution((result.user as any).user_id, result.token, meta, { method: 'password_reset' });
        recordSystemAudit({
          action: 'PASSWORD_RESET',
          target_type: 'USER',
          target_id: String((result.user as any).user_id),
          details: 'Password reset completed via verification token',
          ip_address: request.ip,
        });
      }
    }
    return result;
  });

  app.post('/google', async (request: FastifyRequest, reply: FastifyReply) => {
    await rateLimit('google_auth', 10, 60, request);
    const data = GoogleAuthIn.parse(request.body);
    const meta = extractClientMetadata(request);
    const [result, err, statusCode] = await googleAuth(data.credential, {
      phone: data.phone,
      gender: data.gender,
      date_of_birth: data.date_of_birth,
    }, meta);
    if (err || !result) throw httpError(statusCode || 401, err ?? 'Google authentication failed');
    setAuthCookie(reply, result.token);
    const hasPhone = Boolean((result.user as any).phone && (result.user as any).phone_verified_at);
    return { ...result, has_phone: hasPhone };
  });

  app.post('/google/link', async (request: FastifyRequest, reply: FastifyReply) => {
    await rateLimit('google_link', 5, 300, request);
    const data = GoogleLinkIn.parse(request.body);
    const meta = extractClientMetadata(request);

    let userId: string | undefined;
    try {
      const token = extractToken(request);
      if (token) {
        const authUser = await authenticateFromToken(token);
        if (authUser) userId = authUser.user_id;
      }
    } catch { /* best-effort: tolerate failure */ }

    const [result, err, statusCode] = await linkGoogleAccount({
      userId,
      email: data.email,
      password: data.password,
      credential: data.credential,
      meta,
    });
    if (err || !result) throw httpError(statusCode || 400, err ?? 'Failed to link Google account.');
    setAuthCookie(reply, result.token);
    return result;
  });

  app.post('/apple', async (request: FastifyRequest, reply: FastifyReply) => {
    await rateLimit('apple_auth', 10, 60, request);
    const data = AppleAuthIn.parse(request.body);
    const meta = extractClientMetadata(request);
    const [result, err, statusCode] = await appleAuth(data.credential, {
      name: data.name,
      email: data.email,
      phone: data.phone,
      gender: data.gender,
      date_of_birth: data.date_of_birth,
    }, meta);
    if (err || !result) throw httpError(statusCode || 401, err ?? 'Apple authentication failed');
    setAuthCookie(reply, result.token);
    const hasPhone = Boolean((result.user as any).phone && (result.user as any).phone_verified_at);
    return { ...result, has_phone: hasPhone };
  });

  app.post('/phone/set-direct', async (request: FastifyRequest) => {
    const token = extractToken(request);
    if (!token) throw httpError(401, 'Authentication token required');
    const authUser = await authenticateFromToken(token);
    if (!authUser) throw httpError(401, 'Invalid or expired session');
    await rateLimit('phone_set_direct', 10, 300, request, authUser.user_id);

    const data = SetDirectPhoneIn.parse(request.body);
    const [result, err, statusCode] = await setUserPhoneDirect(authUser.user_id, data.phone, {
      reqId: data.reqId,
      code: data.code,
    }, {
      gender: data.gender,
      date_of_birth: data.date_of_birth,
    });
    if (err || !result) throw httpError(statusCode || 400, err ?? 'Failed to update phone number');
    return result;
  });

  app.post('/apple/link', async (request: FastifyRequest, reply: FastifyReply) => {
    await rateLimit('apple_link', 5, 300, request);
    const data = AppleLinkIn.parse(request.body);
    const meta = extractClientMetadata(request);

    let userId: string | undefined;
    try {
      const token = extractToken(request);
      if (token) {
        const authUser = await authenticateFromToken(token);
        if (authUser) userId = authUser.user_id;
      }
    } catch { /* best-effort */ }

    const [result, err, statusCode] = await linkAppleAccount({
      userId,
      email: data.email,
      password: data.password,
      credential: data.credential,
      extra: { name: data.name, email: data.email },
      meta,
    });
    if (err || !result) throw httpError(statusCode || 400, err ?? 'Failed to link Apple account.');
    setAuthCookie(reply, result.token);
    return result;
  });

  app.post('/register/initiate', async (request: FastifyRequest) => {
    await rateLimit('register_initiate', 5, 300, request, (request.body as { email?: string })?.email);
    const data = RegisterInitiateIn.parse(request.body);
    const [result, err] = await initiateRegistration(data.email, data.name);
    if (err || !result) throw httpError(400, err ?? 'Failed to initiate registration');
    return result;
  });

  app.post('/register/verify-otp', async (request: FastifyRequest) => {
    await rateLimit('register_verify_otp', 10, 300, request, (request.body as { email?: string })?.email);
    const data = RegisterVerifyOtpIn.parse(request.body);
    const [result, err] = await verifyRegistrationOtp(data.email, data.otp);
    if (err || !result) throw httpError(400, err ?? 'Invalid or expired OTP');
    return result;
  });

  app.post('/register/complete', async (request: FastifyRequest, reply: FastifyReply) => {
    await rateLimit('register_complete', 5, 300, request);
    const data = RegisterCompleteIn.parse(request.body);
    const meta = extractClientMetadata(request);
    const [result, err] = await completeRegistration(data.registration_token, data.password, meta, data.account_type);
    if (err || !result) throw httpError(400, err ?? 'Registration completion failed');
    recordSystemAudit({
      action: 'REGISTER_COMPLETE',
      target_type: 'USER',
      target_id: String((result.user as any).user_id || ''),
      details: 'Account created via email OTP flow',
      ip_address: request.ip,
    });
    setAuthCookie(reply, result.token);
    return result;
  });

  // Second identifier during OTP signup: the phone after an email signup, or the
  // optional email after a phone signup. Each returns a proof token for /register.
  app.post('/register/phone/send', async (request: FastifyRequest) => {
    const data = RegisterPhoneSendIn.parse(request.body);
    if (env.NODE_ENV !== 'test') {
      await rateLimit('register_phone_send', 5, 300, request, data.phone);
    }
    const [result, err] = await sendRegistrationPhoneOtp(data.phone);
    if (err || !result) {
      throw httpError(/already registered/i.test(err || '') ? 409 : 400, err ?? 'Failed to send the verification code.');
    }
    return { success: true, message: 'Verification code sent', ...result };
  });

  app.post('/register/phone/verify', async (request: FastifyRequest) => {
    const data = RegisterPhoneVerifyIn.parse(request.body);
    if (env.NODE_ENV !== 'test') {
      await rateLimit('register_phone_verify', 10, 300, request, data.phone);
    }
    const [result, err] = await verifyRegistrationPhone(data.phone, data.code, data.reqId);
    if (err || !result) {
      throw httpError(/already registered/i.test(err || '') ? 409 : 400, err ?? 'Invalid or expired verification code.');
    }
    return { verified: true, ...result };
  });

  app.post('/register/email/send', async (request: FastifyRequest) => {
    const data = RegisterEmailSendIn.parse(request.body);
    const emailCheck = validateEmailAddress(data.email);
    if (!emailCheck.valid) {
      throw httpError(400, emailCheck.error || 'Please enter a valid email address.');
    }
    if (env.NODE_ENV !== 'test') {
      await rateLimit('register_email_send', 5, 300, request, data.email);
    }
    const [result, err] = await initiateRegistration(data.email, '');
    if (err || !result) {
      if (err === 'Email already registered') {
        throw httpError(409, 'This email is already registered. Sign in with it instead.');
      }
      throw httpError(502, err ?? 'Failed to send the verification email. Please try again.');
    }
    return { success: true, message: 'Verification code sent to your email address', expires_in: 600 };
  });

  app.post('/register/email/verify', async (request: FastifyRequest) => {
    const data = RegisterEmailVerifyIn.parse(request.body);
    if (env.NODE_ENV !== 'test') {
      await rateLimit('register_email_verify', 10, 300, request, data.email);
    }
    const [result, err] = await verifyRegistrationOtp(data.email, data.code);
    if (err || !result) throw httpError(400, err ?? 'Invalid or expired verification code.');
    return { verified: true, email: data.email, email_token: result.registration_token };
  });

  app.post('/register/resend-otp', async (request: FastifyRequest) => {
    await rateLimit('register_resend_otp', 3, 300, request, (request.body as { email?: string; identifier?: string })?.email || (request.body as { email?: string; identifier?: string })?.identifier);
    const data = ForgotIn.parse(request.body);
    const target = (data.email || data.identifier || '').trim();
    if (!target) throw httpError(400, 'Email address or identifier is required');
    const [result, err] = await resendRegistrationOtp(target);
    if (err || !result) throw httpError(400, err ?? 'Failed to resend OTP');
    return result;
  });

  // ---------------------------------------------------------------------------
  // Unified Mobile OTP & Identity Resolution Routes
  // ---------------------------------------------------------------------------

  const sendOtpHandler = async (request: FastifyRequest, targetOverride?: string) => {
    const body = (request.body || {}) as { phone?: string; identifier?: string; email?: string; channel?: 'sms' | 'whatsapp' };
    const rawTarget = (targetOverride || body.phone || body.identifier || body.email || '').trim();
    if (!rawTarget) throw httpError(400, 'Mobile phone number or email address is required.');
    if (env.NODE_ENV !== 'test') {
      await rateLimit('otp_send', 5, 300, request, rawTarget);
    }

    // If identifier is an email, send an email OTP:
    //   - Existing account  -> password-reset / verification OTP (createResetOtp)
    //   - New account       -> registration OTP (pendingRegistration) so the
    //                          user can actually receive a code and complete signup.
    if (rawTarget.includes('@')) {
      const emailCheck = validateEmailAddress(rawTarget);
      if (!emailCheck.valid) {
        throw httpError(400, emailCheck.error || 'Please enter a valid email address.');
      }
      const lower = (emailCheck.normalized || rawTarget).toLowerCase();
      const existingEmailUser = await prisma.user.findUnique({
        where: { email: lower },
        select: { user_id: true },
      });
      if (existingEmailUser) {
        await createResetOtp(lower);
      } else {
        const [initRes, initErr] = await initiateRegistration(lower, '');
        if (initErr || !initRes) {
          throw httpError(502, initErr || 'Failed to send the verification email. Please try again.');
        }
      }
      return {
        success: true,
        message: 'Verification code sent to your email address',
        channel: 'email',
        expires_in: 600,
      };
    }

    // Route through MSG91 Widget API for phone numbers
    const result = await Msg91Service.sendOtp(rawTarget);
    return {
      success: true,
      message: result.message || 'Verification code sent',
      reqId: result.reqId,
      expires_in: result.expires_in,
    };
  };

  app.post('/otp/send', request => sendOtpHandler(request));
  app.post('/send-otp', request => sendOtpHandler(request));

  app.post('/operator/contact-otp/send', { preHandler: authGuard }, async request => {
    const user = requireUser(request);
    const body = (request.body || {}) as { identifier?: string; email?: string; phone?: string };
    const target = (body.identifier || '').trim();
    if (!target) throw httpError(400, 'Please select an email address or mobile number to verify.');
    if (env.NODE_ENV !== 'test') await rateLimit('operator_contact_otp_send', 5, 300, request);
    // Check both entered contacts before delivering either OTP. Never trust a client-provided user ID.
    await assertOperatorContactsAvailable(user.user_id, { ...body, ...(target.includes('@') ? { email: target } : { phone: target }) });
    return sendOtpHandler(request, target);
  });

  app.post('/otp/retry', async (request: FastifyRequest) => {
    if (env.NODE_ENV !== 'test') {
      await rateLimit('otp_retry', 6, 300, request);
    }
    const body = (request.body || {}) as { reqId?: string; channel?: '11' | '12' | '4' };
    if (!body.reqId) throw httpError(400, 'Verification request ID is required.');
    const result = await Msg91Service.retryOtp(body.reqId, body.channel || '11');
    return { ...result };
  });

  const verifyOtpHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body || {}) as {
      phone?: string;
      email?: string;
      identifier?: string;
      code?: string;
      reqId?: string;
      msg91_response?: any;
      access_token?: string;
    };

    const targetIdentifier = (body.identifier || body.email || body.phone || '').trim();
    if (env.NODE_ENV !== 'test') {
      await rateLimit('otp_verify', 10, 300, request, targetIdentifier);
    }

    // 1. Direct Email OTP verification
    if (targetIdentifier.includes('@') && body.code) {
      const lower = targetIdentifier.toLowerCase().trim();

      // Existing account -> password-reset OTP channnel (login/log-in recovery)
      const existingUser = await prisma.user.findUnique({
        where: { email: lower },
        include: { host_profile: true },
      });

      if (existingUser) {
        const [resetRes, err] = await verifyResetOtp(targetIdentifier, body.code);
        if (err || !resetRes) throw httpError(400, err || 'Invalid or expired verification code.');

        const [recovery, statusErr] = checkOtpLoginStatus(existingUser, existingUser.host_profile);
        if (statusErr) throw httpError(403, statusErr);
        // The OTP proves ownership of this exact inbox. Persist it before issuing a session.
        // Matching the email as well as the ID prevents verifying an address changed concurrently.
        const verifiedUser = existingUser.email_verified ? existingUser : await prisma.user.update({
          where: { user_id: existingUser.user_id, email: lower },
          data: { email_verified: true },
          include: { host_profile: true },
        });
        if (recovery) return { success: true, ...recovery, user: stripUser(verifiedUser, verifiedUser.host_profile) };

        const token = signAccessToken(existingUser.user_id, existingUser.email || targetIdentifier);
        setAuthCookie(reply, token);
        const meta = extractClientMetadata(request);
        await recordUserSessionAndAttribution(existingUser.user_id, token, meta, { method: 'email_otp' });
        recordSystemAudit({
          action: 'LOGIN_SUCCESS',
          target_type: 'USER',
          target_id: existingUser.user_id,
          details: `${lower} authenticated via email OTP`,
          ip_address: request.ip,
        });
        return {
          success: true,
          user: stripUser(verifiedUser, verifiedUser.host_profile),
          token,
          is_new_user: false,
          profile_complete: true,
        };
      }

      // New account email verification: consume the pendingRegistration OTP and
      // hand back a registration_token the frontend uses to complete signup.
      const [regRes, regErr] = await verifyRegistrationOtp(lower, body.code);
      if (regErr || !regRes) throw httpError(400, regErr || 'Invalid or expired verification code.');

      return {
        success: true,
        verified: true,
        registration_token: regRes.registration_token,
        email: lower,
        is_new_user: true,
      };
    }

    // 2. Mobile Phone OTP verification
    const callerPhone = body.phone || (!targetIdentifier.includes('@') ? targetIdentifier : undefined);
    let targetPhone: string | undefined;

    // Direct Server-Side MSG91 Verification (preferred)
    if (body.reqId && body.code) {
      const verifyResult = await Msg91Service.verifyOtp(body.reqId, body.code, callerPhone);
      if (!verifyResult || !verifyResult.phone || !verifyResult.verified) {
        throw httpError(400, 'Invalid or expired verification code.');
      }
      if (callerPhone) {
        const normCaller = Msg91Service.normalizePhone(callerPhone).e164Phone;
        const normVerified = Msg91Service.normalizePhone(verifyResult.phone).e164Phone;
        if (normCaller !== normVerified) {
          throw httpError(400, 'Phone number does not match verified OTP.');
        }
      }
      targetPhone = verifyResult.phone;
    } else if (body.msg91_response || body.access_token) {
      // Client-side widget token verification
      const rawToken =
        body.access_token ||
        (typeof body.msg91_response === 'string'
          ? body.msg91_response
          : body.msg91_response?.token ||
          body.msg91_response?.message ||
          body.msg91_response?.data);

      if (!rawToken || typeof rawToken !== 'string' || rawToken.trim().length <= 20) {
        throw httpError(400, 'Invalid or missing verification access token.');
      }

      let tokenResult: { valid: boolean; phone?: string; error?: string; raw?: any };
      try {
        tokenResult = await Msg91Service.verifyAccessToken(rawToken.trim());
      } catch {
        throw httpError(400, 'Verification provider service unreachable. Please retry.');
      }
      if (!tokenResult.valid) {
        throw httpError(400, tokenResult.error || 'Verification access token is invalid or expired.');
      }
      if (!tokenResult.phone) {
        throw httpError(400, 'Verified phone number could not be determined from access token.');
      }

      if (callerPhone) {
        const normCaller = Msg91Service.normalizePhone(callerPhone).e164Phone;
        const normVerified = Msg91Service.normalizePhone(tokenResult.phone).e164Phone;
        if (normCaller !== normVerified) {
          throw httpError(400, 'Phone number does not match verified token.');
        }
      }

      targetPhone = tokenResult.phone;
    } else if (callerPhone && body.code) {
      const verifyRes = await Msg91Service.verifyOtpByPhone(callerPhone, body.code);
      if (!verifyRes?.verified) throw httpError(400, 'Invalid verification code.');
      targetPhone = verifyRes.phone;
    } else {
      throw httpError(400, 'Verification code or access token is required.');
    }

    if (!targetPhone) {
      throw httpError(400, 'Phone number is required.');
    }

    const result = await IdentityService.resolvePhoneIdentity(targetPhone);
    if (result.user) {
      const [recovery, statusErr] = checkOtpLoginStatus(result.user, (result.user as any).host_profile);
      if (statusErr) throw httpError(403, statusErr);
      if (recovery) return { success: true, ...recovery };
    }
    if (!result.is_new_user && result.profile_complete && result.token) {
      setAuthCookie(reply, result.token);
      const meta = extractClientMetadata(request);
      if (result.user?.user_id) {
        await recordUserSessionAndAttribution(result.user.user_id, result.token, meta, { method: 'phone_otp' });
        recordSystemAudit({
          action: 'LOGIN_SUCCESS',
          target_type: 'USER',
          target_id: result.user.user_id,
          details: `${targetPhone} authenticated via phone OTP`,
          ip_address: request.ip,
        });
      }
    }
    return {
      success: true,
      user: result.user ? stripUser(result.user) : null,
      token: result.token || null,
      is_new_user: result.is_new_user,
      profile_complete: result.profile_complete,
      registration_token: result.registration_token,
    };
  };

  app.post('/otp/verify', verifyOtpHandler);
  app.post('/operator/contact-otp/verify', { preHandler: authGuard }, async (request, reply) => {
    const user = requireUser(request);
    const body = (request.body || {}) as { identifier?: string; email?: string; phone?: string };
    const target = (body.identifier || body.email || body.phone || '').trim();
    if (!target) throw httpError(400, 'Please select an email address or mobile number to verify.');
    await assertOperatorContactsAvailable(user.user_id, { ...body, ...(target.includes('@') ? { email: target } : { phone: target }) });
    return verifyOtpHandler(request, reply);
  });

  app.post('/operator/verify-mobile', { preHandler: authGuard }, async (request: FastifyRequest) => {
    if (env.NODE_ENV !== 'test') {
      await rateLimit('operator_verify_mobile', 6, 300, request);
    }
    const user = requireUser(request);
    const body = (request.body || {}) as {
      phone?: string;
      code?: string;
      reqId?: string;
    };

    if (!body.phone) {
      throw httpError(400, 'Mobile phone number is required.');
    }
    if (!body.code || !body.reqId) {
      throw httpError(400, 'Verification request ID and 6-digit code are required.');
    }

    // 1. Normalize phone server-side to E.164
    const { e164Phone } = Msg91Service.normalizePhone(body.phone);

    await assertOperatorContactsAvailable(user.user_id, { phone: e164Phone });

    // 2. Server-side verification of OTP via MSG91 against the exact normalized phone
    const verifyResult = await Msg91Service.verifyOtp(body.reqId, body.code, e164Phone);
    const verifiedPhone = verifyResult.phone || e164Phone;

    // 3. Uniqueness check & transactional binding
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.user.findFirst({
        where: {
          phone: verifiedPhone,
          user_id: { not: user.user_id },
        },
      });

      if (existing) {
        throw httpError(409, 'This mobile number is already linked to another account.');
      }

      const updatedUser = await tx.user.update({
        where: { user_id: user.user_id },
        data: {
          phone: verifiedPhone,
          phone_verified_at: new Date(),
        },
      });

      await tx.hostProfile.updateMany({
        where: { user_id: user.user_id },
        data: {
          contact_phone: verifiedPhone,
        },
      });

      return updatedUser;
    });

    const hostProfile = await prisma.hostProfile.findFirst({ where: { user_id: user.user_id } });

    return {
      success: true,
      message: 'Mobile number verified successfully.',
      mobile_number: verifiedPhone,
      mobile_verified: true,
      mobile_verified_at: result.phone_verified_at,
      user: stripUser(result, hostProfile),
    };
  });

  app.post('/profile/complete', { preHandler: authGuard }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(request);
    const body = (request.body || {}) as { name?: string; email?: string; email_token?: string; gender?: string; password?: string };
    if (!body.name || !body.name.trim()) throw httpError(400, 'Full name is required.');

    const result = await IdentityService.completeProfile(user.user_id, {
      name: body.name,
      email: body.email,
      emailToken: body.email_token,
      gender: body.gender,
      password: body.password,
    });

    if (result.conflict) {
      throw httpError(409, 'This email address is already associated with an existing account.');
    }

    setAuthCookie(reply, result.token!);
    if (result.first_completion) {
      await recordLoginEvent(user.user_id, { method: 'phone_otp', is_signup: true }, extractClientMetadata(request));
    }
    return {
      success: true,
      user: stripUser(result.user),
      token: result.token,
    };
  });

  app.post('/account/link-phone', async (request: FastifyRequest, reply: FastifyReply) => {
    await rateLimit('link_phone', 5, 300, request);
    const body = (request.body || {}) as {
      phone: string;
      code: string;
      reqId?: string;
      email?: string;
      password?: string;
      google_credential?: string;
    };
    if (!body.phone || !body.code) throw httpError(400, 'Phone and verification code are required.');

    if (body.reqId) {
      await Msg91Service.verifyOtp(body.reqId, body.code, body.phone);
    } else {
      await Msg91Service.verifyOtpByPhone(body.phone, body.code);
    }

    let targetUser: any = null;
    if (body.google_credential) {
      const googleRes = await IdentityService.resolveGoogleIdentity(body.google_credential);
      targetUser = googleRes.user;
    } else if (body.email && body.password) {
      const existing = await prisma.user.findUnique({ where: { email: body.email.toLowerCase().trim() } });
      if (!existing || !existing.password_hash) throw httpError(401, 'Invalid email or password.');
      const valid = await bcrypt.compare(body.password, existing.password_hash);
      if (!valid) throw httpError(401, 'Invalid email or password.');
      targetUser = existing;
    } else {
      throw httpError(400, 'Please provide credentials for the existing account to complete linking.');
    }

    const linkRes = await IdentityService.linkVerifiedPhone(targetUser.user_id, body.phone);
    setAuthCookie(reply, linkRes.token);
    await recordLoginEvent(
      targetUser.user_id,
      { method: body.google_credential ? 'google' : 'password' },
      extractClientMetadata(request)
    );
    return {
      success: true,
      user: stripUser(linkRes.user),
      token: linkRes.token,
    };
  });
}
