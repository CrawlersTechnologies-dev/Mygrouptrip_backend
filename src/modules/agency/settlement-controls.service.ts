import { z } from 'zod';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { payoutsEnabled } from '../../integrations/cashfree/payouts/client.js';
import { SETTLEMENT_MODES, SETTLEMENT_HOLD_SCOPES, PAYMENT_STATUSES, BANK_REVIEW_STATUSES, normalizeRole, isOperableHostStatus } from '../../utils/roles.js';

export const SETTLEMENT_SETTING_PREFIX = 'cashfree_settlement_';
const POLICY_KEY = `${SETTLEMENT_SETTING_PREFIX}policy`;
const minorUnits = z.string().regex(/^(0|[1-9]\d{0,14})$/);
const policySchema = z.object({
  revision: z.number().int().nonnegative(), mode: z.enum([SETTLEMENT_MODES.OFF, SETTLEMENT_MODES.PREVIEW, SETTLEMENT_MODES.AUTOMATIC]),
  paused: z.boolean(), clearance_hours: z.number().int().min(0).max(720),
  per_release_limit_paise: minorUnits, daily_limit_paise: minorUnits,
  payout_before_departure_percent: z.number().int().min(0).max(100).default(60),
  payout_after_departure_percent: z.number().int().min(0).max(100).default(40),
  auto_approve_before_departure: z.boolean().default(true),
  auto_approve_after_departure: z.boolean().default(true),
}).strict();
const storedPolicySchema = policySchema.refine(value => value.payout_before_departure_percent + value.payout_after_departure_percent === 100);
const holdSchema = z.object({ revision: z.number().int().nonnegative(), active: z.boolean(),
  reason: z.string().max(500), updated_at: z.string().nullable() }).strict();
const reasonSchema = z.string().trim().min(5).max(500);
const defaults = () => ({ revision: 0, mode: SETTLEMENT_MODES.OFF, paused: true, clearance_hours: 24,
  per_release_limit_paise: '0', daily_limit_paise: '0', payout_before_departure_percent: 60, payout_after_departure_percent: 40,
  auto_approve_before_departure: true, auto_approve_after_departure: true });
const noHold = () => ({ revision: 0, active: false, reason: '', updated_at: null });
type Admin = { user_id: string; name?: string | null };
type Scope = typeof SETTLEMENT_HOLD_SCOPES[keyof typeof SETTLEMENT_HOLD_SCOPES];

function parseStored<Schema extends z.ZodTypeAny>(raw: string | undefined, schema: Schema, fallback: z.output<Schema>): z.output<Schema> {
  if (raw === undefined) return fallback;
  try { return schema.parse(JSON.parse(raw)); } catch {
    throw httpError(503, 'Settlement control settings need review. Releases remain disabled; contact support.');
  }
}

export function requireDisabledRelease(action: unknown): void {
  if (typeof action !== 'string' || !['hold', 'release', 'process_payout', 'initiate_payout', 'submit_payout', 'complete_payout', 'processing', 'retry', 'failed'].includes(action)) {
    throw httpError(400, 'Unknown settlement action. Please refresh the settlement preview.');
  }
  if (action !== 'hold' && action !== 'release') {
    throw httpError(409, 'Automatic settlements and payout status overrides are disabled. Use settlement preview and local holds.');
  }
}

export class SettlementControlsService {
  static async policy() {
    const row = await prisma.platformSetting.findUnique({ where: { key: POLICY_KEY } });
    const policy = parseStored(row?.value, storedPolicySchema, defaults());
    return { ...policy, automatic_releases_enabled: payoutsEnabled() && policy.mode === SETTLEMENT_MODES.AUTOMATIC && !policy.paused,
      automatic_mode_available: payoutsEnabled(),
      provider_hold_supported: false };
  }

  private static key(scope: Scope, id: string) {
    if (!Object.values(SETTLEMENT_HOLD_SCOPES).includes(scope) || !id?.trim() || id.length > 200) {
      throw httpError(400, 'Select a valid partner or trip to manage its hold.');
    }
    return `${SETTLEMENT_SETTING_PREFIX}hold:${scope}:${encodeURIComponent(id)}`;
  }

