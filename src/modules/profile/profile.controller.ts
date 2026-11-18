import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { ProfileUpdateIn, ThemeIn, HiddenFeaturesIn, UserLocationIn } from './profile.schema.js';
import * as service from './profile.service.js';
import * as repo from './profile.repository.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { Msg91Service } from '../../services/msg91.service.js';
import { cleanupReplacedAvatar } from './avatarStorage.js';

const MAX_HIDDEN_FEATURES = 50;
const PHONE_TAKEN_MESSAGE = 'This mobile number is already linked to another account.';
const MAX_ID_LEN = 64;

export async function updateProfileHandler(request: FastifyRequest) {
  const user = requireUser(request);
  const data = ProfileUpdateIn.parse(request.body);

  const existingUser = await repo.findUserById(user.user_id);
  let rawHf: Record<string, unknown> = (existingUser?.hidden_features as Record<string, unknown>) || {};
  if (Array.isArray(rawHf)) {
    rawHf = { hidden: rawHf };
  } else if (typeof rawHf !== 'object' || rawHf === null) {
    rawHf = {};
  }

  if (data.bio !== undefined) rawHf.bio = data.bio ?? '';
  if (data.location !== undefined) rawHf.location = data.location ?? '';
  if (data.travel_style !== undefined) {
    rawHf.travel_style = Array.isArray(data.travel_style) ? data.travel_style : [data.travel_style];
  }

  const update: Record<string, unknown> = {
    hidden_features: rawHf,
  };

  if (data.name !== undefined && data.name !== null) update.name = data.name;
  if (data.theme !== undefined && data.theme !== null) update.theme = data.theme;
  if (data.phone !== undefined) {
    const rawPhone = (data.phone ?? '').trim();
    // User.phone is @unique, so '' must be stored as NULL or only one account could ever have "no phone".
    const nextPhone = rawPhone ? Msg91Service.normalizePhone(rawPhone).e164Phone : null;

    if (nextPhone !== (existingUser?.phone ?? null)) {
      if (nextPhone) {
        const owner = await prisma.user.findFirst({
          where: { phone: nextPhone, user_id: { not: user.user_id } },
          select: { user_id: true },
        });
        if (owner) throw httpError(409, PHONE_TAKEN_MESSAGE);
      }
      update.phone = nextPhone;
      update.phone_verified_at = null;
    }
  }
  if (data.picture !== undefined && data.picture !== null) {
    update.picture = data.picture;
    if (typeof update.picture === 'string' && update.picture.startsWith('data:')) {
      update.picture = await service.processAvatarUpload(user.user_id, update.picture, request.log);
    }
  }

  if (data.gender !== undefined) update.gender = data.gender;
  if (data.date_of_birth !== undefined) {
    if (data.date_of_birth) {
      const parsedDate = new Date(data.date_of_birth);
      update.date_of_birth = isNaN(parsedDate.getTime()) ? null : parsedDate;
    } else {
      update.date_of_birth = null;
    }
  }

  if (data.location) {
    const parts = data.location.split(',').map((p) => p.trim());
    if (parts.length >= 1) update.city = parts[0];
    if (parts.length >= 2) update.country = parts[parts.length - 1];
  }

  try {
    await repo.updateUser(user.user_id, update);
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2002') throw httpError(409, PHONE_TAKEN_MESSAGE);
    throw err;
  }

  if (typeof update.picture === 'string' && update.picture !== (existingUser?.picture ?? '')) {
    await cleanupReplacedAvatar(user.user_id, existingUser?.picture, update.picture);
  }

  // If user is a host, sync bio to hostProfile as well
  if (data.bio !== undefined) {
    try {
      await prisma.hostProfile.updateMany({
        where: { user_id: user.user_id },
        data: { bio: data.bio ?? '' },
      });
    } catch {
      // ignore host profile sync error
    }
  }

  const fresh = await repo.findUserById(user.user_id);
  const hostProfile = await prisma.hostProfile.findFirst({ where: { user_id: user.user_id } });
  return fresh ? service.stripUser(fresh as unknown as Record<string, unknown>, hostProfile as unknown as Record<string, unknown>) : null;
}

export async function updateThemeHandler(request: FastifyRequest) {
  const user = requireUser(request);
  const data = ThemeIn.parse(request.body);
  if (!['light', 'dark', 'system'].includes(data.theme)) throw httpError(400, 'Invalid theme');
  await repo.updateUser(user.user_id, { theme: data.theme });
  return { ok: true, theme: data.theme };
}

export async function updateHiddenFeaturesHandler(request: FastifyRequest) {
  const user = requireUser(request);
  const data = HiddenFeaturesIn.parse(request.body);
  const ids = (data.hidden_features || []).filter(Boolean).map((f) => String(f).slice(0, MAX_ID_LEN));
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const f of ids) {
    if (!seen.has(f)) {
      seen.add(f);
      deduped.push(f);
    }
  }
  const capped = deduped.slice(0, MAX_HIDDEN_FEATURES);

  const existingUser = await repo.findUserById(user.user_id);
  let rawHf: Record<string, unknown> = (existingUser?.hidden_features as Record<string, unknown>) || {};
  if (Array.isArray(rawHf)) {
    rawHf = { hidden: rawHf };
  } else if (typeof rawHf !== 'object' || rawHf === null) {
    rawHf = {};
  }
  rawHf.hidden = capped;

  await repo.updateUser(user.user_id, { hidden_features: rawHf });
  return { ok: true, hidden_features: capped };
}

export async function updateLocationHandler(request: FastifyRequest) {
  const user = requireUser(request);
  const data = UserLocationIn.parse(request.body);
  const updateData: Record<string, unknown> = {
    location_updated_at: new Date(),
  };
  if (data.country !== undefined) updateData.country = data.country;
  if (data.state !== undefined) updateData.state = data.state;
  if (data.district !== undefined) updateData.district = data.district;
  if (data.city !== undefined) updateData.city = data.city;
  if (data.latitude !== undefined) updateData.latitude = data.latitude;
  if (data.longitude !== undefined) updateData.longitude = data.longitude;
  if (data.timezone !== undefined) updateData.timezone = data.timezone;
  if (data.manual_location !== undefined) updateData.manual_location = data.manual_location;
  if (data.share_location !== undefined) updateData.share_location = data.share_location;
  if (data.allow_nearby_recommendations !== undefined) updateData.allow_nearby_recommendations = data.allow_nearby_recommendations;

  await repo.updateUser(user.user_id, updateData);
  const fresh = await repo.findUserById(user.user_id);
  return fresh ? service.stripUser(fresh as unknown as Record<string, unknown>) : null;
}

export async function getLocationHandler(request: FastifyRequest) {
  const user = requireUser(request);
  const u = await repo.findUserById(user.user_id);
  if (!u) throw httpError(404, 'User not found');
  return {
    city: u.city || '',
    state: u.state || '',
    district: u.district || '',
    country: u.country || '',
    latitude: u.latitude,
    longitude: u.longitude,
    timezone: u.timezone || 'Asia/Kolkata',
    manual_location: u.manual_location ?? false,
    share_location: u.share_location ?? true,
    allow_nearby_recommendations: u.allow_nearby_recommendations ?? true,
    location_updated_at: u.location_updated_at,
  };
}
