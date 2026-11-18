import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { resolveTripIdParam } from '../src/modules/trips/tripIdResolver.js';
import { requestToJoinTrip, removeMember, getTripMembers } from '../src/modules/trips/services/tripMembership.service.js';

const DB_ID = 'trip_0000000000000042';
const SLUG = 'goa-weekend-run';
const LEADER = 'usr_leader';
const TRAVELER = { user_id: 'usr_traveler', name: 'Traveler', email: 't@example.com' } as any;

type Mocked = Record<string, any>;

describe('Trip lifecycle fixes', () => {
  const saved: Mocked = {};
  let trip: Mocked;
  let memberRow: Mocked | null;
  let notifications: Mocked[];
  let memberUpdates: Mocked[];

  const stub = (model: any, name: string, key: string, fn: any) => {
    saved[key] = model[name];
    model[name] = fn;
  };

  beforeEach(() => {
    trip = {
      trip_id: DB_ID,
      slug: SLUG,
      invite_code: 'GOA1234',
      leader_id: LEADER,
      name: 'Goa Weekend Run',
      status: 'planning',
      join_mode: 'auto',
      max_members: 10,
      joining_open: true,
    };
    memberRow = null;
    notifications = [];
    memberUpdates = [];

    stub(prisma.trip, 'findUnique', 'tripFindUnique', async ({ where }: any) =>
      where.trip_id === DB_ID || where.invite_code === trip.invite_code ? trip : null,
    );
    stub(prisma.trip, 'findFirst', 'tripFindFirst', async ({ where }: any) => (where.slug === SLUG ? trip : null));
    stub(prisma.trip, 'findMany', 'tripFindMany', async ({ where }: any) => (where.slug === SLUG ? [{ trip_id: DB_ID }] : []));
    stub(prisma.tripMember, 'findUnique', 'memberFindUnique', async () => memberRow);
    stub(prisma.tripMember, 'update', 'memberUpdate', async ({ data }: any) => {
      memberUpdates.push(data);
      memberRow = { ...memberRow, ...data };
      return memberRow;
    });
    stub(prisma.tripMember, 'count', 'memberCount', async () => 1);
    stub(prisma.location, 'deleteMany', 'locationDeleteMany', async () => ({ count: 0 }));
    stub(prisma, '$transaction', 'transaction', async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(prisma)));
    stub(prisma.notification, 'create', 'notificationCreate', async ({ data }: any) => {
      notifications.push(data);
      return data;
    });
    stub(prisma.tripActivity, 'create', 'activityCreate', async () => ({}));
  });

  afterEach(() => {
    prisma.trip.findUnique = saved.tripFindUnique;
    prisma.trip.findFirst = saved.tripFindFirst;
    prisma.trip.findMany = saved.tripFindMany;
    prisma.tripMember.findUnique = saved.memberFindUnique;
    prisma.tripMember.update = saved.memberUpdate;
    prisma.tripMember.count = saved.memberCount;
    prisma.location.deleteMany = saved.locationDeleteMany;
    prisma.$transaction = saved.transaction;
    prisma.notification.create = saved.notificationCreate;
    prisma.tripActivity.create = saved.activityCreate;
  });

  describe('resolveTripIdParam (preValidation hook)', () => {
    it('rewrites a community trip slug to the database id', async () => {
      const req = { params: { trip_id: SLUG } } as any;
      await resolveTripIdParam(req);
      expect(req.params.trip_id).toBe(DB_ID);
    });

    it('leaves canonical ids untouched without querying', async () => {
      prisma.trip.findUnique = (async () => {
        throw new Error('should not query');
      }) as any;
      const req = { params: { trip_id: DB_ID } } as any;
      await resolveTripIdParam(req);
      expect(req.params.trip_id).toBe(DB_ID);
    });

    it('does not rewrite an ambiguous slug', async () => {
      prisma.trip.findMany = (async () => [{ trip_id: 'trip_0000000000000001' }, { trip_id: 'trip_0000000000000002' }]) as any;
      const req = { params: { trip_id: 'shared-slug' } } as any;
      await resolveTripIdParam(req);
      expect(req.params.trip_id).toBe('shared-slug');
    });

    it('ignores routes without a trip_id param', async () => {
      const req = { params: { code: 'ABC' } } as any;
      await resolveTripIdParam(req);
      expect(req.params).toEqual({ code: 'ABC' });
    });
  });

  it('requestToJoinTrip accepts the public slug the app receives as trip_id', async () => {
    trip.join_mode = 'approval';
    let created: Mocked | null = null;
    prisma.$transaction = (async (cb: any) =>
      cb({
        tripMember: {
          count: async () => 1,
          create: async ({ data }: any) => (created = data),
        },
      })) as any;

    const [res, err] = await requestToJoinTrip(SLUG, TRAVELER, 'Car');
    expect(err).toBeNull();
    expect(res?.request_status).toBe('pending');
    expect(created?.trip_id).toBe(DB_ID);
  });

  it('removeMember keeps the row as rejected instead of deleting it', async () => {
    memberRow = { trip_id: DB_ID, user_id: TRAVELER.user_id, request_status: 'approved' };
    const [res, err] = await removeMember(DB_ID, TRAVELER.user_id, { user_id: LEADER, name: 'Leader' } as any);
    expect(err).toBeNull();
    expect(res).toEqual({ ok: true });
    expect(memberUpdates).toContainEqual({ request_status: 'rejected' });
    expect(notifications.some((n) => n.kind === 'removed_from_trip' && n.recipient_user_id === TRAVELER.user_id)).toBe(true);
  });

  it('removing an already-removed member reports not found', async () => {
    memberRow = { trip_id: DB_ID, user_id: TRAVELER.user_id, request_status: 'rejected' };
    const [, err] = await removeMember(DB_ID, TRAVELER.user_id, { user_id: LEADER, name: 'Leader' } as any);
    expect(err).toBe('Member not found in this trip');
  });

  it('a removed/rejected user re-joining an AUTO trip goes to pending and the leader is notified', async () => {
    memberRow = {
      trip_id: DB_ID,
      user_id: TRAVELER.user_id,
      request_status: 'rejected',
      vehicle_type: 'Car',
      joined_at: new Date(),
      requested_at: new Date(),
    };
    const [res, err] = await requestToJoinTrip(trip.invite_code, TRAVELER, undefined);
    expect(err).toBeNull();
    expect(res?.request_status).toBe('pending');
    expect(memberRow?.request_status).toBe('pending');
    expect(notifications.some((n) => n.kind === 'join_request' && n.recipient_user_id === LEADER)).toBe(true);
  });

  it('getTripMembers only returns approved members', async () => {
    let where: Mocked | null = null;
    const origFindMany = prisma.tripMember.findMany;
    prisma.tripMember.findMany = (async (args: any) => {
      where = args.where;
      return [];
    }) as any;
    try {
      await getTripMembers(DB_ID);
      expect(where).toMatchObject({ trip_id: DB_ID, request_status: 'approved' });
    } finally {
      prisma.tripMember.findMany = origFindMany;
    }
  });
});