  static async hold(scope: Scope, id: string) {
    const row = await prisma.platformSetting.findUnique({ where: { key: this.key(scope, id) } });
    return parseStored(row?.value, holdSchema, noHold());
  }

  static localHolds(settings: Map<string, string>, partnerId: string | null, tripId: string) {
    return {
      trip: parseStored(settings.get(this.key(SETTLEMENT_HOLD_SCOPES.TRIP, tripId)), holdSchema, noHold()),
      partner: partnerId ? parseStored(settings.get(this.key(SETTLEMENT_HOLD_SCOPES.PARTNER, partnerId)), holdSchema, noHold()) : noHold(),
    };
  }

  private static async mutate(key: string, expected: number, fallback: object, admin: Admin,
    reason: string, build: (value: string) => object) {
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('mygrouptrip:payout-control'))`;
      await tx.platformSetting.upsert({ where: { key }, create: { key, value: JSON.stringify(fallback) }, update: {} });
      await tx.$queryRaw`SELECT key FROM platform_settings WHERE key = ${key} FOR UPDATE`;
      const row = await tx.platformSetting.findUniqueOrThrow({ where: { key } });
      const next = build(row.value) as { revision: number };
      if (next.revision !== expected + 1) throw httpError(409, 'Settlement controls changed in another session. Refresh and review before saving.');
      await tx.platformSetting.update({ where: { key }, data: { value: JSON.stringify(next) } });
      await tx.adminAuditLog.create({ data: { admin_id: admin.user_id, admin_name: admin.name || 'Admin',
        action: 'UPDATE_SETTLEMENT_CONTROLS', target_type: 'SETTING', target_id: key,
        details: JSON.stringify({ reason, before: JSON.parse(row.value), after: next, provider_action: false }) } });
      return next;
    });
  }

  static async updatePolicy(body: unknown, admin: Admin) {
    const parsed = policySchema.extend({ reason: reasonSchema }).refine(value => value.payout_before_departure_percent + value.payout_after_departure_percent === 100).safeParse(body);
    if (!parsed.success) throw httpError(400, 'Enter valid Off/Preview settings, limits, revision and a reason of 5–500 characters. Automatic mode is unavailable.');
    const { reason, ...incoming } = parsed.data;
    if (incoming.mode === SETTLEMENT_MODES.AUTOMATIC && !payoutsEnabled()) throw httpError(409, 'Automatic mode is disabled until dedicated Payouts credentials and the exclusive funding route are confirmed on the server.');
    await this.mutate(POLICY_KEY, incoming.revision, defaults(), admin, reason, raw => {
      const current = parseStored(raw, storedPolicySchema, defaults());
      return { ...incoming, revision: current.revision + 1 };
    });
    return this.policy();
  }

  static async updateHold(scope: Scope, id: string, body: unknown, admin: Admin) {
    const parsed = z.object({ revision: z.number().int().nonnegative(), active: z.boolean(), reason: reasonSchema }).strict().safeParse(body);
    if (!parsed.success) throw httpError(400, 'Choose whether to hold this record and give a reason of 5–500 characters. Refresh if its revision is missing.');
    const key = this.key(scope, id);
    let target: { host_id?: string; trip_id?: string; departure_id?: string } | null = scope === SETTLEMENT_HOLD_SCOPES.PARTNER
      ? await prisma.hostProfile.findUnique({ where: { host_id: id }, select: { host_id: true } })
      : await prisma.trip.findUnique({ where: { trip_id: id }, select: { trip_id: true } });
    if (!target && scope === SETTLEMENT_HOLD_SCOPES.TRIP) {
      try {
        target = await prisma.departure.findUnique({ where: { departure_id: id }, select: { departure_id: true } });
      } catch {
        target = null;
      }
    }
    if (!target) throw httpError(404, 'Partner or trip not found. Please refresh the settlement list.');
    const { revision, active, reason } = parsed.data;
    return this.mutate(key, revision, noHold(), admin, reason, raw => {
      const current = parseStored(raw, holdSchema, noHold());
      return { revision: current.revision + 1, active, reason, updated_at: new Date().toISOString() };
    });
  }

  static async preview(tripId: string) {
    const trip = await prisma.trip.findUnique({ where: { trip_id: tripId }, include: { host_profile: true } });
    let departure: any = null;
    if (!trip) {
      try {
        departure = await prisma.departure.findUnique({
          where: { departure_id: tripId },
          include: {
            tour: { include: { host: true } },
            booking_items: { include: { booking: true } },
          },
        });
      } catch {
        departure = null;
      }
    }
    if (!trip && !departure) throw httpError(404, 'Trip departure not found. Please refresh the settlement list.');

    const hostProfile = trip?.host_profile || departure?.tour?.host;
    const hostId = trip?.host_profile_id || departure?.tour?.host_id;
    const tripName = trip?.name || `${departure?.tour?.title || 'Tour'} · Departure`;
    const tripStatus = trip?.status || (departure?.status?.toLowerCase() === 'completed' || departure?.status?.toLowerCase() === 'closed' ? 'completed' : departure?.status?.toLowerCase() || 'pending');

    const [policy, tripHold, partnerHold, payout] = await Promise.all([
      this.policy(), this.hold(SETTLEMENT_HOLD_SCOPES.TRIP, tripId),
      hostId ? this.hold(SETTLEMENT_HOLD_SCOPES.PARTNER, hostId) : Promise.resolve(noHold()),
      prisma.payout.findFirst({ where: { source_type: 'AGENCY_TRIP', source_id: tripId } }),
    ]);
    const bank = payout?.bank_account_id ? await prisma.hostBankAccount.findFirst({
      where: { account_id: payout.bank_account_id, host_id: hostId || '', is_deleted: false },
      select: { account_id: true, bank_name: true, bank_account_number: true, verification_status: true },
    }) : (hostProfile ? await prisma.hostBankAccount.findFirst({
      where: { host_id: hostId || '', is_deleted: false },
      orderBy: [{ is_primary: 'desc' }, { created_at: 'desc' }],
      select: { account_id: true, bank_name: true, bank_account_number: true, verification_status: true },
    }) : null);

    const blockers = ['Automatic releases are disabled.', 'Cashfree vendor, split and refund reconciliation evidence is not connected.'];
    if (policy.mode === SETTLEMENT_MODES.OFF) blockers.push('Settlement automation mode is Off.');
    if (policy.paused) blockers.push('New settlement releases are paused globally.');
    if (tripHold.active) blockers.push(`Trip hold: ${tripHold.reason}`);
    if (partnerHold.active) blockers.push(`Partner hold: ${partnerHold.reason}`);
    if (!hostProfile || !isOperableHostStatus(hostProfile.status)) blockers.push('Partner approval is missing or inactive.');
    if (normalizeRole(tripStatus) !== PAYMENT_STATUSES.COMPLETED) blockers.push('Trip completion has not been recorded.');
    // There is no authoritative completed-at field in this preview contract yet.
    blockers.push(`Completion time and ${policy.clearance_hours}-hour clearance must be verified before release.`);
    if (!payout) blockers.push('No finalized payout snapshot exists.');
    if (!bank || normalizeRole(bank.verification_status) !== BANK_REVIEW_STATUSES.VERIFIED) blockers.push('The recorded payout recipient has no verified saved bank account.');
    if (payout && (payout.net_payout_amount > BigInt(policy.per_release_limit_paise) || payout.net_payout_amount <= 0n)) blockers.push('Recorded net amount is zero, negative or above the per-release limit.');
    return { trip_id: tripId, trip_name: tripName, partner_id: hostId, partner_name: hostProfile?.display_name || null,
      generated_at: new Date().toISOString(), policy, trip_hold: tripHold, partner_hold: partnerHold,
      can_release: false, provider_hold_applied: false, blockers,
      snapshot: payout ? { payout_id: payout.payout_id, currency: 'INR', gross_paise: payout.gross_amount.toString(),
        commission_paise: payout.commission_amount.toString(), net_paise: payout.net_payout_amount.toString(),
        recorded_status: payout.status, updated_at: payout.updated_at, reconciled: false } : null,
      bank: bank ? { account_id: bank.account_id, bank_name: bank.bank_name,
        last4: bank.bank_account_number.slice(-4), verification_status: bank.verification_status } : null };
  }
}
