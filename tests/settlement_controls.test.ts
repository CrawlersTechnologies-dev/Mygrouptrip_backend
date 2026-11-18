import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { prisma } from '../src/shared/database/prisma.client.js';
import { SettlementControlsService as Controls, requireDisabledRelease } from '../src/modules/agency/settlement-controls.service.js';
import { adminFinanceRoutes } from '../src/modules/admin/routes/admin-finance.routes.js';

const admin = { user_id: 'admin_test', name: 'Test Admin' };
const settings = { revision: 0, mode: 'PREVIEW', paused: false, clearance_hours: 48,
  per_release_limit_paise: '500000', daily_limit_paise: '2000000', reason: 'Preview policy review' };
let rows: Map<string, { key: string; value: string }>;
let audits: any[];
let writes: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.restoreAllMocks(); rows = new Map(); audits = []; writes = vi.fn();
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network forbidden in settlement tests'));
  vi.spyOn(prisma.platformSetting, 'findUnique').mockImplementation((async ({ where }: any) => rows.get(where.key) || null) as any);
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    platformSetting: {
      upsert: vi.fn(async ({ create, where }: any) => { if (!rows.has(where.key)) rows.set(where.key, create); return rows.get(where.key); }),
      findUniqueOrThrow: vi.fn(async ({ where }: any) => rows.get(where.key)),
      update: vi.fn(async ({ where, data }: any) => { writes(data); rows.set(where.key, { key: where.key, ...data }); return rows.get(where.key); }),
    },
    adminAuditLog: { create: vi.fn(async ({ data }: any) => { audits.push(data); return data; }) },
  };
  vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => {
    const backup = new Map(rows);
    try { return await fn(tx); } catch (error) { rows = backup; throw error; }
  }) as any);
});
afterEach(() => vi.restoreAllMocks());

