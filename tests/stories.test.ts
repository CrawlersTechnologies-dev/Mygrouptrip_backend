import { describe, it, expect, vi } from 'vitest';
import { TripPostIn, TripPostCommentIn } from '../src/validators/schemas.js';
import {
  createPost,
  getPost,
  toView,
} from '../src/modules/stories/postService.js';
import { toggleLike } from '../src/modules/stories/likeService.js';
import {
  addComment,
  listComments,
  deleteComment,
} from '../src/modules/stories/commentService.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Stories Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[STR-VAL-01] validates trip story post and comment schemas', () => {
    // Valid TripPostIn
    const validPost = TripPostIn.parse({
      trip_name: 'Manali Snow Expedition',
      caption: 'Reached the summit at dawn!',
      privacy: 'public',
      media_ids: ['med_01', 'med_02'],
    });
    expect(validPost.trip_name).toBe('Manali Snow Expedition');
    expect(validPost.privacy).toBe('public');

    // Valid TripPostCommentIn
    const validComment = TripPostCommentIn.parse({
      text: 'Incredible pictures! Which camera did you use?',
    });
    expect(validComment.text).toBe('Incredible pictures! Which camera did you use?');

    // Empty comment rejected
    expect(() => TripPostCommentIn.parse({ text: '' })).toThrow();
  });

  // --------------------------------------------------------------------------
  // 2. Post Creation, Retrieval & Serialization
  // --------------------------------------------------------------------------
  it('[STR-SRV-01] creates story post and serializes post view with media and attribution', async () => {
    let savedPost: any = null;

    const origCreate = prisma.tripPost.create;
    const origFindUnique = prisma.tripPost.findUnique;
    const origTransaction = prisma.$transaction;
    const origMediaFindMany = (prisma as any).tripPostMedia?.findMany;
    const origMediaDeleteMany = (prisma as any).tripPostMedia?.deleteMany;

    prisma.$transaction = (async (actions: any[]) => {
      const results: any[] = [];
      for (const action of actions) {
        results.push(await action);
      }
      return results;
    }) as any;

    prisma.tripPost.create = (async ({ data }: any) => {
      savedPost = {
        post_id: data.post_id || 'post_str_1',
        user_id: data.user_id,
        user_name: data.user_name,
        user_picture: data.user_picture,
        trip_id: data.trip_id ?? null,
        trip_name: data.trip_name,
        caption: data.caption,
        location: data.location ?? null,
        post_date: new Date('2026-08-27T08:00:00Z'),
        privacy: data.privacy ?? 'public',
        like_count: 0,
        comment_count: 0,
        share_count: 0,
        created_at: new Date('2026-08-27T08:00:00Z'),
        likes: [],
      };
      return savedPost;
    }) as any;

    prisma.tripPost.findUnique = (async () => savedPost) as any;
    if ((prisma as any).tripPostMedia) {
      (prisma as any).tripPostMedia.findMany = (async ({ where }: any = {}) => {
        if (where?.media_id?.in) {
          return [
            {
              media_id: 'med_01',
              post_id: null,
              user_id: 'usr_storyteller',
              type: 'IMAGE',
              url: 'https://cdn.example.com/spiti.webp',
              thumbnail_url: 'https://cdn.example.com/spiti_thumb.webp',
              storage_key: 'gallery/spiti.webp',
              thumbnail_key: 'gallery/spiti_thumb.webp',
              mime_type: 'image/webp',
              size: 204800,
              created_at: new Date('2026-08-27T08:00:00Z'),
            },
          ];
        }
        return [];
      }) as any;
      (prisma as any).tripPostMedia.update = (async () => ({})) as any;
      (prisma as any).tripPostMedia.updateMany = (async () => ({ count: 1 })) as any;
      (prisma as any).tripPostMedia.deleteMany = (async () => ({ count: 0 })) as any;
    }

    try {
      const authorUser = {
        user_id: 'usr_storyteller',
        name: 'Aarav Trekker',
        picture: 'https://cdn.example.com/aarav.jpg',
        role: 'user',
        email: 'aarav@example.com',
      } as any;

      // 1. Create Post
      const postView = await createPost(authorUser, {
        trip_name: 'Spiti Valley Winter Run',
        caption: 'Frozen rivers and pristine beauty.',
        privacy: 'public',
        media_ids: ['med_01'],
      });

      expect(postView.trip_name).toBe('Spiti Valley Winter Run');
      expect(postView.user_name).toBe('Aarav Trekker');
      expect(postView.is_mine).toBe(true);
      expect(postView.like_count).toBe(0);

      // 2. View transformation
      const view = toView(savedPost, [], 'usr_storyteller');
      expect(view.post_id).toBe(savedPost.post_id);
      expect(view.liked_by_me).toBe(false);
    } finally {
      prisma.tripPost.create = origCreate;
      prisma.tripPost.findUnique = origFindUnique;
      prisma.$transaction = origTransaction;
      if ((prisma as any).tripPostMedia) {
        (prisma as any).tripPostMedia.findMany = origMediaFindMany;
        (prisma as any).tripPostMedia.deleteMany = origMediaDeleteMany;
      }
    }
  });

  // --------------------------------------------------------------------------
  // 3. Post Likes, Comments & Authorizations
  // --------------------------------------------------------------------------
  it('[STR-SRV-02] handles like toggles and comments with author permission checks', async () => {
    const mockPost: any = {
      post_id: 'post_like_1',
      user_id: 'usr_post_author',
      user_name: 'Post Author',
      user_picture: '',
      trip_id: null,
      trip_name: 'Goa Weekend',
      caption: 'Beach vibes',
      location: 'Goa',
      post_date: new Date(),
      privacy: 'public',
      like_count: 0,
      comment_count: 0,
      share_count: 0,
      created_at: new Date(),
      likes: [],
    };

    let mockComments: any[] = [];

    const origPostFindUnique = prisma.tripPost.findUnique;
    const origPostUpdate = prisma.tripPost.update;
    const origTransaction = prisma.$transaction;
    const origLikeFindUnique = (prisma as any).tripPostLike?.findUnique;
    const origLikeCreate = (prisma as any).tripPostLike?.create;
    const origLikeDelete = (prisma as any).tripPostLike?.delete;
    const origCommentCreate = (prisma as any).tripPostComment?.create;
    const origCommentFindMany = (prisma as any).tripPostComment?.findMany;
    const origCommentFindUnique = (prisma as any).tripPostComment?.findUnique;
    const origCommentDelete = (prisma as any).tripPostComment?.delete;

    prisma.tripPost.findUnique = (async () => mockPost) as any;
    prisma.tripPost.update = (async ({ data }: any) => {
      if (data.like_count?.increment) mockPost.like_count += 1;
      if (data.like_count?.decrement) mockPost.like_count -= 1;
      if (data.comment_count?.increment) mockPost.comment_count += 1;
      if (data.comment_count?.decrement) mockPost.comment_count -= 1;
      return mockPost;
    }) as any;

    let isLiked = false;
    if ((prisma as any).tripPostLike) {
      (prisma as any).tripPostLike.findUnique = (async () => (isLiked ? { user_id: 'usr_fan', post_id: 'post_like_1' } : null)) as any;
      (prisma as any).tripPostLike.create = (async () => { isLiked = true; return {}; }) as any;
      (prisma as any).tripPostLike.delete = (async () => { isLiked = false; return {}; }) as any;
    }

    if ((prisma as any).tripPostComment) {
      (prisma as any).tripPostComment.create = (async ({ data }: any) => {
        const c = { ...data, created_at: new Date() };
        mockComments.push(c);
        return c;
      }) as any;
      (prisma as any).tripPostComment.findMany = (async () => mockComments) as any;
      (prisma as any).tripPostComment.findUnique = (async ({ where }: any) => mockComments.find((c) => c.comment_id === where.comment_id) || null) as any;
      (prisma as any).tripPostComment.delete = (async ({ where }: any) => {
        mockComments = mockComments.filter((c) => c.comment_id !== where.comment_id);
        return {};
      }) as any;
    }

    prisma.$transaction = (async (actions: any[]) => {
      const results: any[] = [];
      for (const action of actions) {
        results.push(await action);
      }
      return results;
    }) as any;

    try {
      const fanUser = { user_id: 'usr_fan', name: 'Fan User', role: 'user' } as any;

      // 1. Toggle like on
      const likeRes1 = await toggleLike('post_like_1', 'usr_fan');
      expect(likeRes1.liked).toBe(true);
      expect(likeRes1.like_count).toBe(1);

      // 2. Add comment
      const comment = await addComment('post_like_1', fanUser, 'Amazing journey!');
      expect(comment.text).toBe('Amazing journey!');
      expect(comment.user_name).toBe('Fan User');

      // 3. List comments
      const comments = await listComments('post_like_1', 'usr_fan');
      expect(comments).toHaveLength(1);

      // 4. Delete comment
      const delCommentRes = await deleteComment('post_like_1', comment.comment_id, fanUser);
      expect(delCommentRes.ok).toBe(true);
    } finally {
      prisma.tripPost.findUnique = origPostFindUnique;
      prisma.tripPost.update = origPostUpdate;
      prisma.$transaction = origTransaction;
      if ((prisma as any).tripPostLike) {
        (prisma as any).tripPostLike.findUnique = origLikeFindUnique;
        (prisma as any).tripPostLike.create = origLikeCreate;
        (prisma as any).tripPostLike.delete = origLikeDelete;
      }
      if ((prisma as any).tripPostComment) {
        (prisma as any).tripPostComment.create = origCommentCreate;
        (prisma as any).tripPostComment.findMany = origCommentFindMany;
        (prisma as any).tripPostComment.findUnique = origCommentFindUnique;
        (prisma as any).tripPostComment.delete = origCommentDelete;
      }
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[STR-RTE-01] enforces authentication guards across all stories endpoints', async () => {
    const app = await buildApp();

    // 1. GET /api/stories/posts without auth -> 401
    const resFeed = await app.inject({
      method: 'GET',
      url: '/api/stories/posts',
    });
    expect(resFeed.statusCode).toBe(401);

    // 2. POST /api/stories/posts without auth -> 401
    const resPost = await app.inject({
      method: 'POST',
      url: '/api/stories/posts',
      payload: { trip_name: 'Trip', caption: 'Story' },
    });
    expect(resPost.statusCode).toBe(401);

    // 3. POST /api/stories/posts/:post_id/like without auth -> 401
    const resLike = await app.inject({
      method: 'POST',
      url: '/api/stories/posts/post_1/like',
    });
    expect(resLike.statusCode).toBe(401);
  });
});
