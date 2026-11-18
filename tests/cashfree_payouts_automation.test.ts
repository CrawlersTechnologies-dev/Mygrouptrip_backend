import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { env } from '../src/config/env.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { splitNet, remainingNet, payoutHash, recipientHash } from '../src/modules/agency/payout-math.js';
import { CashfreePayoutsClient as Client, PayoutOutcomeUnknown, transferResult, payoutsEnabled } from '../src/integrations/cashfree/payouts/client.js';
import { TwoStagePayoutService as Stages, confirmedEarnings } from '../src/modules/agency/two-stage-payout.service.js';
import { SettlementControlsService as Controls } from '../src/modules/agency/settlement-controls.service.js';
import { PAYOUT_STAGES as K, PAYOUT_STATES as S } from '../src/utils/roles.js';
import { PayoutRefundsService as Refunds } from '../src/modules/agency/payout-refunds.service.js';
import { runTwoStagePayoutWorker } from '../src/jobs/twoStagePayoutWorker.js';

const original = { ...env };
beforeEach(() => {
  vi.restoreAllMocks();
  Object.assign(env, { CASHFREE_PAYOUT_CLIENT_ID: 'payout-test-id', CASHFREE_PAYOUT_CLIENT_SECRET: 'payout-test-secret', CASHFREE_PAYOUT_WEBHOOK_SECRET: 'payout-webhook-test',
    CASHFREE_PAYOUT_ENVIRONMENT: 'SANDBOX', CASHFREE_PAYOUTS_ENABLED: 'true', CASHFREE_PAYOUTS_ROUTE_CONFIRMED: 'true', CASHFREE_PAYOUTS_SCHEMA_READY: 'true' });
});
afterEach(() => { Object.assign(env, original); vi.restoreAllMocks(); });
const input = { transferId: 'mgt_test_stage1', amount: 599940n, name: 'Test Holder', email: 'partner@example.invalid', phone: '9999999999', account: '123456789012', ifsc: 'YESB0000262' };
const proof = (status = 'SUCCESS', code = 'COMPLETED', amount = 5999.4) => ({ transfer_id: input.transferId, cf_transfer_id: 'cf_test_1', transfer_amount: amount, status, status_code: code, transfer_utr: 'TEST_BANK_REF' });
const booking = () => ({ booking_id: 'b1', status: 'CONFIRMED', paid_at: new Date(), provider_payment_id: 'cf_payment', provider_order_id: 'cf_order', payment_provider: 'cashfree', payment_environment: 'SANDBOX', currency: 'INR', settlement_route: 'CASHFREE_PAYOUTS', total_price_paise: 999900n, commission_amount_paise: 0n, net_amount_paise: 999900n, refunded_amount_paise: 0n });
const items = () => [{ booking_id: 'b1', total_price_paise: 999900n, booking: booking() }];

describe('two-stage financial invariants', () => {
  it.each([0n, 1n, 101n, 999900n, 100000000000001n])('preserves every paise for %s', net => {
    const result = splitNet(net, 60); expect(result.before + result.after).toBe(net);
  });
  it('pays the exact delta rather than recomputing the final percentage', () => {
    expect(splitNet(999900n, 60)).toEqual({ before: 599940n, after: 399960n });
    expect(remainingNet(1200000n, 599940n)).toBe(600060n);
    expect(() => remainingNet(500000n, 599940n)).toThrow(/recovery/);
  });
  it('preserves zero commission and deduplicates repeated booking items', () => {
    const b = booking();
    const result = confirmedEarnings([{ booking_id: 'b1', total_price_paise: 500000n, booking: b }, { booking_id: 'b1', total_price_paise: 499900n, booking: b }]);
    expect(result).toEqual({ gross: 999900n, commission: 0n, net: 999900n });
  });
  it.each([{ paid_at: null }, { provider_payment_id: null }, { payment_provider: 'razorpay' }, { payment_environment: 'PRODUCTION' }, { settlement_route: null }, { commission_amount_paise: null }, { currency: 'USD' }])('blocks missing or incompatible evidence %j', change => {
    const list = items(); Object.assign(list[0].booking, change); expect(() => confirmedEarnings(list)).toThrow();
  });
  it('cannot pay an entire multi-departure booking twice', () => {
    const list = items(); list[0].total_price_paise = 1000n; expect(() => confirmedEarnings(list)).toThrow(/multiple allocations/);
  });
  it('accounts for recorded partial refunds without inventing commission', () => {
    const list = items(); list[0].booking.refunded_amount_paise = 100n; expect(confirmedEarnings(list).net).toBe(999800n);
  });
});

