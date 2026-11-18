import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import { WishlistItemInputSchema, WishlistMergeSchema, WishlistService } from './wishlist.service.js';

/** Mounted at /api/users/me/wishlist. Every route is scoped to the authenticated user. */
export const wishlistRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.get('', { preHandler: authGuard }, async (request) => {
    const user = requireUser(request);
    return { items: await WishlistService.list(user.user_id) };
  });

  app.post('', { preHandler: authGuard }, async (request, reply) => {
    const user = requireUser(request);
    const input = WishlistItemInputSchema.parse(request.body ?? {});
    const item = await WishlistService.add(user.user_id, input);
    return reply.status(201).send({ item });
  });

  app.delete<{ Params: { itemType: string; itemId: string } }>(
    '/:itemType/:itemId',
    { preHandler: authGuard },
    async (request) => {
      const user = requireUser(request);
      const input = WishlistItemInputSchema.parse({
        item_type: request.params.itemType.toUpperCase(),
        item_id: request.params.itemId,
      });
      return WishlistService.remove(user.user_id, input);
    }
  );

  app.post('/merge', { preHandler: authGuard }, async (request) => {
    const user = requireUser(request);
    const { items } = WishlistMergeSchema.parse(request.body ?? {});
    return WishlistService.merge(user.user_id, items);
  });
};
