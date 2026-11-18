import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { tripToApi } from '../src/modules/trips/utils/tripMapper.js';
import { getPublicTripSummary } from '../src/modules/trips/services/tripDiscovery.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Launch-Readiness: Policy ↔ Code Consistency Verification', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    if (!prisma.tripMember) {
      (prisma as any).tripMember = { findUnique: vi.fn(), findFirst: vi.fn() };
    }
  });

  // ==========================================================================
  // 1. Cancellation & Refund Policy Formula Consistency
  // ==========================================================================
  describe('Cancellation Policy Calculation Alignment', () => {
    it('calculates 100% refund when cancelled more than 7 days prior to departure', async () => {
      const now = Date.now();
      const departureDate = new Date(now + 10 * 24 * 60 * 60 * 1000); // 10 days in future
      const dateStr = departureDate.toISOString().split('T')[0];

      vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue({
        order_id: 'order_test_100',
        user_id: 'user_traveler_1',
        event_id: 'trip_100',
        amount: 5000,
        status: 'paid',
        ticket_count: 2,
      } as any);

      vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue({
        trip_id: 'trip_100',
        name: 'Himachal Explorer Tour',
        travel_date: dateStr,
        travel_time: '10:00 AM',
        price_per_person: 2500,
      } as any);

      const result = await AgencyBookingService.calculateCancellationRefund('order_test_100', 'user_traveler_1');

      expect(result.refund_percentage).toBe(100);
      expect(result.refund_amount).toBe(5000);
      expect(result.penalty_amount).toBe(0);
      expect(result.policy_rule).toContain('100% Refund');
    });

    it('calculates 50% refund when cancelled between 3 and 7 days prior to departure', async () => {
      const now = Date.now();
      const departureDate = new Date(now + 5 * 24 * 60 * 60 * 1000); // 5 days in future
      const dateStr = departureDate.toISOString().split('T')[0];

      vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue({
        order_id: 'order_test_50',
        user_id: 'user_traveler_1',
        event_id: 'trip_50',
        amount: 4000,
        status: 'paid',
        ticket_count: 2,
      } as any);

      vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue({
        trip_id: 'trip_50',
        name: 'Goa Beach Trek',
        travel_date: dateStr,
        travel_time: '08:00 AM',
        price_per_person: 2000,
      } as any);

      const result = await AgencyBookingService.calculateCancellationRefund('order_test_50', 'user_traveler_1');

      expect(result.refund_percentage).toBe(50);
      expect(result.refund_amount).toBe(2000);
      expect(result.penalty_amount).toBe(2000);
      expect(result.policy_rule).toContain('50% Partial Refund');
    });

    it('calculates 0% non-refundable when cancelled less than 3 days prior to departure', async () => {
      const now = Date.now();
      const departureDate = new Date(now + 1 * 24 * 60 * 60 * 1000); // 1 day in future
      const dateStr = departureDate.toISOString().split('T')[0];

      vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue({
        order_id: 'order_test_0',
        user_id: 'user_traveler_1',
        event_id: 'trip_0',
        amount: 6000,
        status: 'paid',
        ticket_count: 3,
      } as any);

      vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue({
        trip_id: 'trip_0',
        name: 'Coorg Coffee Trail',
        travel_date: dateStr,
        travel_time: '06:00 AM',
        price_per_person: 2000,
      } as any);

      const result = await AgencyBookingService.calculateCancellationRefund('order_test_0', 'user_traveler_1');

      expect(result.refund_percentage).toBe(0);
      expect(result.refund_amount).toBe(0);
      expect(result.penalty_amount).toBe(6000);
      expect(result.policy_rule).toContain('0% Refund');
    });
  });

  // ==========================================================================
  // 2. Private Trip Privacy & Authorization Protection
  // ==========================================================================
  describe('Private Trip Security & Data Isolation', () => {
    it('returns null (404) for unauthorized visitor requesting a private trip summary', async () => {
      vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue({
        trip_id: 'trip_private_1',
        slug: 'private-secret-escape',
        name: 'Secret Private Retreat',
        visibility: 'private',
        leader_id: 'user_leader_999',
        leader: { name: 'Trip Leader', picture: '' },
        host_profile: null,
        _count: { members: 3 },
      } as any);

      // Unauthenticated visitor (no user_id provided)
      const resUnauth = await getPublicTripSummary('trip_private_1', undefined);
      expect(resUnauth).toBeNull();

      // Authenticated visitor who is NOT a member or leader
      (prisma as any).tripMember = { findUnique: vi.fn().mockResolvedValue(null) };
      const resNonMember = await getPublicTripSummary('trip_private_1', 'user_random_stranger');
      expect(resNonMember).toBeNull();
    });

    it('allows access to private trip summary for authorized leader and approved members', async () => {
      vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue({
        trip_id: 'trip_private_2',
        slug: 'private-club-trek',
        name: 'Private Club Trek',
        visibility: 'private',
        leader_id: 'user_leader_1',
        leader: { name: 'Club Leader', picture: '' },
        host_profile: null,
        _count: { members: 5 },
      } as any);

      // Leader access
      (prisma as any).tripMember = { findUnique: vi.fn().mockResolvedValue(null) };
      vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue(null);
      const resLeader = await getPublicTripSummary('trip_private_2', 'user_leader_1');
      expect(resLeader).not.toBeNull();
      expect(resLeader?.name).toBe('Private Club Trek');

      // Approved member access
      (prisma as any).tripMember = {
        findUnique: vi.fn().mockResolvedValue({
          request_status: 'approved',
        }),
      };
      const resMember = await getPublicTripSummary('trip_private_2', 'user_approved_member');
      expect(resMember).not.toBeNull();
      expect(resMember?.name).toBe('Private Club Trek');
    });
  });

  // ==========================================================================
  // 3. Security: Invite Code Stripping in Public Serialization
  // ==========================================================================
  describe('Data Exposure: Public Data Sanitization', () => {
    it('does NOT expose trip invite_code in public tripToApi serialization by default', () => {
      const mockTrip = {
        trip_id: 'trip_secret_code',
        invite_code: 'TOP_SECRET_CODE_123',
        leader_id: 'leader_1',
        status: 'OPEN',
        visibility: 'public',
        join_mode: 'instant',
        max_members: 15,
        name: 'Public Mountain Expedition',
        travel_date: '2026-10-01',
      };

      const publicOutput = tripToApi(mockTrip);
      expect(publicOutput.invite_code).toBeUndefined();

      // Only exposes when explicitly asked with includeInviteCode: true (authorized leader context)
      const leaderOutput = tripToApi(mockTrip, { includeInviteCode: true });
      expect(leaderOutput.invite_code).toBe('TOP_SECRET_CODE_123');
    });
  });
});
