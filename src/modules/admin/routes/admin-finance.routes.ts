import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from '../../../shared/database/prisma.client.js';
import { httpError } from '../../../utils/httpError.js';
import { z } from 'zod';
import { requireAdminUser } from '../admin.middleware.js';
import { SettlementControlsService, SETTLEMENT_SETTING_PREFIX, requireDisabledRelease } from '../../agency/settlement-controls.service.js';
import { normalizeRole, SETTLEMENT_HOLD_SCOPES, PAYOUT_STAGES, PAYOUT_STATES as S } from '../../../utils/roles.js';
import { CashfreeEasySplitStatus } from '../../../integrations/cashfree/easy-split/status.js';
import { CashfreeEasySplitVendor } from '../../../integrations/cashfree/easy-split/vendor.js';
import {
  AGENCY_COMMISSION_SETTING_KEY,
  getPlatformCommissionRate,
  parsePlatformCommissionRate,
  resolveAgencyCommissionRate,
  summarizeOrderCommission,
} from '../../agency/agency-commission.js';

type PayoutStageRow = { stage: string; status: string; amount_paise: bigint; utr: string | null; processed_at: Date | null };

/** Trip settlement status from its two-stage payout; null when no stage has been sent yet. */
export function stagePayoutSummary(stages?: PayoutStageRow[]) {
  if (!stages?.length) return null;
  const before = stages.find(s => s.stage === PAYOUT_STAGES.BEFORE);
  const after = stages.find(s => s.stage === PAYOUT_STAGES.AFTER);
  const done = (s?: PayoutStageRow) => !s || s.status === S.COMPLETED || s.status === S.NOT_REQUIRED;
  const completed = stages.filter(s => s.status === S.COMPLETED);
  const paidPaise = completed.reduce((sum, s) => sum + s.amount_paise, 0n);
  let status: string | null = null;
  if (stages.some(s => s.status === S.PROCESSING)) status = 'PROCESSING';
  else if (stages.some(s => s.status === S.FAILED || s.status === S.REVERSED)) status = 'FAILED';
  else if (paidPaise > 0n && done(before) && done(after)) status = 'SETTLED';
  else if (before?.status === S.COMPLETED) status = 'ADVANCE_PAID';
  if (!status) return null;
  const latest = [...completed].sort((a, b) => (b.processed_at?.getTime() || 0) - (a.processed_at?.getTime() || 0))[0];
  return {
    status,
    paid: Number(paidPaise) / 100,
    reference: latest?.utr || null,
    processed_at: latest?.processed_at || null,
    stages: stages.map(s => ({ stage: s.stage, status: s.status, amount: Number(s.amount_paise) / 100, utr: s.utr })),
  };
}

const RefundDecisionIn = z.object({ action: z.enum(['approve', 'reject']) }).strict();

