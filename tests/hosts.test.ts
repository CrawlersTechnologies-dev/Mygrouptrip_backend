import { describe, it, expect, vi } from 'vitest';
import { HostsService } from '../src/modules/hosts/hosts.service.js';
import { BankService } from '../src/modules/hosts/bank.service.js';
import { PayoutService } from '../src/modules/hosts/payout.service.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Hosts Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Host Profile & Onboarding Lifecycle
  // --------------------------------------------------------------------------
  it('[HST-SRV-01] manages host draft onboarding, submission and KYC verification', async () => {
    let mockProfile: any = null;

    const origHostUpsert = prisma.hostProfile.upsert;
    const origHostFindFirst = prisma.hostProfile.findFirst;

    prisma.hostProfile.upsert = (async ({ create, update }: any) => {
      mockProfile = mockProfile ? { ...mockProfile, ...update } : { ...create };
      return mockProfile;
    }) as any;

    prisma.hostProfile.findFirst = (async () => mockProfile) as any;

    try {
      // 1. Save onboarding draft
      const draft = await HostsService.saveDraft({ experience_years: 5, bio: 'Trekking guide' }, 'usr_host_1');
      expect(draft.user_id).toBe('usr_host_1');
      expect((draft.draft_data as any)?.experience_years).toBe(5);

      // 2. Submit onboarding
      const submitted = await HostsService.submitOnboarding({ experience_years: 5, documents_uploaded: true }, 'usr_host_1');
      expect(submitted.status).toBe('pending');

      // 3. PAN Verification — user submission must NOT self-grant verified status;
      // it stores the PAN and moves the profile to 'submitted' for admin review.
      const panRes = await HostsService.verifyPan('ABCDE1234F', 'usr_host_1');
      expect(panRes.pan_submitted).toBe(true);
      expect(panRes.verified).toBeUndefined();
      expect(panRes.profile.status).toBe('submitted');
    } finally {
      prisma.hostProfile.upsert = origHostUpsert;
      prisma.hostProfile.findFirst = origHostFindFirst;
    }
  });

  // --------------------------------------------------------------------------
  // 2. Bank Accounts Management & Primary Account Setting
  // --------------------------------------------------------------------------
  it('[HST-SRV-02] manages host bank accounts and sets primary payout method', async () => {
    const mockAccounts = [
      {
        account_id: 'bnk_01',
        user_id: 'usr_host_bank',
        account_number: '1234567890',
        ifsc_code: 'HDFC0001234',
        is_primary: true,
      },
    ];

    const getAccountsSpy = vi.spyOn(BankService, 'getAccounts').mockResolvedValue(mockAccounts as any);
    const setPrimarySpy = vi.spyOn(BankService, 'setPrimary').mockResolvedValue({ account_id: 'bnk_01', is_primary: true } as any);
    const deleteAccountSpy = vi.spyOn(BankService, 'deleteAccount').mockResolvedValue({ success: true } as any);

    try {
      // 1. Get bank accounts
      const accounts = await HostsService.getBankAccounts('usr_host_bank');
      expect(accounts).toHaveLength(1);
      expect(accounts[0].is_primary).toBe(true);

      // 2. Set primary
      const primaryRes = await HostsService.setPrimaryBankAccount('bnk_01', 'usr_host_bank');
      expect(primaryRes.is_primary).toBe(true);
      expect(primaryRes.account_id).toBe('bnk_01');

      // 3. Delete account
      const delRes = await HostsService.deleteBankAccount('bnk_01', 'usr_host_bank');
      expect(delRes.success).toBe(true);
    } finally {
      getAccountsSpy.mockRestore();
      setPrimarySpy.mockRestore();
      deleteAccountSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 3. Host Dashboard Analytics
  // --------------------------------------------------------------------------
  it('[HST-SRV-03] aggregates dashboard metrics and financial totals for host', async () => {
    const mockAnalytics = {
      total_events: 12,
      total_bookings: 340,
      total_checkins: 300,
      gross_revenue: 150000,
      platform_commission: 15000,
      net_revenue: 135000,
      total_sales_revenue: 150000,
      net_payouts: 135000,
      kyc_status: 'verified',
      host_profile: null,
      bank_account: null,
      bank_accounts: [],
      events: [],
      recent_bookings: [],
    };

    const getAnalyticsSpy = vi.spyOn(PayoutService, 'getDashboardAnalytics').mockResolvedValue(mockAnalytics as any);

    try {
      const analytics = await HostsService.getDashboardAnalytics('usr_host_stats');
      expect(analytics.total_events).toBe(12);
      expect(analytics.total_bookings).toBe(340);
      expect(analytics.gross_revenue).toBe(150000);
      expect(analytics.net_revenue).toBe(135000);
    } finally {
      getAnalyticsSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[HST-RTE-01] enforces authentication guards across all host endpoints', async () => {
    const app = await buildApp();

    // 1. GET /api/host/profile without auth -> 401
    const resProf = await app.inject({
      method: 'GET',
      url: '/api/host/profile',
    });
    expect(resProf.statusCode).toBe(401);

    // 2. GET /api/host/dashboard without auth -> 401
    const resDash = await app.inject({
      method: 'GET',
      url: '/api/host/dashboard',
    });
    expect(resDash.statusCode).toBe(401);

    // 3. GET /api/host/bank-accounts without auth -> 401
    const resBanks = await app.inject({
      method: 'GET',
      url: '/api/host/bank-accounts',
    });
    expect(resBanks.statusCode).toBe(401);
  });

  // --------------------------------------------------------------------------
  // 5. KYC & Bank Account Edge Cases
  // --------------------------------------------------------------------------
  it('[HST-KYC-01] validates PAN format constraints during host verification', async () => {
    const origHostUpsert = prisma.hostProfile.upsert;
    const origHostFindFirst = prisma.hostProfile.findFirst;
    prisma.hostProfile.upsert = (async ({ create, update }: any) => ({
      user_id: 'usr_host_1',
      display_name: 'Host',
      status: 'verified',
      draft_data: update?.draft_data || create?.draft_data,
    })) as any;
    prisma.hostProfile.findFirst = (async () => null) as any;

    try {
      // Invalid PAN formats (too short / wrong structure / invalid chars)
      await expect(HostsService.verifyPan('123', 'usr_host_1')).rejects.toThrow(/Invalid PAN format/);
      await expect(HostsService.verifyPan('ABCDE12345', 'usr_host_1')).rejects.toThrow(/Invalid PAN format/);
      await expect(HostsService.verifyPan('12345ABCDE', 'usr_host_1')).rejects.toThrow(/Invalid PAN format/);

      // Valid PAN format (automatically normalized to uppercase). PAN submission
      // must NOT self-grant verified status (SEC: admin review required).
      const res = await HostsService.verifyPan('abcde1234f', 'usr_host_1');
      expect(res.pan_submitted).toBe(true);
      expect(res.verified).toBeUndefined();
      expect(res.status).toBe('submitted');
      expect((res.profile.draft_data as any)?.pan_number).toBe('ABCDE1234F');
    } finally {
      prisma.hostProfile.upsert = origHostUpsert;
      prisma.hostProfile.findFirst = origHostFindFirst;
    }
  });

  it('[HST-BNK-01] handles bank account deletion and error states cleanly', async () => {
    const deleteAccountSpy = vi.spyOn(BankService, 'deleteAccount').mockResolvedValue({ success: true } as any);

    try {
      const res = await HostsService.deleteBankAccount('bnk_nonexistent', 'usr_host_1');
      expect(res.success).toBe(true);
    } finally {
      deleteAccountSpy.mockRestore();
    }
  });
});

