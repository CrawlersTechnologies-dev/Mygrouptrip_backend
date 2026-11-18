import { prisma } from '../../../shared/database/prisma.client.js';
import { haversineKm } from '../../../utils/geo.js';
import { addTripActivity } from '../../../services/tripActivityService.js';
import { addNotification } from '../../notifications/notifications.service.js';
import { trackManager, chatManager } from '../../../websocket/manager.js';
import type { AuthenticatedUser } from '../../../middleware/auth.js';
import { normalizeTripRole } from '../../../shared/auth/rbac.service.js';
import { tripToApi, memberToApi, latestLocationsByUser, type Res } from '../utils/tripMapper.js';
import { evaluateTripBookingStatus, getTripInventorySnapshot } from './tripBooking.service.js';
import { hasFullAdminAccess } from '../../../utils/roles.js';

export async function getTripMembers(trip_id: string): Promise<Array<Record<string, unknown>>> {
  let dbTripId = trip_id;
  const direct = await prisma.trip.findUnique({ where: { trip_id }, select: { trip_id: true } }).catch(() => null);
  if (direct) {
    dbTripId = direct.trip_id;
  } else {
    const bySlug = await prisma.trip.findFirst({ where: { slug: trip_id }, select: { trip_id: true } }).catch(() => null);
    if (bySlug) dbTripId = bySlug.trip_id;
  }

  const [members, trip] = await Promise.all([
    prisma.tripMember.findMany({ where: { trip_id: dbTripId, request_status: 'approved' } }),
    prisma.trip.findUnique({ where: { trip_id: dbTripId } }),
  ]);
  if (!trip || members.length === 0) return [];
  const member_user_ids = members.map((m) => m.user_id);
  const active_user_ids = members.filter((m) => m.status !== 'not_going').map((m) => m.user_id);
  const [users, latest] = await Promise.all([
    prisma.user.findMany({
      where: { user_id: { in: member_user_ids } },
      select: { user_id: true, email: true, phone: true, picture: true, name: true },
    }),
    latestLocationsByUser(dbTripId, active_user_ids),
  ]);
  const userMap = new Map(users.map((u) => [u.user_id, u]));
  const now = Date.now();

  const out: Array<Record<string, unknown>> = [];
  for (const m of members) {
    const user = userMap.get(m.user_id);
    const base = {
      ...memberToApi(m),
      email: user?.email ?? null,
      phone: user?.phone ?? null,
      picture: (user?.picture && user.picture.trim().length > 0) ? user.picture : m.picture,
      name: user?.name || m.name,
    };
    if (m.status === 'not_going') {
      out.push({ ...base, location: null, distance_remaining: null, progress_pct: 0, eta_minutes: null });
      continue;
    }
    const loc = latest[m.user_id];
    if (!loc) {
      out.push({ ...base, location: null, distance_remaining: null, progress_pct: 0, eta_minutes: null });
      continue;
    }
    const dist = haversineKm(loc.lat as number, loc.lng as number, trip.dest_lat, trip.dest_lng);
    const total = haversineKm(trip.start_lat, trip.start_lng, trip.dest_lat, trip.dest_lng);
    const progress_pct = Math.round(Math.max(0, Math.min(100, (1 - dist / Math.max(total, 0.001)) * 100)) * 10) / 10;
    const speed = (loc.speed as number) ?? 0;
    const eta_minutes = speed > 5 ? Math.round((dist / Math.max(speed, 1)) * 60) : null;

    let status = m.status;
    const lastTs = new Date(String(loc.ts));
    const ageMin = (now - lastTs.getTime()) / 60000;
    if (ageMin > 15 && status !== 'arrived') status = 'delayed';
    if (dist < 1.0) status = 'arrived';

    out.push({
      ...base,
      status,
      location: loc,
      distance_remaining: Math.round(dist * 100) / 100,
      progress_pct,
      eta_minutes,
    });
  }
  return out;
}

