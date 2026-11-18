import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken, verifyAccessToken } from '../src/utils/jwt.js';
import { authenticateFromToken } from '../src/middleware/auth.js';
import { IdentityService } from '../src/modules/auth/identity.service.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { buildApp } from '../src/app.js';

describe('P0 & P1 Regression: Server-Authoritative Token Promotion & Domain Separation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Server-Authoritative PROFILE_SETUP Token Promotion in auth middleware', () => {
    it('promotes PROFILE_SETUP token to FULL_SESSION when HostProfile is approved', async () => {
      const token = signAccessToken('usr_approved_host_1', 'host1@example.com', 'PROFILE_SETUP');
      const decoded = verifyAccessToken(token);
      expect(decoded?.token_type).toBe('PROFILE_SETUP');

      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_approved_host_1',
        email: 'host1@example.com',
        name: 'Approved Operator',
        phone: '+919876543210',
        role: 'user',
        created_at: new Date(),
        host_profile: {
          host_id: 'host_prof_1',
          status: 'approved',
          bio: 'Licensed Operator',
        },
        business_memberships: [],
      } as any);

      const user = await authenticateFromToken(token);
      expect(user).not.toBeNull();
      expect(user?.is_verified_host).toBe(true);
      expect(user?.token_type).toBe('FULL_SESSION');
    });

    it('promotes PROFILE_SETUP token to FULL_SESSION when user is active member of an approved operator', async () => {
      const token = signAccessToken('usr_member_1', 'member1@example.com', 'PROFILE_SETUP');

      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_member_1',
        email: 'member1@example.com',
        name: 'Team Member',
        phone: '+919876543211',
        role: 'user',
        created_at: new Date(),
        host_profile: null,
        business_memberships: [
          {
            host: { host_id: 'host_agency_corp', status: 'approved' },
          },
        ],
      } as any);

      const user = await authenticateFromToken(token);
      expect(user).not.toBeNull();
      expect(user?.is_verified_host).toBe(true);
      expect(user?.token_type).toBe('FULL_SESSION');
    });

    it('preserves PROFILE_SETUP restriction when HostProfile is under_review or draft', async () => {
      const token = signAccessToken('usr_pending_host', 'pending@example.com', 'PROFILE_SETUP');

      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_pending_host',
        email: 'pending@example.com',
        name: 'Pending Operator',
        phone: '+919876543212',
        role: 'user',
        created_at: new Date(),
        host_profile: {
          host_id: 'host_prof_pending',
          status: 'under_review',
          bio: 'Waiting for review',
        },
        business_memberships: [],
      } as any);

      const user = await authenticateFromToken(token);
      expect(user).not.toBeNull();
      expect(user?.is_verified_host).toBe(false);
      expect(user?.token_type).toBe('PROFILE_SETUP');
    });

    it('preserves PROFILE_SETUP restriction when user has no host profile or memberships', async () => {
      const token = signAccessToken('usr_consumer_provisional', '', 'PROFILE_SETUP');

      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_consumer_provisional',
        email: null,
        name: '',
        phone: '+919876543213',
        role: 'user',
        created_at: new Date(),
        host_profile: null,
        business_memberships: [],
      } as any);

      const user = await authenticateFromToken(token);
      expect(user).not.toBeNull();
      expect(user?.is_verified_host).toBe(false);
      expect(user?.token_type).toBe('PROFILE_SETUP');
    });
  });

  describe('2. HTTP API: Access to Protected Endpoints with Approved vs Unapproved Setup Tokens', () => {
    it('allows approved operator with PROFILE_SETUP token to call POST /api/tours/business/mine', async () => {
      const app = await buildApp();
      const token = signAccessToken('usr_approved_operator', 'operator@test.com', 'PROFILE_SETUP');

      vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_approved_operator',
        email: 'operator@test.com',
        name: 'Apex Tours',
        phone: '+919876543214',
        role: 'user',
        created_at: new Date(),
        host_profile: {
          host_id: 'host_apex_1',
          status: 'approved',
          bio: 'Approved operator',
        },
        business_memberships: [],
      } as any);

      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue({
        host_id: 'host_apex_1',
        user_id: 'usr_approved_operator',
        status: 'approved',
        professional_type: 'TOUR_OPERATOR',
        members: [{ role: 'OWNER', status: 'ACTIVE' }],
      } as any);

      vi.spyOn(prisma.tour, 'create').mockResolvedValue({
        tour_id: 'tour_created_test',
        host_id: 'host_apex_1',
        title: 'Spiti Valley Winter Expedition',
        status: 'DRAFT',
      } as any);

      const res = await app.inject({
        method: 'POST',
        url: '/api/tours/business/mine',
        headers: {
          authorization: `Bearer ${token}`,
        },
        payload: {
          title: 'Spiti Valley Winter Expedition',
          start_city: 'Shimla',
          destination_city: 'Kaza',
        },
      });

      // Crucial: Must NOT be 403 "Profile incomplete"
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.tour_id).toBe('tour_created_test');
    });

    it('rejects unapproved user with PROFILE_SETUP token from calling POST /api/tours/business/mine', async () => {
      const app = await buildApp();
      const token = signAccessToken('usr_unapproved', 'unapproved@test.com', 'PROFILE_SETUP');

      vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_unapproved',
        email: 'unapproved@test.com',
        name: 'Draft Operator',
        phone: '+919876543215',
        role: 'user',
        created_at: new Date(),
        host_profile: {
          host_id: 'host_draft_1',
          status: 'draft',
          bio: 'Draft stage',
        },
        business_memberships: [],
      } as any);

      const res = await app.inject({
        method: 'POST',
        url: '/api/tours/business/mine',
        headers: {
          authorization: `Bearer ${token}`,
        },
        payload: {
          title: 'Unauthorized Tour',
          start_city: 'Delhi',
          destination_city: 'Manali',
        },
      });

      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.detail || body.message).toContain('Profile incomplete');
    });

    it('allows unapproved user with PROFILE_SETUP token to access whitelisted setup routes (/agency)', async () => {
      const app = await buildApp();
      const token = signAccessToken('usr_onboarding', 'onboard@test.com', 'PROFILE_SETUP');

      vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_onboarding',
        email: 'onboard@test.com',
        name: 'New Host',
        phone: '+919876543216',
        role: 'user',
        created_at: new Date(),
        host_profile: {
          host_id: 'host_onboard_1',
          status: 'submitted',
          bio: 'Application submitted',
        },
        business_memberships: [],
      } as any);

      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
        host_id: 'host_onboard_1',
        user_id: 'usr_onboarding',
        status: 'submitted',
        members: [],
      } as any);

      const res = await app.inject({
        method: 'GET',
        url: '/api/agency/me',
        headers: {
          authorization: `Bearer ${token}`,
        },
      });

      // Whitelisted setup route is accessible
      expect(res.statusCode).toBe(200);
    });
  });

  describe('3. Relogin & Identity Resolution Token Minting', () => {
    it('mints FULL_SESSION token upon phone OTP login for an approved operator', async () => {
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_approved_phone_user',
        email: 'approved.phone@example.com',
        name: 'Approved Phone Host',
        phone: '+919876543217',
        profile_completed_at: null, // Even if consumer profile_completed_at is null
        host_profile: {
          host_id: 'host_phone_1',
          status: 'approved',
        },
        business_memberships: [],
      } as any);

      vi.spyOn(prisma.user, 'update').mockResolvedValue({} as any);

      const result = await IdentityService.resolvePhoneIdentity('+919876543217');
      expect(result.is_new_user).toBe(false);
      expect(result.profile_complete).toBe(true);

      const decoded = verifyAccessToken(result.token);
      expect(decoded?.token_type).toBe('FULL_SESSION');
    });

    it('issues single-use registration proof and no usable access session upon phone OTP login for incomplete user', async () => {
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        user_id: 'usr_incomplete_phone_user',
        email: null,
        name: '',
        phone: '+919876543218',
        profile_completed_at: null,
        host_profile: null,
        business_memberships: [],
      } as any);

      vi.spyOn(prisma.user, 'update').mockResolvedValue({} as any);

      const result = await IdentityService.resolvePhoneIdentity('+919876543218');
      expect(result.is_new_user).toBe(false);
      expect(result.profile_complete).toBe(false);
      expect(result.token).toBeNull();
      expect(result.registration_token).toBeDefined();
    });
  });

  describe('4. P1 Legacy Trip vs Canonical Departure Domain Separation', () => {
    it('does not fabricate dates, 20 capacity, or OPEN status for legacy planning trips', async () => {
      vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue({
        host_id: 'host_123',
        user_id: 'usr_host_123',
      } as any);

      vi.spyOn(prisma.trip, 'findMany').mockResolvedValue([
        {
          trip_id: 'trip_legacy_planning',
          name: 'Legacy Trek Draft',
          status: 'planning',
          joining_open: false,
          travel_date: null,
          travel_time: null,
          start_location: null,
          destination: 'Rohtang Pass',
          max_members: null, // Incomplete / null capacity
          price_per_person: 0,
          created_at: new Date('2025-01-01'),
          members: [],
        } as any,
        {
          trip_id: 'trip_legacy_scheduled',
          name: 'Legacy Ladakh Expedition',
          status: 'open',
          joining_open: true,
          travel_date: '2026-10-15',
          travel_time: '08:00 AM',
          start_location: 'Leh',
          destination: 'Nubra Valley',
          max_members: 12,
          price_per_person: 25000,
          created_at: new Date('2025-01-01'),
          members: [{ id: 'm1' }, { id: 'm2' }],
        } as any,
      ]);

      const departures = await AgencyBookingService.getAgencyDepartures('usr_host_123');

      expect(departures).toHaveLength(2);

      // Check legacy planning trip
      const planning = departures.find((d) => d.trip_id === 'trip_legacy_planning')!;
      expect(planning.status).toBe('CLOSED'); // joining_open: false -> CLOSED
      expect(planning.travel_date).toBeNull(); // NOT fabricated today!
      expect(planning.total_seats).toBe(0); // NOT fabricated 20!
      expect(planning.available_seats).toBe(0);
      expect(planning.is_legacy).toBe(true);

      // Check legacy scheduled trip
      const scheduled = departures.find((d) => d.trip_id === 'trip_legacy_scheduled')!;
      expect(scheduled.status).toBe('OPEN');
      expect(scheduled.travel_date).toBe('2026-10-15');
      expect(scheduled.total_seats).toBe(12);
      expect(scheduled.booked_seats).toBe(2);
      expect(scheduled.available_seats).toBe(10);
      expect(scheduled.is_legacy).toBe(true);
    });
  });
});
