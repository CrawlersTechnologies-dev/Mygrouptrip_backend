import { env } from '../../config/env.js';
import { PAYOUT_STAGES, LEGACY_PAID_PAYOUT_STATES, PAYOUT_STATES, PAYMENT_STATUSES, BOOKING_STATUSES, normalizeRole } from '../../utils/roles.js';
import { toCanonicalPayoutReference } from '../../utils/ids.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../shared/errors/http-error.js';
import { getPlatformCommissionRate, resolveAgencyCommissionRate, summarizeSettlementOrders } from './agency-commission.js';

export interface TripBreakdownItem {
  trip_id: string;
  name: string;
  travel_date: string | Date | null;
  seats_booked: number;
  max_capacity: number;
  gross_sales: number;
  commission: number;
  net_payable: number;
  refund_total: number;
}

export interface AgencySettlementSummary {
  host_id: string;
  agency_name: string;
  commission_rate_percentage: number;
  gross_sales: number;
  total_confirmed_seats: number;
  total_confirmed_bookings: number;
  platform_commission: number;
  refund_total: number;
  net_agency_earnings: number;
  already_settled: number;
  pending_settlement: number;
  payouts_history: any[];
  trip_breakdowns: TripBreakdownItem[];
  tour_sales: TourSalesSummary;
}

/**
 * Paid tour-package bookings (tours/departures). Commission and net cover only bookings whose
 * commission was recorded at payment; older bookings are counted in unrecorded_commission_bookings.
 */
export interface TourSalesSummary {
  confirmed_bookings: number;
  gross_sales: number;
  platform_commission: number;
  net_earnings: number;
  unrecorded_commission_bookings: number;
}

export interface AgencyPayoutRecord {
  id: string;
  payout_reference?: string;
  type: string;
  reference: string | null;
  initiatedDate: string;
  settledDate: string | null;
  grossAmount: number | null;
  deductions: number | null;
  netPayout: number;
  bankAccount: string | null;
  utr: string | null;
  status: string;
  sourceId: string | null;
  sourceTitle: string | null;
  departureDate: string | null;
  refunds: number | null;
  adjustments: number | null;
  netEarnings: number | null;
  breakdownScope: 'PAYOUT' | 'DEPARTURE';
  recordKind: 'PLANNED' | 'TRANSFER';
  dispatchedDate: string | null;
  environment: string | null;
  holdReason: string | null;
  clearanceDate: string | null;
}

export class AgencySettlementService {
  /**
   * 1. Calculate dynamic or default platform commission
   */
  static calculateCommission(grossAmount: number, customRate = 5.0): {
    ratePercentage: number;
    commissionAmount: number;
    netAmount: number;
  } {
    const rate = Math.max(0, Math.min(100, Number(customRate || 5.0)));
    const commissionAmount = Number(((grossAmount * rate) / 100).toFixed(2));
    const netAmount = Math.max(0, Number((grossAmount - commissionAmount).toFixed(2)));
    return {
      ratePercentage: rate,
      commissionAmount,
      netAmount,
    };
  }

