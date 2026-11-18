import sharp from 'sharp';
import { prisma } from '../../shared/database/prisma.client.js';
import * as storage from '../../utils/storage.js';
import { assertVideoContainer } from '../../utils/media.js';
import { genMediaId } from '../../utils/ids.js';
import { httpError } from '../../utils/httpError.js';
import { logger } from '../../utils/logger.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';

/**
 * Owns everything media-shaped: validation, Sharp processing, R2 storage, and
 * the TripPostMedia rows. Posts never touch buffers or R2 directly — they deal
 * only in media_ids. Video is stored as-is (no server transcoding yet — see
 * uploadService.ts and the migration note in the API docs).
 *
 * Storage keys are grouped by media_id (not post_id) because media is uploaded
 * before the post exists in the two-step flow, and R2 has no cheap rename.
 */

export type MediaType = 'IMAGE' | 'VIDEO';

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'heic']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v']);
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const ORIGINAL_MAX_DIM = 1600;
const MEDIUM_MAX_DIM = 800;
const THUMB_SIZE = 320;
const WEBP_QUALITY = 82;
const ORPHAN_TTL_HOURS = 0;

export interface MediaView {
  media_id: string;
  type: MediaType;
  url: string;
  thumbnail: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  size: number;
}

function ext(filename: string): string {
  return filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';
}

export function classify(filename: string, mime: string): MediaType | null {
  if (mime.startsWith('image/') || IMAGE_EXT.has(ext(filename))) return 'IMAGE';
  if (mime.startsWith('video/') || VIDEO_EXT.has(ext(filename))) return 'VIDEO';
  return null;
}

function toView(m: {
  media_id: string;
  type: string;
  url: string;
  thumbnail: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  size: number;
}): MediaView {
  return {
    media_id: m.media_id,
    type: m.type as MediaType,
    url: m.url,
    thumbnail: m.thumbnail,
    width: m.width,
    height: m.height,
    duration: m.duration,
    size: m.size,
  };
}

async function processImage(raw: Buffer): Promise<{
  original: Buffer;
  medium: Buffer;
  thumb: Buffer;
  width: number;
  height: number;
}> {
  const base = sharp(raw).rotate();
  const meta = await base.metadata();
  const [original, medium, thumb] = await Promise.all([
    base
      .clone()
      .resize({ width: ORIGINAL_MAX_DIM, height: ORIGINAL_MAX_DIM, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY, effort: 6 })
      .toBuffer(),
    base
      .clone()
      .resize({ width: MEDIUM_MAX_DIM, height: MEDIUM_MAX_DIM, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY, effort: 6 })
      .toBuffer(),
    base
      .clone()
      .resize({ width: THUMB_SIZE, height: THUMB_SIZE, fit: 'cover' })
      .webp({ quality: WEBP_QUALITY, effort: 6 })
      .toBuffer(),
  ]);
  return { original, medium, thumb, width: meta.width ?? 0, height: meta.height ?? 0 };
}

export async function storeImageMedia(
  user: Pick<AuthenticatedUser, 'user_id'>,
  filename: string,
  raw: Buffer,
): Promise<MediaView> {
  if (!storage.isConfigured()) throw httpError(503, storage.missingConfigMessage());
  if (raw.length === 0) throw httpError(400, 'Empty file');
  if (raw.length > MAX_IMAGE_BYTES) throw httpError(400, 'Image too large. Maximum size is 12MB');

  let processed;
  try {
    processed = await processImage(raw);
  } catch {
    throw httpError(400, 'Could not read image file');
  }

  const media_id = genMediaId();
  const mediumKey = storage.generateStorageKey('stories', user.user_id, 'webp');
  const thumbKey = mediumKey.replace('.webp', '_thumb.webp');

  try {
    await Promise.all([
      // storage.uploadBytes(originalKey, processed.original, 'image/webp'),
      storage.uploadBytes(mediumKey, processed.medium, 'image/webp'),
      storage.uploadBytes(thumbKey, processed.thumb, 'image/webp'),
    ]);
  } catch (e) {
    logger.error({ err: e, media_id }, 'Stories image upload to R2 failed');
    throw httpError(502, 'Failed to upload image. Please try again.');
  }

  // "url" serves the medium rendition — good enough for feed + detail without
  // shipping full-res over mobile data. Point at originalKey if you add a
  // dedicated full-res lightbox later.
  const url = await storage.getUrl(mediumKey);
  const thumbnail = await storage.getUrl(thumbKey);

  const created = await prisma.tripPostMedia.create({
    data: {
      media_id,
      post_id: null,
      user_id: user.user_id,
      type: 'IMAGE',
      url,
      thumbnail,
      storage_key: mediumKey,
      thumbnail_key: thumbKey,
      width: processed.width,
      height: processed.height,
      size: processed.medium.length,
    },
  });
  return toView(created);
}

