import { overlayDepartureInventory } from './seat-inventory.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { BusinessTeamService, type BusinessAction } from '../business/business-team.service.js';
import { AgencyDashboardService } from '../agency/agency-dashboard.service.js';
import { redisManager } from '../../utils/redisManager.js';
import { normalizeSlug, generateUniqueTripId } from '../../utils/slug.js';
import { isLockedHostStatus, isOperableHostStatus, operableHostStatusFilter } from '../../utils/roles.js';
import { isConfigured, uploadBytes, getUrl, generateStorageKey } from '../../utils/storage.js';
import { sanitizeImageUpload } from '../../utils/media.js';
import { logger } from '../../utils/logger.js';
import { invalidatePublicTripDetails } from '../trips/public-trip-cache.js';
import { publishWsEvent } from '../../websocket/redisPubSub.js';

export interface CreateTourInput {
  title?: string;
  summary?: string;
  description?: string;
  duration_days?: number;
  duration_nights?: number;
  start_city?: string;
  destination_city?: string;
  cover_image_url?: string;
  gallery_images?: string[];
  itinerary?: any[];
  inclusions?: string[];
  exclusions?: string[];
  cancellation_policy?: string;
  is_featured?: boolean;
  status?: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  base_price?: number;
  original_price?: number;
  total_seats?: number;
}

export type UpdateTourInput = Partial<CreateTourInput>;

export class ToursService {
  /**
   * Helper to resolve an image URL or base64 data string to an R2 URL (or valid URL).
   * Automatically uploads base64 to Cloudflare R2 and registers it in AgencyMedia.
   */
  static async resolveImageMediaUrl(urlOrBase64: string | undefined | null, businessId: string, filenamePrefix = 'tour-image'): Promise<string> {
    if (!urlOrBase64 || typeof urlOrBase64 !== 'string') return '';
    const trimmed = urlOrBase64.trim();
    if (!trimmed || trimmed.startsWith('blob:')) return '';

    // If already http(s) URL, return directly
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return trimmed;
    }

    // If it's a data URL or base64 image
    if (trimmed.startsWith('data:') || trimmed.includes(';base64,')) {
      try {
        const rawB64 = trimmed.includes(';base64,') ? trimmed.split(';base64,')[1] : trimmed;
        const { buffer, contentType, ext } = await sanitizeImageUpload(Buffer.from(rawB64, 'base64'));
        const storageKey = generateStorageKey('agency-media', businessId, ext);

        let publicUrl: string;
        let storedKey = storageKey;

        if (isConfigured()) {
          try {
            await uploadBytes(storageKey, buffer, contentType);
            publicUrl = await getUrl(storageKey);
          } catch (uploadErr) {
            logger.warn({ uploadErr, businessId }, '[TOURS_MEDIA] R2 upload failed');
            return '';
          }
        } else {
          publicUrl = `data:${contentType};base64,${buffer.toString('base64')}`;
          storedKey = '';
        }

        // Register in AgencyMedia
        const filename = `${filenamePrefix}-${Date.now()}.${ext}`;
        await prisma.agencyMedia.create({
          data: {
            host_profile_id: businessId,
            url: publicUrl,
            storage_key: storedKey,
            filename,
            mime_type: contentType,
            size_bytes: buffer.length,
            media_type: 'TOUR_HIGHLIGHT',
          },
        }).catch((err) => {
          logger.warn({ err }, '[TOURS_MEDIA] Non-fatal AgencyMedia record insertion error');
        });

        return publicUrl;
      } catch (err) {
        logger.warn({ err, businessId }, '[TOURS_MEDIA] Failed to sanitize and store base64 image');
        return '';
      }
    }

