vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import {
  BusinessTeamService,
  ROLE_CAPABILITY_MATRIX,
  type BusinessRole,
  type BusinessAction,
} from '../src/modules/business/business-team.service.js';
import { ToursService } from '../src/modules/tours/tours.service.js';
import { DeparturesService } from '../src/modules/tours/departures.service.js';

describe('[AUDIT-S08] Granular RBAC Matrix & Privilege Enforcement', () => {
  const hostId = 'host_rbac_test_1';
  const ownerUserId = 'usr_owner_1';
  const adminUserId = 'usr_admin_1';
  const managerUserId = 'usr_manager_1';
  const staffUserId = 'usr_staff_1';
  const financeUserId = 'usr_finance_1';
  const strangerUserId = 'usr_stranger_1';

  const ownerToken = signAccessToken(ownerUserId, 'owner@testagency.com');
  const adminToken = signAccessToken(adminUserId, 'admin@testagency.com');
  const managerToken = signAccessToken(managerUserId, 'manager@testagency.com');
  const staffToken = signAccessToken(staffUserId, 'staff@testagency.com');
  const financeToken = signAccessToken(financeUserId, 'finance@testagency.com');
  const strangerToken = signAccessToken(strangerUserId, 'stranger@other.com');

  const mockBusiness = {
    host_id: hostId,
    user_id: ownerUserId,
    display_name: 'Himalayan Highs Travel',
    legal_business_name: 'Himalayan Highs Pvt Ltd',
    professional_type: 'TOUR_OPERATOR',
    status: 'approved',
  };

  const mockMembers: Record<string, { role: BusinessRole; status: 'ACTIVE' | 'INVITED' | 'SUSPENDED' }> = {
    [adminUserId]: { role: 'ADMIN', status: 'ACTIVE' },
    [managerUserId]: { role: 'MANAGER', status: 'ACTIVE' },
    [staffUserId]: { role: 'STAFF', status: 'ACTIVE' },
    [financeUserId]: { role: 'FINANCE', status: 'ACTIVE' },
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(prisma));
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as any);
    vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.seatHold, 'aggregate').mockResolvedValue({ _sum: { seats_count: 0 } } as any);


    // Default mock for hostProfile.findUnique
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async ({ where, include }: any) => {
      if (where.host_id === hostId) {
        const targetUserId = include?.members?.where?.user_id;
        const matchedMember = targetUserId && mockMembers[targetUserId]
          ? [{ id: `bm_${targetUserId}`, host_id: hostId, user_id: targetUserId, ...mockMembers[targetUserId] }]
          : [];
        return {
          ...mockBusiness,
          members: matchedMember,
        } as any;
      }
      return null;
    });

    // Default mock for user.findUnique
    vi.spyOn(prisma.user, 'findUnique').mockImplementation(async ({ where }: any) => {
      const uid = where.user_id;
      if (uid) {
        return {
          user_id: uid,
          name: `User ${uid}`,
          email: `${uid}@testagency.com`,
          role: 'host',
          account_status: 'ACTIVE',
        } as any;
      }
      return null;
    });
  });

  // --------------------------------------------------------------------------
  // 1. UNIT: Capability Matrix Definition
  // --------------------------------------------------------------------------
  it('[S08-01] ROLE_CAPABILITY_MATRIX accurately segregates capabilities across roles', () => {
    // STAFF capabilities: strictly operational & booking view
    expect(BusinessTeamService.hasCapability('STAFF', 'DEPARTURE_OPERATE')).toBe(true);
    expect(BusinessTeamService.hasCapability('STAFF', 'BOOKING_VIEW')).toBe(true);
    expect(BusinessTeamService.hasCapability('STAFF', 'TOUR_CREATE')).toBe(false);
    expect(BusinessTeamService.hasCapability('STAFF', 'TOUR_UPDATE')).toBe(false);
    expect(BusinessTeamService.hasCapability('STAFF', 'TOUR_DELETE')).toBe(false);
    expect(BusinessTeamService.hasCapability('STAFF', 'DEPARTURE_SCHEDULE')).toBe(false);
    expect(BusinessTeamService.hasCapability('STAFF', 'DEPARTURE_STATUS')).toBe(false);
    expect(BusinessTeamService.hasCapability('STAFF', 'FINANCE_VIEW')).toBe(false);
    expect(BusinessTeamService.hasCapability('STAFF', 'FINANCE_MANAGE')).toBe(false);
    expect(BusinessTeamService.hasCapability('STAFF', 'TEAM_VIEW')).toBe(false);
    expect(BusinessTeamService.hasCapability('STAFF', 'TEAM_MANAGE')).toBe(false);
    expect(BusinessTeamService.hasCapability('STAFF', 'KYC_MANAGE')).toBe(false);

    // MANAGER capabilities: operational tour & departure management, but NO hard delete or finance
    expect(BusinessTeamService.hasCapability('MANAGER', 'TOUR_CREATE')).toBe(true);
    expect(BusinessTeamService.hasCapability('MANAGER', 'TOUR_UPDATE')).toBe(true);
    expect(BusinessTeamService.hasCapability('MANAGER', 'DEPARTURE_SCHEDULE')).toBe(true);
    expect(BusinessTeamService.hasCapability('MANAGER', 'DEPARTURE_STATUS')).toBe(true);
    expect(BusinessTeamService.hasCapability('MANAGER', 'DEPARTURE_OPERATE')).toBe(true);
    expect(BusinessTeamService.hasCapability('MANAGER', 'BOOKING_VIEW')).toBe(true);
    expect(BusinessTeamService.hasCapability('MANAGER', 'TEAM_VIEW')).toBe(true);
    expect(BusinessTeamService.hasCapability('MANAGER', 'TOUR_DELETE')).toBe(false);
    expect(BusinessTeamService.hasCapability('MANAGER', 'FINANCE_VIEW')).toBe(false);
    expect(BusinessTeamService.hasCapability('MANAGER', 'FINANCE_MANAGE')).toBe(false);
    expect(BusinessTeamService.hasCapability('MANAGER', 'TEAM_MANAGE')).toBe(false);
    expect(BusinessTeamService.hasCapability('MANAGER', 'KYC_MANAGE')).toBe(false);

    // FINANCE capabilities: financials and bookings only
    expect(BusinessTeamService.hasCapability('FINANCE', 'FINANCE_VIEW')).toBe(true);
    expect(BusinessTeamService.hasCapability('FINANCE', 'FINANCE_MANAGE')).toBe(true);
    expect(BusinessTeamService.hasCapability('FINANCE', 'BOOKING_VIEW')).toBe(true);
    expect(BusinessTeamService.hasCapability('FINANCE', 'TOUR_CREATE')).toBe(false);
    expect(BusinessTeamService.hasCapability('FINANCE', 'TOUR_DELETE')).toBe(false);
    expect(BusinessTeamService.hasCapability('FINANCE', 'DEPARTURE_SCHEDULE')).toBe(false);
    expect(BusinessTeamService.hasCapability('FINANCE', 'TEAM_MANAGE')).toBe(false);

    // OWNER & ADMIN: Full operational capabilities
    expect(BusinessTeamService.hasCapability('OWNER', 'TOUR_DELETE')).toBe(true);
    expect(BusinessTeamService.hasCapability('OWNER', 'TEAM_MANAGE')).toBe(true);
    expect(BusinessTeamService.hasCapability('ADMIN', 'TOUR_DELETE')).toBe(true);
    expect(BusinessTeamService.hasCapability('ADMIN', 'FINANCE_MANAGE')).toBe(true);
  });

  // --------------------------------------------------------------------------
  // 2. UNIT: assertPermission Service Enforcement
  // --------------------------------------------------------------------------
  it('[S08-02] assertPermission enforces granular action capabilities and blocks unauthorized roles', async () => {
    // Owner succeeds on anything
    await expect(BusinessTeamService.assertPermission(hostId, ownerUserId, 'TOUR_DELETE')).resolves.toBeDefined();
    await expect(BusinessTeamService.assertPermission(hostId, ownerUserId, 'FINANCE_MANAGE')).resolves.toBeDefined();

    // Manager can create tours, but cannot delete tours or manage finance
    await expect(BusinessTeamService.assertPermission(hostId, managerUserId, 'TOUR_CREATE')).resolves.toBeDefined();
    await expect(
      BusinessTeamService.assertPermission(hostId, managerUserId, 'TOUR_DELETE')
    ).rejects.toThrow(/Forbidden: Role MANAGER is not permitted to perform TOUR_DELETE/);
    await expect(
      BusinessTeamService.assertPermission(hostId, managerUserId, 'FINANCE_MANAGE')
    ).rejects.toThrow(/Forbidden: Role MANAGER is not permitted to perform FINANCE_MANAGE/);

    // Staff can operate, but cannot create tours, schedule departures, or access finance
    await expect(BusinessTeamService.assertPermission(hostId, staffUserId, 'DEPARTURE_OPERATE')).resolves.toBeDefined();
    await expect(
      BusinessTeamService.assertPermission(hostId, staffUserId, 'TOUR_CREATE')
    ).rejects.toThrow(/Forbidden: Role STAFF is not permitted to perform TOUR_CREATE/);
    await expect(
      BusinessTeamService.assertPermission(hostId, staffUserId, 'DEPARTURE_SCHEDULE')
    ).rejects.toThrow(/Forbidden: Role STAFF is not permitted to perform DEPARTURE_SCHEDULE/);
    await expect(
      BusinessTeamService.assertPermission(hostId, staffUserId, 'FINANCE_MANAGE')
    ).rejects.toThrow(/Forbidden: Role STAFF is not permitted to perform FINANCE_MANAGE/);

    // Non-member / Stranger is rejected outright
    await expect(
      BusinessTeamService.assertPermission(hostId, strangerUserId, 'DEPARTURE_OPERATE')
    ).rejects.toThrow(/Unauthorized: Insufficient business permissions/);
  });

  // --------------------------------------------------------------------------
  // 3. HTTP: Tour Management Endpoints RBAC
  // --------------------------------------------------------------------------
  it('[S08-03] HTTP: POST /api/tours/business/:hostId permits MANAGER, blocks STAFF with 403', async () => {
    const app = await buildApp();

    vi.spyOn(prisma.tour, 'create').mockResolvedValue({
      tour_id: 'tour_new_1',
      host_id: hostId,
      title: 'Everest Trek',
      slug: 'everest-trek',
      status: 'DRAFT',
    } as any);

    // 1. Manager succeeds in creating a tour
    const managerRes = await app.inject({
      method: 'POST',
      url: `/api/tours/business/${hostId}`,
      headers: { authorization: `Bearer ${managerToken}` },
      payload: { title: 'Everest Trek', status: 'DRAFT' },
    });
    expect(managerRes.statusCode).toBe(200);

    // 2. Staff is rejected with 403 Forbidden
    const staffRes = await app.inject({
      method: 'POST',
      url: `/api/tours/business/${hostId}`,
      headers: { authorization: `Bearer ${staffToken}` },
      payload: { title: 'Unauthorized Staff Tour', status: 'DRAFT' },
    });
    expect(staffRes.statusCode).toBe(403);
    const staffBody = JSON.parse(staffRes.body);
    expect(staffBody.detail || staffBody.message).toMatch(/Role STAFF is not permitted to perform TOUR_CREATE/);
  });

  it('[S08-04] HTTP: DELETE /api/tours/business/:hostId/:tourId permits ADMIN, blocks MANAGER and STAFF with 403', async () => {
    const app = await buildApp();

    vi.spyOn(prisma.tour, 'findFirst').mockResolvedValue({
      tour_id: 'tour_del_1',
      host_id: hostId,
      title: 'Old Tour',
      status: 'DRAFT',
    } as any);

    vi.spyOn(prisma.tour, 'update').mockResolvedValue({
      tour_id: 'tour_del_1',
      status: 'ARCHIVED',
    } as any);

    // 1. Admin succeeds in archiving tour
    const adminRes = await app.inject({
      method: 'DELETE',
      url: `/api/tours/business/${hostId}/tour_del_1`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminRes.statusCode).toBe(200);

    // 2. Manager is rejected with 403 (cannot delete catalog assets)
    const managerRes = await app.inject({
      method: 'DELETE',
      url: `/api/tours/business/${hostId}/tour_del_1`,
      headers: { authorization: `Bearer ${managerToken}` },
    });
    expect(managerRes.statusCode).toBe(403);
    const mgrBody = JSON.parse(managerRes.body);
    expect(mgrBody.detail || mgrBody.message).toMatch(/Role MANAGER is not permitted to perform TOUR_DELETE/);

    // 3. Staff is rejected with 403
    const staffRes = await app.inject({
      method: 'DELETE',
      url: `/api/tours/business/${hostId}/tour_del_1`,
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(staffRes.statusCode).toBe(403);
  });

  // --------------------------------------------------------------------------
  // 4. HTTP: Departure Scheduling & Status RBAC
  // --------------------------------------------------------------------------
  it('[S08-05] HTTP: Departure scheduling and status update blocks STAFF with 403', async () => {
    const app = await buildApp();

    vi.spyOn(prisma.tour, 'findFirst').mockResolvedValue({
      tour_id: 'tour_1',
      host_id: hostId,
      title: 'Himalaya Tour',
    } as any);

    vi.spyOn(prisma.departure, 'create').mockResolvedValue({
      departure_id: 'dep_1',
      tour_id: 'tour_1',
      price_paise: 500000n,
      status: 'OPEN',
    } as any);

    vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({
      departure_id: 'dep_1',
      tour: { host_id: hostId },
      status: 'OPEN',
    } as any);

    vi.spyOn(prisma.departure, 'update').mockResolvedValue({
      departure_id: 'dep_1',
      status: 'CLOSED',
      price_paise: 500000n,
    } as any);

    // Staff scheduling a departure -> 403
    const staffCreateDepRes = await app.inject({
      method: 'POST',
      url: `/api/tours/business/${hostId}/tour_1/departures`,
      headers: { authorization: `Bearer ${staffToken}` },
      payload: {
        start_date: '2026-10-01',
        end_date: '2026-10-07',
        price_paise: 500000,
        total_seats: 12,
      },
    });
    expect(staffCreateDepRes.statusCode).toBe(403);
    const staffCreateBody = JSON.parse(staffCreateDepRes.body);
    expect(staffCreateBody.detail || staffCreateBody.message).toMatch(/Role STAFF is not permitted to perform DEPARTURE_SCHEDULE/);

    // Staff updating departure status -> 403
    const staffStatusRes = await app.inject({
      method: 'PATCH',
      url: `/api/tours/business/mine/departures/dep_1/status`,
      headers: { authorization: `Bearer ${staffToken}` },
      payload: { status: 'CANCELLED' },
    });
    expect(staffStatusRes.statusCode).toBe(403);
    const staffStatusBody = JSON.parse(staffStatusRes.body);
    expect(staffStatusBody.detail || staffStatusBody.message).toMatch(/Role STAFF is not permitted to perform DEPARTURE_STATUS/);

    // Manager updating departure status -> 200
    const mgrStatusRes = await app.inject({
      method: 'PATCH',
      url: `/api/tours/business/mine/departures/dep_1/status`,
      headers: { authorization: `Bearer ${managerToken}` },
      payload: { status: 'CLOSED' },
    });
    expect(mgrStatusRes.statusCode).toBe(200);
  });

  // --------------------------------------------------------------------------
  // 5. HTTP: Financial & Bank Accounts RBAC
  // --------------------------------------------------------------------------
  it('[S08-06] HTTP: Bank account endpoints permit FINANCE and ADMIN, block STAFF and MANAGER with 403', async () => {
    const app = await buildApp();

    vi.spyOn(prisma.hostBankAccount, 'findMany').mockResolvedValue([
      {
        account_id: 'bank_1',
        host_id: hostId,
        user_id: ownerUserId,
        bank_name: 'HDFC Bank',
        bank_account_number: '1234567890',
        ifsc_code: 'HDFC0001234',
        account_holder_name: 'Himalayan Highs',
        is_primary: true,
        verification_status: 'verified',
        is_deleted: false,
      } as any,
    ]);

    // 1. Finance role can view bank accounts
    const finRes = await app.inject({
      method: 'GET',
      url: `/api/business/${hostId}/bank-accounts`,
      headers: { authorization: `Bearer ${financeToken}` },
    });
    expect(finRes.statusCode).toBe(200);

    // 2. Staff is blocked from viewing bank accounts
    const staffGetRes = await app.inject({
      method: 'GET',
      url: `/api/business/${hostId}/bank-accounts`,
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(staffGetRes.statusCode).toBe(403);

    // 3. Manager is blocked from mutating bank accounts
    const mgrAddRes = await app.inject({
      method: 'POST',
      url: `/api/business/${hostId}/bank-accounts`,
      headers: { authorization: `Bearer ${managerToken}` },
      payload: {
        account_holder_name: 'Unauthorized Manager',
        bank_account_number: '9876543210',
        ifsc_code: 'HDFC0001234',
      },
    });
    expect(mgrAddRes.statusCode).toBe(403);
    const mgrAddBody = JSON.parse(mgrAddRes.body);
    expect(mgrAddBody.detail || mgrAddBody.message).toMatch(/Role MANAGER is not permitted to perform FINANCE_MANAGE/);

    // 4. Staff calling /api/agency/bank-accounts is blocked with 403
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(mockBusiness as any);
    const agencyStaffBankRes = await app.inject({
      method: 'GET',
      url: `/api/agency/bank-accounts`,
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(agencyStaffBankRes.statusCode).toBe(403);
  });

  // --------------------------------------------------------------------------
  // 6. HTTP: Team Management & Owner Protection RBAC
  // --------------------------------------------------------------------------
  it('[S08-07] HTTP: Team management blocks non-admins; prevents ADMIN from assigning or modifying OWNER role', async () => {
    const app = await buildApp();

    // 1. Staff and Manager blocked from inviting team members
    const staffTeamRes = await app.inject({
      method: 'POST',
      url: `/api/business/${hostId}/team`,
      headers: { authorization: `Bearer ${staffToken}` },
      payload: { user_email: 'newuser@test.com', role: 'STAFF' },
    });
    expect(staffTeamRes.statusCode).toBe(403);

    const mgrTeamRes = await app.inject({
      method: 'POST',
      url: `/api/business/${hostId}/team`,
      headers: { authorization: `Bearer ${managerToken}` },
      payload: { user_email: 'newuser@test.com', role: 'STAFF' },
    });
    expect(mgrTeamRes.statusCode).toBe(403);

    // 2. Admin cannot assign OWNER role (only OWNER can)
    vi.spyOn(prisma.user, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.email === 'candidate@test.com') {
        return { user_id: 'usr_candidate_1', email: 'candidate@test.com' } as any;
      }
      return { user_id: adminUserId, email: 'admin@testagency.com', role: 'host', account_status: 'ACTIVE' } as any;
    });

    const adminAssignOwnerRes = await app.inject({
      method: 'POST',
      url: `/api/business/${hostId}/team`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { user_email: 'candidate@test.com', role: 'OWNER' },
    });
    expect(adminAssignOwnerRes.statusCode).toBe(403);
    const assignOwnerBody = JSON.parse(adminAssignOwnerRes.body);
    expect(assignOwnerBody.detail || assignOwnerBody.message).toMatch(/Only the primary business owner can assign the OWNER role/);

    // 3. Admin cannot demote OWNER
    const adminDemoteOwnerRes = await app.inject({
      method: 'PATCH',
      url: `/api/business/${hostId}/team/${ownerUserId}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { role: 'STAFF' },
    });
    expect(adminDemoteOwnerRes.statusCode).toBe(400);
    const demoteOwnerBody = JSON.parse(adminDemoteOwnerRes.body);
    expect(demoteOwnerBody.detail || demoteOwnerBody.message).toMatch(/Cannot demote the primary business owner/);
  });

  // --------------------------------------------------------------------------
  // 7. Day-of-Travel Operations Access for STAFF
  // --------------------------------------------------------------------------
  it('[S08-08] STAFF can perform day-of-travel operations: manifest viewing and check-in', async () => {
    // 1. Staff possesses DEPARTURE_OPERATE capability
    expect(BusinessTeamService.hasCapability('STAFF', 'DEPARTURE_OPERATE')).toBe(true);

    // 2. verifyBusinessOperator permits STAFF for operational execution
    const operatorRes = await BusinessTeamService.verifyBusinessOperator(hostId, staffUserId);
    expect(operatorRes.host_id).toBe(hostId);

    // 3. assertPermission with DEPARTURE_OPERATE succeeds for STAFF
    await expect(
      BusinessTeamService.assertPermission(hostId, staffUserId, 'DEPARTURE_OPERATE')
    ).resolves.toBeDefined();
  });
});
