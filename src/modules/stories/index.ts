import type { FastifyInstance } from 'fastify';
import postRoutes from './postRoutes.js';
import mediaRoutes from './mediaRoutes.js';
import likeRoutes from './likeRoutes.js';
import shareRoutes from './shareRoutes.js';
import commentRoutes from './commentRoutes.js';

/**
 * Trip Stories feed — mounted under `/api/stories`.
 * Split by responsibility; all business logic lives in
 * services/stories/*, routes only do validation + auth + shape.
 */

export default async function storiesRoutes(app: FastifyInstance): Promise<void> {
  await app.register(postRoutes);
  await app.register(mediaRoutes);
  await app.register(likeRoutes);
  await app.register(shareRoutes);
  await app.register(commentRoutes);

  app.setNotFoundHandler((_req, reply) => {
    reply.status(404).send({ detail: 'Trip Stories endpoint not found' });
  });
}