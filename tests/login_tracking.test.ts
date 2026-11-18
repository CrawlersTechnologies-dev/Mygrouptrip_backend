import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hashPassword } from '../src/utils/password.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { googleClientKindOf, loginClientOf, recordLoginEvent } from '../src/modules/auth/auth.service.js';
import { buildAdminUserWhere, getAdminUserProfile, distinctDevices, topPhoneBrands } from '../src/modules/admin/routes/admin-users.routes.js';
import { splitOsModel, osFamily, inferBrand, normalizeBrand, modelWithoutBrand } from '../src/utils/deviceLabel.js';
import { isDatabaseReachable } from './helpers/db.js';

const hasDb = await isDatabaseReachable();

describe('login source helpers', () => {
  it('tells web Google sign-in apart from the native app client via azp', () => {
    expect(googleClientKindOf('web-client.apps.googleusercontent.com', 'web-client.apps.googleusercontent.com')).toBe('web');
    expect(googleClientKindOf('android-client.apps.googleusercontent.com', 'web-client.apps.googleusercontent.com')).toBe('native_app');
    expect(googleClientKindOf(undefined, 'web-client.apps.googleusercontent.com')).toBe('web');
  });

  it('classifies android/ios as app and everything else as web', () => {
    expect(loginClientOf({ platform: 'android' })).toBe('app');
    expect(loginClientOf({ platform: 'IOS' })).toBe('app');
    expect(loginClientOf({ platform: 'web' })).toBe('web');
    expect(loginClientOf({ platform: 'mobile_web' })).toBe('web');
    expect(loginClientOf(undefined)).toBe('web');
  });

  it('maps login method and app/web filters onto login events', () => {
    expect(buildAdminUserWhere({ login: 'google', via: 'app' })).toEqual({
      AND: [{ login_events: { some: { method: { in: ['google', 'google_link'] }, client: 'app' } } }],
    });
    expect(buildAdminUserWhere({ via: 'web' })).toEqual({ AND: [{ login_events: { some: { client: 'web' } } }] });
    expect(buildAdminUserWhere({ login: 'facebook', via: 'tv' })).toEqual({});
  });
});

describe('device model and OS', () => {
  it('splits the app OS label into OS and phone model', () => {
    expect(splitOsModel('Android 14 • Samsung SM-S918B')).toEqual({ os: 'Android 14', model: 'Samsung SM-S918B' });
    expect(splitOsModel('iOS 17.5')).toEqual({ os: 'iOS 17.5', model: null });
    expect(splitOsModel(null)).toEqual({ os: null, model: null });
    expect(osFamily('Android 14')).toBe('android');
    expect(osFamily('iOS 17.5')).toBe('ios');
    expect(osFamily('macOS')).toBe('macos');
  });

  it('works out the phone company from the brand header or the model label', () => {
    expect(normalizeBrand('samsung')).toBe('Samsung');
    expect(normalizeBrand('oneplus')).toBe('OnePlus');
    expect(normalizeBrand('unknown')).toBeNull();
    expect(inferBrand('Samsung SM-S918B')).toBe('Samsung');
    expect(inferBrand('Xiaomi 23049PCD8I')).toBe('Xiaomi');
    expect(inferBrand('iPhone 15 Pro')).toBe('Apple');
    expect(inferBrand('iPhone')).toBe('Apple');
    expect(inferBrand('Google Pixel (Emulator)')).toBeNull();
    expect(inferBrand('SM-S918B')).toBeNull();
    expect(modelWithoutBrand('Samsung SM-S918B', 'Samsung')).toBe('SM-S918B');
    expect(modelWithoutBrand('iPhone 15 Pro', 'Apple')).toBe('iPhone 15 Pro');
  });

  it('filters by phone company across login events and older session labels', () => {
    const where = buildAdminUserWhere({ brand: 'Samsung' }) as { AND: Array<{ OR: unknown[] }> };
    expect(where.AND[0].OR).toEqual([
      { login_events: { some: { device_brand: { equals: 'Samsung', mode: 'insensitive' } } } },
      { analytics_sessions: { some: { os: { contains: '• Samsung', mode: 'insensitive' } } } },
    ]);
    const apple = buildAdminUserWhere({ brand: 'Apple' }) as { AND: Array<{ OR: unknown[] }> };
    expect(apple.AND[0].OR).toHaveLength(3);
    expect(buildAdminUserWhere({ brand: "x'; drop" })).toEqual({});
    expect(buildAdminUserWhere({ brand: 'all' })).toEqual({});
  });

  it('filters users seen on Android or iOS via login events or sessions', () => {
    const where = buildAdminUserWhere({ os: 'ios' }) as { AND: unknown[] };
    expect(where.AND).toEqual([
      {
        OR: [
          { login_events: { some: { os: { startsWith: 'iOS', mode: 'insensitive' } } } },
          { analytics_sessions: { some: { os: { startsWith: 'iOS', mode: 'insensitive' } } } },
        ],
      },
    ]);
    expect(buildAdminUserWhere({ os: 'symbian' })).toEqual({});
  });

  it('lists distinct devices newest first, merging old combined OS labels', () => {
    const devices = distinctDevices([
      { os: 'Android 14', device_model: 'Samsung SM-S918B', client: 'app', platform: 'android', at: '2026-10-15T08:00:00Z' },
      { os: 'Android 14 • Samsung SM-S918B', browser: 'App v2.4.0', device_type: 'mobile', at: '2026-10-10T08:00:00Z' },
      { os: 'macOS', browser: 'Chrome', device_type: 'desktop', at: '2026-10-14T08:00:00Z' },
      { os: null, browser: null, at: '2026-10-16T08:00:00Z' },
    ]);
    expect(devices.map((d) => [d.kind, d.brand, d.model, d.os])).toEqual([
      ['app', 'Samsung', 'SM-S918B', 'Android 14'],
      ['web', null, null, 'macOS'],
    ]);
  });

  it('keeps app version and brand when a newer session merges into a login event', () => {
    const [device] = distinctDevices([
      { os: 'Android 14', device_model: 'SM-S918B', device_brand: 'samsung', client: 'app', platform: 'android', app_version: '2.4.0', at: '2026-10-15T08:00:00Z' },
      { os: 'Android 14 • SM-S918B', browser: 'App v2.4.1', device_type: 'mobile', at: '2026-10-15T09:00:00Z' },
    ]);
    expect(device).toMatchObject({ kind: 'app', brand: 'Samsung', model: 'SM-S918B', app_version: '2.4.1', device_type: 'mobile' });
  });
});

