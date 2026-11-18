import { prisma } from '../../shared/database/prisma.client.js';
import { currentUserTripIds } from './access.js';
import { toView, type PostView } from './postService.js';
import type { MediaType } from './mediaService.js';

/**
 * Cursor-paginated feed. Media for the whole page is loaded in ONE query and
 * grouped in memory — no N+1 per post. Likes are scoped to the current user in
 * the same query via a filtered include.
 */
export async function listFeed(
  currentUserId: string,
  opts: { cursor?: string | null; limit: number },
): Promise<{ items: PostView[]; next_cursor: string | null }> {
  const myTripIds = await currentUserTripIds(currentUserId);

  const rows = await prisma.tripPost.findMany({
    where: {
      OR: [
        { privacy: 'public' },
        { privacy: 'private', trip_id: { in: myTripIds } },
      ],
    },
    orderBy: [{ created_at: 'desc' }, { post_id: 'desc' }],
    take: opts.limit,
    skip: opts.cursor ? 1 : 0,
    cursor: opts.cursor ? { post_id: opts.cursor } : undefined,
    include: { likes: { where: { user_id: currentUserId }, select: { user_id: true } } },
  });

  if (rows.length === 0) return { items: [], next_cursor: null };

  const mediaRows = await prisma.tripPostMedia.findMany({
    where: { post_id: { in: rows.map((r) => r.post_id) } },
    orderBy: { position: 'asc' },
  });

  const mediaByPost = new Map<string, typeof mediaRows>();
  for (const m of mediaRows) {
    if (!m.post_id) continue;
    const list = mediaByPost.get(m.post_id) ?? [];
    list.push(m);
    mediaByPost.set(m.post_id, list);
  }

  const items = rows.map((r) =>
    toView(
      r,
      (mediaByPost.get(r.post_id) ?? []).map((m) => ({
        media_id: m.media_id,
        type: m.type as MediaType,
        url: m.url,
        thumbnail: m.thumbnail,
        width: m.width,
        height: m.height,
        duration: m.duration,
        size: m.size,
      })),
      currentUserId,
    ),
  );
  const next_cursor = rows.length === opts.limit ? rows[rows.length - 1].post_id : null;
  return { items, next_cursor };
}