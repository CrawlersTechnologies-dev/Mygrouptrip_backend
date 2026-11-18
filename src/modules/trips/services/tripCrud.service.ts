import { prisma } from '../../../shared/database/prisma.client.js';
import { genTripId, genInviteCode, genEventId } from '../../../utils/ids.js';
import { httpError } from '../../../utils/httpError.js';
import { logger } from '../../../utils/logger.js';
import { deleteObjects, deletePrefix, extractR2Key } from '../../../utils/storage.js';
import { getInviteCache } from '../../../utils/inviteCache.js';
import { addTripActivity } from '../../../services/tripActivityService.js';
import type { AuthenticatedUser } from '../../../middleware/auth.js';
import type { TripInput } from '../trips.types.js';
import { generateUniqueTripSlug, generateUniqueTripId } from '../../../utils/slug.js';
import { hasFullAdminAccess, operableHostStatusFilter } from '../../../utils/roles.js';
import { processCoverImagesUpload } from '../utils/tripMedia.js';
import { tripToApi, type Res } from '../utils/tripMapper.js';
import { AgencyMediaService } from '../../agency/agency-media.service.js';
import { getPublicTripSummary } from './tripDiscovery.service.js';

export async function createTrip(data: TripInput, user: AuthenticatedUser): Promise<Record<string, unknown>> {
  const trip_id = await generateUniqueTripId();
  const invite_code = genInviteCode();
  const now = new Date();

  // Check if trip is explicitly being created as a PROFESSIONAL / Tour Operator trip
  const isOperatorUser =
    (user as any).account_type === 'TOUR_OPERATOR' ||
    (user as any).role === 'host' ||
    Boolean((user as any).host_profile);

  const requestedAgency =
    isOperatorUser ||
    data.creator_type === 'PROFESSIONAL' ||
    data.professional_type === 'TOUR_OPERATOR' ||
    Boolean(data.host_profile_id) ||
    (user as any).host_profile?.professional_type === 'TOUR_OPERATOR';

  let creator_type = 'INDIVIDUAL';
  let professional_type: string | null = null;
  let host_profile_id: string | null = null;

  if (requestedAgency) {
    // Check if host profile is blocked
    const blockedProfile = await prisma.hostProfile.findFirst({
      where: {
        user_id: user.user_id,
        status: { in: ['suspended', 'rejected'] },
      },
    });
    if (blockedProfile) {
      throw httpError(
        403,
        `Your Tour Operator account is ${blockedProfile.status}. You cannot create or publish new trips.`
      );
    }

    const hostProfile = await prisma.hostProfile.findFirst({
      where: {
        user_id: user.user_id,
        ...operableHostStatusFilter(),
      },
    });

    if (hostProfile) {
      creator_type = 'PROFESSIONAL';
      professional_type = hostProfile.professional_type || 'TOUR_OPERATOR';
      host_profile_id = hostProfile.host_id;
    } else if (data.host_profile_id) {
      const anyProfile = await prisma.hostProfile.findUnique({
        where: { host_id: data.host_profile_id },
      });
      if (anyProfile && anyProfile.user_id === user.user_id) {
        creator_type = 'PROFESSIONAL';
        professional_type = anyProfile.professional_type || 'TOUR_OPERATOR';
        host_profile_id = anyProfile.host_id;
      }
    }
  }

  // Generate unique slug scoped to host_profile_id (commercial trips use the 16-digit public trip ID)
  const slug = host_profile_id ? trip_id : await generateUniqueTripSlug(data.name, host_profile_id);

  const rawList = data.images && data.images.length > 0 ? data.images : (data.cover_url ? [data.cover_url] : []);
  const { cover_url, images, newlyUploadedKeys } = await processCoverImagesUpload(trip_id, rawList);

  try {
    const createdResult = await prisma.$transaction(async (tx) => {
      const trip = await tx.trip.create({
        data: {
          trip_id,
          invite_code,
          leader_id: user.user_id,
          status: 'planning',
          visibility: data.visibility ?? 'private',
          join_mode: data.join_mode ?? 'auto',
          max_members: data.max_members ?? null,
          joining_open: data.joining_open ?? true,
          waitlist_enabled: data.waitlist_enabled ?? false,
          invite_link_enabled: data.invite_link_enabled ?? true,
          trip_code_enabled: data.trip_code_enabled ?? true,
          name: data.name,
          slug,
          start_location: data.start_location,
          start_lat: data.start_lat,
          start_lng: data.start_lng,
          destination: data.destination,
          dest_lat: data.dest_lat,
          dest_lng: data.dest_lng,
          travel_date: data.travel_date,
          travel_time: data.travel_time,
          description: data.description ?? '',
          vehicle_type: data.vehicle_type ?? 'Car',
          cover_url,
          images,
          creator_type,
          professional_type,
          host_profile_id,
          price_per_person: data.price_per_person != null ? Number(data.price_per_person) : null,
          end_date: data.end_date ?? null,
          min_members: data.min_members != null ? Number(data.min_members) : null,
          inclusions: Array.isArray(data.inclusions) ? data.inclusions : [],
          exclusions: Array.isArray(data.exclusions) ? data.exclusions : [],
          cancellation_policy: data.cancellation_policy ?? null,
          refund_policy: data.refund_policy ?? null,
          booking_deadline: data.booking_deadline ?? null,
          difficulty_level: data.difficulty_level ?? null,
          age_requirement: data.age_requirement ?? null,
          itinerary: data.itinerary ?? null,
          created_at: now,
        },
      });

      await tx.tripMember.create({
        data: {
          trip_id,
          user_id: user.user_id,
          name: user.name,
          picture: user.picture ?? '',
          role: 'leader',
          status: 'active',
          request_status: 'approved',
          vehicle_type: data.vehicle_type ?? 'Car',
          joined_at: now,
          requested_at: now,
        },
      });

      await tx.tripActivity.create({
        data: {
          activity_id: genEventId(),
          trip_id,
          kind: 'trip_created',
          message: `${user.name} created the trip`,
          user_id: user.user_id,
        },
      });

      return tripToApi(trip, { includeInviteCode: true });
    });

    // Sync TourMedia relations for Agency Trips
    if (host_profile_id) {
      const mediaListToSync = (Array.isArray((data as any).media_ids) ? (data as any).media_ids : [])
        .map((m: any) => (typeof m === "string" ? { media_id: m } : m))
        .concat((images || []).map((url: string) => ({ url })));

      AgencyMediaService.syncTripMedia(trip_id, mediaListToSync, host_profile_id).catch((syncErr) => {
        logger.warn({ syncErr, trip_id }, '[SYNC_TOUR_MEDIA] Non-fatal error syncing TourMedia on create');
      });
    }

    return createdResult;
  } catch (err) {
    // Rollback Safety: DB creation failed -> Delete newly uploaded R2 objects
    if (newlyUploadedKeys.length > 0) {
      logger.warn({ newlyUploadedKeys, err }, '[TRIP_CREATE_ROLLBACK] DB creation failed. Cleaning up newly uploaded R2 objects.');
      await deleteObjects(newlyUploadedKeys);
    }
    throw err;
  }
}

