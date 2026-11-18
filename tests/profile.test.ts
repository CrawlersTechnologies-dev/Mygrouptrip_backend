import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ProfileUpdateIn,
  ThemeIn,
  HiddenFeaturesIn,
  UserLocationIn,
} from '../src/modules/profile/profile.schema.js';
import {
  updateProfileHandler,
  updateThemeHandler,
  updateHiddenFeaturesHandler,
  updateLocationHandler,
} from '../src/modules/profile/profile.controller.js';
import { stripUser, processAvatarUpload } from '../src/modules/profile/profile.service.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Profile Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[PRF-VAL-01] validates profile update, theme, hidden features, and location schemas', () => {
    // 1. Valid ProfileUpdateIn
    const validProfile = ProfileUpdateIn.parse({
      name: 'Rohan Joshi',
      bio: 'Mountain lover and avid biker',
      location: 'Pune, India',
      phone: '+919876543210',
      travel_style: ['Backpacking', 'Solo Travel'],
      theme: 'dark',
    });
    expect(validProfile.name).toBe('Rohan Joshi');
    expect(validProfile.theme).toBe('dark');

    // Invalid theme
    expect(() => ProfileUpdateIn.parse({ theme: 'neon' as any })).toThrow();

    // 2. Valid ThemeIn
    const validTheme = ThemeIn.parse({ theme: 'system' });
    expect(validTheme.theme).toBe('system');

    // 3. Valid HiddenFeaturesIn
    const validFeatures = HiddenFeaturesIn.parse({
      hidden_features: ['feature_dark_mode', 'feature_beta_maps'],
    });
    expect(validFeatures.hidden_features).toHaveLength(2);

    // 4. Valid UserLocationIn
    const validLoc = UserLocationIn.parse({
      country: 'India',
      state: 'Maharashtra',
      district: 'Pune',
      city: 'Pune',
      latitude: 18.5204,
      longitude: 73.8567,
      timezone: 'Asia/Kolkata',
      share_location: true,
      allow_nearby_recommendations: true,
    });
    expect(validLoc.latitude).toBe(18.5204);
    expect(validLoc.share_location).toBe(true);
  });

  // --------------------------------------------------------------------------
  // 2. Profile Serialization & Avatar Processing Services
  // --------------------------------------------------------------------------
  it('[PRF-SER-01] sanitizes profile fields and computes host verification flags', () => {
    const rawUser = {
      user_id: 'usr_prf_1',
      email: 'rohan@example.com',
      password_hash: '$2a$10$secretHashValue',
      name: 'Rohan',
      role: 'user',
      city: 'Pune',
      country: 'India',
      hidden_features: {
        bio: 'Explorer of Western Ghats',
        travel_style: ['Roadtrips'],
        hidden: ['feat_1'],
      },
      created_at: new Date('2026-01-15T10:00:00Z'),
    };

    const hostProfile = {
      host_id: 'host_prf_1',
      status: 'approved',
      bio: 'Verified Trek Guide',
    };

    const stripped = stripUser(rawUser, hostProfile);
    expect((stripped as any).password_hash).toBeUndefined();
    expect(stripped.bio).toBe('Explorer of Western Ghats');
    expect(stripped.location).toBe('Pune, India');
    expect(stripped.is_verified_host).toBe(true);
    expect(stripped.travel_style).toEqual(['Roadtrips']);
  });

  it('[PRF-SRV-01] processes avatar upload gracefully fallback without breaking', async () => {
    // Normal URL passes through
    const normalUrl = 'https://cdn.example.com/avatar.jpg';
    const resultNormal = await processAvatarUpload('usr_1', normalUrl);
    expect(resultNormal).toBe(normalUrl);

    // Base64 data URL passes through or uploads if R2 configured
    const base64Data = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const resultBase64 = await processAvatarUpload('usr_1', base64Data);
    expect(typeof resultBase64).toBe('string');
  });

  // --------------------------------------------------------------------------
  // 3. Controller Actions (updateProfile, updateTheme, updateHiddenFeatures, updateLocation)
  // --------------------------------------------------------------------------
  it('[PRF-CTL-01] updates user profile, theme, hidden features, and location with isolation', async () => {
    let mockUser: any = {
      user_id: 'usr_ctl_1',
      name: 'Aanya Sharma',
      email: 'aanya@example.com',
      role: 'user',
      city: 'Delhi',
      country: 'India',
      hidden_features: {},
    };

    const origUserFindUnique = prisma.user.findUnique;
    const origUserFindFirst = prisma.user.findFirst;
    const origUserUpdate = prisma.user.update;
    const origHostProfileFind = prisma.hostProfile.findFirst;
    const origHostProfileUpdateMany = prisma.hostProfile.updateMany;

    prisma.user.findUnique = (async () => mockUser) as any;
    prisma.user.findFirst = (async () => null) as any;
    prisma.user.update = (async ({ data }: any) => {
      mockUser = { ...mockUser, ...data };
      return mockUser;
    }) as any;
    prisma.hostProfile.findFirst = (async () => null) as any;
    prisma.hostProfile.updateMany = (async () => ({ count: 0 })) as any;

    try {
      const mockReq = {
        user: { user_id: 'usr_ctl_1', email: 'aanya@example.com', role: 'user' },
        body: {
          name: 'Aanya Verma',
          bio: 'Solo backpacker across Himalayas',
          location: 'Manali, India',
          phone: '+919988776655',
          travel_style: ['Trekking', 'Camping'],
        },
        log: { info: vi.fn(), warn: vi.fn() },
      } as any;

      // 1. Update Profile
      const updatedProfile = await updateProfileHandler(mockReq);
      expect(updatedProfile?.name).toBe('Aanya Verma');
      expect(updatedProfile?.bio).toBe('Solo backpacker across Himalayas');
      expect(updatedProfile?.location).toBe('Manali, India');

      // 2. Update Theme
      const themeReq = {
        user: { user_id: 'usr_ctl_1', email: 'aanya@example.com', role: 'user' },
        body: { theme: 'dark' },
      } as any;
      const themeRes = await updateThemeHandler(themeReq);
      expect(themeRes.ok).toBe(true);
      expect(themeRes.theme).toBe('dark');

      // 3. Update Hidden Features (with deduplication)
      const featReq = {
        user: { user_id: 'usr_ctl_1', email: 'aanya@example.com', role: 'user' },
        body: { hidden_features: ['feat_expenses', 'feat_expenses', 'feat_chat'] },
      } as any;
      const featRes = await updateHiddenFeaturesHandler(featReq);
      expect(featRes.ok).toBe(true);
      expect(featRes.hidden_features).toEqual(['feat_expenses', 'feat_chat']);

      // 4. Update Location
      const locReq = {
        user: { user_id: 'usr_ctl_1', email: 'aanya@example.com', role: 'user' },
        body: {
          city: 'Manali',
          state: 'Himachal Pradesh',
          country: 'India',
          latitude: 32.2396,
          longitude: 77.1887,
          share_location: true,
        },
      } as any;
      const locRes = await updateLocationHandler(locReq);
      expect(locRes?.city).toBe('Manali');
    } finally {
      prisma.user.findUnique = origUserFindUnique;
      prisma.user.findFirst = origUserFindFirst;
      prisma.user.update = origUserUpdate;
      prisma.hostProfile.findFirst = origHostProfileFind;
      prisma.hostProfile.updateMany = origHostProfileUpdateMany;
    }
  });

  // --------------------------------------------------------------------------
  // 3b. Phone uniqueness on profile update
  // --------------------------------------------------------------------------
  describe('[PRF-PHN] phone number uniqueness', () => {
    const SELF_ID = 'usr_phone_self';
    const OTHER_ID = 'usr_phone_other';
    let users: Record<string, any>;
    let updateCalls: any[];
    let forceP2002: boolean;
    const originals = {
      findUnique: prisma.user.findUnique,
      findFirst: prisma.user.findFirst,
      update: prisma.user.update,
      hpFindFirst: prisma.hostProfile.findFirst,
      hpUpdateMany: prisma.hostProfile.updateMany,
    };

    const req = (body: Record<string, unknown>) =>
      ({
        user: { user_id: SELF_ID, email: 'self@example.com', role: 'user' },
        body: { name: 'Self User', ...body },
        log: { info: vi.fn(), warn: vi.fn() },
      }) as any;

    beforeEach(() => {
      forceP2002 = false;
      updateCalls = [];
      users = {
        [SELF_ID]: {
          user_id: SELF_ID,
          name: 'Self User',
          email: 'self@example.com',
          phone: '+919000000001',
          phone_verified_at: new Date('2026-01-01T00:00:00Z'),
          hidden_features: {},
        },
        [OTHER_ID]: {
          user_id: OTHER_ID,
          name: 'Other User',
          email: 'other@example.com',
          phone: '+919876543210',
          phone_verified_at: new Date('2026-01-01T00:00:00Z'),
          hidden_features: {},
        },
      };

      prisma.user.findUnique = (async ({ where }: any) => users[where.user_id] ?? null) as any;
      prisma.user.findFirst = (async ({ where }: any) =>
        Object.values(users).find(
          (u: any) => u.phone === where.phone && u.user_id !== where.user_id?.not,
        ) ?? null) as any;
      prisma.user.update = (async ({ where, data }: any) => {
        updateCalls.push(data);
        if (forceP2002) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        users[where.user_id] = { ...users[where.user_id], ...data };
        return users[where.user_id];
      }) as any;
      prisma.hostProfile.findFirst = (async () => null) as any;
      prisma.hostProfile.updateMany = (async () => ({ count: 0 })) as any;
    });

    afterEach(() => {
      prisma.user.findUnique = originals.findUnique;
      prisma.user.findFirst = originals.findFirst;
      prisma.user.update = originals.update;
      prisma.hostProfile.findFirst = originals.hpFindFirst;
      prisma.hostProfile.updateMany = originals.hpUpdateMany;
    });

    it.each([
      ['+919876543210'],
      ['9876543210'],
      ['919876543210'],
      ['09876543210'],
      ['+91 98765-43210'],
    ])('rejects %s with 409 when another account already owns the number', async (input) => {
      await expect(updateProfileHandler(req({ phone: input }))).rejects.toMatchObject({
        statusCode: 409,
        message: 'This mobile number is already linked to another account.',
      });
      expect(updateCalls).toHaveLength(0);
      expect(users[SELF_ID].phone).toBe('+919000000001');
    });

    it('stores a new unique number in E.164 form and clears the old verification stamp', async () => {
      await updateProfileHandler(req({ phone: '91234 56789' }));
      expect(users[SELF_ID].phone).toBe('+919123456789');
      expect(users[SELF_ID].phone_verified_at).toBeNull();
    });

    it('treats the same number in a different format as unchanged and keeps it verified', async () => {
      await updateProfileHandler(req({ phone: '9000000001' }));
      expect(updateCalls[0]).not.toHaveProperty('phone');
      expect(updateCalls[0]).not.toHaveProperty('phone_verified_at');
      expect(users[SELF_ID].phone_verified_at).toBeInstanceOf(Date);
    });

    it('stores an empty phone as NULL so it cannot collide on the unique index', async () => {
      await updateProfileHandler(req({ phone: '   ' }));
      expect(users[SELF_ID].phone).toBeNull();
      expect(users[SELF_ID].phone_verified_at).toBeNull();
    });

    it('maps a concurrent unique-constraint race (P2002) to 409', async () => {
      forceP2002 = true;
      await expect(updateProfileHandler(req({ phone: '9111111111' }))).rejects.toMatchObject({
        statusCode: 409,
      });
    });

    it('rejects an invalid number with 400', async () => {
      await expect(updateProfileHandler(req({ phone: '12ab' }))).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(updateCalls).toHaveLength(0);
    });
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[PRF-RTE-01] enforces authentication guards across all profile routes', async () => {
    const app = await buildApp();

    // 1. PUT /api/profile without token -> 401
    const resProfile = await app.inject({
      method: 'PUT',
      url: '/api/profile',
      payload: { name: 'Unauthorized Name' },
    });
    expect(resProfile.statusCode).toBe(401);

    // 2. PUT /api/profile/theme without token -> 401
    const resTheme = await app.inject({
      method: 'PUT',
      url: '/api/profile/theme',
      payload: { theme: 'dark' },
    });
    expect(resTheme.statusCode).toBe(401);

    // 3. PUT /api/profile/location without token -> 401
    const resLoc = await app.inject({
      method: 'PUT',
      url: '/api/profile/location',
      payload: { city: 'Mumbai' },
    });
    expect(resLoc.statusCode).toBe(401);
  });
});
