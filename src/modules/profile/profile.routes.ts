import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import * as controller from './profile.controller.js';

export async function profileRoutes(app: FastifyInstance): Promise<void> {
  app.put('', { preHandler: authGuard }, controller.updateProfileHandler);
  app.put('/theme', { preHandler: authGuard }, controller.updateThemeHandler);
  app.put('/hidden-features', { preHandler: authGuard }, controller.updateHiddenFeaturesHandler);
  app.put('/location', { preHandler: authGuard }, controller.updateLocationHandler);
  app.get('/location', { preHandler: authGuard }, controller.getLocationHandler);
}
