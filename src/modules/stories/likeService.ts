import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { assertCanView } from './access.js';

export async function toggleLike(
  post_id: string,
  currentUserId: string,
): Promise<{ liked: boolean; like_count: number }> {
  const post = await prisma.tripPost.findUnique({
    where: { post_id },
    select: { post_id: true, privacy: true, trip_id: true },
  });
  if (!post) throw httpError(404, 'Post not found');
  await assertCanView(post, currentUserId);

  const existing = await prisma.tripPostLike.findUnique({
    where: { post_id_user_id: { post_id, user_id: currentUserId } },
  });

  if (existing) {
    await prisma.$transaction([
      prisma.tripPostLike.delete({ where: { post_id_user_id: { post_id, user_id: currentUserId } } }),
      prisma.tripPost.update({ where: { post_id }, data: { like_count: { decrement: 1 } } }),
    ]);
  } else {
    await prisma.$transaction([
      prisma.tripPostLike.create({ data: { post_id, user_id: currentUserId } }),
      prisma.tripPost.update({ where: { post_id }, data: { like_count: { increment: 1 } } }),
    ]);
  }
  const updated = await prisma.tripPost.findUnique({ where: { post_id }, select: { like_count: true } });
  return { liked: !existing, like_count: updated?.like_count ?? 0 };
}