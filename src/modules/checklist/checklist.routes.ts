import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import * as controller from './checklist.controller.js';

export async function checklistRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:trip_id/checklist', { preHandler: authGuard }, controller.listItemsHandler);
  app.post('/:trip_id/checklist', { preHandler: authGuard }, controller.createItemHandler);
  app.post('/:trip_id/checklist/toggle/:item_id', { preHandler: authGuard }, controller.toggleCompletionHandler);
  app.patch('/:trip_id/checklist/:item_id', { preHandler: authGuard }, controller.updateItemHandler);
  app.delete('/:trip_id/checklist/:item_id', { preHandler: authGuard }, controller.deleteItemHandler);
  app.post('/:trip_id/checklist/apply-template', { preHandler: authGuard }, controller.applyTemplateHandler);
}

export async function checklistTemplatesRoutes(app: FastifyInstance): Promise<void> {
  app.get('/templates', { preHandler: authGuard }, controller.listTemplatesHandler);
}
