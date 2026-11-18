import { readPublicTripDetail } from './public-trip-cache.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  TripIn,
  JoinTripIn,
  UpdateDestinationIn,
  UpdateMemberVehicleIn,
  AttendanceIn,
  LocationIn,
  MeetingPointIn,
  TripSettingsIn,
  UpdateRequestStatusIn,
  TripCoverIn,
  AssignTripRoleIn,
  TransferOwnershipIn,
} from './trips.schema.js';
import { authGuard, optionalAuth, requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { hasFullAdminAccess } from '../../utils/roles.js';
import { getInviteCache } from '../../utils/inviteCache.js';
import * as ts from './trips.service.js';

async function verifyMember(trip_id: string, user_id: string): Promise<void> {
  const ok = await ts.verifyMember(trip_id, user_id);
  if (!ok) throw httpError(403, 'Not an approved trip member');
}

function parseServiceErrorStatus(err: string | null | undefined, defaultStatus = 400): number {
  if (!err) return defaultStatus;
  const lower = err.toLowerCase();
  if (lower.includes('not found')) return 404;
  if (
    lower.includes('unauthorized') ||
    lower.includes('only leader') ||
    lower.includes('only the trip leader') ||
    lower.includes('only the leader') ||
    lower.includes('forbidden') ||
    lower.includes('not a member') ||
    lower.includes('your own join request') ||
    lower.includes('blocked')
  ) {
    return 403;
  }
  return defaultStatus;
}

export default async function tripsRoutes(app: FastifyInstance): Promise<void> {
  app.post('', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const data = TripIn.parse(request.body);
    return ts.createTrip(data, requireUser(request));
  });

  app.get('', { preHandler: authGuard }, async (request) => ts.listUserTrips(requireUser(request).user_id));

  // Explore Public Trips
  app.get('/explore', { preHandler: optionalAuth }, async (request: FastifyRequest) => {
    const { search, user_lat, user_lng, city, state, country, location_filter, sort_by, limit, offset } = request.query as {
      search?: string;
      user_lat?: string;
      user_lng?: string;
      city?: string;
      state?: string;
      country?: string;
      location_filter?: string;
      sort_by?: string;
      limit?: string;
      offset?: string;
    };
    return ts.listPublicTrips({
      search,
      user_lat: user_lat ? parseFloat(user_lat) : undefined,
      user_lng: user_lng ? parseFloat(user_lng) : undefined,
      city,
      state,
      country,
      location_filter,
      sort_by,
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
      user_id: request.user?.user_id,
    });
  });

  // Public Trip Summary by ID (Legacy & Internal compatibility)
  app.get('/public/:trip_id', { preHandler: optionalAuth }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const user = request.user;
    const summary = await readPublicTripDetail(['id', trip_id], user?.user_id, () => ts.getPublicTripSummary(trip_id, user?.user_id));
    if (!summary) throw httpError(404, 'Trip not found');
    return summary;
  });

  // Public SEO-Friendly Trip Summary by Operator Slug & Trip Slug (e.g. /api/trips/public/:operator_slug/:trip_slug)
  app.get('/public/:operator_slug/:trip_slug', { preHandler: optionalAuth }, async (request: FastifyRequest) => {
    const { operator_slug, trip_slug } = request.params as { operator_slug: string; trip_slug: string };
    const user = request.user;
    const summary = await readPublicTripDetail(['operator', operator_slug, trip_slug], user?.user_id, () => ts.getPublicTripBySlug(operator_slug, trip_slug, user?.user_id));
    if (!summary) throw httpError(404, 'Trip not found');
    return summary;
  });

  app.get('/validate-invite/:code', { preHandler: optionalAuth }, async (request: FastifyRequest) => {
    const { code } = request.params as { code: string };
    const userId = (request as any).user?.user_id;
    const result = await ts.validateInvite(code, userId);
    if (!result) {
      throw httpError(404, 'Invalid invite code');
    }
    return result;
  });

  app.get('/:trip_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const trip = await ts.getTrip(trip_id);
    if (!trip) throw httpError(404, 'Trip not found');
    const user = requireUser(request);
    const isCommercial = (trip as any).creator_type === 'PROFESSIONAL' || Boolean((trip as any).host_profile_id) || Boolean((trip as any).operator_slug) || Boolean((trip as any).tour_id);
    const isMember = await ts.verifyMember(trip_id, user.user_id);
    const isLeader = trip.leader_id === user.user_id;
    const isAdmin = hasFullAdminAccess(user);
    if (isCommercial) {
      return isMember || isLeader || isAdmin ? trip : { ...trip, invite_code: null };
    }
    if (!isMember && !isLeader && !isAdmin) {
      throw httpError(403, 'Not an approved trip member');
    }
    return trip;
  });

  app.delete('/:trip_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const [result, err] = await ts.deleteTrip(trip_id, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 403), err ?? 'Only the trip leader can delete this trip');
    }
    return result;
  });

  app.post('/join', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const data = JoinTripIn.parse(request.body);
    const [result, err] = await ts.requestToJoinTrip(data.invite_code, requireUser(request), data.vehicle_type);
    if (err || !result) throw httpError(400, err ?? 'Unable to join trip');
    return result;
  });

  app.post('/:trip_id/join-request', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const body = (request.body ?? {}) as { vehicle_type?: string };
    const [result, err] = await ts.requestToJoinTrip(trip_id, requireUser(request), body.vehicle_type);
    if (err || !result) throw httpError(400, err ?? 'Unable to submit join request');
    return result;
  });

  app.delete('/:trip_id/join-request', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const [result, err] = await ts.cancelJoinRequest(trip_id, requireUser(request));
    if (err || !result) throw httpError(parseServiceErrorStatus(err, 400), err ?? 'Unable to cancel join request');
    return result;
  });

  app.get('/:trip_id/requests', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const [result, err] = await ts.getTripRequests(trip_id, requireUser(request));
    if (err || !result) throw httpError(403, err ?? 'Unauthorized');
    return result;
  });

  app.put('/:trip_id/requests/:user_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id, user_id } = request.params as { trip_id: string; user_id: string };
    const data = UpdateRequestStatusIn.parse(request.body);
    const [result, err] = await ts.updateJoinRequestStatus(trip_id, user_id, data.status as 'approved' | 'rejected' | 'waitlisted', requireUser(request));
    if (err || !result) throw httpError(parseServiceErrorStatus(err, 400), err ?? 'Failed to update request');
    return result;
  });

  app.put('/:trip_id/settings', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const data = TripSettingsIn.parse(request.body);
    const [result, err] = await ts.updateTripSettings(trip_id, data, requireUser(request));
    if (err || !result) throw httpError(400, err ?? 'Failed to update settings');
    return result;
  });

  app.post('/:trip_id/cover', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const user = requireUser(request);

    let coverData: string | Buffer | null = null;
    let filenameOrMime = 'cover.jpg';

    if (request.isMultipart()) {
      const parts = (request as unknown as {
        parts: () => AsyncIterable<{ type: string; fieldname: string; filename?: string; mimetype?: string; toBuffer: () => Promise<Buffer>; value?: unknown }>;
      }).parts();
      for await (const part of parts) {
        if (part.type === 'file') {
          filenameOrMime = part.filename || part.mimetype || filenameOrMime;
          coverData = await part.toBuffer();
        } else if (part.fieldname === 'cover_url') {
          coverData = String(part.value ?? '');
        }
      }
    } else if (request.body) {
      const parsed = TripCoverIn.parse(request.body);
      coverData = parsed.cover_url ?? null;
    }

    if (!coverData) throw httpError(400, 'Cover image file or cover_url is required');

    const [result, err] = await ts.uploadTripCover(trip_id, coverData, filenameOrMime, user);
    if (err || !result) throw httpError(400, err ?? 'Failed to upload trip cover');
    return result;
  });

  app.post('/:trip_id/regenerate-invite', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const [result, err] = await ts.regenerateInviteCode(trip_id, requireUser(request));
    if (err || !result) throw httpError(400, err ?? 'Failed to regenerate invite code');
    return result;
  });

  app.post('/:trip_id/start', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const [result, err] = await ts.startTrip(trip_id, requireUser(request));
    if (err || !result) throw httpError(403, err ?? 'Only leader can start the trip');
    return result;
  });

  app.get('/:trip_id/members', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    return ts.getTripMembers(trip_id);
  });

  app.post('/:trip_id/location', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const user = requireUser(request);
    await verifyMember(trip_id, user.user_id);
    const data = LocationIn.parse(request.body);
    return ts.postLocation(trip_id, data, user.user_id);
  });

  app.get('/:trip_id/dashboard', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    return ts.tripDashboard(trip_id);
  });

  app.get('/:trip_id/distance-analysis', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    return ts.distanceAnalysis(trip_id);
  });

  app.get('/:trip_id/regroup-suggestions', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    return ts.regroupSuggestions(trip_id);
  });

  app.post('/:trip_id/meeting-points', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const data = MeetingPointIn.parse(request.body);
    const [result, err] = await ts.addMeetingPoint(trip_id, data, requireUser(request));
    if (err || !result) {
      const status = err && err.toLowerCase().includes('not found') ? 404 : 403;
      throw httpError(status, err ?? 'Only leader can add meeting points');
    }
    return result;
  });

  app.get('/:trip_id/meeting-points', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    return ts.listMeetingPoints(trip_id);
  });

  app.put('/:trip_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const data = TripIn.parse(request.body);
    const [result, err] = await ts.updateTrip(trip_id, data, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 400), err ?? 'Unable to update trip');
    }
    return result;
  });

  app.patch('/:trip_id/destination', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const data = UpdateDestinationIn.parse(request.body);
    const [result, err] = await ts.updateDestination(trip_id, data, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 400), err ?? 'Nothing to update');
    }
    return result;
  });

  app.patch('/:trip_id/my-vehicle', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const user = requireUser(request);
    await verifyMember(trip_id, user.user_id);
    const data = UpdateMemberVehicleIn.parse(request.body);
    return ts.updateVehicle(trip_id, user.user_id, data.vehicle_type);
  });

  app.post('/:trip_id/complete', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const [result, err] = await ts.completeTrip(trip_id, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 403), err ?? 'Only the leader can complete the trip');
    }
    return result;
  });

  app.post('/:trip_id/cancel', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const [result, err] = await ts.cancelTrip(trip_id, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 403), err ?? 'Only the leader can cancel the trip');
    }
    return result;
  });

  app.post('/:trip_id/reopen', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const [result, err] = await ts.reopenTrip(trip_id, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 403), err ?? 'Only the leader can reopen the trip');
    }
    return result;
  });

  app.post('/:trip_id/attendance', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const data = AttendanceIn.parse(request.body);
    const [result, err] = await ts.setAttendance(trip_id, data.going, requireUser(request));
    if (err || !result) throw httpError(403, err ?? 'Not a member');
    return result;
  });

  app.delete('/:trip_id/members/:member_user_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id, member_user_id } = request.params as { trip_id: string; member_user_id: string };
    const [result, err] = await ts.removeMember(trip_id, member_user_id, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 403), err ?? 'Only the trip leader can remove members');
    }
    return result;
  });

  app.post('/:trip_id/leave', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const [result, err] = await ts.leaveTrip(trip_id, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 400), err ?? 'Not a member');
    }
    return result;
  });

  app.get('/:trip_id/recap', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    const [result, err] = await ts.tripRecap(trip_id);
    if (err || !result) throw httpError(404, err ?? 'Trip not found');
    return result;
  });

  app.get('/:trip_id/timeline', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    return ts.listTripEvents(trip_id, 500);
  });

  app.get('/:trip_id/notifications', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    return ts.listTripEvents(trip_id, 20);
  });

  app.put('/:trip_id/members/:member_user_id/role', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id, member_user_id } = request.params as { trip_id: string; member_user_id: string };
    const data = AssignTripRoleIn.parse(request.body);
    const [result, err] = await ts.assignTripRole(trip_id, member_user_id, data.role, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 403), err ?? 'Failed to assign role');
    }
    return result;
  });

  app.put('/:trip_id/transfer-ownership', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const data = TransferOwnershipIn.parse(request.body);
    const [result, err] = await ts.transferTripOwnership(trip_id, data.new_leader_id, requireUser(request));
    if (err || !result) {
      throw httpError(parseServiceErrorStatus(err, 403), err ?? 'Failed to transfer ownership');
    }
    return result;
  });

  // Trip Departures (Commercial Batches)
  app.get('/:trip_id/departures', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const user = requireUser(request);
    const { AgencyBookingService } = await import('../agency/agency-booking.service.js');
    return AgencyBookingService.getAgencyDepartures(user.user_id, trip_id);
  });

  app.post('/:trip_id/departures', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const user = requireUser(request);
    const { AgencyBookingService } = await import('../agency/agency-booking.service.js');
    return AgencyBookingService.createTripDeparture(user.user_id, trip_id, request.body);
  });
}

