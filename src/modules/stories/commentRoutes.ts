import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import { TripPostCommentIn } from '../../validators/schemas.js';
import * as commentService from './commentService.js';

export default async function commentRoutes(app: FastifyInstance): Promise<void> {
  app.get('/posts/:post_id/comments', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { post_id } = request.params as { post_id: string };
    return commentService.listComments(post_id, requireUser(request).user_id);
  });

  app.post('/posts/:post_id/comments', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { post_id } = request.params as { post_id: string };
    const user = requireUser(request);
    const data = TripPostCommentIn.parse(request.body);
    return commentService.addComment(post_id, user, data.text);
  });

  app.patch('/posts/:post_id/comments/:comment_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { post_id, comment_id } = request.params as { post_id: string; comment_id: string };
    const user = requireUser(request);
    const data = TripPostCommentIn.parse(request.body);
    return commentService.updateComment(post_id, comment_id, user, data.text);
  });

  app.delete('/posts/:post_id/comments/:comment_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { post_id, comment_id } = request.params as { post_id: string; comment_id: string };
    const user = requireUser(request);
    return commentService.deleteComment(post_id, comment_id, user);
  });
}