export async function listUserTrips(user_id: string): Promise<Array<Record<string, unknown>>> {
  const memberships = await prisma.tripMember.findMany({
    where: {
      user_id,
      request_status: { in: ['approved', 'pending', 'waitlisted'] },
    },
    include: {
      trip: {
        include: {
          leader: {
            select: {
              name: true,
              picture: true,
            },
          },
          host_profile: {
            select: {
              host_id: true,
              display_name: true,
              logo_url: true,
              status: true,
              city: true,
              state: true,
              slug: true,
            },
          },
        },
      },
    },
    orderBy: {
      joined_at: 'desc',
    },
  });

  const tripIds = memberships.map(m => m.trip_id);

  const memberStats = await prisma.tripMember.groupBy({
    by: ['trip_id', 'request_status'],
    where: { trip_id: { in: tripIds } },
    _count: { _all: true },
  });

  const paidOrdersAgg = tripIds.length > 0
    ? await prisma.paymentOrder.groupBy({
      by: ['event_id'],
      where: {
        event_id: { in: tripIds },
        status: 'paid',
        reservation_status: 'confirmed',
      },
      _sum: { ticket_count: true },
    })
    : [];

  return memberships.map((m) => {
    const approvedCount = memberStats.find(s => s.trip_id === m.trip_id && s.request_status === 'approved')?._count._all || 0;
    const pendingCount = memberStats.find(s => s.trip_id === m.trip_id && s.request_status === 'pending')?._count._all || 0;
    const paidSeats = paidOrdersAgg.find(p => p.event_id === m.trip_id)?._sum?.ticket_count || 0;
    const actualBookedSeats = Math.max(paidSeats, approvedCount);

    const isAgency = m.trip.creator_type === 'PROFESSIONAL' || Boolean(m.trip.host_profile_id);
    const agencyName = m.trip.host_profile?.display_name || null;
    const agencyLogo = m.trip.host_profile?.logo_url || null;

    return {
      ...tripToApi(m.trip, { includeInviteCode: m.request_status === 'approved' || m.trip.leader_id === user_id }),
      leader_name: m.trip.leader?.name || 'Organizer',
      leader_picture: m.trip.leader?.picture || null,
      agency_name: agencyName,
      agency_logo: agencyLogo,
      host_display_name: agencyName,
      host_logo_url: agencyLogo,
      is_agency_trip: isAgency,
      member_count: actualBookedSeats,
      booked_quantity: actualBookedSeats,
      booked_count: actualBookedSeats,
      request_count: pendingCount,
      user_request_status: m.request_status,
      user_role: m.role,
      is_member: m.request_status === 'approved',
      is_joined: m.request_status === 'approved',
      is_leader: m.role === 'leader',
    };
  });
}

