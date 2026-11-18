import { redisManager } from './redisManager.js';

interface CacheEntry {
  createdAt: number;
  data: unknown;
}

const TTL_SEC = 60;
const MAX_INMEMORY_ENTRIES = 10_000;

class InMemoryInviteCache {
  private store = new Map<string, CacheEntry>();

  async get(code: string): Promise<Record<string, unknown> | null> {
    const entry = this.store.get(code);
    if (!entry) return null;
    if (Date.now() / 1000 - entry.createdAt > TTL_SEC) {
      this.store.delete(code);
      return null;
    }
    return entry.data as Record<string, unknown>;
  }

  async set(code: string, data: Record<string, unknown>): Promise<void> {
    if (this.store.size >= MAX_INMEMORY_ENTRIES) {
      const sorted = Array.from(this.store.entries()).sort(
        (a, b) => a[1].createdAt - b[1].createdAt,
      );
      const evict = Math.max(1, Math.floor(MAX_INMEMORY_ENTRIES / 10));
      for (let i = 0; i < evict; i++) this.store.delete(sorted[i][0]);
    }
    this.store.set(code, { createdAt: Date.now() / 1000, data });
  }

  async delete(code: string): Promise<void> {
    this.store.delete(code);
  }
}

class RedisInviteCache {
  private prefix = 'invite';

  async get(code: string): Promise<Record<string, unknown> | null> {
    const client = redisManager.client;
    if (!client) return null;
    const raw = await client.get(`${this.prefix}:${code}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  async set(code: string, data: Record<string, unknown>): Promise<void> {
    const client = redisManager.client;
    if (!client) return;
    await client.setex(`${this.prefix}:${code}`, TTL_SEC, JSON.stringify(data));
  }

  async delete(code: string): Promise<void> {
    const client = redisManager.client;
    if (!client) return;
    await client.del(`${this.prefix}:${code}`);
  }
}


let singleton: InMemoryInviteCache | RedisInviteCache | null = null;

export function getInviteCache(): InMemoryInviteCache | RedisInviteCache {
  if (redisManager.available && redisManager.client) {
    if (!(singleton instanceof RedisInviteCache)) singleton = new RedisInviteCache();
  } else if (!(singleton instanceof InMemoryInviteCache)) {
    singleton = new InMemoryInviteCache();
  }
  return singleton!;
}