  /**
   * 2. Agency Financial Ledger & Settlement Summary
   * Calculates gross sales, platform commissions, processed refunds,
   * payout history, and pending net payable balances.
   */
  static async getAgencySettlementSummary(hostUserId: string): Promise<AgencySettlementSummary> {
    const hostProfile = await prisma.hostProfile.findFirst({
      where: { user_id: hostUserId },
    });

    if (!hostProfile) {
      throw httpError(404, 'Agency profile not found');
    }

    const trips = await prisma.trip.findMany({
      where: {
        OR: [
          { host_profile_id: hostProfile.host_id },
          { leader_id: hostUserId, creator_type: 'PROFESSIONAL' },
        ],
      },
      select: {
        trip_id: true,
        name: true,
        travel_date: true,
        max_members: true,
        price_per_person: true,
      },
    });

    const tripIds = trips.map((t) => t.trip_id);

    // Paid confirmed orders
    const paidOrders = await prisma.paymentOrder.findMany({
      where: {
        event_id: { in: tripIds },
        status: { equals: PAYMENT_STATUSES.PAID, mode: 'insensitive' },
        reservation_status: { equals: BOOKING_STATUSES.CONFIRMED, mode: 'insensitive' },
      },
    });

    // Processed refunds
    const refundedOrders = await prisma.paymentOrder.findMany({
      where: {
        event_id: { in: tripIds },
        status: { equals: PAYMENT_STATUSES.REFUNDED, mode: 'insensitive' },
      },
    });

    const totalConfirmedSeats = paidOrders.reduce((sum, o) => sum + o.ticket_count, 0);

    const globalRate = await getPlatformCommissionRate();
    const commissionRate = resolveAgencyCommissionRate(hostProfile.commission_rate_override, globalRate);
    const { gross: grossSales, commission: platformCommission, refunds: refundTotal, net: netAgencyEarnings } =
      summarizeSettlementOrders(paidOrders, refundedOrders, commissionRate);

    // Fetch settled payouts
    const payouts = await prisma.payout.findMany({
      where: { host_id: hostProfile.host_id },
      orderBy: { created_at: 'desc' },
    });

    const alreadySettled = payouts
      .filter((p) => ([PAYOUT_STATES.COMPLETED, ...LEGACY_PAID_PAYOUT_STATES] as string[]).includes(normalizeRole(p.status)))
      .reduce((sum, p) => sum + Number(p.net_payout_amount || 0n) / 100, 0);

    const pendingSettlement = Math.max(0, Number((netAgencyEarnings - alreadySettled).toFixed(2)));

    // Gateway-paid only: manual/offline bookings have no provider order and no platform commission.
    const tourWhere = {
      status: BOOKING_STATUSES.CONFIRMED,
      provider_order_id: { not: null },
      items: { some: { departure: { tour: { host_id: hostProfile.host_id } } } },
    };
    const [tourAgg, unrecordedTourBookings] = await Promise.all([
      prisma.booking.aggregate({
        where: tourWhere,
        _count: { _all: true },
        _sum: { total_price_paise: true, commission_amount_paise: true, net_amount_paise: true },
      }),
      prisma.booking.count({ where: { ...tourWhere, commission_amount_paise: null } }),
    ]);
    const tourSales: TourSalesSummary = {
      confirmed_bookings: tourAgg._count._all,
      gross_sales: Number(tourAgg._sum.total_price_paise || 0n) / 100,
      platform_commission: Number(tourAgg._sum.commission_amount_paise || 0n) / 100,
      net_earnings: Number(tourAgg._sum.net_amount_paise || 0n) / 100,
      unrecorded_commission_bookings: unrecordedTourBookings,
    };

    const mappedPayouts = payouts.map((p) => ({
      ...p,
      gross_amount: Number(p.gross_amount || 0n) / 100,
      commission_amount: Number(p.commission_amount || 0n) / 100,
      net_payout_amount: Number(p.net_payout_amount || 0n) / 100,
    }));

    return {
      host_id: hostProfile.host_id,
      agency_name: hostProfile.display_name || '',
      commission_rate_percentage: commissionRate,
      gross_sales: grossSales,
      total_confirmed_seats: totalConfirmedSeats,
      total_confirmed_bookings: paidOrders.length,
      platform_commission: platformCommission,
      refund_total: refundTotal,
      net_agency_earnings: netAgencyEarnings,
      already_settled: Number(alreadySettled.toFixed(2)),
      pending_settlement: pendingSettlement,
      payouts_history: mappedPayouts,
      tour_sales: tourSales,
      trip_breakdowns: trips.map((t) => {
        const tripPaid = paidOrders.filter((o) => o.event_id === t.trip_id);
        const { gross: tripGross, commission: tripCommission, refunds: tripRefunds, net: tripNet } =
          summarizeSettlementOrders(tripPaid, refundedOrders.filter(o => o.event_id === t.trip_id), commissionRate);
        const tripSeats = tripPaid.reduce((s, o) => s + o.ticket_count, 0);
        return {
          trip_id: t.trip_id,
          name: t.name,
          travel_date: t.travel_date,
          seats_booked: tripSeats,
          max_capacity: t.max_members || 20,
          gross_sales: tripGross,
          commission: tripCommission,
          net_payable: tripNet,
          refund_total: tripRefunds,
        };
      }),
    };
  }

