import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { logger } from '../../utils/logger.js';
import { isConfigured, uploadBytes, deleteObject, getUrl, generateStorageKey } from '../../utils/storage.js';
import { sanitizeImageUpload } from '../../utils/media.js';

export type AgencyMediaType =
  | 'PROFILE'
  | 'PROMOTIONAL'
  | 'OFFICE'
  | 'TEAM'
  | 'VEHICLE'
  | 'DESTINATION'
  | 'TOUR_HIGHLIGHT';

export class AgencyMediaService {
  /**
   * Helper to verify host identity and tenant permissions.
   * Multi-tenant Isolation rule: media belongs strictly to host_profile_id.
   */
  static async resolveHost(userId: string, requestedHostId?: string) {
    if (requestedHostId) {
      const host = await prisma.hostProfile.findFirst({
        where: {
          host_id: requestedHostId,
          OR: [
            { user_id: userId },
            { members: { some: { user_id: userId, status: 'ACTIVE' } } },
          ],
        },
      });
      if (host) return host;
    }

    // Default: find host owned by the user
    const directHost = await prisma.hostProfile.findFirst({
      where: {
        OR: [
          { user_id: userId },
          { members: { some: { user_id: userId, status: 'ACTIVE' } } },
        ],
      },
    });

    if (!directHost) {
      throw httpError(404, 'Verified Travel Agency profile not found');
    }
    return directHost;
  }

  /**
   * List all gallery media assets belonging to the authenticated agency.
   * Supports filtering by mediaType and folder_id, and searching by query term.
   */
  static async listAgencyMedia(
    userId: string,
    requestedHostId?: string,
    mediaType?: string,
    folderId?: string,
    searchQuery?: string
  ) {
    const host = await this.resolveHost(userId, requestedHostId);

    const whereClause: Record<string, any> = { host_profile_id: host.host_id };
    if (mediaType && mediaType !== 'ALL') {
      whereClause.media_type = mediaType;
    }

    if (folderId && folderId !== 'ALL') {
      whereClause.folder_items = {
        some: { folder_id: folderId },
      };
    }

    if (searchQuery && searchQuery.trim()) {
      const q = searchQuery.trim();
      whereClause.OR = [
        { filename: { contains: q, mode: 'insensitive' } },
        { caption: { contains: q, mode: 'insensitive' } },
        {
          folder_items: {
            some: {
              folder: { name: { contains: q, mode: 'insensitive' } },
            },
          },
        },
      ];
    }

    // Auto-heal: Ensure an agency never has duplicate PROFILE photos in their gallery
    const profileMedias = await prisma.agencyMedia.findMany({
      where: { host_profile_id: host.host_id, media_type: 'PROFILE' },
      orderBy: { created_at: 'desc' },
    });
    if (profileMedias.length > 1) {
      const [, ...duplicates] = profileMedias;
      await prisma.agencyMedia.deleteMany({
        where: { media_id: { in: duplicates.map((d: any) => d.media_id) } },
      }).catch((err) => {
        logger.warn({ err, host_id: host.host_id }, '[AGENCY_MEDIA] Failed to cleanup duplicate profile photos');
      });
    }

    const mediaList = await prisma.agencyMedia.findMany({
      where: whereClause,
      orderBy: { created_at: 'desc' },
      include: {
        tour_media: {
          select: {
            id: true,
            tour_id: true,
            trip_id: true,
            is_primary: true,
            position: true,
            trip: { select: { trip_id: true, name: true } },
            tour: { select: { tour_id: true, title: true } },
          },
        },
        folder_items: {
          include: {
            folder: {
              select: {
                folder_id: true,
                name: true,
                color: true,
                icon: true,
              },
            },
          },
        },
      },
    });

    return mediaList.map((m: any) => {
      const activeTours = (m.tour_media || []).map((tm: any) => ({
        id: tm.id,
        trip_id: tm.trip_id,
        tour_id: tm.tour_id,
        title: tm.trip?.name || tm.tour?.title || 'Tour',
        is_primary: tm.is_primary,
        position: tm.position,
      }));

      const folders = (m.folder_items || []).map((fi: any) => fi.folder).filter(Boolean);

      return {
        media_id: m.media_id,
        host_profile_id: m.host_profile_id,
        url: m.url,
        storage_key: m.storage_key,
        filename: m.filename,
        mime_type: m.mime_type,
        size_bytes: m.size_bytes,
        caption: m.caption,
        media_type: m.media_type || 'PROMOTIONAL',
        created_at: m.created_at,
        usage_count: activeTours.length,
        used_in: activeTours,
        folders,
      };
    });
  }

