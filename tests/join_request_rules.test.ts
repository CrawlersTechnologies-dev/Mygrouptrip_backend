import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import {
  updateJoinRequestStatus,
  cancelJoinRequest,
  leaveTrip,
  getTripRequests,
  requestToJoinTrip,
} from '../src/modules/trips/services/tripMembership.service.js';
import { validateInvite } from '../src/modules/trips/services/tripRoles.service.js';
import { RoomManager } from '../src/websocket/manager.js';

const TRIP_ID = 'trip_join_rules_1';
const LEADER = { user_id: 'usr_leader', name: 'Leader', email: 'leader@test.com', role: 'user' } as any;

type Row = {
  trip_id: string;
  user_id: string;
  name: string;
  role: string;
  status: string;
  request_status: string;
  joined_at: Date;
};

let trip: Record<string, any>;
let members: Map<string, Row>;
let notifications: Array<{ recipient: string; kind: string }>;
let lockCalls: number;

function member(user_id: string, request_status: string, role = 'member'): Row {
  return { trip_id: TRIP_ID, user_id, name: user_id, role, status: 'active', request_status, joined_at: new Date() };
}

function approvedCount() {
  return Array.from(members.values()).filter((m) => m.request_status === 'approved').length;
}

const tripMemberDelegate = {
  findUnique: async ({ where }: any) => {
    const row = members.get(where.trip_id_user_id.user_id);
    return row ? { ...row } : null;
  },
  count: async () => approvedCount(),
  update: async ({ where, data }: any) => {
    const row = members.get(where.trip_id_user_id.user_id)!;
    Object.assign(row, data);
    return { ...row };
  },
};

beforeEach(() => {
  vi.restoreAllMocks();
  lockCalls = 0;
  notifications = [];
  trip = {
    trip_id: TRIP_ID,
    name: 'Coorg Weekend',
    leader_id: LEADER.user_id,
    status: 'planning',
    joining_open: true,
    max_members: 3,
    travel_date: '2099-01-01',
    travel_time: '06:00 AM',
  };
  members = new Map([[LEADER.user_id, member(LEADER.user_id, 'approved', 'leader')]]);

  vi.spyOn(prisma.trip, 'findUnique').mockImplementation((async ({ where }: any) =>
    where?.trip_id === TRIP_ID || (where?.invite_code && where.invite_code === trip.invite_code) ? trip : null) as any);
  vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue(null as any);
  vi.spyOn(prisma.tripMember, 'findUnique').mockImplementation(tripMemberDelegate.findUnique as any);
  vi.spyOn(prisma.tripMember, 'findMany').mockImplementation((async () => Array.from(members.values())) as any);
  vi.spyOn(prisma.tripMember, 'deleteMany').mockImplementation((async ({ where }: any) => {
    const row = members.get(where.user_id);
    if (row && where.request_status.in.includes(row.request_status)) {
      members.delete(where.user_id);
      return { count: 1 };
    }
    return { count: 0 };
  }) as any);
  vi.spyOn(prisma.tripActivity, 'create').mockResolvedValue({} as any);
  vi.spyOn(prisma.notification, 'create').mockImplementation((async ({ data }: any) => {
    notifications.push({ recipient: data.recipient_user_id, kind: data.kind });
    return { ...data, notif_id: 'n', read: false, created_at: new Date() };
  }) as any);

  // Serialize transactions the way SELECT ... FOR UPDATE on the trip row does.
  let queue: Promise<unknown> = Promise.resolve();
  vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => {
    const run = queue.then(() => cb({
      $queryRaw: async () => { lockCalls += 1; return []; },
      trip: { findUnique: async () => ({ max_members: trip.max_members }) },
      tripMember: {
        ...tripMemberDelegate,
        create: async ({ data }: any) => {
          const row = { ...data };
          members.set(data.user_id, row);
          return { ...row };
        },
      },
      location: { deleteMany: async () => ({ count: 0 }) },
    }));
    queue = run.catch(() => undefined);
    return run;
  }) as any);
});

