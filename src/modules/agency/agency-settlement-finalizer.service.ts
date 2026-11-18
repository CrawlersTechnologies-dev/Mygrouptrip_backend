import { PAYMENT_STATUSES, BOOKING_STATUSES, PAYOUT_STATES } from '../../utils/roles.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { getPlatformCommissionRate, resolveAgencyCommissionRate, summarizeSettlementOrders } from './agency-commission.js';

export interface FinalizedTripSettlement {
  trip_id: string;
  host_id: string;
  gross_sales: number;
  platform_commission: number;
  refund_total: number;
  net_agency_earnings: number;
  payout_id: string;
  status: string;
}

export class AgencySettlementFinalizerService {
  /**
   * Finalize trip settlement and create an immutable, idempotent Payout record.
   * Called automatically when a trip transitions to 'completed'.
   */
  static async finalizeTripSettlementAndCreatePayout(tripId: string): Promise<FinalizedTripSettlement> {
    const trip = await prisma.trip.findUnique({
      where: { trip_id: tripId },
      include: { leader: true },
    });

    if (!trip) {
      throw httpError(404, `Trip ${tripId} not found`);
    }

    // Find agency host profile
    let hostProfile = null;
    if (trip.host_profile_id) {
      hostProfile = await prisma.hostProfile.findUnique({
        where: { host_id: trip.host_profile_id },
      });
    }

    if (!hostProfile && trip.leader_id) {
      hostProfile = await prisma.hostProfile.findFirst({
        where: { user_id: trip.leader_id },
      });
    }

    if (!hostProfile) {
      throw httpError(400, `No host profile linked to trip ${tripId}`);
    }

    // 1. Check if payout already exists for this trip (Idempotency)
    const existingPayout = await prisma.payout.findFirst({
      where: {
        source_type: 'AGENCY_TRIP',
        source_id: tripId,
      },
    });

    if (existingPayout) {
      return {
        trip_id: tripId,
        host_id: hostProfile.host_id,
        gross_sales: Number(existingPayout.gross_amount) / 100,
        platform_commission: Number(existingPayout.commission_amount) / 100,
        refund_total: Number(existingPayout.refunded_amount || 0n) / 100,
        net_agency_earnings: Number(existingPayout.net_payout_amount) / 100,
        payout_id: existingPayout.payout_id,
        status: existingPayout.status,
      };
    }

    // 2. Query paid and refunded orders for this trip
    const paidOrders = await prisma.paymentOrder.findMany({
      where: {
        event_id: tripId,
        status: { equals: PAYMENT_STATUSES.PAID, mode: 'insensitive' },
        reservation_status: { equals: BOOKING_STATUSES.CONFIRMED, mode: 'insensitive' },
      },
    });

    const refundedOrders = await prisma.paymentOrder.findMany({
      where: {
        event_id: tripId,
        status: { equals: PAYMENT_STATUSES.REFUNDED, mode: 'insensitive' },
      },
    });

    const globalRate = await getPlatformCommissionRate();
    const commissionRate = resolveAgencyCommissionRate(hostProfile.commission_rate_override, globalRate);
    const { gross: grossSales, commission: platformCommission, refunds: refundTotal, net: netEarnings } =
      summarizeSettlementOrders(paidOrders, refundedOrders, commissionRate);

    // Convert money to integer paise (e.g. ₹47,500.00 = 4,750,000 paise)
    const grossPaise = BigInt(Math.round(grossSales * 100));
    const commissionPaise = BigInt(Math.round(platformCommission * 100));
    const netPayoutPaise = BigInt(Math.round(netEarnings * 100));

    // Get host default bank account if available
    const bankAccount = await prisma.hostBankAccount.findFirst({
      where: { host_id: hostProfile.host_id, is_primary: true, is_deleted: false },
    });

    // 3. Create initial Payout record with status 'pending'
    const payout = await prisma.payout.create({
      data: {
        host_id: hostProfile.host_id,
        user_id: trip.leader_id || bankAccount?.user_id,
        source_type: 'AGENCY_TRIP',
        source_id: tripId,
        event_id: tripId,
        bank_account_id: bankAccount?.account_id || null,
        gross_amount: grossPaise,
        commission_amount: commissionPaise,
        net_payout_amount: netPayoutPaise,
        refunded_amount: BigInt(Math.round(refundTotal * 100)),
        status: PAYOUT_STATES.PENDING.toLowerCase(),
        idempotency_key: `payout_settle_AGENCY_TRIP_${tripId}`,
      },
    });

    return {
      trip_id: tripId,
      host_id: hostProfile.host_id,
      gross_sales: grossSales,
      platform_commission: platformCommission,
      refund_total: refundTotal,
      net_agency_earnings: netEarnings,
      payout_id: payout.payout_id,
      status: payout.status,
    };
  }
}
