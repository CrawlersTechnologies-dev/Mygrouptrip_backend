import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { env } from '../src/config/env.js';
import { buildApp } from '../src/app.js';
import { compareVersions, evaluateAppVersion } from '../src/routes/appVersion.js';

const original = { ...env };

beforeEach(() => {
  Object.assign(env, {
    APP_ANDROID_LATEST_VERSION: '1.3.0',
    APP_ANDROID_MIN_VERSION: '1.2.0',
    APP_ANDROID_STORE_URL: 'https://play.google.com/store/apps/details?id=com.mygrouptripapp',
    APP_IOS_LATEST_VERSION: undefined,
    APP_IOS_MIN_VERSION: undefined,
    APP_IOS_STORE_URL: undefined,
  });
});

afterAll(() => {
  Object.assign(env, original);
});

describe('app version policy', () => {
  it('compares dotted versions numerically', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
    expect(compareVersions('1.2.3', '1.2.4')).toBe(-1);
  });

  it('offers an optional update between the minimum and latest versions', () => {
    const res = evaluateAppVersion('android', '1.2.3');
    expect(res).toMatchObject({ update_available: true, force_update: false, latest_version: '1.3.0' });
    expect(res.store_url).toContain('com.mygrouptripapp');
  });

  it('forces an update below the minimum supported version', () => {
    expect(evaluateAppVersion('android', '1.1.9')).toMatchObject({ update_available: true, force_update: true });
  });

  it('does not prompt when up to date, unconfigured, or the version is unknown', () => {
    expect(evaluateAppVersion('android', '1.3.0').update_available).toBe(false);
    expect(evaluateAppVersion('android', 'garbage').update_available).toBe(false);
    expect(evaluateAppVersion('android', undefined).update_available).toBe(false);
    env.APP_IOS_LATEST_VERSION = '2.0.0';
    expect(evaluateAppVersion('ios', '1.0.0').update_available).toBe(false); // no iOS store URL
  });

  it('serves GET /api/app/version without authentication', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/app/version?platform=android&version=1.1.0' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ force_update: true, update_available: true });
  });
});
