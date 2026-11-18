import { describe, it, expect } from 'vitest';
import {
  TripIn,
  TripSettingsIn,
  UpdateRequestStatusIn,
  JoinTripIn,
  UpdateDestinationIn,
  UpdateMemberVehicleIn,
  AttendanceIn,
  LocationIn,
  MeetingPointIn,
  AssignTripRoleIn,
  TransferOwnershipIn,
} from '../src/modules/trips/trips.schema.js';
import { buildApp } from '../src/app.js';
import {
  evaluateTripBookingStatus,
} from '../src/modules/trips/services/tripBooking.service.js';
import {
  tripToApi,
  memberToApi,
  locToApi,
} from '../src/modules/trips/utils/tripMapper.js';
import {
  startTrip,
  completeTrip,
  cancelTrip,
} from '../src/modules/trips/services/tripLifecycle.service.js';
import {
  updateJoinRequestStatus,
  requestToJoinTrip,
  removeMember,
  leaveTrip,
} from '../src/modules/trips/services/tripMembership.service.js';
import {
  assignTripRole,
  transferTripOwnership,
  regenerateInviteCode,
  validateInvite,
} from '../src/modules/trips/services/tripRoles.service.js';
import {
  listUserTrips,
} from '../src/modules/trips/services/tripCrud.service.js';
import {
  updateTripSettings,
} from '../src/modules/trips/services/tripSettings.service.js';
import {
  addMeetingPoint,
  listMeetingPoints,
} from '../src/modules/trips/services/tripMeetingPoints.service.js';
import { getInviteCache } from '../src/utils/inviteCache.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Trips Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Existing baseline tests (preserved verbatim)
  // --------------------------------------------------------------------------
  it('[TRP-006] validates TripIn schema and rejects min_members > max_members', () => {
    const validTrip = {
      name: 'Valid Trip',
      start_location: 'Delhi',
      destination: 'Manali',
      travel_date: '2026-09-15',
      travel_time: '06:00 AM',
      min_members: 5,
      max_members: 20,
    };
    const parsed = TripIn.parse(validTrip);
    expect(parsed.min_members).toBe(5);
    expect(parsed.max_members).toBe(20);

    const invalidTrip = {
      name: 'Invalid Capacity Trip',
      start_location: 'Delhi',
      destination: 'Manali',
      travel_date: '2026-09-15',
      travel_time: '06:00 AM',
      min_members: 50,
      max_members: 10,
    };
    expect(() => TripIn.parse(invalidTrip)).toThrow(/threshold cannot exceed maximum capacity/i);
  });

  it('[TRP-001] verifies startTrip, completeTrip, and cancelTrip function definitions', () => {
    expect(typeof startTrip).toBe('function');
    expect(typeof completeTrip).toBe('function');
    expect(typeof cancelTrip).toBe('function');
  });

  it('[TRP-004 & TRP-011] verifies membership and join request management functions', () => {
    expect(typeof updateJoinRequestStatus).toBe('function');
    expect(typeof requestToJoinTrip).toBe('function');
  });

  it('[TRP-010] verifies invite cache instance and eviction helpers', async () => {
    const cache = getInviteCache();
    expect(typeof cache.get).toBe('function');
    expect(typeof cache.set).toBe('function');
    expect(typeof cache.delete).toBe('function');
  });

  it('[TRP-008] verifies Fastify routes are registered and enforce authentication guards', async () => {
    const app = await buildApp();
    const resTrips = await app.inject({
      method: 'GET',
      url: '/api/trips',
    });
    expect(resTrips.statusCode).toBe(401);

    const resJoin = await app.inject({
      method: 'POST',
      url: '/api/trips/join',
      payload: { invite_code: 'TEST12' },
    });
    expect(resJoin.statusCode).toBe(401);

    const resComplete = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_123/complete',
    });
    expect(resComplete.statusCode).toBe(401);
  });

  // --------------------------------------------------------------------------
  // 2. Schema Validations & Type Coercion Edge Cases
  // --------------------------------------------------------------------------
  it('[TRP-VAL-01] parses stringified numeric coordinates, price and capacities in TripIn', () => {
    const rawInput = {
      name: '  Goa Coastal Expedition  ',
      start_location: 'Mumbai',
      start_lat: '19.0760',
      start_lng: '72.8777',
      destination: 'Goa',
      dest_lat: '15.2993',
      dest_lng: '74.1240',
      travel_date: '2026-11-20',
      travel_time: '07:30 AM',
      price_per_person: '4500.50',
      min_members: '4',
      max_members: '12',
    };

    const parsed = TripIn.parse(rawInput);
    expect(parsed.name).toBe('Goa Coastal Expedition');
    expect(parsed.start_lat).toBe(19.076);
    expect(parsed.start_lng).toBe(72.8777);
    expect(parsed.dest_lat).toBe(15.2993);
    expect(parsed.dest_lng).toBe(74.124);
    expect(parsed.price_per_person).toBe(4500.5);
    expect(parsed.min_members).toBe(4);
    expect(parsed.max_members).toBe(12);
  });

  it('[TRP-VAL-02] validates TripSettingsIn, MeetingPointIn, and AssignTripRoleIn schemas', () => {
    const validSettings = TripSettingsIn.parse({
      visibility: 'public',
      join_mode: 'approval',
      max_members: 25,
      joining_open: false,
      waitlist_enabled: true,
      disabled_features: ['expenses', 'polls'],
    });
    expect(validSettings.visibility).toBe('public');
    expect(validSettings.max_members).toBe(25);
    expect(validSettings.joining_open).toBe(false);

    expect(() => TripSettingsIn.parse({ max_members: 0 })).toThrow(/at least 1/);

    const validPoint = MeetingPointIn.parse({
      name: 'Cafe Coffee Day, Highway 48',
      type: 'breakfast_point',
      lat: 18.5204,
      lng: 73.8567,
      address: 'NH48 Pune Bypass',
    });
    expect(validPoint.name).toBe('Cafe Coffee Day, Highway 48');

    const validRole = AssignTripRoleIn.parse({ role: 'CO_HOST' });
    expect(validRole.role).toBe('CO_HOST');

    const validTransfer = TransferOwnershipIn.parse({ new_leader_id: 'user_co_lead_99' });
    expect(validTransfer.new_leader_id).toBe('user_co_lead_99');
  });

  // --------------------------------------------------------------------------
  // 3. Booking Engine Evaluation (evaluateTripBookingStatus)
  // --------------------------------------------------------------------------
  it('[TRP-BKG-01] evaluates CLOSED status when trip is cancelled or inactive', () => {
    const cancelled = evaluateTripBookingStatus({ status: 'cancelled' });
    expect(cancelled.booking_status).toBe('CLOSED');
    expect(cancelled.booking_close_reason).toBe('DEPARTURE_CANCELLED');
    expect(cancelled.joining_open).toBe(false);

    const completed = evaluateTripBookingStatus({ status: 'completed' });
    expect(completed.booking_status).toBe('CLOSED');
    expect(completed.booking_close_reason).toBe('DEPARTURE_INACTIVE');
    expect(completed.booking_close_label).toBe('Trip Completed');

    const draft = evaluateTripBookingStatus({ status: 'draft' });
    expect(draft.booking_status).toBe('CLOSED');
    expect(draft.booking_close_reason).toBe('DEPARTURE_INACTIVE');
  });

  it('[TRP-BKG-02] evaluates CLOSED status when booking deadline has passed', () => {
    const pastDeadline = new Date(Date.now() - 1000 * 60 * 60).toISOString();
    const result = evaluateTripBookingStatus({
      status: 'active',
      booking_deadline: pastDeadline,
    });
    expect(result.booking_status).toBe('CLOSED');
    expect(result.booking_close_reason).toBe('BOOKING_DEADLINE');
    expect(result.joining_open).toBe(false);
  });

  it('[TRP-BKG-03] evaluates CLOSED when manually closed by host or capacity is full', () => {
    const manuallyClosed = evaluateTripBookingStatus({
      status: 'active',
      joining_open: false,
      max_members: 20,
      booked_quantity: 5,
    });
    expect(manuallyClosed.booking_status).toBe('CLOSED');
    expect(manuallyClosed.booking_close_reason).toBe('AGENCY_CLOSED');

    const fullCapacity = evaluateTripBookingStatus({
      status: 'active',
      joining_open: true,
      max_members: 10,
      booked_quantity: 10,
    });
    expect(fullCapacity.booking_status).toBe('CLOSED');
    expect(fullCapacity.booking_close_reason).toBe('CAPACITY_REACHED');
  });

  it('[TRP-BKG-04] evaluates OPEN when active with capacity and valid deadline', () => {
    const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24 * 7).toISOString().split('T')[0];
    const openTrip = evaluateTripBookingStatus({
      status: 'active',
      joining_open: true,
      travel_date: futureDate,
      travel_time: '10:00 AM',
      max_members: 20,
      booked_quantity: 8,
    });
    expect(openTrip.booking_status).toBe('OPEN');
    expect(openTrip.booking_close_reason).toBeNull();
    expect(openTrip.joining_open).toBe(true);
  });

  // --------------------------------------------------------------------------
  // 4. Data Mappers Verification (tripToApi, memberToApi, locToApi)
  // --------------------------------------------------------------------------
  it('[TRP-MAP-01] correctly serializes trip, member, and location models to API contracts', () => {
    const rawTrip = {
      trip_id: 'trip_map_101',
      invite_code: 'MAP101',
      leader_id: 'user_lead_1',
      status: 'planning',
      visibility: 'public',
      join_mode: 'auto',
      max_members: 15,
      name: 'Spiti Winter Expedition',
      start_location: 'Chandigarh',
      destination: 'Kaza',
      travel_date: '2026-12-01',
      travel_time: '05:00 AM',
      creator_type: 'PROFESSIONAL',
      host_profile_id: 'host_prof_1',
      host_profile: { display_name: 'Himalayan Treks', logo_url: 'https://cdn.example.com/logo.png' },
      price_per_person: 12500,
    };

    const mappedTrip = tripToApi(rawTrip);
    expect(mappedTrip.trip_id).toBe('trip_map_101');
    expect(mappedTrip.is_agency_trip).toBe(true);
    expect(mappedTrip.agency_name).toBe('Himalayan Treks');
    expect(mappedTrip.booking_status).toBe('OPEN');

    const rawMember = {
      trip_id: 'trip_map_101',
      user_id: 'user_mem_1',
      name: 'Rohan Sharma',
      picture: 'https://cdn.example.com/rohan.jpg',
      role: 'HOST',
      status: 'active',
      request_status: 'approved',
      vehicle_type: '4x4 SUV',
      joined_at: new Date('2026-08-01T10:00:00Z'),
      requested_at: new Date('2026-08-01T10:00:00Z'),
    } as any;

    const mappedMember = memberToApi(rawMember);
    expect(mappedMember.role).toBe('ORGANIZER'); // normalizeTripRole converts HOST to ORGANIZER
    expect(mappedMember.vehicle_type).toBe('4x4 SUV');

    const mappedLoc = locToApi({
      trip_id: 'trip_map_101',
      user_id: 'user_mem_1',
      lat: 31.1048,
      lng: 77.1734,
      speed: 45.5,
      heading: 180,
      ts: new Date('2026-08-27T12:00:00Z'),
    });
    expect(mappedLoc.lat).toBe(31.1048);
    expect(mappedLoc.speed).toBe(45.5);
  });

  // --------------------------------------------------------------------------
  // 5. Trip Lifecycle Service (startTrip, completeTrip, cancelTrip)
  // --------------------------------------------------------------------------
  it('[TRP-LIF-01] enforces leader authorization on trip lifecycle state transitions', async () => {
    const origTripFindUnique = prisma.trip.findUnique;
    const origTripUpdate = prisma.trip.update;
    const origTripMemberFindMany = prisma.tripMember.findMany;
    const origPaymentOrderFindMany = prisma.paymentOrder?.findMany;
    const origActivityCreate = prisma.tripActivity?.create;
    const origNotificationCreate = prisma.notification?.create;

    const mockTrip = {
      trip_id: 'trip_life_1',
      leader_id: 'user_real_leader',
      status: 'planning',
      name: 'Ladakh Bike Expedition',
    };

    prisma.trip.findUnique = (async () => mockTrip) as any;
    prisma.trip.update = (async ({ data }: any) => ({ ...mockTrip, ...data })) as any;
    prisma.tripMember.findMany = (async () => []) as any;
    if (prisma.paymentOrder) prisma.paymentOrder.findMany = (async () => []) as any;
    if (prisma.tripActivity) prisma.tripActivity.create = (async () => ({})) as any;
    if (prisma.notification) prisma.notification.create = (async () => ({})) as any;

    try {
      // 1. Unauthorized attempt (user is not leader)
      const nonLeaderUser = { user_id: 'impostor_user', role: 'user', email: 'imp@test.com' } as any;
      const [resFail, errFail] = await startTrip('trip_life_1', nonLeaderUser);
      expect(resFail).toBeNull();
      expect(errFail).toMatch(/only.*leader.*can start/i);

      // 2. Authorized leader starts trip
      const leaderUser = { user_id: 'user_real_leader', role: 'user', email: 'lead@test.com' } as any;
      const [resStart, errStart] = await startTrip('trip_life_1', leaderUser);
      expect(errStart).toBeNull();
      expect(resStart?.ok).toBe(true);

      // 3. Authorized leader completes trip
      const [resComp, errComp] = await completeTrip('trip_life_1', leaderUser);
      expect(errComp).toBeNull();
      expect(resComp?.ok).toBe(true);

      // 4. Authorized leader cancels trip
      const [resCancel, errCancel] = await cancelTrip('trip_life_1', leaderUser);
      expect(errCancel).toBeNull();
      expect(resCancel?.ok).toBe(true);
    } finally {
      prisma.trip.findUnique = origTripFindUnique;
      prisma.trip.update = origTripUpdate;
      prisma.tripMember.findMany = origTripMemberFindMany;
      if (prisma.paymentOrder) prisma.paymentOrder.findMany = origPaymentOrderFindMany;
      if (prisma.tripActivity) prisma.tripActivity.create = origActivityCreate;
      if (prisma.notification) prisma.notification.create = origNotificationCreate;
    }
  });

  // --------------------------------------------------------------------------
  // 6. Trip Membership Service (requestToJoinTrip, removeMember, leaveTrip)
  // --------------------------------------------------------------------------
  it('[TRP-MEM-01] handles auto-join vs capacity limits and membership management', async () => {
    const origTripFindUnique = prisma.trip.findUnique;
    const origMemberFindUnique = prisma.tripMember.findUnique;
    const origMemberCount = prisma.tripMember.count;
    const origTransaction = prisma.$transaction;

    const mockTripAuto = {
      trip_id: 'trip_mem_10',
      invite_code: 'AUTO10',
      leader_id: 'user_host_1',
      status: 'planning',
      join_mode: 'auto',
      max_members: 5,
      joining_open: true,
      price_per_person: null,
    };

    prisma.trip.findUnique = (async () => mockTripAuto) as any;
    prisma.tripMember.findUnique = (async () => null) as any;
    prisma.tripMember.count = (async () => 5) as any; // At capacity
    prisma.$transaction = (async (cb: any) => cb({
      tripMember: {
        count: async () => 5,
      },
    })) as any;

    try {
      const userToJoin = { user_id: 'user_newcomer', name: 'New Traveler', email: 'new@test.com' } as any;
      const [resFull, errFull] = await requestToJoinTrip('AUTO10', userToJoin, 'Bike');
      expect(resFull).toBeNull();
      expect(errFull).toMatch(/maximum capacity|trip is full/i);
    } finally {
      prisma.trip.findUnique = origTripFindUnique;
      prisma.tripMember.findUnique = origMemberFindUnique;
      prisma.tripMember.count = origMemberCount;
      prisma.$transaction = origTransaction;
    }
  });

  it('[TRP-MEM-02] prevents trip leader from leaving without transferring ownership', async () => {
    const origTripFindUnique = prisma.trip.findUnique;
    const origMemberFindUnique = prisma.tripMember.findUnique;

    prisma.trip.findUnique = (async () => ({
      trip_id: 'trip_lead_leave',
      leader_id: 'user_current_lead',
      status: 'planning',
    })) as any;

    prisma.tripMember.findUnique = (async () => ({
      trip_id: 'trip_lead_leave',
      user_id: 'user_current_lead',
      role: 'LEADER',
    })) as any;

    try {
      const leaderUser = { user_id: 'user_current_lead', email: 'lead@test.com' } as any;
      const [res, err] = await leaveTrip('trip_lead_leave', leaderUser);
      expect(res).toBeNull();
      expect(err).toMatch(/leaders cannot leave/i);
    } finally {
      prisma.trip.findUnique = origTripFindUnique;
      prisma.tripMember.findUnique = origMemberFindUnique;
    }
  });

  // --------------------------------------------------------------------------
  // 7. Trip Roles & Ownership Transfer (assignTripRole, transferTripOwnership)
  // --------------------------------------------------------------------------
  it('[TRP-ROL-01] prevents non-leader from assigning roles or transferring ownership', async () => {
    const origTripFindUnique = prisma.trip.findUnique;
    prisma.trip.findUnique = (async () => ({
      trip_id: 'trip_role_test',
      leader_id: 'user_real_owner',
      status: 'planning',
    })) as any;

    try {
      const imposter = { user_id: 'user_fake_owner', email: 'fake@test.com' } as any;
      const [resRole, errRole] = await assignTripRole('trip_role_test', 'user_member_1', 'CO_HOST', imposter);
      expect(resRole).toBeNull();
      expect(errRole).toMatch(/only the trip organizer can assign/i);

      const [resTrans, errTrans] = await transferTripOwnership('trip_role_test', 'user_member_1', imposter);
      expect(resTrans).toBeNull();
      expect(errTrans).toMatch(/only the trip (organizer|leader) can transfer ownership/i);
    } finally {
      prisma.trip.findUnique = origTripFindUnique;
    }
  });

  it('[TRP-ROL-02] executes ownership transfer and regenerates invite codes', async () => {
    const origTripFindUnique = prisma.trip.findUnique;
    const origMemberFindUnique = prisma.tripMember.findUnique;
    const origTransaction = prisma.$transaction;
    const origActivityCreate = prisma.tripActivity?.create;
    const origNotificationCreate = prisma.notification?.create;

    let currentLeaderId = 'user_original_lead';

    prisma.trip.findUnique = (async () => ({
      trip_id: 'trip_transfer_1',
      leader_id: currentLeaderId,
      name: 'Rajasthan Royal Safari',
      status: 'planning',
      invite_code: 'RAJ123',
    })) as any;

    prisma.tripMember.findUnique = (async () => ({
      trip_id: 'trip_transfer_1',
      user_id: 'user_target_lead',
      name: 'Priya Verma',
      status: 'active',
      request_status: 'approved',
      role: 'MEMBER',
    })) as any;

    prisma.$transaction = (async (cb: any) => {
      currentLeaderId = 'user_target_lead';
      return cb({
        trip: {
          update: async () => ({
            trip_id: 'trip_transfer_1',
            leader_id: 'user_target_lead',
            name: 'Rajasthan Royal Safari',
            status: 'planning',
          }),
        },
        tripMember: {
          update: async () => ({}),
        },
        tripActivity: {
          create: async () => ({}),
        },
      });
    }) as any;

    if (prisma.notification) prisma.notification.create = (async () => ({})) as any;

    try {
      const currentLeader = { user_id: 'user_original_lead', email: 'lead@test.com' } as any;
      const [resTransfer, errTransfer] = await transferTripOwnership('trip_transfer_1', 'user_target_lead', currentLeader);
      expect(errTransfer).toBeNull();
      expect(resTransfer?.trip_id).toBe('trip_transfer_1');

      // Regenerate invite code
      prisma.trip.update = (async ({ data }: any) => ({
        trip_id: 'trip_transfer_1',
        leader_id: 'user_target_lead',
        ...data,
      })) as any;

      const [resInvite, errInvite] = await regenerateInviteCode('trip_transfer_1', { user_id: 'user_target_lead' } as any);
      expect(errInvite).toBeNull();
      expect(resInvite?.invite_code).toBeDefined();
    } finally {
      prisma.trip.findUnique = origTripFindUnique;
      prisma.tripMember.findUnique = origMemberFindUnique;
      prisma.$transaction = origTransaction;
      if (prisma.tripActivity) prisma.tripActivity.create = origActivityCreate;
      if (prisma.notification) prisma.notification.create = origNotificationCreate;
    }
  });

  // --------------------------------------------------------------------------
  // 8. Trip Settings & Meeting Points Services
  // --------------------------------------------------------------------------
  it('[TRP-SET-01] updates trip settings with leader validation and manages meeting points', async () => {
    const origTripFindUnique = prisma.trip.findUnique;
    const origTripUpdate = prisma.trip.update;
    const origTripMemberFindUnique = prisma.tripMember.findUnique;
    const origTripMemberFindMany = prisma.tripMember.findMany;
    const origMeetingPointCreate = prisma.meetingPoint.create;
    const origMeetingPointFindMany = prisma.meetingPoint.findMany;
    const origActivityCreate = prisma.tripActivity?.create;
    const origNotificationCreate = prisma.notification?.create;

    prisma.trip.findUnique = (async () => ({
      trip_id: 'trip_settings_1',
      leader_id: 'user_lead_set',
      name: 'Meghalaya Caves & Falls',
      status: 'planning',
      visibility: 'private',
    })) as any;

    prisma.tripMember.findUnique = (async () => ({
      trip_id: 'trip_settings_1',
      user_id: 'user_lead_set',
      role: 'LEADER',
      status: 'active',
      request_status: 'approved',
    })) as any;

    prisma.tripMember.findMany = (async () => []) as any;

    prisma.trip.update = (async ({ data }: any) => ({
      trip_id: 'trip_settings_1',
      leader_id: 'user_lead_set',
      name: 'Meghalaya Caves & Falls',
      ...data,
    })) as any;

    if (prisma.tripActivity) prisma.tripActivity.create = (async () => ({})) as any;
    if (prisma.notification) prisma.notification.create = (async () => ({})) as any;

    prisma.meetingPoint.create = (async ({ data }: any) => ({
      id: 'mp_001',
      ...data,
    })) as any;

    prisma.meetingPoint.findMany = (async () => [
      { id: 'mp_001', trip_id: 'trip_settings_1', name: 'Guwahati Airport T1', type: 'assembly_point', lat: 26.1061, lng: 91.5859 },
    ]) as any;

    try {
      const leader = { user_id: 'user_lead_set', email: 'set@test.com' } as any;

      // Update settings
      const [resSet, errSet] = await updateTripSettings('trip_settings_1', { visibility: 'public', max_members: 18 }, leader);
      expect(errSet).toBeNull();
      expect(resSet?.visibility).toBe('public');

      // Add meeting point
      const [resMP, errMP] = await addMeetingPoint('trip_settings_1', {
        name: 'Guwahati Airport T1',
        type: 'assembly_point',
        lat: 26.1061,
        lng: 91.5859,
      }, leader);
      expect(errMP).toBeNull();
      expect(resMP?.name).toBe('Guwahati Airport T1');

      // List meeting points
      const points = await listMeetingPoints('trip_settings_1');
      expect(points.length).toBe(1);
      expect(points[0].name).toBe('Guwahati Airport T1');
    } finally {
      prisma.trip.findUnique = origTripFindUnique;
      prisma.trip.update = origTripUpdate;
      prisma.tripMember.findUnique = origTripMemberFindUnique;
      prisma.tripMember.findMany = origTripMemberFindMany;
      prisma.meetingPoint.create = origMeetingPointCreate;
      prisma.meetingPoint.findMany = origMeetingPointFindMany;
      if (prisma.tripActivity) prisma.tripActivity.create = origActivityCreate;
      if (prisma.notification) prisma.notification.create = origNotificationCreate;
    }
  });

  // --------------------------------------------------------------------------
  // 9. Invite Code Integrity Verification
  // --------------------------------------------------------------------------
  it('[TRP-INV-01] verifies invite_code inclusion in listUserTrips and flexible validateInvite', async () => {
    const origTripMemberFindMany = prisma.tripMember.findMany;
    const origTripMemberGroupBy = prisma.tripMember.groupBy;
    const origTripFindUnique = prisma.trip.findUnique;
    const origPaymentOrderGroupBy = prisma.paymentOrder.groupBy;
    const origPaymentOrderAggregate = prisma.paymentOrder.aggregate;
    const origTripMemberCount = prisma.tripMember.count;

    prisma.tripMember.findMany = (async () => [
      {
        user_id: 'user_test_invite',
        trip_id: 'trip_123',
        request_status: 'approved',
        role: 'leader',
        joined_at: new Date(),
        trip: {
          trip_id: 'trip_123',
          name: 'Goa Roadtrip',
          invite_code: 'ZI_KZUOR',
          status: 'planning',
          visibility: 'public',
          join_mode: 'auto',
          leader_id: 'user_test_invite',
          leader: { name: 'Lead User', picture: null },
          host_profile: null,
          creator_type: 'INDIVIDUAL',
        },
      },
    ]) as any;

    prisma.tripMember.groupBy = (async () => []) as any;
    prisma.paymentOrder.groupBy = (async () => []) as any;

    try {
      const userTrips = await listUserTrips('user_test_invite');
      expect(userTrips.length).toBe(1);
      expect(userTrips[0].invite_code).toBe('ZI_KZUOR');

      // Test validateInvite finds by invite_code
      prisma.trip.findUnique = (async ({ where }: any) => {
        if (where?.invite_code === 'ZI_KZUOR' || where?.trip_id === 'trip_123') {
          return {
            trip_id: 'trip_123',
            name: 'Goa Roadtrip',
            invite_code: 'ZI_KZUOR',
            status: 'planning',
            leader_id: 'user_test_invite',
            max_members: 10,
          };
        }
        return null;
      }) as any;
      prisma.paymentOrder.aggregate = (async () => ({ _sum: { ticket_count: 0 } })) as any;
      prisma.tripMember.count = (async () => 1) as any;

      const validated = await validateInvite('ZI_KZUOR');
      expect(validated).not.toBeNull();
      expect(validated?.invite_code).toBe('ZI_KZUOR');

      // A trip id resolves the trip but must not reveal the invite code to outsiders
      const validatedById = await validateInvite('trip_123');
      expect(validatedById).not.toBeNull();
      expect(validatedById?.invite_code).toBeNull();

      const origMemberFindUnique = prisma.tripMember.findUnique;
      prisma.tripMember.findUnique = (async () => null) as any;
      try {
        const validatedByLeader = await validateInvite('trip_123', 'user_test_invite');
        expect(validatedByLeader?.invite_code).toBe('ZI_KZUOR');
      } finally {
        prisma.tripMember.findUnique = origMemberFindUnique;
      }
    } finally {
      prisma.tripMember.findMany = origTripMemberFindMany;
      prisma.tripMember.groupBy = origTripMemberGroupBy;
      prisma.trip.findUnique = origTripFindUnique;
      prisma.paymentOrder.groupBy = origPaymentOrderGroupBy;
      prisma.paymentOrder.aggregate = origPaymentOrderAggregate;
      prisma.tripMember.count = origTripMemberCount;
    }
  });
});