  /**
   * 3. Agency Payout Records for PayoutsLedger
   */
  static async getAgencyPayoutsList(hostUserId: string) {
    const hostProfile = await prisma.hostProfile.findFirst({
      where: { user_id: hostUserId },
    });

    if (!hostProfile) {
      return [];
    }

    const payouts = await prisma.payout.findMany({
      where: {
        host_id: hostProfile.host_id,
        OR: [
          { gross_amount: { gt: 0n } },
          { net_payout_amount: { gt: 0n } },
        ],
      },
      include: {
        bank_account: true,
      },
      orderBy: { created_at: 'desc' },
    });

    const sourceIds = payouts.map(p => p.source_id).filter(Boolean);
    const [trips, departures, events] = sourceIds.length ? await Promise.all([
      prisma.trip.findMany({ where: { trip_id: { in: sourceIds }, OR: [{ host_profile_id: hostProfile.host_id }, { leader_id: hostUserId }] }, select: { trip_id: true, name: true, travel_date: true } }),
      prisma.departure.findMany({ where: { departure_id: { in: sourceIds }, tour: { host_id: hostProfile.host_id } }, select: { departure_id: true, start_date: true, tour: { select: { title: true } } } }),
      prisma.communityEvent.findMany({ where: { event_id: { in: sourceIds }, host_id: hostUserId }, select: { event_id: true, title: true, start_date: true } }),
    ]) : [[], [], []];
    const source = (id: string) => {
      const trip = trips.find(t => t.trip_id === id);
      const departure = departures.find(d => d.departure_id === id);
      const event = events.find(e => e.event_id === id);
      return { sourceId: id || null, sourceTitle: trip?.name || departure?.tour.title || event?.title || null,
        departureDate: trip?.travel_date || departure?.start_date.toISOString() || event?.start_date || null };
    };

    // Only real payout rows; missing bank or UTR details stay null rather than being made up.
    const legacy = payouts.map((p): AgencyPayoutRecord => ({
      id: p.payout_id,
      ...source(p.source_id),
      payout_reference: toCanonicalPayoutReference(p.payout_id),
      type: p.source_type === 'COMMUNITY_EVENT' ? 'Event Payout' : 'Tour Payout',
      reference: p.cf_transfer_id || p.razorpay_payout_id || p.utr || null,
      initiatedDate: p.created_at.toISOString(),
      settledDate: p.processed_at ? p.processed_at.toISOString() : null,
      grossAmount: Number(p.gross_amount || 0n) / 100,
      deductions: Number(p.commission_amount || 0n) / 100,
      netPayout: Number(p.net_payout_amount || 0n) / 100,
      bankAccount: p.bank_account
        ? `${p.bank_account.bank_name} (•••• ${p.bank_account.bank_account_number.slice(-4)})`
        : null,
      utr: p.utr || null,
      status: normalizeRole(p.status),
      refunds: p.refunded_amount == null ? null : Number(p.refunded_amount) / 100,
      adjustments: p.refunded_amount == null ? null : Number(p.gross_amount - p.commission_amount - p.refunded_amount - p.net_payout_amount) / 100,
      netEarnings: Number(p.net_payout_amount || 0n) / 100,
      breakdownScope: 'PAYOUT',
      recordKind: p.cf_transfer_id || p.razorpay_payout_id || p.utr || p.processed_at || ([PAYOUT_STATES.PROCESSING, PAYOUT_STATES.COMPLETED, ...LEGACY_PAID_PAYOUT_STATES] as string[]).includes(normalizeRole(p.status)) ? 'TRANSFER' : 'PLANNED',
      dispatchedDate: null, environment: null,
      holdReason: p.hold_reason || p.failure_reason || null,
      clearanceDate: p.clearance_at?.toISOString() || null,
    }));
    if (env.CASHFREE_PAYOUTS_SCHEMA_READY !== 'true') return legacy;
    const stages = await prisma.departurePayoutStage.findMany({ where: { plan: { host_id: hostProfile.host_id }, amount_paise: { gt: 0n } }, include: { plan: true }, orderBy: { created_at: 'desc' } });
    const banks = await prisma.hostBankAccount.findMany({ where: { host_id: hostProfile.host_id, account_id: { in: stages.map(stage => stage.plan.bank_account_id) } }, select: { account_id: true, bank_name: true, bank_account_number: true } });
    const stagedDepartures = stages.length ? await prisma.departure.findMany({
      where: { departure_id: { in: stages.map(stage => stage.plan.departure_id) }, tour: { host_id: hostProfile.host_id } },
      select: { departure_id: true, start_date: true, tour: { select: { title: true } } },
    }) : [];
    const staged = stages.map((stage): AgencyPayoutRecord => {
      const bank = banks.find(value => value.account_id === stage.plan.bank_account_id);
      const departure = stagedDepartures.find(value => value.departure_id === stage.plan.departure_id);
      const { gross_paise: gross, commission_paise: commission, net_paise: net } = stage.plan;
      return {
        id: stage.stage_id, payout_reference: toCanonicalPayoutReference(stage.stage_id),
        sourceId: stage.plan.departure_id, sourceTitle: departure?.tour.title || null,
        departureDate: departure?.start_date.toISOString() || null,
        type: stage.stage === PAYOUT_STAGES.BEFORE ? 'Advance payout' : 'Final payout', reference: stage.transfer_id,
        initiatedDate: stage.created_at.toISOString(), settledDate: stage.processed_at?.toISOString() || null,
        dispatchedDate: stage.dispatched_at?.toISOString() || null,
        grossAmount: gross == null ? null : Number(gross) / 100,
        deductions: commission == null ? null : Number(commission) / 100,
        refunds: gross == null || commission == null || net == null ? null : Number(gross - commission - net) / 100,
        netEarnings: net == null ? null : Number(net) / 100,
        adjustments: 0,
        breakdownScope: 'DEPARTURE', recordKind: stage.dispatched_at ? 'TRANSFER' : 'PLANNED',
        netPayout: Number(stage.amount_paise) / 100,
        bankAccount: bank ? `${bank.bank_name} (•••• ${bank.bank_account_number.slice(-4)})` : null,
        utr: stage.utr || null, status: normalizeRole(stage.status), environment: stage.plan.environment,
        holdReason: stage.hold_reason, clearanceDate: stage.clearance_at?.toISOString() || null,
      };
    });
    return [...staged, ...legacy].sort((a, b) => b.initiatedDate.localeCompare(a.initiatedDate));
  }

  /**
   * 4. Agency Reviews List for PartnerReviews
   */
  static async getAgencyReviewsList(hostUserId: string) {
    const reviews = await prisma.eventReview.findMany({
      where: {
        event: { host_id: hostUserId },
      },
      include: {
        event: { select: { title: true } },
      },
      orderBy: { created_at: 'desc' },
      take: 50,
    });

    return reviews.map((r) => ({
      id: r.review_id,
      author: r.user_name || 'Verified Traveler',
      trip: r.event?.title || 'Tour / Departure',
      rating: r.rating || 5,
      date: r.created_at.toISOString(),
      content: r.comment || '',
      verifiedTraveler: true,
    }));
  }
}

