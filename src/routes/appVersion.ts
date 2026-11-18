import type { FastifyInstance, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';

type Platform = 'android' | 'ios';

/** Compares dotted numeric versions ("1.2.3"); missing parts count as 0. Returns -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

const VERSION_RE = /^\d+(\.\d+){0,3}$/;

export function evaluateAppVersion(platform: Platform, current: string | undefined) {
  const latest = platform === 'ios' ? env.APP_IOS_LATEST_VERSION : env.APP_ANDROID_LATEST_VERSION;
  const minimum = platform === 'ios' ? env.APP_IOS_MIN_VERSION : env.APP_ANDROID_MIN_VERSION;
  const storeUrl = platform === 'ios' ? env.APP_IOS_STORE_URL ?? null : env.APP_ANDROID_STORE_URL;

  const validCurrent = current && VERSION_RE.test(current) ? current : null;
  const validLatest = latest && VERSION_RE.test(latest) ? latest : null;
  const validMinimum = minimum && VERSION_RE.test(minimum) ? minimum : null;

  // Without a parseable installed version or a store to send the user to, never prompt.
  const canPrompt = Boolean(validCurrent && storeUrl);
  const forceUpdate = canPrompt && validMinimum != null && compareVersions(validCurrent!, validMinimum) < 0;
  const updateAvailable =
    forceUpdate || (canPrompt && validLatest != null && compareVersions(validCurrent!, validLatest) < 0);

  return {
    platform,
    current_version: validCurrent,
    latest_version: validLatest ?? validMinimum,
    min_supported_version: validMinimum,
    update_available: updateAvailable,
    force_update: forceUpdate,
    store_url: updateAvailable ? storeUrl : null,
    message: updateAvailable ? env.APP_UPDATE_MESSAGE ?? null : null,
  };
}

export default async function appVersionRoutes(app: FastifyInstance): Promise<void> {
  app.get('/version', async (request: FastifyRequest, reply) => {
    const query = request.query as { platform?: string; version?: string };
    const platform: Platform = query.platform === 'ios' ? 'ios' : 'android';
    const version = query.version || (request.headers['x-app-version'] as string | undefined);
    reply.header('Cache-Control', 'public, max-age=300');
    return evaluateAppVersion(platform, version);
  });
}
