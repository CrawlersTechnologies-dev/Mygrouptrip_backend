import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { AgencyProfileService } from '../src/modules/agency/agency-profile.service.js';
import { HostsService } from '../src/modules/hosts/hosts.service.js';
import { PayoutService } from '../src/modules/hosts/payout.service.js';
import { maskDraftBankDetails, serverBankDetails, withoutClientBankDetails } from '../src/utils/bank.js';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/utils/jwt.js';

const FULL_NUMBER = '123456789012';
const verifiedDraft = {
  display_name: 'Partner',
  bank_account_number: FULL_NUMBER,
  ifsc_code: 'HDFC0001234',
  bank_name: 'HDFC Bank',
  account_holder_name: 'Partner Legal',
  bank_verification_status: 'verified',
};

function expectNoFullNumber(value: unknown) {
  expect(JSON.stringify(value)).not.toContain(FULL_NUMBER);
}

describe('bank account numbers never reach the browser', () => {
  afterEach(() => vi.restoreAllMocks());

  it('masks every account-number key in a draft and keeps the last four digits', () => {
    const masked = maskDraftBankDetails({ ...verifiedDraft, bankAccountNumber: FULL_NUMBER, confirm_account_number: FULL_NUMBER });
    expectNoFullNumber(masked);
    expect(masked.bank_account_number).toBe('•••• •••• 9012');
    expect(masked.ifsc_code).toBe('HDFC0001234');
    expect(masked.display_name).toBe('Partner');
  });

  it('drops bank details a client tries to write and keeps the server-written ones', () => {
    expect(withoutClientBankDetails({ display_name: 'X', bank_account_number: '999', ifsc_code: 'SBIN0000001', upi_id: 'x@upi' }))
      .toEqual({ display_name: 'X' });
    expect(serverBankDetails({ display_name: 'X', ...verifiedDraft })).toEqual({
      bank_account_number: FULL_NUMBER,
      ifsc_code: 'HDFC0001234',
      bank_name: 'HDFC Bank',
      account_holder_name: 'Partner Legal',
      bank_verification_status: 'verified',
    });
  });

  it('GET /agency/me returns the draft with the account number masked', async () => {
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
      host_id: 'host_1',
      user_id: 'owner_1',
      status: 'approved',
      professional_type: 'TOUR_OPERATOR',
      draft_data: verifiedDraft,
      bank_accounts: [],
      user: { user_id: 'owner_1', name: 'Partner', email: 'partner@example.invalid' },
    } as any);

    const profile = await AgencyProfileService.getMyAgencyProfile('owner_1');
    expectNoFullNumber(profile);
    expect((profile as any).draft_data.bank_account_number).toBe('•••• •••• 9012');
  });

  it('a partner draft cannot write bank details that payouts fall back to', async () => {
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
      host_id: 'host_1', user_id: 'owner_1', status: 'draft', draft_data: verifiedDraft, bank_accounts: [],
      user: { user_id: 'owner_1', name: 'Partner', email: 'partner@example.invalid' },
    } as any);
    const update = vi.spyOn(prisma.hostProfile, 'update').mockResolvedValue({} as any);

    await AgencyProfileService.saveAgencyDraft('owner_1', {
      draft_data: { bank_account_number: '999999999999', ifsc_code: 'SBIN0000001', city_note: 'kept' },
    } as any).catch(() => undefined);

    const written = update.mock.calls.map(([args]) => (args as any).data?.draft_data).filter(Boolean);
    expect(written.length).toBeGreaterThan(0);
    for (const draft of written) {
      expect(draft.bank_account_number).toBe(FULL_NUMBER);
      expect(draft.ifsc_code).toBe('HDFC0001234');
      expect(draft.city_note).toBe('kept');
    }
  });

  it('host profile and host draft responses are masked, and client bank details are not stored', async () => {
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({ host_id: 'h', user_id: 'u', draft_data: verifiedDraft } as any);
    const upsert = vi.spyOn(prisma.hostProfile, 'upsert').mockImplementation((async ({ update }: any) => ({ host_id: 'h', user_id: 'u', draft_data: update.draft_data })) as any);

    expectNoFullNumber(await HostsService.getProfile('u'));

    const saved = await HostsService.saveDraft({ step_completed: 2, bank_account_number: '999999999999' }, 'u');
    expectNoFullNumber(saved);
    const stored = (upsert.mock.calls[0][0] as any).update.draft_data;
    expect(stored.bank_account_number).toBe(FULL_NUMBER);
    expect(stored.step_completed).toBe(2);

    expectNoFullNumber(await HostsService.submitOnboarding({ bank_account_number: '999999999999' }, 'u'));
  });

  it('over HTTP, /api/agency/me, /api/host/profile and /api/host/dashboard never contain the full number', async () => {
    const account = { account_id: 'acc_1', user_id: 'owner_1', host_id: 'host_1', bank_account_number: FULL_NUMBER, ifsc_code: 'HDFC0001234', is_primary: true };
    const hostProfile = {
      host_id: 'host_1',
      user_id: 'owner_1',
      status: 'approved',
      professional_type: 'TOUR_OPERATOR',
      draft_data: verifiedDraft,
      bank_accounts: [account],
      members: [],
      user: { user_id: 'owner_1', name: 'Partner', email: 'partner@example.invalid' },
    };
    vi.spyOn(prisma.userSession, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: 'owner_1', email: 'partner@example.invalid', name: 'Partner', role: 'host', account_status: 'ACTIVE',
      created_at: new Date(), profile_completed_at: new Date(), host_profile: hostProfile, business_memberships: [],
    } as any);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(hostProfile as any);
    vi.spyOn(prisma.hostBankAccount, 'findMany').mockResolvedValue([account] as any);
    vi.spyOn(prisma.communityEvent, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.eventBooking, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.eventBooking, 'groupBy').mockResolvedValue([] as any);

    const app = await buildApp();
    try {
      const headers = { authorization: `Bearer ${signAccessToken('owner_1', 'partner@example.invalid')}` };
      for (const url of ['/api/agency/me', '/api/host/profile', '/api/host/dashboard']) {
        const res = await app.inject({ method: 'GET', url, headers });
        expect(res.statusCode, url).toBe(200);
        expect(res.body, url).not.toContain(FULL_NUMBER);
        expect(res.body, url).toContain('9012');
      }
    } finally {
      await app.close();
    }
  });

  it('GET /host/dashboard masks bank accounts, the primary account and the profile draft', async () => {
    const account = { account_id: 'acc_1', user_id: 'u', bank_account_number: FULL_NUMBER, ifsc_code: 'HDFC0001234', is_primary: true };
    vi.spyOn(prisma.communityEvent, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.eventBooking, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.eventBooking, 'groupBy').mockResolvedValue([] as any);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({ host_id: 'h', user_id: 'u', status: 'approved', draft_data: verifiedDraft, bank_accounts: [account] } as any);
    vi.spyOn(prisma.hostBankAccount, 'findMany').mockResolvedValue([account] as any);

    const dashboard = await PayoutService.getDashboardAnalytics('u');
    expectNoFullNumber(dashboard);
    expect(dashboard.bank_account?.account_number_last4).toBe('9012');
    expect(dashboard.bank_accounts).toHaveLength(1);
  });
});
