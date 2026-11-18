import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { genId } from '../../utils/ids.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';
import * as mediaService from './mediaService.js';
import type { MediaView } from './mediaService.js';
import { assertCanView, isApprovedTripMember } from './access.js';

export interface PostView {
  post_id: string;
  user_id: string;
  user_name: string;
  user_picture: string;
  trip_id: string | null;
  trip_name: string;
  caption: string;
  media: MediaView[];
  photos: string[]; // back-compat: image URLs only, for clients not yet reading `media`
  location: string | null;
  post_date: string;
  privacy: 'public' | 'private';
  like_count: number;
  comment_count: number;
  share_count: number;
  liked_by_me: boolean;
  is_mine: boolean;
  created_at: string;
}

type PostRow = {
  post_id: string;
  user_id: string;
  user_name: string;
  user_picture: string;
  trip_id: string | null;
  trip_name: string;
  caption: string;
  location: string | null;
  post_date: Date;
  privacy: string;
  like_count: number;
  comment_count: number;
  share_count: number;
  created_at: Date;
  likes?: { user_id: string }[];
};

function toPhotosArray(media: MediaView[]): string[] {
  return media.filter((m) => m.type === 'IMAGE').map((m) => m.url);
}

export function toView(p: PostRow, media: MediaView[], currentUserId: string): PostView {
  return {
    post_id: p.post_id,
    user_id: p.user_id,
    user_name: p.user_name,
    user_picture: p.user_picture,
    trip_id: p.trip_id,
    trip_name: p.trip_name,
    caption: p.caption,
    media,
    photos: toPhotosArray(media),
    location: p.location,
    post_date: p.post_date.toISOString(),
    privacy: p.privacy as 'public' | 'private',
    like_count: p.like_count,
    comment_count: p.comment_count,
    share_count: p.share_count,
    liked_by_me: (p.likes ?? []).some((l) => l.user_id === currentUserId),
    is_mine: p.user_id === currentUserId,
    created_at: p.created_at.toISOString(),
  };
}

/**
 * Legacy clients still POSTing raw base64 `photos[]` — route them through the
 * same R2/Sharp pipeline as the upload endpoint instead of storing data URLs
 * inline, so every post ends up with real TripPostMedia rows.
 */
async function ingestLegacyPhotos(
  user: AuthenticatedUser,
  photos: string[],
): Promise<string[]> {
  const mediaIds: string[] = [];
  for (const dataUrl of photos) {
    const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
    if (!match) continue;
    const raw = Buffer.from(match[2], 'base64');
    const created = await mediaService.storeImageMedia(user, 'legacy.jpg', raw);
    mediaIds.push(created.media_id);
  }
  return mediaIds;
}

export async function createPost(
  user: AuthenticatedUser,
  input: {
    trip_id?: string | null;
    trip_name: string;
    caption: string;
    media_ids: string[];
    photos?: string[];
    location?: string | null;
    privacy: 'public' | 'private';
  },
): Promise<PostView> {
  if (input.privacy === 'private') {
    if (!input.trip_id) throw httpError(400, 'trip_id is required for private posts');
    if (!(await isApprovedTripMember(input.trip_id, user.user_id))) {
      throw httpError(403, 'You must be a member of the trip to post privately');
    }
  }

  let mediaIds = input.media_ids || [];
  if (mediaIds.length === 0 && (input.photos?.length ?? 0) > 0) {
    mediaIds = await ingestLegacyPhotos(user, input.photos!);
  }
  if (mediaIds.length === 0) throw httpError(400, 'At least one photo or video is required');

  const post_id = genId('post');
  const created = await prisma.tripPost.create({
    data: {
      post_id,
      user_id: user.user_id,
      user_name: user.name,
      user_picture: user.picture ?? '',
      trip_id: input.trip_id ?? null,
      trip_name: input.trip_name,
      caption: input.caption,
      location: input.location ?? null,
      privacy: input.privacy,
    },
    include: { likes: { where: { user_id: user.user_id }, select: { user_id: true } } },
  });

  await mediaService.attachMediaToPost(mediaIds, post_id, user.user_id);
  const media = await mediaService.mediaForPost(post_id);
  return toView(created, media, user.user_id);
}

export async function getPost(post_id: string, currentUserId: string): Promise<PostView> {
  const post = await prisma.tripPost.findUnique({
    where: { post_id },
    include: { likes: { where: { user_id: currentUserId }, select: { user_id: true } } },
  });
  if (!post) throw httpError(404, 'Post not found');
  await assertCanView(post, currentUserId);
  const media = await mediaService.mediaForPost(post_id);
  return toView(post, media, currentUserId);
}

export async function updatePost(
  post_id: string,
  user: AuthenticatedUser,
  input: {
    trip_id?: string | null;
    trip_name: string;
    caption: string;
    media_ids: string[];
    photos: string[];
    location?: string | null;
    privacy: 'public' | 'private';
  },
): Promise<PostView> {
  const post = await prisma.tripPost.findUnique({ where: { post_id }, select: { user_id: true } });
  if (!post) throw httpError(404, 'Post not found');
  if (post.user_id !== user.user_id && user.role !== 'admin') {
    throw httpError(403, 'You can only edit your own posts');
  }
  if (input.privacy === 'private') {
    if (!input.trip_id) throw httpError(400, 'trip_id is required for private posts');
    if (!(await isApprovedTripMember(input.trip_id, user.user_id))) {
      throw httpError(403, 'You must be a member of the trip to post privately');
    }
  }

  let mediaIds = input.media_ids;
  if (mediaIds.length === 0 && input.photos.length > 0) {
    mediaIds = await ingestLegacyPhotos(user, input.photos);
  }

  const updated = await prisma.tripPost.update({
    where: { post_id },
    data: {
      trip_id: input.trip_id ?? null,
      trip_name: input.trip_name,
      caption: input.caption,
      location: input.location ?? null,
      privacy: input.privacy,
    },
    include: { likes: { where: { user_id: user.user_id }, select: { user_id: true } } },
  });

  if (mediaIds.length > 0) {
    await mediaService.attachMediaToPost(mediaIds, post_id, user.user_id);
  }
  const media = await mediaService.mediaForPost(post_id);
  return toView(updated, media, user.user_id);
}

export async function deletePost(post_id: string, user: AuthenticatedUser): Promise<{ ok: true }> {
  const post = await prisma.tripPost.findUnique({ where: { post_id }, select: { user_id: true } });
  if (!post) throw httpError(404, 'Post not found');
  if (post.user_id !== user.user_id && user.role !== 'admin') {
    throw httpError(403, 'You can only delete your own posts');
  }
  await mediaService.deleteMediaObjectsForPost(post_id); // R2 first
  await prisma.tripPost.delete({ where: { post_id } }); // DB cascade removes media/likes/comments
  return { ok: true };
}



export async function myTrips(user_id: string): Promise<Array<Record<string, unknown>>> {

  const rows = await prisma.tripMember.findMany({
    where: { user_id, request_status: 'approved' },
    include: { trip: { select: { trip_id: true, name: true, status: true, travel_date: true } } },
    orderBy: { joined_at: 'desc' },
    take: 50,
  });
  return rows
    .filter((r) => r.trip)
    .map((r) => ({
      trip_id: r.trip!.trip_id,
      name: r.trip!.name,
      status: r.trip!.status,
      travel_date: r.trip!.travel_date,
    }));
}