export async function getTrip(trip_id: string): Promise<Record<string, unknown> | null> {
  const includeQuery = {
    leader: {
      select: {
        name: true,
        picture: true,
      },
    },
    host_profile: {
      select: {
        host_id: true,
        display_name: true,
        logo_url: true,
        status: true,
        city: true,
        state: true,
        slug: true,
      },
    },
    _count: {
      select: {
        members: true
      }
    }
  };

  let t = await prisma.trip.findUnique({
    where: { trip_id },
    include: includeQuery,
  }).catch(() => null);

  if (!t) {
    t = await prisma.trip.findFirst({
      where: { slug: trip_id },
      include: includeQuery,
    }).catch(() => null);
  }

  if (!t) {
    return getPublicTripSummary(trip_id);
  }

  const memberStats = await prisma.tripMember.groupBy({
    by: ['request_status'],
    where: { trip_id: t.trip_id },
    _count: { _all: true },
  });

  const paidOrdersAgg = await prisma.paymentOrder.aggregate({
    where: {
      event_id: t.trip_id,
      status: 'paid',
      reservation_status: 'confirmed',
    },
    _sum: { ticket_count: true },
  });

  const approvedCount = memberStats.find(s => s.request_status === 'approved')?._count._all || 0;
  const pendingCount = memberStats.find(s => s.request_status === 'pending')?._count._all || 0;
  const paidSeats = paidOrdersAgg._sum?.ticket_count || 0;
  const actualBookedSeats = Math.max(paidSeats, approvedCount);

  const isAgency = t.creator_type === 'PROFESSIONAL' || Boolean(t.host_profile_id);
  const agencyName = t.host_profile?.display_name || null;
  const agencyLogo = t.host_profile?.logo_url || null;

  return {
    ...tripToApi(t, { includeInviteCode: true }),
    leader_name: t.leader?.name || 'Organizer',
    leader_picture: t.leader?.picture || null,
    agency_name: agencyName,
    agency_logo: agencyLogo,
    host_display_name: agencyName,
    host_logo_url: agencyLogo,
    is_agency_trip: isAgency,
    member_count: actualBookedSeats,
    booked_quantity: actualBookedSeats,
    booked_count: actualBookedSeats,
    request_count: pendingCount,
  };
}

