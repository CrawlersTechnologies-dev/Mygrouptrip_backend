import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { CaptionUpdate } from './gallery.schema.js';
import * as gs from './gallery.service.js';
import * as repo from './gallery.repository.js';

async function verifyMember(trip_id: string, user_id: string): Promise<string> {
  const trip = await repo.findTripById(trip_id);
  if (!trip) throw httpError(404, 'Trip not found');

  if (trip.leader_id === user_id) return trip.trip_id;

  if (trip.host_profile_id) {
    const { prisma } = await import('../../shared/database/prisma.client.js');
    const host = await prisma.hostProfile.findUnique({
      where: { host_id: trip.host_profile_id },
      include: {
        members: {
          where: { user_id, status: 'ACTIVE' },
        },
      },
    });
    if (host && (host.user_id === user_id || (host.members && host.members.length > 0))) {
      return trip.trip_id;
    }
  }

  const m = await repo.findTripMember(trip.trip_id, user_id);
  const isApproved = Boolean(
    m &&
    (m.request_status === 'approved' || m.request_status === 'active') &&
    m.status !== 'not_going'
  );
  if (!isApproved) {
    throw httpError(403, 'Access denied: Must be an approved trip member');
  }

  return trip.trip_id;
}

export async function uploadImageHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);

  const parts = (request as unknown as {
    parts: () => AsyncIterable<{ type: string; fieldname: string; filename?: string; toBuffer: () => Promise<Buffer>; value?: unknown }>;
  }).parts();
  let filename = 'upload.jpg';
  let raw: Buffer | null = null;
  let caption = '';
  for await (const part of parts) {
    if (part.type === 'file') {
      filename = part.filename || filename;
      raw = await part.toBuffer();
    } else if (part.fieldname === 'caption') {
      caption = String(part.value ?? '');
    }
  }
  if (!raw) throw httpError(400, 'File is required');
  const [result, err] = await gs.uploadImage(resolvedTripId, filename, raw, caption, user);
  if (err || !result) throw httpError(400, err ?? 'Upload failed');
  return result;
}

export async function listTripGalleryHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  return gs.listTripGallery(resolvedTripId);
}

export async function recentImagesHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const q = request.query as { limit?: string };
  const limit = Math.max(1, Math.min(parseInt(q.limit ?? '5', 10) || 5, 100));
  const resolvedTripId = await verifyMember(trip_id, requireUser(request).user_id);
  return gs.recentImages(resolvedTripId, limit);
}

export async function gallerySummaryHandler(request: FastifyRequest) {
  const user = requireUser(request);
  return gs.gallerySummaryForUser(user.user_id);
}

export async function deleteImageHandler(request: FastifyRequest) {
  const { image_id } = request.params as { image_id: string };
  const user = requireUser(request);
  const [result, err] = await gs.deleteImage(image_id, user);
  if (err || !result) throw httpError(404, err ?? 'Image not found');
  return result;
}

export async function updateCaptionHandler(request: FastifyRequest) {
  const { image_id } = request.params as { image_id: string };
  const user = requireUser(request);
  const data = CaptionUpdate.parse(request.body);
  const [result, err] = await gs.updateCaption(image_id, data.caption, user);
  if (err || !result) throw httpError(404, err ?? 'Image not found');
  return result;
}
