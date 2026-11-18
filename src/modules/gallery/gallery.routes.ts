import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import * as controller from './gallery.controller.js';

export async function galleryTripRoutes(app: FastifyInstance): Promise<void> {
  app.post('/:trip_id/gallery/upload', { preHandler: authGuard }, controller.uploadImageHandler);
  app.get('/:trip_id/gallery', { preHandler: authGuard }, controller.listTripGalleryHandler);
  app.get('/:trip_id/gallery/recent', { preHandler: authGuard }, controller.recentImagesHandler);
}

export async function galleryGlobalRoutes(app: FastifyInstance): Promise<void> {
  app.get('/summary', { preHandler: authGuard }, controller.gallerySummaryHandler);
  app.delete('/:image_id', { preHandler: authGuard }, controller.deleteImageHandler);
  app.patch('/:image_id/caption', { preHandler: authGuard }, controller.updateCaptionHandler);
}
