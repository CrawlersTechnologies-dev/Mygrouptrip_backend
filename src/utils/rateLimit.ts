import { FastifyRequest } from 'fastify';
import { logger } from './logger.js';
import { getRateLimiter } from './rateLimiter.js';
import { env } from '../config/env.js';
import { Msg91Service } from '../services/msg91.service.js';

/**
 * Async rate-limit helper (Redis or in-memory). Throws a plain object with
 * `.statusCode = 429` + `.message = "Too many requests. Slow down."` which the
 * global error handler in `app.ts` turns into the exact FastAPI response
 * shape: `{ "detail": "Too many requests. Slow down." }`.
 *
 * Client-IP resolution honors X-Forwarded-For (first hop) — necessary behind
 * K8s ingress where `request.ip` is a proxy pod IP.
 */
function clientIp(request: FastifyRequest): string {
  return request.ip || 'unknown';
}

const SECURITY_SENSITIVE_PREFIXES = [
  'login',
  'register',
  'verify_otp',
  'reset',
  'forgot',
  'del_otp',
  'bank_otp',
  'bank_reveal',
  'register_initiate',
  'register_verify_otp',
  'register_complete',
  'register_resend_otp',
  'register_phone_verify',
  'register_email_verify',
  'otp_verify',
  'link_phone',
  'phone_set_direct',
];

export function isSecuritySensitiveRateLimitKey(key: string): boolean {
  return SECURITY_SENSITIVE_PREFIXES.some(
    (prefix) => key === prefix || key.startsWith(`${prefix}:`),
  );
}

export class RateLimitError extends Error {
  statusCode = 429;
  retryAfter: number;

  constructor(retryAfter: number) {
    super('Too many requests. Slow down.');
    this.retryAfter = retryAfter;
  }
}

// Headroom for one person on several networks; still caps an attacker who
// rotates IPs against a single account.
const ACCOUNT_WIDE_FACTOR = 3;

/**
 * One bucket per account however the identifier is typed, so
 * `+91 98765 43210`, `09876543210` and `9876543210` share a limit.
 */
export function normalizeRateLimitAccount(accountKey: string): string {
  const trimmed = accountKey.trim().toLowerCase();
  if (!/^\+?[\d\s\-().]+$/.test(trimmed)) return trimmed;
  try {
    return Msg91Service.normalizePhone(trimmed).e164Phone;
  } catch {
    return trimmed;
  }
}

export async function rateLimit(
  key: string,
  maxCalls: number,
  windowSec: number,
  request: FastifyRequest,
  accountKey?: string,
): Promise<void> {
  const ip = clientIp(request);
  const account = accountKey ? normalizeRateLimitAccount(accountKey) : '';
  const buckets = [{ key: `${key}:${ip}` + (account ? `:${account}` : ''), max: maxCalls }];
  if (account) {
    buckets.push({ key: `${key}:account:${account}`, max: maxCalls * ACCOUNT_WIDE_FACTOR });
  }
  const limiter = getRateLimiter();
  const isSecurity = isSecuritySensitiveRateLimitKey(key);

  for (const bucket of buckets) {
    try {
      const { allowed, retryAfter } = await limiter.check(bucket.key, bucket.max, windowSec, isSecurity);
      if (!allowed) {
        logger.info({ key: bucket.key, retryAfter }, 'rate_limit HIT');
        throw new RateLimitError(retryAfter);
      }
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      if (isSecurity) {
        logger.warn({ err, key: bucket.key }, 'rate_limit check failed on security route (failing closed)');
        throw new RateLimitError(windowSec);
      }
      // Never block a non-security request due to limiter infra failure.
      logger.warn({ err, key: bucket.key }, 'rate_limit check failed (bypassing)');
    }
  }
}