describe('dedicated Cashfree Payouts adapter', () => {
  it('never falls back to PG credentials', async () => {
    env.CASHFREE_PAYOUT_CLIENT_SECRET = ''; vi.spyOn(globalThis, 'fetch');
    await expect(Client.status(input.transferId)).rejects.toThrow(/Dedicated/); expect(fetch).not.toHaveBeenCalled();
  });
  it.each(['CASHFREE_PAYOUTS_ENABLED', 'CASHFREE_PAYOUTS_ROUTE_CONFIRMED', 'CASHFREE_PAYOUTS_SCHEMA_READY'] as const)('requires activation gate %s', flag => {
    env[flag] = 'false'; expect(payoutsEnabled()).toBe(false);
  });
  it('submits exact rupees with the documented bank_ifsc field', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => proof() } as Response);
    const result = await Client.submit(input); const [url, options] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://sandbox.cashfree.com/payout/transfers');
    const body = JSON.parse(options?.body as string);
    expect(body.transfer_amount).toBe(5999.4); expect(body.transfer_id).toBe(input.transferId);
    expect(body.beneficiary_details.beneficiary_instrument_details.bank_ifsc).toBe(input.ifsc);
    expect(result.state).toBe(S.COMPLETED);
  });
  it('reconciles after a lost response using the same transfer ID, never a second POST', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce({ ok: true, json: async () => proof() } as Response);
    expect((await Client.submit(input)).state).toBe(S.COMPLETED);
    expect(vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toContain(`transfer_id=${input.transferId}`);
  });
  it('keeps an unknown transfer outcome uncertain', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network unavailable'));
    await expect(Client.submit(input)).rejects.toBeInstanceOf(PayoutOutcomeUnknown);
    expect(vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
  });
  it('requires SUCCESS and COMPLETED plus exact identity/amount evidence', () => {
    expect(transferResult(proof('SUCCESS', 'PENDING'), input.transferId).state).toBe(S.PROCESSING);
    expect(() => transferResult(proof(), 'other', input.amount)).toThrow();
    expect(() => transferResult(proof(), input.transferId, 1n)).toThrow();
  });
  it('safely rejects short/invalid webhook signatures and verifies the dedicated webhook secret', () => {
    const raw = JSON.stringify({ type: 'TRANSFER_SUCCESS' }), timestamp = '1793000000000';
    const sign = createHmac('sha256', env.CASHFREE_PAYOUT_WEBHOOK_SECRET!).update(timestamp + raw).digest('base64');
    expect(Client.verifySignature(raw, sign, timestamp)).toBe(true);
    expect(Client.verifySignature(raw + ' ', sign, timestamp)).toBe(false);
    expect(Client.verifySignature(raw, 'x', timestamp)).toBe(false);
  });
});

