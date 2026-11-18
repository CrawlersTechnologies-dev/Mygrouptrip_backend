import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { env } from '../src/config/env.js';
import { summarizeSettlementOrders } from '../src/modules/agency/agency-commission.js';
import { AgencySettlementService } from '../src/modules/agency/agency-settlement.service.js';
const originalSchema = env.CASHFREE_PAYOUTS_SCHEMA_READY;
afterEach(() => { env.CASHFREE_PAYOUTS_SCHEMA_READY = originalSchema; vi.restoreAllMocks(); });

describe('refund settlement arithmetic', () => {
  it('deducts refunded orders once and uses frozen commission on retained payments', () => {
    expect(summarizeSettlementOrders([{ amount: 1000, commission_amount: 50 }], [{ amount: 500 }], 20))
      .toEqual({ gross: 1500, refunds: 500, commission: 50, net: 950 });
  });
  it('fully refunded trips have captured gross and zero payable earnings', () => {
    expect(summarizeSettlementOrders([], [{ amount: 500 }], 5)).toEqual({ gross: 500, commission: 0, refunds: 500, net: 0 });
  });
  it('keeps paise precision across multiple refunded orders', () => {
    expect(summarizeSettlementOrders([{ amount: 10.01, commission_amount: 0.5 }], [{ amount: 0.1 }, { amount: 0.2 }], 5))
      .toEqual({ gross: 10.31, refunds: 0.3, commission: 0.5, net: 9.51 });
  });
});

describe('owned payout ledger mapping', () => {
  function fixture() {
    env.CASHFREE_PAYOUTS_SCHEMA_READY = 'true';
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({ host_id: 'host1' } as any);
    vi.spyOn(prisma.payout, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.hostBankAccount, 'findMany').mockResolvedValue([{ account_id: 'bank1', bank_name: 'Bank', bank_account_number: '123456789012' }] as any);
    const sources = vi.spyOn(prisma.departure, 'findMany').mockResolvedValue([{ departure_id: 'dep1', start_date: new Date('2026-11-01'), tour: { title: 'Rajasthan' } }] as any);
    const plan = { host_id: 'host1', departure_id: 'dep1', bank_account_id: 'bank1', environment: 'SANDBOX', gross_paise: 100000n, commission_paise: 5000n, net_paise: 90000n };
    const stage = { stage_id: 'before', stage: 'STAGE_1_PRE_DEPARTURE', amount_paise: 54000n, transfer_id: 'transfer1', created_at: new Date('2026-10-01'), status: 'ELIGIBLE', dispatched_at: null, processed_at: null, utr: null, hold_reason: null, clearance_at: null, plan };
    const find = vi.spyOn(prisma.departurePayoutStage, 'findMany').mockResolvedValue([stage] as any);
    return { stage, find, sources };
  }
  it('returns departure totals separately from an unsent stage amount without inventing tax or UTR evidence', async () => {
    const { find, sources } = fixture();
    const [row] = await AgencySettlementService.getAgencyPayoutsList('owner1');
    expect(find.mock.calls[0][0]?.where).toEqual({ plan: { host_id: 'host1' }, amount_paise: { gt: 0n } });
    expect(sources.mock.calls[0][0]?.where).toMatchObject({ tour: { host_id: 'host1' } });
    expect(row).toMatchObject({ sourceTitle: 'Rajasthan', sourceId: 'dep1', departureDate: '2026-11-01T00:00:00.000Z',
      grossAmount: 1000, deductions: 50, refunds: 50, netEarnings: 900, netPayout: 540, breakdownScope: 'DEPARTURE',
      recordKind: 'PLANNED', dispatchedDate: null, settledDate: null, utr: null, environment: 'SANDBOX' });
    expect(JSON.stringify(row)).not.toContain('123456789012');
  });
  it('retains reversed transfer evidence and classifies it as a transfer', async () => {
    const { stage, find } = fixture();
    find.mockResolvedValue([{ ...stage, status: 'REVERSED', dispatched_at: new Date('2026-10-02'), processed_at: new Date('2026-10-03'), utr: 'real-utr' }] as any);
    const [row] = await AgencySettlementService.getAgencyPayoutsList('owner1');
    expect(row).toMatchObject({ recordKind: 'TRANSFER', status: 'REVERSED', utr: 'real-utr', settledDate: '2026-10-03T00:00:00.000Z' });
  });
  it('identifies historical snapshot differences without rewriting the saved payout', async () => {
    fixture();
    env.CASHFREE_PAYOUTS_SCHEMA_READY = 'false';
    vi.spyOn(prisma.trip, 'findMany').mockResolvedValue([{ trip_id: 'trip1', name: 'Historical trip', travel_date: '2026-10-01' }] as any);
    vi.spyOn(prisma.communityEvent, 'findMany').mockResolvedValue([]);
    vi.mocked(prisma.payout.findMany).mockResolvedValue([{ payout_id: 'old', source_id: 'trip1', source_type: 'AGENCY_TRIP', status: 'pending', created_at: new Date('2026-10-01'), gross_amount: 200000n, commission_amount: 10000n, refunded_amount: 0n, net_payout_amount: 140000n, bank_account: null }] as any);
    const [row] = await AgencySettlementService.getAgencyPayoutsList('owner1');
    expect(row).toMatchObject({ sourceTitle: 'Historical trip', adjustments: 500, refunds: 0, netPayout: 1400, recordKind: 'PLANNED' });
    vi.mocked(prisma.payout.findMany).mockResolvedValue([{ payout_id: 'old', source_id: 'trip1', source_type: 'AGENCY_TRIP', status: 'SETTLED', created_at: new Date('2026-10-01'), gross_amount: 200000n, commission_amount: 10000n, refunded_amount: 0n, net_payout_amount: 140000n, bank_account: null }] as any);
    const [paid] = await AgencySettlementService.getAgencyPayoutsList('owner1');
    expect(paid.recordKind).toBe('TRANSFER');
  });
});
