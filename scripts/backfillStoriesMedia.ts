/**
 * One-time backfill: for every TripPost with legacy base64 `photos`, push each
 * photo through the R2/Sharp pipeline and create TripPostMedia rows. Run AFTER
 * deploying this change's code and BEFORE dropping the photos/photo_keys
 * columns from the schema:
 *
 *   yarn tsx scripts/backfillStoriesMedia.ts
 *
 * Reads photos via raw SQL because the Prisma model no longer has that column.
 */
import { prisma } from '../src/shared/database/prisma.client.js';
import * as mediaService from '../src/modules/stories/mediaService.js';

async function main() {
  const rows = await prisma.$queryRaw<Array<{ post_id: string; user_id: string; photos: unknown }>>`
    SELECT post_id, user_id, photos FROM trip_posts
    WHERE photos IS NOT NULL AND photos::text != '[]'
  `;

  console.log(`Backfilling ${rows.length} posts...`);
  let ok = 0;
  let failed = 0;

  for (const row of rows) {
    const photos = Array.isArray(row.photos) ? (row.photos as string[]) : [];
    if (photos.length === 0) continue;
    const mediaIds: string[] = [];
    try {
      for (const dataUrl of photos) {
        const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
        if (!match) continue;
        const raw = Buffer.from(match[2], 'base64');
        const created = await mediaService.storeImageMedia({ user_id: row.user_id }, 'legacy.jpg', raw);
        mediaIds.push(created.media_id);
      }
      await mediaService.attachMediaToPost(mediaIds, row.post_id, row.user_id);
      ok++;
    } catch (e) {
      console.error(`Failed post ${row.post_id}:`, e);
      failed++;
    }
  }

  console.log(`Done. ok=${ok} failed=${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main();