function fixture(options: { frozen?: boolean; completed?: boolean; evidence?: boolean; hold?: boolean; auto?: boolean } = {}) {
  const policy = { revision: 1, mode: 'AUTOMATIC', paused: false, automatic_releases_enabled: true, payout_before_departure_percent: options.frozen ? 70 : 60,
    payout_after_departure_percent: options.frozen ? 30 : 40, auto_approve_before_departure: options.auto !== false, auto_approve_after_departure: options.auto !== false,
    clearance_hours: 24, per_release_limit_paise: '100000000', daily_limit_paise: '100000000' };
  vi.spyOn(Controls, 'policy').mockResolvedValue(policy as any);
  vi.spyOn(Controls, 'hold').mockResolvedValue({ revision: 0, active: options.hold || false, reason: '', updated_at: null });
  const bank = { account_id: 'bank1', bank_account_number: input.account, account_holder_name: input.name, ifsc_code: input.ifsc,
    is_primary: true, is_deleted: false, verification_status: 'verified', verified_at: new Date(), verification_provider_ref: 'cashfree_bav_ref', verified_environment: 'SANDBOX' };
  Object.assign(bank, { verification_fingerprint: recipientHash(bank) });
  const host = { host_id: 'host1', status: 'approved', contact_email: input.email, contact_phone: input.phone, kyc: { pan_status: 'verified', verified_at: new Date() }, bank_accounts: [bank] };
  const dep = { departure_id: 'dep1', status: options.completed ? 'COMPLETED' : 'OPEN', start_date: new Date(options.completed ? '2020-01-01' : '2099-01-01'), end_date: new Date(options.completed ? '2020-01-02' : '2099-01-02'), completed_at: options.completed ? new Date('2020-01-03') : null,
    tour: { host_id: 'host1', host }, booking_items: items(), departure_evidence: options.evidence ? { revision: 1, status: 'APPROVED', reviewed_at: new Date('2020-01-04') } : null };
  const stages: any[] = [];
  let plan: any = options.frozen ? { plan_id: 'plan1', departure_id: 'dep1', environment: 'SANDBOX', bank_account_id: 'bank1', recipient_fingerprint: recipientHash(bank), before_percent: 60, stages } : null;
  if (options.frozen) stages.push({ stage_id: 'before1', stage: K.BEFORE, amount_paise: 599940n, status: S.COMPLETED, dispatched_at: new Date(), plan_id: 'plan1' });
  const tx: any = { $queryRaw: vi.fn(), payout: { findFirst: vi.fn().mockResolvedValue(null) },
    departure: { findUnique: vi.fn(async () => dep), findUniqueOrThrow: vi.fn(async () => dep) },
    departurePayoutPlan: { findUnique: vi.fn(async () => plan), findUniqueOrThrow: vi.fn(async () => plan), upsert: vi.fn(async ({ create, update }: any) => { plan = { ...(plan || create), ...update, plan_id: 'plan1', stages }; return plan; }) },
    departurePayoutStage: { upsert: vi.fn(async ({ create, update }: any) => { let stage = stages.find(s => s.stage === create.stage); if (stage) Object.assign(stage, update); else { stage = { stage_id: create.stage, ...create }; stages.push(stage); } return stage; }),
      findUniqueOrThrow: vi.fn(async ({ where }: any) => ({ ...stages.find(stage => stage.stage_id === where.stage_id), plan })),
      findUnique: vi.fn(async ({ where }: any) => { const stage = stages.find(stage => where.transfer_id ? stage.transfer_id === where.transfer_id : stage.stage === where.plan_id_stage?.stage); return stage ? { ...stage, plan } : null; }), update: vi.fn(async ({ where, data }: any) => { const s = stages.find(stage => stage.stage_id === where.stage_id); Object.assign(s, data); return s; }) },
    hostProfile: { findUniqueOrThrow: vi.fn(async () => host) }, hostBankAccount: { findUniqueOrThrow: vi.fn(async () => bank) },
    payoutDailyBudget: { upsert: vi.fn(async () => ({ reserved_paise: 0n })), update: vi.fn() }, adminAuditLog: { create: vi.fn() } };
  const receipts = new Map();
  const attempts = new Map();
  tx.payoutRecoveryAttempt = { count: vi.fn(async () => attempts.size), findUnique: vi.fn(async ({ where }: any) => attempts.get(where.transfer_id) || null), create: vi.fn(async ({ data }: any) => { attempts.set(data.transfer_id, data); return data; }) };
  tx.payoutWebhookReceipt = { findUnique: vi.fn(async ({ where }: any) => receipts.get(where.receipt_id) || null), create: vi.fn(async ({ data }: any) => { receipts.set(data.receipt_id, data); return data; }) };
  tx.platformSetting = { upsert: vi.fn() };
  vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(tx)) as any);
  vi.spyOn(prisma.departurePayoutStage, 'updateMany').mockResolvedValue({ count: 0 });
  vi.spyOn(prisma.departurePayoutStage, 'findUniqueOrThrow').mockImplementation((async ({ where }: any) => ({ ...stages.find(s => s.stage_id === where.stage_id), plan })) as any);
  vi.spyOn(prisma.departurePayoutPlan, 'findUnique').mockImplementation((async () => plan) as any);
  vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue({ user_id: 'partner-user', members: [] } as any);
  vi.spyOn(Refunds, 'forDeparture').mockImplementation(async () => dep.booking_items.map(item => ({ bookingId: item.booking_id, orderId: item.booking.provider_order_id, paymentId: item.booking.provider_payment_id, amount: item.booking.refunded_amount_paise })));
  return { tx, stages, dep, policy };
}
describe('durable stage preparation and dispatch', () => {
  it('creates 60/40 stages from verified bookings', async () => {
    const f = fixture(); await Stages.prepare('dep1');
    expect(f.stages.find(stage => stage.stage === K.BEFORE).amount_paise).toBe(599940n);
    expect(f.stages.find(stage => stage.stage === K.AFTER).amount_paise).toBe(399960n);
    expect(f.stages.find(stage => stage.stage === K.AFTER).status).toBe(S.AWAITING_DEPARTURE);
  });
  it('does not recalculate a paid advance after changing policy to 70/30', async () => {
    const f = fixture({ frozen: true }); await Stages.prepare('dep1');
    expect(f.stages.find(stage => stage.stage === K.BEFORE).amount_paise).toBe(599940n);
    expect(f.stages.find(stage => stage.stage === K.AFTER).amount_paise).toBe(399960n);
  });
  it('requires approved evidence after recorded completion', async () => {
    const f = fixture({ frozen: true, completed: true }); await Stages.prepare('dep1');
    expect(f.stages.find(stage => stage.stage === K.AFTER).status).toBe(S.AWAITING_EVIDENCE);
  });
  it('holds both stages on an active trip/partner hold', async () => {
    const f = fixture({ hold: true }); await Stages.prepare('dep1'); expect(f.stages.every(stage => stage.status === S.ON_HOLD)).toBe(true);
  });
  it('requires snapshot approval when automatic stage approval is disabled', async () => {
    const f = fixture({ auto: false }); await Stages.prepare('dep1'); expect(f.stages[0].status).toBe(S.AWAITING_APPROVAL);
  });
  it('reserves and commits the processing intent before any provider request, and cannot submit it twice', async () => {
    const f = fixture(); await Stages.prepare('dep1');
    let sends = 0;
    vi.spyOn(Client, 'submit').mockImplementation(async () => {
      sends++; expect(f.stages[0].status).toBe(S.PROCESSING); expect(f.stages[0].dispatched_at).toBeTruthy();
      expect(f.tx.payoutDailyBudget.update).toHaveBeenCalledOnce(); throw new PayoutOutcomeUnknown('test uncertain');
    });
    await Stages.dispatch(f.stages[0].stage_id); await Stages.dispatch(f.stages[0].stage_id);
    expect(sends).toBe(1);
  });
  it('global pause prevents reservation or transfer without clearing the stage', async () => {
    const f = fixture(); await Stages.prepare('dep1'); f.policy.automatic_releases_enabled = false;
    vi.spyOn(Client, 'submit'); await Stages.dispatch(f.stages[0].stage_id);
    expect(Client.submit).not.toHaveBeenCalled(); expect(f.tx.payoutDailyBudget.update).not.toHaveBeenCalled();
  });
});