export async function adminFinanceRoutes(app: FastifyInstance): Promise<void> {
  // Ticket Bookings & Refund Requests
  app.get('/bookings', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { refund_status?: string };

    const bookings = await prisma.eventBooking.findMany({
      where: q.refund_status && q.refund_status !== 'all' ? { refund_status: q.refund_status } : undefined,
      include: {
        user: { select: { name: true, email: true } },
        event: { select: { title: true } },
        ticket_type: { select: { name: true, price: true } },
      },
      orderBy: { created_at: 'desc' },
      take: 100,
    });

    return bookings;
  });

  app.post('/bookings/:bookingId/refund', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { bookingId } = request.params as { bookingId: string };
    // B20: the action must be explicit. Previously any value other than "reject"
    // (including a missing body or a typo) approved and sent a real refund.
    const parsed = RefundDecisionIn.safeParse(request.body ?? {});
    if (!parsed.success) throw httpError(400, 'Choose "approve" or "reject" for this refund.');
    const { action } = parsed.data;

    const booking = await prisma.eventBooking.findUnique({ where: { booking_id: bookingId } });
    if (!booking) throw httpError(404, 'Booking not found');
    const { EventRefundService } = await import('../../bookings/event-refund.service.js');

    if (action === 'reject') {
      const updated = await EventRefundService.reject(bookingId);

      await prisma.adminAuditLog.create({
        data: {
          admin_id: admin.user_id,
          admin_name: admin.name,
          action: 'REFUND_REJECT',
          target_type: 'PAYOUT',
          target_id: bookingId,
          details: `Refund rejected for booking ${bookingId}`,
        },
      });

      return updated;
    }

    const refund = await EventRefundService.approve(bookingId, booking.refund_reason || 'Admin approved refund');

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: 'REFUND_APPROVE',
        target_type: 'PAYOUT',
        target_id: bookingId,
        details: `Refund approved for booking ${bookingId}. Provider refundId: ${refund.refundId || 'N/A'}, status: ${refund.status}`,
      },
    });

    return prisma.eventBooking.findUnique({ where: { booking_id: bookingId } });
  });

  // Audit Logs & System Settings
  app.get('/audit-logs', async (request: FastifyRequest) => {
    requireAdminUser(request);
    return prisma.adminAuditLog.findMany({
      take: 100,
      orderBy: { created_at: 'desc' },
    });
  });

  app.get('/settings', async (request: FastifyRequest) => {
    requireAdminUser(request);
    return prisma.platformSetting.findMany();
  });

  app.put('/settings', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { settings } = request.body as { settings: Array<{ key: string; value: string; description?: string }> };

    if ((settings || []).some(s => typeof s?.key === 'string' && s.key.trim().toLowerCase().startsWith(SETTLEMENT_SETTING_PREFIX))) {
      throw httpError(400, 'Use the audited settlement controls screen to update settlement settings or holds.');
    }

    for (const s of settings || []) {
      await prisma.platformSetting.upsert({
        where: { key: s.key },
        create: { key: s.key, value: s.value, description: s.description || '' },
        update: { value: s.value, description: s.description || '' },
      });
    }

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: 'UPDATE_PLATFORM_SETTINGS',
        target_type: 'SETTING',
        target_id: 'global',
        details: `Updated ${settings?.length || 0} settings`,
      },
    });

    return prisma.platformSetting.findMany();
  });

  // Admin Finance & Agency Settlements Hub
  // Paid tour-package bookings with the commission fixed at payment time.
  app.get('/finance/tour-bookings', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { host_id?: string; limit?: string };
    const take = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    // Gateway-paid only: manual/offline bookings have no provider order and no platform commission.
    const where = {
      status: 'CONFIRMED',
      provider_order_id: { not: null },
      items: { some: { departure: q.host_id ? { tour: { host_id: q.host_id } } : { isNot: null } } },
    };

    const [rows, totals, platformRate] = await Promise.all([
      prisma.booking.findMany({
        where,
        orderBy: { created_at: 'desc' },
        take,
        select: {
          booking_id: true,
          booking_reference: true,
          total_price_paise: true,
          payment_provider: true,
          provider_payment_id: true,
          paid_at: true,
          created_at: true,
          commission_rate: true,
          commission_amount_paise: true,
          net_amount_paise: true,
          user: { select: { name: true } },
          items: {
            take: 1,
            select: {
              quantity: true,
              departure: {
                select: {
                  start_date: true,
                  tour: { select: { title: true, host: { select: { host_id: true, display_name: true } } } },
                },
              },
            },
          },
        },
      }),
      prisma.booking.aggregate({
        where,
        _count: { _all: true },
        _sum: { total_price_paise: true, commission_amount_paise: true, net_amount_paise: true },
      }),
      getPlatformCommissionRate(),
    ]);

    const inr = (paise: bigint | null | undefined) => (paise == null ? null : Number(paise) / 100);
    return {
      platform_commission_rate: platformRate,
      totals: {
        bookings: totals._count._all,
        gross_inr: inr(totals._sum.total_price_paise) ?? 0,
        commission_inr: inr(totals._sum.commission_amount_paise) ?? 0,
        net_payable_inr: inr(totals._sum.net_amount_paise) ?? 0,
      },
      bookings: rows.map((b) => {
        const item = b.items[0];
        return {
          booking_id: b.booking_id,
          booking_reference: b.booking_reference,
          traveler_name: b.user?.name || null,
          tour_title: item?.departure?.tour?.title || null,
          departure_date: item?.departure?.start_date || null,
          seats: item?.quantity ?? null,
          agency_id: item?.departure?.tour?.host?.host_id || null,
          agency_name: item?.departure?.tour?.host?.display_name || null,
          gross_inr: inr(b.total_price_paise),
          // Null on bookings confirmed before commission was recorded per booking.
          commission_rate: b.commission_amount_paise == null ? null : b.commission_rate,
          commission_inr: inr(b.commission_amount_paise),
          net_payable_inr: inr(b.net_amount_paise),
          // Online tour bookings from before the column existed were all Razorpay.
          payment_provider: b.payment_provider ?? 'razorpay',
          payment_reference: b.provider_payment_id,
          paid_at: b.paid_at || null,
          booked_at: b.created_at,
        };
      }),
    };
  });

  app.get('/finance/settlements', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { status?: string; search?: string };

    // Fetch platform settings, commercial departures, legacy trips, payment orders, and payouts concurrently
    const [settings, departures, trips, allPaymentOrders, allPayouts, stagePlans] = await Promise.all([
      prisma.platformSetting.findMany({
        select: { key: true, value: true },
      }),
      prisma.departure.findMany({
        include: {
          tour: {
            include: {
              host: {
                select: {
                  host_id: true,
                  display_name: true,
                  legal_business_name: true,
                  logo_url: true,
                  contact_phone: true,
                  contact_email: true,
                  draft_data: true,
                  commission_rate_override: true,
                  bank_accounts: {
                    where: { is_deleted: false },
                    orderBy: [{ is_primary: 'desc' }, { created_at: 'desc' }],
                  },
                },
              },
            },
          },
          booking_items: {
            include: {
              booking: {
                select: {
                  booking_id: true,
                  booking_reference: true,
                  status: true,
                  total_price_paise: true,
                  commission_rate: true,
                  commission_amount_paise: true,
                  net_amount_paise: true,
                  paid_at: true,
                  provider_payment_id: true,
                  payment_provider: true,
                  user: { select: { name: true, email: true } },
                },
              },
            },
          },
        },
        orderBy: { start_date: 'desc' },
      }).catch(() => []),
      prisma.trip.findMany({
        where: {
          OR: [
            { creator_type: 'PROFESSIONAL' },
            { host_profile_id: { not: null } },
          ],
        },
        select: {
          trip_id: true,
          name: true,
          status: true,
          travel_date: true,
          destination: true,
          start_location: true,
          cover_url: true,
          creator_type: true,
          host_profile_id: true,
          leader_id: true,
          host_profile: {
            select: {
              host_id: true,
              display_name: true,
              logo_url: true,
              contact_phone: true,
              contact_email: true,
              draft_data: true,
              commission_rate_override: true,
              bank_accounts: {
                where: { is_deleted: false },
                orderBy: [{ is_primary: 'desc' }, { created_at: 'desc' }],
              },
            },
          },
        },
        orderBy: { created_at: 'desc' },
      }).catch(() => []),
      prisma.paymentOrder.findMany({
        select: {
          event_id: true,
          status: true,
          reservation_status: true,
          amount: true,
          ticket_count: true,
          commission_amount: true,
        },
      }).catch(() => []),
      prisma.payout.findMany({
        select: {
          source_type: true,
          source_id: true,
          event_id: true,
          status: true,
          razorpay_payout_id: true,
          utr: true,
          processed_at: true,
          payout_id: true,
          bank_account_id: true,
          failure_reason: true,
        },
      }).catch(() => []),
      prisma.departurePayoutPlan.findMany({
        select: { departure_id: true, stages: { select: { stage: true, status: true, amount_paise: true, utr: true, processed_at: true } } },
      }).catch(() => []),
    ]);
    const stagesByDeparture = new Map(stagePlans.map(plan => [plan.departure_id, plan.stages]));

    const settingsMap = new Map<string, string>();
    for (const s of settings) settingsMap.set(s.key, s.value);

    const defaultCommission = parsePlatformCommissionRate(settingsMap.get(AGENCY_COMMISSION_SETTING_KEY));

    const ordersByTrip = new Map<string, any[]>();
    for (const ord of allPaymentOrders) {
      if (!ordersByTrip.has(ord.event_id)) ordersByTrip.set(ord.event_id, []);
      ordersByTrip.get(ord.event_id)!.push(ord);
    }

    const payoutsByTrip = new Map<string, typeof allPayouts[0]>();
    for (const p of allPayouts) {
      const key = p.source_id || p.event_id;
      if (key) payoutsByTrip.set(key, p);
    }

    const settlements: any[] = [];
    let totalGross = 0;
    let totalPlatformCommission = 0;
    let totalNetEarnings = 0;
    let totalPending = 0;
    let totalEligible = 0;
    let totalProcessing = 0;
    let totalSubmitted = 0;
    let totalSettled = 0;
    let totalOnHold = 0;
    let totalFailed = 0;

    // 1. Process Commercial Departures (Tour Operator Marketplace)
    for (const dep of departures) {
      const tour = dep.tour;
      const hostProfile = tour?.host;
      const draftData = (hostProfile?.draft_data as any) || {};

      const appliedCommission = resolveAgencyCommissionRate(
        hostProfile?.commission_rate_override,
        defaultCommission
      );

      const confirmedItems = (dep.booking_items || []).filter(
        (bi) => bi.booking?.status === 'CONFIRMED'
      );
      const refundedItems = (dep.booking_items || []).filter(
        (bi) => bi.booking?.status === 'REFUNDED'
      );

      const confirmedSeats = confirmedItems.reduce(
        (sum, bi) => sum + (bi.quantity || 1),
        0
      ) || dep.booked_seats || 0;

      let grossSales = 0;
      let platformCommission = 0;
      let netAgencyEarnings = 0;

      for (const bi of confirmedItems) {
        const b = bi.booking;
        if (!b) continue;
        const itemGross = Number(b.total_price_paise || 0n) / 100;
        grossSales += itemGross;

        let itemCommission: number;
        if (b.commission_amount_paise != null) {
          itemCommission = Number(b.commission_amount_paise) / 100;
        } else {
          itemCommission = Number(((itemGross * appliedCommission) / 100).toFixed(2));
        }
        platformCommission += itemCommission;

        if (b.net_amount_paise != null) {
          netAgencyEarnings += Number(b.net_amount_paise) / 100;
        } else {
          netAgencyEarnings += itemGross - itemCommission;
        }
      }

      grossSales = Number(grossSales.toFixed(2));
      platformCommission = Number(platformCommission.toFixed(2));
      netAgencyEarnings = Math.max(0, Number(netAgencyEarnings.toFixed(2)));

      let refundedAmount = 0;
      for (const bi of refundedItems) {
        if (bi.booking) refundedAmount += Number(bi.booking.total_price_paise || 0n) / 100;
      }
      refundedAmount = Number(refundedAmount.toFixed(2));

      const activeBanks = (hostProfile?.bank_accounts || []).filter((b: any) => !b.is_deleted);
      const primaryBank =
        activeBanks.find((b: any) => b.is_primary) ||
        activeBanks[0] ||
        (draftData.bank_account_number
          ? {
              account_id: 'draft',
              bank_name: draftData.bank_name || 'Bank',
              bank_account_number: draftData.bank_account_number || '',
              ifsc_code: draftData.ifsc_code || '',
              account_holder_name: draftData.account_holder_name || hostProfile?.display_name || 'Agency Account',
              upi_id: draftData.upi_id || null,
              verification_status: draftData.bank_verification_status || 'pending',
            }
          : null);

      const isBankVerified = Boolean(primaryBank && primaryBank.verification_status === 'verified');
      const payoutRecord = payoutsByTrip.get(dep.departure_id);

      const isCompleted =
        dep.status === 'COMPLETED' ||
        dep.status === 'CLOSED' ||
        (dep.end_date && new Date(dep.end_date) < new Date());

      let settlementStatus = 'PENDING';
      if (payoutRecord) {
        if (payoutRecord.status === 'completed' || payoutRecord.status === 'settled') {
          settlementStatus = 'SETTLED';
        } else if (payoutRecord.status === 'submitted') {
          settlementStatus = 'SUBMITTED';
        } else if (payoutRecord.status === 'processing') {
          settlementStatus = 'PROCESSING';
        } else if (payoutRecord.status === 'on_hold') {
          settlementStatus = 'ON_HOLD';
        } else if (payoutRecord.status === 'failed') {
          settlementStatus = 'FAILED';
        } else if (payoutRecord.status === 'eligible') {
          settlementStatus = isBankVerified ? 'ELIGIBLE' : 'ON_HOLD';
        } else {
          settlementStatus = isCompleted ? (isBankVerified ? 'ELIGIBLE' : 'ON_HOLD') : 'PENDING';
        }
      } else {
        const localHolds = SettlementControlsService.localHolds(
          settingsMap,
          hostProfile?.host_id || null,
          dep.departure_id
        );
        if (localHolds.trip.active || localHolds.partner.active) {
          settlementStatus = 'ON_HOLD';
        } else if (isCompleted) {
          settlementStatus = isBankVerified ? 'ELIGIBLE' : 'ON_HOLD';
        } else {
          settlementStatus = 'PENDING';
        }
      }

      const stagePayout = stagePayoutSummary(stagesByDeparture.get(dep.departure_id));
      if (stagePayout) settlementStatus = stagePayout.status;
      else if (netAgencyEarnings <= 0 && settlementStatus !== 'SETTLED') settlementStatus = 'NO_EARNINGS';

      totalGross += grossSales;
      totalPlatformCommission += platformCommission;
      totalNetEarnings += netAgencyEarnings;

      if (settlementStatus === 'ADVANCE_PAID') {
        const paid = Math.min(netAgencyEarnings, stagePayout!.paid);
        totalSettled += paid;
        totalPending += netAgencyEarnings - paid;
      } else if (settlementStatus === 'SETTLED') totalSettled += netAgencyEarnings;
      else if (settlementStatus === 'SUBMITTED') totalSubmitted += netAgencyEarnings;
      else if (settlementStatus === 'PROCESSING') totalProcessing += netAgencyEarnings;
      else if (settlementStatus === 'ELIGIBLE') totalEligible += netAgencyEarnings;
      else if (settlementStatus === 'ON_HOLD') totalOnHold += netAgencyEarnings;
      else if (settlementStatus === 'FAILED') totalFailed += netAgencyEarnings;
      else totalPending += netAgencyEarnings;

      const startDateStr = dep.start_date ? new Date(dep.start_date).toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
      const endDateStr = dep.end_date ? new Date(dep.end_date).toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
      const dateRangeStr = endDateStr && endDateStr !== startDateStr ? `${startDateStr} - ${endDateStr}` : startDateStr;
      const tripDisplayName = `${tour?.title || 'Tour'} (${dateRangeStr})`;

      const record = {
        trip_id: dep.departure_id,
        departure_id: dep.departure_id,
        tour_id: dep.tour_id,
        trip_name: tripDisplayName,
        tour_title: tour?.title || 'Tour',
        tour_status: normalizeRole(tour?.status) || null,
        trip_status: dep.status.toLowerCase(),
        is_completed: isCompleted,
        travel_date: dep.start_date ? new Date(dep.start_date).toISOString() : '',
        end_date: dep.end_date ? new Date(dep.end_date).toISOString() : null,
        destination: tour?.destination_city || tour?.title || '',
        start_location: tour?.start_city || '',
        cover_url: tour?.cover_image_url || '',
        agency_id: hostProfile?.host_id || tour?.host_id,
        agency_name: hostProfile?.display_name || hostProfile?.legal_business_name || 'Verified Agency',
        agency_logo: hostProfile?.logo_url,
        contact_phone: hostProfile?.contact_phone || '',
        contact_email: hostProfile?.contact_email || '',
        gross_sales: grossSales,
        confirmed_seats: confirmedSeats,
        total_seats: dep.total_seats,
        total_bookings: confirmedItems.length,
        commission_rate_percentage: appliedCommission,
        platform_commission: platformCommission,
        refunded_amount: refundedAmount,
        net_agency_earnings: netAgencyEarnings,
        settlement_status: settlementStatus,
        local_holds: SettlementControlsService.localHolds(settingsMap, hostProfile?.host_id || null, dep.departure_id),
        bank_account: primaryBank ? {
          account_id: primaryBank.account_id,
          bank_name: primaryBank.bank_name,
          bank_account_number: `••••${String(primaryBank.bank_account_number || '').slice(-4)}`,
          account_holder_name: primaryBank.account_holder_name,
          ifsc_code: primaryBank.ifsc_code,
          verification_status: primaryBank.verification_status,
        } : null,
        payout_reference: stagePayout?.reference || payoutRecord?.razorpay_payout_id || payoutRecord?.utr || null,
        payout_id: payoutRecord?.payout_id || null,
        processed_at: stagePayout?.processed_at || payoutRecord?.processed_at || null,
        paid_amount: stagePayout?.paid ?? (settlementStatus === 'SETTLED' ? netAgencyEarnings : 0),
        payout_stages: stagePayout?.stages || [],
        failure_reason: payoutRecord?.failure_reason || null,
        bookings: confirmedItems.map((bi) => ({
          booking_id: bi.booking.booking_id,
          booking_reference: bi.booking.booking_reference,
          seats: bi.quantity || 1,
          paid_at: bi.booking.paid_at,
          provider_payment_id: bi.booking.provider_payment_id,
          payment_provider: bi.booking.payment_provider || 'razorpay',
          total_price: Number(bi.booking.total_price_paise) / 100,
          commission: bi.booking.commission_amount_paise ? Number(bi.booking.commission_amount_paise) / 100 : undefined,
          net_amount: bi.booking.net_amount_paise ? Number(bi.booking.net_amount_paise) / 100 : undefined,
          traveler_name: bi.booking.user?.name || 'Traveler',
          traveler_email: bi.booking.user?.email || '',
        })),
      };

      if (q.status && q.status !== 'all' && settlementStatus.toLowerCase() !== q.status.toLowerCase()) {
        continue;
      }
      if (q.search && q.search.trim()) {
        const s = q.search.toLowerCase().trim();
        const matches =
          record.trip_name.toLowerCase().includes(s) ||
          record.agency_name.toLowerCase().includes(s) ||
          record.destination.toLowerCase().includes(s) ||
          record.trip_id.toLowerCase().includes(s);
        if (!matches) continue;
      }

      settlements.push(record);
    }

    // 2. Process Legacy Professional Trips (if any exist)
    for (const trip of trips) {
      const orders = ordersByTrip.get(trip.trip_id) || [];
      const paidOrders = orders.filter((o) => o.status === 'paid' && o.reservation_status === 'confirmed');
      const refundedOrders = orders.filter((o) => o.status === 'refunded');

      const confirmedSeats = paidOrders.reduce((sum, o) => sum + (o.ticket_count || 1), 0);
      const refundedAmount = Number(refundedOrders.reduce((sum, o) => sum + (o.amount || 0), 0).toFixed(2));

      const hostProfile = trip.host_profile;
      const draftData = (hostProfile?.draft_data as any) || {};

      const appliedCommission = resolveAgencyCommissionRate(hostProfile?.commission_rate_override, defaultCommission);
      const { gross: grossSales, commission: platformCommission } = summarizeOrderCommission(paidOrders, appliedCommission);

      if (grossSales === 0 && orders.length === 0) continue;

      const netAgencyEarnings = Math.max(0, Number((grossSales - platformCommission - refundedAmount).toFixed(2)));

      const activeBanks = (hostProfile?.bank_accounts || []).filter((b: any) => !b.is_deleted);
      const primaryBank =
        activeBanks.find((b: any) => b.is_primary) ||
        activeBanks[0] ||
        (draftData.bank_account_number
          ? {
              bank_name: draftData.bank_name || 'Bank',
              bank_account_number: draftData.bank_account_number || '',
              ifsc_code: draftData.ifsc_code || '',
              account_holder_name: draftData.account_holder_name || hostProfile?.display_name || 'Agency Account',
              upi_id: draftData.upi_id || null,
              verification_status: draftData.bank_verification_status || 'pending',
            }
          : null);

      const isBankVerified = Boolean(primaryBank && primaryBank.verification_status === 'verified');
      const payoutRecord = payoutsByTrip.get(trip.trip_id);

      let settlementStatus = 'PENDING';
      if (payoutRecord) {
        if (payoutRecord.status === 'completed' || payoutRecord.status === 'settled') {
          settlementStatus = 'SETTLED';
        } else if (payoutRecord.status === 'submitted') {
          settlementStatus = 'SUBMITTED';
        } else if (payoutRecord.status === 'processing') {
          settlementStatus = 'PROCESSING';
        } else if (payoutRecord.status === 'on_hold') {
          settlementStatus = 'ON_HOLD';
        } else if (payoutRecord.status === 'failed') {
          settlementStatus = 'FAILED';
        } else if (payoutRecord.status === 'eligible') {
          settlementStatus = isBankVerified ? 'ELIGIBLE' : 'ON_HOLD';
        }
      } else {
        if (trip.status === 'completed') {
          settlementStatus = isBankVerified ? 'ELIGIBLE' : 'ON_HOLD';
        } else {
          settlementStatus = 'PENDING';
        }
      }

      totalGross += grossSales;
      totalPlatformCommission += platformCommission;
      totalNetEarnings += netAgencyEarnings;

      if (settlementStatus === 'SETTLED') totalSettled += netAgencyEarnings;
      else if (settlementStatus === 'SUBMITTED') totalSubmitted += netAgencyEarnings;
      else if (settlementStatus === 'PROCESSING') totalProcessing += netAgencyEarnings;
      else if (settlementStatus === 'ELIGIBLE') totalEligible += netAgencyEarnings;
      else if (settlementStatus === 'ON_HOLD') totalOnHold += netAgencyEarnings;
      else if (settlementStatus === 'FAILED') totalFailed += netAgencyEarnings;
      else totalPending += netAgencyEarnings;

      const record = {
        trip_id: trip.trip_id,
        trip_name: trip.name,
        trip_status: trip.status,
        travel_date: trip.travel_date,
        destination: trip.destination,
        start_location: trip.start_location,
        cover_url: trip.cover_url,
        agency_id: hostProfile?.host_id || trip.host_profile_id || trip.leader_id,
        agency_name: hostProfile?.display_name || 'Verified Agency',
        agency_logo: hostProfile?.logo_url,
        contact_phone: hostProfile?.contact_phone || '',
        contact_email: hostProfile?.contact_email || '',
        gross_sales: grossSales,
        confirmed_seats: confirmedSeats,
        total_bookings: paidOrders.length,
        commission_rate_percentage: appliedCommission,
        platform_commission: platformCommission,
        refunded_amount: refundedAmount,
        net_agency_earnings: netAgencyEarnings,
        settlement_status: settlementStatus,
        local_holds: SettlementControlsService.localHolds(settingsMap, hostProfile?.host_id || null, trip.trip_id),
        bank_account: primaryBank ? {
          bank_name: primaryBank.bank_name,
          bank_account_number: `••••${String(primaryBank.bank_account_number || '').slice(-4)}`,
          account_holder_name: primaryBank.account_holder_name,
          ifsc_code: primaryBank.ifsc_code,
          verification_status: primaryBank.verification_status,
        } : null,
        payout_reference: payoutRecord?.razorpay_payout_id || null,
        processed_at: payoutRecord?.processed_at || null,
        failure_reason: null,
      };

      if (q.status && q.status !== 'all' && settlementStatus.toLowerCase() !== q.status.toLowerCase()) {
        continue;
      }
      if (q.search && q.search.trim()) {
        const s = q.search.toLowerCase().trim();
        const matches =
          record.trip_name.toLowerCase().includes(s) ||
          record.agency_name.toLowerCase().includes(s) ||
          record.trip_id.toLowerCase().includes(s);
        if (!matches) continue;
      }

      settlements.push(record);
    }

    // Sort settlements: departures with bookings/sales first, then descending by date
    settlements.sort((a, b) => {
      const aSales = a.gross_sales > 0 || (a.confirmed_seats || 0) > 0 ? 1 : 0;
      const bSales = b.gross_sales > 0 || (b.confirmed_seats || 0) > 0 ? 1 : 0;
      if (bSales !== aSales) return bSales - aSales;
      return new Date(b.travel_date || 0).getTime() - new Date(a.travel_date || 0).getTime();
    });

    return {
      metrics: {
        total_gross: Number(totalGross.toFixed(2)),
        total_platform_commission: Number(totalPlatformCommission.toFixed(2)),
        total_net_earnings: Number(totalNetEarnings.toFixed(2)),
        total_pending: Number(totalPending.toFixed(2)),
        total_eligible: Number(totalEligible.toFixed(2)),
        total_processing: Number(totalProcessing.toFixed(2)),
        total_submitted: Number(totalSubmitted.toFixed(2)),
        total_settled: Number(totalSettled.toFixed(2)),
        total_on_hold: Number(totalOnHold.toFixed(2)),
        total_failed: Number(totalFailed.toFixed(2)),
        default_commission_percentage: defaultCommission,
      },
      settlements,
    };
  });

  // Controls never execute a transfer or assign a provider outcome.
  app.get('/finance/cashfree-status', async (request) => {
    requireAdminUser(request);
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).some(key => key !== 'vendor_id') || (query.vendor_id !== undefined && typeof query.vendor_id !== 'string')) {
      throw httpError(400, 'Provide only a vendor_id. Cashfree environment and credentials are controlled by the server.');
    }
    return CashfreeEasySplitStatus.read(query.vendor_id as string | undefined);
  });

  app.get('/finance/cashfree-vendors', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const hosts = await prisma.hostProfile.findMany({
      where: {
        status: { in: ['approved', 'submitted'] },
      },
      select: {
        host_id: true,
        display_name: true,
        legal_business_name: true,
        professional_type: true,
        business_type: true,
        status: true,
        contact_email: true,
        contact_phone: true,
        draft_data: true,
        user: { select: { name: true, email: true, phone: true } },
        bank_accounts: {
          where: { is_deleted: false },
          select: {
            account_id: true,
            bank_name: true,
            account_holder_name: true,
            bank_account_number: true,
            ifsc_code: true,
            verification_status: true,
            is_primary: true,
          },
        },
        kyc: {
          select: {
            pan_status: true,
            pan_number: true,
            gst_number: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
      take: 100,
    });

    return hosts
      .filter((h) => {
        const draft = (h.draft_data as any) || {};
        const activeBanks = (h.bank_accounts || []).filter((b: any) => !b.is_deleted);
        return activeBanks.length > 0 || Boolean(draft.bank_account_number && draft.ifsc_code);
      })
      .map((h) => {
        const draft = (h.draft_data as any) || {};
        const activeBanks = (h.bank_accounts || []).filter((b: any) => !b.is_deleted);
        const verifiedBank = activeBanks.find((b: any) => b.verification_status === 'verified');
        const primaryBank =
          activeBanks.find((b: any) => b.is_primary && b.verification_status === 'verified') ||
          verifiedBank ||
          activeBanks.find((b: any) => b.is_primary) ||
          activeBanks[0];
        const bankName = primaryBank?.bank_name || draft.bank_name || 'Bank';
        const rawAccount = primaryBank?.bank_account_number || draft.bank_account_number;
        const bankAccountMasked = rawAccount ? `••••${String(rawAccount).slice(-4)}` : null;
        const bankIfsc = primaryBank?.ifsc_code || draft.ifsc_code || null;

        const displayName = h.display_name || draft.agency_name || draft.business_name || draft.fullName || null;
        const legalName = h.legal_business_name || draft.legal_business_name || null;
        const agencyName = displayName || legalName || h.user?.name || 'Unnamed Agency';

        return {
          host_id: h.host_id,
          agency_name: agencyName,
          display_name: displayName,
          legal_business_name: legalName,
          professional_type: h.professional_type || (draft.is_tour_operator ? 'TOUR_OPERATOR' : null),
          email: h.contact_email || h.user?.email || null,
          phone: h.contact_phone || h.user?.phone || null,
          business_type: h.business_type,
          status: h.status,
          has_verified_bank: Boolean(verifiedBank),
          bank_name: bankName,
          bank_account_masked: bankAccountMasked,
          bank_ifsc: bankIfsc,
          has_pan: Boolean(h.kyc?.pan_number || draft.pan_number),
          cashfree_vendor_id: draft.cashfree_vendor_id || null,
          cashfree_vendor_status: draft.cashfree_vendor_status || null,
          cashfree_vendor_synced_at: draft.cashfree_vendor_synced_at || null,
        };
      });
  });

  app.get('/finance/cashfree-vendor/:hostId', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const { hostId } = request.params as { hostId: string };
    return CashfreeEasySplitVendor.getVendorForHost(hostId);
  });

  app.post('/finance/cashfree-vendor/sync/:hostId', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { hostId } = request.params as { hostId: string };
    const syncResult = await CashfreeEasySplitVendor.syncVendorForHost(hostId);

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: 'CASHFREE_VENDOR_SYNC',
        target_type: 'HOST_PROFILE',
        target_id: hostId,
        details: `Synced partner ${hostId} as Cashfree vendor ${syncResult.vendor_id} (${syncResult.action})`,
      },
    }).catch(() => { });

    return syncResult;
  });
  app.get('/finance/settlement-controls', async (request) => {
    requireAdminUser(request);
    return SettlementControlsService.policy();
  });
  app.put('/finance/settlement-controls', async (request) => {
    const admin = requireAdminUser(request);
    return SettlementControlsService.updatePolicy(request.body, admin);
  });
  app.get('/finance/settlements/:tripId/preview', async (request) => {
    requireAdminUser(request);
    return SettlementControlsService.preview((request.params as { tripId: string }).tripId);
  });
  app.put('/finance/settlement-holds/:scope/:id', async (request) => {
    const admin = requireAdminUser(request);
    const { scope, id } = request.params as { scope: 'PARTNER' | 'TRIP'; id: string };
    return SettlementControlsService.updateHold(scope, id, request.body, admin);
  });
  app.post('/finance/settlements/:tripId/action', async (request) => {
    const admin = requireAdminUser(request);
    const body = request.body as { action?: string; revision?: number; reason?: string } | null;
    requireDisabledRelease(body?.action);
    return SettlementControlsService.updateHold(SETTLEMENT_HOLD_SCOPES.TRIP,
      (request.params as { tripId: string }).tripId,
      { revision: body?.revision, active: body?.action === 'hold', reason: body?.reason }, admin);
  });

  for (const path of ['/finance/settlements/:tripId/initiate', '/finance/settlements/:tripId/mark-paid']) {
    app.post(path, async request => {
      requireAdminUser(request);
      throw httpError(409, 'Manual payout submission and Mark as Paid are disabled. Use the reviewed two-stage payout workflow and provider reconciliation.');
    });
  }
  for (const [path, active] of [['/finance/settlements/:tripId/hold', true], ['/finance/settlements/:tripId/release-hold', false]] as const) {
    app.post(path, async request => {
      const admin = requireAdminUser(request);
      const body = request.body as { revision?: number; reason?: string } | undefined;
      return SettlementControlsService.updateHold(SETTLEMENT_HOLD_SCOPES.TRIP, (request.params as { tripId: string }).tripId,
        { active, revision: body?.revision, reason: body?.reason }, admin);
    });
  }
}
