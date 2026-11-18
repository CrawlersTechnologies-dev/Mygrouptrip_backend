import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma.client.js';
import { env } from '../../config/env.js';
import { httpError } from '../../utils/httpError.js';
import { PAYOUT_STAGES as K, PAYOUT_STATES as S, EVIDENCE_STATES as E, BOOKING_STATUSES as B, DEPARTURE_STATUSES as D, BANK_REVIEW_STATUSES, normalizeRole, isOperableHostStatus } from '../../utils/roles.js';
import { SettlementControlsService as Controls } from './settlement-controls.service.js';
import { CashfreePayoutsClient, payoutsEnvironment, payoutsEnabled, transferResult } from '../../integrations/cashfree/payouts/client.js';
import { payoutHash, recipientHash, splitNet, remainingNet } from './payout-math.js';
import { randomUUID } from 'node:crypto';
import { PayoutRefundsService } from './payout-refunds.service.js';

type Tx = Prisma.TransactionClient;
const terminal = (status: string) => [S.COMPLETED, S.REVERSED, S.FAILED].includes(status as any);
const sourceHash = (earnings: unknown, items: any[], bank: any, percent: number, revision: number) => payoutHash([
  earnings, items.map(item => [item.booking_id, item.booking?.provider_payment_id, item.booking?.status, String(item.total_price_paise), String(item.booking?.refunded_amount_paise || 0)]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  bank.account_id, recipientHash(bank), percent, revision,
]);
const lock = async (tx: Tx, id: string) => {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('mygrouptrip:payout-control'))`;
  await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${id} FOR UPDATE`;
  await tx.$queryRaw`SELECT b.booking_id FROM bookings b JOIN booking_items i ON i.booking_id = b.booking_id WHERE i.departure_id = ${id} ORDER BY b.booking_id FOR UPDATE OF b`;
};

export function confirmedEarnings(items: any[]) {
  const bookings = new Map<string, any>();
  for (const item of items) if (item.booking && normalizeRole(item.booking.status) === B.CONFIRMED) bookings.set(item.booking.booking_id, item.booking);
  let gross = 0n, commission = 0n, net = 0n;
  for (const booking of bookings.values()) {
    if (!booking.paid_at || !booking.provider_payment_id || !booking.provider_order_id || booking.payment_provider !== 'cashfree' || booking.currency !== 'INR' || booking.settlement_route !== 'CASHFREE_PAYOUTS' || booking.payment_environment !== payoutsEnvironment()) throw httpError(409, 'Only verified Cashfree-paid bookings assigned exclusively to Payouts in the same environment can fund this departure. Reconcile legacy/manual or Easy Split bookings first.');
    if (booking.commission_amount_paise == null || booking.net_amount_paise == null) throw httpError(409, 'A booking has no frozen commission evidence. Finance reconciliation is required.');
    const related = items.filter(item => item.booking_id === booking.booking_id);
    const allocated = related.reduce((sum, item) => sum + BigInt(item.total_price_paise), 0n);
    if (allocated !== booking.total_price_paise) throw httpError(409, 'A booking spans multiple allocations. Reconcile its departure share before payout.');
    const refund = BigInt(booking.refunded_amount_paise || 0);
    if (booking.commission_amount_paise < 0n || booking.net_amount_paise < 0n || booking.net_amount_paise + booking.commission_amount_paise !== booking.total_price_paise || refund < 0n || refund > booking.net_amount_paise) throw httpError(409, 'Booking financial evidence is inconsistent or refunds require review.');
    gross += booking.total_price_paise; commission += booking.commission_amount_paise; net += booking.net_amount_paise - refund;
  }
  return { gross, commission, net };
}

