import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import * as likeService from './likeService.js';

export default async function likeRoutes(app: FastifyInstance): Promise<void> {
  app.post('/posts/:post_id/like', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { post_id } = request.params as { post_id: string };
    return likeService.toggleLike(post_id, requireUser(request).user_id);
  });
}