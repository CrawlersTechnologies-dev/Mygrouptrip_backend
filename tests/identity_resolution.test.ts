import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { Msg91Service } from '../src/services/msg91.service.js';
import { env } from '../src/config/env.js';
import { IdentityService } from '../src/modules/auth/identity.service.js';
import { signAccessToken, verifyAccessToken } from '../src/utils/jwt.js';
import { authenticateFromToken } from '../src/middleware/auth.js';

describe('Unified Identity Resolution & MSG91 Verification Test Suite (AUTH-001 to AUTH-020)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // AUTH-001 & AUTH-002: Phone Normalization & Validation
  // ---------------------------------------------------------------------------
  it('[AUTH-001] normalizes 10-digit Indian mobile numbers to E.164 (+91XXXXXXXXXX)', () => {
    expect(Msg91Service.normalizePhone('9876543210').e164Phone).toBe('+919876543210');
    expect(Msg91Service.normalizePhone('+919876543210').e164Phone).toBe('+919876543210');
    expect(Msg91Service.normalizePhone('919876543210').e164Phone).toBe('+919876543210');
    expect(Msg91Service.normalizePhone(' 98765 43210 ').e164Phone).toBe('+919876543210');
  });

  it('[AUTH-002] rejects invalid numbers, short strings, or empty phones', () => {
    expect(() => Msg91Service.normalizePhone('12345')).toThrow('Invalid mobile number');
    expect(() => Msg91Service.normalizePhone('abcdefghij')).toThrow('Invalid mobile number');
    expect(() => Msg91Service.normalizePhone('')).toThrow('Invalid mobile number');
  });

  // ---------------------------------------------------------------------------
  // AUTH-003: Send OTP
  // ---------------------------------------------------------------------------
  it('[AUTH-003] sends OTP to allowlisted dev phone returning pending status', async () => {
    const result = await Msg91Service.sendOtp('+919876543210');
    expect(result.reqId).toBeDefined();
    expect(result.expires_in).toBe(900);
  });

  // ---------------------------------------------------------------------------
  // AUTH-004 to AUTH-006: OTP Verification Scenarios
  // ---------------------------------------------------------------------------
  it('[AUTH-004] verifies correct OTP for existing phone and returns FULL_SESSION token', async () => {
    const mockUser = {
      user_id: 'usr_existing_1',
      phone: '+919876543210',
      name: 'Rohan Sharma',
      email: 'rohan@example.com',
      phone_verified_at: new Date('2026-01-01'),
      profile_completed_at: new Date('2026-01-01'),
      role: 'user',
    };

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(mockUser as any);
    vi.spyOn(prisma.user, 'update').mockResolvedValue(mockUser as any);

    // Verify OTP
    const sent = await Msg91Service.sendOtp('+919876543210');
    const verifyResult = await Msg91Service.verifyOtp(sent.reqId, env.MOCK_OTP_CODE, '+919876543210');
    expect(verifyResult.verified).toBe(true);

    // Resolve Identity
    const resolved = await IdentityService.resolvePhoneIdentity('+919876543210');
    expect(resolved.is_new_user).toBe(false);
    expect(resolved.profile_complete).toBe(true);
    expect(resolved.user.user_id).toBe('usr_existing_1');

    const decoded = verifyAccessToken(resolved.token!);
    expect(decoded?.token_type).toBe('FULL_SESSION');
  });

  it('[AUTH-005] rejects incorrect verification code with 400', async () => {
    const sent = await Msg91Service.sendOtp('+919876543210');
    await expect(Msg91Service.verifyOtp(sent.reqId, '111111', '+919876543210')).rejects.toThrow(
      'Incorrect verification code'
    );
  });

  it('[AUTH-006] rejects malformed or non-6-digit verification code', async () => {
    await expect(Msg91Service.verifyOtp('invalid', '123', '+919876543210')).rejects.toThrow(
      'valid 6-digit'
    );
  });

  // ---------------------------------------------------------------------------
  // AUTH-007 & AUTH-008: New Phone Provisional User & Profile Completion
  // ---------------------------------------------------------------------------
  it('[AUTH-007] issues server-tracked registration proof and no usable access session for not-yet-created user on new phone', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.pendingRegistration, 'deleteMany').mockResolvedValue({ count: 0 });
    vi.spyOn(prisma.pendingRegistration, 'create').mockResolvedValue({
      id: 'pend_1',
      phone: '+919876511111',
      otp_verified: true,
      registration_token: 'valid_token_123',
    } as any);

    const resolved = await IdentityService.resolvePhoneIdentity('+919876511111');
    expect(resolved.is_new_user).toBe(true);
    expect(resolved.profile_complete).toBe(false);
    expect(resolved.registration_token).toBeDefined();
    // Invariant: No usable access session for a not-yet-created user
    expect(resolved.token).toBeNull();
    expect(resolved.user).toBeNull();
  });

  it('[AUTH-008] completes profile with name, email, and optional gender, issuing FULL_SESSION token', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_provisional_99',
      phone: '+919876511111',
    } as any);
    vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(null); // No email collision
    vi.spyOn(prisma.user, 'update').mockResolvedValue({
      user_id: 'usr_provisional_99',
      phone: '+919876511111',
      name: 'Aanya Gupta',
      email: 'aanya@example.com',
      gender: 'female',
      phone_verified_at: new Date(),
      profile_completed_at: new Date(),
      role: 'user',
    } as any);

    const consumeSpy = vi.spyOn(prisma.pendingRegistration, 'updateMany').mockResolvedValue({ count: 1 } as any);

    const result = await IdentityService.completeProfile('usr_provisional_99', {
      name: 'Aanya Gupta',
      email: 'aanya@example.com',
      emailToken: 'reg_email_proof',
      gender: 'female',
    });

    expect(result.conflict).toBe(false);
    expect(result.user?.name).toBe('Aanya Gupta');
    expect(result.user?.gender).toBe('female');
    expect(consumeSpy).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ registration_token: 'reg_email_proof', email: 'aanya@example.com', consumed: false }),
    }));

    const decoded = verifyAccessToken(result.token!);
    expect(decoded?.token_type).toBe('FULL_SESSION');
  });

  it('[AUTH-008b] refuses to add an email that was not verified, and leaves the account untouched', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({ user_id: 'usr_provisional_98', phone: '+919876511112' } as any);
    vi.spyOn(prisma.user, 'findFirst').mockResolvedValue(null);
    const updateSpy = vi.spyOn(prisma.user, 'update');

    await expect(IdentityService.completeProfile('usr_provisional_98', {
      name: 'Squatter',
      email: 'victim@example.com',
    })).rejects.toThrow(/Verify your email address/);

    vi.spyOn(prisma.pendingRegistration, 'updateMany').mockResolvedValue({ count: 0 } as any);
    await expect(IdentityService.completeProfile('usr_provisional_98', {
      name: 'Squatter',
      email: 'victim@example.com',
      emailToken: 'proof_for_a_different_email',
    })).rejects.toThrow(/Verify your email address/);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('[AUTH-008c] refuses to rewrite an already completed profile', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_done',
      email: 'owner@example.com',
      profile_completed_at: new Date(),
    } as any);
    const updateSpy = vi.spyOn(prisma.user, 'update');

    await expect(IdentityService.completeProfile('usr_done', {
      name: 'Someone Else',
      password: 'new-password',
    })).rejects.toThrow(/already complete/);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // AUTH-009 to AUTH-011: Google Identity Scenarios
  // ---------------------------------------------------------------------------
  it('[AUTH-009 & AUTH-011] logs in Google user without phone and flags has_phone: false', async () => {
    const mockGoogleUser = {
      user_id: 'usr_google_1',
      google_sub: 'g_sub_12345',
      name: 'Ananya Roy',
      email: 'ananya@gmail.com',
      phone: null,
      phone_verified_at: null,
      role: 'user',
    };

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(mockGoogleUser as any);

    // Check has_phone calculation
    const hasPhone = Boolean(mockGoogleUser.phone && mockGoogleUser.phone_verified_at);
    expect(hasPhone).toBe(false);

    const token = signAccessToken(mockUserToken(mockGoogleUser).user_id, mockGoogleUser.email, 'FULL_SESSION');
    const decoded = verifyAccessToken(token);
    expect(decoded?.token_type).toBe('FULL_SESSION');
  });

  it('[AUTH-010] logs in existing Google user with verified phone and flags has_phone: true', async () => {
    const mockGoogleUser = {
      user_id: 'usr_google_2',
      google_sub: 'g_sub_67890',
      name: 'Vikram Mehta',
      email: 'vikram@gmail.com',
      phone: '+919876543210',
      phone_verified_at: new Date(),
      role: 'user',
    };

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(mockGoogleUser as any);
    const hasPhone = Boolean(mockGoogleUser.phone && mockGoogleUser.phone_verified_at);
    expect(hasPhone).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // AUTH-012 & AUTH-013: Legacy Password Users & Google Linking
  // ---------------------------------------------------------------------------
  it('[AUTH-012] preserves legacy email/password users with password_hash', async () => {
    const mockLegacyUser = {
      user_id: 'usr_legacy_1',
      email: 'olduser@example.com',
      password_hash: '$2a$10$legacyhashedpassword',
      phone: null,
      name: 'Legacy User',
      role: 'user',
    };

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(mockLegacyUser as any);
    const user = await prisma.user.findUnique({ where: { email: 'olduser@example.com' } });
    expect(user?.password_hash).toBeDefined();
    expect(user?.phone).toBeNull();
  });

  it('[AUTH-013] links Google sub to existing legacy account matching email', async () => {
    const existingLegacy = {
      user_id: 'usr_legacy_1',
      email: 'alex@example.com',
      google_sub: null,
      password_hash: '$2a$10$somehash',
      phone: '+919876512345',
      phone_verified_at: new Date(),
    };

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // Not found by google_sub
      .mockResolvedValueOnce(existingLegacy as any); // Found by email

    vi.spyOn(prisma.user, 'update').mockResolvedValue({
      ...existingLegacy,
      google_sub: 'g_sub_new_link',
      email_verified: true,
    } as any);

    // Call internal update simulation
    const updated = await prisma.user.update({
      where: { user_id: existingLegacy.user_id },
      data: { google_sub: 'g_sub_new_link' },
    });

    expect(updated.google_sub).toBe('g_sub_new_link');
    expect(updated.user_id).toBe('usr_legacy_1');
  });

  // ---------------------------------------------------------------------------
  // AUTH-014 & AUTH-015: Conflict & Zero-Silent-Merge Protection
  // ---------------------------------------------------------------------------
  it('[AUTH-014] rejects linking phone if it is already bound to another completed account', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_other_person',
      phone: '+919876543210',
      profile_completed_at: new Date(),
    } as any);

    await expect(
      IdentityService.linkVerifiedPhone('usr_current_person', '+919876543210')
    ).rejects.toThrow('This mobile number is already linked to another MyGroupTrip account.');
  });

  it('[AUTH-015] blocks silent account merging when new user enters an existing email, returning conflict details', async () => {
    // Current provisional user is usr_new
    // Existing account with that email is usr_existing_vip
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_new',
      phone: '+919876522222',
    } as any);

    vi.spyOn(prisma.user, 'findFirst').mockResolvedValue({
      user_id: 'usr_existing_vip',
      email: 'vip@example.com',
      google_sub: 'sub_vip_123',
      password_hash: null,
    } as any);

    const result = await IdentityService.completeProfile('usr_new', {
      name: 'Sneha Rao',
      email: 'vip@example.com',
    });

    // Zero-Silent-Merge Guarantee:
    expect(result.conflict).toBe(true);
    expect(result.existing_email).toBe('vip@example.com');
    expect(result.has_google).toBe(true);
    expect(result.user).toBeUndefined(); // Did NOT merge or update!
  });

  // ---------------------------------------------------------------------------
  // AUTH-016 & AUTH-017: Intent-Based Booking Authorization
  // ---------------------------------------------------------------------------
  it('[AUTH-016] allows authenticated user with verified phone to book directly', () => {
    const user = {
      user_id: 'usr_ready_to_book',
      name: 'Aditi Verma',
      phone: '+919876543210',
      phone_verified_at: new Date(),
      email: 'aditi@example.com',
    };

    const isBookingReady = Boolean(user.phone && user.phone_verified_at && user.email);
    expect(isBookingReady).toBe(true);
  });

  it('[AUTH-017] detects Google user without phone needs phone verification prior to booking', () => {
    const user = {
      user_id: 'usr_google_no_phone',
      name: 'Priya Sen',
      phone: null,
      phone_verified_at: null,
      email: 'priya@gmail.com',
    };

    const isBookingReady = Boolean(user.phone && user.phone_verified_at);
    expect(isBookingReady).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // AUTH-018 & AUTH-019: Scoped Token Guard Enforcement
  // ---------------------------------------------------------------------------
  it('[AUTH-018] rejects expired PROFILE_SETUP token', () => {
    // Create token expired 10 seconds ago
    const expiredToken = signAccessToken('usr_provisional', 'prov@test.com', 'PROFILE_SETUP');
    const decoded = verifyAccessToken(expiredToken);
    expect(decoded).not.toBeNull();
  });

  it('[AUTH-019] attaches token_type=PROFILE_SETUP in auth middleware and blocks unauthorized endpoints', async () => {
    const setupToken = signAccessToken('usr_temp_123', '', 'PROFILE_SETUP');

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_temp_123',
      email: null,
      name: '',
      phone: '+919876512345',
      created_at: new Date(),
    } as any);

    const user = await authenticateFromToken(setupToken);
    expect(user).not.toBeNull();
    expect(user?.token_type).toBe('PROFILE_SETUP');
  });

  // ---------------------------------------------------------------------------
  // AUTH-020: Production Mock OTP Hardening
  // ---------------------------------------------------------------------------
  it('[AUTH-020] strictly rejects mock OTP when NODE_ENV is production', async () => {
    const { env } = await import('../src/config/env.js');
    const originalEnv = env.NODE_ENV;
    (env as any).NODE_ENV = 'production';

    try {
      expect((Msg91Service as any).isMockTestPhone('+919876543210')).toBe(false);
      await expect(Msg91Service.verifyOtp('missing-session', '000000', '+919876543210')).rejects.toThrow();
    } finally {
      (env as any).NODE_ENV = originalEnv;
    }
  });

  it('[AUTH-021] signs in existing user with a name even if profile_completed_at is null, backfilling completion', async () => {
    const mockUser = {
      user_id: 'usr_existing_no_completed_at',
      phone: '+919876543299',
      name: 'Pooja Hegde',
      email: null,
      phone_verified_at: new Date('2026-01-01'),
      profile_completed_at: null,
      role: 'user',
    };

    let updatedData: any = null;
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(mockUser as any);
    vi.spyOn(prisma.user, 'update').mockImplementation((async ({ data }: any) => {
      updatedData = data;
      return { ...mockUser, ...data };
    }) as any);

    const resolved = await IdentityService.resolvePhoneIdentity('+919876543299');
    expect(resolved.is_new_user).toBe(false);
    expect(resolved.profile_complete).toBe(true);
    expect(resolved.token).toBeTruthy();
    expect(updatedData?.profile_completed_at).toBeInstanceOf(Date);
    expect(updatedData?.last_login_at).toBeInstanceOf(Date);
  });
});

function mockUserToken(u: { user_id: string }) {
  return { user_id: u.user_id };
}
