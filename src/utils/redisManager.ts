import { Redis } from 'ioredis';
import { env } from '../config/env.js';

/**
 * Optional Redis manager with graceful fallback.
 *  - If REDIS_URL is unset or connection fails, Redis is DISABLED and all consumers use in-memory fallback.
 */
const MAX_MEMORY_CACHE_ENTRIES = 5000;
const RECONNECT_BASE_DELAY_MS = 200;
const RECONNECT_MAX_DELAY_MS = 30_000;

/** Exponential backoff capped at RECONNECT_MAX_DELAY_MS; never gives up, so a Redis blip is not permanent. */
export function redisReconnectDelay(attempt: number): number {
  return Math.min(RECONNECT_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1), RECONNECT_MAX_DELAY_MS);
}

/** Redis is configured for this deployment but cannot currently answer. */
export class RedisUnavailableError extends Error {
  constructor() {
    super('Redis is configured but unavailable');
    this.name = 'RedisUnavailableError';
  }
}

class RedisManager {
  private _client: Redis | null = null;
  private _available = false;
  private _configured = false;
  private _memoryCache = new Map<string, { value: string; expiresAt: number }>();

  get client(): Redis | null {
    return this.available ? this._client : null;
  }

  get available(): boolean {
    return this._available && this._client?.status === 'ready';
  }

  /** True once connect() has seen a REDIS_URL, i.e. memory is a fallback rather than the intended store. */
  get configured(): boolean {
    return this._configured;
  }

  get memoryCacheSize(): number {
    return this._memoryCache.size;
  }

  clearMemoryCache(): void {
    this._memoryCache.clear();
  }

  private pruneMemoryCache(): void {
    const now = Date.now();
    for (const [key, item] of this._memoryCache) {
      if (item.expiresAt < now) {
        this._memoryCache.delete(key);
      }
    }

    if (this._memoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
      const sorted = Array.from(this._memoryCache.entries()).sort(
        (a, b) => a[1].expiresAt - b[1].expiresAt,
      );
      const excess = this._memoryCache.size - MAX_MEMORY_CACHE_ENTRIES + 1;
      for (let i = 0; i < excess; i++) {
        this._memoryCache.delete(sorted[i][0]);
      }
    }
  }

  async get(key: string): Promise<string | null> {
    if (this._available && this._client) {
      try {
        return await this._client.get(key);
      } catch {
        /* fallback to memory */
      }
    }
    const item = this._memoryCache.get(key);
    if (!item) return null;
    if (item.expiresAt < Date.now()) {
      this._memoryCache.delete(key);
      return null;
    }
    return item.value;
  }

  /**
   * Read that never silently substitutes the per-process cache for configured Redis.
   * Without REDIS_URL the memory cache is the intended store and is read as usual.
   * @throws RedisUnavailableError when Redis is configured but not ready or the read fails.
   */
  async getStrict(key: string): Promise<string | null> {
    if (!this._configured) return this.get(key);
    if (!this.available || !this._client) throw new RedisUnavailableError();
    try {
      return await this._client.get(key);
    } catch {
      throw new RedisUnavailableError();
    }
  }

  async set(key: string, value: string, ttlSeconds = 600): Promise<void> {
    if (this._available && this._client) {
      try {
        await this._client.set(key, value, 'EX', ttlSeconds);
        return;
      } catch {
        /* fallback to memory */
      }
    }

    if (this._memoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
      this.pruneMemoryCache();
    }

    this._memoryCache.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async del(...keys: string[]): Promise<void> {
    if (this._available && this._client && keys.length > 0) {
      try {
        await this._client.del(...keys);
      } catch {
        /* fallback to memory */
      }
    }
    for (const k of keys) {
      this._memoryCache.delete(k);
    }
  }

  async incr(key: string, ttlSeconds = 7 * 24 * 3600): Promise<number> {
    if (this._available && this._client) {
      try {
        const val = await this._client.incr(key);
        if (val === 1) {
          await this._client.expire(key, ttlSeconds);
        }
        return val;
      } catch {
        /* fallback to memory */
      }
    }

    const currentStr = await this.get(key);
    const nextVal = (currentStr ? parseInt(currentStr, 10) : 0) + 1;
    await this.set(key, String(nextVal), ttlSeconds);
    return nextVal;
  }

  async connect(): Promise<void> {
    if (!env.REDIS_URL) {
      // eslint-disable-next-line no-console
      console.info('[redis] REDIS_URL not set — Redis disabled (in-memory fallback active).');
      return;
    }
    this._configured = true;
    const client = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      enableOfflineQueue: false,
      retryStrategy: redisReconnectDelay,
    });
    client.on('error', () => {
      // Connection errors surface through status changes and the reconnect loop.
    });
    client.on('ready', () => {
      if (!this._available) {
        // eslint-disable-next-line no-console
        console.info('[redis] connected');
      }
      this._available = true;
    });
    client.on('end', () => {
      this._available = false;
    });
    this._client = client;

    try {
      await client.connect();
      const pong = await client.ping();
      if (pong !== 'PONG') {
        // eslint-disable-next-line no-console
        console.warn('[redis] ping failed — disabling Redis');
        await this.close();
      }
    } catch (err) {
      // ioredis keeps reconnecting in the background; consumers use the memory fallback meanwhile.
      // eslint-disable-next-line no-console
      console.warn('[redis] connection failed — in-memory fallback until Redis reconnects:', (err as Error).message);
    }
  }

  async close(): Promise<void> {
    if (this._client) {
      await this._client.quit().catch(() => undefined);
      this._client = null;
      this._available = false;
    }
  }
}

export const redisManager = new RedisManager();
