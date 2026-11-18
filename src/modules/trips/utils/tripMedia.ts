import { prisma } from '../../../shared/database/prisma.client.js';
import { isConfigured, uploadBytes, getUrl, generateStorageKey } from '../../../utils/storage.js';
import { sanitizeImageUpload } from '../../../utils/media.js';
import { logger } from '../../../utils/logger.js';
import { httpError } from '../../../utils/httpError.js';
import { addTripActivity } from '../../../services/tripActivityService.js';
import type { AuthenticatedUser } from '../../../middleware/auth.js';
import type { Res } from './tripMapper.js';

export async function processCoverImagesUpload(
  trip_id: string,
  rawImages: Array<string | null | undefined> | string | null | undefined,
  log?: any
): Promise<{ cover_url: string | null; images: string[]; newlyUploadedKeys: string[] }> {
  const list = Array.isArray(rawImages) ? rawImages : (rawImages ? [rawImages] : []);
  const valid = list.filter((i): i is string => Boolean(i) && typeof i === 'string');
  if (valid.length === 0) return { cover_url: null, images: [], newlyUploadedKeys: [] };

  const uploadedUrls: string[] = [];
  const newlyUploadedKeys: string[] = [];
  const timestamp = Date.now();

  for (let idx = 0; idx < valid.length; idx++) {
    const item = valid[idx];
    if (item.startsWith('data:')) {
      const matches = item.match(/^data:([^;]+);base64,(.+)$/);
      if (matches && matches.length === 3) {
        // Content-sniff + re-encode to a bounded WebP; rejects HTML/SVG payloads.
        const { buffer, contentType, ext } = await sanitizeImageUpload(Buffer.from(matches[2], 'base64'));
        const key = generateStorageKey('trip-covers', trip_id, ext);

        if (isConfigured()) {
          try {
            await uploadBytes(key, buffer, contentType);
            const r2Url = await getUrl(key);
            uploadedUrls.push(r2Url);
            newlyUploadedKeys.push(key);
            if (log?.info || logger?.info) {
              logger.info({ key, url: r2Url }, '[TRIP_COVER_R2] Successfully uploaded trip cover image to Cloudflare R2');
            }
            continue;
          } catch (err) {
            logger.warn({ err, idx }, '[TRIP_COVER_R2] Failed to upload trip cover image to R2 — rejecting update');
            throw httpError(502, 'Failed to upload trip image. Please try again.');
          }
        }
        // No object storage configured (dev only): persist a sanitized data URL.
        // In production media always lands in Cloudflare object storage.
        uploadedUrls.push(`data:${contentType};base64,${buffer.toString('base64')}`);
        continue;
      }
    }
    uploadedUrls.push(item);
  }

  return {
    cover_url: uploadedUrls[0] || null,
    images: uploadedUrls,
    newlyUploadedKeys,
  };
}

export async function processCoverImageUpload(
  trip_id: string,
  coverUrl: string | null | undefined,
  log?: any
): Promise<string | null> {
  const res = await processCoverImagesUpload(trip_id, coverUrl, log);
  return res.cover_url;
}

export async function uploadTripCover(
  trip_id: string,
  coverData: string | Buffer,
  filenameOrMime: string,
  user: AuthenticatedUser
): Promise<Res<{ cover_url: string }>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];
  if (trip.leader_id !== user.user_id) return [null, 'Only leader can update trip cover'];

  let finalUrl: string | null = null;
  if (Buffer.isBuffer(coverData)) {
    const { buffer, contentType, ext } = await sanitizeImageUpload(coverData);
    const key = generateStorageKey('trip-covers', trip_id, ext);
    if (isConfigured()) {
      await uploadBytes(key, buffer, contentType);
      finalUrl = await getUrl(key);
    } else {
      finalUrl = `data:${contentType};base64,${buffer.toString('base64')}`;
    }
  } else {
    finalUrl = await processCoverImageUpload(trip_id, coverData);
  }

  if (!finalUrl) return [null, 'Failed to process cover image'];

  await prisma.trip.update({
    where: { trip_id },
    data: { cover_url: finalUrl, updated_at: new Date() },
  });

  await addTripActivity(trip_id, 'cover_updated', `${user.name} updated the trip cover image`, user.user_id);

  return [{ cover_url: finalUrl }, null];
}