describe('signed payout webhook state transitions', () => {
  async function context() {
    const f = fixture(); await Stages.prepare('dep1');
    const stage = f.stages[0]; stage.status = S.PROCESSING; stage.dispatched_at = new Date();
    const data = { ...proof(), transfer_id: stage.transfer_id };
    const deliver = (type: string, change: object = {}) => {
      const raw = JSON.stringify({ type, data: { ...data, ...change } });
      const time = '1793000000000';
      const signature = createHmac('sha256', env.CASHFREE_PAYOUT_WEBHOOK_SECRET!).update(time + raw).digest('base64');
      return Stages.webhook(raw, signature, time);
    };
    return { ...f, stage, deliver };
  }
  it('records success and deduplicates the same signed delivery atomically', async () => {
    const f = await context(); await f.deliver('TRANSFER_SUCCESS');
    expect(f.stage.status).toBe(S.COMPLETED); expect(f.stage.utr).toBe('TEST_BANK_REF');
    const count = f.tx.departurePayoutStage.update.mock.calls.length;
    expect(await f.deliver('TRANSFER_SUCCESS')).toMatchObject({ duplicate: true });
    expect(f.tx.departurePayoutStage.update).toHaveBeenCalledTimes(count);
  });
  it('never regresses a paid transfer on a delayed failure and holds the partner on reversal', async () => {
    const f = await context(); await f.deliver('TRANSFER_SUCCESS');
    await f.deliver('TRANSFER_FAILED', { status: 'FAILED', status_code: 'BANK_FAILURE' });
    expect(f.stage.status).toBe(S.COMPLETED);
    await f.deliver('TRANSFER_REVERSED', { status: 'REVERSED', status_code: 'REVERSED' });
    expect(f.stage.status).toBe(S.REVERSED); expect(f.tx.platformSetting.upsert).toHaveBeenCalledOnce();
    await f.deliver('TRANSFER_ACKNOWLEDGED'); expect(f.stage.status).toBe(S.REVERSED);
  });
  it('does not consume an event or mark success when the amount is wrong', async () => {
    const f = await context();
    await expect(f.deliver('TRANSFER_SUCCESS', { transfer_amount: 1 })).rejects.toThrow(/does not match/);
    expect(f.stage.status).toBe(S.PROCESSING); expect(f.tx.payoutWebhookReceipt.create).not.toHaveBeenCalled();
  });
  it('records a later genuine bank reference without creating another payment', async () => {
    const f = await context(); await f.deliver('TRANSFER_SUCCESS', { transfer_utr: null });
    const paidAt = f.stage.processed_at;
    await f.deliver('TRANSFER_SUCCESS'); expect(f.stage.utr).toBe('TEST_BANK_REF'); expect(f.stage.processed_at).toEqual(paidAt);
  });
  it('rejects unsigned input before reaching the database', async () => {
    vi.spyOn(prisma, '$transaction');
    await expect(Stages.webhook('{}', 'bad', '1793000000000')).rejects.toThrow(/signature/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('clearance, suspension and daily budgets', () => {
  it('waits a full clearance period from evidence approval and honours an explicit zero-hour policy', async () => {
    const f = fixture({ frozen: true, completed: true, evidence: true });
    f.dep.departure_evidence!.reviewed_at = new Date();
    await Stages.prepare('dep1');
    expect(f.stages.find(stage => stage.stage === K.AFTER).status).toBe(S.CLEARANCE);
    f.policy.clearance_hours = 0; await Stages.prepare('dep1');
    expect(f.stages.find(stage => stage.stage === K.AFTER).status).toBe(S.ELIGIBLE);
  });
  it('blocks a suspended agency and records a hold instead of sending a transfer', async () => {
    const f = fixture(); f.dep.tour.host.status = 'suspended';
    await expect(Stages.prepare('dep1')).rejects.toThrow(/approval/);
    expect(prisma.departurePayoutStage.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: S.ON_HOLD }) }));
  });
  it('keeps a stage on hold when the daily budget is exhausted', async () => {
    const f = fixture(); await Stages.prepare('dep1'); f.policy.daily_limit_paise = '1';
    vi.spyOn(Client, 'submit'); await Stages.dispatch(f.stages[0].stage_id);
    expect(Client.submit).not.toHaveBeenCalled(); expect(f.stages[0].status).toBe(S.ON_HOLD);
    expect(f.tx.payoutDailyBudget.update).not.toHaveBeenCalled();
  });
});


describe('payout audit regression fixes', () => {
  const refund = (change = {}) => ({ order_id: 'cf_order', cf_payment_id: 'cf_payment', cf_refund_id: 'r1', refund_currency: 'INR', refund_amount: 1.25, refund_status: 'SUCCESS', ...change });
  it('deduplicates provider refunds and blocks pending/mismatched/inconsistent evidence', () => {
    expect(Refunds.total([refund(), refund()], 'cf_order', 'cf_payment')).toBe(125n);
    expect(() => Refunds.total([refund({ refund_status: 'PENDING' })], 'cf_order', 'cf_payment')).toThrow(/pending/);
    expect(() => Refunds.total([refund({ order_id: 'other' })], 'cf_order', 'cf_payment')).toThrow(/match/);
    expect(() => Refunds.total([refund(), refund({ refund_amount: 2 })], 'cf_order', 'cf_payment')).toThrow(/inconsistent/);
    expect(() => Refunds.total({}, 'cf_order', 'cf_payment')).toThrow(/incomplete/);
  });
  it('writes cumulative refunds once and rejects a stale proof instead of reducing the counter', async () => {
    const b = booking(); const tx: any = { booking: { update: vi.fn() }, adminAuditLog: { create: vi.fn() } };
    const list = [{ booking_id: 'b1', booking: b }];
    const proof = [{ bookingId: 'b1', orderId: 'cf_order', paymentId: 'cf_payment', amount: 125n }];
    await Refunds.apply(tx, proof, list); await Refunds.apply(tx, proof, list);
    expect(b.refunded_amount_paise).toBe(125n); expect(tx.booking.update).toHaveBeenCalledOnce();
    await expect(Refunds.apply(tx, [{ ...proof[0], amount: 0n }], list)).rejects.toThrow(/changed/);
  });
  it('updates the final payout after a partial refund and blocks an unavailable refund source', async () => {
    const f = fixture({ frozen: true }); f.dep.booking_items[0].booking.refunded_amount_paise = 125n;
    await Stages.prepare('dep1'); expect(f.stages[1].amount_paise).toBe(399835n);
    vi.mocked(Refunds.forDeparture).mockRejectedValue(new Error('provider offline'));
    vi.spyOn(Client, 'submit'); await expect(Stages.dispatch(f.stages[0].stage_id)).rejects.toThrow(/offline/);
    expect(Client.submit).not.toHaveBeenCalled();
  });
  it('shows a newly approved stage as eligible immediately', async () => {
    const f = fixture({ auto: false }); await Stages.prepare('dep1');
    const before = f.stages[0]; const result = await Stages.approve(before.stage_id, before.snapshot_hash, 'admin1', 'Reviewed payable');
    expect(result.stages[0].status).toBe(S.ELIGIBLE);
  });
  async function failed() {
    const f = fixture(); await Stages.prepare('dep1');
    const before = f.stages[0]; Object.assign(before, { status: S.FAILED, dispatched_at: new Date(), cf_transfer_id: 'cf_failed', utr: null });
    vi.spyOn(Client, 'status').mockResolvedValue({ ...transferResult({ ...proof('FAILED', 'INSUFFICIENT_BALANCE'), transfer_id: before.transfer_id, cf_transfer_id: 'cf_failed', transfer_utr: null }, before.transfer_id) });
    return { ...f, before };
  }
  it('archives confirmed failure, rotates the reference once, and requires normal approval again', async () => {
    const f = await failed(); f.policy.auto_approve_before_departure = false;
    const old = f.before.transfer_id;
    await Stages.recover(f.before.stage_id, old, 'admin1', 'Balance replenished');
    expect(Client.status).toHaveBeenCalledWith(old, 599940n);
    expect(f.tx.payoutRecoveryAttempt.create).toHaveBeenCalledOnce();
    expect(f.before.transfer_id).not.toBe(old); expect(f.before.transfer_id.length).toBeLessThanOrEqual(40);
    expect(f.before.dispatched_at).toBeNull(); expect(f.before.status).toBe(S.AWAITING_APPROVAL);
    await expect(Stages.recover(f.before.stage_id, old, 'admin1', 'Repeated click')).rejects.toThrow(/confirmed failed/);
    expect(f.tx.payoutRecoveryAttempt.create).toHaveBeenCalledOnce();
  });
  it('refuses recovery on uncertain or completed provider status', async () => {
    const f = await failed();
    vi.mocked(Client.status).mockRejectedValueOnce(new PayoutOutcomeUnknown());
    await expect(Stages.recover(f.before.stage_id, f.before.transfer_id, 'admin1', 'Review failed')).rejects.toThrow();
    expect(f.tx.payoutRecoveryAttempt.create).not.toHaveBeenCalled();
    vi.mocked(Client.status).mockResolvedValueOnce(transferResult({ ...proof(), transfer_id: f.before.transfer_id, cf_transfer_id: 'cf_failed' }, f.before.transfer_id));
    await expect(Stages.recover(f.before.stage_id, f.before.transfer_id, 'admin1', 'Review failed')).rejects.toThrow(/not confirmed/);
    expect(f.before.status).toBe(S.COMPLETED); expect(f.tx.payoutRecoveryAttempt.create).not.toHaveBeenCalled();
  });
  it('holds the partner on a contradictory old result without replacing the new transfer status', async () => {
    const f = await failed(); const old = f.before.transfer_id;
    await Stages.recover(f.before.stage_id, old, 'admin1', 'Retry confirmed failure');
    const replacement = f.before.transfer_id;
    await Stages.apply(transferResult({ ...proof(), transfer_id: old, cf_transfer_id: 'cf_failed' }, old));
    expect(f.before.transfer_id).toBe(replacement); expect(f.before.status).toBe(S.ON_HOLD);
    expect(f.tx.platformSetting.upsert).toHaveBeenCalledOnce();
  });
  it('blocks an admin from approving a payout to their own agency', async () => {
    const f = fixture({ auto: false }); await Stages.prepare('dep1');
    vi.mocked(prisma.hostProfile.findUnique).mockResolvedValue({ user_id: 'admin1', members: [] } as any);
    await expect(Stages.approve(f.stages[0].stage_id, f.stages[0].snapshot_hash, 'admin1', 'Reviewed payable')).rejects.toThrow(/own agency/);
  });
  it('reconciles later pages even when the first hundred references fail', async () => {
    const all = Array.from({ length: 101 }, (_, i) => ({ stage_id: String(i).padStart(4, '0') }));
    vi.spyOn(prisma.departurePayoutStage, 'findMany').mockImplementation((async ({ where }: any) => all.filter(stage => !where.stage_id || stage.stage_id > where.stage_id.gt).slice(0, 100)) as any);
    vi.spyOn(Stages, 'reconcile').mockRejectedValue(new Error('provider unavailable'));
    vi.spyOn(Controls, 'policy').mockResolvedValue({ automatic_releases_enabled: false } as any);
    await runTwoStagePayoutWorker(); expect(Stages.reconcile).toHaveBeenCalledTimes(101);
    expect(Stages.reconcile).toHaveBeenCalledWith('0100');
  });
});

describe('admin Pay now', () => {
  const paid = () => vi.spyOn(Client, 'submit').mockImplementation(async command =>
    transferResult({ ...proof(), transfer_id: command.transferId, transfer_amount: Number(command.amount) / 100 }, command.transferId, command.amount));
  const manualMode = (f: ReturnType<typeof fixture>) => Object.assign(f.policy, { mode: 'OFF', automatic_releases_enabled: false });
  const stage = (f: ReturnType<typeof fixture>, kind: string) => f.stages.find(s => s.stage === kind);

  it('pays the advance after its deadline with automatic mode off, and records who paid and why', async () => {
    const f = fixture({ completed: true }); manualMode(f); await Stages.prepare('dep1');
    const before = stage(f, K.BEFORE); expect(before.status).toBe(S.ON_HOLD);
    paid();
    const { result } = await Stages.releaseNow(before.stage_id, before.snapshot_hash, 'admin1', 'Partner needs early funds');
    expect(Client.submit).toHaveBeenCalledOnce();
    expect(vi.mocked(Client.submit).mock.calls[0][0].amount).toBe(599940n);
    expect(result).toMatchObject({ status: S.COMPLETED });
    expect(before).toMatchObject({ status: S.COMPLETED, approved_by: 'admin1' });
    expect(f.tx.adminAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ admin_id: 'admin1', action: 'MANUAL_RELEASE_PAYOUT_STAGE' }) }));
  });
  it('pays the final balance before completion and evidence once the advance is confirmed', async () => {
    const f = fixture({ frozen: true }); manualMode(f); await Stages.prepare('dep1');
    const after = stage(f, K.AFTER); expect(after.status).toBe(S.AWAITING_DEPARTURE);
    paid();
    await Stages.releaseNow(after.stage_id, after.snapshot_hash, 'admin1', 'Approved early settlement');
    expect(vi.mocked(Client.submit).mock.calls[0][0].amount).toBe(399960n);
    expect(after.status).toBe(S.COMPLETED);
  });
  it('cannot send the same stage twice', async () => {
    const f = fixture(); manualMode(f); await Stages.prepare('dep1');
    const before = stage(f, K.BEFORE); paid();
    await Stages.releaseNow(before.stage_id, before.snapshot_hash, 'admin1', 'Release advance');
    await expect(Stages.releaseNow(before.stage_id, before.snapshot_hash, 'admin1', 'Double click')).rejects.toThrow(/nothing left|already sent/);
    expect(Client.submit).toHaveBeenCalledOnce();
  });
  it.each([
    ['the advance is not confirmed yet', (f: ReturnType<typeof fixture>) => f, K.AFTER, /advance first/],
    ['payouts are paused', (f: ReturnType<typeof fixture>) => { f.policy.paused = true; }, K.BEFORE, /paused/],
    ['the Payouts switches are off', () => { env.CASHFREE_PAYOUTS_ENABLED = 'false'; }, K.BEFORE, /switched off/],
    ['the amount is above the per-release limit', (f: ReturnType<typeof fixture>) => { f.policy.per_release_limit_paise = '100'; }, K.BEFORE, /per-release limit/],
    ['the daily budget is used up', (f: ReturnType<typeof fixture>) => { f.policy.daily_limit_paise = '1'; }, K.BEFORE, /Daily payout budget/],
  ] as const)('refuses when %s and sends nothing', async (_label, change, kind, message) => {
    const f = fixture(); manualMode(f); await Stages.prepare('dep1');
    change(f); vi.spyOn(Client, 'submit');
    const target = stage(f, kind);
    await expect(Stages.releaseNow(target.stage_id, target.snapshot_hash, 'admin1', 'Release now please')).rejects.toThrow(message);
    expect(Client.submit).not.toHaveBeenCalled(); expect(f.tx.payoutDailyBudget.update).not.toHaveBeenCalled();
    expect(target.dispatched_at).toBeFalsy();
  });
  it('refuses on an active hold', async () => {
    const f = fixture({ hold: true }); manualMode(f); await Stages.prepare('dep1');
    vi.spyOn(Client, 'submit'); const before = stage(f, K.BEFORE);
    await expect(Stages.releaseNow(before.stage_id, before.snapshot_hash, 'admin1', 'Release now please')).rejects.toThrow(/hold/);
    expect(Client.submit).not.toHaveBeenCalled();
  });
  it('refuses an amount the admin did not review', async () => {
    const f = fixture(); manualMode(f); await Stages.prepare('dep1');
    vi.spyOn(Client, 'submit'); const before = stage(f, K.BEFORE);
    await expect(Stages.releaseNow(before.stage_id, 'a'.repeat(64), 'admin1', 'Release now please')).rejects.toThrow(/amount changed/);
    expect(Client.submit).not.toHaveBeenCalled();
  });
  it('blocks an admin from paying their own agency', async () => {
    const f = fixture(); manualMode(f); await Stages.prepare('dep1');
    vi.mocked(prisma.hostProfile.findUnique).mockResolvedValue({ user_id: 'partner-user', members: [{ id: 'm1' }] } as any);
    vi.spyOn(Client, 'submit'); const before = stage(f, K.BEFORE);
    await expect(Stages.releaseNow(before.stage_id, before.snapshot_hash, 'admin1', 'Pay myself')).rejects.toThrow(/own agency/);
    expect(Client.submit).not.toHaveBeenCalled();
  });
});

