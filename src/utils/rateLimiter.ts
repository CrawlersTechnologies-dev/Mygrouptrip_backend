import { redisManager } from './redisManager.js';
import { env } from '../config/env.js';

/**
 * Sliding-window rate limiter with two backends:
 *  - RedisRateLimiter    — INCR + EXPIRE per (client_id, bucket)
 *  - InMemoryRateLimiter — process-local map; matches Redis semantics
 *
 * Both expose `check(key, limit, windowSec)` -> { allowed, retryAfter }.
 */
export interface RateResult {
  allowed: boolean;
  retryAfter: number;
}

const MAX_INMEMORY_ENTRIES = 50_000;

const INCR_EXPIRE_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`;

export class InMemoryRateLimiter {
  private counts = new Map<string, number>();

  async check(key: string, limit: number, windowSec: number, _failClosed = false): Promise<RateResult> {
    const bucketSec = Math.max(1, Math.floor(windowSec / 6));

    const now = Math.floor(Date.now() / 1000);
    const nowBucket = Math.floor(now / bucketSec);
    const minBucket = nowBucket - Math.floor(windowSec / bucketSec) + 1;

    const currentKey = `${key}::${nowBucket}`;
    this.counts.set(currentKey, (this.counts.get(currentKey) ?? 0) + 1);

    let total = 0;
    const stale: string[] = [];
    for (const [k, v] of this.counts) {
      const idx = k.lastIndexOf('::');
      const bucket = idx >= 0 ? parseInt(k.slice(idx + 2), 10) : 0;
      const bareKey = idx >= 0 ? k.slice(0, idx) : k;
      if (bareKey === key && bucket >= minBucket) total += v;
      else if (bucket < minBucket - 5) stale.push(k);
    }
    for (const s of stale) this.counts.delete(s);

    if (this.counts.size > MAX_INMEMORY_ENTRIES) {
      // Evict oldest entries by bucket number (cheap approximation of LRU)
      const entries = Array.from(this.counts.keys()).sort((a, b) => {
        const ba = parseInt(a.slice(a.lastIndexOf('::') + 2), 10);
        const bb = parseInt(b.slice(b.lastIndexOf('::') + 2), 10);
        return ba - bb;
      });
      const excess = this.counts.size - MAX_INMEMORY_ENTRIES;
      for (let i = 0; i < excess; i++) this.counts.delete(entries[i]);
    }

    if (total > limit) return { allowed: false, retryAfter: bucketSec };
    return { allowed: true, retryAfter: 0 };
  }
}

export class RedisRateLimiter {
  private inMemoryFallback = new InMemoryRateLimiter();

  async check(key: string, limit: number, windowSec: number, failClosed = false): Promise<RateResult> {
    const client = redisManager.client;
    const bucketSec = Math.max(1, Math.floor(windowSec / 6));

    if (!client) {
      if (failClosed) {
        return { allowed: false, retryAfter: bucketSec };
      }
      return this.inMemoryFallback.check(key, limit, windowSec, false);
    }

    try {
      const now = Math.floor(Date.now() / 1000);
      const nowBucket = Math.floor(now / bucketSec);
      const numBuckets = Math.max(1, Math.floor(windowSec / bucketSec));

      const curKey = `rl:${key}:${nowBucket}`;
      const cnt = (await client.eval(
        INCR_EXPIRE_LUA,
        1,
        curKey,
        windowSec + bucketSec,
      )) as number;

      let total = cnt;
      if (numBuckets > 1) {
        const prevKeys: string[] = [];
        for (let i = 1; i < numBuckets; i++) {
          prevKeys.push(`rl:${key}:${nowBucket - i}`);
        }
        const vals = await client.mget(...prevKeys);
        for (const v of vals) {
          if (v !== null) total += parseInt(v, 10);
        }
      }

      if (total > limit) return { allowed: false, retryAfter: bucketSec };
      return { allowed: true, retryAfter: 0 };
    } catch {
      if (failClosed) {
        return { allowed: false, retryAfter: bucketSec };
      }
      return this.inMemoryFallback.check(key, limit, windowSec, false);
    }
  }
}

let singleton: InMemoryRateLimiter | RedisRateLimiter | null = null;

export function getRateLimiter(): InMemoryRateLimiter | RedisRateLimiter {
  if (redisManager.available && redisManager.client) {
    if (!(singleton instanceof RedisRateLimiter)) singleton = new RedisRateLimiter();
  } else if (!(singleton instanceof InMemoryRateLimiter)) {
    singleton = new InMemoryRateLimiter();
  }
  return singleton!;
}
