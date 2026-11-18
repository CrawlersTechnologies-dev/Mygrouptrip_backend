import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { CashfreePaymentProvider } from '../src/integrations/cashfree/pg/client.js';
import { CashfreeSecureIdClient } from '../src/integrations/cashfree/secure-id/client.js';
import { CashfreePayoutsClient } from '../src/integrations/cashfree/payouts/client.js';
import { CashfreeEasySplitStatus } from '../src/integrations/cashfree/easy-split/status.js';
import { runTwoStagePayoutWorker, payoutWorkerStatus } from '../src/jobs/twoStagePayoutWorker.js';
import { SettlementControlsService } from '../src/modules/agency/settlement-controls.service.js';
import { TwoStagePayoutService } from '../src/modules/agency/two-stage-payout.service.js';
import { AgencySettlementService } from '../src/modules/agency/agency-settlement.service.js';
import { assertCheckoutQuote } from '../src/utils/checkoutQuote.js';
const original = { ...env };
beforeEach(() => { vi.restoreAllMocks(); vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network call')); });
afterEach(() => { Object.assign(env, original); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('sandbox-only and zero-value checkout guards', () => {
  it('rejects an outdated zero quote and malformed prices instead of creating a paid order', () => {
    expect(() => assertCheckoutQuote('0', 10000n)).toThrow(/price changed/);
    expect(() => assertCheckoutQuote('o ', 10000n)).toThrow(/price changed/);
    expect(() => assertCheckoutQuote('10000', 10000n)).not.toThrow();
    expect(() => assertCheckoutQuote('0', 0n)).not.toThrow();
  });
  it.each([0, -1, 99, 1.5, NaN])('never creates a Cashfree order for invalid paise %s', async amount => {
    await expect(new CashfreePaymentProvider().createOrder({ amountInPaise: amount, currency: 'INR' })).rejects.toThrow(/at least/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('blocks production PG, Secure ID, Payouts and Easy Split before any HTTP request', async () => {
    Object.assign(env, { CASHFREE_TEST_MODE_ONLY: 'true', CASHFREE_ENVIRONMENT: 'PRODUCTION', CASHFREE_PAYOUT_ENVIRONMENT: 'PRODUCTION' });
    vi.stubEnv('CASHFREE_VERIFICATION_ENVIRONMENT', 'PRODUCTION');
    vi.stubEnv('CASHFREE_VERIFICATION_CLIENT_ID', 'test-id'); vi.stubEnv('CASHFREE_VERIFICATION_CLIENT_SECRET', 'test-secret');
    await expect(new CashfreePaymentProvider().createOrder({ amountInPaise: 100, currency: 'INR' })).rejects.toThrow(/sandbox/);
    await expect(new CashfreeSecureIdClient().validateBankAccount({ accountNumber: '000123456789', ifsc: 'YESB0000262' })).rejects.toThrow(/sandbox/);
    await expect(new CashfreeSecureIdClient().verifyIfsc('YESB0000262')).rejects.toThrow(/sandbox/);
    await expect(CashfreePayoutsClient.status('mgt_reference')).rejects.toThrow(/sandbox/);
    await expect(CashfreeEasySplitStatus.read()).rejects.toThrow(/sandbox/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('never falls back to another provider or guesses IFSC validity when Cashfree fails', async () => {
    vi.stubEnv('CASHFREE_VERIFICATION_ENVIRONMENT', 'SANDBOX'); vi.stubEnv('CASHFREE_VERIFICATION_CLIENT_ID', 'test-id'); vi.stubEnv('CASHFREE_VERIFICATION_CLIENT_SECRET', 'test-secret');
    await expect(new CashfreeSecureIdClient().verifyIfsc('YESB0000262')).rejects.toThrow(/unavailable/);
    expect(fetch).toHaveBeenCalledOnce(); expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('sandbox.cashfree.com');
    expect((vi.mocked(fetch).mock.calls[0][1]?.headers as any)['x-api-version']).toBe('2024-12-01');
  });
});

describe('admin-controlled preview automation', () => {
  function previewFixture() {
    Object.assign(env, { CASHFREE_PAYOUTS_SCHEMA_READY: 'true', CASHFREE_PAYOUT_CLIENT_ID: '', CASHFREE_PAYOUT_CLIENT_SECRET: '' });
    vi.spyOn(SettlementControlsService, 'policy').mockResolvedValue({ mode: 'AUTOMATIC', automatic_releases_enabled: true } as any);
    vi.spyOn(prisma.departure, 'findMany').mockResolvedValueOnce([{ departure_id: 'dep1' }] as any).mockResolvedValue([]);
    vi.spyOn(prisma.departurePayoutPlan, 'findUniqueOrThrow').mockResolvedValue({ stages: [{ stage_id: 'stage1', status: 'ELIGIBLE' }] } as any);
    vi.spyOn(TwoStagePayoutService, 'prepare').mockResolvedValue({} as any);
    vi.spyOn(TwoStagePayoutService, 'dispatch').mockResolvedValue({ submitted: true });
  }
  it('an admin preview never dispatches even if Automatic mode is enabled', async () => {
    previewFixture(); await runTwoStagePayoutWorker(true);
    expect(TwoStagePayoutService.prepare).toHaveBeenCalledWith('dep1'); expect(TwoStagePayoutService.dispatch).not.toHaveBeenCalled();
    expect(payoutWorkerStatus()).toMatchObject({ running: false, last_run: { preview_only: true, checked: 1, errors: 0 } });
  });
  it('scheduled Preview mode evaluates stages without transfers', async () => {
    previewFixture(); vi.mocked(SettlementControlsService.policy).mockResolvedValue({ mode: 'PREVIEW', automatic_releases_enabled: false } as any);
    await runTwoStagePayoutWorker(); expect(TwoStagePayoutService.prepare).toHaveBeenCalledOnce(); expect(TwoStagePayoutService.dispatch).not.toHaveBeenCalled();
  });
  it('prevents overlapping runs on the same server', async () => {
    previewFixture(); let release!: () => void;
    vi.mocked(TwoStagePayoutService.prepare).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({} as any); }));
    const first = runTwoStagePayoutWorker(true);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(await runTwoStagePayoutWorker(true)).toEqual({ already_running: true });
    release(); await first; expect(payoutWorkerStatus().running).toBe(false);
  });
});

it('partner ledger exposes only owned stages and never substitutes a transfer ID for a UTR', async () => {
  env.CASHFREE_PAYOUTS_SCHEMA_READY = 'true';
  vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({ host_id: 'host1' } as any);
  vi.spyOn(prisma.payout, 'findMany').mockResolvedValue([]);
  const find = vi.spyOn(prisma.departurePayoutStage, 'findMany').mockResolvedValue([{ stage_id: 's1', stage: 'STAGE_1_PRE_DEPARTURE', amount_paise: 6000n, created_at: new Date(), processed_at: null, clearance_at: null, transfer_id: 'mgt_reference', cf_transfer_id: 'cf_reference', status: 'PROCESSING', utr: null, hold_reason: null, plan: { bank_account_id: 'bank1', environment: 'SANDBOX' } }] as any);
  vi.spyOn(prisma.hostBankAccount, 'findMany').mockResolvedValue([{ account_id: 'bank1', bank_name: 'Test Bank', bank_account_number: '123456789012' }] as any);
  vi.spyOn(prisma.departure, 'findMany').mockResolvedValue([]);
  const rows = await AgencySettlementService.getAgencyPayoutsList('owner1');
  expect(find.mock.calls[0][0]?.where).toEqual({ plan: { host_id: 'host1' }, amount_paise: { gt: 0n } });
  expect(rows[0]).toMatchObject({ type: 'Advance payout', settledDate: null, utr: null, netPayout: 60, status: 'PROCESSING' });
  expect(JSON.stringify(rows)).not.toContain('123456789012');
});