export async function updateTrip(
  trip_id: string,
  data: TripInput,
  user: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];

  const isLeader = trip.leader_id === user.user_id;
  const isAgencyOwner = trip.host_profile_id
    ? await prisma.hostProfile.findFirst({
      where: { host_id: trip.host_profile_id, user_id: user.user_id },
    })
    : null;

  if (isAgencyOwner?.status === 'blocked') {
    return [null, 'Your travel agency account is blocked by administration. All operations are read-only.'];
  }

  if (!isLeader && !isAgencyOwner && !hasFullAdminAccess(user)) {
    return [null, 'Only leader or agency owner can update trip'];
  }

  const existingImages = trip.images || [];
  const existingCover = trip.cover_url;
  const allExistingUrls = Array.from(new Set([...existingImages, ...(existingCover ? [existingCover] : [])]));

  // Step 1 — Upload any newly added base64 images to R2
  let newlyUploadedKeys: string[] = [];
  let updatedImagesList: string[] = existingImages;

  const rawList = data.images !== undefined
    ? data.images
    : (data.cover_url !== undefined ? (data.cover_url ? [data.cover_url] : []) : undefined);

  if (rawList !== undefined) {
    const res = await processCoverImagesUpload(trip_id, rawList);
    updatedImagesList = res.images;
    newlyUploadedKeys = res.newlyUploadedKeys;
  }

  // Cover image rule: cover_url is images[0] ?? null
  const cover_url = updatedImagesList[0] ?? null;

  // Step 2 — Calculate removed images by diffing existing DB URLs vs updated list
  // For Agency / Tour trips, photos remain safely in the Agency Media Library.
  const isAgencyTrip = Boolean(trip.host_profile_id || data.host_profile_id);
  const removedExistingUrls = isAgencyTrip ? [] : allExistingUrls.filter((url) => !updatedImagesList.includes(url));
  const keysToDelete = Array.from(new Set(removedExistingUrls.map(extractR2Key).filter((k): k is string => Boolean(k))));

  // Step 3 — Update PostgreSQL database
  try {
    const updated = await prisma.trip.update({
      where: { trip_id },
      data: {
        name: data.name,
        description: data.description ?? '',
        vehicle_type: data.vehicle_type ?? 'Car',
        visibility: data.visibility ?? trip.visibility,
        join_mode: data.join_mode ?? trip.join_mode,
        max_members: data.max_members !== undefined ? data.max_members : trip.max_members,
        joining_open: data.joining_open !== undefined ? data.joining_open : trip.joining_open,
        waitlist_enabled: data.waitlist_enabled !== undefined ? data.waitlist_enabled : trip.waitlist_enabled,
        invite_link_enabled: data.invite_link_enabled !== undefined ? data.invite_link_enabled : trip.invite_link_enabled,
        trip_code_enabled: data.trip_code_enabled !== undefined ? data.trip_code_enabled : trip.trip_code_enabled,
        start_location: data.start_location,
        start_lat: data.start_lat,
        start_lng: data.start_lng,
        destination: data.destination,
        dest_lat: data.dest_lat,
        dest_lng: data.dest_lng,
        travel_date: data.travel_date,
        travel_time: data.travel_time,
        cover_url,
        images: updatedImagesList,
        price_per_person: data.price_per_person !== undefined ? (data.price_per_person != null ? Number(data.price_per_person) : null) : trip.price_per_person,
        end_date: data.end_date !== undefined ? data.end_date : trip.end_date,
        min_members: data.min_members !== undefined ? (data.min_members != null ? Number(data.min_members) : null) : trip.min_members,
        inclusions: data.inclusions !== undefined ? (Array.isArray(data.inclusions) ? data.inclusions : []) : trip.inclusions,
        exclusions: data.exclusions !== undefined ? (Array.isArray(data.exclusions) ? data.exclusions : []) : trip.exclusions,
        cancellation_policy: data.cancellation_policy !== undefined ? data.cancellation_policy : trip.cancellation_policy,
        refund_policy: data.refund_policy !== undefined ? data.refund_policy : trip.refund_policy,
        booking_deadline: data.booking_deadline !== undefined ? data.booking_deadline : trip.booking_deadline,
        difficulty_level: data.difficulty_level !== undefined ? data.difficulty_level : trip.difficulty_level,
        age_requirement: data.age_requirement !== undefined ? data.age_requirement : trip.age_requirement,
        itinerary: data.itinerary !== undefined ? data.itinerary : trip.itinerary,
        updated_at: new Date(),
      },
    });

    await addTripActivity(trip_id, 'trip_updated', `${user.name} updated the trip`, user.user_id);

    // Step 4 — Sync TourMedia for Agency Trips
    if (isAgencyTrip) {
      const hostId = trip.host_profile_id || data.host_profile_id!;
      const mediaListToSync = (Array.isArray((data as any).media_ids) ? (data as any).media_ids : [])
        .map((m: any) => (typeof m === "string" ? { media_id: m } : m))
        .concat((updatedImagesList || []).map((url: string) => ({ url })));

      AgencyMediaService.syncTripMedia(trip_id, mediaListToSync, hostId).catch((syncErr) => {
        logger.warn({ syncErr, trip_id }, '[SYNC_TOUR_MEDIA] Non-fatal error syncing TourMedia on update');
      });
    }

    // Step 5 — DB SUCCESS: Delete removed images from R2 (personal trips only)
    if (keysToDelete.length > 0) {
      await deleteObjects(keysToDelete);
      logger.info({ trip_id, keysToDelete }, '[TRIP_UPDATE_CLEANUP] Deleted removed images from Cloudflare R2');
    }

    return [tripToApi(updated, { includeInviteCode: true }), null];
  } catch (err) {
    // Step 4 — DB FAILURE: Rollback newly uploaded R2 objects, keep old images intact
    if (newlyUploadedKeys.length > 0) {
      logger.warn({ trip_id, newlyUploadedKeys, err }, '[TRIP_UPDATE_ROLLBACK] DB update failed. Cleaning up newly uploaded R2 objects.');
      await deleteObjects(newlyUploadedKeys);
    }
    throw err;
  }
}