export async function removeMember(
  trip_id: string,
  member_user_id: string,
  user: AuthenticatedUser,
): Promise<Res<{ ok: true }>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } });
  }
  if (!trip) return [null, 'Trip not found'];

  const canonicalTripId = trip.trip_id;
  if (trip.leader_id !== user.user_id) return [null, 'Only the trip leader can remove members'];
  if (member_user_id === trip.leader_id) return [null, 'Leader cannot remove themselves. Delete the trip instead.'];
  const target = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: member_user_id } },
  });
  if (!target || target.request_status === 'rejected') return [null, 'Member not found in this trip'];
  // Keep the row as 'rejected' so the removal is remembered and an auto-join invite cannot re-admit them.
  await prisma.$transaction([
    prisma.tripMember.update({
      where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: member_user_id } },
      data: { request_status: 'rejected' },
    }),
    prisma.location.deleteMany({ where: { trip_id: canonicalTripId, user_id: member_user_id } }),
  ]);
  await addTripActivity(canonicalTripId, 'member_removed', `${user.name} removed ${target.name} from the trip`, user.user_id);
  await addNotification(
    member_user_id,
    canonicalTripId,
    'removed_from_trip',
    `You were removed from "${trip.name}" by ${user.name}`,
  );
  await trackManager.broadcast(canonicalTripId, {
    type: 'member_removed',
    data: { trip_id: canonicalTripId, user_id: member_user_id },
  });
  await chatManager.broadcast(canonicalTripId, {
    type: 'member_removed',
    data: { trip_id: canonicalTripId, user_id: member_user_id },
  });
  return [{ ok: true }, null];
}

export async function leaveTrip(trip_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } });
  }
  if (!trip) return [null, 'Trip not found'];
  const canonicalTripId = trip.trip_id;

  if (trip.leader_id === user.user_id) return [null, 'Leaders cannot leave their own trip. Cancel or complete it instead.'];
  const member = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: user.user_id } },
  });
  // A rejected row records a removal/decline; deleting it would let an auto-join invite re-admit the user.
  if (!member || member.request_status === 'rejected') return [null, 'You are not a member of this trip'];
  if (member.request_status === 'pending' || member.request_status === 'waitlisted') {
    return cancelJoinRequest(canonicalTripId, user);
  }
  await prisma.$transaction([
    prisma.tripMember.delete({ where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: user.user_id } } }),
    prisma.location.deleteMany({ where: { trip_id: canonicalTripId, user_id: user.user_id } }),
  ]);
  await addTripActivity(canonicalTripId, 'member_left', `${user.name} left the trip`, user.user_id);
  await addNotification(trip.leader_id, canonicalTripId, 'member_left', `${user.name} left "${trip.name}"`);
  const leftEvent = { type: 'member_left', data: { trip_id: canonicalTripId, user_id: user.user_id } };
  await trackManager.broadcast(canonicalTripId, leftEvent);
  await chatManager.broadcast(canonicalTripId, leftEvent);
  return [{ ok: true }, null];
}

export async function cancelJoinRequest(trip_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } });
  }
  if (!trip) return [null, 'Trip not found'];
  const canonicalTripId = trip.trip_id;

  const removed = await prisma.tripMember.deleteMany({
    where: {
      trip_id: canonicalTripId,
      user_id: user.user_id,
      request_status: { in: ['pending', 'waitlisted'] },
    },
  });
  if (removed.count === 0) return [null, 'You have no pending join request for this trip'];

  await addNotification(
    trip.leader_id,
    canonicalTripId,
    'join_request_cancelled',
    `${user.name} cancelled their request to join "${trip.name}"`,
  );
  return [{ ok: true }, null];
}

async function lockTripRow(tx: any, tripId: string): Promise<void> {
  if (typeof tx.$queryRaw === 'function') {
    await tx.$queryRaw`SELECT trip_id FROM trips WHERE trip_id = ${tripId} FOR UPDATE`;
  }
}

async function canManageJoinRequests(trip: { trip_id: string; leader_id: string }, user: AuthenticatedUser): Promise<boolean> {
  if (trip.leader_id === user.user_id || hasFullAdminAccess(user)) return true;
  const callerMember = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: trip.trip_id, user_id: user.user_id } },
  });
  if (!callerMember || callerMember.request_status !== 'approved') return false;
  const callerTripRole = normalizeTripRole(callerMember.role);
  return callerTripRole === 'ORGANIZER' || callerTripRole === 'CO_ORGANIZER';
}