describe('settlement controls and local holds', () => {
  it('defaults to Off, paused, zero limits and disabled automatic releases', async () => {
    expect(await Controls.policy()).toMatchObject({ mode: 'OFF', paused: true, per_release_limit_paise: '0', automatic_releases_enabled: false });
  });
  it('saves a versioned preview policy with atomic audit evidence and no provider call', async () => {
    const result = await Controls.updatePolicy(settings, admin);
    expect(result).toMatchObject({ revision: 1, mode: 'PREVIEW', automatic_releases_enabled: false });
    expect(audits[0]).toMatchObject({ admin_id: admin.user_id, action: 'UPDATE_SETTLEMENT_CONTROLS' });
    expect(JSON.parse(audits[0].details)).toMatchObject({ reason: settings.reason, provider_action: false, before: { revision: 0 }, after: { revision: 1 } });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it.each([{ mode: 'AUTOMATIC' }, { reason: '' }, { daily_limit_paise: '-1' }, { clearance_hours: 0.5 }, { automatic_releases_enabled: true }])('rejects invalid or money-moving settings %j', async change => {
    await expect(Controls.updatePolicy({ ...settings, ...change }, admin)).rejects.toThrow(/valid Off\/Preview|Automatic mode is disabled/);
    expect(writes).not.toHaveBeenCalled();
  });
  it('rejects a stale admin revision without overwriting a saved policy', async () => {
    await Controls.updatePolicy(settings, admin);
    await expect(Controls.updatePolicy({ ...settings, paused: true }, admin)).rejects.toThrow(/another session/);
    expect((await Controls.policy()).revision).toBe(1);
    expect(audits).toHaveLength(1);
  });
  it('fails closed on corrupt stored policy', async () => {
    rows.set('cashfree_settlement_policy', { key: 'cashfree_settlement_policy', value: '{broken' });
    await expect(Controls.policy()).rejects.toThrow(/need review/);
  });
  it('keeps trip and partner holds independent and audits removal', async () => {
    vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue({ trip_id: 'trip_a' } as any);
    vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue({ host_id: 'partner_a' } as any);
    await Controls.updateHold('TRIP', 'trip_a', { revision: 0, active: true, reason: 'Customer dispute review' }, admin);
    await Controls.updateHold('PARTNER', 'partner_a', { revision: 0, active: true, reason: 'Partner document review' }, admin);
    await Controls.updateHold('TRIP', 'trip_a', { revision: 1, active: false, reason: 'Trip review completed' }, admin);
    expect(await Controls.hold('TRIP', 'trip_a')).toMatchObject({ active: false, revision: 2 });
    expect(await Controls.hold('PARTNER', 'partner_a')).toMatchObject({ active: true, revision: 1 });
    const visible = Controls.localHolds(new Map([...rows].map(([key, row]) => [key, row.value])), 'partner_a', 'trip_a');
    expect(visible.trip.active).toBe(false);
    expect(visible.partner.active).toBe(true);
    expect(audits).toHaveLength(3);
  });
  it('requires a real target and a reason for hold removal as well as placement', async () => {
    vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(null);
    await expect(Controls.updateHold('TRIP', 'missing', { revision: 0, active: true, reason: 'Check target exists' }, admin)).rejects.toThrow(/not found/);
    await expect(Controls.updateHold('TRIP', 'trip_a', { revision: 0, active: false, reason: '' }, admin)).rejects.toThrow(/reason/);
    expect(writes).not.toHaveBeenCalled();
  });
  it.each(['process_payout', 'complete_payout', 'retry', 'initiate_payout', 'submit_payout', 'failed'])('rejects disabled legacy action %s', action => {
    expect(() => requireDisabledRelease(action)).toThrow(/disabled/);
  });
  it('rejects unknown actions', () => expect(() => requireDisabledRelease('invented')).toThrow(/Unknown/));
  it('previews recorded minor units and masked recipient without claiming eligibility', async () => {
    vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue({ trip_id: 'trip_a', name: 'Test departure', status: 'completed', host_profile_id: 'partner_a', host_profile: { status: 'approved', display_name: 'Test Partner' } } as any);
    vi.spyOn(prisma.payout, 'findFirst').mockResolvedValue({ payout_id: 'payout_a', bank_account_id: 'bank_a', gross_amount: 100001n, commission_amount: 5000n, net_payout_amount: 95001n, status: 'eligible', updated_at: new Date() } as any);
    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue({ account_id: 'bank_a', bank_name: 'TEST BANK', bank_account_number: '26291800001191', verification_status: 'verified' } as any);
    const result = await Controls.preview('trip_a');
    expect(result.snapshot).toMatchObject({ net_paise: '95001', reconciled: false });
    expect(result.bank).toMatchObject({ last4: '1191' });
    expect(JSON.stringify(result)).not.toContain('26291800001191');
    expect(result.can_release).toBe(false);
    expect(result.provider_hold_applied).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('admin settlement API authorization and bypass guards', () => {
  async function appFor(role?: string) {
    const app = Fastify();
    if (role) app.addHook('preHandler', async req => { req.user = { ...admin, role } as any; });
    await app.register(adminFinanceRoutes);
    return app;
  }
  it.each([undefined, 'USER', 'HOST'])('blocks unauthorised role %s on reads and mutations', async role => {
    const app = await appFor(role);
    try {
      for (const [method, url, payload] of [
        ['GET', '/finance/settlement-controls', undefined],
        ['GET', '/finance/cashfree-status?vendor_id=test_vendor', undefined],
        ['PUT', '/finance/settlement-controls', settings],
        ['GET', '/finance/settlements/trip_a/preview', undefined],
        ['PUT', '/finance/settlement-holds/TRIP/trip_a', { revision: 0, active: true, reason: 'Hold request' }],
      ] as const) {
        const result = await app.inject({ method, url, payload });
        expect(result.statusCode).toBe(role ? 403 : 401);
      }
      expect(writes).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it('prevents generic settings updates from bypassing revision/audit validation', async () => {
    const app = await appFor('ADMIN');
    try {
      const result = await app.inject({ method: 'PUT', url: '/settings', payload: { settings: [{ key: 'cashfree_settlement_policy', value: '{}' }] } });
      expect(result.statusCode).toBe(400);
      expect(writes).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it('denies payout execution before any booking lookup', async () => {
    const spy = vi.spyOn(prisma.trip, 'findUnique');
    const app = await appFor('ADMIN');
    try {
      const result = await app.inject({ method: 'POST', url: '/finance/settlements/trip_a/action', payload: { action: 'complete_payout', reference_id: 'FAKE_UTR' } });
      expect(result.statusCode).toBe(409);
      expect(spy).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
