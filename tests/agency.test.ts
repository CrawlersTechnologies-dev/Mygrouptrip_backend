import { describe, it, expect } from 'vitest';
import { AgencyService } from '../src/modules/agency/agency.service.js';
import { buildApp } from '../src/app.js';

describe('Agency Module Integrity & Progressive Verification', () => {
  it('AgencyService class is properly defined with all core methods', () => {
    expect(typeof AgencyService.getMyAgencyProfile).toBe('function');
    expect(typeof AgencyService.saveAgencyDraft).toBe('function');
    expect(typeof AgencyService.submitAgencyApplication).toBe('function');
    expect(typeof AgencyService.getPublicAgencyProfile).toBe('function');
    expect(typeof AgencyService.getAgencyDashboard).toBe('function');
  });

  it('rejects submission when agency display name is missing', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: '',
      })
    ).rejects.toThrow('Travel Agency name is required');
  });

  it('rejects submission when legal business name is missing', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: '',
      })
    ).rejects.toThrow('Legal business name is required');
  });

  it('rejects submission when operating location city is missing', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: '',
      })
    ).rejects.toThrow('Operating location is required');
  });

  it('rejects submission when PAN number is missing or invalid', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: '',
      })
    ).rejects.toThrow('PAN number is required for verification');

    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'INVALID',
      })
    ).rejects.toThrow('Invalid PAN format. Must be 10 characters: 5 letters, 4 digits, 1 letter (e.g. ABCDE1234F).');
  });

  it('rejects submission when PAN card document is missing', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'ABCDE1234F',
        pan_card_url: '',
      })
    ).rejects.toThrow('PAN card document upload is required');
  });

  it('rejects submission when GST registration is checked but GSTIN is missing', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'ABCDE1234F',
        pan_card_url: 'https://cdn.example.com/pan.jpg',
        has_gstin: true,
        gst_number: '',
      })
    ).rejects.toThrow('GSTIN number is required when GST registration is checked');
  });

  it('rejects submission when GST registration is checked but GSTIN format is invalid', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'ABCDE1234F',
        pan_card_url: 'https://cdn.example.com/pan.jpg',
        has_gstin: true,
        gst_number: 'INVALID_GSTIN_123',
      })
    ).rejects.toThrow('Invalid GSTIN format. Must be 15 characters matching Indian GSTIN standard (e.g. 22AAAAA0000A1Z5).');
  });

  it('rejects submission when is_influencer is checked but no platform is selected', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'ABCDE1234F',
        pan_card_url: 'https://cdn.example.com/pan.jpg',
        is_influencer: true,
        influencer_platforms: [],
      })
    ).rejects.toThrow('Please select at least one content creation platform');
  });

  it('rejects submission when is_influencer is checked and Instagram selected but username is missing', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'ABCDE1234F',
        pan_card_url: 'https://cdn.example.com/pan.jpg',
        is_influencer: true,
        influencer_platforms: ['instagram'],
        influencer_data: { instagram: { username_or_url: '' } },
      })
    ).rejects.toThrow('Instagram username or profile URL is required');
  });

  it('rejects submission when is_influencer is checked and YouTube selected but channel details are missing', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'ABCDE1234F',
        pan_card_url: 'https://cdn.example.com/pan.jpg',
        is_influencer: true,
        influencer_platforms: ['youtube'],
        influencer_data: { youtube: { channel_name: '', channel_url: '' } },
      })
    ).rejects.toThrow('YouTube channel name is required');

    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'ABCDE1234F',
        pan_card_url: 'https://cdn.example.com/pan.jpg',
        is_influencer: true,
        influencer_platforms: ['youtube'],
        influencer_data: { youtube: { channel_name: 'Travel With Me', channel_url: '' } },
      })
    ).rejects.toThrow('YouTube channel URL is required');
  });

  it('rejects submission when is_influencer is checked and Blog selected but website details are missing', async () => {
    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'ABCDE1234F',
        pan_card_url: 'https://cdn.example.com/pan.jpg',
        is_influencer: true,
        influencer_platforms: ['blog'],
        influencer_data: { blog: { website_name: '', website_url: '' } },
      })
    ).rejects.toThrow('Blog / Website name is required');

    await expect(
      AgencyService.submitAgencyApplication('test_user_id', {
        display_name: 'Wander Trails',
        legal_business_name: 'Wander Trails Pvt Ltd',
        city: 'Bangalore',
        pan_number: 'ABCDE1234F',
        pan_card_url: 'https://cdn.example.com/pan.jpg',
        is_influencer: true,
        influencer_platforms: ['blog'],
        influencer_data: { blog: { website_name: 'Wander Blog', website_url: '' } },
      })
    ).rejects.toThrow('Blog / Website URL is required');
  });

  it('verifies /api/agency/draft and /api/agency/me routes are registered in Fastify', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/agency/draft',
      payload: { display_name: 'Test Agency' },
    });
    // Since request has no auth token, it should return 401 Unauthorized, NOT 404 Route not found!
    expect(res.statusCode).toBe(401);
  });

  it('[AGY-001] verifies AgencyBookingService exports createAgencyTripOrder and core booking methods', async () => {
    const { AgencyBookingService } = await import('../src/modules/agency/agency-booking.service.js');
    expect(typeof AgencyBookingService.createAgencyTripOrder).toBe('function');
    expect(typeof AgencyBookingService.verifyAgencyTripPayment).toBe('function');
    expect(typeof AgencyBookingService.calculateCancellationRefund).toBe('function');
    expect(typeof AgencyBookingService.cancelAgencyTripBooking).toBe('function');
  });

  it('[AGY-001] executes real PostgreSQL row-level lock query and creates agency trip order without Trip relation error', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyBookingService } = await import('../src/modules/agency/agency-booking.service.js');
    const { PaymentsService } = await import('../src/modules/payments/payments.service.js');

    const originalCreate = PaymentsService.createGatewayOrder;
    PaymentsService.createGatewayOrder = async () => ({
      providerOrderId: `order_test_${Date.now()}`,
      amount: 100,
      currency: 'INR',
      status: 'created',
    });

    let originalTripDate: Date | null | undefined = undefined;
    let tripToRestore: string | null = null;

    try {
      // Find or pick a valid trip from the database that is open for booking
      let trip = null;
      try {
        trip = await prisma.trip.findFirst({
          where: {
            joining_open: true,
            status: { in: ['active', 'published', 'open'] },
            OR: [
              { travel_date: { gt: new Date() } },
              { travel_date: null },
            ],
          },
        });
        if (!trip) {
          trip = await prisma.trip.findFirst({
            where: { joining_open: true },
          });
        }
        if (!trip) {
          trip = await prisma.trip.findFirst();
        }

        if (trip) {
          originalTripDate = trip.travel_date;
          tripToRestore = trip.trip_id;
          // Ensure trip has future travel date and active booking status for the test
          await prisma.trip.update({
            where: { trip_id: trip.trip_id },
            data: {
              travel_date: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
              status: 'active',
              joining_open: true,
            },
          });
        }
      } catch {
        // Database offline or unreachable in isolated environment
        return;
      }

      if (trip) {
        const user = await prisma.user.findFirst({
          where: {
            user_id: { not: trip.leader_id || '' },
          },
        }) || await prisma.user.findFirst();

        if (user) {
          const orderResult = await AgencyBookingService.createAgencyTripOrder(trip.trip_id, user.user_id, {
            seats: 1,
          });
          expect(orderResult.success).toBe(true);
          expect(orderResult.order_id).toBeDefined();
          expect(orderResult.seats).toBe(1);

          // Clean up test order
          if (orderResult.order_id) {
            await prisma.paymentOrder.deleteMany({
              where: { order_id: orderResult.order_id },
            });
          }
        }
      }
    } finally {
      if (tripToRestore && originalTripDate !== undefined) {
        await prisma.trip.update({
          where: { trip_id: tripToRestore },
          data: { travel_date: originalTripDate },
        }).catch(() => { });
      }
      PaymentsService.createGatewayOrder = originalCreate;
    }
  });

  it('[AGY-002] validates AgencyBankAccountIn schema and rejects malformed bank details', async () => {
    const { AgencyBankAccountIn } = await import('../src/modules/agency/agency.schema.js');

    // Valid account
    const valid = AgencyBankAccountIn.parse({
      bank_name: 'HDFC Bank',
      bank_account_number: '123456789012',
      ifsc_code: 'HDFC0001234',
      account_holder_name: 'Wander Trails Pvt Ltd',
    });
    expect(valid.bank_account_number).toBe('123456789012');

    // Missing account holder name
    expect(() =>
      AgencyBankAccountIn.parse({
        bank_account_number: '123456789012',
        ifsc_code: 'HDFC0001234',
        account_holder_name: '',
      })
    ).toThrow(/Account holder name is required/i);

    // Account number too short (< 6 chars)
    expect(() =>
      AgencyBankAccountIn.parse({
        bank_account_number: '123',
        ifsc_code: 'HDFC0001234',
        account_holder_name: 'John Doe',
      })
    ).toThrow(/Account number must be at least 6 characters/i);
  });

  it('[AGY-002] validates CreateAgencyTripOrderIn and rejects invalid seat counts', async () => {
    const { CreateAgencyTripOrderIn } = await import('../src/modules/agency/agency.schema.js');

    // Valid order
    const valid = CreateAgencyTripOrderIn.parse({ seats: 2 });
    expect(valid.seats).toBe(2);

    // Rejects 0 seats
    expect(() => CreateAgencyTripOrderIn.parse({ seats: 0 })).toThrow(/At least 1 seat is required/i);

    // Rejects negative seats
    expect(() => CreateAgencyTripOrderIn.parse({ seats: -3 })).toThrow(/At least 1 seat is required/i);

    // Rejects non-integer seats
    expect(() => CreateAgencyTripOrderIn.parse({ seats: 2.5 })).toThrow(/Seats must be an integer/i);

    // Rejects excessive seats (> 100)
    expect(() => CreateAgencyTripOrderIn.parse({ seats: 150 })).toThrow(/Cannot book more than 100 seats/i);
  });

  it('[AGY-002] validates SendConversationMessageIn and rejects empty messages', async () => {
    const { SendConversationMessageIn } = await import('../src/modules/agency/agency.schema.js');

    // Valid message
    const valid = SendConversationMessageIn.parse({ message: 'Hello, is departure guaranteed?' });
    expect(valid.message).toBe('Hello, is departure guaranteed?');

    // Rejects empty string
    expect(() => SendConversationMessageIn.parse({ message: '' })).toThrow(/Message text cannot be empty/i);

    // Rejects whitespace-only string
    expect(() => SendConversationMessageIn.parse({ message: '   ' })).toThrow(/Message text cannot be empty/i);
  });

  it('[AGY-003] verifies PayoutClearanceService exports evaluatePayoutClearance and clearance worker functions', async () => {
    const { PayoutClearanceService } = await import('../src/modules/agency/payout-clearance.service.js');
    const { runPayoutClearanceWorker, startPayoutClearanceScheduler } = await import('../src/jobs/payoutClearanceWorker.js');
    expect(typeof PayoutClearanceService.evaluatePayoutClearance).toBe('function');
    expect(typeof runPayoutClearanceWorker).toBe('function');
    expect(typeof startPayoutClearanceScheduler).toBe('function');
  });

  it('[AGY-003] evaluatePayoutClearance skips pending payouts within clearance window (< 24h)', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { PayoutClearanceService } = await import('../src/modules/agency/payout-clearance.service.js');

    const origFindMany = prisma.payout.findMany;
    const origUpdate = prisma.payout.update;

    const recentPayout = {
      payout_id: 'payout_recent_1',
      status: 'pending',
      created_at: new Date(Date.now() - 2 * 60 * 60 * 1000), // 2 hours ago
      bank_account_id: null,
      host: {
        bank_accounts: [
          { account_id: 'bank_1', verification_status: 'verified', is_primary: true, is_deleted: false },
        ],
      },
    };

    let updateCalled = false;
    prisma.payout.findMany = (async () => [recentPayout]) as any;
    prisma.payout.update = (async () => {
      updateCalled = true;
      return {} as any;
    }) as any;

    try {
      const result = await PayoutClearanceService.evaluatePayoutClearance(24);
      expect(result.evaluatedCount).toBe(1);
      expect(result.promotedToEligibleCount).toBe(0);
      expect(result.promotedPayoutIds).toEqual([]);
      expect(updateCalled).toBe(false);
    } finally {
      prisma.payout.findMany = origFindMany;
      prisma.payout.update = origUpdate;
    }
  });

  it('[AGY-003] evaluatePayoutClearance keeps matured verified payouts unchanged while releases are disabled', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { PayoutClearanceService } = await import('../src/modules/agency/payout-clearance.service.js');

    const origFindMany = prisma.payout.findMany;
    const origUpdate = prisma.payout.update;

    const maturedPayout = {
      payout_id: 'payout_matured_1',
      status: 'pending',
      created_at: new Date(Date.now() - 36 * 60 * 60 * 1000), // 36 hours ago (> 24h)
      bank_account_id: null,
      host: {
        bank_accounts: [
          { account_id: 'bank_unverified', verification_status: 'pending', is_primary: false, is_deleted: false },
          { account_id: 'bank_verified_primary', verification_status: 'verified', is_primary: true, is_deleted: false },
        ],
      },
    };

    let updatedData: any = null;
    prisma.payout.findMany = (async () => [maturedPayout]) as any;
    prisma.payout.update = (async (args: any) => {
      updatedData = args;
      return {} as any;
    }) as any;

    try {
      const result = await PayoutClearanceService.evaluatePayoutClearance(24);
      expect(result.evaluatedCount).toBe(1);
      expect(result.promotedToEligibleCount).toBe(0);
      expect(result.promotedPayoutIds).toEqual([]);
      expect(updatedData).toBeNull();
    } finally {
      prisma.payout.findMany = origFindMany;
      prisma.payout.update = origUpdate;
    }
  });

  it('[AGY-003] evaluatePayoutClearance does not promote payouts when host has no verified bank accounts', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { PayoutClearanceService } = await import('../src/modules/agency/payout-clearance.service.js');

    const origFindMany = prisma.payout.findMany;
    const origUpdate = prisma.payout.update;

    const maturedPayoutNoBank = {
      payout_id: 'payout_matured_nobank',
      status: 'pending',
      created_at: new Date(Date.now() - 48 * 60 * 60 * 1000), // 48 hours ago
      bank_account_id: null,
      host: {
        bank_accounts: [
          { account_id: 'bank_unverified', verification_status: 'pending', is_primary: true, is_deleted: false },
          { account_id: 'bank_failed', verification_status: 'failed', is_primary: false, is_deleted: false },
        ],
      },
    };

    let updateCalled = false;
    prisma.payout.findMany = (async () => [maturedPayoutNoBank]) as any;
    prisma.payout.update = (async () => {
      updateCalled = true;
      return {} as any;
    }) as any;

    try {
      const result = await PayoutClearanceService.evaluatePayoutClearance(24);
      expect(result.evaluatedCount).toBe(1);
      expect(result.promotedToEligibleCount).toBe(0);
      expect(result.promotedPayoutIds).toEqual([]);
      expect(updateCalled).toBe(false);
    } finally {
      prisma.payout.findMany = origFindMany;
      prisma.payout.update = origUpdate;
    }
  });

  it('[AGY-004] calculates platform commission with custom rates and boundary clamping', async () => {
    const { AgencySettlementService } = await import('../src/modules/agency/agency-settlement.service.js');

    // Default 5% commission on 10,000
    const res1 = AgencySettlementService.calculateCommission(10000);
    expect(res1.ratePercentage).toBe(5);
    expect(res1.commissionAmount).toBe(500);
    expect(res1.netAmount).toBe(9500);

    // Custom 12.5% rate on 45,500
    const res2 = AgencySettlementService.calculateCommission(45500, 12.5);
    expect(res2.ratePercentage).toBe(12.5);
    expect(res2.commissionAmount).toBe(5687.5);
    expect(res2.netAmount).toBe(39812.5);

    // Boundary rate < 0 clamped to 0%
    const res3 = AgencySettlementService.calculateCommission(1000, -5);
    expect(res3.ratePercentage).toBe(0);
    expect(res3.commissionAmount).toBe(0);
    expect(res3.netAmount).toBe(1000);

    // Boundary rate > 100 clamped to 100%
    const res4 = AgencySettlementService.calculateCommission(1000, 150);
    expect(res4.ratePercentage).toBe(100);
    expect(res4.commissionAmount).toBe(1000);
    expect(res4.netAmount).toBe(0);
  });

  it('[AGY-004] finalizeTripSettlementAndCreatePayout calculates gross sales, refunds, commissions, and generates Payout with BigInt paise', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencySettlementFinalizerService } = await import('../src/modules/agency/agency-settlement-finalizer.service.js');

    const origTripFind = prisma.trip.findUnique;
    const origHostFind = prisma.hostProfile.findUnique;
    const origPayoutFindFirst = prisma.payout.findFirst;
    const origPaymentOrderFindMany = prisma.paymentOrder.findMany;
    const origPlatformSettingFind = prisma.platformSetting.findUnique;
    const origHostBankFind = prisma.hostBankAccount.findFirst;
    const origPayoutCreate = prisma.payout.create;

    const mockTrip = {
      trip_id: 'trip_settle_101',
      name: 'Himalayan Trek',
      host_profile_id: 'host_prof_1',
      leader_id: 'user_leader_1',
      status: 'completed',
    };

    const mockHostProfile = {
      host_id: 'host_prof_1',
      user_id: 'user_leader_1',
      display_name: 'Peak Adventures',
      draft_data: { custom_commission_rate: 5.0 },
    };

    const mockPaidOrders = [
      { order_id: 'order_1', amount: 1500, ticket_count: 2, status: 'paid', reservation_status: 'confirmed' },
      { order_id: 'order_2', amount: 500, ticket_count: 1, status: 'paid', reservation_status: 'confirmed' },
    ]; // Total gross = 2000

    const mockRefundedOrders = [
      { order_id: 'order_ref_1', amount: 500, ticket_count: 1, status: 'refunded' },
    ]; // Total refunds = 500

    let createdPayoutPayload: any = null;

    prisma.trip.findUnique = (async () => mockTrip) as any;
    prisma.hostProfile.findUnique = (async () => mockHostProfile) as any;
    prisma.payout.findFirst = (async () => null) as any; // No existing payout
    prisma.paymentOrder.findMany = (async (args: any) => {
      if (String(args.where?.status?.equals || args.where?.status).toLowerCase() === 'paid') return mockPaidOrders;
      if (String(args.where?.status?.equals || args.where?.status).toLowerCase() === 'refunded') return mockRefundedOrders;
      return [];
    }) as any;
    prisma.platformSetting.findUnique = (async () => ({ key: 'agency_trip_commission_percentage', value: '5.0' })) as any;
    prisma.hostBankAccount.findFirst = (async () => ({
      account_id: 'bank_acc_101',
      host_id: 'host_prof_1',
      user_id: 'user_leader_1',
      is_primary: true,
      verification_status: 'verified',
    })) as any;
    prisma.payout.create = (async (args: any) => {
      createdPayoutPayload = args.data;
      return {
        payout_id: 'payout_new_123',
        ...args.data,
      };
    }) as any;

    try {
      const result = await AgencySettlementFinalizerService.finalizeTripSettlementAndCreatePayout('trip_settle_101');

      // Captured gross = 2500; refund = 500; retained commission = 100; net = 1900
      expect(result.trip_id).toBe('trip_settle_101');
      expect(result.host_id).toBe('host_prof_1');
      expect(result.gross_sales).toBe(2500);
      expect(result.platform_commission).toBe(100);
      expect(result.refund_total).toBe(500);
      expect(result.net_agency_earnings).toBe(1900);
      expect(result.status).toBe('pending');
      expect(result.payout_id).toBe('payout_new_123');

      // Verify BigInt paise storage
      expect(createdPayoutPayload).toBeDefined();
      expect(createdPayoutPayload.gross_amount).toBe(250000n); // captured gross, including refunded orders
      expect(createdPayoutPayload.commission_amount).toBe(10000n); // 100 * 100
      expect(createdPayoutPayload.net_payout_amount).toBe(190000n); // refunds deducted exactly once
      expect(createdPayoutPayload.refunded_amount).toBe(50000n);
      expect(createdPayoutPayload.source_type).toBe('AGENCY_TRIP');
      expect(createdPayoutPayload.source_id).toBe('trip_settle_101');
      expect(createdPayoutPayload.bank_account_id).toBe('bank_acc_101');
      expect(createdPayoutPayload.idempotency_key).toBe('payout_settle_AGENCY_TRIP_trip_settle_101');
    } finally {
      prisma.trip.findUnique = origTripFind;
      prisma.hostProfile.findUnique = origHostFind;
      prisma.payout.findFirst = origPayoutFindFirst;
      prisma.paymentOrder.findMany = origPaymentOrderFindMany;
      prisma.platformSetting.findUnique = origPlatformSettingFind;
      prisma.hostBankAccount.findFirst = origHostBankFind;
      prisma.payout.create = origPayoutCreate;
    }
  });

  it('[AGY-004] finalizeTripSettlementAndCreatePayout returns existing payout idempotently without duplicate inserts', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencySettlementFinalizerService } = await import('../src/modules/agency/agency-settlement-finalizer.service.js');

    const origTripFind = prisma.trip.findUnique;
    const origHostFind = prisma.hostProfile.findUnique;
    const origPayoutFindFirst = prisma.payout.findFirst;
    const origPayoutCreate = prisma.payout.create;

    const mockTrip = {
      trip_id: 'trip_existing_999',
      host_profile_id: 'host_prof_1',
      leader_id: 'user_leader_1',
    };

    const mockHostProfile = {
      host_id: 'host_prof_1',
      user_id: 'user_leader_1',
    };

    const mockExistingPayout = {
      payout_id: 'payout_existing_777',
      source_type: 'AGENCY_TRIP',
      source_id: 'trip_existing_999',
      gross_amount: 500000n, // 5000
      commission_amount: 25000n, // 250
      net_payout_amount: 475000n, // 4750
      status: 'eligible',
    };

    let createCalled = false;
    prisma.trip.findUnique = (async () => mockTrip) as any;
    prisma.hostProfile.findUnique = (async () => mockHostProfile) as any;
    prisma.payout.findFirst = (async () => mockExistingPayout) as any;
    prisma.payout.create = (async () => {
      createCalled = true;
      return {} as any;
    }) as any;

    try {
      const result = await AgencySettlementFinalizerService.finalizeTripSettlementAndCreatePayout('trip_existing_999');

      expect(result.trip_id).toBe('trip_existing_999');
      expect(result.payout_id).toBe('payout_existing_777');
      expect(result.gross_sales).toBe(5000);
      expect(result.platform_commission).toBe(250);
      expect(result.net_agency_earnings).toBe(4750);
      expect(result.status).toBe('eligible');
      expect(createCalled).toBe(false); // Idempotent: No duplicate insert
    } finally {
      prisma.trip.findUnique = origTripFind;
      prisma.hostProfile.findUnique = origHostFind;
      prisma.payout.findFirst = origPayoutFindFirst;
      prisma.payout.create = origPayoutCreate;
    }
  });

  it('[AGY-004] getAgencySettlementSummary aggregates gross sales, refunds, settled payouts, pending balances, and trip breakdowns', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencySettlementService } = await import('../src/modules/agency/agency-settlement.service.js');

    const origHostFind = prisma.hostProfile.findFirst;
    const origTripFindMany = prisma.trip.findMany;
    const origPaymentOrderFindMany = prisma.paymentOrder.findMany;
    const origPlatformSettingFind = prisma.platformSetting.findUnique;
    const origPayoutFindMany = prisma.payout.findMany;

    const mockHost = {
      host_id: 'host_ledger_1',
      user_id: 'user_host_1',
      display_name: 'Summit Treks',
      commission_rate_override: 10.0,
      // Partner-writable; must not influence commission.
      draft_data: { custom_commission_rate: 99 },
    };

    const mockTrips = [
      { trip_id: 'trip_1', name: 'Manali Tour', travel_date: '2026-10-01', max_members: 15, price_per_person: 1000 },
      { trip_id: 'trip_2', name: 'Goa Roadtrip', travel_date: '2026-11-01', max_members: 20, price_per_person: 2000 },
    ];

    const mockPaidOrders = [
      { order_id: 'o1', event_id: 'trip_1', amount: 3000, ticket_count: 3, status: 'paid', reservation_status: 'confirmed' },
      { order_id: 'o2', event_id: 'trip_2', amount: 4000, ticket_count: 2, status: 'paid', reservation_status: 'confirmed' },
    ]; // Total gross = 7000, 10% commission = 700

    const mockRefundedOrders = [
      { order_id: 'o3', event_id: 'trip_1', amount: 1000, status: 'refunded' },
    ]; // Total refund = 1000

    // Captured 8000 minus refunded 1000 minus commission 700 = net 6300
    const mockPayouts = [
      {
        payout_id: 'p1',
        host_id: 'host_ledger_1',
        status: 'completed',
        gross_amount: 300000n,
        commission_amount: 30000n,
        net_payout_amount: 270000n, // 2700 settled
        created_at: new Date('2026-08-01'),
      },
    ];

    prisma.hostProfile.findFirst = (async () => mockHost) as any;
    prisma.trip.findMany = (async () => mockTrips) as any;
    prisma.paymentOrder.findMany = (async (args: any) => {
      if (String(args.where?.status?.equals || args.where?.status).toLowerCase() === 'paid') return mockPaidOrders;
      if (String(args.where?.status?.equals || args.where?.status).toLowerCase() === 'refunded') return mockRefundedOrders;
      return [];
    }) as any;
    prisma.platformSetting.findUnique = (async () => null) as any;
    prisma.payout.findMany = (async () => mockPayouts) as any;
    const origBookingAggregate = prisma.booking.aggregate;
    const origBookingCount = prisma.booking.count;
    let tourWhere: any;
    prisma.booking.aggregate = (async (args: any) => {
      tourWhere = args.where;
      return { _count: { _all: 3 }, _sum: { total_price_paise: 900000n, commission_amount_paise: 30000n, net_amount_paise: 570000n } };
    }) as any;
    prisma.booking.count = (async () => 1) as any;

    try {
      const summary = await AgencySettlementService.getAgencySettlementSummary('user_host_1');
      expect(summary.tour_sales).toEqual({
        confirmed_bookings: 3,
        gross_sales: 9000,
        platform_commission: 300,
        net_earnings: 5700,
        unrecorded_commission_bookings: 1,
      });
      expect(tourWhere).toEqual({
        status: 'CONFIRMED',
        provider_order_id: { not: null },
        items: { some: { departure: { tour: { host_id: 'host_ledger_1' } } } },
      });

      expect(summary.host_id).toBe('host_ledger_1');
      expect(summary.agency_name).toBe('Summit Treks');
      expect(summary.commission_rate_percentage).toBe(10);
      expect(summary.gross_sales).toBe(8000);
      expect(summary.total_confirmed_seats).toBe(5);
      expect(summary.total_confirmed_bookings).toBe(2);
      expect(summary.platform_commission).toBe(700);
      expect(summary.refund_total).toBe(1000);
      expect(summary.net_agency_earnings).toBe(6300);
      expect(summary.already_settled).toBe(2700);
      expect(summary.pending_settlement).toBe(3600); // 6300 - 2700
      expect(summary.trip_breakdowns.length).toBe(2);

      const trip1 = summary.trip_breakdowns.find((t) => t.trip_id === 'trip_1');
      expect(trip1).toBeDefined();
      expect(trip1?.gross_sales).toBe(4000);
      expect(trip1?.refund_total).toBe(1000);
      expect(trip1?.commission).toBe(300);
      expect(trip1?.net_payable).toBe(2700);
    } finally {
      prisma.hostProfile.findFirst = origHostFind;
      prisma.trip.findMany = origTripFindMany;
      prisma.paymentOrder.findMany = origPaymentOrderFindMany;
      prisma.platformSetting.findUnique = origPlatformSettingFind;
      prisma.payout.findMany = origPayoutFindMany;
      prisma.booking.aggregate = origBookingAggregate;
      prisma.booking.count = origBookingCount;
    }
  });

  it('[AGY-004b] verifies getAgencyPayoutsList formats bankAccount and utr correctly from Payout records', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencySettlementService } = await import('../src/modules/agency/agency-settlement.service.js');

    const origHostFind = prisma.hostProfile.findFirst;
    const origPayoutFindMany = prisma.payout.findMany;

    const mockHost = {
      host_id: 'host_payout_1',
      user_id: 'user_host_1',
    };

    const mockPayouts = [
      {
        payout_id: 'payout_test_12345678',
        host_id: 'host_payout_1',
        status: 'completed',
        gross_amount: 500000n,
        commission_amount: 25000n,
        net_payout_amount: 475000n,
        created_at: new Date('2026-09-01T10:00:00Z'),
        updated_at: new Date('2026-09-02T12:00:00Z'),
        bank_account_id: 'acc_1',
        bank_account: {
          account_id: 'acc_1',
          bank_name: 'HDFC Bank',
          bank_account_number: '123456789012',
        },
        utr: 'UTR1234567890',
        razorpay_payout_id: 'pout_rzp_123',
        source_type: 'AGENCY_TRIP',
        processed_at: new Date('2026-09-02T12:00:00Z'),
      },
      {
        payout_id: 'payout_test_87654321',
        host_id: 'host_payout_1',
        status: 'pending',
        gross_amount: 200000n,
        commission_amount: 10000n,
        net_payout_amount: 190000n,
        created_at: new Date('2026-09-03T10:00:00Z'),
        updated_at: new Date('2026-09-03T10:00:00Z'),
        bank_account_id: null,
        bank_account: null,
        utr: null,
        razorpay_payout_id: null,
        source_type: 'AGENCY_TRIP',
        processed_at: null,
      },
    ];

    prisma.hostProfile.findFirst = (async () => mockHost) as any;
    prisma.payout.findMany = (async () => mockPayouts) as any;

    try {
      const result = await AgencySettlementService.getAgencyPayoutsList('user_host_1');
      expect(result.length).toBe(2);
      expect(result[0].id).toBe('payout_test_12345678');
      expect(result[0].bankAccount).toBe('HDFC Bank (•••• 9012)');
      expect(result[0].utr).toBe('UTR1234567890');
      expect(result[0].grossAmount).toBe(5000);
      expect(result[0].deductions).toBe(250);
      expect(result[0].netPayout).toBe(4750);
      expect(result[0].status).toBe('COMPLETED');
      expect(result[0].settledDate).toBe('2026-09-02T12:00:00.000Z');

      // Missing bank/UTR/settlement details are reported as missing, not invented.
      expect(result[1].bankAccount).toBeNull();
      expect(result[1].utr).toBeNull();
      expect(result[1].settledDate).toBeNull();
      expect(result[1].status).toBe('PENDING');

      // No payout rows -> empty ledger (no synthetic "SETTLED" entries from bookings).
      prisma.payout.findMany = (async () => []) as any;
      await expect(AgencySettlementService.getAgencyPayoutsList('user_host_1')).resolves.toEqual([]);
    } finally {
      prisma.hostProfile.findFirst = origHostFind;
      prisma.payout.findMany = origPayoutFindMany;
    }
  });

  it('[AGY-005] verifies AgencyChatService exports all required chat and inquiry methods', async () => {
    const { AgencyChatService } = await import('../src/modules/agency/agency-chat.service.js');
    expect(typeof AgencyChatService.listAgencyConversations).toBe('function');
    expect(typeof AgencyChatService.getOrCreateConversation).toBe('function');
    expect(typeof AgencyChatService.sendConversationMessage).toBe('function');
    expect(typeof AgencyChatService.deleteConversation).toBe('function');
    expect(typeof AgencyChatService.deleteConversationMessage).toBe('function');
  });

  it('[AGY-005] getOrCreateConversation creates canonical conversation or returns existing one', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyChatService } = await import('../src/modules/agency/agency-chat.service.js');

    const origHostFind = prisma.hostProfile.findFirst;
    const origConvFindFirst = prisma.agencyConversation.findFirst;
    const origConvCreate = prisma.agencyConversation.create;
    const origMsgCreate = prisma.agencyConversationMessage.create;

    const mockHost = {
      host_id: 'host_chat_1',
      user_id: 'user_host_1',
      display_name: 'Highland Expeditions',
      logo_url: 'https://example.com/logo.jpg',
    };

    let createdConv: any = null;
    let createdMsg: any = null;

    prisma.hostProfile.findFirst = (async () => mockHost) as any;
    prisma.agencyConversation.findFirst = (async () => null) as any; // No existing conversation
    prisma.agencyConversation.create = (async (args: any) => {
      createdConv = args.data;
      return {
        conversation_id: 'conv_101',
        customer_id: args.data.customer_id,
        host_profile_id: args.data.host_profile_id,
        trip_id: args.data.trip_id,
        status: args.data.status,
        customer: { user_id: 'user_cust_1', name: 'Alice Traveler', email: 'alice@example.com' },
        host_profile: mockHost,
        trip: { trip_id: 'trip_101', name: 'Manali Trek', price_per_person: 5000 },
        messages: [],
      };
    }) as any;
    prisma.agencyConversationMessage.create = (async (args: any) => {
      createdMsg = args.data;
      return {
        message_id: 'msg_101',
        ...args.data,
        created_at: new Date(),
      };
    }) as any;

    try {
      const conv = await AgencyChatService.getOrCreateConversation('user_cust_1', {
        host_profile_id: 'host_chat_1',
        trip_id: 'trip_101',
        initial_message: 'Hi, are sleeping bags provided on this trek?',
      });

      expect(conv.conversation_id).toBe('conv_101');
      expect(conv.customerUserId).toBe('user_cust_1');
      expect(conv.customerName).toBe('Alice Traveler');
      expect(conv.agencyName).toBe('Highland Expeditions');
      expect(conv.tripId).toBe('trip_101');
      expect(conv.status).toBe('active');
      expect(createdConv).toBeDefined();
      expect(createdConv.customer_id).toBe('user_cust_1');
      expect(createdConv.host_profile_id).toBe('host_chat_1');
      expect(createdMsg).toBeDefined();
      expect(createdMsg.sender_id).toBe('user_cust_1');
      expect(createdMsg.sender_role).toBe('CUSTOMER');
      expect(createdMsg.message).toBe('Hi, are sleeping bags provided on this trek?');
    } finally {
      prisma.hostProfile.findFirst = origHostFind;
      prisma.agencyConversation.findFirst = origConvFindFirst;
      prisma.agencyConversation.create = origConvCreate;
      prisma.agencyConversationMessage.create = origMsgCreate;
    }
  });

  it('[AGY-005] sendConversationMessage stores messages with appropriate role and updates conversation status', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyChatService } = await import('../src/modules/agency/agency-chat.service.js');

    const origConvFindUnique = prisma.agencyConversation.findUnique;
    const origMsgCreate = prisma.agencyConversationMessage.create;
    const origConvUpdate = prisma.agencyConversation.update;

    const mockConversation = {
      conversation_id: 'conv_msg_test',
      customer_id: 'user_cust_1',
      host_profile_id: 'host_1',
      host_profile: {
        user_id: 'user_host_1',
        host_id: 'host_1',
      },
    };

    let updatedConv: any = null;
    let savedMsg: any = null;

    prisma.agencyConversation.findUnique = (async () => mockConversation) as any;
    prisma.agencyConversationMessage.create = (async (args: any) => {
      savedMsg = args.data;
      return {
        message_id: 'msg_999',
        ...args.data,
        created_at: new Date(),
      };
    }) as any;
    prisma.agencyConversation.update = (async (args: any) => {
      updatedConv = args.data;
      return {} as any;
    }) as any;

    try {
      // 1. Customer sends message -> sender_role: CUSTOMER, status: active
      const custMsg = await AgencyChatService.sendConversationMessage('user_cust_1', 'conv_msg_test', 'Can I bring my dog?');
      expect(custMsg.sender).toBe('customer');
      expect(custMsg.sender_role).toBe('CUSTOMER');
      expect(savedMsg.sender_role).toBe('CUSTOMER');
      expect(updatedConv.status).toBe('active');
      expect(updatedConv.last_message_text).toBe('Can I bring my dog?');

      // 2. Agency host replies -> sender_role: AGENCY, status: responded
      const hostMsg = await AgencyChatService.sendConversationMessage('user_host_1', 'conv_msg_test', 'Yes, this trek is pet-friendly!');
      expect(hostMsg.sender).toBe('agency');
      expect(hostMsg.sender_role).toBe('AGENCY');
      expect(savedMsg.sender_role).toBe('AGENCY');
      expect(updatedConv.status).toBe('responded');
      expect(updatedConv.last_message_text).toBe('Yes, this trek is pet-friendly!');
    } finally {
      prisma.agencyConversation.findUnique = origConvFindUnique;
      prisma.agencyConversationMessage.create = origMsgCreate;
      prisma.agencyConversation.update = origConvUpdate;
    }
  });

  it('[AGY-005] sendConversationMessage snapshots the quoted message for replies and rejects foreign quotes', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyChatService } = await import('../src/modules/agency/agency-chat.service.js');

    const orig = {
      convFindUnique: prisma.agencyConversation.findUnique,
      convUpdate: prisma.agencyConversation.update,
      msgFindUnique: prisma.agencyConversationMessage.findUnique,
      msgCreate: prisma.agencyConversationMessage.create,
    };

    let savedMsg: any = null;
    prisma.agencyConversation.findUnique = (async () => ({
      conversation_id: 'conv_reply_test',
      customer_id: 'user_cust_1',
      host_profile: { user_id: 'user_host_1', host_id: 'host_1' },
    })) as any;
    prisma.agencyConversation.update = (async () => ({})) as any;
    prisma.agencyConversationMessage.findUnique = (async (args: any) =>
      args.where.message_id === 'msg_agency_1'
        ? { message_id: 'msg_agency_1', conversation_id: 'conv_reply_test', message: 'Pickup is at 6 AM.', sender_role: 'AGENCY' }
        : { message_id: args.where.message_id, conversation_id: 'conv_other', message: 'x', sender_role: 'CUSTOMER' }
    ) as any;
    prisma.agencyConversationMessage.create = (async (args: any) => {
      savedMsg = args.data;
      return { message_id: 'msg_reply_1', ...args.data, created_at: new Date() };
    }) as any;

    try {
      const reply = await AgencyChatService.sendConversationMessage(
        'user_cust_1', 'conv_reply_test', 'Can it be 7 AM?', undefined, 'msg_agency_1'
      );
      expect(savedMsg.reply_to_id).toBe('msg_agency_1');
      expect(savedMsg.reply_to_text).toBe('Pickup is at 6 AM.');
      expect(savedMsg.reply_to_sender_role).toBe('AGENCY');
      expect(reply.reply_to_text).toBe('Pickup is at 6 AM.');

      await expect(
        AgencyChatService.sendConversationMessage('user_cust_1', 'conv_reply_test', 'Hi', undefined, 'msg_elsewhere')
      ).rejects.toThrow(/replying to no longer exists/i);
    } finally {
      prisma.agencyConversation.findUnique = orig.convFindUnique;
      prisma.agencyConversation.update = orig.convUpdate;
      prisma.agencyConversationMessage.findUnique = orig.msgFindUnique;
      prisma.agencyConversationMessage.create = orig.msgCreate;
    }
  });

  it('[AGY-005] sendConversationMessage and delete methods enforce strict participant authorization', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyChatService } = await import('../src/modules/agency/agency-chat.service.js');

    const origConvFindUnique = prisma.agencyConversation.findUnique;
    const origMsgFindUnique = prisma.agencyConversationMessage.findUnique;

    const mockConversation = {
      conversation_id: 'conv_auth_test',
      customer_id: 'user_cust_1',
      host_profile_id: 'host_1',
      host_profile: { user_id: 'user_host_1', host_id: 'host_1' },
    };

    prisma.agencyConversation.findUnique = (async () => mockConversation) as any;

    try {
      // 1. Empty message text rejected
      await expect(
        AgencyChatService.sendConversationMessage('user_cust_1', 'conv_auth_test', '   ')
      ).rejects.toThrow(/Message text is required/i);

      // 2. Unauthorized stranger rejected on send
      await expect(
        AgencyChatService.sendConversationMessage('user_stranger_999', 'conv_auth_test', 'Hello stranger')
      ).rejects.toThrow(/You are not authorized to send messages/i);

      // 3. Unauthorized stranger rejected on delete conversation
      await expect(
        AgencyChatService.deleteConversation('user_stranger_999', 'conv_auth_test')
      ).rejects.toThrow(/Unauthorized to delete this conversation/i);

      // 4. Unauthorized stranger rejected on delete message
      prisma.agencyConversationMessage.findUnique = (async () => ({
        message_id: 'msg_target_1',
        conversation_id: 'conv_auth_test',
        sender_id: 'user_cust_1',
        conversation: mockConversation,
      })) as any;

      await expect(
        AgencyChatService.deleteConversationMessage('user_stranger_999', 'conv_auth_test', 'msg_target_1')
      ).rejects.toThrow(/Unauthorized to delete this message/i);
    } finally {
      prisma.agencyConversation.findUnique = origConvFindUnique;
      prisma.agencyConversationMessage.findUnique = origMsgFindUnique;
    }
  });

  it('[AGY-005] edit and delete message are author-only, mark edits, and refresh the inbox preview', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyChatService } = await import('../src/modules/agency/agency-chat.service.js');

    const orig = {
      msgFindUnique: prisma.agencyConversationMessage.findUnique,
      msgFindFirst: prisma.agencyConversationMessage.findFirst,
      msgUpdate: prisma.agencyConversationMessage.update,
      msgDelete: prisma.agencyConversationMessage.delete,
      convUpdate: prisma.agencyConversation.update,
    };

    const conversation = {
      conversation_id: 'conv_edit_test',
      customer_id: 'user_cust_1',
      created_at: new Date('2026-10-01T00:00:00Z'),
      host_profile: { user_id: 'user_host_1', host_id: 'host_1' },
    };
    const customerMsg = {
      message_id: 'msg_cust_1',
      conversation_id: 'conv_edit_test',
      sender_id: 'user_cust_1',
      sender_role: 'CUSTOMER',
      message: 'Is pickup from Delhi?',
      read_at: null,
      edited_at: null,
      created_at: new Date('2026-10-02T10:00:00Z'),
      conversation,
    };
    const earlierMsg = {
      ...customerMsg,
      message_id: 'msg_cust_0',
      message: 'Hi',
      created_at: new Date('2026-10-02T09:00:00Z'),
    };

    let msgUpdateArgs: any = null;
    const convUpdates: any[] = [];
    let latestAfterDelete: any = earlierMsg;

    prisma.agencyConversationMessage.findUnique = (async () => customerMsg) as any;
    prisma.agencyConversationMessage.update = (async (args: any) => {
      msgUpdateArgs = args;
      return { ...customerMsg, ...args.data };
    }) as any;
    prisma.agencyConversationMessage.findFirst = (async () => latestAfterDelete) as any;
    prisma.agencyConversationMessage.delete = (async () => customerMsg) as any;
    prisma.agencyConversation.update = (async (args: any) => {
      convUpdates.push(args);
      return {};
    }) as any;

    try {
      await expect(
        AgencyChatService.editConversationMessage('user_host_1', 'conv_edit_test', 'msg_cust_1', 'Rewritten')
      ).rejects.toThrow(/only edit your own messages/i);
      expect(msgUpdateArgs).toBeNull();

      const unchanged = await AgencyChatService.editConversationMessage(
        'user_cust_1', 'conv_edit_test', 'msg_cust_1', '  Is pickup from Delhi?  '
      );
      expect(msgUpdateArgs).toBeNull();
      expect(unchanged.edited).toBe(false);

      const edited = await AgencyChatService.editConversationMessage(
        'user_cust_1', 'conv_edit_test', 'msg_cust_1', 'Is pickup from Gurgaon?'
      );
      expect(msgUpdateArgs.data.message).toBe('Is pickup from Gurgaon?');
      expect(msgUpdateArgs.data.edited_at).toBeInstanceOf(Date);
      expect(edited.edited).toBe(true);

      await expect(
        AgencyChatService.deleteConversationMessage('user_host_1', 'conv_edit_test', 'msg_cust_1')
      ).rejects.toThrow(/Unauthorized to delete this message/i);

      convUpdates.length = 0;
      await AgencyChatService.deleteConversationMessage('user_cust_1', 'conv_edit_test', 'msg_cust_1');
      expect(convUpdates).toHaveLength(1);
      expect(convUpdates[0].data.last_message_text).toBe('Hi');
      expect(convUpdates[0].data.last_message_at).toEqual(earlierMsg.created_at);

      convUpdates.length = 0;
      latestAfterDelete = { ...customerMsg, message_id: 'msg_newer', created_at: new Date('2026-10-02T11:00:00Z') };
      await AgencyChatService.deleteConversationMessage('user_cust_1', 'conv_edit_test', 'msg_cust_1');
      expect(convUpdates).toHaveLength(0);
    } finally {
      prisma.agencyConversationMessage.findUnique = orig.msgFindUnique;
      prisma.agencyConversationMessage.findFirst = orig.msgFindFirst;
      prisma.agencyConversationMessage.update = orig.msgUpdate;
      prisma.agencyConversationMessage.delete = orig.msgDelete;
      prisma.agencyConversation.update = orig.convUpdate;
    }
  });

  it('[AGY-005] listAgencyConversations partitions queries based on host vs customer user identity', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyChatService } = await import('../src/modules/agency/agency-chat.service.js');

    const origHostFind = prisma.hostProfile.findFirst;
    const origConvFindMany = prisma.agencyConversation.findMany;

    let capturedWhere: any = null;
    prisma.agencyConversation.findMany = (async (args: any) => {
      capturedWhere = args.where;
      return [];
    }) as any;

    try {
      // 1. Query as Agency Host -> scopes by host_profile_id
      prisma.hostProfile.findFirst = (async () => ({
        host_id: 'host_verified_99',
        user_id: 'user_host_99',
      })) as any;

      await AgencyChatService.listAgencyConversations('user_host_99');
      expect(capturedWhere).toBeDefined();
      expect(capturedWhere.host_profile_id).toBe('host_verified_99');

      // 2. Query as Regular Traveler -> scopes by customer_id
      prisma.hostProfile.findFirst = (async () => null) as any;

      await AgencyChatService.listAgencyConversations('user_traveler_123');
      expect(capturedWhere).toBeDefined();
      expect(capturedWhere.customer_id).toBe('user_traveler_123');
    } finally {
      prisma.hostProfile.findFirst = origHostFind;
      prisma.agencyConversation.findMany = origConvFindMany;
    }
  });

  it('[AGY-006] getAgencyDashboard calculates metrics and aggregations for agency host', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyDashboardService } = await import('../src/modules/agency/agency-dashboard.service.js');

    const origHostFind = prisma.hostProfile.findFirst;
    const origTripCount = prisma.trip.count;
    const origTripFindMany = prisma.trip.findMany;
    const origEventBookingAgg = prisma.eventBooking.aggregate;
    const origPaymentOrderAgg = prisma.paymentOrder.aggregate;

    const mockProfile = {
      host_id: 'host_dash_1',
      user_id: 'user_host_1',
      status: 'approved',
      display_name: 'Trailblazers Co',
      city: 'Manali',
      state: 'HP',
      country: 'India',
    };

    prisma.hostProfile.findFirst = (async () => mockProfile) as any;
    prisma.trip.count = (async (args: any) => {
      if (args.where?.status?.in) return 4; // 4 published trips
      if (args.where?.status === 'draft') return 2; // 2 draft trips
      if (args.where?.status === 'completed') return 5; // 5 completed trips
      return 0;
    }) as any;
    prisma.trip.findMany = (async () => [
      { trip_id: 't1', price_per_person: 5000, _count: { members: 3 } },
      { trip_id: 't2', price_per_person: 8000, _count: { members: 5 } },
    ]) as any;
    prisma.eventBooking.aggregate = (async () => ({
      _sum: { total_price: 15000, ticket_count: 5 },
      _count: { booking_id: 3 },
    })) as any;
    prisma.paymentOrder.aggregate = (async () => ({
      _sum: { amount: 35000, ticket_count: 7 },
      _count: { order_id: 2 },
    })) as any;

    try {
      const dashboard = await AgencyDashboardService.getAgencyDashboard('user_host_1');

      expect(dashboard.host_id).toBe('host_dash_1');
      expect(dashboard.display_name).toBe('Trailblazers Co');
      expect(dashboard.status).toBe('APPROVED');
      expect(dashboard.metrics).toBeDefined();
      expect(dashboard.metrics.published_trips).toBe(4);
      expect(dashboard.metrics.draft_trips).toBe(2);
      expect(dashboard.metrics.completed_trips).toBe(5);
      expect(dashboard.metrics.gross_revenue).toBe(35000); // Strictly from Agency Trips (no event contamination)
      expect(dashboard.metrics.total_travelers).toBe(8); // Math.max(7 paid seats, 8 member seats) = 8
      expect(dashboard.metrics.total_bookings).toBe(2);
    } finally {
      prisma.hostProfile.findFirst = origHostFind;
      prisma.trip.count = origTripCount;
      prisma.trip.findMany = origTripFindMany;
      prisma.paymentOrder.aggregate = origPaymentOrderAgg;
    }
  });

  it('[AGY-006] getAgencyTrips returns enriched agency trips with confirmed seats and agency metadata', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyDashboardService } = await import('../src/modules/agency/agency-dashboard.service.js');

    const origHostFind = prisma.hostProfile.findFirst;
    const origTripFindMany = prisma.trip.findMany;
    const origMemberGroupBy = prisma.tripMember.groupBy;
    const origPaymentOrderGroupBy = prisma.paymentOrder.groupBy;

    const mockProfile = {
      host_id: 'host_trips_1',
      user_id: 'user_host_1',
      status: 'approved',
      display_name: 'Apex Adventures',
      logo_url: 'https://example.com/logo.jpg',
    };

    const mockTrips = [
      {
        trip_id: 'trip_agency_1',
        name: 'Kasol Expedition',
        start_location: 'Delhi',
        destination: 'Kasol',
        travel_date: '2026-09-01',
        price_per_person: 6000,
        max_members: 15,
        leader: { name: 'Captain Rahul', picture: 'https://example.com/rahul.jpg' },
        host_profile: mockProfile,
        _count: { members: 4 },
      },
    ];

    prisma.hostProfile.findFirst = (async () => mockProfile) as any;
    prisma.trip.findMany = (async () => mockTrips) as any;
    prisma.tripMember.groupBy = (async () => [
      { trip_id: 'trip_agency_1', request_status: 'approved', _count: { _all: 5 } },
      { trip_id: 'trip_agency_1', request_status: 'pending', _count: { _all: 2 } },
    ]) as any;
    prisma.paymentOrder.groupBy = (async () => [
      { event_id: 'trip_agency_1', _sum: { ticket_count: 6 } },
    ]) as any;

    try {
      const trips = await AgencyDashboardService.getAgencyTrips('user_host_1');

      expect(trips.length).toBe(1);
      const t = trips[0];
      expect(t.trip_id).toBe('trip_agency_1');
      expect(t.name).toBe('Kasol Expedition');
      expect(t.agency_name).toBe('Apex Adventures');
      expect(t.is_agency_trip).toBe(true);
      expect(t.member_count).toBe(6); // Math.max(6 paid, 5 approved) = 6
      expect(t.booked_quantity).toBe(6);
      expect(t.request_count).toBe(2);
    } finally {
      prisma.hostProfile.findFirst = origHostFind;
      prisma.trip.findMany = origTripFindMany;
      prisma.tripMember.groupBy = origMemberGroupBy;
      prisma.paymentOrder.groupBy = origPaymentOrderGroupBy;
    }
  });

  it('[AGY-007] getMyAgencyProfile returns NOT_APPLIED for unapplied users and formatted profile for registered agencies', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyProfileService } = await import('../src/modules/agency/agency-profile.service.js');

    const origHostFind = prisma.hostProfile.findFirst;

    // 1. Unapplied user
    prisma.hostProfile.findFirst = (async () => null) as any;
    const unapplied = await AgencyProfileService.getMyAgencyProfile('user_fresh_1');
    expect(unapplied.status).toBe('NOT_APPLIED');
    expect(unapplied.professional_type).toBe('TOUR_OPERATOR');
    expect(unapplied.step_completed).toBe(1);


    // 2. Registered agency with KYC & bank accounts
    prisma.hostProfile.findFirst = (async () => ({
      host_id: 'host_reg_1',
      user_id: 'user_reg_1',
      status: 'approved',
      display_name: 'Himalayan Nomads',
      step_completed: 3,
      kyc: {
        pan_number: 'ABCDE1234F',
        pan_card_url: 'https://example.com/pan.jpg',
        verification_photo_url: 'https://example.com/photo.jpg',
        verification_photos: ['https://example.com/photo.jpg'],
        pan_status: 'verified',
      },
      bank_accounts: [
        {
          account_id: 'b1',
          bank_name: 'HDFC Bank',
          bank_account_number: '123456789012',
          ifsc_code: 'HDFC0001234',
          account_holder_name: 'Himalayan Nomads LLP',
          is_primary: true,
          verification_status: 'verified',
          is_deleted: false,
        },
      ],
      user: { user_id: 'user_reg_1', name: 'Nomad Admin', email: 'admin@nomads.com' },
    })) as any;

    try {
      const profile = await AgencyProfileService.getMyAgencyProfile('user_reg_1');
      expect(profile.host_id).toBe('host_reg_1');
      expect(profile.display_name).toBe('Himalayan Nomads');
      expect(profile.status).toBe('APPROVED');
      expect(profile.kyc?.pan_number).toBe('ABCDE1234F');
      expect(profile.bank_accounts.length).toBe(1);
      expect(profile.bank_accounts[0].bank_name).toBe('HDFC Bank');
    } finally {
      prisma.hostProfile.findFirst = origHostFind;
    }
  });

  it('[AGY-007] getPublicAgencyProfile resolves storefront by slug and returns published departures', async () => {
    const { prisma } = await import('../src/shared/database/prisma.client.js');
    const { AgencyProfileService } = await import('../src/modules/agency/agency-profile.service.js');

    const origHostFind = prisma.hostProfile.findFirst;
    const origTripFindMany = prisma.trip.findMany;
    const origTourFindMany = prisma.tour?.findMany;
    const origEventReviewFindMany = prisma.eventReview.findMany;

    const mockProfile = {
      host_id: 'host_public_1',
      user_id: 'user_public_1',
      display_name: 'Wanderlust India',
      city: 'Jaipur',
      logo_url: 'https://example.com/logo.jpg',
      bio: 'Curated royal Rajasthan tours',
      user: { user_id: 'user_public_1', name: 'Wanderlust Admin' },
    };

    const mockTrips = [
      {
        trip_id: 'trip_pub_1',
        name: 'Jaipur Heritage Forts',
        travel_date: '2027-10-10',
        price_per_person: 4500,
        status: 'published',
        visibility: 'public',
      },
    ];

    prisma.hostProfile.findFirst = (async () => mockProfile) as any;
    prisma.trip.findMany = (async () => mockTrips) as any;
    if (prisma.tour) prisma.tour.findMany = (async () => []) as any;
    prisma.eventReview.findMany = (async () => []) as any;

    try {
      const publicProfile = await AgencyProfileService.getPublicAgencyProfile('wanderlust-india');
      expect(publicProfile.agency_id).toBe('host_public_1');
      expect(publicProfile.display_name).toBe('Wanderlust India');
      expect(publicProfile.city).toBe('Jaipur');
      expect(publicProfile.upcoming_trips.length).toBe(1);
      expect(publicProfile.upcoming_trips[0].trip_id).toBe('trip_pub_1');
    } finally {
      prisma.hostProfile.findFirst = origHostFind;
      prisma.trip.findMany = origTripFindMany;
      if (prisma.tour) prisma.tour.findMany = origTourFindMany;
      prisma.eventReview.findMany = origEventReviewFindMany;
    }
  });

  it('[AGY-008] verifies Fastify agency endpoints enforce authentication and permission guards', async () => {
    const app = await buildApp();

    const endpoints = [
      { method: 'GET' as const, url: '/api/agency/me' },
      { method: 'GET' as const, url: '/api/agency/dashboard' },
      { method: 'GET' as const, url: '/api/agency/trips' },
      { method: 'GET' as const, url: '/api/agency/conversations' },
      { method: 'GET' as const, url: '/api/agency/settlements/summary' },
      { method: 'GET' as const, url: '/api/agency/bookings/my' },
      { method: 'GET' as const, url: '/api/agency/bank-accounts' },
      { method: 'POST' as const, url: '/api/agency/bank-account/add', payload: { account_holder_name: 'Agency', bank_account_number: '12345678', ifsc_code: 'HDFC0001234' } },
      { method: 'POST' as const, url: '/api/agency/conversations', payload: { agency_id: 'test' } },
      { method: 'POST' as const, url: '/api/agency/trips/trip_1/create-order', payload: { seats: 1 } },
    ];

    for (const ep of endpoints) {
      const res = await app.inject({
        method: ep.method,
        url: ep.url,
        payload: (ep as any).payload,
      });
      // All protected routes must reject unauthenticated requests with 401
      expect(res.statusCode).toBe(401);
    }
  });

  // --------------------------------------------------------------------------
  // 9. Agency Bank Account Dedicated Routes & Lifecycle
  // --------------------------------------------------------------------------
  it('[AGY-009] manages complete agency bank account lifecycle and enforces 3-account limit', async () => {
    const { BankService } = await import('../src/modules/hosts/bank.service.js');
    const { AgencyProfileService } = await import('../src/modules/agency/agency-profile.service.js');
    const { prisma } = await import('../src/shared/database/prisma.client.js');

    const origFindMany = prisma.hostBankAccount.findMany;
    const origFindFirst = prisma.hostBankAccount.findFirst;
    const origCount = prisma.hostBankAccount.count;
    const origCreate = prisma.hostBankAccount.create;
    const origUpdate = prisma.hostBankAccount.update;
    const origHostUpsert = prisma.hostProfile.upsert;

    const mockAccount = {
      account_id: 'bnk_agency_1',
      host_id: 'host_1',
      user_id: 'usr_agency_1',
      bank_name: 'HDFC Bank',
      account_holder_name: 'Himalayan Treks Pvt Ltd',
      ifsc_code: 'HDFC0001234',
      bank_account_number: '123456789012',
      is_primary: true,
      verification_status: 'verified',
      is_deleted: false,
      created_at: new Date(),
      updated_at: new Date(),
    };

    prisma.hostProfile.upsert = (async () => ({ host_id: 'host_1', user_id: 'usr_agency_1' })) as any;
    prisma.hostBankAccount.findMany = (async () => [mockAccount]) as any;
    prisma.hostBankAccount.findFirst = (async () => mockAccount) as any;
    prisma.hostBankAccount.create = (async ({ data }: any) => ({ ...mockAccount, ...data })) as any;
    prisma.hostBankAccount.update = (async ({ data }: any) => ({ ...mockAccount, ...data })) as any;

    try {
      // 1. List accounts via Agency BankService
      const accounts = await BankService.getAccounts('usr_agency_1');
      expect(accounts).toHaveLength(1);
      expect(accounts[0].account_id).toBe('bnk_agency_1');
      expect(accounts[0].is_primary).toBe(true);

      // 2. Add account via AgencyProfileService
      prisma.hostBankAccount.count = (async () => 1) as any;
      const addRes = await AgencyProfileService.updateAgencyBankAccount('usr_agency_1', {
        account_holder_name: 'Himalayan Treks',
        bank_account_number: '987654321012',
        ifsc_code: 'ICIC0001234',
        bank_name: 'ICICI Bank',
      });
      expect(addRes.ok).toBe(true);
      expect(addRes.bank_account).toBeDefined();

      // 3. Enforce 3-account limit (rejects new add when count >= 3)
      prisma.hostBankAccount.count = (async () => 3) as any;
      await expect(
        AgencyProfileService.updateAgencyBankAccount('usr_agency_1', {
          account_holder_name: 'Fourth Account',
          bank_account_number: '112233445566',
          ifsc_code: 'SBIN0001234',
        })
      ).rejects.toThrow(/Maximum of 3 bank accounts allowed/);

      // 4. Update existing account
      const updateRes = await AgencyProfileService.updateAgencyBankAccount('usr_agency_1', {
        account_id: 'bnk_agency_1',
        account_holder_name: 'Updated Name',
        bank_account_number: '123456789012',
        ifsc_code: 'HDFC0001234',
      });
      expect(updateRes.ok).toBe(true);

      // 5. Delete account
      const delRes = await BankService.deleteAccount('bnk_agency_1', 'usr_agency_1');
      expect(delRes.success).toBe(true);
    } finally {
      prisma.hostBankAccount.findMany = origFindMany;
      prisma.hostBankAccount.findFirst = origFindFirst;
      prisma.hostBankAccount.count = origCount;
      prisma.hostBankAccount.create = origCreate;
      prisma.hostBankAccount.update = origUpdate;
      prisma.hostProfile.upsert = origHostUpsert;
    }
  });

  // --------------------------------------------------------------------------
  // 10. Trip Completion Automatic Agency Settlement & Payout Creation Hook
  // --------------------------------------------------------------------------
  it('[AGY-011] completeTrip hook automatically creates idempotent Payout for agency trips', async () => {
    const { completeTrip } = await import('../src/modules/trips/services/tripLifecycle.service.js');
    const { prisma } = await import('../src/shared/database/prisma.client.js');

    const origTripFind = prisma.trip.findUnique;
    const origTripUpdate = prisma.trip.update;
    const origHostFindFirst = prisma.hostProfile.findFirst;
    const origHostFindUnique = prisma.hostProfile.findUnique;
    const origPayoutFind = prisma.payout.findFirst;
    const origPayoutCreate = prisma.payout.create;
    const origPaymentOrderFindMany = prisma.paymentOrder.findMany;
    const origActivityCreate = prisma.tripActivity.create;
    const origMemberFindMany = prisma.tripMember.findMany;
    const origPlatformSetting = prisma.platformSetting.findUnique;
    const origHostBankAccount = prisma.hostBankAccount.findFirst;

    const mockTrip = {
      trip_id: 'trip_agency_complete_1',
      name: 'Valley of Flowers Expedition',
      leader_id: 'usr_leader_1',
      host_profile_id: 'host_prof_1',
      creator_type: 'PROFESSIONAL',
      professional_type: 'TOUR_OPERATOR',
      status: 'active',

      travel_date: '2026-09-10',
    };

    let payoutCreated: any = null;

    prisma.trip.findUnique = (async () => mockTrip) as any;
    prisma.trip.update = (async ({ data }: any) => ({ ...mockTrip, ...data })) as any;
    prisma.hostProfile.findFirst = (async () => ({
      host_id: 'host_prof_1',
      user_id: 'usr_leader_1',
      display_name: 'Alpine Treks',
      draft_data: {},
    })) as any;
    prisma.hostProfile.findUnique = (async () => ({
      host_id: 'host_prof_1',
      user_id: 'usr_leader_1',
      display_name: 'Alpine Treks',
      draft_data: {},
    })) as any;
    prisma.platformSetting.findUnique = (async () => ({ key: 'agency_trip_commission_percentage', value: '5.0' })) as any;
    prisma.hostBankAccount.findFirst = (async () => ({ account_id: 'bnk_1', user_id: 'usr_leader_1', is_primary: true })) as any;
    prisma.payout.findFirst = (async () => null) as any;
    prisma.paymentOrder.findMany = (async (args: any) => {
      if (String(args.where?.status?.equals || args.where?.status).toLowerCase() === 'paid') {
        return [{ order_id: 'ord_1', event_id: 'trip_agency_complete_1', amount: 50000, ticket_count: 5 }];
      }
      return [];
    }) as any;
    prisma.payout.create = (async ({ data }: any) => {
      payoutCreated = data;
      return { payout_id: 'payout_123', ...data };
    }) as any;
    prisma.tripActivity.create = (async () => ({})) as any;
    prisma.tripMember.findMany = (async () => []) as any;

    try {
      const user = { user_id: 'usr_leader_1', email: 'leader@example.com', role: 'user', name: 'Leader' };
      const [res, err] = await completeTrip('trip_agency_complete_1', user as any);

      expect(err).toBeNull();
      expect(res?.ok).toBe(true);
      expect(payoutCreated).toBeDefined();
      expect(payoutCreated.source_type).toBe('AGENCY_TRIP');
      expect(payoutCreated.source_id).toBe('trip_agency_complete_1');
      expect(payoutCreated.status).toBe('pending');
      expect(payoutCreated.gross_amount).toBe(5000000n); // ₹50,000 in paise
    } finally {
      prisma.trip.findUnique = origTripFind;
      prisma.trip.update = origTripUpdate;
      prisma.hostProfile.findFirst = origHostFindFirst;
      prisma.hostProfile.findUnique = origHostFindUnique;
      prisma.platformSetting.findUnique = origPlatformSetting;
      prisma.hostBankAccount.findFirst = origHostBankAccount;
      prisma.payout.findFirst = origPayoutFind;
      prisma.payout.create = origPayoutCreate;
      prisma.paymentOrder.findMany = origPaymentOrderFindMany;
      prisma.tripActivity.create = origActivityCreate;
      prisma.tripMember.findMany = origMemberFindMany;
    }
  });
});