export async function deleteTrip(
  trip_id: string,
  user: AuthenticatedUser,
): Promise<[Record<string, unknown> | null, string | null]> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) return [null, 'Trip not found'];

  const isLeader = trip.leader_id === user.user_id;
  const isAdmin = hasFullAdminAccess(user);
  if (!isLeader && !isAdmin) {
    return [null, 'Only the trip leader can delete this trip'];
  }

  // 1. Delete all R2 storage objects in trip-covers/${trip_id}/ folder
  try {
    await deletePrefix(`trip-covers/${trip_id}/`);

    const explicitKeys: string[] = [];
    const cKey = extractR2Key(trip.cover_url);
    if (cKey) explicitKeys.push(cKey);

    if (Array.isArray(trip.images)) {
      for (const imgUrl of trip.images) {
        const k = extractR2Key(imgUrl);
        if (k) explicitKeys.push(k);
      }
    }

    const galleryImages = await prisma.galleryImage.findMany({
      where: { trip_id },
      select: { storage_key: true, thumbnail_key: true },
    });
    for (const g of galleryImages) {
      if (g.storage_key) explicitKeys.push(g.storage_key);
      if (g.thumbnail_key) explicitKeys.push(g.thumbnail_key);
    }

    // Chat media and voice clips share the trip_id folder — collect their keys
    // so cascaded DB rows don't leave orphaned blobs in Cloudflare.
    const chatRows = await prisma.chatMessage.findMany({
      where: { trip_id },
      select: { image_key: true, audio_key: true },
    });
    for (const m of chatRows) {
      if (m.image_key) explicitKeys.push(m.image_key);
      if (m.audio_key) explicitKeys.push(m.audio_key);
    }

    const voiceRows = await prisma.voiceClip.findMany({
      where: { trip_id },
      select: { storage_key: true },
    });
    for (const v of voiceRows) {
      if (v.storage_key) explicitKeys.push(v.storage_key);
    }

    const uniqueKeys = Array.from(new Set(explicitKeys));
    if (uniqueKeys.length > 0) {
      await deleteObjects(uniqueKeys);
    }
  } catch (err) {
    logger.warn({ err, trip_id }, '[TRIP_R2_DELETE] Failed to delete trip R2 storage files');
  }

  await prisma.trip.delete({ where: { trip_id } });
  const cache = getInviteCache();
  await cache.delete(trip.invite_code);

  logger.info({ trip_id, deleted_by: user.user_id }, 'Trip and associated R2 storage images deleted successfully');
  return [{ status: 'success', message: 'Trip deleted successfully', trip_id }, null];
}