describe('join request approval rules', () => {
  it('approves a pending request under the trip row lock and notifies the user once', async () => {
    members.set('usr_a', member('usr_a', 'pending'));

    const [first, err] = await updateJoinRequestStatus(TRIP_ID, 'usr_a', 'approved', LEADER);
    expect(err).toBeNull();
    expect(first?.request_status).toBe('approved');
    expect(lockCalls).toBe(1);

    const [again, againErr] = await updateJoinRequestStatus(TRIP_ID, 'usr_a', 'approved', LEADER);
    expect(againErr).toBeNull();
    expect(again?.request_status).toBe('approved');
    expect(notifications.filter((n) => n.kind === 'request_approved')).toHaveLength(1);
  });

  it('never exceeds capacity when two approvals race for the last seat', async () => {
    members.set('usr_x', member('usr_x', 'approved'));
    members.set('usr_a', member('usr_a', 'pending'));
    members.set('usr_b', member('usr_b', 'pending'));

    const results = await Promise.all([
      updateJoinRequestStatus(TRIP_ID, 'usr_a', 'approved', LEADER),
      updateJoinRequestStatus(TRIP_ID, 'usr_b', 'approved', LEADER),
    ]);

    expect(results.filter(([, e]) => e === null)).toHaveLength(1);
    expect(results.find(([, e]) => e)?.[1]).toMatch(/maximum capacity/i);
    expect(approvedCount()).toBe(3);
  });

  it.each([
    ['cancelled', { status: 'cancelled' }],
    ['completed', { status: 'completed' }],
    ['closed by host', { joining_open: false }],
  ])('refuses to approve requests for a %s trip', async (_label, patch) => {
    Object.assign(trip, patch);
    members.set('usr_a', member('usr_a', 'pending'));

    const [res, err] = await updateJoinRequestStatus(TRIP_ID, 'usr_a', 'approved', LEADER);
    expect(res).toBeNull();
    expect(err).toMatch(/cannot approve request/i);
    expect(members.get('usr_a')?.request_status).toBe('pending');
  });

  it('blocks regular members and pending co-organizers from managing requests', async () => {
    members.set('usr_member', member('usr_member', 'approved'));
    members.set('usr_pending_cohost', member('usr_pending_cohost', 'pending', 'CO_ORGANIZER'));
    members.set('usr_a', member('usr_a', 'pending'));

    for (const caller of ['usr_member', 'usr_pending_cohost']) {
      const user = { user_id: caller, name: caller, role: 'user' } as any;
      const [, err] = await updateJoinRequestStatus(TRIP_ID, 'usr_a', 'approved', user);
      expect(err).toMatch(/only the trip leader or co-host/i);
      const [, listErr] = await getTripRequests(TRIP_ID, user);
      expect(listErr).toMatch(/only the trip leader or co-host/i);
    }
    expect(members.get('usr_a')?.request_status).toBe('pending');
  });

  it('prevents a co-organizer from approving their own request', async () => {
    members.set('usr_cohost', member('usr_cohost', 'approved', 'CO_ORGANIZER'));
    const cohost = { user_id: 'usr_cohost', name: 'Co', role: 'user' } as any;

    const [, err] = await updateJoinRequestStatus(TRIP_ID, 'usr_cohost', 'approved', cohost);
    expect(err).toMatch(/your own join request/i);

    members.set('usr_a', member('usr_a', 'pending'));
    const [ok, okErr] = await updateJoinRequestStatus(TRIP_ID, 'usr_a', 'approved', cohost);
    expect(okErr).toBeNull();
    expect(ok?.request_status).toBe('approved');
  });

  it('does not let a co-host remove approved members through the request endpoint', async () => {
    members.set('usr_cohost', member('usr_cohost', 'approved', 'CO_ORGANIZER'));
    members.set('usr_a', member('usr_a', 'approved'));
    const cohost = { user_id: 'usr_cohost', name: 'Co', role: 'user' } as any;

    const [, err] = await updateJoinRequestStatus(TRIP_ID, 'usr_a', 'rejected', cohost);
    expect(err).toMatch(/only the trip leader can remove/i);
    expect(members.get('usr_a')?.request_status).toBe('approved');
  });

  it('treats rejecting an approved member as a removal', async () => {
    members.set('usr_a', member('usr_a', 'approved'));

    const [res, err] = await updateJoinRequestStatus(TRIP_ID, 'usr_a', 'rejected', LEADER);
    expect(err).toBeNull();
    expect(res?.request_status).toBe('rejected');
    expect(notifications.map((n) => n.kind)).toEqual(['removed_from_trip']);
  });
});

