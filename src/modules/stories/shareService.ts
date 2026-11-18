import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { assertCanView } from './access.js';

/**
 * Share is a fire-and-forget counter, not a toggle like Like — a user can
 * share the same post to multiple places, each tap counts, and there is no
 * "unshare". Privacy still applies: you can only count a share on a post you're
 * allowed to see.
 *
 * If you later need to know WHO shared (unique sharers, share targets, an
 * analytics funnel), promote this to a TripPostShare table modelled on
 * TripPostLike and derive share_count from it. Not needed at current scale.
 */
export async function recordShare(
  post_id: string,
  currentUserId: string,
): Promise<{ share_count: number }> {
  const post = await prisma.tripPost.findUnique({
    where: { post_id },
    select: { post_id: true, privacy: true, trip_id: true },
  });
  if (!post) throw httpError(404, 'Post not found');
  await assertCanView(post, currentUserId);

  const updated = await prisma.tripPost.update({
    where: { post_id },
    data: { share_count: { increment: 1 } },
    select: { share_count: true },
  });
  return { share_count: updated.share_count };
}