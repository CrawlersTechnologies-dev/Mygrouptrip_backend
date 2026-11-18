import { describe, it, expect, afterAll } from 'vitest';
import { buildAdminUserWhere, getAdminUserProfile } from '../src/modules/admin/routes/admin-users.routes.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { isDatabaseReachable } from './helpers/db.js';

const hasDb = await isDatabaseReachable();

describe('admin user directory filters', () => {
  it('returns an empty filter when nothing (or only "all") is selected', () => {
    expect(buildAdminUserWhere({})).toEqual({});
    expect(buildAdminUserWhere({ role: 'all', status: 'all', signup: 'all', mobile: 'all', device: 'all', search: '  ' })).toEqual({});
  });

  it('maps status, sign-up method, mobile and device filters', () => {
    const where = buildAdminUserWhere({ status: 'pending_deletion', signup: 'phone', mobile: 'verified', device: 'mobile' }) as { AND: unknown[] };
    expect(where.AND).toEqual([
      { account_status: 'PENDING_DELETION' },
      { auth_provider: 'phone' },
      { phone: { not: null } },
      { phone_verified_at: { not: null } },
      { analytics_sessions: { some: { device_type: 'mobile' } } },
    ]);
    expect((buildAdminUserWhere({ mobile: 'unverified' }) as { AND: unknown[] }).AND).toEqual([{ phone: { not: null } }, { phone_verified_at: null }]);
    expect((buildAdminUserWhere({ mobile: 'none' }) as { AND: unknown[] }).AND).toEqual([{ phone: null }]);
    expect((buildAdminUserWhere({ mobile: 'with' }) as { AND: unknown[] }).AND).toEqual([{ phone: { not: null } }]);
  });

  it('ignores unknown filter values instead of passing them to the database', () => {
    expect(buildAdminUserWhere({ status: 'BANNED', signup: 'facebook', mobile: 'maybe', device: 'tv' })).toEqual({});
  });

  it('searches phones by digits so formatted numbers still match E.164', () => {
    const where = buildAdminUserWhere({ search: '+91 98765-43210' }) as { AND: Array<{ OR: Array<Record<string, unknown>> }> };
    expect(where.AND[0].OR).toContainEqual({ phone: { contains: '919876543210' } });
    const byName = buildAdminUserWhere({ search: 'Asha' }) as { AND: Array<{ OR: Array<Record<string, unknown>> }> };
    expect(byName.AND[0].OR).toContainEqual({ name: { contains: 'Asha', mode: 'insensitive' } });
  });

  it.skipIf(!hasDb)('produces queries the database accepts for every filter combination (read-only count)', async () => {
    const combos = [
      {},
      { status: 'active', signup: 'email', mobile: 'verified' },
      { status: 'deleted', signup: 'google', mobile: 'none', device: 'desktop' },
      { status: 'pending_deletion', signup: 'phone', mobile: 'unverified', device: 'mobile', role: 'admin', search: '98765' },
      { search: 'example' },
    ];
    for (const q of combos) {
      const count = await prisma.user.count({ where: buildAdminUserWhere(q) });
      expect(count).toBeGreaterThanOrEqual(0);
    }
    const groups = await prisma.user.groupBy({ by: ['account_status'], _count: { _all: true } });
    expect(Array.isArray(groups)).toBe(true);
  });
});

describe.skipIf(!hasDb)('admin user profile view', () => {
  const uid = `usr_admin_profile_test_${Date.now()}`;

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { user_id: uid } });
  });

  it('returns profile fields, stats and trips without secrets', async () => {
    await prisma.user.create({
      data: {
        user_id: uid,
        name: 'Profile Test',
        email: `${uid}@example.test`,
        password_hash: 'secret-hash',
        google_sub: `g-${uid}`,
        phone: `+9190${String(Date.now()).slice(-8)}`,
        phone_verified_at: new Date(),
        gender: 'female',
        city: 'Pune',
        country: 'India',
        hidden_features: { bio: 'Loves the hills', travel_style: ['Backpacking', 'Roadtrips'], hidden: [] },
      },
    });

    const profile = await getAdminUserProfile(uid);
    expect(profile.user).toMatchObject({
      user_id: uid,
      name: 'Profile Test',
      bio: 'Loves the hills',
      travel_style: ['Backpacking', 'Roadtrips'],
      location: 'Pune, India',
      gender: 'female',
      google_linked: true,
    });
    expect(profile.user).not.toHaveProperty('password_hash');
    expect(profile.user).not.toHaveProperty('google_sub');
    expect(profile.user).not.toHaveProperty('hidden_features');
    expect(profile.stats).toEqual({ trips_led: 0, trips_joined: 0, bookings: 0, posts: 0, photos: 0, messages: 0 });
    expect(profile.recent_trips).toEqual([]);
  });

  it('404s for an unknown user', async () => {
    await expect(getAdminUserProfile('usr_does_not_exist_xyz')).rejects.toMatchObject({ statusCode: 404 });
  });
});

afterAll(async () => {
  await prisma.$disconnect();
});
