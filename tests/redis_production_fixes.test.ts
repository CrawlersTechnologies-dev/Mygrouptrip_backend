import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RedisRateLimiter, InMemoryRateLimiter, getRateLimiter } from '../src/utils/rateLimiter.js';
import { rateLimit, isSecuritySensitiveRateLimitKey, RateLimitError } from '../src/utils/rateLimit.js';
import { redisManager } from '../src/utils/redisManager.js';
import { EventsService } from '../src/modules/events/events.service.js';
import { BookingsSweeper } from '../src/modules/bookings/bookings.sweeper.js';
import { scheduleBookingSweeper } from '../src/shared/queue/bullQueue.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Redis Production Readiness Fixes Verification', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // 1. Rate Limiter Atomicity & Fail-Closed Behavior (P0-1 & P0-3)
  // ==========================================================================
  describe('Rate Limiter Atomicity & Security Fail-Closed', () => {
    it('[RATE-01] executes atomic Lua script containing INCR and EXPIRE', async () => {
      const evalMock = vi.fn().mockResolvedValue(1);
      const mockClient = {
        eval: evalMock,
        mget: vi.fn().mockResolvedValue([]),
      };

      const origClient = redisManager.client;
      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(mockClient as any);

      const limiter = new RedisRateLimiter();
      const res = await limiter.check('test_user_1', 10, 60);

      expect(evalMock).toHaveBeenCalled();
      const [luaScript, numKeys, key, ttl] = evalMock.mock.calls[0];
      expect(luaScript).toContain("redis.call('INCR', KEYS[1])");
      expect(luaScript).toContain("redis.call('EXPIRE', KEYS[1], ARGV[1])");
      expect(numKeys).toBe(1);
      expect(key).toMatch(/^rl:test_user_1:\d+$/);
      expect(ttl).toBeGreaterThanOrEqual(60);
      expect(res.allowed).toBe(true);

      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(origClient);
    });

    it('[RATE-02] enforces rate limits when total count exceeds limit', async () => {
      const evalMock = vi.fn().mockResolvedValue(6);
      const mgetMock = vi.fn().mockResolvedValue(['2', '3']);
      const mockClient = {
        eval: evalMock,
        mget: mgetMock,
      };

      const origClient = redisManager.client;
      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(mockClient as any);

      const limiter = new RedisRateLimiter();
      const res = await limiter.check('test_limit', 5, 60);

      expect(res.allowed).toBe(false);
      expect(res.retryAfter).toBeGreaterThan(0);

      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(origClient);
    });

    it('[RATE-03] fails closed (allowed: false) for security-critical routes when Redis is unavailable', async () => {
      const origClient = redisManager.client;
      const origAvailable = redisManager.available;
      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(null);
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(false);

      const limiter = new RedisRateLimiter();
      const res = await limiter.check('login:127.0.0.1', 5, 60, true);
      expect(res.allowed).toBe(false);
      expect(res.retryAfter).toBeGreaterThan(0);

      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(origClient);
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(origAvailable);
    });

    it('[RATE-04] correctly identifies security-sensitive keys', () => {
      expect(isSecuritySensitiveRateLimitKey('login')).toBe(true);
      expect(isSecuritySensitiveRateLimitKey('verify_otp')).toBe(true);
      expect(isSecuritySensitiveRateLimitKey('register_initiate')).toBe(true);
      expect(isSecuritySensitiveRateLimitKey('del_otp:user_123')).toBe(true);
      expect(isSecuritySensitiveRateLimitKey('bank_otp:user_123')).toBe(true);
      expect(isSecuritySensitiveRateLimitKey('public_search')).toBe(false);
      expect(isSecuritySensitiveRateLimitKey('browse_destinations')).toBe(false);
    });

    it('[RATE-05] throws RateLimitError when security route rate limit fails closed on infra error', async () => {
      const mockLimiter = {
        check: vi.fn().mockRejectedValue(new Error('Redis cluster unreachable')),
      };

      const mockRequest = {
        ip: '203.0.113.195',
        headers: {},
      } as any;

      vi.spyOn(await import('../src/utils/rateLimiter.js'), 'getRateLimiter').mockReturnValue(mockLimiter as any);

      await expect(rateLimit('login', 5, 60, mockRequest)).rejects.toThrow(RateLimitError);
    });

    it('[RATE-06] shares one account bucket across phone formats and across IPs', async () => {
      const checks: Array<[string, number]> = [];
      const mockLimiter = {
        check: vi.fn().mockImplementation(async (key: string, limit: number) => {
          checks.push([key, limit]);
          return { allowed: true, retryAfter: 0 };
        }),
      };
      vi.spyOn(await import('../src/utils/rateLimiter.js'), 'getRateLimiter').mockReturnValue(mockLimiter as any);

      await rateLimit('otp_verify', 10, 300, { ip: '203.0.113.1', headers: {} } as any, '+91 98765 43210');
      await rateLimit('otp_verify', 10, 300, { ip: '203.0.113.2', headers: {} } as any, '09876543210');
      await rateLimit('login', 10, 60, { ip: '203.0.113.3', headers: {} } as any, ' User0@Example.com ');

      expect(checks).toEqual([
        ['otp_verify:203.0.113.1:+919876543210', 10],
        ['otp_verify:account:+919876543210', 30],
        ['otp_verify:203.0.113.2:+919876543210', 10],
        ['otp_verify:account:+919876543210', 30],
        ['login:203.0.113.3:user0@example.com', 10],
        ['login:account:user0@example.com', 30],
      ]);
    });

    it('[RATE-07] blocks an account once its cross-IP bucket is spent', async () => {
      const mockLimiter = {
        check: vi.fn().mockImplementation(async (key: string) => ({
          allowed: !key.includes(':account:'),
          retryAfter: key.includes(':account:') ? 120 : 0,
        })),
      };
      vi.spyOn(await import('../src/utils/rateLimiter.js'), 'getRateLimiter').mockReturnValue(mockLimiter as any);

      await expect(
        rateLimit('otp_verify', 10, 300, { ip: '198.51.100.99', headers: {} } as any, '9876543210'),
      ).rejects.toThrow(RateLimitError);
    });
  });

  // ==========================================================================
  // 2. Client IP Spoofing Prevention (P0-2)
  // ==========================================================================
  describe('Client IP Spoofing Prevention', () => {
    it('[IP-01] uses trusted request.ip and ignores spoofed x-forwarded-for headers', async () => {
      let bucketKeyCaptured = '';
      const mockLimiter = {
        check: vi.fn().mockImplementation(async (key: string) => {
          bucketKeyCaptured = key;
          return { allowed: true, retryAfter: 0 };
        }),
      };

      vi.spyOn(await import('../src/utils/rateLimiter.js'), 'getRateLimiter').mockReturnValue(mockLimiter as any);

      const mockRequest = {
        ip: '198.51.100.45',
        headers: {
          'x-forwarded-for': '1.2.3.4, 5.6.7.8',
        },
      } as any;

      await rateLimit('search_explore', 20, 60, mockRequest);

      expect(bucketKeyCaptured).toBe('search_explore:198.51.100.45');
    });
  });

  // ==========================================================================
  // 3. Event Cache Invalidation & Chunked Eviction (P0-4)
  // ==========================================================================
  describe('Event Cache Invalidation & Chunked Eviction', () => {
    it('[CACHE-01] evictExploreCache scans and unlinks cache:events:explore:* in chunks', async () => {
      const unlinkedKeys: string[] = [];
      const mockClient = {
        scanStream: vi.fn().mockReturnValue((async function* () {
          yield ['cache:events:explore:1', 'cache:events:explore:2'];
          yield ['cache:events:explore:3'];
        })()),
        unlink: vi.fn().mockImplementation(async (...keys: string[]) => {
          unlinkedKeys.push(...keys);
          return keys.length;
        }),
        del: vi.fn(),
      };

      const origClient = redisManager.client;
      const origAvailable = redisManager.available;
      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(mockClient as any);
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(true);

      await EventsService.evictExploreCache();

      expect(mockClient.scanStream).toHaveBeenCalledWith({
        match: 'cache:events:explore:*',
        count: 500,
      });
      expect(mockClient.unlink).toHaveBeenCalled();
      expect(unlinkedKeys).toEqual([
        'cache:events:explore:1',
        'cache:events:explore:2',
        'cache:events:explore:3',
      ]);

      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(origClient);
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(origAvailable);
    });

    it('[CACHE-02] evictEventCache with eventId invalidates both detail and explore cache', async () => {
      const scanMatches: string[] = [];
      const mockClient = {
        scanStream: vi.fn().mockImplementation(({ match }) => {
          scanMatches.push(match);
          return (async function* () {
            yield [`${match}_sample`];
          })();
        }),
        unlink: vi.fn().mockResolvedValue(1),
        del: vi.fn(),
      };

      const origClient = redisManager.client;
      const origAvailable = redisManager.available;
      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(mockClient as any);
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(true);

      await EventsService.evictEventCache('evt_test_99');

      expect(scanMatches).toContain('cache:events:detail:evt_test_99:*');
      expect(scanMatches).toContain('cache:events:explore:*');

      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(origClient);
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(origAvailable);
    });

    it('[CACHE-03] cache eviction failure does not throw or fail caller', async () => {
      const mockClient = {
        scanStream: vi.fn().mockImplementation(() => {
          throw new Error('Redis connection lost');
        }),
      };

      const origClient = redisManager.client;
      const origAvailable = redisManager.available;
      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(mockClient as any);
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(true);

      await expect(EventsService.evictEventCache('evt_err')).resolves.not.toThrow();

      vi.spyOn(redisManager, 'client', 'get').mockReturnValue(origClient);
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(origAvailable);
    });
  });

  // ==========================================================================
  // 4. Bounded In-Memory Fallback Cache (P0-5)
  // ==========================================================================
  describe('Bounded In-Memory Redis Fallback', () => {
    it('[FALLBACK-01] caps in-memory fallback cache and prunes expired items', async () => {
      const origAvailable = redisManager.available;
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(false);

      redisManager.clearMemoryCache();
      expect(redisManager.memoryCacheSize).toBe(0);

      await redisManager.set('item_expired_1', 'val1', -1);
      await redisManager.set('item_valid_1', 'val2', 60);

      const val1 = await redisManager.get('item_expired_1');
      expect(val1).toBeNull();

      const val2 = await redisManager.get('item_valid_1');
      expect(val2).toBe('val2');

      redisManager.clearMemoryCache();
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(origAvailable);
    });

    it('[FALLBACK-02] preserves bounded size under high volume insertion', async () => {
      const origAvailable = redisManager.available;
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(false);

      redisManager.clearMemoryCache();

      for (let i = 0; i < 5100; i++) {
        await redisManager.set(`test_key_${i}`, `value_${i}`, 60);
      }

      expect(redisManager.memoryCacheSize).toBeLessThanOrEqual(5000);

      redisManager.clearMemoryCache();
      vi.spyOn(redisManager, 'available', 'get').mockReturnValue(origAvailable);
    });
  });

  // ==========================================================================
  // 5. Booking Sweeper Scheduler & Idempotency (P1)
  // ==========================================================================
  describe('Booking Sweeper Scheduler & Idempotency', () => {
    it('[SWEEP-01] scheduleBookingSweeper registers 60s repeatable job scheduler in BullMQ', async () => {
      const registeredSchedulers: any[] = [];
      const mockQueue = {
        upsertJobScheduler: vi.fn().mockImplementation(async (id, opts, template) => {
          registeredSchedulers.push({ id, opts, template });
        }),
      };

      const bullQueueModule = await import('../src/shared/queue/bullQueue.js');
      vi.spyOn(bullQueueModule, 'getMainQueue').mockReturnValue(mockQueue as any);

      const result = await scheduleBookingSweeper(mockQueue as any);
      expect(result).toBe(true);
      expect(mockQueue.upsertJobScheduler).toHaveBeenCalled();
      const sched = registeredSchedulers[0];
      expect(sched.id).toBe('booking_sweep_scheduler');
      expect(sched.opts.every).toBe(60000);
      expect(sched.template.data.type).toBe('booking_sweep');
    });

    it('[SWEEP-02] sweepExpiredPendingBookings is idempotent and releases expired holds', async () => {
      let updateCount = 0;
      const origUpdateMany = prisma.eventBooking.updateMany;

      prisma.eventBooking.updateMany = vi.fn().mockImplementation(async ({ where }) => {
        if (updateCount === 0) {
          updateCount++;
          return { count: 3 };
        }
        return { count: 0 };
      }) as any;

      const firstRun = await BookingsSweeper.sweepExpiredPendingBookings();
      expect(firstRun).toBe(3);

      const secondRun = await BookingsSweeper.sweepExpiredPendingBookings();
      expect(secondRun).toBe(0);

      prisma.eventBooking.updateMany = origUpdateMany;
    });
  });
});
