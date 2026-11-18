import { prisma } from '../../../shared/database/prisma.client.js';
import { hasFullAdminAccess } from '../../../utils/roles.js';
import { addTripActivity } from '../../../services/tripActivityService.js';
import type { AuthenticatedUser } from '../../../middleware/auth.js';
import type { TripSettingsInput } from '../trips.types.js';
import { tripToApi, type Res } from '../utils/tripMapper.js';
import { getTripInventorySnapshot, evaluateTripBookingStatus } from './tripBooking.service.js';

export async function updateTripSettings(
  trip_id: string,
  settings: TripSettingsInput,
  user: AuthenticatedUser
): Promise<Res<Record<string, unknown>>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } }).catch(() => null);
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } }).catch(() => null);
  }
  if (!trip) return [null, 'Trip not found'];

  const canonicalTripId = trip.trip_id;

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
    return [null, 'Only leader or agency owner can update trip settings'];
  }

  if (settings.joining_open === true) {
    const bookingEval = evaluateTripBookingStatus(trip);
    if (bookingEval.booking_status === 'CLOSED' && bookingEval.booking_close_reason !== 'AGENCY_CLOSED') {
      return [null, `Cannot open bookings: ${bookingEval.booking_close_label}`];
    }
  }

  const updated = await prisma.trip.update({
    where: { trip_id: canonicalTripId },
    data: {
      visibility: settings.visibility ?? trip.visibility,
      join_mode: settings.join_mode ?? trip.join_mode,
      max_members: settings.max_members !== undefined ? settings.max_members : trip.max_members,
      joining_open: settings.joining_open !== undefined ? settings.joining_open : trip.joining_open,
      waitlist_enabled: settings.waitlist_enabled !== undefined ? settings.waitlist_enabled : trip.waitlist_enabled,
      invite_link_enabled: settings.invite_link_enabled !== undefined ? settings.invite_link_enabled : trip.invite_link_enabled,
      trip_code_enabled: settings.trip_code_enabled !== undefined ? settings.trip_code_enabled : trip.trip_code_enabled,
      disabled_features: settings.disabled_features !== undefined ? settings.disabled_features : trip.disabled_features,
    },
  });

  await addTripActivity(canonicalTripId, 'trip_settings_updated', `${user.name} updated trip access settings`, user.user_id);

  // Broadcast BOOKING_STATUS_CHANGED with complete inventory snapshot
  try {
    const snapshot = await getTripInventorySnapshot(canonicalTripId);
    if (snapshot) {
      const { publishWsEvent } = await import('../../../websocket/redisPubSub.js');
      await publishWsEvent('trip_inventory', canonicalTripId, {
        type: 'BOOKING_STATUS_CHANGED',
        ...snapshot,
      }).catch(() => { });
    }
  } catch {
    /* ignore */
  }

  return [tripToApi(updated), null];
}
