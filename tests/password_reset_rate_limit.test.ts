import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import * as limits from '../src/utils/rateLimit.js';
import * as auth from '../src/modules/auth/auth.service.js';

afterEach(() => vi.restoreAllMocks());

describe('password reset request limits', () => {
  it('isolates reset sessions using hashed tokens while keeping an overall IP cap', async () => {
    const limit = vi.spyOn(limits, 'rateLimit').mockResolvedValue();
    const reset = vi.spyOn(auth, 'resetPassword').mockResolvedValue([{ ok: true }, null]);
    const app = await buildApp();
    try {
      for (const token of ['reset-session-one', 'reset-session-two']) {
        const res = await app.inject({ method: 'POST', url: '/api/auth/reset-password', payload: { token, password: 'fixture-password' } });
        expect(res.statusCode).toBe(200);
        expect(limit).toHaveBeenCalledWith('reset', 3, 300, expect.anything(), createHash('sha256').update(token).digest('hex'));
      }
      expect(limit.mock.calls.filter(call => call[0] === 'reset:ip')).toHaveLength(2);
      expect(reset).toHaveBeenCalledTimes(2);
      expect(limits.isSecuritySensitiveRateLimitKey('reset:ip')).toBe(true);
    } finally { await app.close(); }
  });

  it('returns Retry-After and never resets a password while throttled', async () => {
    vi.spyOn(limits, 'rateLimit').mockRejectedValue(new limits.RateLimitError(120));
    const reset = vi.spyOn(auth, 'resetPassword');
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/auth/reset-password', payload: { token: 'reset-session', password: 'fixture-password' } });
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBe('120');
      expect(reset).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
