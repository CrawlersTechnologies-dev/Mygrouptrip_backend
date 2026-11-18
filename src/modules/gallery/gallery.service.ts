import sharp from 'sharp';
import * as storage from '../../utils/storage.js';
import { genGalleryImageId } from '../../utils/ids.js';
import { logger } from '../../utils/logger.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';
import type { Res } from './gallery.types.js';
import * as repo from './gallery.repository.js';

const ALLOWED_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp']);
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const DISPLAY_MAX_DIM = 1200;
const THUMB_SIZE = 300;
const WEBP_QUALITY = 82;
const MAX_CAPTION_LEN = 280;

function validate(filename: string, size: number): string | null {
  const ext = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';
  if (!ALLOWED_EXTENSIONS.has(ext)) return 'Unsupported file type. Allowed: jpg, jpeg, png, webp';
  if (size <= 0) return 'Empty file';
  if (size > MAX_FILE_SIZE) return 'File too large. Maximum size is 10MB';
  return null;
}

async function processImage(raw: Buffer): Promise<{ displayBytes: Buffer; thumbBytes: Buffer }> {
  const base = sharp(raw).rotate();
  const [displayBytes, thumbBytes] = await Promise.all([
    base
      .clone()
      .resize({ width: DISPLAY_MAX_DIM, height: DISPLAY_MAX_DIM, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY, effort: 6 })
      .toBuffer(),
    base
      .clone()
      .resize({ width: THUMB_SIZE, height: THUMB_SIZE, fit: 'cover' })
      .webp({ quality: WEBP_QUALITY, effort: 6 })
      .toBuffer(),
  ]);
  return { displayBytes, thumbBytes };
}

async function isLeader(trip_id: string, user_id: string): Promise<boolean> {
  const trip = await repo.findTripById(trip_id);
  return Boolean(trip && trip.leader_id === user_id);
}

function serialize(i: {
  image_id: string;
  trip_id: string;
  uploaded_by: string;
  uploaded_by_name: string | null;
  uploaded_by_picture: string | null;
  url: string;
  thumbnail_url: string;
  storage_key: string;
  thumbnail_key: string;
  caption: string;
  mime_type: string;
  size: number;
  created_at: Date;
}): Record<string, unknown> {
  return {
    image_id: i.image_id,
    trip_id: i.trip_id,
    uploaded_by: i.uploaded_by,
    uploaded_by_name: i.uploaded_by_name,
    uploaded_by_picture: i.uploaded_by_picture,
    url: i.url,
    thumbnail_url: i.thumbnail_url,
    storage_key: i.storage_key,
    thumbnail_key: i.thumbnail_key,
    caption: i.caption,
    mime_type: i.mime_type,
    size: i.size,
    created_at: i.created_at.toISOString(),
  };
}

export async function uploadImage(
  trip_id: string,
  filename: string,
  raw: Buffer,
  caption: string,
  user: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  if (!storage.isConfigured()) return [null, storage.missingConfigMessage()];
  const err = validate(filename, raw.length);
  if (err) return [null, err];

  let displayBytes: Buffer;
  let thumbBytes: Buffer;
  try {
    ({ displayBytes, thumbBytes } = await processImage(raw));
  } catch (e) {
    return [null, 'Could not read image file'];
  }

  const image_id = genGalleryImageId();
  const original_key = storage.generateStorageKey('gallery', trip_id, 'webp');
  const thumb_key = original_key.replace('.webp', '_thumb.webp');
  try {
    await storage.uploadBytes(original_key, displayBytes, 'image/webp');
    await storage.uploadBytes(thumb_key, thumbBytes, 'image/webp');
  } catch (e) {
    logger.error({ err: e, trip_id }, 'Gallery upload to R2 failed');
    return [null, 'Failed to upload image. Please try again.'];
  }
  const url = await storage.getUrl(original_key);
  const thumbnail_url = await storage.getUrl(thumb_key);
  const created = await repo.createGalleryImage({
    image_id,
    trip_id,
    uploaded_by: user.user_id,
    uploaded_by_name: user.name,
    uploaded_by_picture: user.picture ?? '',
    url,
    thumbnail_url,
    storage_key: original_key,
    thumbnail_key: thumb_key,
    caption: (caption ?? '').trim().slice(0, MAX_CAPTION_LEN),
    mime_type: 'image/webp',
    size: displayBytes.length,
  });
  return [serialize(created), null];
}

export async function listTripGallery(trip_id: string, limit = 500): Promise<Array<Record<string, unknown>>> {
  const rows = await repo.findTripGalleryImages(trip_id);
  return rows.slice(0, limit).map(serialize);
}

export async function recentImages(trip_id: string, limit = 5): Promise<Array<Record<string, unknown>>> {
  const rows = await repo.findRecentGalleryImages(trip_id, limit);
  return rows.map(serialize);
}

export async function deleteImage(image_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true; image_id: string }>> {
  const image = await repo.findImageById(image_id);
  if (!image) return [null, 'Image not found'];
  if (image.uploaded_by !== user.user_id && !(await isLeader(image.trip_id, user.user_id))) {
    return [null, 'Only the uploader or trip leader can delete this image'];
  }
  await storage.deleteObjects([image.storage_key, image.thumbnail_key]);
  await repo.deleteGalleryImage(image_id);
  return [{ ok: true, image_id }, null];
}

export async function updateCaption(image_id: string, caption: string, user: AuthenticatedUser): Promise<Res<Record<string, unknown>>> {
  const image = await repo.findImageById(image_id);
  if (!image) return [null, 'Image not found'];
  if (image.uploaded_by !== user.user_id && !(await isLeader(image.trip_id, user.user_id))) {
    return [null, 'Only the uploader or trip leader can edit this caption'];
  }
  const updated = await repo.updateImageCaption(image_id, (caption ?? '').trim().slice(0, MAX_CAPTION_LEN));
  return [serialize(updated), null];
}

export async function gallerySummaryForUser(
  user_id: string,
): Promise<Array<Record<string, unknown>>> {
  const { prisma } = await import('../../shared/database/prisma.client.js');
  const memberships = await prisma.tripMember.findMany({
    where: {
      user_id,
      request_status: { in: ['approved', 'active'] },
      status: { not: 'not_going' },
    },
    select: {
      trip: {
        select: {
          trip_id: true,
          name: true,
          destination: true,
          _count: {
            select: {
              gallery_images: true,
            },
          },
          gallery_images: {
            take: 1,
            orderBy: {
              created_at: 'desc',
            },
            select: {
              thumbnail_url: true,
              created_at: true,
            },
          },
        },
      },
    },
  });

  return memberships
    .map(({ trip }) => ({
      trip_id: trip.trip_id,
      name: trip.name,
      destination: trip.destination,
      photo_count: trip._count.gallery_images,
      cover_url: trip.gallery_images[0]?.thumbnail_url ?? null,
      latest_upload_at:
        trip.gallery_images[0]?.created_at?.toISOString() ?? null,
    }))
    .sort((a, b) =>
      (b.latest_upload_at ?? '').localeCompare(a.latest_upload_at ?? '')
    );
}
