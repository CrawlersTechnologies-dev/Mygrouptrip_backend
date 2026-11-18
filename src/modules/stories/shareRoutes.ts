import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import * as shareService from './shareService.js';

export default async function shareRoutes(app: FastifyInstance): Promise<void> {
  app.post('/posts/:post_id/share', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { post_id } = request.params as { post_id: string };
    return shareService.recordShare(post_id, requireUser(request).user_id);
  });
}