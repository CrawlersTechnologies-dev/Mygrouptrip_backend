import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../src/shared/database/prisma.client.js';
import { env } from '../../src/config/env.js';
import { TwoStagePayoutService as Stages } from '../../src/modules/agency/two-stage-payout.service.js';
import { PayoutRefundsService as Refunds } from '../../src/modules/agency/payout-refunds.service.js';
import { SettlementControlsService as Controls } from '../../src/modules/agency/settlement-controls.service.js';
import { CashfreePayoutsClient as Client, transferResult } from '../../src/integrations/cashfree/payouts/client.js';
import { recipientHash } from '../../src/modules/agency/payout-math.js';
import { PAYOUT_STAGES as K, PAYOUT_STATES as S } from '../../src/utils/roles.js';

// Opt-in, disposable database only. Persistence/locks are real; provider calls are mocked.
const local = (() => { try { const u = new URL(process.env.DATABASE_URL || ''); return u.hostname === '127.0.0.1' && u.pathname === '/mgt_audit'; } catch { return false; } })();
const enabled = process.env.RUN_PAYOUT_DB_INTEGRATION === '1' && local;
const id = `pgaudit_${randomUUID()}`;
const original = { ...env };

describe.skipIf(!enabled)('Cashfree payout lifecycle on disposable PostgreSQL', () => {
  beforeAll(async () => {
    Object.assign(env, { CASHFREE_PAYOUT_ENVIRONMENT: 'SANDBOX', CASHFREE_PAYOUT_CLIENT_ID: 'mock-only', CASHFREE_PAYOUT_CLIENT_SECRET: 'mock-only', CASHFREE_PAYOUTS_ENABLED: 'true', CASHFREE_PAYOUTS_SCHEMA_READY: 'true', CASHFREE_PAYOUTS_ROUTE_CONFIRMED: 'true', CASHFREE_TEST_MODE_ONLY: 'true' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('External HTTP forbidden in database integration tests'));
    await prisma.user.create({ data: { user_id: id, name: 'Disposable payout test', email: `${id}@example.invalid` } });
    await prisma.hostProfile.create({ data: { host_id: id, user_id: id, status: 'APPROVED', contact_email: 'sandbox@example.invalid', contact_phone: '9999999999', kyc: { create: { user_id: id, pan_status: 'verified', verified_at: new Date() } } } });
    const bank = { account_id: id, host_id: id, user_id: id, bank_account_number: '026291800001191', ifsc_code: 'YESB0000262', account_holder_name: 'JOHN DOE', is_primary: true, verification_status: 'verified', verified_environment: 'SANDBOX', verification_provider_ref: 'mock-bav', verified_at: new Date() };
    await prisma.hostBankAccount.create({ data: { ...bank, verification_fingerprint: recipientHash(bank) } });
    await prisma.tour.create({ data: { tour_id: id, host_id: id, title: 'Disposable payout test', slug: id, start_city: 'Test', destination_city: 'Test' } });
    await prisma.departure.create({ data: { departure_id: id, tour_id: id, start_date: new Date('2099-01-01'), end_date: new Date('2099-01-02'), price_paise: 999900n, total_seats: 10 } });
    await prisma.booking.create({ data: { booking_id: id, user_id: id, booking_reference: id, status: 'CONFIRMED', total_price_paise: 999900n, commission_amount_paise: 0n, net_amount_paise: 999900n, payment_provider: 'cashfree', payment_environment: 'SANDBOX', settlement_route: 'CASHFREE_PAYOUTS', provider_order_id: id, provider_payment_id: id, paid_at: new Date(), items: { create: { departure_id: id, unit_price_paise: 999900n, total_price_paise: 999900n } } } });
    vi.spyOn(Controls, 'policy').mockResolvedValue({ revision: 1, mode: 'AUTOMATIC', paused: false, automatic_releases_enabled: true, payout_before_departure_percent: 60, payout_after_departure_percent: 40, auto_approve_before_departure: true, auto_approve_after_departure: true, clearance_hours: 24, per_release_limit_paise: '100000000', daily_limit_paise: '100000000' } as Awaited<ReturnType<typeof Controls.policy>>);
    vi.spyOn(Controls, 'hold').mockResolvedValue({ revision: 0, active: false, reason: '', updated_at: null });
    vi.spyOn(Refunds, 'forDeparture').mockResolvedValue([{ bookingId: id, orderId: id, paymentId: id, amount: 0n }]);
  });

  afterAll(async () => {
    vi.restoreAllMocks(); Object.assign(env, original);
    await prisma.payoutRecoveryAttempt.deleteMany({ where: { stage: { plan: { host_id: id } } } });
    await prisma.departurePayoutStage.deleteMany({ where: { plan: { host_id: id } } });
    await prisma.departurePayoutPlan.deleteMany({ where: { host_id: id } });
    await prisma.booking.deleteMany({ where: { booking_id: id } });
    await prisma.user.deleteMany({ where: { user_id: id } });
    await prisma.$disconnect();
  });

  it('serializes competing dispatches and pays exactly 60/40 after approved evidence', async () => {
    await Stages.prepare(id);
    const stages = await prisma.departurePayoutStage.findMany({ where: { plan: { host_id: id } } });
    const before = stages.find(s => s.stage === K.BEFORE)!;
    const after = stages.find(s => s.stage === K.AFTER)!;
    const sent: bigint[] = [];
    vi.spyOn(Client, 'submit').mockImplementation(async input => {
      sent.push(input.amount);
      return transferResult({ transfer_id: input.transferId, cf_transfer_id: `cf_${input.transferId}`, transfer_amount: Number(input.amount) / 100, status: 'SUCCESS', status_code: 'COMPLETED', transfer_utr: `TEST_${input.transferId}` }, input.transferId, input.amount);
    });
    await Promise.all([Stages.dispatch(before.stage_id), Stages.dispatch(before.stage_id)]);
    expect(sent).toEqual([599940n]);
    expect((await prisma.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: after.stage_id } })).status).toBe(S.AWAITING_DEPARTURE);
    await prisma.departure.update({ where: { departure_id: id }, data: { status: 'COMPLETED', start_date: new Date('2020-01-01'), end_date: new Date('2020-01-02'), completed_at: new Date('2020-01-03') } });
    await Stages.dispatch(after.stage_id);
    expect(sent).toHaveLength(1);
    await prisma.departureEvidence.create({ data: { departure_id: id, host_id: id, submitted_by: id, status: 'APPROVED', reviewed_at: new Date('2020-01-04'), revision: 1 } });
    await Promise.all([Stages.dispatch(after.stage_id), Stages.dispatch(after.stage_id)]);
    expect(sent).toEqual([599940n, 399960n]);
    expect(sent.reduce((a, b) => a + b, 0n)).toBe(999900n);
    expect(await prisma.departurePayoutStage.count({ where: { plan: { host_id: id }, status: S.COMPLETED } })).toBe(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('enforces the database monetary constraint', async () => {
    await expect(prisma.payoutDailyBudget.create({ data: { budget_key: id, reserved_paise: -1n } })).rejects.toThrow();
    expect(await prisma.payoutDailyBudget.findUnique({ where: { budget_key: id } })).toBeNull();
  });
});