describe.skipIf(!hasDb)('login events recorded on sign-in', () => {
  const uid = `usr_login_track_${Date.now()}`;
  const email = `${uid}@example.test`;
  const password = 'TrackMe12345';
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
    await prisma.user.create({
      data: {
        user_id: uid,
        name: 'Login Track',
        email,
        role: 'TOUR_OPERATOR',
        email_verified: true,
        password_hash: await hashPassword(password),
        auth_provider: 'email',
        profile_completed_at: new Date(),
      },
    });
  });

  afterAll(async () => {
    await prisma.userLoginEvent.deleteMany({ where: { user_id: uid } });
    await prisma.user.deleteMany({ where: { user_id: uid } });
    await app.close();
  });

  it('records app vs web password logins and shows them to admin', async () => {
    const fromApp = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-app-platform': 'android', 'x-app-version': '2.4.0', 'x-device-type': 'mobile', 'x-app-os': 'Android 14', 'x-device-model': 'Samsung SM-S918B', 'x-device-brand': 'samsung' },
      payload: { identifier: email, password },
    });
    expect(fromApp.statusCode).toBe(200);

    const fromWeb = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/126 Safari/537.36' },
      payload: { identifier: email, password, platform: 'web' },
    });
    expect(fromWeb.statusCode).toBe(200);

    const meToken = JSON.parse(fromWeb.body).token;
    await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${meToken}` } });

    const events = await prisma.userLoginEvent.findMany({ where: { user_id: uid }, orderBy: { created_at: 'asc' } });
    expect(events.map((e) => [e.method, e.client, e.platform])).toEqual([
      ['password', 'app', 'android'],
      ['password', 'web', 'web'],
    ]);
    expect(events[0].app_version).toBe('2.4.0');
    expect(events[0].os).toBe('Android 14');
    expect(events[0].device_model).toBe('Samsung SM-S918B');
    expect(events[0].device_brand).toBe('Samsung');
    expect(events[1].device_model).toBeNull();
    expect(events[1].browser).toBe('Chrome');

    await recordLoginEvent(uid, { method: 'google', google_client: 'native_app' }, { platform: 'ios' });

    expect(await prisma.user.count({ where: { user_id: uid, ...buildAdminUserWhere({ login: 'google', via: 'app' }) } })).toBe(1);
    expect(await prisma.user.count({ where: { user_id: uid, ...buildAdminUserWhere({ login: 'google', via: 'web' }) } })).toBe(0);

    expect(await prisma.user.count({ where: { user_id: uid, ...buildAdminUserWhere({ os: 'android' }) } })).toBe(1);
    expect(await prisma.user.count({ where: { user_id: uid, ...buildAdminUserWhere({ brand: 'samsung' }) } })).toBe(1);
    expect(await prisma.user.count({ where: { user_id: uid, ...buildAdminUserWhere({ brand: 'Apple' }) } })).toBe(0);
    expect((await topPhoneBrands(50)).find((b) => b.brand === 'Samsung')?.users).toBeGreaterThanOrEqual(1);

    const profile = await getAdminUserProfile(uid);
    expect(profile.devices).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'app', brand: 'Samsung', model: 'SM-S918B', os: 'Android 14', os_family: 'android' })])
    );
    expect(profile.login_events[0]).toMatchObject({ method: 'google', client: 'app', platform: 'ios', google_client: 'native_app' });
    expect(profile.login_summary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'password', client: 'app', count: 1 }),
        expect.objectContaining({ method: 'password', client: 'web', count: 1 }),
        expect.objectContaining({ method: 'google', client: 'app', count: 1 }),
      ])
    );
  });
});

afterAll(async () => {
  await prisma.$disconnect();
});
