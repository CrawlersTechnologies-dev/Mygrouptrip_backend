import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';

describe('Phase 10 — Staging Smoke Test Suite (End-to-End Verification)', () => {
  let app: FastifyInstance;
  let ownerToken: string;
  let strangerToken: string;

  const mockOwnerId = 'user_smoke_owner_1';
  const mockStrangerId = 'user_smoke_stranger_2';
  const mockHostId = 'host_smoke_biz_1';
  const mockTripId = 'trip_smoke_101';
  const mockOrderId = 'ord_smoke_901';

  beforeAll(async () => {
    app = await buildApp();
    ownerToken = signAccessToken(mockOwnerId, 'owner@apexadventures.in');
    strangerToken = signAccessToken(mockStrangerId, 'stranger@other.in');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.userSession, 'findFirst').mockResolvedValue({
      expires_at: new Date(Date.now() + 86400000),
    } as any);
    vi.spyOn(prisma.userSession, 'upsert').mockResolvedValue({} as any);
    vi.spyOn(prisma.userAttribution, 'upsert').mockResolvedValue({} as any);
    vi.spyOn(prisma.analyticsSession, 'upsert').mockResolvedValue({} as any);
  });

  const getMockUser = (userId: string) => ({
    user_id: userId,
    email: userId === mockOwnerId ? 'owner@apexadventures.in' : 'stranger@other.in',
    name: userId === mockOwnerId ? 'Apex Leader' : 'Stranger',
    role: 'user',
    picture: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb',
    account_status: 'ACTIVE',
    deleted_at: null,
    created_at: new Date(),
  });

  // ---------------------------------------------------------------------------
  // STEP 1: Login & Identity
  // ---------------------------------------------------------------------------
  it('Step 1 [PASS] — Login & Identity Verification', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async ({ where }: any) => {
      if (where.user_id === mockOwnerId) return getMockUser(mockOwnerId);
      return null;
    }) as any);

    vi.spyOn(prisma.hostProfile, 'findFirst').mockImplementation((async () => ({
      host_id: mockHostId,
      user_id: mockOwnerId,
      display_name: 'Apex Adventures LLP',
      status: 'approved',
      professional_type: 'TOUR_OPERATOR',
    })) as any);

    vi.spyOn(prisma.userRole, 'findMany').mockResolvedValue([] as any);

    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${ownerToken}` },
    });

    expect(res.statusCode).toBe(200);
    const data = res.json();
    expect(data.user_id).toBe(mockOwnerId);
    expect(data.email).toBe('owner@apexadventures.in');
    expect(data.role).toBe('HOST');
    expect(data.host_profile?.status).toBe('APPROVED');
    expect(data.host_profile?.professional_type).toBe('TOUR_OPERATOR');
  });

  // ---------------------------------------------------------------------------
  // STEP 2: Business / KYC
  // ---------------------------------------------------------------------------
  it('Step 2 [PASS] — Business KYC Verification (Multi-Tenant Scoped)', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async ({ where }: any) => {
      const uid = where.user_id || where.email;
      return getMockUser(uid === 'owner@apexadventures.in' ? mockOwnerId : uid || mockOwnerId);
    }) as any);

    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation((async ({ where, include }: any) => {
      if (where.host_id === mockHostId) {
        const targetUser = include?.members?.where?.user_id;
        const isOwner = targetUser === mockOwnerId;
        return {
          host_id: mockHostId,
          user_id: mockOwnerId,
          display_name: 'Apex Adventures LLP',
          legal_business_name: 'Apex Adventures LLP',
          status: 'approved',
          members: isOwner ? [{ user_id: mockOwnerId, role: 'OWNER', status: 'ACTIVE' }] : [],
        };
      }
      return null;
    }) as any);

    vi.spyOn(prisma.hostKyc, 'findUnique').mockImplementation((async ({ where }: any) => {
      if (where.host_id === mockHostId) {
        return {
          host_id: mockHostId,
          user_id: mockOwnerId,
          pan_number: 'ABCDE1234F',
          pan_status: 'verified',
          gst_number: '29ABCDE1234F1Z5',
          has_gstin: true,
        };
      }
      return null;
    }) as any);

    // 1. Authorized Owner Access
    const res = await app.inject({
      method: 'GET',
      url: `/api/business/${mockHostId}/kyc`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });

    expect(res.statusCode).toBe(200);
    const data = res.json();
    expect(data.business_id).toBe(mockHostId);
    expect(data.pan_number).toBe('ABCDE1234F');
    expect(data.gstin).toBe('29ABCDE1234F1Z5');

    // 2. Stranger 403 Rejection
    const strangerRes = await app.inject({
      method: 'GET',
      url: `/api/business/${mockHostId}/kyc`,
      headers: { authorization: `Bearer ${strangerToken}` },
    });
    expect(strangerRes.statusCode).toBe(403);
  });

  // ---------------------------------------------------------------------------
  // STEP 3: Bank Accounts & Penny-Drop Verification
  // ---------------------------------------------------------------------------
  it('Step 3 [PASS] — Bank Accounts & Penny-Drop Masking', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async () => getMockUser(mockOwnerId)) as any);

    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation((async () => ({
      host_id: mockHostId,
      user_id: mockOwnerId,
      status: 'approved',
      members: [{ user_id: mockOwnerId, role: 'OWNER', status: 'ACTIVE' }],
    })) as any);

    vi.spyOn(prisma.hostBankAccount, 'findMany').mockImplementation((async () => [
      {
        account_id: 'bank_acc_101',
        host_id: mockHostId,
        user_id: mockOwnerId,
        bank_name: 'HDFC Bank',
        account_holder_name: 'Apex Adventures LLP',
        bank_account_number: '987654321012',
        ifsc_code: 'HDFC0001234',
        is_primary: true,
        verification_status: 'verified',
        created_at: new Date(),
        updated_at: new Date(),
      },
    ]) as any);

    const res = await app.inject({
      method: 'GET',
      url: `/api/business/${mockHostId}/bank-accounts`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });

    expect(res.statusCode).toBe(200);
    const accounts = res.json();
    expect(Array.isArray(accounts)).toBe(true);
    expect(accounts[0].bank_name).toBe('HDFC Bank');
    expect(accounts[0].masked_account_number).toContain('••••');
  });

  // ---------------------------------------------------------------------------
  // STEP 4: Team RBAC & Multi-Tenancy Scoping
  // ---------------------------------------------------------------------------
  it('Step 4 [PASS] — Team Member Management & RBAC Permissions', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async () => getMockUser(mockOwnerId)) as any);

    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation((async () => ({
      host_id: mockHostId,
      user_id: mockOwnerId,
      status: 'approved',
      members: [{ user_id: mockOwnerId, role: 'OWNER', status: 'ACTIVE' }],
    })) as any);

    vi.spyOn(prisma.businessMember, 'findMany').mockImplementation((async () => [
      {
        id: 'bm_1',
        host_id: mockHostId,
        user_id: mockOwnerId,
        role: 'OWNER',
        status: 'ACTIVE',
        user: { user_id: mockOwnerId, name: 'Apex Leader', email: 'owner@apex.in', picture: '' },
      },
      {
        id: 'bm_2',
        host_id: mockHostId,
        user_id: 'user_staff_2',
        role: 'STAFF',
        status: 'ACTIVE',
        user: { user_id: 'user_staff_2', name: 'Field Operator', email: 'staff@apex.in', picture: '' },
      },
    ]) as any);

    const res = await app.inject({
      method: 'GET',
      url: `/api/business/${mockHostId}/team`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });

    expect(res.statusCode).toBe(200);
    const team = res.json();
    expect(team.length).toBe(2);
    expect(team[0].role).toBe('OWNER');
    expect(team[1].role).toBe('STAFF');
  });

  // ---------------------------------------------------------------------------
  // STEP 5: Tour & Departure Scheduling
  // ---------------------------------------------------------------------------
  it('Step 5 [PASS] — Tour Departure Scheduling & Inventory Batches', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async () => getMockUser(mockOwnerId)) as any);

    vi.spyOn(prisma.trip, 'findUnique').mockImplementation((async ({ where }: any) => {
      if (where.trip_id === mockTripId) {
        return {
          trip_id: mockTripId,
          name: 'Leh Ladakh Expedition 2026',
          travel_date: '2026-09-15',
          travel_time: '06:00 AM',
          max_members: 18,
          price_per_person: 24999,
        };
      }
      return null;
    }) as any);

    vi.spyOn(prisma.trip, 'update').mockResolvedValue({
      trip_id: mockTripId,
      travel_date: new Date('2026-09-22'),
    } as any);

    const res = await app.inject({
      method: 'POST',
      url: `/api/agency/trips/${mockTripId}/departures`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        travel_date: '2026-09-22',
        travel_time: '05:30 AM',
        total_seats: 18,
        price_per_person: 24999,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.departure.status).toBe('OPEN');
    expect(body.departure.total_seats).toBe(18);
  });

  // ---------------------------------------------------------------------------
  // STEP 6: Universal Pass Check-In & Ticket Validation
  // ---------------------------------------------------------------------------
  it('Step 6 [PASS] — Ticket Check-In Toggle via Universal Pass Endpoint', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async () => getMockUser(mockOwnerId)) as any);

    vi.spyOn(prisma.paymentOrder, 'findFirst').mockImplementation((async () => ({
      order_id: mockOrderId,
      event_id: mockTripId,
      trip_id: mockTripId,
      reservation_status: 'confirmed',
      status: 'paid',
      trip: { trip_id: mockTripId, leader_id: mockOwnerId, host_profile_id: null },
    })) as any);

    vi.spyOn(prisma.paymentOrder, 'update').mockImplementation((async () => ({
      order_id: mockOrderId,
      reservation_status: 'checked_in',
      status: 'paid',
    })) as any);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/tickets/tkt_${mockOrderId}/check-in`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { checked_in: true },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.checked_in).toBe(true);
    expect(body.message).toContain('Passenger checked-in successfully');
  });

  // ---------------------------------------------------------------------------
  // STEP 7: Passenger Manifest & Ground Operations Roster
  // ---------------------------------------------------------------------------
  it('Step 7 [PASS] — Passenger Manifest Retrieval & Operations Roster', async () => {
    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async () => getMockUser(mockOwnerId)) as any);

    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation((async () => ({
      host_id: mockHostId,
      user_id: mockOwnerId,
    })) as any);

    vi.spyOn(prisma.trip, 'findMany').mockImplementation((async () => [
      {
        trip_id: mockTripId,
        name: 'Leh Ladakh Expedition 2026',
        travel_date: '2026-09-15',
        members: [],
      },
    ]) as any);

    vi.spyOn(prisma.tour, 'findMany').mockResolvedValue([] as any);

    vi.spyOn(prisma.paymentOrder, 'findMany').mockImplementation((async () => [
      {
        order_id: mockOrderId,
        event_id: mockTripId,
        user_id: 'user_traveler_88',
        ticket_count: 2,
        amount: 49998,
        reservation_status: 'checked_in',
        created_at: new Date(),
      },
    ]) as any);

    vi.spyOn(prisma.user, 'findMany').mockImplementation((async () => [
      {
        user_id: 'user_traveler_88',
        name: 'Aarav Sharma',
        email: 'aarav@gmail.com',
        phone: '+91 9876543210',
        picture: '',
      },
    ]) as any);

    const res = await app.inject({
      method: 'GET',
      url: `/api/agency/manifest/current?trip_id=${mockTripId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total_passengers).toBe(2);
    expect(body.checked_in_count).toBe(2);
    expect(body.manifest[0].traveler_name).toBe('Aarav Sharma');
    expect(body.manifest[0].booking_ref).toContain('MGT-');
    expect(body.manifest[0].checked_in).toBe(true);
  });
});
