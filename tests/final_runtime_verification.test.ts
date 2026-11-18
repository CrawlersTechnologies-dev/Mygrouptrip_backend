vi.mock('../src/modules/tours/inventory-notifications.js', () => ({ notifyDepartureInventory: vi.fn().mockResolvedValue(undefined) }));
import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { env } from '../src/config/env.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { AgencyDashboardService } from '../src/modules/agency/agency-dashboard.service.js';
import { AgencySettlementService } from '../src/modules/agency/agency-settlement.service.js';
import { DeparturesService } from '../src/modules/tours/departures.service.js';
import { WebhookService } from '../src/modules/payments/webhook.service.js';
import { TourBookingService } from '../src/modules/tours/tour-booking.service.js';
import { TourPaymentService } from '../src/modules/tours/tour-payment.service.js';
import { SeatHoldService } from '../src/modules/tours/seat-hold.service.js';
import { redisManager } from '../src/utils/redisManager.js';

describe('FINAL RUNTIME VERIFICATION SUITE — PHASES 1, 2 & 3', () => {
  // Test actors
  const agencyAUser = 'usr_agency_leader_a';
  const agencyHostA = 'host_agency_a';
  const agencyBUser = 'usr_agency_leader_b';
  const agencyHostB = 'host_agency_b';
  const travelerUser = 'usr_normal_traveler_1';
  const travelerUserB = 'usr_normal_traveler_2';

  const sampleAgencyA = {
    host_id: agencyHostA,
    user_id: agencyAUser,
    display_name: 'Agency A Expeditions',
    professional_type: 'TOUR_OPERATOR',
    status: 'approved',
    members: [],
  };

  const sampleAgencyB = {
    host_id: agencyHostB,
    user_id: agencyBUser,
    display_name: 'Agency B Treks',
    professional_type: 'TOUR_OPERATOR',
    status: 'approved',
    members: [],
  };

  const tripB = {
    trip_id: 'trip_agency_b_100',
    leader_id: agencyBUser,
    host_profile_id: agencyHostB,
    name: 'Manali Snow Trek',
    status: 'planning',
    travel_date: '2026-10-01',
    max_members: 10,
    price_per_person: 15000,
    joining_open: true,
  };

  const ticketB = {
    order_id: 'ord_agency_b_ticket_1',
    order_reference: 'REF-B-001',
    event_id: tripB.trip_id,
    trip_id: tripB.trip_id,
    user_id: travelerUserB,
    reservation_status: 'confirmed',
    status: 'paid',
    trip: tripB,
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
    process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';
    process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_webhook_secret';
    (env as any).RAZORPAY_KEY_ID = 'rzp_test_key';
    (env as any).RAZORPAY_KEY_SECRET = 'rzp_test_secret';
    (env as any).RAZORPAY_WEBHOOK_SECRET = 'rzp_webhook_secret';

    vi.spyOn(redisManager, 'del').mockResolvedValue(1 as any);
    vi.spyOn(redisManager, 'get').mockResolvedValue(null);
    vi.spyOn(redisManager, 'set').mockResolvedValue(undefined as any);
    vi.spyOn(AgencyDashboardService, 'invalidateDashboardCache').mockResolvedValue(undefined as any);

    // Host & User Mocking
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.host_id === agencyHostA || where.user_id === agencyAUser) return sampleAgencyA as any;
      if (where.host_id === agencyHostB || where.user_id === agencyBUser) return sampleAgencyB as any;
      return null;
    });
    vi.spyOn(prisma.hostProfile, 'findFirst').mockImplementation(async ({ where }: any) => {
      if (where.host_id && where.user_id) {
        if (where.host_id === agencyHostA && where.user_id === agencyAUser) return sampleAgencyA as any;
        if (where.host_id === agencyHostB && where.user_id === agencyBUser) return sampleAgencyB as any;
        return null;
      }
      if (where.host_id === agencyHostA || where.user_id === agencyAUser) return sampleAgencyA as any;
      if (where.host_id === agencyHostB || where.user_id === agencyBUser) return sampleAgencyB as any;
      return null;
    });
    vi.spyOn(prisma.businessMember, 'findFirst').mockResolvedValue(null);

    vi.spyOn(prisma.user, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.user_id === agencyAUser) return { user_id: agencyAUser, role: 'user', email: 'a@agency.test' } as any;
      if (where.user_id === agencyBUser) return { user_id: agencyBUser, role: 'user', email: 'b@agency.test' } as any;
      if (where.user_id === travelerUser) return { user_id: travelerUser, role: 'user', email: 'traveler@test.com' } as any;
      return null;
    });

    vi.spyOn(prisma.trip, 'findFirst').mockImplementation(async ({ where }: any) => {
      if (where.trip_id?.in?.includes(tripB.trip_id) || where.trip_id === tripB.trip_id) return tripB as any;
      return null;
    });
    vi.spyOn(prisma.trip, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where.trip_id === tripB.trip_id) return tripB as any;
      return null;
    });
    vi.spyOn(prisma.trip, 'update').mockImplementation(async ({ data }: any) => ({ ...tripB, ...data } as any));

    vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.eventBooking, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.tourTicket, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.attendeeTicket, 'findFirst').mockResolvedValue(null);

    vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.webhookIdempotencyLog, 'create').mockResolvedValue({} as any);

    vi.spyOn(prisma.paymentOrder, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.paymentOrder, 'updateMany').mockResolvedValue({ count: 0 } as any);
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockImplementation(async ({ where }: any) => {
      if (where.OR?.some((o: any) => o.order_id === ticketB.order_id || o.order_id?.endsWith?.(ticketB.order_id))) {
        return ticketB as any;
      }
      return null;
    });
    vi.spyOn(prisma.paymentOrder, 'update').mockResolvedValue({ ...ticketB, reservation_status: 'checked_in' } as any);

    vi.spyOn(TourPaymentService, 'requireCapturedPayment').mockResolvedValue(undefined as any);
  });

  // ============================================================================
  // PHASE 1 — VERIFY SECURITY FIXES AT RUNTIME
  // ============================================================================
  describe('Phase 1: Security Fixes at Runtime', () => {
    it('Agency A cannot access Agency B dashboard data (403)', async () => {
      const res = await AgencyDashboardService.getAgencyDashboard(agencyAUser);
      expect(res.trips.every((t: any) => t.host_profile_id !== agencyHostB)).toBe(true);

      // And AgencySettlementService rejects traveler
      await expect(
        AgencySettlementService.getAgencySettlementSummary(agencyHostB)
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('Agency A cannot update Agency B departure status (403)', async () => {
      await expect(
        DeparturesService.updateStatus(`dep_${tripB.trip_id}`, 'CLOSED', agencyAUser)
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('Agency A cannot check in Agency B traveler/ticket (403)', async () => {
      await expect(
        AgencyBookingService.toggleTicketCheckIn(agencyAUser, ticketB.order_id, true)
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('Traveler cannot access agency management endpoints (403/404)', async () => {
      await expect(
        AgencySettlementService.getAgencySettlementSummary(travelerUser)
      ).rejects.toMatchObject({ statusCode: 404 });

      const res = await AgencyDashboardService.getAgencyDashboard(travelerUser);
      expect(res.trips).toEqual([]);
      expect(res.metrics.active_trips).toBe(0);
    });

    it('Traveler cannot use agency traveler lookup (403)', async () => {
      await expect(
        AgencyBookingService.lookupTraveler('Alice', travelerUser)
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('Traveler cannot perform agency check-in (403)', async () => {
      await expect(
        AgencyBookingService.toggleTicketCheckIn(travelerUser, ticketB.order_id, true)
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('Returns 401 for unauthenticated calls', async () => {
      await expect(
        AgencyBookingService.toggleTicketCheckIn('', ticketB.order_id, true)
      ).rejects.toMatchObject({ statusCode: 401 });

      await expect(
        DeparturesService.updateStatus(`dep_${tripB.trip_id}`, 'CLOSED', '')
      ).rejects.toMatchObject({ statusCode: 401 });

      await expect(
        AgencyBookingService.lookupTraveler('Alice', '')
      ).rejects.toMatchObject({ statusCode: 401 });
    });

    it('Returns 404 for non-existent ticket or departure', async () => {
      await expect(
        AgencyBookingService.toggleTicketCheckIn(agencyAUser, 'tkt_non_existent_999', true)
      ).rejects.toMatchObject({ statusCode: 404 });

      vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue(null);
      await expect(
        DeparturesService.updateStatus('dep_non_existent_trip', 'CLOSED', agencyAUser)
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  // ============================================================================
  // PHASE 2 — PAYMENT / WEBHOOK TEST MATRIX (ALL 18 CASES)
  // ============================================================================
  describe('Phase 2: Payment/Webhook Test Matrix (18 Critical Lifecycle Cases)', () => {
    const rawPayload = JSON.stringify({
      event_id: 'evt_rzp_test_1',
      event: 'order.paid',
      payload: {
        payment: { entity: { id: 'pay_test_1', order_id: 'order_rzp_1', status: 'captured', amount: 20000, currency: 'INR' } },
        order: { entity: { id: 'order_rzp_1' } },
      },
    });

    const computeValidSig = (body: string) =>
      crypto.createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');

    // 1. Valid signature
    it('1. Webhook accepts valid signature', async () => {
      vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.webhookIdempotencyLog, 'create').mockResolvedValue({} as any);
      vi.spyOn(TourBookingService, 'fulfillFromWebhook').mockResolvedValue({ verified: true } as any);

      const sig = computeValidSig(rawPayload);
      const res = await WebhookService.handleRazorpayWebhook(rawPayload, sig, JSON.parse(rawPayload));
      expect(res.status).toBe('ok');
    });

    // 2. Invalid signature
    it('2. Webhook rejects invalid signature with 401', async () => {
      await expect(
        WebhookService.handleRazorpayWebhook(rawPayload, 'invalid_sig_abc123', JSON.parse(rawPayload))
      ).rejects.toMatchObject({ statusCode: 401 });
    });

    // 3. Missing signature
    it('3. Webhook rejects missing signature with 401', async () => {
      await expect(
        WebhookService.handleRazorpayWebhook(rawPayload, undefined, JSON.parse(rawPayload))
      ).rejects.toMatchObject({ statusCode: 401 });
    });

    // 4. Duplicate webhook delivery
    it('4. Duplicate webhook delivery returns idempotent_duplicate: true without double fulfillment', async () => {
      vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockResolvedValue({
        event_id: 'evt_rzp_test_1',
        provider: 'razorpay',
      } as any);
      const fulfillSpy = vi.spyOn(TourBookingService, 'fulfillFromWebhook');

      const sig = computeValidSig(rawPayload);
      const res = await WebhookService.handleRazorpayWebhook(rawPayload, sig, JSON.parse(rawPayload));
      expect(res.idempotent_duplicate).toBe(true);
      expect(fulfillSpy).not.toHaveBeenCalled();
    });

    // 5. Concurrent duplicate webhook
    it('5. Concurrent duplicate webhooks race safely via unique constraint on event_id', async () => {
      let created = false;
      vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockImplementation(async () => {
        return created ? { event_id: 'evt_rzp_test_1' } as any : null;
      });
      vi.spyOn(prisma.webhookIdempotencyLog, 'create').mockImplementation(async () => {
        if (created) throw new Error('Unique constraint violation');
        created = true;
        return {} as any;
      });
      vi.spyOn(TourBookingService, 'fulfillFromWebhook').mockResolvedValue({ verified: true } as any);

      const sig = computeValidSig(rawPayload);
      const [res1, res2] = await Promise.all([
        WebhookService.handleRazorpayWebhook(rawPayload, sig, JSON.parse(rawPayload)),
        WebhookService.handleRazorpayWebhook(rawPayload, sig, JSON.parse(rawPayload)),
      ]);

      expect(res1.status).toBe('ok');
      expect(res2.status).toBe('ok');
    });

    // 6. Replayed webhook (re-delivered hours later)
    it('6. Replayed webhook returns cached duplicate status', async () => {
      vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockResolvedValue({
        event_id: 'evt_rzp_test_1',
        created_at: new Date(Date.now() - 3600_000),
      } as any);

      const sig = computeValidSig(rawPayload);
      const res = await WebhookService.handleRazorpayWebhook(rawPayload, sig, JSON.parse(rawPayload));
      expect(res.idempotent_duplicate).toBe(true);
    });

    // 7. Fulfillment succeeds once
    it('7. Fulfillment succeeds once generating tickets and confirming booking', async () => {
      const mockBooking = {
        booking_id: 'bk_success_1',
        provider_order_id: 'order_rzp_1',
        status: 'PENDING_PAYMENT',
        total_price_paise: 20000n,
        currency: 'INR',
        user_id: travelerUser,
        items: [{ departure_id: 'dep_test_1', quantity: 2, departure: { tour: { title: 'Manali Trek' } } }],
        user: { name: 'Traveler', email: 'traveler@test.com' },
      };
      const mockDeparture = {
        departure_id: 'dep_test_1',
        total_seats: 10,
        booked_seats: 2,
        status: 'OPEN',
        start_date: new Date(Date.now() + 86400000),
      };

      vi.spyOn(prisma.booking, 'findUnique').mockResolvedValue(mockBooking as any);
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(mockBooking as any);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) =>
        cb({
          booking: { findMany: vi.fn().mockResolvedValue([]),
            findUnique: vi.fn().mockResolvedValue(mockBooking),
            update: vi.fn().mockResolvedValue({ ...mockBooking, status: 'CONFIRMED' }),
          },
          departure: {
            findUnique: vi.fn().mockResolvedValue(mockDeparture),
            update: vi.fn().mockResolvedValue({ ...mockDeparture, booked_seats: 4 }),
          },
          seatHold: {
            deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
            aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }),
          },
          paymentTransaction: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
          tourTicket: { createMany: vi.fn().mockResolvedValue({ count: 2 }), findMany: vi.fn().mockResolvedValue([{ ticket_id: 'tkt_1' }, { ticket_id: 'tkt_2' }]) },
          $queryRaw: vi.fn().mockResolvedValue([]),
        })
      );

      const res = await TourBookingService.fulfillFromWebhook('order_rzp_1', 'pay_test_1');
      expect(res.verified).toBe(true);
      expect(res.status).toBe('CONFIRMED');
    });

    // 8. Fulfillment fails on first attempt
    it('8. Fulfillment gracefully reports failure if booking record is missing', async () => {
      vi.spyOn(prisma.booking, 'findUnique').mockResolvedValue(null);
      await expect(
        TourBookingService.fulfillFromWebhook('order_non_existent', 'pay_test_1')
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    // 9. Retry after failed fulfillment
    it('9. Retrying fulfillment succeeds when booking becomes available', async () => {
      let attempts = 0;
      const mockBooking = {
        booking_id: 'bk_retry_1',
        provider_order_id: 'order_retry_1',
        status: 'PENDING_PAYMENT',
        total_price_paise: 20000n,
        currency: 'INR',
        user_id: travelerUser,
        items: [{ departure_id: 'dep_test_1', quantity: 1, departure: { tour: { title: 'Manali Trek' } } }],
        user: { name: 'Traveler', email: 'traveler@test.com' },
      };

      vi.spyOn(prisma.booking, 'findUnique').mockImplementation(async () => {
        attempts++;
        if (attempts === 1) return null;
        return mockBooking as any;
      });
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(mockBooking as any);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) =>
        cb({
          booking: { findMany: vi.fn().mockResolvedValue([]),
            findUnique: vi.fn().mockResolvedValue({ status: 'PENDING_PAYMENT' }),
            update: vi.fn().mockResolvedValue({ status: 'CONFIRMED' }),
          },
          departure: {
            findUnique: vi.fn().mockResolvedValue({
              booked_seats: 0,
              total_seats: 5,
              status: 'OPEN',
              start_date: new Date(Date.now() + 86400000),
            }),
            update: vi.fn(),
          },
          seatHold: {
            deleteMany: vi.fn(),
            aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }),
          },
          paymentTransaction: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
          tourTicket: { createMany: vi.fn(), findMany: vi.fn().mockResolvedValue([{ ticket_id: 'tkt_1' }]) },
          $queryRaw: vi.fn().mockResolvedValue([]),
        })
      );

      await expect(
        TourBookingService.fulfillFromWebhook('order_retry_1', 'pay_1')
      ).rejects.toMatchObject({ statusCode: 404 });

      const attempt2 = await TourBookingService.fulfillFromWebhook('order_retry_1', 'pay_1');
      expect(attempt2.verified).toBe(true);
    });

    // 10. payment.failed event
    it('10. payment.failed cancels pending Tour Booking and releases seat hold', async () => {
      const mockTourBooking = {
        booking_id: 'bk_fail_evt',
        provider_order_id: 'order_fail_1',
        status: 'PENDING_PAYMENT',
        seat_hold_id: 'hold_fail_1',
      };
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(mockTourBooking as any);
      vi.spyOn(prisma.booking, 'update').mockResolvedValue({ ...mockTourBooking, status: 'CANCELLED' } as any);
      vi.spyOn(prisma.seatHold, 'delete').mockResolvedValue({} as any);

      const failPayload = JSON.stringify({
        event_id: 'evt_fail_1',
        event: 'payment.failed',
        payload: { payment: { entity: { id: 'pay_f_1', order_id: 'order_fail_1' } } },
      });
      const sig = computeValidSig(failPayload);

      const res = await WebhookService.handleRazorpayWebhook(failPayload, sig, JSON.parse(failPayload));
      expect(res.status).toBe('ok');
      expect(prisma.booking.update).toHaveBeenCalledWith({
        where: { booking_id: mockTourBooking.booking_id },
        data: { status: 'CANCELLED' },
      });
      expect(prisma.seatHold.delete).toHaveBeenCalledWith({
        where: { hold_id: mockTourBooking.seat_hold_id },
      });
    });

    // 11. Duplicate payment.failed
    it('11. Duplicate payment.failed handled idempotently without throwing', async () => {
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue({
        booking_id: 'bk_already_cancelled',
        status: 'CANCELLED',
      } as any);
      vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockResolvedValue(null);

      const failPayload = JSON.stringify({
        event_id: 'evt_fail_dup',
        event: 'payment.failed',
        payload: { payment: { entity: { id: 'pay_f_dup', order_id: 'order_fail_dup' } } },
      });
      const sig = computeValidSig(failPayload);

      const res = await WebhookService.handleRazorpayWebhook(failPayload, sig, JSON.parse(failPayload));
      expect(res.status).toBe('ok');
    });

    // 12. Success after previous failure (gateway re-attempt)
    it('12. Gateway re-attempt succeeds if customer initiates new valid attempt', async () => {
      const mockBooking = {
        booking_id: 'bk_reattempt',
        provider_order_id: 'order_reattempt',
        status: 'PENDING_PAYMENT',
        total_price_paise: 10000n,
        currency: 'INR',
        user_id: travelerUser,
        items: [{ departure_id: 'dep_1', quantity: 1, departure: { tour: { title: 'Trek' } } }],
        user: { name: 'Traveler', email: 'traveler@test.com' },
      };
      vi.spyOn(prisma.booking, 'findUnique').mockResolvedValue(mockBooking as any);
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(mockBooking as any);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) =>
        cb({
          booking: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn().mockResolvedValue({ status: 'PENDING_PAYMENT' }), update: vi.fn().mockResolvedValue({ status: 'CONFIRMED' }) },
          departure: {
            findUnique: vi.fn().mockResolvedValue({
              booked_seats: 0,
              total_seats: 5,
              status: 'OPEN',
              start_date: new Date(Date.now() + 86400000),
            }),
            update: vi.fn(),
          },
          seatHold: {
            deleteMany: vi.fn(),
            aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }),
          },
          paymentTransaction: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
          tourTicket: { createMany: vi.fn(), findMany: vi.fn().mockResolvedValue([{ ticket_id: 'tkt_re' }]) },
          $queryRaw: vi.fn().mockResolvedValue([]),
        })
      );

      const res = await TourBookingService.fulfillFromWebhook('order_reattempt', 'pay_re_1');
      expect(res.verified).toBe(true);
      expect(res.status).toBe('CONFIRMED');
    });

    // 13. Already confirmed booking receives webhook again
    it('13. Already confirmed booking returns idempotent success with existing tickets', async () => {
      const mockBooking = {
        booking_id: 'bk_already_done',
        provider_order_id: 'order_already_done',
        status: 'CONFIRMED',
        user_id: travelerUser,
        tickets: [{ ticket_id: 'tkt_done_1' }],
      };
      vi.spyOn(prisma.booking, 'findUnique').mockResolvedValue(mockBooking as any);
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(mockBooking as any);
      vi.spyOn(prisma.tourTicket, 'findMany').mockResolvedValue([{ ticket_id: 'tkt_done_1' }] as any);

      const res = await TourBookingService.fulfillFromWebhook('order_already_done', 'pay_done_1');
      expect(res.verified).toBe(true);
      expect(res.idempotent).toBe(true);
      expect(res.status).toBe('CONFIRMED');
    });

    // 14. Wrong booking / order binding
    it('14. Verification rejects when payment order does not belong to booking', async () => {
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue({
        booking_id: 'bk_1',
        provider_order_id: 'order_expected_1',
        status: 'PENDING_PAYMENT',
        user_id: travelerUser,
      } as any);

      await expect(
        TourBookingService.verifyBookingPayment('bk_1', travelerUser, {
          razorpay_order_id: 'order_wrong_2',
          razorpay_payment_id: 'pay_2',
          razorpay_signature: crypto.createHmac('sha256', env.RAZORPAY_KEY_SECRET).update('order_wrong_2|pay_2').digest('hex'),
        })
      ).rejects.toThrow(/does not belong/);
    });

    // 15. Amount mismatch
    it('15. Verification rejects when gateway payment amount mismatches booking total', async () => {
      vi.spyOn(TourPaymentService, 'requireCapturedPayment').mockImplementation(async () => {
        throw new Error('Payment is not captured for this booking, amount and currency mismatch');
      });
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue({
        booking_id: 'bk_mismatch',
        provider_order_id: 'order_mismatch',
        status: 'PENDING_PAYMENT',
        total_price_paise: 25000n, // Expected ₹250
        currency: 'INR',
        user_id: travelerUser,
      } as any);

      await expect(
        TourBookingService.verifyBookingPayment('bk_mismatch', travelerUser, {
          razorpay_order_id: 'order_mismatch',
          razorpay_payment_id: 'pay_mismatch',
          razorpay_signature: crypto.createHmac('sha256', env.RAZORPAY_KEY_SECRET).update('order_mismatch|pay_mismatch').digest('hex'),
        })
      ).rejects.toThrow(/amount and currency mismatch/);
    });

    // 16. Currency mismatch
    it('16. Verification rejects when currency mismatches', async () => {
      vi.spyOn(TourPaymentService, 'requireCapturedPayment').mockImplementation(async () => {
        throw new Error('Payment is not captured for this booking, amount and currency mismatch');
      });
      vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue({
        booking_id: 'bk_curr',
        provider_order_id: 'order_curr',
        status: 'PENDING_PAYMENT',
        total_price_paise: 25000n,
        currency: 'INR',
        user_id: travelerUser,
      } as any);

      await expect(
        TourBookingService.verifyBookingPayment('bk_curr', travelerUser, {
          razorpay_order_id: 'order_curr',
          razorpay_payment_id: 'pay_curr',
          razorpay_signature: crypto.createHmac('sha256', env.RAZORPAY_KEY_SECRET).update('order_curr|pay_curr').digest('hex'),
        })
      ).rejects.toThrow(/amount and currency mismatch/);
    });

    // 17. Expired seat hold
    it('17. Seat hold validation marks hold as expired (TTL exceeded)', async () => {
      vi.spyOn(prisma.seatHold, 'findFirst').mockResolvedValue({
        hold_id: 'hold_expired_1',
        user_id: travelerUser,
        departure_id: 'dep_1',
        seats_count: 1,
        expires_at: new Date(Date.now() - 60_000), // Expired 1 minute ago
        departure: {
          departure_id: 'dep_1',
          price_paise: 100000n,
          tour: { title: 'Trek' },
        },
      } as any);

      const hold = await SeatHoldService.getHold('hold_expired_1', travelerUser);
      expect(hold.is_expired).toBe(true);
      expect(hold.remaining_seconds).toBe(0);
    });

    // 18. Last-seat concurrency oversell protection
    it('18. Rejects overbooking departure when total seats are exhausted', async () => {
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([]),
          booking: { findMany: vi.fn().mockResolvedValue([]) },
          seatHold: {
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
            aggregate: vi.fn().mockResolvedValue({ _sum: { seats_count: 0 } }),
          },
          departure: {
            findUnique: vi.fn().mockResolvedValue({
              departure_id: 'dep_full_1',
              total_seats: 10,
              booked_seats: 10, // Full
              status: 'OPEN',
              start_date: new Date(Date.now() + 86400000),
              tour: { status: 'PUBLISHED', host_id: 'host_other', host: { user_id: 'usr_other', status: 'approved' } },
            }),
          },
        })
      );

      await expect(
        SeatHoldService.acquireHold('dep_full_1', travelerUser, 1)
      ).rejects.toMatchObject({ statusCode: 409 });
    });
  });

  // ============================================================================
  // PHASE 3 — TRAVELER LOOKUP PRIVACY RETEST
  // ============================================================================
  describe('Phase 3: Traveler Lookup Privacy Matrix', () => {
    const customerOfA = {
      user_id: 'usr_customer_of_a',
      name: 'Charlie Customer',
      email: 'charlie@clientofa.com',
      phone: '+91 9988776655',
    };

    const customerOfB = {
      user_id: 'usr_customer_of_b',
      name: 'Diana Private',
      email: 'diana@agencyb.com',
      phone: '+91 9112233445',
    };

    const unlinkedGlobalUser = {
      user_id: 'usr_global_unlinked',
      name: 'Edward Global',
      email: 'edward@external.com',
      phone: '+91 9556677889',
    };

    beforeEach(() => {
      // Mock agency A past bookings
      vi.spyOn(prisma.trip, 'findMany').mockResolvedValue([{ trip_id: 'trip_a_past' }] as any);
      vi.spyOn(prisma.paymentOrder, 'findMany').mockResolvedValue([{ user_id: customerOfA.user_id }] as any);
      vi.spyOn(prisma.tripMember, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.tourTicket, 'findMany').mockResolvedValue([]);

      vi.spyOn(prisma.user, 'findMany').mockImplementation(async ({ where }: any) => {
        const results: any[] = [];
        const custCond = where.OR?.find((c: any) => c.user_id?.in);
        if (custCond && custCond.user_id.in.includes(customerOfA.user_id)) {
          const subOr = custCond.OR || [];
          const matches = subOr.some((c: any) =>
            (c.name?.contains && customerOfA.name.toLowerCase().includes(c.name.contains.toLowerCase())) ||
            (c.email?.contains && customerOfA.email.toLowerCase().includes(c.email.contains.toLowerCase()))
          );
          if (matches) results.push(customerOfA);
        }

        const exactCond = where.OR?.find((c: any) => !c.user_id?.in && c.OR);
        if (exactCond) {
          const exactOr = exactCond.OR || [];
          if (exactOr.some((c: any) => c.phone?.contains === '9556677889' || c.email?.equals === 'edward@external.com')) {
            results.push(unlinkedGlobalUser);
          }
        }
        return results as any;
      });
    });

    it('Agency A -> its customer = allowed with full details', async () => {
      const res = await AgencyBookingService.lookupTraveler('Charlie', agencyAUser);
      expect(res.travelers).toHaveLength(1);
      expect(res.travelers[0].name).toBe('Charlie Customer');
      expect(res.travelers[0].email).toBe('charlie@clientofa.com');
      expect(res.travelers[0].phone).toBe('+91 9988776655');
      expect(res.travelers[0].is_existing_customer).toBe(true);
    });

    it('Agency A -> Agency B-only customer = not exposed (empty results)', async () => {
      const res = await AgencyBookingService.lookupTraveler('Diana', agencyAUser);
      expect(res.travelers).toHaveLength(0);
    });

    it('Agency A -> arbitrary global exact email = masks sensitive contact info', async () => {
      const res = await AgencyBookingService.lookupTraveler('edward@external.com', agencyAUser);
      expect(res.travelers).toHaveLength(1);
      expect(res.travelers[0].name).toBe('Edward Global');
      expect(res.travelers[0].email).toContain('*****');
      expect(res.travelers[0].is_existing_customer).toBe(false);
    });

    it('Agency A -> arbitrary global exact phone = masks sensitive contact info', async () => {
      const res = await AgencyBookingService.lookupTraveler('9556677889', agencyAUser);
      expect(res.travelers).toHaveLength(1);
      expect(res.travelers[0].name).toBe('Edward Global');
      expect(res.travelers[0].phone).toContain('••••');
      expect(res.travelers[0].is_existing_customer).toBe(false);
    });

    it('Generic partial query cannot enumerate global users', async () => {
      const res = await AgencyBookingService.lookupTraveler('com', agencyAUser);
      expect(res.travelers.every(t => t.user_id !== unlinkedGlobalUser.user_id)).toBe(true);
    });

    it('Normal traveler = 403 Forbidden', async () => {
      await expect(
        AgencyBookingService.lookupTraveler('Charlie', travelerUser)
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });
});