export async function storeVideoMedia(
  user: Pick<AuthenticatedUser, 'user_id'>,
  filename: string,
  raw: Buffer,
  thumbnailRaw?: Buffer | null,
): Promise<MediaView> {
  if (!storage.isConfigured()) throw httpError(503, storage.missingConfigMessage());
  if (raw.length === 0) throw httpError(400, 'Empty file');
  if (raw.length > MAX_VIDEO_BYTES) throw httpError(400, 'Video too large. Maximum size is 100MB');
  const videoContentType = assertVideoContainer(raw);

  const media_id = genMediaId();
  const videoKey = storage.generateStorageKey('stories', user.user_id, 'mp4');
  let thumbKey: string | null = null;

  try {
    await storage.uploadBytes(videoKey, raw, videoContentType);
    // Thumbnail is a client-captured frame — no server-side ffmpeg extraction
    // yet. If none supplied, thumbnail stays null and the client renders a
    // generic play-button placeholder.
    if (thumbnailRaw && thumbnailRaw.length > 0) {
      const thumb = await sharp(thumbnailRaw)
        .resize({ width: THUMB_SIZE, height: THUMB_SIZE, fit: 'cover' })
        .webp({ quality: WEBP_QUALITY, effort: 6 })
        .toBuffer();
      thumbKey = videoKey.replace('.mp4', '_thumb.webp');
      await storage.uploadBytes(thumbKey, thumb, 'image/webp');
    }
  } catch (e) {
    logger.error({ err: e, media_id }, 'Stories video upload to R2 failed');
    throw httpError(502, 'Failed to upload video. Please try again.');
  }

  const url = await storage.getUrl(videoKey);
  const thumbnail = thumbKey ? await storage.getUrl(thumbKey) : null;

  const created = await prisma.tripPostMedia.create({
    data: {
      media_id,
      post_id: null,
      user_id: user.user_id,
      type: 'VIDEO',
      url,
      thumbnail,
      storage_key: videoKey,
      thumbnail_key: thumbKey,
      size: raw.length,
      // duration left null until an ffprobe/transcode step can read it — not
      // required for playback, only for a "0:32" label.
    },
  });
  return toView(created);
}

/** Attach previously-uploaded, unattached media (owned by user_id) to a post, in order. */
export async function attachMediaToPost(
  mediaIds: string[],
  post_id: string,
  user_id: string,
): Promise<void> {
  if (mediaIds.length === 0) return;
  const rows = await prisma.tripPostMedia.findMany({ where: { media_id: { in: mediaIds } } });
  const byId = new Map(rows.map((r) => [r.media_id, r]));

  for (const id of mediaIds) {
    const row = byId.get(id);
    if (!row) throw httpError(400, `Media ${id} not found`);
    if (row.user_id !== user_id) throw httpError(403, `Media ${id} does not belong to you`);
    if (row.post_id && row.post_id !== post_id) throw httpError(400, `Media ${id} is already attached to a post`);
  }

  // Find media currently attached to this post that will be removed
  const removedMediaRows = await prisma.tripPostMedia.findMany({
    where: { post_id, media_id: { notIn: mediaIds } },
  });

  // Track newly uploaded media (which had post_id === null before this update)
  const newlyUploadedKeys = rows
    .filter((r) => !r.post_id)
    .flatMap((r) => [r.storage_key, r.thumbnail_key])
    .filter((k): k is string => Boolean(k));

  try {
    // Step 1: Update DB attachment & position
    await prisma.$transaction(
      mediaIds.map((id, i) =>
        prisma.tripPostMedia.update({ where: { media_id: id }, data: { post_id, position: i } }),
      ),
    );

    // Step 2: DB SUCCESS — Permanently clean up removed media from R2 and DB
    if (removedMediaRows.length > 0) {
      const keysToDelete = removedMediaRows
        .flatMap((r) => [r.storage_key, r.thumbnail_key])
        .filter((k): k is string => Boolean(k));

      if (keysToDelete.length > 0) {
        await storage.deleteObjects(keysToDelete);
      }

      await prisma.tripPostMedia.deleteMany({
        where: { media_id: { in: removedMediaRows.map((r) => r.media_id) } },
      });
    }
  } catch (err) {
    // Step 3: DB FAILURE — Roll back newly uploaded R2 files, keep original post media intact
    if (newlyUploadedKeys.length > 0) {
      logger.warn({ post_id, newlyUploadedKeys, err }, '[STORY_MEDIA_UPDATE_ROLLBACK] DB update failed. Cleaning up newly uploaded R2 objects.');
      await storage.deleteObjects(newlyUploadedKeys);
    }
    throw err;
  }
}

export async function mediaForPost(post_id: string): Promise<MediaView[]> {
  const rows = await prisma.tripPostMedia.findMany({
    where: { post_id },
    orderBy: { position: 'asc' },
  });
  return rows.map(toView);
}

/** Remove R2 objects for a post's media before the DB cascade fires. */
export async function deleteMediaObjectsForPost(post_id: string): Promise<void> {
  const rows = await prisma.tripPostMedia.findMany({
    where: { post_id },
    select: { storage_key: true, thumbnail_key: true },
  });
  const keys = rows.flatMap((r) => [r.storage_key, r.thumbnail_key]);
  await storage.deleteObjects(keys);
}

/**
 * Sweep media uploaded but never attached to a post (composer abandoned, app
 * crashed mid-flow). No queue needed — run from a daily cron or manually via
 * `yarn tsx scripts/sweepStoriesMedia.ts`.
 */
export async function sweepOrphans(): Promise<{ deleted: number }> {
  const cutoff = new Date(Date.now() - ORPHAN_TTL_HOURS * 3600 * 1000);
  const orphans = await prisma.tripPostMedia.findMany({
    where: { post_id: null, created_at: { lt: cutoff } },
    select: { media_id: true, storage_key: true, thumbnail_key: true },
  });
  if (orphans.length === 0) return { deleted: 0 };
  await storage.deleteObjects(orphans.flatMap((o) => [o.storage_key, o.thumbnail_key]));
  await prisma.tripPostMedia.deleteMany({ where: { media_id: { in: orphans.map((o) => o.media_id) } } });
  return { deleted: orphans.length };
}