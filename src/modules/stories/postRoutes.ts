import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import { TripPostIn } from '../../validators/schemas.js';
import { prisma } from '../../shared/database/prisma.client.js';
import * as postService from './postService.js';
import * as feedService from './feedService.js';

export default async function postRoutes(app: FastifyInstance): Promise<void> {
  app.post('/posts', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const data = TripPostIn.parse(request.body);

    let tripName = data.trip_name;
    if (data.trip_id) {
      const t = await prisma.trip.findUnique({ where: { trip_id: data.trip_id }, select: { name: true } });
      if (t?.name) tripName = t.name;
    }
    return postService.createPost(user, { ...data, trip_name: tripName });
  });

  app.get('/posts', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const q = request.query as { cursor?: string; limit?: string };
    const limit = Math.max(1, Math.min(parseInt(q.limit ?? '20', 10) || 20, 50));
    return feedService.listFeed(user.user_id, { cursor: q.cursor ?? null, limit });
  });

  app.get('/posts/:post_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { post_id } = request.params as { post_id: string };
    return postService.getPost(post_id, requireUser(request).user_id);
  });

  app.put('/posts/:post_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { post_id } = request.params as { post_id: string };
    const user = requireUser(request);
    const data = TripPostIn.parse(request.body);

    let tripName = data.trip_name;
    if (data.trip_id) {
      const t = await prisma.trip.findUnique({ where: { trip_id: data.trip_id }, select: { name: true } });
      if (t?.name) tripName = t.name;
    }
    return postService.updatePost(post_id, user, { ...data, trip_name: tripName });
  });

  app.delete('/posts/:post_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { post_id } = request.params as { post_id: string };
    return postService.deletePost(post_id, requireUser(request));
  });


  app.get('/my-trips', { preHandler: authGuard }, async (request: FastifyRequest) =>
    postService.myTrips(requireUser(request).user_id),
  );
}