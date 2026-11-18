import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { genId } from '../../utils/ids.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';
import { assertCanView } from './access.js';

export interface CommentView {
  comment_id: string;
  user_id: string;
  user_name: string;
  user_picture: string;
  text: string;
  created_at: string;
}

export async function addComment(
  post_id: string,
  user: AuthenticatedUser,
  text: string,
): Promise<CommentView> {
  const post = await prisma.tripPost.findUnique({
    where: { post_id },
    select: { post_id: true, privacy: true, trip_id: true },
  });
  if (!post) throw httpError(404, 'Post not found');
  await assertCanView(post, user.user_id);

  const comment_id = genId('cmt');
  const [c] = await prisma.$transaction([
    prisma.tripPostComment.create({
      data: {
        comment_id,
        post_id,
        user_id: user.user_id,
        user_name: user.name,
        user_picture: user.picture ?? '',
        text,
      },
    }),
    prisma.tripPost.update({ where: { post_id }, data: { comment_count: { increment: 1 } } }),
  ]);
  return {
    comment_id: c.comment_id,
    user_id: c.user_id,
    user_name: c.user_name,
    user_picture: c.user_picture,
    text: c.text,
    created_at: c.created_at.toISOString(),
  };
}

export async function listComments(
  post_id: string,
  currentUserId: string,
): Promise<CommentView[]> {
  const post = await prisma.tripPost.findUnique({
    where: { post_id },
    select: { post_id: true, privacy: true, trip_id: true },
  });
  if (!post) throw httpError(404, 'Post not found');
  await assertCanView(post, currentUserId);

  const rows = await prisma.tripPostComment.findMany({
    where: { post_id },
    orderBy: { created_at: 'asc' },
    take: 500,
  });
  return rows.map((c) => ({
    comment_id: c.comment_id,
    user_id: c.user_id,
    user_name: c.user_name,
    user_picture: c.user_picture,
    text: c.text,
    created_at: c.created_at.toISOString(),
  }));
}

export async function updateComment(
  post_id: string,
  comment_id: string,
  user: AuthenticatedUser,
  text: string,
): Promise<CommentView> {
  const post = await prisma.tripPost.findUnique({
    where: { post_id },
    select: { post_id: true },
  });
  if (!post) throw httpError(404, 'Post not found');

  const comment = await prisma.tripPostComment.findUnique({
    where: { comment_id },
  });
  if (!comment || comment.post_id !== post_id) throw httpError(404, 'Comment not found');

  if (comment.user_id !== user.user_id) {
    throw httpError(403, 'You can only edit your own comments');
  }

  // 2-minute edit window
  const elapsed = Date.now() - new Date(comment.created_at).getTime();
  const EDIT_WINDOW_MS = 2 * 60 * 1000; // 2 minutes (120,000 ms)
  if (elapsed > EDIT_WINDOW_MS) {
    throw httpError(400, 'Comments can only be edited within 2 minutes of posting');
  }

  const updated = await prisma.tripPostComment.update({
    where: { comment_id },
    data: { text },
  });

  return {
    comment_id: updated.comment_id,
    user_id: updated.user_id,
    user_name: updated.user_name,
    user_picture: updated.user_picture,
    text: updated.text,
    created_at: updated.created_at.toISOString(),
  };
}

export async function deleteComment(
  post_id: string,
  comment_id: string,
  user: AuthenticatedUser,
): Promise<{ ok: true }> {
  const post = await prisma.tripPost.findUnique({
    where: { post_id },
    select: { post_id: true, user_id: true },
  });
  if (!post) throw httpError(404, 'Post not found');

  const comment = await prisma.tripPostComment.findUnique({
    where: { comment_id },
    select: { comment_id: true, post_id: true, user_id: true },
  });
  if (!comment || comment.post_id !== post_id) throw httpError(404, 'Comment not found');

  // Allow deletion if the user is the comment author, post author, or admin
  if (comment.user_id !== user.user_id && post.user_id !== user.user_id && user.role !== 'admin') {
    throw httpError(403, 'You can only delete your own comments or comments on your post');
  }

  await prisma.$transaction([
    prisma.tripPostComment.delete({ where: { comment_id } }),
    prisma.tripPost.update({
      where: { post_id },
      data: { comment_count: { decrement: 1 } },
    }),
  ]);

  return { ok: true };
}