describe('trip settlement status from payout stages', async () => {
  const { stagePayoutSummary } = await import('../src/modules/admin/routes/admin-finance.routes.js');
  const row = (stage: string, status: string, amount: bigint, utr: string | null = null) => ({ stage, status, amount_paise: amount, utr, processed_at: status === S.COMPLETED ? new Date() : null });
  it('keeps the existing status until a stage has been sent', () => {
    expect(stagePayoutSummary(undefined)).toBeNull();
    expect(stagePayoutSummary([row(K.BEFORE, S.ELIGIBLE, 599940n), row(K.AFTER, S.AWAITING_DEPARTURE, 399960n)])).toBeNull();
  });
  it('shows Advance paid with the paid amount once the advance is confirmed', () => {
    expect(stagePayoutSummary([row(K.BEFORE, S.COMPLETED, 599940n, 'UTR1'), row(K.AFTER, S.AWAITING_DEPARTURE, 399960n)]))
      .toMatchObject({ status: 'ADVANCE_PAID', paid: 5999.4, reference: 'UTR1' });
  });
  it('shows Settled when both stages are paid, or the advance was not required', () => {
    expect(stagePayoutSummary([row(K.BEFORE, S.COMPLETED, 599940n), row(K.AFTER, S.COMPLETED, 399960n, 'UTR2')])).toMatchObject({ status: 'SETTLED', paid: 9999 });
    expect(stagePayoutSummary([row(K.BEFORE, S.NOT_REQUIRED, 0n), row(K.AFTER, S.COMPLETED, 999900n)])).toMatchObject({ status: 'SETTLED' });
  });
  it('shows Processing or Failed while a transfer needs attention', () => {
    expect(stagePayoutSummary([row(K.BEFORE, S.COMPLETED, 599940n), row(K.AFTER, S.PROCESSING, 399960n)])?.status).toBe('PROCESSING');
    expect(stagePayoutSummary([row(K.BEFORE, S.FAILED, 599940n), row(K.AFTER, S.AWAITING_DEPARTURE, 399960n)])?.status).toBe('FAILED');
  });
});
