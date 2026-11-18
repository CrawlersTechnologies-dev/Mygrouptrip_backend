import { FastifyReply, FastifyRequest } from 'fastify';
import { logger } from '../utils/logger.js';

const SLOW_MS = 500;
const SKIP_SLOW_PATHS = ['/api/auth/login', '/api/auth/register', '/api/auth/google', '/api/auth/apple'];

/**
 * onRequest / onResponse hooks that stamp `X-Response-Time-ms` on every
 * response and log slow requests. Matches the Starlette TimingMiddleware.
 */
export function attachTimingHooks(app: import('fastify').FastifyInstance): void {
  app.addHook('onRequest', async (request) => {
    (request as unknown as { __startedAt: bigint }).__startedAt = process.hrtime.bigint();
  });

  app.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply, payload) => {
    const started = (request as unknown as { __startedAt?: bigint }).__startedAt;
    if (started !== undefined) {
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
      reply.header('X-Response-Time-ms', elapsedMs.toFixed(1));
      if (
        elapsedMs > SLOW_MS &&
        !SKIP_SLOW_PATHS.some((p) => request.url.startsWith(p))
      ) {
        logger.warn(
          `SLOW ${request.method} ${request.url} ${elapsedMs.toFixed(1)}ms status=${reply.statusCode}`,
        );
      }
    }
    return payload;
  });
}
