import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'node:crypto';

export function attachOpenTelemetryHooks(app: FastifyInstance): void {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const traceId = (req.headers['x-trace-id'] as string) || `trace-${crypto.randomUUID()}`;
    (req as any).traceId = traceId;
    reply.header('X-Trace-Id', traceId);
  });
}
