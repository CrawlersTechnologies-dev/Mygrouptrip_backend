import { FastifyRequest } from 'fastify';
import { prisma } from '../database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { AuthenticatedUser, requireUser } from '../../middleware/auth.js';
import {
  PlatformRole,
  TripRole,
  PlatformPermission,
  TripPermission,
  PLATFORM_ROLE_PERMISSIONS,
  TRIP_ROLE_PERMISSIONS,
} from './rbac.types.js';
import { isAdminRole, hasFullAdminAccess } from '../../utils/roles.js';

// -----------------------------------------------------------------------------
// Role Normalization (Backward-Safe for existing database strings)
// -----------------------------------------------------------------------------

export function normalizePlatformRole(raw?: string | null): PlatformRole {
  if (!raw) return 'USER';
  return isAdminRole(raw) ? 'ADMIN' : 'USER';
}

export function normalizeTripRole(raw?: string | null): TripRole {
  if (!raw) return 'MEMBER';
  const lower = raw.trim().toLowerCase().replace(/[-_\s]+/g, '_');
  if (lower === 'leader' || lower === 'organizer' || lower === 'host') {
    return 'ORGANIZER';
  }
  if (lower === 'co_organizer' || lower === 'co_leader' || lower === 'coorganizer' || lower === 'cohost') {
    return 'CO_ORGANIZER';
  }
  if (lower === 'driver' || lower === 'lead_driver') {
    return 'DRIVER';
  }
  return 'MEMBER';
}

// -----------------------------------------------------------------------------
// Permission Checking Helpers
// -----------------------------------------------------------------------------

export function hasPlatformPermission(user: AuthenticatedUser, permission: PlatformPermission): boolean {
  const platformRole = normalizePlatformRole(user.role);
  const permissions = PLATFORM_ROLE_PERMISSIONS[platformRole] || [];
  return permissions.includes(permission);
}

export function hasTripPermission(tripRole: TripRole, permission: TripPermission): boolean {
  const permissions = TRIP_ROLE_PERMISSIONS[tripRole] || [];
  return permissions.includes(permission);
}

// -----------------------------------------------------------------------------
// Request-Level Authorization Guards
// -----------------------------------------------------------------------------

export function requirePlatformRole(
  request: FastifyRequest,
  allowedRoles: PlatformRole[],
): AuthenticatedUser {
  const user = requireUser(request);
  const role = normalizePlatformRole(user.role);
  if (!allowedRoles.includes(role)) {
    throw httpError(403, `Access denied. Requires one of platform roles: ${allowedRoles.join(', ')}`);
  }
  return user;
}

export function requirePlatformPermission(
  request: FastifyRequest,
  permission: PlatformPermission,
): AuthenticatedUser {
  const user = requireUser(request);
  if (!hasPlatformPermission(user, permission)) {
    throw httpError(403, `Access denied. Requires platform permission: ${permission}`);
  }
  return user;
}

export async function requireTripAccess(
  trip_id: string,
  user_id: string,
): Promise<{ trip: any; member: any; tripRole: TripRole }> {
  const trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) throw httpError(404, 'Trip not found');

  const member = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id, user_id } },
  });

  const isLeader = trip.leader_id === user_id;
  const isApproved = member && (member.request_status === 'approved' || !member.request_status);

  if (!isLeader && !isApproved) {
    throw httpError(403, 'Access denied. You are not an approved member of this trip.');
  }

  const tripRole: TripRole = isLeader
    ? 'ORGANIZER'
    : normalizeTripRole(member?.role);

  return { trip, member, tripRole };
}

export async function requireTripRole(
  trip_id: string,
  user: AuthenticatedUser,
  allowedRoles: TripRole[],
): Promise<{ trip: any; member: any; tripRole: TripRole }> {
  const isPlatformAdmin = hasFullAdminAccess(user);
  const { trip, member, tripRole } = await requireTripAccess(trip_id, user.user_id);

  if (!isPlatformAdmin && !allowedRoles.includes(tripRole)) {
    throw httpError(403, `Trip action requires one of roles: ${allowedRoles.join(', ')}`);
  }

  return { trip, member, tripRole };
}

export async function requireTripPermission(
  trip_id: string,
  user: AuthenticatedUser,
  permission: TripPermission,
): Promise<{ trip: any; member: any; tripRole: TripRole }> {
  const isPlatformAdmin = hasFullAdminAccess(user);
  const { trip, member, tripRole } = await requireTripAccess(trip_id, user.user_id);

  if (!isPlatformAdmin && !hasTripPermission(tripRole, permission)) {
    throw httpError(403, `Permission denied. Requires trip permission: ${permission}`);
  }

  return { trip, member, tripRole };
}

/**
 * Ensures that an organizer or active business team member (Owner, Admin, Manager, Staff, Finance)
 * cannot book or purchase their own business's commercial tours, departures, or events as a traveler.
 */
export async function assertUserCannotBookOwnBusinessInventory(
  userId: string,
  opts: {
    hostId?: string | null;
    ownerUserId?: string | null;
    resourceType?: 'tour' | 'event' | 'trip' | 'departure' | 'inventory';
  }
): Promise<void> {
  const { hostId, ownerUserId, resourceType = 'inventory' } = opts;

  // 1. Direct ownership check by user_id
  if (ownerUserId && userId === ownerUserId) {
    throw httpError(
      403,
      `You cannot book your own ${resourceType}. Organizers cannot purchase their own business inventory.`
    );
  }

  // 2. If hostId is provided, check if the user is the host owner or an active BusinessMember
  if (hostId) {
    // Check if the host profile belongs to this user
    const hostProfile = await prisma.hostProfile.findUnique({
      where: { host_id: hostId },
      select: { user_id: true },
    });

    if (hostProfile && hostProfile.user_id === userId) {
      throw httpError(
        403,
        `You cannot book your own ${resourceType}. Organizers cannot purchase their own business inventory.`
      );
    }

    // Check active team membership in the business
    const activeMembership = await prisma.businessMember.findFirst({
      where: {
        host_id: hostId,
        user_id: userId,
        status: 'ACTIVE',
      },
    });

    if (activeMembership) {
      throw httpError(
        403,
        `You are an active ${activeMembership.role} of this business and cannot book its ${resourceType} as a traveler.`
      );
    }
  }

  // 3. If only ownerUserId is known (e.g. for events where host_id is user_id), check if that owner has a HostProfile
  if (!hostId && ownerUserId) {
    const ownerHostProfile = await prisma.hostProfile.findUnique({
      where: { user_id: ownerUserId },
      select: { host_id: true },
    });

    if (ownerHostProfile) {
      const activeMembership = await prisma.businessMember.findFirst({
        where: {
          host_id: ownerHostProfile.host_id,
          user_id: userId,
          status: 'ACTIVE',
        },
      });

      if (activeMembership) {
        throw httpError(
          403,
          `You are an active ${activeMembership.role} of the hosting business and cannot book its ${resourceType} as a traveler.`
        );
      }
    }
  }
}

