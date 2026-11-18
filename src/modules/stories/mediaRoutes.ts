import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import * as uploadService from './uploadService.js';

export default async function mediaRoutes(app: FastifyInstance): Promise<void> {
  app.post('/upload', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const multipartReq = request as unknown as Parameters<typeof uploadService.handleUpload>[0];
    return uploadService.handleUpload(multipartReq, user);
  });
}