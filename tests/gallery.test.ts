import { describe, it, expect, vi } from 'vitest';
import { CaptionUpdate } from '../src/modules/gallery/gallery.schema.js';
import {
  listTripGallery,
  recentImages,
  deleteImage,
  updateCaption,
  gallerySummaryForUser,
} from '../src/modules/gallery/gallery.service.js';
import * as repo from '../src/modules/gallery/gallery.repository.js';
import * as storage from '../src/utils/storage.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Gallery Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[GAL-VAL-01] validates caption update schema and limits', () => {
    // Valid caption
    const valid = CaptionUpdate.parse({
      caption: 'Sunset over Western Ghats peak!',
    });
    expect(valid.caption).toBe('Sunset over Western Ghats peak!');

    // Exceeding 500 chars rejected
    expect(() => CaptionUpdate.parse({
      caption: 'A'.repeat(501),
    })).toThrow();
  });

  // --------------------------------------------------------------------------
  // 2. Gallery Query & Aggregations
  // --------------------------------------------------------------------------
  it('[GAL-SRV-01] lists gallery images, recent previews, and aggregates user gallery summary', async () => {
    const mockImages = [
      {
        image_id: 'img_01',
        trip_id: 'trip_gal_1',
        uploaded_by: 'usr_photographer',
        uploaded_by_name: 'Photographer',
        uploaded_by_picture: '',
        url: 'https://cdn.example.com/img_01.webp',
        thumbnail_url: 'https://cdn.example.com/thumb_01.webp',
        storage_key: 'gallery/trips/trip_gal_1/original/img_01.webp',
        thumbnail_key: 'gallery/trips/trip_gal_1/thumbnails/img_01.webp',
        caption: 'First campsite sunrise',
        mime_type: 'image/webp',
        size: 204800,
        created_at: new Date('2026-08-27T06:00:00Z'),
      },
    ];

    const findTripGallerySpy = vi.spyOn(repo, 'findTripGalleryImages').mockResolvedValue(mockImages as any);
    const findRecentGallerySpy = vi.spyOn(repo, 'findRecentGalleryImages').mockResolvedValue(mockImages as any);

    const origTripMemberFindMany = prisma.tripMember.findMany;
    prisma.tripMember.findMany = (async () => [
      {
        trip: {
          trip_id: 'trip_gal_1',
          name: 'Western Ghats Trek',
          destination: 'Kudremukh',
          _count: { gallery_images: 1 },
          gallery_images: [
            { thumbnail_url: 'https://cdn.example.com/thumb_01.webp', created_at: new Date('2026-08-27T06:00:00Z') },
          ],
        },
      },
    ]) as any;

    try {
      // 1. List trip gallery
      const gallery = await listTripGallery('trip_gal_1');
      expect(gallery).toHaveLength(1);
      expect(gallery[0].image_id).toBe('img_01');

      // 2. Recent images
      const recent = await recentImages('trip_gal_1', 5);
      expect(recent).toHaveLength(1);

      // 3. User gallery summary
      const summary = await gallerySummaryForUser('usr_photographer');
      expect(summary).toHaveLength(1);
      expect(summary[0].photo_count).toBe(1);
      expect(summary[0].cover_url).toBe('https://cdn.example.com/thumb_01.webp');
    } finally {
      findTripGallerySpy.mockRestore();
      findRecentGallerySpy.mockRestore();
      prisma.tripMember.findMany = origTripMemberFindMany;
    }
  });

  // --------------------------------------------------------------------------
  // 3. Caption Editing & Image Deletion Authorization
  // --------------------------------------------------------------------------
  it('[GAL-SRV-02] authorizes uploader/leader for caption edit and image deletion', async () => {
    let mockImage: any = {
      image_id: 'img_auth_1',
      trip_id: 'trip_gal_auth',
      uploaded_by: 'usr_uploader',
      uploaded_by_name: 'Uploader',
      uploaded_by_picture: '',
      url: 'https://cdn.example.com/orig.webp',
      thumbnail_url: 'https://cdn.example.com/thumb.webp',
      storage_key: 'gallery/orig.webp',
      thumbnail_key: 'gallery/thumb.webp',
      caption: 'Original caption',
      mime_type: 'image/webp',
      size: 102400,
      created_at: new Date(),
    };

    const findImageSpy = vi.spyOn(repo, 'findImageById').mockImplementation(async () => mockImage);
    const findTripSpy = vi.spyOn(repo, 'findTripById').mockResolvedValue({ trip_id: 'trip_gal_auth', leader_id: 'usr_trip_leader' } as any);
    const updateCaptionSpy = vi.spyOn(repo, 'updateImageCaption').mockImplementation(async (_id: string, cap: string) => {
      mockImage = { ...mockImage, caption: cap };
      return mockImage;
    });
    const deleteRecordSpy = vi.spyOn(repo, 'deleteGalleryImage').mockResolvedValue({} as any);
    const deleteObjectsSpy = vi.spyOn(storage, 'deleteObjects').mockResolvedValue(undefined as any);

    try {
      const uploaderUser = { user_id: 'usr_uploader', name: 'Uploader', role: 'user' } as any;
      const leaderUser = { user_id: 'usr_trip_leader', name: 'Leader', role: 'user' } as any;
      const imposterUser = { user_id: 'usr_imposter', name: 'Imposter', role: 'user' } as any;

      // 1. Imposter cannot update caption
      const [resFailCap, errFailCap] = await updateCaption('img_auth_1', 'Tampered caption', imposterUser);
      expect(resFailCap).toBeNull();
      expect(errFailCap).toMatch(/only the uploader or trip leader can edit/i);

      // 2. Uploader updates caption
      const [resCap, errCap] = await updateCaption('img_auth_1', 'Stunning drone shot', uploaderUser);
      expect(errCap).toBeNull();
      expect(resCap?.caption).toBe('Stunning drone shot');

      // 3. Leader deletes image
      const [resDel, errDel] = await deleteImage('img_auth_1', leaderUser);
      expect(errDel).toBeNull();
      expect(resDel?.ok).toBe(true);
      expect(deleteObjectsSpy).toHaveBeenCalledWith(['gallery/orig.webp', 'gallery/thumb.webp']);
    } finally {
      findImageSpy.mockRestore();
      findTripSpy.mockRestore();
      updateCaptionSpy.mockRestore();
      deleteRecordSpy.mockRestore();
      deleteObjectsSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[GAL-RTE-01] enforces authentication guards across all gallery endpoints', async () => {
    const app = await buildApp();

    // 1. GET /api/trips/:trip_id/gallery without auth -> 401
    const resList = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_1/gallery',
    });
    expect(resList.statusCode).toBe(401);

    // 2. GET /api/gallery/summary without auth -> 401
    const resSummary = await app.inject({
      method: 'GET',
      url: '/api/gallery/summary',
    });
    expect(resSummary.statusCode).toBe(401);

    // 3. DELETE /api/gallery/:image_id without auth -> 401
    const resDel = await app.inject({
      method: 'DELETE',
      url: '/api/gallery/img_1',
    });
    expect(resDel.statusCode).toBe(401);
  });
});