export async function verifyMember(trip_id: string, user_id: string): Promise<boolean> {
  const directMember = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id, user_id } },
  }).catch(() => null);
  if (directMember && (directMember.request_status === 'approved' || !directMember.request_status)) {
    return true;
  }

  const directTrip = await prisma.trip.findUnique({
    where: { trip_id },
    select: { trip_id: true, leader_id: true },
  }).catch(() => null);

  let actualTrip = directTrip;
  if (!actualTrip) {
    actualTrip = await prisma.trip.findFirst({
      where: { slug: trip_id },
      select: { trip_id: true, leader_id: true },
    }).catch(() => null);
  }

  if (!actualTrip) {
    const tour = await prisma.tour.findFirst({
      where: {
        OR: [
          { tour_id: trip_id },
          { slug: trip_id },
        ],
      },
      include: { host: true },
    });
    if (tour && tour.host?.user_id === user_id) return true;
    return false;
  }

  if (actualTrip.leader_id === user_id) return true;

  const m = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: actualTrip.trip_id, user_id } },
  });
  return Boolean(m && (m.request_status === 'approved' || !m.request_status));
}

export async function requestToJoinTrip(
  trip_id_or_code: string,
  user: AuthenticatedUser,
  vehicle_type: string | undefined
): Promise<Res<Record<string, unknown>>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id: trip_id_or_code } });
  let matchedByInviteCode = false;
  if (!trip) {
    trip = await prisma.trip.findUnique({ where: { invite_code: trip_id_or_code.toUpperCase() } });
    matchedByInviteCode = Boolean(trip);
  }
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id_or_code } }).catch(() => null);
  }

  if (!trip) return [null, 'Trip not found'];

  // A trip id/slug is guessable; only the invite code may auto-admit someone into a private trip.
  const requiresApproval =
    trip.join_mode === 'approval' || (trip.visibility !== 'public' && !matchedByInviteCode);

  const bookingEval = evaluateTripBookingStatus(trip);
  if (bookingEval.booking_status === 'CLOSED' && trip.leader_id !== user.user_id) {
    return [null, bookingEval.booking_close_label || 'Bookings are currently closed for this departure'];
  }

  const existing = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: trip.trip_id, user_id: user.user_id } },
  });

  if (existing) {
    if (existing.request_status === 'approved') {
      return [{ ...tripToApi(trip), request_status: 'approved' }, null];
    }
    if (existing.request_status === 'pending') {
      return [null, 'Your request to join is pending trip leader approval'];
    }
    if (existing.request_status === 'waitlisted') {
      return [null, 'Your request to join is pending trip leader approval'];
    }
    if (existing.request_status === 'rejected') {
      // Rejected or removed by the leader: auto-join must not let them straight back in.
      const targetStatus = trip.leader_id === user.user_id ? 'approved' : 'pending';
      const updated = await prisma.tripMember.update({
        where: { trip_id_user_id: { trip_id: trip.trip_id, user_id: user.user_id } },
        data: {
          request_status: targetStatus,
          vehicle_type: vehicle_type ?? existing.vehicle_type,
          requested_at: new Date(),
        },
      });
      if (targetStatus === 'approved') {
        return [{ ...tripToApi(trip), request_status: 'approved' }, null];
      }
      await addNotification(
        trip.leader_id,
        trip.trip_id,
        'join_request',
        `${user.name} requested to join "${trip.name}" again`
      );
      return [{ ...tripToApi(trip), request_status: 'pending', member: memberToApi(updated), message: 'Your request to join has been re-submitted for approval' }, null];
    }
  }

  const txResult = await prisma.$transaction(async (tx) => {
    await lockTripRow(tx, trip.trip_id);
    const approvedCount = await tx.tripMember.count({
      where: { trip_id: trip.trip_id, request_status: 'approved' },
    });

    const isFull = trip.max_members != null && approvedCount >= trip.max_members;

    let targetStatus = 'approved';
    if (isFull) {
      if (trip.waitlist_enabled) {
        targetStatus = 'waitlisted';
      } else {
        throw new Error('TRIP_FULL');
      }
    } else {
      if (requiresApproval && trip.leader_id !== user.user_id) {
        targetStatus = 'pending';
      } else {
        targetStatus = 'approved';
      }
    }

    const created = await tx.tripMember.create({
      data: {
        trip_id: trip.trip_id,
        user_id: user.user_id,
        name: user.name,
        picture: user.picture ?? '',
        role: 'member',
        status: 'active',
        request_status: targetStatus,
        vehicle_type: vehicle_type ?? 'Car',
        joined_at: new Date(),
        requested_at: new Date(),
      },
    });

    return { created, targetStatus };
  }).catch((err) => {
    if (err?.message === 'TRIP_FULL') return { created: null, targetStatus: 'FULL' };
    if (err?.code === 'P2002') return { created: null, targetStatus: 'DUPLICATE' };
    throw err;
  });

  if (txResult.targetStatus === 'DUPLICATE') {
    return [null, 'You have already requested to join this trip'];
  }
  if (txResult.targetStatus === 'FULL' || !txResult.created) {
    return [null, 'Trip has reached maximum capacity'];
  }

  const newMember = txResult.created;
  const targetStatus = txResult.targetStatus;

  if (targetStatus === 'approved') {
    await addTripActivity(
      trip.trip_id,
      'member_joined',
      `${user.name} joined the trip`,
      user.user_id
    );
    if (trip.leader_id !== user.user_id) {
      await addNotification(
        trip.leader_id,
        trip.trip_id,
        'member_joined',
        `${user.name} joined "${trip.name}"`
      );
    }

    // Broadcast BOOKING_CONFIRMED post-commit with full inventory snapshot
    try {
      const snapshot = await getTripInventorySnapshot(trip.trip_id);
      if (snapshot) {
        const { publishWsEvent } = await import('../../../websocket/redisPubSub.js');
        await publishWsEvent('trip_inventory', trip.trip_id, {
          type: 'BOOKING_CONFIRMED',
          bookingId: `bk_${user.user_id}`,
          quantity: 1,
          ...snapshot,
        }).catch(() => { });
      }
    } catch {
      /* ignore */
    }
  } else if (targetStatus === 'pending') {
    await addNotification(
      trip.leader_id,
      trip.trip_id,
      'join_request',
      `${user.name} requested to join "${trip.name}"`
    );
  } else if (targetStatus === 'waitlisted') {
    await addNotification(
      trip.leader_id,
      trip.trip_id,
      'waitlist_join',
      `${user.name} joined the waitlist for "${trip.name}"`
    );
  }

  return [
    {
      ...tripToApi(trip),
      request_status: targetStatus,
      member: memberToApi(newMember),
    },
    null,
  ];
}