  /**
   * List all folders created by the agency with photo counts.
   */
  static async listFolders(userId: string, requestedHostId?: string) {
    const host = await this.resolveHost(userId, requestedHostId);

    const folders = await prisma.agencyMediaFolder.findMany({
      where: { host_profile_id: host.host_id },
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: { items: true },
        },
      },
    });

    return folders.map((f) => ({
      folder_id: f.folder_id,
      host_profile_id: f.host_profile_id,
      name: f.name,
      color: f.color || '#3b82f6',
      icon: f.icon || 'folder',
      photo_count: f._count.items,
      created_at: f.created_at,
    }));
  }

  /**
   * Create a new folder for organizing agency media.
   */
  static async createFolder(
    userId: string,
    requestedHostId: string | undefined,
    data: { name: string; color?: string; icon?: string }
  ) {
    const host = await this.resolveHost(userId, requestedHostId);
    const cleanName = (data.name || '').trim();

    if (!cleanName) {
      throw httpError(400, 'Folder name cannot be empty');
    }

    const existing = await prisma.agencyMediaFolder.findFirst({
      where: { host_profile_id: host.host_id, name: { equals: cleanName, mode: 'insensitive' } },
    });
    if (existing) {
      return {
        folder_id: existing.folder_id,
        host_profile_id: existing.host_profile_id,
        name: existing.name,
        color: existing.color,
        icon: existing.icon,
        photo_count: 0,
        created_at: existing.created_at,
      };
    }

    const folder = await prisma.agencyMediaFolder.create({
      data: {
        host_profile_id: host.host_id,
        name: cleanName,
        color: data.color || '#3b82f6',
        icon: data.icon || 'folder',
      },
    });

    return {
      folder_id: folder.folder_id,
      host_profile_id: folder.host_profile_id,
      name: folder.name,
      color: folder.color,
      icon: folder.icon,
      photo_count: 0,
      created_at: folder.created_at,
    };
  }

  /**
   * Delete a folder container (does NOT delete photos or R2 files!).
   */
  static async deleteFolder(userId: string, requestedHostId: string | undefined, folderId: string) {
    const host = await this.resolveHost(userId, requestedHostId);

    const folder = await prisma.agencyMediaFolder.findUnique({
      where: { folder_id: folderId },
    });

    if (!folder || folder.host_profile_id !== host.host_id) {
      throw httpError(404, 'Folder not found');
    }

    await prisma.agencyMediaFolder.delete({
      where: { folder_id: folderId },
    });

    return { success: true, message: 'Folder deleted (photos remain in gallery)' };
  }

  /**
   * Add or remove a photo to/from a folder.
   */
  static async assignMediaToFolder(
    userId: string,
    requestedHostId: string | undefined,
    data: { media_id: string; folder_id: string; action?: 'add' | 'remove' }
  ) {
    const host = await this.resolveHost(userId, requestedHostId);
    const { media_id, folder_id, action = 'add' } = data;

    const media = await prisma.agencyMedia.findUnique({
      where: { media_id },
    });
    if (!media || media.host_profile_id !== host.host_id) {
      throw httpError(404, 'Media item not found');
    }

    const folder = await prisma.agencyMediaFolder.findUnique({
      where: { folder_id },
    });
    if (!folder || folder.host_profile_id !== host.host_id) {
      throw httpError(404, 'Folder not found');
    }

    if (action === 'remove') {
      await prisma.agencyMediaFolderItem.deleteMany({
        where: { folder_id, media_id },
      });
      return { success: true, message: 'Photo unlinked from folder' };
    }

    await prisma.agencyMediaFolderItem.upsert({
      where: { folder_id_media_id: { folder_id, media_id } },
      create: { folder_id, media_id },
      update: {},
    });

    return { success: true, message: 'Photo linked to folder' };
  }

  /**
   * Upload an image to Cloudflare R2 / cloud storage ONCE and record it in AgencyMedia.
   * Optionally links to a folder.
   */
  static async uploadAgencyMedia(
    userId: string,
    requestedHostId: string | undefined,
    data: {
      image?: string;
      imageBase64?: string;
      filename?: string;
      caption?: string;
      media_type?: string;
      folder_id?: string;
    }
  ) {
    const host = await this.resolveHost(userId, requestedHostId);
    const rawInput = data.image || data.imageBase64;

    if (!rawInput || typeof rawInput !== 'string') {
      throw httpError(400, 'Invalid or missing image data for upload');
    }

    const filename = data.filename || `agency-photo-${Date.now()}.jpg`;
    const caption = data.caption || '';
    const mediaType = data.media_type || 'PROMOTIONAL';

    // If input is already an external HTTP/HTTPS URL
    if (rawInput.startsWith('http://') || rawInput.startsWith('https://')) {
      const existing = await prisma.agencyMedia.findFirst({
        where: { host_profile_id: host.host_id, url: rawInput },
      });
      if (existing) {
        if (data.folder_id) {
          await prisma.agencyMediaFolderItem.upsert({
            where: { folder_id_media_id: { folder_id: data.folder_id, media_id: existing.media_id } },
            create: { folder_id: data.folder_id, media_id: existing.media_id },
            update: {},
          });
        }
        return existing;
      }

      const media = await prisma.agencyMedia.create({
        data: {
          host_profile_id: host.host_id,
          url: rawInput,
          storage_key: '',
          filename,
          mime_type: 'image/jpeg',
          caption,
          media_type: mediaType,
        },
      });

      if (data.folder_id) {
        await prisma.agencyMediaFolderItem.create({
          data: { folder_id: data.folder_id, media_id: media.media_id },
        });
      }
      return media;
    }

    // Process Base64 payload — always content-sniff + re-encode to a bounded
    // WebP so an attacker-controlled MIME / byte payload is never stored as-is.
    const rawB64 = rawInput.includes(';base64,') ? rawInput.split(';base64,')[1] : rawInput;
    const { buffer, contentType, ext } = await sanitizeImageUpload(Buffer.from(rawB64, 'base64'));
    const storageKey = generateStorageKey('agency-media', host.host_id, ext);

    let publicUrl: string;
    let storedKey = storageKey;

    if (isConfigured()) {
      try {
        await uploadBytes(storageKey, buffer, contentType);
        publicUrl = await getUrl(storageKey);
        logger.info(
          { host_id: host.host_id, storageKey, publicUrl },
          '[AGENCY_MEDIA_R2] Successfully stored agency photo once in R2'
        );
      } catch (uploadErr) {
        logger.warn(
          { uploadErr, host_id: host.host_id },
          '[AGENCY_MEDIA_R2] R2 upload failed — rejecting update'
        );
        throw httpError(502, 'Failed to upload media. Please try again.');
      }
    } else {
      // No object storage configured (dev only): persist a sanitized data URL.
      // In production media always lands in Cloudflare object storage.
      publicUrl = `data:${contentType};base64,${buffer.toString('base64')}`;
      storedKey = '';
    }

    const createdMedia = await prisma.agencyMedia.create({
      data: {
        host_profile_id: host.host_id,
        url: publicUrl,
        storage_key: storedKey,
        filename,
        mime_type: contentType,
        size_bytes: buffer.length,
        caption,
        media_type: mediaType,
      },
    });

    if (data.folder_id) {
      await prisma.agencyMediaFolderItem.create({
        data: { folder_id: data.folder_id, media_id: createdMedia.media_id },
      }).catch((err) => {
        logger.warn({ err }, '[AGENCY_MEDIA] Non-fatal folder link failed on upload');
      });
    }

    return {
      media_id: createdMedia.media_id,
      host_profile_id: createdMedia.host_profile_id,
      url: createdMedia.url,
      storage_key: createdMedia.storage_key,
      filename: createdMedia.filename,
      mime_type: createdMedia.mime_type,
      size_bytes: createdMedia.size_bytes,
      caption: createdMedia.caption,
      media_type: createdMedia.media_type,
      created_at: createdMedia.created_at,
      usage_count: 0,
      used_in: [],
      folders: [],
    };
  }

  /**
   * Delete an image from Agency Media Library.
   * Safeguard: Prevents permanent deletion if the photo is still linked to any active Tour/Trip.
   */
  static async deleteAgencyMedia(
    userId: string,
    requestedHostId: string | undefined,
    mediaId: string
  ) {
    const host = await this.resolveHost(userId, requestedHostId);

    const media = await prisma.agencyMedia.findUnique({
      where: { media_id: mediaId },
      include: {
        tour_media: {
          include: {
            trip: { select: { trip_id: true, name: true } },
            tour: { select: { tour_id: true, title: true } },
          },
        },
      },
    });

    if (!media) {
      throw httpError(404, 'Media asset not found');
    }

    // Rule 2: Multi-tenant ownership check
    if (media.host_profile_id !== host.host_id) {
      throw httpError(403, 'You do not have permission to delete this media asset');
    }

    // Rule 3: Reference safeguard — prevent deletion if actively linked to any tour
    if (media.tour_media.length > 0) {
      const tourNames = media.tour_media
        .map((tm: any) => tm.trip?.name || tm.tour?.title)
        .filter(Boolean);
      const uniqueNames = Array.from(new Set(tourNames)).slice(0, 3).join(', ');
      throw httpError(
        400,
        `Cannot delete photo because it is currently used in ${media.tour_media.length} tour(s) (${uniqueNames || 'Active Tours'}). Please remove it from those tours before deleting.`
      );
    }

    // Purge R2 object if key is stored
    if (media.storage_key && isConfigured()) {
      try {
        await deleteObject(media.storage_key);
        logger.info(
          { mediaId, storageKey: media.storage_key },
          '[AGENCY_MEDIA_R2] Deleted R2 storage object'
        );
      } catch (err) {
        logger.warn({ err, mediaId }, '[AGENCY_MEDIA_R2] Failed to delete R2 object');
      }
    }

    // Delete DB record
    await prisma.agencyMedia.delete({
      where: { media_id: mediaId },
    });

    return { success: true, message: 'Media removed permanently from gallery' };
  }

  /**
   * Sync TourMedia references for a given Trip or Tour.
   * Rule 4: Stores normalized TourMedia relation with positions & is_primary.
   * Rule 2: Strictly validates that all media_ids belong to the current host.
   */
  static async syncTripMedia(
    tripId: string,
    mediaItems: Array<{ media_id?: string; url?: string }>,
    hostProfileId: string,
    isTour = false
  ) {
    if (!tripId || !Array.isArray(mediaItems)) return;

    // Delete old TourMedia links for this trip or tour
    await prisma.tourMedia.deleteMany({
      where: isTour ? { tour_id: tripId } : { trip_id: tripId },
    });

    const mediaToLink: Array<{ media_id: string; position: number; is_primary: boolean }> = [];

    for (let i = 0; i < mediaItems.length; i++) {
      const item = mediaItems[i];
      let resolvedMediaId = item.media_id;

      // If media_id was not explicitly passed, try to look up or insert via URL
      if (!resolvedMediaId && item.url && item.url.trim()) {
        const cleanUrl = item.url.trim();
        const existing = await prisma.agencyMedia.findFirst({
          where: { host_profile_id: hostProfileId, url: cleanUrl },
        });
        if (existing) {
          resolvedMediaId = existing.media_id;
        } else {
          const created = await prisma.agencyMedia.create({
            data: {
              host_profile_id: hostProfileId,
              url: cleanUrl,
              filename: `tour-photo-${i + 1}.jpg`,
              media_type: 'TOUR_HIGHLIGHT',
            },
          });
          resolvedMediaId = created.media_id;
        }
      }

      if (resolvedMediaId) {
        // Validate ownership
        const validMedia = await prisma.agencyMedia.findFirst({
          where: { media_id: resolvedMediaId, host_profile_id: hostProfileId },
        });
        if (validMedia && !mediaToLink.some((m) => m.media_id === resolvedMediaId)) {
          mediaToLink.push({
            media_id: resolvedMediaId,
            position: i,
            is_primary: i === 0,
          });
        }
      }
    }

    if (mediaToLink.length > 0) {
      await prisma.tourMedia.createMany({
        data: mediaToLink.map((m) => ({
          trip_id: isTour ? null : tripId,
          tour_id: isTour ? tripId : null,
          media_id: m.media_id,
          position: m.position,
          is_primary: m.is_primary,
        })),
      });
    }
  }

  /**
   * Sync TourMedia references specifically for a Tour package.
   */
  static async syncTourMedia(
    tourId: string,
    mediaItems: Array<{ media_id?: string; url?: string }>,
    hostProfileId: string
  ) {
    return this.syncTripMedia(tourId, mediaItems, hostProfileId, true);
  }

  /**
   * Helper to automatically register public onboarding photos (office, workspace, team, vehicles)
   * into AgencyMedia so the agency has them in their gallery from day one.
   * NEVER registers private KYC docs (pan, aadhaar, gst, business certificates).
   */
  static async registerPublicOnboardingPhoto(
    hostProfileId: string,
    url: string,
    mediaType: AgencyMediaType = 'OFFICE',
    filename: string = 'onboarding-photo.jpg'
  ) {
    if (!hostProfileId || !url) return null;

    // PROFILE photo rule: an agency only has ONE current profile photo in their media gallery.
    // If PROFILE media already exists for this agency, clean up any old duplicates and update the URL.
    if (mediaType === 'PROFILE') {
      const existingProfiles = await prisma.agencyMedia.findMany({
        where: { host_profile_id: hostProfileId, media_type: 'PROFILE' },
        orderBy: { created_at: 'desc' },
      });

      if (existingProfiles.length > 0) {
        const [primary, ...duplicates] = existingProfiles;
        if (duplicates.length > 0) {
          await prisma.agencyMedia.deleteMany({
            where: { media_id: { in: duplicates.map((d: any) => d.media_id) } },
          }).catch(() => { });
        }
        if (primary.url === url) return primary;
        return prisma.agencyMedia.update({
          where: { media_id: primary.media_id },
          data: { url, filename },
        });
      }
    }

    const existing = await prisma.agencyMedia.findFirst({
      where: { host_profile_id: hostProfileId, url },
    });
    if (existing) return existing;

    return prisma.agencyMedia.create({
      data: {
        host_profile_id: hostProfileId,
        url,
        filename,
        media_type: mediaType,
      },
    });
  }
}
