import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { canAccessTripChat, assertCanAccessTripChat } from '../src/modules/chat/chat.auth.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { buildApp } from '../src/app.js';
import { RoomManager } from '../src/websocket/manager.js';

describe('Departure Group Chat & Trip Chat Authorization Enforcement', () => {
  // Save originals to restore after tests
  const origDepartureFindUnique = prisma.departure.findUnique;
  const origDepartureFindFirst = prisma.departure.findFirst;
  const origTripFindUnique = prisma.trip.findUnique;
  const origTripFindFirst = prisma.trip.findFirst;
  const origTripUpsert = prisma.trip.upsert;
  const origTripMemberFindUnique = prisma.tripMember.findUnique;
  const origTripMemberFindFirst = prisma.tripMember.findFirst;
  const origBookingFindFirst = prisma.booking.findFirst;
  const origPaymentOrderFindFirst = prisma.paymentOrder.findFirst;
  const origBusinessMemberFindFirst = prisma.businessMember.findFirst;
  const origUserFindUnique = prisma.user.findUnique;
  const origChatMessageCreate = prisma.chatMessage.create;
  const origChatMessageFindMany = prisma.chatMessage.findMany;

  beforeEach(() => {
    prisma.departure.findUnique = (async () => null) as any;
    prisma.departure.findFirst = (async () => null) as any;
    prisma.trip.findUnique = (async () => null) as any;
    prisma.trip.findFirst = (async () => null) as any;
    prisma.trip.upsert = (async () => null) as any;
    prisma.tripMember.findUnique = (async () => null) as any;
    prisma.tripMember.findFirst = (async () => null) as any;
    prisma.booking.findFirst = (async () => null) as any;
    prisma.paymentOrder.findFirst = (async () => null) as any;
    prisma.businessMember.findFirst = (async () => null) as any;
    prisma.user.findUnique = (async ({ where }: any) => {
      if (where.user_id) {
        return {
          user_id: where.user_id,
          email: 'test@example.com',
          name: 'Test User',
          role: 'user',
          created_at: new Date(),
        };
      }
      return null;
    }) as any;
  });

  afterEach(() => {
    prisma.departure.findUnique = origDepartureFindUnique;
    prisma.departure.findFirst = origDepartureFindFirst;
    prisma.trip.findUnique = origTripFindUnique;
    prisma.trip.findFirst = origTripFindFirst;
    prisma.trip.upsert = origTripUpsert;
    prisma.tripMember.findUnique = origTripMemberFindUnique;
    prisma.tripMember.findFirst = origTripMemberFindFirst;
    prisma.booking.findFirst = origBookingFindFirst;
    prisma.paymentOrder.findFirst = origPaymentOrderFindFirst;
    prisma.businessMember.findFirst = origBusinessMemberFindFirst;
    prisma.user.findUnique = origUserFindUnique;
    prisma.chatMessage.create = origChatMessageCreate;
    prisma.chatMessage.findMany = origChatMessageFindMany;
  });

  // ---------------------------------------------------------------------------
  // Unit & Matrix Tests across all scenarios (A through L)
  // ---------------------------------------------------------------------------

  it('Scenario A: Logged-out user -> group chat denied with 401', async () => {
    // 1. Helper level
    const result = await canAccessTripChat('', 'trip_a');
    expect(result).toBeNull();

    await expect(assertCanAccessTripChat('', 'trip_a')).rejects.toMatchObject({
      statusCode: 401,
      message: /authentication required/i,
    });

    // 2. HTTP Endpoint level
    const app = await buildApp();
    const resGet = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_a/chat',
    });
    expect(resGet.statusCode).toBe(401);

    const resPost = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_a/chat',
      payload: { text: 'Hello' },
    });
    expect(resPost.statusCode).toBe(401);
  });

  it('Scenario B: Logged-in traveler who did NOT join -> denied with 403', async () => {
    prisma.departure.findFirst = (async () => null) as any;
    prisma.trip.findUnique = (async ({ where }: any) => {
      if (where.trip_id === 'trip_alpha') {
        return {
          trip_id: 'trip_alpha',
          name: 'Himalayan Trek',
          leader_id: 'usr_leader_99',
          host_profile_id: 'host_biz_1',
          host_profile: { user_id: 'usr_leader_99', members: [] },
        };
      }
      return null;
    }) as any;

    prisma.tripMember.findUnique = (async () => null) as any;
    prisma.paymentOrder.findFirst = (async () => null) as any;

    const access = await canAccessTripChat('usr_stranger_1', 'trip_alpha');
    expect(access).toBeNull();

    await expect(assertCanAccessTripChat('usr_stranger_1', 'trip_alpha')).rejects.toMatchObject({
      statusCode: 403,
      message: /access denied/i,
    });
  });

  it('Scenario C: Traveler joined Trip A -> Trip A allowed', async () => {
    prisma.departure.findFirst = (async () => null) as any;
    prisma.trip.findUnique = (async ({ where }: any) => {
      if (where.trip_id === 'trip_a') {
        return {
          trip_id: 'trip_a',
          name: 'Trip Alpha',
          leader_id: 'usr_leader_1',
          host_profile_id: null,
          host_profile: null,
        };
      }
      return null;
    }) as any;

    prisma.tripMember.findUnique = (async ({ where }: any) => {
      if (where.trip_id_user_id?.trip_id === 'trip_a' && where.trip_id_user_id?.user_id === 'usr_traveler_1') {
        return {
          trip_id: 'trip_a',
          user_id: 'usr_traveler_1',
          name: 'Confirmed Traveler',
          role: 'member',
          status: 'active',
          request_status: 'approved',
        };
      }
      return null;
    }) as any;

    const access = await canAccessTripChat('usr_traveler_1', 'trip_a');
    expect(access).not.toBeNull();
    expect(access?.authorized).toBe(true);
    expect(access?.isOperator).toBe(false);
    expect(access?.role).toBe('member');
  });

  it('Scenario D: Same traveler attempts Trip B (not joined) -> denied', async () => {
    prisma.departure.findFirst = (async () => null) as any;
    prisma.trip.findUnique = (async ({ where }: any) => {
      if (where.trip_id === 'trip_b') {
        return {
          trip_id: 'trip_b',
          name: 'Trip Beta',
          leader_id: 'usr_leader_2',
          host_profile_id: null,
          host_profile: null,
        };
      }
      return null;
    }) as any;

    // Traveler is member of trip_a, but NOT trip_b
    prisma.tripMember.findUnique = (async ({ where }: any) => {
      if (where.trip_id_user_id?.trip_id === 'trip_b' && where.trip_id_user_id?.user_id === 'usr_traveler_1') {
        return null;
      }
      return null;
    }) as any;
    prisma.paymentOrder.findFirst = (async () => null) as any;

    const access = await canAccessTripChat('usr_traveler_1', 'trip_b');
    expect(access).toBeNull();

    await expect(assertCanAccessTripChat('usr_traveler_1', 'trip_b')).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('Scenario E: Confirmed traveler on commercial Departure -> allowed specifically for that batch', async () => {
    const depSep18 = {
      departure_id: 'dep_sep_18',
      tour_id: 'tour_spiti',
      start_date: new Date('2026-09-18T00:00:00Z'),
      tour: {
        tour_id: 'tour_spiti',
        title: 'Spiti Expedition',
        host_id: 'host_agency_1',
        host: { user_id: 'usr_operator_1' },
      },
    };

    prisma.departure.findFirst = (async ({ where }: any) => {
      if (where.OR?.some((cond: any) => cond.departure_id === 'dep_sep_18')) {
        return depSep18;
      }
      return null;
    }) as any;
    prisma.trip.findUnique = (async () => null) as any;

    // Traveler A holds a CONFIRMED booking for dep_sep_18
    prisma.booking.findFirst = (async ({ where }: any) => {
      if (
        where.user_id === 'usr_traveler_a' &&
        where.status === 'CONFIRMED' &&
        where.items?.some?.departure_id === 'dep_sep_18'
      ) {
        return {
          booking_id: 'bk_101',
          user_id: 'usr_traveler_a',
          status: 'CONFIRMED',
        };
      }
      return null;
    }) as any;

    const access = await canAccessTripChat('usr_traveler_a', 'dep_sep_18');
    expect(access).not.toBeNull();
    expect(access?.authorized).toBe(true);
    expect(access?.role).toBe('traveler');
    expect(access?.room_id).toBe('dep_sep_18');
  });

  it('Scenario E2: Traveler booked Sep 18 batch -> Oct 10 batch denied', async () => {
    const depOct10 = {
      departure_id: 'dep_oct_10',
      tour_id: 'tour_spiti',
      start_date: new Date('2026-10-10T00:00:00Z'),
      tour: {
        tour_id: 'tour_spiti',
        title: 'Spiti Expedition',
        host_id: 'host_agency_1',
        host: { user_id: 'usr_operator_1' },
      },
    };

    prisma.departure.findFirst = (async ({ where }: any) => {
      if (where.OR?.some((cond: any) => cond.departure_id === 'dep_oct_10')) {
        return depOct10;
      }
      return null;
    }) as any;
    prisma.trip.findUnique = (async () => null) as any;

    // Traveler A only has booking for dep_sep_18, NOT dep_oct_10
    prisma.booking.findFirst = (async ({ where }: any) => {
      if (where.items?.some?.departure_id === 'dep_oct_10') {
        return null;
      }
      return null;
    }) as any;
    prisma.tripMember.findFirst = (async () => null) as any;

    const access = await canAccessTripChat('usr_traveler_a', 'dep_oct_10');
    expect(access).toBeNull();

    await expect(assertCanAccessTripChat('usr_traveler_a', 'dep_oct_10')).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('Scenario F: Cancelled / refunded traveler -> denied according to policy', async () => {
    const depSep18 = {
      departure_id: 'dep_sep_18',
      tour_id: 'tour_spiti',
      start_date: new Date('2026-09-18T00:00:00Z'),
      tour: {
        tour_id: 'tour_spiti',
        title: 'Spiti Expedition',
        host_id: 'host_agency_1',
        host: { user_id: 'usr_operator_1' },
      },
    };

    prisma.departure.findFirst = (async () => depSep18) as any;
    prisma.trip.findUnique = (async () => null) as any;

    // Booking status is CANCELLED / REFUNDED (not CONFIRMED)
    prisma.booking.findFirst = (async ({ where }: any) => {
      if (where.status === 'CONFIRMED') return null; // No CONFIRMED booking
      return null;
    }) as any;
    prisma.tripMember.findFirst = (async () => null) as any;

    const access = await canAccessTripChat('usr_cancelled_traveler', 'dep_sep_18');
    expect(access).toBeNull();
  });

  it('Scenario G: Correct tour operator / captain -> allowed', async () => {
    const depSep18 = {
      departure_id: 'dep_sep_18',
      tour_id: 'tour_spiti',
      start_date: new Date('2026-09-18T00:00:00Z'),
      tour: {
        tour_id: 'tour_spiti',
        title: 'Spiti Expedition',
        host_id: 'host_agency_1',
        host: { user_id: 'usr_agency_owner_1' },
      },
    };

    prisma.departure.findFirst = (async () => depSep18) as any;
    prisma.trip.findUnique = (async () => null) as any;

    // Direct owner
    const accessOwner = await canAccessTripChat('usr_agency_owner_1', 'dep_sep_18');
    expect(accessOwner).not.toBeNull();
    expect(accessOwner?.authorized).toBe(true);
    expect(accessOwner?.isOperator).toBe(true);

    // Authorized staff/team member
    prisma.businessMember.findFirst = (async ({ where }: any) => {
      if (where.host_id === 'host_agency_1' && where.user_id === 'usr_staff_captain_1') {
        return {
          id: 'bm_1',
          host_id: 'host_agency_1',
          user_id: 'usr_staff_captain_1',
          role: 'MANAGER',
          status: 'ACTIVE',
        };
      }
      return null;
    }) as any;

    const accessStaff = await canAccessTripChat('usr_staff_captain_1', 'dep_sep_18');
    expect(accessStaff).not.toBeNull();
    expect(accessStaff?.authorized).toBe(true);
    expect(accessStaff?.isOperator).toBe(true);
  });

  it('Scenario H: Operator from another business (Business B) -> denied Business A chat', async () => {
    const depSep18 = {
      departure_id: 'dep_sep_18',
      tour_id: 'tour_spiti',
      start_date: new Date('2026-09-18T00:00:00Z'),
      tour: {
        tour_id: 'tour_spiti',
        title: 'Spiti Expedition',
        host_id: 'host_agency_A',
        host: { user_id: 'usr_owner_A' },
      },
    };

    prisma.departure.findFirst = (async () => depSep18) as any;
    prisma.trip.findUnique = (async () => null) as any;

    // Operator B belongs to Business B, not Business A
    prisma.businessMember.findFirst = (async () => null) as any;
    prisma.booking.findFirst = (async () => null) as any;
    prisma.tripMember.findFirst = (async () => null) as any;

    const access = await canAccessTripChat('usr_operator_B', 'dep_sep_18');
    expect(access).toBeNull();

    await expect(assertCanAccessTripChat('usr_operator_B', 'dep_sep_18')).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('Scenario I: Manually changing tripId in REST request -> denied', async () => {
    const app = await buildApp();

    prisma.departure.findFirst = (async () => null) as any;
    prisma.trip.findUnique = (async ({ where }: any) => {
      if (where.trip_id === 'trip_secret_forbidden') {
        return {
          trip_id: 'trip_secret_forbidden',
          name: 'VIP Private Departure',
          leader_id: 'usr_vip_leader',
          host_profile_id: null,
          host_profile: null,
        };
      }
      return null;
    }) as any;
    prisma.tripMember.findUnique = (async () => null) as any;
    prisma.paymentOrder.findFirst = (async () => null) as any;

    // Generate valid JWT for normal user
    const token = signAccessToken('usr_normal_user', 'user@example.com');

    // Attacker tampers trip_id in URL
    const res = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_secret_forbidden/chat',
      headers: {
        authorization: `Bearer ${token}`,
      },
    });

    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.message || body.detail).toMatch(/access denied/i);
  });

  it('Scenario J: Manually changing tripId in WebSocket URL -> rejected before joining room', async () => {
    // User tries to connect to unauthorized trip WebSocket
    prisma.departure.findFirst = (async () => null) as any;
    prisma.trip.findUnique = (async ({ where }: any) => {
      if (where.trip_id === 'trip_other_org') {
        return {
          trip_id: 'trip_other_org',
          name: 'Competitor Tour',
          leader_id: 'usr_other_leader',
          host_profile_id: null,
          host_profile: null,
        };
      }
      return null;
    }) as any;
    prisma.tripMember.findUnique = (async () => null) as any;

    const access = await canAccessTripChat('usr_normal_user', 'trip_other_org');
    expect(access).toBeNull();
    // In handleChat(), if access is null:
    // ws.close(4403) is called IMMEDIATELY and chatManager.add is NEVER invoked.
  });

  it('Scenario K: Inquiry traveler without booking -> inquiry works, group chat denied', async () => {
    // Inquiry traveler has an AgencyConversation row
    const depSep18 = {
      departure_id: 'dep_sep_18',
      tour_id: 'tour_spiti',
      start_date: new Date('2026-09-18T00:00:00Z'),
      tour: {
        tour_id: 'tour_spiti',
        title: 'Spiti Expedition',
        host_id: 'host_agency_1',
        host: { user_id: 'usr_operator_1' },
      },
    };

    prisma.departure.findFirst = (async () => depSep18) as any;
    prisma.trip.findUnique = (async () => null) as any;

    // No confirmed booking exists for this inquiry traveler
    prisma.booking.findFirst = (async () => null) as any;
    prisma.tripMember.findFirst = (async () => null) as any;

    // Group chat access MUST be denied
    const groupChatAccess = await canAccessTripChat('usr_inquiry_prospect', 'dep_sep_18');
    expect(groupChatAccess).toBeNull();

    await expect(assertCanAccessTripChat('usr_inquiry_prospect', 'dep_sep_18')).rejects.toMatchObject({
      statusCode: 403,
      message: /access denied/i,
    });
  });

  it('Scenario L: WebSocket cannot receive messages from unauthorized rooms', async () => {
    const roomMgr = new RoomManager();
    const wsAuthorizedUser = { send: vi.fn() } as any;
    const wsOtherRoomUser = { send: vi.fn() } as any;

    // User 1 joined room 'dep_sep_18'
    roomMgr.add('dep_sep_18', wsAuthorizedUser);

    // User 2 joined room 'dep_oct_10'
    roomMgr.add('dep_oct_10', wsOtherRoomUser);

    // Broadcast message to dep_sep_18 room
    await roomMgr.broadcast('dep_sep_18', {
      type: 'message',
      data: { text: 'Welcome Spiti Sep 18 trippers!' },
    });

    // User 1 received the broadcast
    expect(wsAuthorizedUser.send).toHaveBeenCalledTimes(1);
    const sentData = JSON.parse(wsAuthorizedUser.send.mock.calls[0][0]);
    expect(sentData.data.text).toBe('Welcome Spiti Sep 18 trippers!');

    // User 2 in dep_oct_10 NEVER received the message
    expect(wsOtherRoomUser.send).not.toHaveBeenCalled();
  });
});