describe('joining private trips', () => {
  const outsider = { user_id: 'usr_out', name: 'Outsider', role: 'user' } as any;

  beforeEach(() => {
    Object.assign(trip, { visibility: 'private', join_mode: 'auto', invite_code: 'INV123', max_members: 10 });
    vi.spyOn(prisma.paymentOrder, 'aggregate').mockResolvedValue({ _sum: { ticket_count: 0 } } as any);
    vi.spyOn(prisma.tripMember, 'count').mockImplementation((async () => approvedCount()) as any);
  });

  it('only queues a request when a private auto-join trip is reached by id', async () => {
    const [res, err] = await requestToJoinTrip(TRIP_ID, outsider, 'Car');
    expect(err).toBeNull();
    expect(res?.request_status).toBe('pending');
    expect(members.get('usr_out')?.request_status).toBe('pending');
  });

  it('auto-admits into a private auto-join trip with the invite code', async () => {
    const [res, err] = await requestToJoinTrip('inv123', outsider, 'Car');
    expect(err).toBeNull();
    expect(res?.request_status).toBe('approved');
  });

  it('does not reveal the invite code when validating by trip id', async () => {
    const byId = await validateInvite(TRIP_ID, outsider.user_id);
    expect(byId?.invite_code).toBeNull();
    const byCode = await validateInvite('INV123', outsider.user_id);
    expect(byCode?.invite_code).toBe('INV123');
  });
});

describe('cancelling and leaving', () => {
  const pendingUser = { user_id: 'usr_p', name: 'Pending User', role: 'user' } as any;

  it('lets a pending user cancel their request and tells the host', async () => {
    members.set('usr_p', member('usr_p', 'pending'));

    const [res, err] = await cancelJoinRequest(TRIP_ID, pendingUser);
    expect(err).toBeNull();
    expect(res).toEqual({ ok: true });
    expect(members.has('usr_p')).toBe(false);
    expect(notifications).toEqual([{ recipient: LEADER.user_id, kind: 'join_request_cancelled' }]);
  });

  it('does not let cancel remove an approved or rejected membership', async () => {
    members.set('usr_p', member('usr_p', 'approved'));
    expect((await cancelJoinRequest(TRIP_ID, pendingUser))[1]).toMatch(/no pending join request/i);
    members.get('usr_p')!.request_status = 'rejected';
    expect((await cancelJoinRequest(TRIP_ID, pendingUser))[1]).toMatch(/no pending join request/i);
    expect(members.has('usr_p')).toBe(true);
  });

  it('routes leave for a pending user to request cancellation', async () => {
    members.set('usr_p', member('usr_p', 'waitlisted'));
    const [, err] = await leaveTrip(TRIP_ID, pendingUser);
    expect(err).toBeNull();
    expect(notifications.map((n) => n.kind)).toEqual(['join_request_cancelled']);
  });

  it('keeps the rejected row so a removed user cannot erase it via leave', async () => {
    members.set('usr_p', member('usr_p', 'rejected'));
    const [, err] = await leaveTrip(TRIP_ID, pendingUser);
    expect(err).toMatch(/not a member/i);
    expect(members.get('usr_p')?.request_status).toBe('rejected');
  });
});

describe('realtime eviction', () => {
  it('closes a removed member\'s sockets after delivering the removal event', async () => {
    const rooms = new RoomManager();
    const sent: string[] = [];
    const removed = { send: (d: string) => sent.push(d), close: vi.fn() } as any;
    const other = { send: () => undefined, close: vi.fn() } as any;
    rooms.add(TRIP_ID, removed, 'usr_a');
    rooms.add(TRIP_ID, other, 'usr_b');

    await rooms.broadcastLocal(TRIP_ID, { type: 'member_removed', data: { user_id: 'usr_a' } });

    expect(sent).toHaveLength(1);
    expect(removed.close).toHaveBeenCalledWith(4403, 'Trip membership revoked');
    expect(other.close).not.toHaveBeenCalled();
    expect(rooms.rooms.get(TRIP_ID)?.size).toBe(1);
  });
});
