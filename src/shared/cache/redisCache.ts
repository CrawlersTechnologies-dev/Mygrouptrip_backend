import { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';

let redisClient: Redis | null = null;

export function getRedisClient(): Redis | null {
  if (!redisClient && env.REDIS_URL) {
    try {
      redisClient = new Redis(env.REDIS_URL, {
        maxRetriesPerRequest: 3,
        lazyConnect: true,
      });
      redisClient.on('error', (err: Error) => logger.warn({ err }, '[REDIS_CACHE] Redis connection warning'));
      redisClient.connect().catch(() => {
        /* silent fallback */
      });
    } catch {
      redisClient = null;
    }
  }
  return redisClient;
}

export async function getOrSetCache<T>(
  key: string,
  ttlSeconds: number,
  fetchFn: () => Promise<T>,
): Promise<T> {
  const client = getRedisClient();
  if (!client) return fetchFn();

  try {
    const cached = await client.get(key);
    if (cached) {
      return JSON.parse(cached) as T;
    }
  } catch {
    /* fallback to live fetch */
  }

  const result = await fetchFn();

  try {
    if (result !== null && result !== undefined) {
      await client.setex(key, ttlSeconds, JSON.stringify(result));
    }
  } catch {
    /* ignore write error */
  }

  return result;
}

export async function invalidateCacheKey(key: string): Promise<void> {
  const client = getRedisClient();
  if (client) {
    try {
      await client.del(key);
    } catch {
      /* ignore */
    }
  }
}
