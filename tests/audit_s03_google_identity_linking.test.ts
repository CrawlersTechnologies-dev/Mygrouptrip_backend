import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { googleAuth, linkGoogleAccount } from '../src/modules/auth/auth.service.js';
import { IdentityService } from '../src/modules/auth/identity.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { env } from '../src/config/env.js';
import { OAuth2Client } from 'google-auth-library';
import { buildApp } from '../src/app.js';
import bcrypt from 'bcryptjs';

describe('[AUDIT-S03] Google Identity Verification & Account Takeover Prevention', () => {
  const originalClientId = env.GOOGLE_CLIENT_ID;

  beforeEach(() => {
    vi.restoreAllMocks();
    (env as any).GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
    vi.spyOn(prisma.userSession, 'upsert').mockResolvedValue({} as any);
    vi.spyOn(prisma.userAttribution, 'upsert').mockResolvedValue({} as any);
    vi.spyOn(prisma.analyticsSession, 'upsert').mockResolvedValue({} as any);
  });

  afterEach(() => {
    (env as any).GOOGLE_CLIENT_ID = originalClientId;
  });

  // --------------------------------------------------------------------------
  // 1. Valid Returning Subject Resolution
  // --------------------------------------------------------------------------
  it('resolves valid returning user by immutable provider subject (google_sub)', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_returning_123',
        email: 'returning@mygrouptrip.in',
        email_verified: true,
        name: 'Returning Traveler',
        picture: 'https://lh3.googleusercontent.com/avatar.jpg',
      }),
    } as any);

    const returningUser = {
      user_id: 'usr_returning_123',
      email: 'returning@mygrouptrip.in',
      name: 'Returning Traveler',
      google_sub: 'google_sub_returning_123',
      account_status: 'ACTIVE',
      host_profile: null,
      phone: '+919876543210',
      phone_verified_at: new Date(),
    };

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(returningUser as any);
    const updateSpy = vi.spyOn(prisma.user, 'update').mockResolvedValue({
      ...returningUser,
      last_login_at: new Date(),
    } as any);

    const [result, err, statusCode] = await googleAuth('valid_returning_token');
    expect(err).toBeNull();
    expect(statusCode).toBe(200);
    expect(result).toBeDefined();
    expect(result?.user?.user_id).toBe('usr_returning_123');
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: 'usr_returning_123' },
        data: expect.objectContaining({ last_login_at: expect.any(Date) }),
      })
    );
  });

  // --------------------------------------------------------------------------
  // 2. Invalid Provider Token & Malformed Claims
  // --------------------------------------------------------------------------
  it('rejects Google authentication when provider token verification fails', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockRejectedValue(
      new Error('Token signature invalid')
    );

    const [result, err, statusCode] = await googleAuth('invalid_forged_token');
    expect(result).toBeNull();
    expect(err).toMatch(/Invalid Google ID token/i);
    expect(statusCode).toBe(401);
  });

  it('rejects Google authentication when token credential is empty or missing', async () => {
    const [result, err, statusCode] = await googleAuth('');
    expect(result).toBeNull();
    expect(err).toMatch(/Google credential token is required/i);
    expect(statusCode).toBe(400);
  });

  it('rejects Google authentication when sub is missing from payload', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: '',
        email: 'user@example.com',
        email_verified: true,
      }),
    } as any);

    const [result, err, statusCode] = await googleAuth('missing_sub_id_token');
    expect(result).toBeNull();
    expect(err).toMatch(/Google user identifier \(sub\) missing in token/i);
    expect(statusCode).toBe(401);
  });

  it('rejects Google authentication when email is missing from payload', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_12345',
        email: '',
        email_verified: true,
      }),
    } as any);

    const [result, err, statusCode] = await googleAuth('missing_email_id_token');
    expect(result).toBeNull();
    expect(err).toMatch(/Email missing in Google token/i);
    expect(statusCode).toBe(400);
  });

  // --------------------------------------------------------------------------
  // 3. Unverified Email Assertion
  // --------------------------------------------------------------------------
  it('rejects Google authentication when email_verified claim is false', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_12345',
        email: 'attacker@unverified-domain.com',
        email_verified: false,
        name: 'Attacker Impersonator',
      }),
    } as any);

    const [result, err, statusCode] = await googleAuth('unverified_id_token');
    expect(result).toBeNull();
    expect(err).toMatch(/Google email address is unverified/i);
    expect(statusCode).toBe(401);
  });

  // --------------------------------------------------------------------------
  // 4. Conflicting Subject Rejection
  // --------------------------------------------------------------------------
  it('rejects Google authentication when email is already linked to a different google_sub', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_ATTACKER',
        email: 'victim@mygrouptrip.in',
        email_verified: true,
        name: 'Attacker',
      }),
    } as any);

    // Mock DB: Not found by google_sub_ATTACKER, but found by email with conflicting google_sub
    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // by google_sub
      .mockResolvedValueOnce({
        user_id: 'usr_victim_1',
        email: 'victim@mygrouptrip.in',
        name: 'Victim User',
        google_sub: 'google_sub_VICTIM_LEGIT', // Already bound to legitimate Google account!
        account_status: 'ACTIVE',
        host_profile: null,
      } as any);

    const [result, err, statusCode] = await googleAuth('attacker_token_for_victim_email');
    expect(result).toBeNull();
    expect(err).toMatch(/This email is already associated with another Google account/i);
    expect(statusCode).toBe(409);
  });

  // --------------------------------------------------------------------------
  // 5. Verified Google email auto-links existing password account
  // --------------------------------------------------------------------------
  it('auto-links existing password account when Google email claim is verified', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_external_verified',
        email: 'existing_pwd_user@mygrouptrip.in',
        email_verified: true, // Google verified claim = authoritative ownership proof
        name: 'Verified Caller',
      }),
    } as any);

    const targetUser = {
      user_id: 'usr_pwd_user',
      email: 'existing_pwd_user@mygrouptrip.in',
      name: 'Existing Password User',
      password_hash: '$2a$10$hashedpw',
      email_verified: true,
      google_sub: null, // Not yet linked
      account_status: 'ACTIVE',
      phone: '+919876543210',
      phone_verified_at: new Date(),
      host_profile: null,
    };

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // not found by google_sub
      .mockResolvedValueOnce(targetUser as any); // found by email

    const updateSpy = vi.spyOn(prisma.user, 'update').mockImplementation((async ({ data }: any) => ({
      ...targetUser,
      ...data,
    })) as any);

    const [result, err, statusCode] = await googleAuth('external_google_token');
    expect(err).toBeNull();
    expect(statusCode).toBe(200);
    expect(result).toBeDefined();
    // stripUser never exposes google_sub on responses — the durable link is proven via update
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: 'usr_pwd_user' },
        data: expect.objectContaining({
          google_sub: 'google_sub_external_verified',
        }),
      })
    );
    expect(result?.user?.email).toBe('existing_pwd_user@mygrouptrip.in');
    expect(result?.token).toBeDefined();
  });

  describe('accounts whose email was never verified', () => {
    function mockGoogleIdToken(email: string) {
      vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
        getPayload: () => ({ sub: 'google_sub_real_owner', email, email_verified: true, name: 'Real Owner' }),
      } as any);
    }

    it('refuses to hand the real owner an account someone pre-registered with a password', async () => {
      mockGoogleIdToken('victim@example.com');
      vi.spyOn(prisma.user, 'findUnique')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          user_id: 'usr_squatter',
          email: 'victim@example.com',
          email_verified: false,
          password_hash: '$2a$10$attackerchosen',
          google_sub: null,
          account_status: 'ACTIVE',
          host_profile: null,
        } as any);
      const updateSpy = vi.spyOn(prisma.user, 'update');

      const [result, err, statusCode] = await googleAuth('real_owner_token');
      expect(result).toBeNull();
      expect(statusCode).toBe(409);
      expect(err).toMatch(/hasn't been verified/);
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('refuses when the unverified email sits on someone else\'s verified-phone account', async () => {
      mockGoogleIdToken('victim@example.com');
      vi.spyOn(prisma.user, 'findUnique')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          user_id: 'usr_phone_squatter',
          email: 'victim@example.com',
          email_verified: false,
          password_hash: null,
          phone: '+919999999999',
          phone_verified_at: new Date(),
          google_sub: null,
          account_status: 'ACTIVE',
          host_profile: null,
        } as any);
      const updateSpy = vi.spyOn(prisma.user, 'update');

      const [, , statusCode] = await googleAuth('real_owner_token');
      expect(statusCode).toBe(409);
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('lets the email owner claim a guest account an operator created for a booking', async () => {
      mockGoogleIdToken('traveller@example.com');
      const guest = {
        user_id: 'usr_guest',
        email: 'traveller@example.com',
        email_verified: false,
        password_hash: null,
        phone: '9876543210',
        phone_verified_at: null,
        auth_provider: 'guest',
        google_sub: null,
        apple_sub: null,
        account_status: 'ACTIVE',
        host_profile: null,
      };
      vi.spyOn(prisma.user, 'findUnique')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(guest as any);
      const updateSpy = vi.spyOn(prisma.user, 'update').mockImplementation((async ({ data }: any) => ({ ...guest, ...data })) as any);

      const [result, err, statusCode] = await googleAuth('real_owner_token');
      expect(err).toBeNull();
      expect(statusCode).toBe(200);
      expect(result?.user?.user_id).toBe('usr_guest');
      expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ google_sub: 'google_sub_real_owner', email_verified: true }),
      }));
    });
  });

  describe('Google access tokens (website and partner sign-in)', () => {
    function mockAccessToken(tokenInfo: Record<string, unknown>) {
      vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockRejectedValue(new Error('not an ID token'));
      vi.spyOn(OAuth2Client.prototype, 'getTokenInfo').mockResolvedValue(tokenInfo as any);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    }

    it('rejects a token issued to another app', async () => {
      mockAccessToken({ aud: 'someone-elses-app.apps.googleusercontent.com', sub: 'g1', email: 'a@example.com', email_verified: 'true' });
      const [result, err, statusCode] = await googleAuth('foreign_access_token');
      expect(result).toBeNull();
      expect(statusCode).toBe(401);
      expect(err).toMatch(/audience mismatch/);
    });

    it('rejects a token that names no app at all', async () => {
      mockAccessToken({ sub: 'g1', email: 'a@example.com', email_verified: 'true' });
      const [, err, statusCode] = await googleAuth('anonymous_access_token');
      expect(statusCode).toBe(401);
      expect(err).toMatch(/audience mismatch/);
    });

    it('rejects a token whose Google email is not verified instead of assuming it is', async () => {
      mockAccessToken({ aud: env.GOOGLE_CLIENT_ID, sub: 'g1', email: 'unverified@example.com', email_verified: 'false' });
      const findSpy = vi.spyOn(prisma.user, 'findUnique');
      const [, err, statusCode] = await googleAuth('unverified_access_token');
      expect(statusCode).toBe(401);
      expect(err).toMatch(/unverified/);
      expect(findSpy).not.toHaveBeenCalled();
    });

    it('accepts a verified token issued to one of our configured clients', async () => {
      const partnerClient = env.GOOGLE_ALLOWED_CLIENT_IDS.split(',')[0].trim();
      mockAccessToken({ aud: partnerClient, sub: 'google_sub_partner', email: 'partner@example.com', email_verified: 'true' });
      const returning = {
        user_id: 'usr_partner',
        email: 'partner@example.com',
        google_sub: 'google_sub_partner',
        email_verified: true,
        account_status: 'ACTIVE',
        host_profile: null,
      };
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(returning as any);
      vi.spyOn(prisma.user, 'update').mockResolvedValue(returning as any);

      const [result, err, statusCode] = await googleAuth('partner_access_token');
      expect(err).toBeNull();
      expect(statusCode).toBe(200);
      expect(result?.user?.user_id).toBe('usr_partner');
    });
  });

  it('blocks Google login if existing account is suspended or inactive', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_suspended',
        email: 'banned@mygrouptrip.in',
        email_verified: true,
        name: 'Banned User',
      }),
    } as any);

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_banned',
      email: 'banned@mygrouptrip.in',
      google_sub: 'google_sub_suspended',
      account_status: 'SUSPENDED',
      host_profile: null,
    } as any);

    const [result, err, statusCode] = await googleAuth('suspended_token');
    expect(result).toBeNull();
    expect(err).toMatch(/Account is suspended or deactivated/i);
    expect(statusCode).toBe(403);
  });

  // --------------------------------------------------------------------------
  // 6. Explicit Safe Linking with Authenticated Session or Password Proof
  // --------------------------------------------------------------------------
  it('safely links Google sub when caller provides active authenticated session proof', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_explicit_link',
        email: 'auth_user@mygrouptrip.in',
        email_verified: true,
        name: 'Auth User',
      }),
    } as any);

    const targetUser = {
      user_id: 'usr_authenticated_target',
      email: 'auth_user@mygrouptrip.in',
      google_sub: null,
      account_status: 'ACTIVE',
      host_profile: null,
    };

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(targetUser as any) // by user_id
      .mockResolvedValueOnce(null); // by google_sub conflict check

    const updateSpy = vi.spyOn(prisma.user, 'update').mockResolvedValue({
      ...targetUser,
      google_sub: 'google_sub_explicit_link',
      email_verified: true,
    } as any);

    const [result, err, statusCode] = await linkGoogleAccount({
      userId: 'usr_authenticated_target',
      credential: 'valid_google_token',
    });

    expect(err).toBeNull();
    expect(statusCode).toBe(200);
    expect(result).toBeDefined();
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: 'usr_authenticated_target' },
        data: expect.objectContaining({
          google_sub: 'google_sub_explicit_link',
          email_verified: true,
        }),
      })
    );
  });

  it('safely links Google sub when unauthenticated caller provides valid password proof', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_pwd_link',
        email: 'pwd_user@mygrouptrip.in',
        email_verified: true,
        name: 'Pwd User',
      }),
    } as any);

    const hashedPassword = await bcrypt.hash('CorrectPassword123!', 10);
    const targetUser = {
      user_id: 'usr_pwd_target',
      email: 'pwd_user@mygrouptrip.in',
      password_hash: hashedPassword,
      google_sub: null,
      account_status: 'ACTIVE',
      host_profile: null,
    };

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(targetUser as any) // by email
      .mockResolvedValueOnce(null); // by google_sub conflict check

    const updateSpy = vi.spyOn(prisma.user, 'update').mockResolvedValue({
      ...targetUser,
      google_sub: 'google_sub_pwd_link',
      email_verified: true,
    } as any);

    const [result, err, statusCode] = await linkGoogleAccount({
      email: 'pwd_user@mygrouptrip.in',
      password: 'CorrectPassword123!',
      credential: 'valid_google_token',
    });

    expect(err).toBeNull();
    expect(statusCode).toBe(200);
    expect(result).toBeDefined();
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: 'usr_pwd_target' },
        data: expect.objectContaining({
          google_sub: 'google_sub_pwd_link',
          email_verified: true,
        }),
      })
    );
  });

  it('rejects explicit linking when password proof is invalid', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_pwd_link',
        email: 'pwd_user@mygrouptrip.in',
        email_verified: true,
      }),
    } as any);

    const hashedPassword = await bcrypt.hash('CorrectPassword123!', 10);
    const targetUser = {
      user_id: 'usr_pwd_target',
      email: 'pwd_user@mygrouptrip.in',
      password_hash: hashedPassword,
      google_sub: null,
      account_status: 'ACTIVE',
      host_profile: null,
    };

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(targetUser as any);

    const [result, err, statusCode] = await linkGoogleAccount({
      email: 'pwd_user@mygrouptrip.in',
      password: 'WrongPassword!',
      credential: 'valid_google_token',
    });

    expect(result).toBeNull();
    expect(err).toMatch(/Invalid email or password/i);
    expect(statusCode).toBe(401);
  });

  it('rejects explicit linking when Google account is already linked to another user', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_already_claimed',
        email: 'user_a@mygrouptrip.in',
        email_verified: true,
      }),
    } as any);

    const targetUser = {
      user_id: 'usr_a',
      email: 'user_a@mygrouptrip.in',
      google_sub: null,
      account_status: 'ACTIVE',
      host_profile: null,
    };

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(targetUser as any) // by user_id
      .mockResolvedValueOnce({
        user_id: 'usr_b', // already claimed by another user!
        google_sub: 'google_sub_already_claimed',
      } as any);

    const [result, err, statusCode] = await linkGoogleAccount({
      userId: 'usr_a',
      credential: 'valid_google_token',
    });

    expect(result).toBeNull();
    expect(err).toMatch(/This Google account is already linked to another user/i);
    expect(statusCode).toBe(409);
  });

  // --------------------------------------------------------------------------
  // 7. IdentityService Unified Security Controls
  // --------------------------------------------------------------------------
  it('IdentityService.resolveGoogleIdentity throws 401 on unverified Google email claim', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'sub_unverified',
        email: 'unverified@example.com',
        email_verified: false,
      }),
    } as any);

    await expect(IdentityService.resolveGoogleIdentity('token_unverified')).rejects.toMatchObject({
      statusCode: 401,
      message: expect.stringMatching(/Google email address is unverified/i),
    });
  });

  it('IdentityService.resolveGoogleIdentity throws 409 when email is already linked to another google_sub', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'sub_new_google_account',
        email: 'linked_user@example.com',
        email_verified: true,
      }),
    } as any);

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // not found by sub
      .mockResolvedValueOnce({
        user_id: 'usr_linked_prev',
        email: 'linked_user@example.com',
        google_sub: 'sub_old_google_account', // Mismatch!
        account_status: 'ACTIVE',
      } as any);

    await expect(IdentityService.resolveGoogleIdentity('token_mismatch')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/This email is already associated with another Google account/i),
    });
  });

  it('IdentityService.resolveGoogleIdentity auto-links existing password account with verified email', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'sub_new_external',
        email: 'existing_pwd@example.com',
        email_verified: true,
      }),
    } as any);

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // not found by sub
      .mockResolvedValueOnce({
        user_id: 'usr_existing_pwd',
        email: 'existing_pwd@example.com',
        google_sub: null,
        account_status: 'ACTIVE',
        host_profile: null,
      } as any);

    vi.spyOn(prisma.user, 'update').mockImplementation((async ({ data }: any) => ({
      user_id: 'usr_existing_pwd',
      email: 'existing_pwd@example.com',
      google_sub: 'sub_new_external',
      account_status: 'ACTIVE',
      host_profile: null,
      ...data,
    })) as any);

    const result = await IdentityService.resolveGoogleIdentity('token_existing');
    expect(result.user?.google_sub).toBe('sub_new_external');
    expect(result.token).toBeDefined();
  });

  // --------------------------------------------------------------------------
  // 8. IdentityService.linkVerifiedPhone Protection
  // --------------------------------------------------------------------------
  it('linkVerifiedPhone rejects linking if phone belongs to another non-provisional user', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'usr_real_owner',
      phone: '+919876543210',
      name: 'Real Owner',
      email: 'real@example.com',
      password_hash: '$2a$10$hash',
      phone_verified_at: new Date(),
    } as any);

    await expect(
      IdentityService.linkVerifiedPhone('usr_target_linking', '+919876543210')
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/This mobile number is already linked to another MyGroupTrip account/i),
    });
  });

  it('linkVerifiedPhone successfully reclaims disposable empty provisional stub', async () => {
    const disposableStub = {
      user_id: 'usr_disposable_stub',
      phone: '+919876543210',
      name: null,
      email: null,
      password_hash: null,
      google_sub: null,
      role: 'user',
      profile_completed_at: null,
      phone_verified_at: null,
    };

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(disposableStub as any);
    const deleteSpy = vi.spyOn(prisma.user, 'delete').mockResolvedValue(disposableStub as any);
    const updateSpy = vi.spyOn(prisma.user, 'update').mockResolvedValue({
      user_id: 'usr_legit_google_user',
      phone: '+919876543210',
      phone_verified_at: new Date(),
    } as any);

    const result = await IdentityService.linkVerifiedPhone('usr_legit_google_user', '+919876543210');
    expect(deleteSpy).toHaveBeenCalledWith({ where: { user_id: 'usr_disposable_stub' } });
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: 'usr_legit_google_user' },
        data: expect.objectContaining({
          phone: '+919876543210',
        }),
      })
    );
    expect(result.token).toBeDefined();
  });

  // --------------------------------------------------------------------------
  // 9. Fastify HTTP Route Integration: POST /api/auth/google & /google/link
  // --------------------------------------------------------------------------
  it('[ROUTE INTEGRATION] POST /api/auth/google rejects takeover with 409 when simulated provider returns conflicting subject for existing email', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_HIJACKER',
        email: 'target_victim@mygrouptrip.in',
        email_verified: true,
        name: 'Hijacker',
      }),
    } as any);

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // not found by google_sub_HIJACKER
      .mockResolvedValueOnce({
        user_id: 'usr_target_victim',
        email: 'target_victim@mygrouptrip.in',
        name: 'Target Victim',
        google_sub: 'google_sub_ORIGINAL_OWNER',
        account_status: 'ACTIVE',
        host_profile: null,
      } as any);

    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/google',
      payload: { credential: 'simulated_valid_google_jwt_token' },
    });

    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.detail).toMatch(/This email is already associated with another Google account/i);
    // Ensure no auth session cookie was set
    const cookies = res.headers['set-cookie'];
    if (cookies) {
      const cStr = Array.isArray(cookies) ? cookies.join(';') : String(cookies);
      expect(cStr).not.toContain('access_token=');
    }
  });

  it('[ROUTE INTEGRATION] POST /api/auth/google auto-links existing password account (verified email)', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_external_attempt',
        email: 'pwd_victim@mygrouptrip.in',
        email_verified: true,
        name: 'Victim User',
      }),
    } as any);

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(null) // not found by sub
      .mockResolvedValueOnce({
        user_id: 'usr_pwd_victim',
        email: 'pwd_victim@mygrouptrip.in',
        name: 'Victim User',
        google_sub: null, // unlinked password account
        password_hash: '$2a$12$somehash',
        email_verified: true,
        account_status: 'ACTIVE',
        host_profile: null,
      } as any);

    const updateSpy = vi.spyOn(prisma.user, 'update').mockImplementation((async ({ data }: any) => ({
      user_id: 'usr_pwd_victim',
      email: 'pwd_victim@mygrouptrip.in',
      name: 'Victim User',
      google_sub: 'google_sub_external_attempt',
      password_hash: '$2a$12$somehash',
      account_status: 'ACTIVE',
      host_profile: null,
      ...data,
    })) as any);

    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/google',
      payload: { credential: 'simulated_valid_google_jwt_token' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user?.email).toBe('pwd_victim@mygrouptrip.in');
    expect(body.token).toBeDefined();
    // stripUser never exposes google_sub on responses — the durable link is proven via update
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: 'usr_pwd_victim' },
        data: expect.objectContaining({ google_sub: 'google_sub_external_attempt' }),
      })
    );
    const cookies = res.headers['set-cookie'];
    const cStr = Array.isArray(cookies) ? cookies.join(';') : String(cookies || '');
    expect(cStr).toContain('access_token=');
  });

  it('[ROUTE INTEGRATION] POST /api/auth/google rejects with 401 when email_verified is false', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_unverified_claim',
        email: 'victim@mygrouptrip.in',
        email_verified: false,
        name: 'Unverified Impersonator',
      }),
    } as any);

    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/google',
      payload: { credential: 'simulated_unverified_google_jwt' },
    });

    expect(res.statusCode).toBe(401);
    const body = res.json();
    expect(body.detail).toMatch(/Google email address is unverified/i);
  });

  it('[ROUTE INTEGRATION] POST /api/auth/google/link links Google identity with explicit password proof', async () => {
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: 'google_sub_explicit_route',
        email: 'pwd_user@mygrouptrip.in',
        email_verified: true,
        name: 'Password User',
      }),
    } as any);

    const hashedPassword = await bcrypt.hash('MySecretPassword123!', 10);
    const targetUser = {
      user_id: 'usr_pwd_user',
      email: 'pwd_user@mygrouptrip.in',
      name: 'Password User',
      google_sub: null,
      password_hash: hashedPassword,
      account_status: 'ACTIVE',
      host_profile: null,
    };

    vi.spyOn(prisma.user, 'findUnique')
      .mockResolvedValueOnce(targetUser as any) // by email
      .mockResolvedValueOnce(null); // conflict check by google_sub

    vi.spyOn(prisma.user, 'update').mockResolvedValue({
      ...targetUser,
      google_sub: 'google_sub_explicit_route',
      email_verified: true,
    } as any);

    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/google/link',
      payload: {
        credential: 'simulated_valid_google_jwt_token',
        email: 'pwd_user@mygrouptrip.in',
        password: 'MySecretPassword123!',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.token).toBeDefined();
    expect(body.user.email).toBe('pwd_user@mygrouptrip.in');
    const cookies = res.headers['set-cookie'];
    expect(cookies).toBeDefined();
  });
});