export class TwoStagePayoutService {
  static async prepare(departureId: string) {
    try { return await this.prepareLocked(departureId); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 409) {
        await prisma.departurePayoutStage.updateMany({ where: { plan: { departure_id: departureId }, dispatched_at: null },
          data: { status: S.ON_HOLD, hold_reason: (error as Error).message } });
      }
      throw error;
    }
  }
  private static async prepareLocked(departureId: string) {
    // External reads precede locks. Recheck the proof binding under the booking locks.
    const refunds = await PayoutRefundsService.forDeparture(departureId);
    return prisma.$transaction(async tx => {
      await lock(tx, departureId);
      const dep = await tx.departure.findUnique({ where: { departure_id: departureId }, include: { tour: { include: { host: { include: { bank_accounts: true, kyc: true } } } }, booking_items: { include: { booking: true } }, departure_evidence: true } });
      if (!dep) throw httpError(404, 'Departure not found. Please refresh the list.');
      const legacy = await tx.payout.findFirst({ where: { source_id: departureId }, select: { payout_id: true } });
      if (legacy) throw httpError(409, 'A historical full payout exists for this departure. Reconcile it before creating staged obligations.');
      const policy = await Controls.policy();
      const host = dep.tour.host;
      if (!isOperableHostStatus(host.status) || normalizeRole(host.kyc?.pan_status) !== BANK_REVIEW_STATUSES.VERIFIED || !host.kyc?.verified_at) throw httpError(409, 'Partner approval and verified KYC evidence are required before payout planning.');
      await PayoutRefundsService.apply(tx, refunds, dep.booking_items);
      const earnings = confirmedEarnings(dep.booking_items);
      if (earnings.net <= 0n) throw httpError(409, 'No verified net earnings are available for this departure.');
      let plan = await tx.departurePayoutPlan.findUnique({ where: { departure_id: departureId }, include: { stages: true } });
      const frozen = Boolean(plan && (plan.stages.some(stage => stage.dispatched_at) || await tx.payoutRecoveryAttempt.count({ where: { stage_id: { in: plan.stages.map(stage => stage.stage_id) } } })));
      const bank = host.bank_accounts.find(bank => !bank.is_deleted && (frozen ? bank.account_id === plan!.bank_account_id : bank.is_primary));
      if (!bank || normalizeRole(bank.verification_status) !== BANK_REVIEW_STATUSES.VERIFIED || !bank.verification_provider_ref || bank.verification_fingerprint !== recipientHash(bank) || bank.verified_environment !== payoutsEnvironment() || !bank.verified_at) throw httpError(409, 'A primary bank account with matching provider verification evidence for the Payouts environment is required.');
      if (frozen && (plan!.environment !== payoutsEnvironment() || plan!.recipient_fingerprint !== recipientHash(bank))) throw httpError(409, 'The committed payout recipient or environment changed. Finance review is required.');
      const percent = frozen ? plan!.before_percent : policy.payout_before_departure_percent;
      const snapshotHash = sourceHash(earnings, dep.booking_items, bank, percent, policy.revision);
      const data = { host_id: host.host_id, environment: payoutsEnvironment(), bank_account_id: bank.account_id, recipient_fingerprint: recipientHash(bank),
        before_percent: percent, policy_revision: policy.revision, gross_paise: earnings.gross, commission_paise: earnings.commission, net_paise: earnings.net, snapshot_hash: snapshotHash };
      plan = await tx.departurePayoutPlan.upsert({ where: { departure_id: departureId }, create: { departure_id: departureId, ...data }, update: data, include: { stages: true } });
      const existingBefore = plan.stages.find(stage => stage.stage === K.BEFORE);
      const paidBefore = existingBefore?.status === S.COMPLETED ? existingBefore.amount_paise : 0n;
      const proposed = splitNet(earnings.net, percent);
      const afterAmount = existingBefore?.dispatched_at ? remainingNet(earnings.net, existingBefore.amount_paise) : proposed.after;
      const evidence = dep.departure_evidence;
      const completed = normalizeRole(dep.status) === D.COMPLETED && dep.completed_at && dep.end_date <= new Date();
      const holds = await Promise.all([Controls.hold('TRIP', departureId), Controls.hold('PARTNER', host.host_id)]);
      for (const kind of [K.BEFORE, K.AFTER]) {
        const current = plan.stages.find(stage => stage.stage === kind);
        if (current?.dispatched_at || (current && terminal(current.status))) continue;
        const amount = kind === K.BEFORE ? proposed.before : afterAmount;
        const stageHash = payoutHash([snapshotHash, kind, amount, kind === K.AFTER ? evidence?.revision : null]);
        let status: string = S.ELIGIBLE, reason: string | null = null, clearance: Date | null = null;
        if (amount === 0n) status = S.NOT_REQUIRED;
        else if (normalizeRole(dep.status) === D.CANCELLED || holds.some(hold => hold.active)) { status = S.ON_HOLD; reason = 'Departure cancelled or local trip/partner hold is active.'; }
        else if (kind === K.BEFORE && dep.start_date <= new Date()) { status = S.ON_HOLD; reason = 'Advance payout deadline passed. Finance review is required.'; }
        else if (kind === K.AFTER && !completed) status = S.AWAITING_DEPARTURE;
        else if (kind === K.AFTER && (!evidence || evidence.status !== E.APPROVED || !evidence.reviewed_at)) { status = S.AWAITING_EVIDENCE; reason = evidence?.rejection_reason || null; }
        else if (kind === K.AFTER && existingBefore?.status !== S.NOT_REQUIRED && paidBefore === 0n) { status = S.ON_HOLD; reason = 'The advance transfer must be confirmed before the final stage.'; }
        else if (kind === K.AFTER) {
          clearance = new Date(Math.max(dep.completed_at!.getTime(), evidence!.reviewed_at!.getTime()) + policy.clearance_hours * 3600000);
          if (clearance > new Date()) status = S.CLEARANCE;
        }
        const auto = kind === K.BEFORE ? policy.auto_approve_before_departure : policy.auto_approve_after_departure;
        if (status === S.ELIGIBLE && (amount < 100n || amount > BigInt(policy.per_release_limit_paise))) {
          status = S.ON_HOLD; reason = 'The stage is below Cashfree’s ₹1 minimum or exceeds the per-release limit.';
        }
        if (status === S.ELIGIBLE && !auto && current?.approved_snapshot !== stageHash) status = S.AWAITING_APPROVAL;
        const transferId = current?.transfer_id || `mgt_${payoutHash([plan.plan_id, kind, payoutsEnvironment()]).slice(0, 32)}`;
        await tx.departurePayoutStage.upsert({ where: { plan_id_stage: { plan_id: plan.plan_id, stage: kind } },
          create: { plan_id: plan.plan_id, stage: kind, amount_paise: amount, status, snapshot_hash: stageHash, transfer_id: transferId, clearance_at: clearance, hold_reason: reason },
          update: { amount_paise: amount, status, snapshot_hash: stageHash, clearance_at: clearance, hold_reason: reason,
            ...(current?.approved_snapshot !== stageHash ? { approved_snapshot: null, approved_by: null, approved_at: null } : {}) } });
      }
      return { plan, stage_hashes: { [K.BEFORE]: payoutHash([snapshotHash, K.BEFORE, proposed.before, null]), [K.AFTER]: payoutHash([snapshotHash, K.AFTER, afterAmount, evidence?.revision]) } };
    });
  }

  static async view(departureId: string) {
    const plan = await prisma.departurePayoutPlan.findUnique({ where: { departure_id: departureId }, include: { stages: { orderBy: { stage: 'asc' } } } });
    if (!plan) throw httpError(409, 'Payout stages have not been prepared. Evaluate this departure first.');
    return { ...plan, gross_paise: plan.gross_paise.toString(), commission_paise: plan.commission_paise.toString(), net_paise: plan.net_paise.toString(),
      stages: plan.stages.map(stage => ({ ...stage, amount_paise: stage.amount_paise.toString() })) };
  }

  /** Admins who are also partners cannot approve or release payouts to their own agency. */
  static async assertNotOwnPayout(hostId: string, adminId: string) {
    const host = await prisma.hostProfile.findUnique({ where: { host_id: hostId }, select: { user_id: true, members: { where: { user_id: adminId }, select: { id: true } } } });
    if (host && (host.user_id === adminId || host.members.length > 0)) throw httpError(403, "You can't approve or pay a payout to your own agency. Ask another admin to do it.");
  }

  static async approve(stageId: string, hash: string, adminId: string, reason: string) {
    const stage = await prisma.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: stageId }, include: { plan: true } });
    await this.assertNotOwnPayout(stage.plan.host_id, adminId);
    const prepared = await this.prepare(stage.plan.departure_id);
    if (prepared.stage_hashes[stage.stage as keyof typeof prepared.stage_hashes] !== hash) throw httpError(409, 'The reviewed amounts or evidence changed. Refresh before approval.');
    await prisma.$transaction(async tx => {
      await lock(tx, stage.plan.departure_id);
      const currentPlan = await tx.departurePayoutPlan.findUniqueOrThrow({ where: { plan_id: stage.plan_id } });
      if (currentPlan.snapshot_hash !== prepared.plan.snapshot_hash) throw httpError(409, 'Payout snapshot changed. Refresh before approval.');
      const current = await tx.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: stageId } });
      if (current.dispatched_at) throw httpError(409, 'This transfer is already submitted. Use reconciliation.');
      await tx.departurePayoutStage.update({ where: { stage_id: stageId }, data: { approved_snapshot: hash, approved_by: adminId, approved_at: new Date() } });
      await tx.adminAuditLog.create({ data: { admin_id: adminId, action: 'APPROVE_PAYOUT_STAGE', target_type: 'PAYOUT_STAGE', target_id: stageId, details: JSON.stringify({ snapshot: hash, reason }) } });
    });
    await this.prepare(stage.plan.departure_id);
    return this.view(stage.plan.departure_id);
  }

  static async dispatch(stageId: string) {
    const stage = await prisma.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: stageId }, include: { plan: true } });
    await this.prepare(stage.plan.departure_id);
    const command = await this.reserve(stage.plan.departure_id, stageId);
    if (!command) return { submitted: false };
    return this.send(stageId, command);
  }

  /**
   * Admin "Pay now": releases one stage immediately, skipping the advance deadline, departure
   * completion, evidence, clearance and approval waits. It never skips the global pause, holds,
   * KYC, verified bank, booking evidence, per-release and daily limits or the Payouts activation flags.
   */
  static async releaseNow(stageId: string, hash: string, adminId: string, reason: string) {
    const stage = await prisma.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: stageId }, include: { plan: true } });
    await this.assertNotOwnPayout(stage.plan.host_id, adminId);
    await this.prepare(stage.plan.departure_id);
    const command = await this.reserve(stage.plan.departure_id, stageId, { adminId, hash, reason });
    const result = await this.send(stageId, command!);
    return { result, payout: await this.view(stage.plan.departure_id) };
  }

  /** Reserves budget and marks the stage PROCESSING. Automatic runs return null when blocked; manual releases throw the reason. */
  private static async reserve(departureId: string, stageId: string, manual?: { adminId: string; hash: string; reason: string }) {
    return prisma.$transaction(async tx => {
      await lock(tx, departureId);
      const current = await tx.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: stageId }, include: { plan: true } });
      const stop = (reason: string): null => { if (manual) throw httpError(409, reason); return null; };
      const block = async (reason: string) => {
        if (manual) throw httpError(409, `${reason} No transfer was sent.`);
        await tx.departurePayoutStage.update({ where: { stage_id: stageId }, data: { status: S.ON_HOLD, hold_reason: reason } });
        return null;
      };
      const policy = await Controls.policy();
      if (manual) {
        if (!payoutsEnabled()) return stop('Cashfree Payouts is switched off on the server. No transfer was sent.');
        if (policy.paused) return stop('Payouts are paused in Settlement controls. Turn off "Pause new releases" to pay now.');
        if (current.dispatched_at) return stop('This stage was already sent to Cashfree. Use Reconcile transfer to check it.');
        if (terminal(current.status) || current.status === S.NOT_REQUIRED) return stop('This stage has nothing left to pay. Refresh the payout.');
      } else if (!policy.automatic_releases_enabled || !payoutsEnabled() || current.status !== S.ELIGIBLE || current.dispatched_at) return null;
      const dep = await tx.departure.findUniqueOrThrow({ where: { departure_id: current.plan.departure_id }, include: { tour: { include: { host: { include: { kyc: true } } } }, booking_items: { include: { booking: true } }, departure_evidence: true } });
      const holds = await Promise.all([Controls.hold('TRIP', dep.departure_id), Controls.hold('PARTNER', current.plan.host_id)]);
      if (holds.some(h => h.active)) return stop('A trip or partner hold is active. Remove the hold first.');
      if (!isOperableHostStatus(dep.tour.host.status)) return stop('The partner is not approved or is suspended.');
      if (normalizeRole(dep.status) === D.CANCELLED) return stop('This departure is cancelled. Refunds must be settled instead.');
      const earnings = confirmedEarnings(dep.booking_items);
      if (earnings.net !== current.plan.net_paise || policy.revision !== current.plan.policy_revision) return stop('Bookings or settings changed. Refresh the payout and review the amount again.');
      if (!manual && current.stage === K.AFTER && (normalizeRole(dep.status) !== D.COMPLETED || !dep.completed_at || dep.end_date > new Date() || dep.departure_evidence?.status !== E.APPROVED || !current.clearance_at || current.clearance_at > new Date())) return null;
      await tx.$queryRaw`SELECT host_id FROM host_profiles WHERE host_id = ${current.plan.host_id} FOR UPDATE`;
      const checkedHost = await tx.hostProfile.findUniqueOrThrow({ where: { host_id: current.plan.host_id }, include: { kyc: true } });
      if (!isOperableHostStatus(checkedHost.status) || normalizeRole(checkedHost.kyc?.pan_status) !== BANK_REVIEW_STATUSES.VERIFIED || !checkedHost.kyc?.verified_at) return stop('Partner approval and verified KYC are required.');
      await tx.$queryRaw`SELECT account_id FROM host_bank_accounts WHERE account_id = ${current.plan.bank_account_id} FOR UPDATE`;
      const bank = await tx.hostBankAccount.findUniqueOrThrow({ where: { account_id: current.plan.bank_account_id } });
      if (bank.is_deleted || normalizeRole(bank.verification_status) !== BANK_REVIEW_STATUSES.VERIFIED || bank.verified_environment !== payoutsEnvironment() || !bank.verification_provider_ref || bank.verification_fingerprint !== recipientHash(bank) || recipientHash(bank) !== current.plan.recipient_fingerprint) return stop('The partner bank account is not verified for this Payouts environment.');
      if (sourceHash(earnings, dep.booking_items, bank, current.plan.before_percent, policy.revision) !== current.plan.snapshot_hash) return stop('Bookings or settings changed. Refresh the payout and review the amount again.');
      const evidence = dep.departure_evidence;
      const hash = payoutHash([current.plan.snapshot_hash, current.stage, current.amount_paise, current.stage === K.AFTER ? evidence?.revision : null]);
      if (manual) {
        if (manual.hash !== hash) return stop('The amount changed since you reviewed it. Refresh and check it again.');
      } else {
        const auto = current.stage === K.BEFORE ? policy.auto_approve_before_departure : policy.auto_approve_after_departure;
        if (!auto && current.approved_snapshot !== hash) return null;
        if (current.stage === K.BEFORE && dep.start_date <= new Date()) return null;
      }
      if (current.stage === K.AFTER) {
        const before = await tx.departurePayoutStage.findUnique({ where: { plan_id_stage: { plan_id: current.plan_id, stage: K.BEFORE } } });
        if (!before || ![S.COMPLETED, S.NOT_REQUIRED].includes(before.status as any)) return stop('Pay the advance first and wait until Cashfree confirms it.');
        if (!manual) {
          const readyAt = Math.max(dep.completed_at!.getTime(), evidence!.reviewed_at!.getTime()) + policy.clearance_hours * 3600000;
          if (Date.now() < readyAt) return null;
        }
      }
      if (current.amount_paise < 100n || current.amount_paise > BigInt(policy.per_release_limit_paise)) return block('Payout amount is outside the minimum or per-release limit.');
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
      const budgetKey = `${payoutsEnvironment()}_${day}`;
      const budget = await tx.payoutDailyBudget.upsert({ where: { budget_key: budgetKey }, create: { budget_key: budgetKey }, update: {} });
      if (budget.reserved_paise + current.amount_paise > BigInt(policy.daily_limit_paise)) return block('Daily payout budget is exhausted. No transfer was sent.');
      const phone = String(checkedHost.contact_phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
      const email = checkedHost.contact_email || '';
      if (!/^\d{10}$/.test(phone) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return block('Real partner contact phone/email is missing or invalid.');
      const now = new Date();
      await tx.payoutDailyBudget.update({ where: { budget_key: budgetKey }, data: { reserved_paise: { increment: current.amount_paise } } });
      await tx.departurePayoutStage.update({ where: { stage_id: stageId }, data: { status: S.PROCESSING, dispatched_at: now, hold_reason: null,
        ...(manual ? { approved_snapshot: hash, approved_by: manual.adminId, approved_at: now } : {}) } });
      await tx.adminAuditLog.create({ data: { admin_id: manual?.adminId || 'SYSTEM', action: manual ? 'MANUAL_RELEASE_PAYOUT_STAGE' : 'RESERVE_PAYOUT_STAGE', target_type: 'PAYOUT_STAGE', target_id: stageId,
        details: JSON.stringify({ transfer_id: current.transfer_id, amount_paise: current.amount_paise.toString(), budget: budgetKey, ...(manual ? { reason: manual.reason, stage: current.stage, departure_id: dep.departure_id } : {}) }) } });
      return { transferId: current.transfer_id, amount: current.amount_paise, name: bank.account_holder_name, account: bank.bank_account_number, ifsc: bank.ifsc_code, email, phone };
    });
  }

  private static async send(stageId: string, command: NonNullable<Awaited<ReturnType<typeof TwoStagePayoutService.reserve>>>) {
    try { return await this.apply(await CashfreePayoutsClient.submit(command)); }
    catch {
      await prisma.departurePayoutStage.updateMany({ where: { stage_id: stageId, status: S.PROCESSING }, data: { hold_reason: 'Transfer outcome requires reconciliation. Never resubmit this reference blindly.' } });
      return { submitted: true, uncertain: true };
    }
  }

  static async apply(result: ReturnType<typeof transferResult>, receipt?: { id: string; eventType: string }) {
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('mygrouptrip:payout-control'))`;
      const retired = await tx.payoutRecoveryAttempt.findUnique({ where: { transfer_id: result.transferId } });
      if (retired) {
        if (retired.environment !== payoutsEnvironment() || retired.amount_paise !== result.amount || retired.cf_transfer_id !== result.cfTransferId) throw httpError(409, 'Retired transfer evidence does not match. Contact finance.');
        // A contradictory late result must never be applied to the replacement transfer.
        if (result.state !== S.FAILED) {
          const current = await tx.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: retired.stage_id }, include: { plan: true } });
          const key = `cashfree_settlement_hold:PARTNER:${encodeURIComponent(current.plan.host_id)}`;
          const previous = await Controls.hold('PARTNER', current.plan.host_id);
          const value = JSON.stringify({ revision: previous.revision + 1, active: true, reason: 'A retired payout attempt changed status. Finance must reconcile both references.', updated_at: new Date().toISOString() });
          await tx.platformSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
          if (!current.dispatched_at) await tx.departurePayoutStage.update({ where: { stage_id: current.stage_id }, data: { status: S.ON_HOLD, hold_reason: 'Retired transfer has contradictory provider evidence. Contact finance.' } });
          await tx.adminAuditLog.create({ data: { admin_id: 'SYSTEM', action: 'RETIRED_PAYOUT_CONTRADICTION', target_type: 'PAYOUT_STAGE', target_id: current.stage_id, details: JSON.stringify({ transfer_id: result.transferId, state: result.state }) } });
        }
        return { retired: true };
      }
      await tx.$queryRaw`SELECT stage_id FROM departure_payout_stages WHERE transfer_id = ${result.transferId} FOR UPDATE`;
      const stage = await tx.departurePayoutStage.findUnique({ where: { transfer_id: result.transferId }, include: { plan: true } });
      if (!stage || stage.plan.environment !== payoutsEnvironment() || stage.amount_paise !== result.amount || !stage.dispatched_at || (stage.cf_transfer_id && stage.cf_transfer_id !== result.cfTransferId)) throw httpError(409, 'Transfer evidence does not match a submitted payout. Finance review is required.');
      if (receipt) {
        if (await tx.payoutWebhookReceipt.findUnique({ where: { receipt_id: receipt.id } })) return { duplicate: true };
        await tx.payoutWebhookReceipt.create({ data: { receipt_id: receipt.id, transfer_id: result.transferId, environment: payoutsEnvironment(), event_type: receipt.eventType } });
      }
      if (stage.status === S.COMPLETED && result.state === S.COMPLETED && !stage.utr && result.utr) {
        await tx.departurePayoutStage.update({ where: { stage_id: stage.stage_id }, data: { utr: result.utr } });
        await tx.adminAuditLog.create({ data: { admin_id: 'SYSTEM', action: 'PAYOUT_BANK_REFERENCE_RECEIVED', target_type: 'PAYOUT_STAGE', target_id: stage.stage_id, details: JSON.stringify({ transfer_id: result.transferId, cf_transfer_id: result.cfTransferId }) } });
        return { reference_updated: true };
      }
      if (stage.status === S.REVERSED || (stage.status === S.COMPLETED && result.state !== S.REVERSED) || (stage.status === S.FAILED && result.state === S.PROCESSING)) return { ignored: true };
      await tx.departurePayoutStage.update({ where: { stage_id: stage.stage_id }, data: { status: result.state, cf_transfer_id: result.cfTransferId,
        utr: stage.utr || result.utr, processed_at: result.state === S.COMPLETED ? stage.processed_at || new Date() : stage.processed_at,
        provider_updated_at: result.updatedAt && !isNaN(result.updatedAt.getTime()) ? result.updatedAt : undefined,
        hold_reason: result.state === S.FAILED || result.state === S.REVERSED ? 'Provider reported failure or reversal. Finance reconciliation is required.' : null } });
      await tx.adminAuditLog.create({ data: { admin_id: 'SYSTEM', action: 'PAYOUT_PROVIDER_TRANSITION', target_type: 'PAYOUT_STAGE', target_id: stage.stage_id,
        details: JSON.stringify({ before: stage.status, after: result.state, transfer_id: result.transferId, provider_code: result.providerCode, amount_paise: result.amount.toString() }) } });
      if (result.state === S.REVERSED) {
        const key = `cashfree_settlement_hold:PARTNER:${encodeURIComponent(stage.plan.host_id)}`;
        const previous = await Controls.hold('PARTNER', stage.plan.host_id);
        await tx.platformSetting.upsert({ where: { key }, create: { key, value: JSON.stringify({ revision: 1, active: true, reason: 'Cashfree transfer reversal requires finance recovery review.', updated_at: new Date().toISOString() }) },
          update: { value: JSON.stringify({ revision: previous.revision + 1, active: true, reason: 'Cashfree transfer reversal requires finance recovery review.', updated_at: new Date().toISOString() }) } });
      }
      return { status: result.state };
    });
  }
  static async reconcile(stageId: string) {
    const stage = await prisma.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: stageId }, include: { plan: true } });
    if (!stage.dispatched_at || stage.plan.environment !== payoutsEnvironment()) throw httpError(409, 'No submitted transfer exists in the configured Payouts environment.');
    return this.apply(await CashfreePayoutsClient.status(stage.transfer_id, stage.amount_paise));
  }
  static async recover(stageId: string, expectedTransferId: string, adminId: string, reason: string) {
    const stage = await prisma.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: stageId }, include: { plan: true } });
    if (stage.transfer_id !== expectedTransferId || normalizeRole(stage.status) !== S.FAILED || !stage.dispatched_at || stage.processed_at || stage.utr || stage.plan.environment !== payoutsEnvironment()) throw httpError(409, 'Only a confirmed failed transfer without payment evidence can be recovered. Refresh or contact finance.');
    // Never accept an admin assertion or an old webhook as proof that retry is safe.
    const proof = await CashfreePayoutsClient.status(stage.transfer_id, stage.amount_paise);
    if (proof.state !== S.FAILED || proof.utr || proof.cfTransferId !== stage.cf_transfer_id) {
      await this.apply(proof);
      throw httpError(409, 'Cashfree has not confirmed a retryable failure without a bank reference. Reconcile instead.');
    }
    await prisma.$transaction(async tx => {
      await lock(tx, stage.plan.departure_id);
      const current = await tx.departurePayoutStage.findUniqueOrThrow({ where: { stage_id: stageId } });
      if (current.transfer_id !== expectedTransferId || normalizeRole(current.status) !== S.FAILED || current.processed_at || current.utr || current.cf_transfer_id !== proof.cfTransferId) throw httpError(409, 'Transfer evidence changed. Refresh before recovering.');
      await tx.payoutRecoveryAttempt.create({ data: { transfer_id: current.transfer_id, stage_id: stageId, environment: stage.plan.environment,
        cf_transfer_id: proof.cfTransferId, amount_paise: current.amount_paise, status: proof.state, provider_code: proof.providerCode,
        dispatched_at: current.dispatched_at!, recovered_by: adminId, reason } });
      const next = `mgt_${randomUUID().replaceAll('-', '')}`;
      await tx.departurePayoutStage.update({ where: { stage_id: stageId }, data: { transfer_id: next, cf_transfer_id: null, status: S.PENDING,
        dispatched_at: null, processed_at: null, provider_updated_at: null, approved_snapshot: null, approved_by: null, approved_at: null, hold_reason: 'Recovery prepared. Re-evaluate the current payout before release.' } });
      await tx.adminAuditLog.create({ data: { admin_id: adminId, action: 'RECOVER_FAILED_PAYOUT', target_type: 'PAYOUT_STAGE', target_id: stageId,
        details: JSON.stringify({ previous_transfer_id: expectedTransferId, next_transfer_id: next, reason, provider_code: proof.providerCode }) } });
    });
    // Preparing a retry never bypasses the bank, evidence, clearance, deadline or budget gates.
    await this.prepare(stage.plan.departure_id);
    return this.view(stage.plan.departure_id);
  }
  static async webhook(raw: string, signature: string, timestamp: string) {
    if (!CashfreePayoutsClient.verifySignature(raw, signature, timestamp)) throw httpError(401, 'Invalid payout webhook signature.');
    if (env.CASHFREE_PAYOUTS_SCHEMA_READY !== 'true') throw httpError(503, 'Payout webhook storage is not ready. Please finish the reviewed migration.');
    const payload = JSON.parse(raw);
    if (!['TRANSFER_ACKNOWLEDGED', 'TRANSFER_SUCCESS', 'TRANSFER_FAILED', 'TRANSFER_REJECTED', 'TRANSFER_REVERSED'].includes(payload.type)) return { ignored: true };
    const data = payload.data?.transfer || payload.data;
    const result = transferResult(data, data?.transfer_id);
    return this.apply(result, { id: payoutHash([payoutsEnvironment(), raw]), eventType: payload.type });
  }
}