export async function getTripRequests(
  trip_id: string,
  user: AuthenticatedUser
): Promise<Res<Array<Record<string, unknown>>>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } }).catch(() => null);
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } }).catch(() => null);
  }
  if (!trip) return [null, 'Trip not found'];

  const canonicalTripId = trip.trip_id;

  if (!(await canManageJoinRequests(trip, user))) {
    return [null, 'Only the trip leader or co-host can view join requests'];
  }

  const requests = await prisma.tripMember.findMany({
    where: {
      trip_id: canonicalTripId,
      ...(trip.leader_id ? { user_id: { not: trip.leader_id } } : {}),
      role: { notIn: ['leader', 'LEADER', 'organizer', 'ORGANIZER'] },
      request_status: { in: ['pending', 'waitlisted', 'rejected', 'approved'] },
    },
    orderBy: { requested_at: 'asc' },
  });

  return [requests.map(memberToApi), null];
}

export async function updateJoinRequestStatus(
  trip_id: string,
  target_user_id: string,
  new_status: 'approved' | 'rejected' | 'waitlisted' | 'pending',
  user: AuthenticatedUser
): Promise<Res<Record<string, unknown>>> {
  let trip = await prisma.trip.findUnique({ where: { trip_id } }).catch(() => null);
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } }).catch(() => null);
  }
  if (!trip) return [null, 'Trip not found'];

  const canonicalTripId = trip.trip_id;
  if (!(await canManageJoinRequests(trip, user))) {
    return [null, 'Only the trip leader or co-host can manage join requests'];
  }

  if (target_user_id === user.user_id) {
    return [null, 'You cannot approve or reject your own join request'];
  }

  const member = await prisma.tripMember.findUnique({
    where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: target_user_id } },
  });

  if (!member) return [null, 'Join request not found'];

  if (target_user_id === trip.leader_id || member.role === 'leader' || member.role === 'ORGANIZER') {
    return [null, 'Cannot modify organizer membership status'];
  }

  const callerIsLeaderOrAdmin = trip.leader_id === user.user_id || hasFullAdminAccess(user);
  if (!callerIsLeaderOrAdmin && member.request_status === 'approved' && new_status !== 'approved') {
    return [null, 'Only the trip leader can remove approved members'];
  }

  if (new_status === 'approved' && member.request_status !== 'approved') {
    const bookingEval = evaluateTripBookingStatus(trip);
    if (bookingEval.booking_status === 'CLOSED') {
      return [null, `Cannot approve request: ${bookingEval.booking_close_label || 'joining is closed for this trip'}`];
    }
  }

  type TxOutcome =
    | { kind: 'unchanged'; member: typeof member }
    | { kind: 'updated'; member: typeof member; previous: string | null }
    | { kind: 'full' }
    | { kind: 'missing' };

  const outcome: TxOutcome = await prisma.$transaction(async (tx) => {
    await lockTripRow(tx, canonicalTripId);
    const current = await tx.tripMember.findUnique({
      where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: target_user_id } },
    });
    if (!current) return { kind: 'missing' } as const;
    const previousStatus = current.request_status;
    if (previousStatus === new_status) return { kind: 'unchanged', member: current } as const;

    if (new_status === 'approved') {
      const locked = await tx.trip.findUnique({
        where: { trip_id: canonicalTripId },
        select: { max_members: true },
      });
      const maxMembers = locked?.max_members ?? null;
      if (maxMembers != null) {
        const approvedCount = await tx.tripMember.count({
          where: { trip_id: canonicalTripId, request_status: 'approved' },
        });
        if (approvedCount >= maxMembers) return { kind: 'full' } as const;
      }
    }

    const next = await tx.tripMember.update({
      where: { trip_id_user_id: { trip_id: canonicalTripId, user_id: target_user_id } },
      data: {
        request_status: new_status,
        ...(new_status === 'approved' ? { joined_at: new Date() } : {}),
      },
    });
    if (previousStatus === 'approved') {
      await tx.location.deleteMany({ where: { trip_id: canonicalTripId, user_id: target_user_id } });
    }
    return { kind: 'updated', member: next, previous: previousStatus } as const;
  });

  if (outcome.kind === 'missing') return [null, 'Join request not found'];
  if (outcome.kind === 'full') return [null, 'Cannot approve request: Trip has reached maximum capacity'];
  if (outcome.kind === 'unchanged') return [memberToApi(outcome.member), null];

  const updated = outcome.member;
  const wasApproved = outcome.previous === 'approved';

  if (wasApproved) {
    await addTripActivity(canonicalTripId, 'member_removed', `${user.name} removed ${member.name} from the trip`, user.user_id);
    await addNotification(
      target_user_id,
      canonicalTripId,
      'removed_from_trip',
      `You were removed from "${trip.name}" by ${user.name}`,
    );
    const removedEvent = { type: 'member_removed', data: { trip_id: canonicalTripId, user_id: target_user_id } };
    await trackManager.broadcast(canonicalTripId, removedEvent);
    await chatManager.broadcast(canonicalTripId, removedEvent);
  } else if (new_status === 'approved') {
    await addTripActivity(canonicalTripId, 'member_joined', `${member.name} joined the trip`, target_user_id);
    await addNotification(
      target_user_id,
      canonicalTripId,
      'request_approved',
      `Your request to join "${trip.name}" was approved!`
    );

    // Broadcast BOOKING_CONFIRMED post-commit with full inventory snapshot
    try {
      const snapshot = await getTripInventorySnapshot(canonicalTripId);
      if (snapshot) {
        const { publishWsEvent } = await import('../../../websocket/redisPubSub.js');
        await publishWsEvent('trip_inventory', canonicalTripId, {
          type: 'BOOKING_CONFIRMED',
          bookingId: `bk_${target_user_id}`,
          quantity: 1,
          ...snapshot,
        }).catch(() => { });
      }
    } catch {
      /* ignore */
    }
  } else if (new_status === 'rejected') {
    await addNotification(
      target_user_id,
      canonicalTripId,
      'request_rejected',
      `Your request to join "${trip.name}" was declined.`
    );
  }

  return [memberToApi(updated), null];
}