    return trimmed;
  }

  static async resolveImageMediaUrls(urls: any, businessId: string, filenamePrefix = 'tour-gallery'): Promise<string[]> {
    if (!Array.isArray(urls)) return [];
    const resolved: string[] = [];
    for (let i = 0; i < urls.length; i++) {
      const url = await this.resolveImageMediaUrl(urls[i], businessId, `${filenamePrefix}-${i + 1}`);
      if (url && !resolved.includes(url)) {
        resolved.push(url);
      }
    }
    return resolved;
  }

  static async resolveItineraryImages(itinerary: any, businessId: string): Promise<any[]> {
    if (!Array.isArray(itinerary)) return [];
    const updatedDays: any[] = [];
    for (let i = 0; i < itinerary.length; i++) {
      const day = itinerary[i];
      if (!day || typeof day !== 'object') continue;
      const images = Array.isArray(day.images) ? day.images : [];
      const resolvedDayImages = await this.resolveImageMediaUrls(images, businessId, `day-${i + 1}-photo`);
      updatedDays.push({
        ...day,
        dayNumber: day.dayNumber || i + 1,
        images: resolvedDayImages,
      });
    }
    return updatedDays;
  }

  static extractAllTourMediaUrls(cover?: string, gallery?: string[], itinerary?: any[]): string[] {
    const urls: string[] = [];
    if (cover && typeof cover === 'string' && cover.trim()) {
      urls.push(cover.trim());
    }
    if (Array.isArray(gallery)) {
      for (const g of gallery) {
        if (typeof g === 'string' && g.trim() && !urls.includes(g.trim())) {
          urls.push(g.trim());
        }
      }
    }
    if (Array.isArray(itinerary)) {
      for (const day of itinerary) {
        if (Array.isArray(day?.images)) {
          for (const img of day.images) {
            if (typeof img === 'string' && img.trim() && !urls.includes(img.trim())) {
              urls.push(img.trim());
            }
          }
        }
      }
    }
    return urls;
  }

  /**
   * Universal tour sanitization ensuring consistent API response shapes.
   */
  static sanitizeTour(tour: any) {
    if (!tour) return tour;
    const primaryTripId = tour.slug || tour.tour_id || null;
    const galleryFromMedia = Array.isArray(tour.tour_media)
      ? tour.tour_media.map((tm: any) => tm.media?.url || tm.url).filter(Boolean)
      : [];
    const galleryImages = Array.isArray(tour.gallery_images) && tour.gallery_images.length > 0
      ? tour.gallery_images
      : galleryFromMedia;
    const coverImage = tour.cover_image_url || (galleryImages.length > 0 ? galleryImages[0] : '');

    return {
      ...tour,
      cover_image_url: coverImage,
      gallery_images: galleryImages,
      trip_id: primaryTripId,
      id: primaryTripId,
      public_trip_id: primaryTripId,
      base_price: tour.base_price !== null && tour.base_price !== undefined ? Number(tour.base_price) : null,
      original_price: tour.original_price !== null && tour.original_price !== undefined ? Number(tour.original_price) : null,
      total_seats: tour.total_seats !== null && tour.total_seats !== undefined ? Number(tour.total_seats) : null,
      itinerary: Array.isArray(tour.itinerary) ? tour.itinerary : [],
      inclusions: Array.isArray(tour.inclusions) ? tour.inclusions : [],
      exclusions: Array.isArray(tour.exclusions) ? tour.exclusions : [],
      departures: Array.isArray(tour.departures)
        ? tour.departures.map((d: any) => ({
          ...d,
          price_paise: d.price_paise ? d.price_paise.toString() : '0',
          price_inr: d.price_paise ? Number(d.price_paise) / 100 : 0,
        }))
        : [],
    };
  }

  /**
   * Helper to verify business exists, caller is authorized (OWNER, ADMIN, MANAGER),
   * and business category is strictly TOUR_OPERATOR.
   */
  static async verifyTourOperator(businessId: string, userId: string, action: BusinessAction = 'TOUR_UPDATE') {
    const profile = await BusinessTeamService.verifyBusinessOperator(businessId, userId, action);

    const category = (profile as any).business_category || profile.professional_type;
    if (category !== 'TOUR_OPERATOR') {
      throw httpError(403, 'Unauthorized: Only Tour Operators may manage commercial tours');
    }

    // Never let a suspended/rejected operator manage tours (fail closed, even for drafts).
    if (isLockedHostStatus((profile as any).status)) {
      throw httpError(403, `Your Tour Operator account is ${(profile as any).status}. You cannot manage tours.`);
    }

    return profile;
  }

  /**
   * A tour may only be publicly published (bookable inventory) by an admin-approved
   * operator. Draft work-in-progress tours remain allowed while under review.
   */
  static async assertHostCanPublish(profile: any) {
    if (!isOperableHostStatus((profile as any).status)) {
      throw httpError(
        403,
        'Your operator account has not been approved yet. Tours can only be published once your business profile is verified by our team.'
      );
    }
  }

  /**
   * Resolve host/business ID strictly from authenticated user.
   */
  static async resolveUserHostId(userId: string): Promise<string> {
    const profile = await BusinessTeamService.resolveUserBusiness(userId);
    return profile.host_id;
  }

  /**
   * Create a new Tour (multi-day curated itinerary)
   */
  static async createTour(businessId: string, data: CreateTourInput, userId: string) {
    const profile = await this.verifyTourOperator(businessId, userId, 'TOUR_CREATE');

    const isDraft = (data.status || '').toUpperCase() === 'DRAFT';
    if (!isDraft) {
      // Publishing turns a tour into bookable inventory — requires admin-approved operator.
      await this.assertHostCanPublish(profile);
      if (!data.title?.trim() || !data.start_city?.trim() || !data.destination_city?.trim()) {
        throw httpError(400, 'Title, start city, and destination city are required to publish a trip');
      }
    }

    // Generate unique 16-digit numeric public Trip ID
    const rawTitle = (data.title || '').trim();
    const tripId = await generateUniqueTripId();
    const slug = tripId;

    // Resolve base64 image data URLs if provided
    const resolvedCover = await this.resolveImageMediaUrl(data.cover_image_url, businessId, 'cover');
    const resolvedGallery = await this.resolveImageMediaUrls(data.gallery_images, businessId, 'gallery');
    const resolvedItinerary = await this.resolveItineraryImages(data.itinerary, businessId);

    // If cover_image_url was empty but gallery has images, fallback to gallery[0]
    const finalCover = resolvedCover || (resolvedGallery.length > 0 ? resolvedGallery[0] : '');

    const tour = await prisma.tour.create({
      data: {
        tour_id: tripId,
        host_id: businessId,
        title: rawTitle,
        slug,
        summary: data.summary || '',
        description: data.description || '',
        duration_days: data.duration_days || 1,
        duration_nights: data.duration_nights || 0,
        start_city: (data.start_city || '').trim(),
        destination_city: (data.destination_city || '').trim(),
        cover_image_url: finalCover,
        gallery_images: resolvedGallery,
        itinerary: resolvedItinerary,
        inclusions: data.inclusions || [],
        exclusions: data.exclusions || [],
        cancellation_policy: data.cancellation_policy || '',
        is_featured: data.is_featured || false,
        status: isDraft ? 'DRAFT' : (data.status || 'PUBLISHED'),
        base_price: data.base_price != null ? Number(data.base_price) : 0,
        original_price: data.original_price != null ? Number(data.original_price) : 0,
        total_seats: data.total_seats != null ? Number(data.total_seats) : 18,
      },
      include: {
        host: {
          select: {
            host_id: true,
            display_name: true,
            legal_business_name: true,
            logo_url: true,
            status: true,
          },
        },
        departures: {
          where: { status: { in: ['OPEN', 'SOLD_OUT'] } },
          orderBy: { start_date: 'asc' },
        },
      },
    });

    // Reconcile canonical TourMedia linkage (all media from cover, gallery, and itinerary)
    const mediaUrls = this.extractAllTourMediaUrls(finalCover, resolvedGallery, resolvedItinerary);
    if (mediaUrls.length > 0) {
      import('../agency/agency-media.service.js').then(({ AgencyMediaService }) => {
        AgencyMediaService.syncTourMedia(
          tour.tour_id,
          mediaUrls.map((url) => ({ url })),
          businessId
        ).catch((err) => {
          logger.warn({ err, tourId: tour.tour_id }, '[TOURS] Failed to sync tour media');
        });
      });
    }

    // Invalidate dashboard summary and operator tours cache
    AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
    redisManager.del(`cache:tours:operator:${businessId}`).catch(() => { });

    return this.sanitizeTour(tour);
  }

  /**
   * Update tour details
   */
  static async updateTour(tourId: string, businessId: string, data: UpdateTourInput, userId: string) {
    const operatorProfile = await this.verifyTourOperator(businessId, userId);

    const existing = await prisma.tour.findFirst({
      where: { tour_id: tourId, host_id: businessId },
    });

    if (!existing) {
      // Check if it's a legacy Agency Trip belonging to this business/host
      const agencyTrip = await prisma.trip.findFirst({
        where: {
          trip_id: tourId,
          OR: [
            { host_profile_id: businessId },
            { leader_id: userId },
          ],
        },
      });

      if (agencyTrip) {
        const newStatus = (data as any).status === 'PUBLISHED' ? 'planning' : ((data as any).status?.toLowerCase() || 'planning');
        const updatedTrip = await prisma.trip.update({
          where: { trip_id: tourId },
          data: { status: newStatus },
        });

        AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
        return {
          id: updatedTrip.trip_id,
          tour_id: updatedTrip.trip_id,
          title: updatedTrip.name,
          status: updatedTrip.status.toUpperCase(),
        };
      }

      throw httpError(404, 'Tour not found or access denied');
    }

    const isPublishing = data.status === 'PUBLISHED';
    if (isPublishing) {
      // Publishing turns a tour into bookable inventory — requires admin-approved operator.
      await this.assertHostCanPublish(operatorProfile);
      const mergedTitle = data.title !== undefined ? data.title.trim() : existing.title.trim();
      const mergedStart = data.start_city !== undefined ? data.start_city.trim() : existing.start_city.trim();
      const mergedDest = data.destination_city !== undefined ? data.destination_city.trim() : existing.destination_city.trim();
      if (!mergedTitle || !mergedStart || !mergedDest) {
        throw httpError(400, 'Title, start city, and destination city are required to publish a trip');
      }
    }

    let slugUpgrade: string | undefined = undefined;
    if (!existing.slug || existing.slug.startsWith('draft-')) {
      slugUpgrade = await generateUniqueTripId();
    }

    const resolvedCover = data.cover_image_url !== undefined
      ? await this.resolveImageMediaUrl(data.cover_image_url, businessId, 'cover')
      : undefined;
    const resolvedGallery = data.gallery_images !== undefined
      ? await this.resolveImageMediaUrls(data.gallery_images, businessId, 'gallery')
      : undefined;
    const resolvedItinerary = data.itinerary !== undefined
      ? await this.resolveItineraryImages(data.itinerary, businessId)
      : undefined;

    const finalCover = resolvedCover !== undefined
      ? (resolvedCover || (resolvedGallery && resolvedGallery.length > 0 ? resolvedGallery[0] : existing.cover_image_url))
      : existing.cover_image_url;

    const updated = await prisma.tour.update({
      where: { tour_id: tourId },
      data: {
        ...(data.title !== undefined ? { title: data.title.trim() } : {}),
        ...(slugUpgrade ? { slug: slugUpgrade } : {}),
        ...(data.summary !== undefined ? { summary: data.summary } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        ...(data.duration_days !== undefined ? { duration_days: data.duration_days } : {}),
        ...(data.duration_nights !== undefined ? { duration_nights: data.duration_nights } : {}),
        ...(data.start_city !== undefined ? { start_city: data.start_city.trim() } : {}),
        ...(data.destination_city !== undefined ? { destination_city: data.destination_city.trim() } : {}),
        ...(resolvedCover !== undefined ? { cover_image_url: finalCover } : {}),
        ...(resolvedGallery !== undefined ? { gallery_images: resolvedGallery } : {}),
        ...(resolvedItinerary !== undefined ? { itinerary: resolvedItinerary } : {}),
        ...(data.inclusions !== undefined ? { inclusions: data.inclusions } : {}),
        ...(data.exclusions !== undefined ? { exclusions: data.exclusions } : {}),
        ...(data.cancellation_policy !== undefined ? { cancellation_policy: data.cancellation_policy } : {}),
        ...(data.is_featured !== undefined ? { is_featured: data.is_featured } : {}),
        ...(data.status !== undefined ? { status: data.status } : {}),
        ...(data.base_price !== undefined ? { base_price: Number(data.base_price) } : {}),
        ...(data.original_price !== undefined ? { original_price: Number(data.original_price) } : {}),
        ...(data.total_seats !== undefined ? { total_seats: Number(data.total_seats) } : {}),
      },
      include: {
        departures: {
          orderBy: { start_date: 'asc' },
        },
      },
    });

    // Reconcile canonical TourMedia linkage (all media from cover, gallery, and itinerary)
    const coverForSync = resolvedCover !== undefined ? finalCover : existing.cover_image_url;
    const galleryForSync = resolvedGallery !== undefined ? resolvedGallery : ((existing.gallery_images as string[]) || []);
    const itineraryForSync = resolvedItinerary !== undefined ? resolvedItinerary : ((existing.itinerary as any[]) || []);
    const updatedMediaUrls = this.extractAllTourMediaUrls(coverForSync, galleryForSync, itineraryForSync);

    if (updatedMediaUrls.length > 0) {
      import('../agency/agency-media.service.js').then(({ AgencyMediaService }) => {
        AgencyMediaService.syncTourMedia(
          tourId,
          updatedMediaUrls.map((url) => ({ url })),
          businessId
        ).catch((err) => {
          logger.warn({ err, tourId }, '[TOURS] Failed to sync tour media');
        });
      });
    }

    // Package capacity is a default for new departures. Existing batches own their inventory;
    // changing them requires the locked departure edit path.

    // Invalidate dashboard summary, operator tours cache, departures cache & public trip cache
    AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
    await redisManager.del(
      `cache:tours:operator:${businessId}`,
      `cache:tours:departures:${tourId}`,
      `cache:tours:detail:${tourId}`
    ).catch(() => { });
    await invalidatePublicTripDetails().catch(() => { });

    // Broadcast inventory update via WebSocket
    const wsPayload = {
      type: 'TRIP_INVENTORY_UPDATED',
      payload: {
        tripId: tourId,
        totalSeats: updated.total_seats,
        status: updated.status,
      },
    };
    Promise.allSettled([
      publishWsEvent('trip_inventory', tourId, wsPayload),
      publishWsEvent('trip_inventory', 'all', wsPayload),
    ]).catch(() => { });

    return this.sanitizeTour(updated);
  }

  /**
   * Public marketplace: Get tour by slug or ID with upcoming departures
   */
  static async getTourBySlug(slugOrId: string) {
    if (!slugOrId || typeof slugOrId !== 'string') {
      throw httpError(404, 'Tour not found');
    }
    const rawInput = slugOrId.trim();
    if (!rawInput) {
      throw httpError(404, 'Tour not found');
    }

    const normalized = normalizeSlug(rawInput);
    const orConditions: any[] = [
      { slug: rawInput },
      { tour_id: rawInput },
    ];
    if (rawInput.startsWith('trip-')) {
      const under = rawInput.replace(/^trip-/, 'trip_');
      orConditions.push({ slug: under });
      orConditions.push({ tour_id: under });
    } else if (rawInput.startsWith('trip_')) {
      const hyphen = rawInput.replace(/^trip_/, 'trip-');
      orConditions.push({ slug: hyphen });
      orConditions.push({ tour_id: hyphen });
    }
    if (normalized) {
      if (normalized !== rawInput) {
        orConditions.push({ slug: normalized });
        orConditions.push({ tour_id: normalized });
      }
      if (!/^trip_[0-9]{16}$/.test(normalized) && !/^trip-[0-9]{16}$/.test(normalized)) {
        orConditions.push({ slug: { startsWith: `${normalized}-` } });
      }
    }

    const tour = await prisma.tour.findFirst({
      where: {
        OR: orConditions,
        status: 'PUBLISHED',
        host: operableHostStatusFilter(),
      },
      include: {
        host: {
          select: {
            host_id: true,
            display_name: true,
            legal_business_name: true,
            logo_url: true,
            status: true,
          },
        },
        departures: {
          where: {
            status: { in: ['OPEN', 'SOLD_OUT'] },
            OR: [
              { end_date: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
              { start_date: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
            ],
          },
          orderBy: { start_date: 'asc' },
        },
        tour_media: {
          orderBy: { position: 'asc' },
          include: {
            media: {
              select: {
                media_id: true,
                url: true,
                filename: true,
                media_type: true,
              },
            },
          },
        },
      },
    });

    if (tour) {
      return this.sanitizeTour(tour);
    }

    // Fallback: Check if it's a published public trip by slug or trip_id
    const tripOrConditions: any[] = [
      { trip_id: rawInput },
      { slug: rawInput },
      { invite_code: rawInput },
    ];
    if (rawInput.startsWith('trip-')) {
      const under = rawInput.replace(/^trip-/, 'trip_');
      tripOrConditions.push({ trip_id: under });
      tripOrConditions.push({ slug: under });
    } else if (rawInput.startsWith('trip_')) {
      const hyphen = rawInput.replace(/^trip_/, 'trip-');
      tripOrConditions.push({ trip_id: hyphen });
      tripOrConditions.push({ slug: hyphen });
    }
    if (normalized) {
      if (normalized !== rawInput) {
        tripOrConditions.push({ slug: normalized });
        tripOrConditions.push({ trip_id: normalized });
      }
      if (!/^trip_[0-9]{16}$/.test(normalized) && !/^trip-[0-9]{16}$/.test(normalized)) {
        tripOrConditions.push({ slug: { startsWith: `${normalized}-` } });
      }
    }

    const trip = await prisma.trip.findFirst({
      where: {
        OR: tripOrConditions,
        visibility: 'public',
      },
      include: {
        leader: { select: { user_id: true, name: true, picture: true } },
      },
    }).catch(() => null);

    if (trip) {
      // Legacy commercial trips must still belong to an admin-approved operator.
      if (trip.host_profile_id) {
        const host = await prisma.hostProfile.findUnique({
          where: { host_id: trip.host_profile_id },
          select: { status: true },
        }).catch(() => null);
        if (!isOperableHostStatus(host?.status)) {
          throw httpError(404, 'Tour not found');
        }
      }
      return {
        tour_id: trip.trip_id,
        title: trip.name,
        slug: trip.trip_id,
        summary: trip.description || '',
        description: trip.description || '',
        duration_days: 1,
        duration_nights: 0,
        start_city: trip.start_location,
        destination_city: trip.destination,
        cover_image_url: trip.cover_url || '',
        gallery_images: trip.images || [],
        base_price: Number(trip.price_per_person || 0),
        total_seats: trip.max_members || 18,
        status: 'PUBLISHED',
        host: {
          host_id: trip.host_profile_id || trip.leader_id,
          display_name: trip.leader?.name || 'Trip Leader',
          status: 'APPROVED',
        },
        departures: trip.travel_date ? [{
          departure_id: `dep_${trip.trip_id}`,
          tour_id: trip.trip_id,
          start_date: new Date(trip.travel_date),
          end_date: new Date(trip.travel_date),
          price_paise: BigInt(Math.round(Number(trip.price_per_person || 0) * 100)).toString(),
          total_seats: trip.max_members || 18,
          booked_seats: 0,
          status: 'OPEN',
        }] : [],
        is_legacy: true,
      };
    }

    throw httpError(404, 'Tour not found');
  }

  /**
   * Public marketplace: Explore tours with search and filtering
   */
  static async listPublicTours(query: {
    search?: string;
    city?: string;
    destination?: string;
    duration_days?: number;
    limit?: number;
    offset?: number;
  }) {
    const limit = Math.min(query.limit || 20, 50);
    const offset = query.offset || 0;

    const now = new Date();
    const todayStartUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
    const departureFilter = {
      status: 'OPEN' as const,
      start_date: { gte: todayStartUtc },
    };

    const where: any = {
      status: 'PUBLISHED',
      host: operableHostStatusFilter(),
      departures: {
        some: departureFilter,
      },
    };

    if (query.city) {
      where.start_city = { contains: query.city, mode: 'insensitive' };
    }

    if (query.destination) {
      where.destination_city = { contains: query.destination, mode: 'insensitive' };
    }

    if (query.duration_days) {
      where.duration_days = Number(query.duration_days);
    }

    if (query.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { summary: { contains: query.search, mode: 'insensitive' } },
        { destination_city: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [tours, total] = await Promise.all([
      prisma.tour.findMany({
        where,
        take: limit,
        skip: offset,
        orderBy: [{ is_featured: 'desc' }, { created_at: 'desc' }],
        include: {
          host: {
            select: {
              host_id: true,
              display_name: true,
              logo_url: true,
            },
          },
          departures: {
            where: departureFilter,
            take: 3,
            orderBy: { start_date: 'asc' },
          },
        },
      }),
      prisma.tour.count({ where }),
    ]);

    return { tours: tours.map((t) => this.sanitizeTour(t)), total, limit, offset };
  }

  /**
   * Operator dashboard: List all tours for a business
   */
  static async listOperatorTours(businessId: string, userId: string) {
    // 1. Authorization check MUST precede any cached data retrieval (prevents cross-tenant leak on warm cache)
    await this.verifyTourOperator(businessId, userId);

    return prisma.$transaction(async tx => {
      const tours = await tx.tour.findMany({
        where: { host_id: businessId }, orderBy: { created_at: 'desc' },
        include: { departures: { orderBy: { start_date: 'asc' } } },
      });
      const departures = await overlayDepartureInventory(tours.flatMap(tour => tour.departures), tx);
      const inventory = new Map(departures.map(dep => [dep.departure_id, dep]));
      for (const tour of tours) tour.departures = tour.departures.flatMap(dep => inventory.has(dep.departure_id) ? [inventory.get(dep.departure_id)!] : []);
      return tours.map(tour => this.sanitizeTour(tour));
    }, { isolationLevel: 'RepeatableRead' });
  }

  /**
   * Delete / Archive a tour (supports permanent delete when permanent=true)
   */
  static async archiveTour(tourId: string, businessId: string, userId: string, permanent = false) {
    await this.verifyTourOperator(businessId, userId, 'TOUR_DELETE');

    const tour = await prisma.tour.findFirst({
      where: { tour_id: tourId, host_id: businessId },
    });

    if (!tour) {
      // Check if it's a legacy Agency Trip belonging to this business/host
      const agencyTrip = await prisma.trip.findFirst({
        where: {
          trip_id: tourId,
          OR: [
            { host_profile_id: businessId },
            { leader_id: userId },
          ],
        },
      });

      if (agencyTrip) {
        if (permanent) {
          const hasMembers = await prisma.tripMember.findFirst({
            where: {
              trip_id: tourId,
              user_id: { not: userId },
              role: { not: 'leader' },
            },
          });
          const hasPaidOrders = await prisma.paymentOrder.findFirst({
            where: {
              OR: [{ trip_id: tourId }, { event_id: tourId }],
              status: 'paid',
            },
          });
          if (hasMembers || hasPaidOrders) {
            throw httpError(400, 'Cannot permanently delete a trip with joined members or paid bookings. Please keep it archived.');
          }
          await prisma.trip.delete({ where: { trip_id: tourId } });
          AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
          return { success: true, message: 'Trip permanently deleted' };
        }

        await prisma.trip.update({
          where: { trip_id: tourId },
          data: { status: 'archived' },
        });

        AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
        return { success: true, message: 'Trip archived successfully' };
      }

      throw httpError(404, 'Tour not found or access denied');
    }

    if (permanent) {
      // Check if there are confirmed bookings across departures
      const hasBookings = await prisma.bookingItem.findFirst({
        where: {
          departure: {
            tour_id: tourId,
          },
          booking: {
            status: { in: ['CONFIRMED', 'PAID'] },
          },
        },
      });

      if (hasBookings) {
        throw httpError(400, 'Cannot permanently delete a tour with confirmed bookings. Please keep it archived.');
      }

      await prisma.tour.delete({
        where: { tour_id: tourId },
      });

      AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
      redisManager.del(`cache:tours:operator:${businessId}`).catch(() => { });

      return { success: true, message: 'Tour permanently deleted' };
    }

    await prisma.tour.update({
      where: { tour_id: tourId },
      data: { status: 'ARCHIVED' },
    });

    // Invalidate dashboard and operator tours cache
    AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
    redisManager.del(`cache:tours:operator:${businessId}`).catch(() => { });

    return { success: true, message: 'Tour archived successfully' };
  }

  /**
   * Bulk purge empty drafts (no destination, title empty or untitled, no bookings)
   */
  static async purgeEmptyDrafts(businessId: string, userId: string) {
    await this.verifyTourOperator(businessId, userId, 'TOUR_DELETE');

    const emptyDrafts = await prisma.tour.findMany({
      where: {
        host_id: businessId,
        status: { in: ['DRAFT', 'ARCHIVED'] },
        OR: [
          { title: '' },
          { title: 'Untitled Trip' },
          { start_city: '' },
          { destination_city: '' },
        ],
      },
      select: {
        tour_id: true,
        departures: {
          select: {
            departure_id: true,
            booking_items: {
              where: {
                booking: {
                  status: { in: ['CONFIRMED', 'PAID'] },
                },
              },
              select: { booking_item_id: true },
            },
          },
        },
      },
    });

    const safeToDeleteIds = emptyDrafts
      .filter((d) => !d.departures.some((dep) => dep.booking_items.length > 0))
      .map((d) => d.tour_id);

    if (safeToDeleteIds.length === 0) {
      return { count: 0, message: 'No purgeable empty drafts found' };
    }

    await prisma.tour.deleteMany({
      where: { tour_id: { in: safeToDeleteIds } },
    });

    AgencyDashboardService.invalidateDashboardCache(businessId).catch(() => { });
    redisManager.del(`cache:tours:operator:${businessId}`).catch(() => { });

    return { count: safeToDeleteIds.length, message: `Successfully purged ${safeToDeleteIds.length} empty draft(s)` };
  }

  /**
   * Operator: Get single tour by ID (including DRAFT, PUBLISHED, ARCHIVED)
   */
  static async getOperatorTourById(tourId: string, businessId: string, userId: string) {
    await this.verifyTourOperator(businessId, userId);

    const tour = await prisma.tour.findFirst({
      where: {
        tour_id: tourId,
        host_id: businessId,
      },
      include: {
        host: {
          select: {
            host_id: true,
            display_name: true,
            legal_business_name: true,
            logo_url: true,
            status: true,
          },
        },
        departures: {
          orderBy: { start_date: 'asc' },
        },
        tour_media: {
          orderBy: { position: 'asc' },
          include: {
            media: {
              select: {
                media_id: true,
                url: true,
                filename: true,
                media_type: true,
              },
            },
          },
        },
      },
    });

    if (tour) {
      return this.sanitizeTour(tour);
    }

    // Fallback: Check if it's a legacy trip belonging to this business/host
    const agencyTrip = await prisma.trip.findFirst({
      where: {
        trip_id: tourId,
        OR: [
          { host_profile_id: businessId },
          { leader_id: userId },
        ],
      },
    });

    if (agencyTrip) {
      return {
        tour_id: agencyTrip.trip_id,
        title: agencyTrip.name,
        slug: agencyTrip.trip_id,
        summary: agencyTrip.description || '',
        description: agencyTrip.description || '',
        duration_days: 1,
        duration_nights: 0,
        start_city: agencyTrip.start_location,
        destination_city: agencyTrip.destination,
        cover_image_url: agencyTrip.cover_url || '',
        gallery_images: agencyTrip.images || [],
        base_price: Number(agencyTrip.price_per_person || 0),
        total_seats: agencyTrip.max_members || 18,
        status: agencyTrip.status.toUpperCase(),
        departures: [],
        is_legacy: true,
      };
    }

    throw httpError(404, 'Tour not found');
  }
}
