import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BankService, deriveBankNameFromIfsc } from '../src/modules/hosts/bank.service.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { CashfreePaymentProvider } from '../src/modules/payments/providers/cashfree.provider.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Cashfree Bank Account Verification & Management', () => {
  const mockHostId = 'host_cf_test_1';
  const mockUserId = 'user_cf_test_1';

  beforeEach(() => {
    process.env.BANK_VERIFICATION_PROVIDER = 'cashfree';
    process.env.CASHFREE_VERIFICATION_CLIENT_ID = process.env.CASHFREE_VERIFICATION_CLIENT_ID || 'test_cf_verif_id';
    process.env.CASHFREE_VERIFICATION_CLIENT_SECRET = process.env.CASHFREE_VERIFICATION_CLIENT_SECRET || 'test_cf_verif_secret';
    vi.restoreAllMocks();
  });

  // 1. deriveBankNameFromIfsc helper
  it('[CF-001] deriveBankNameFromIfsc maps standard IFSC prefixes to known banks', () => {
    expect(deriveBankNameFromIfsc('HDFC0001234')).toBe('HDFC Bank');
    expect(deriveBankNameFromIfsc('SBIN0008752')).toBe('State Bank of India');
    expect(deriveBankNameFromIfsc('ICIC0000009')).toBe('ICICI Bank');
    expect(deriveBankNameFromIfsc('UTIB0000001')).toBe('Axis Bank');
    expect(deriveBankNameFromIfsc('YESB0000262')).toBe('Yes Bank');
    expect(deriveBankNameFromIfsc('XYZB0000001')).toBe('Commercial Bank');
  });

  // 2. addAccount preserves custom bank_name or derives from IFSC
  it('[CF-002] addAccount saves specified bank_name or auto-derives from IFSC', async () => {
    vi.spyOn(prisma.hostBankAccount, 'count').mockResolvedValue(0);
    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(null);
    const createSpy = vi.spyOn(prisma.hostBankAccount, 'create').mockImplementation((async ({ data }: any) => ({
      account_id: 'acc_new_1',
      ...data,
      created_at: new Date(),
      updated_at: new Date(),
      verified_at: null,
      rejection_reason: null,
    })) as any);

    // Case A: Custom bank name provided
    const resA = await BankService.addAccount(
      {
        account_holder_name: 'Apex Travel LLP',
        bank_account_number: '123456789012',
        ifsc_code: 'HDFC0001234',
        bank_name: 'HDFC Bank Custom Branch',
      },
      mockHostId,
      mockUserId
    );
    expect(resA.bank_name).toBe('HDFC Bank Custom Branch');
    expect(resA.verification_status).toBe('pending');
    expect(resA.is_primary).toBe(false);

    // Case B: No bank name provided -> derived from IFSC
    const resB = await BankService.addAccount(
      {
        account_holder_name: 'Apex Travel LLP',
        bank_account_number: '123456789012',
        ifsc_code: 'YESB0000262',
      },
      mockHostId,
      mockUserId
    );
    expect(resB.bank_name).toBe('Yes Bank');
  });

  // 3. Enforces 3 accounts limit
  it('[CF-003] addAccount rejects when 3 active accounts already exist', async () => {
    vi.spyOn(prisma.hostBankAccount, 'count').mockResolvedValue(3);
    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(null);

    await expect(
      BankService.addAccount(
        {
          account_holder_name: 'Apex Travel LLP',
          bank_account_number: '123456789012',
          ifsc_code: 'HDFC0001234',
        },
        mockHostId,
        mockUserId
      )
    ).rejects.toThrow('Maximum of 3 bank accounts allowed. Please remove an existing account first.');
  });

  // 4. verifyPennyDrop success with Cashfree
  it('[CF-004] verifyPennyDrop verifies account via Cashfree, updates bank name, and saves audit trail', async () => {
    const mockAccount = {
      account_id: 'acc_101',
      host_id: mockHostId,
      user_id: mockUserId,
      bank_name: 'Commercial Bank',
      account_holder_name: 'Apex Travel LLP',
      bank_account_number: '026291800001191',
      ifsc_code: 'YESB0000262',
      upi_id: null,
      is_primary: false,
      verification_status: 'pending',
      rejection_reason: null,
      is_deleted: false,
    };

    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(mockAccount as any);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
      host_id: mockHostId,
      legal_business_name: 'Apex Travel LLP',
      display_name: 'Apex Travel',
      draft_data: {},
    } as any);

    vi.spyOn(PaymentsService, 'validateBankAccount').mockResolvedValue({
      status: 'verified',
      registeredName: 'APEX TRAVEL LLP',
      bankName: 'YES BANK',
      nameMatchResult: 'DIRECT_MATCH',
      nameMatchScore: 100,
      providerRef: 'CF_REF_999',
      utr: 'UTR123456789',
    });

    const updateAccountSpy = vi.spyOn(prisma.hostBankAccount, 'update').mockImplementation((async ({ data }: any) => ({
      ...mockAccount,
      ...data,
      created_at: new Date(),
      updated_at: new Date(),
    })) as any);

    const updateProfileSpy = vi.spyOn(prisma.hostProfile, 'update').mockResolvedValue({} as any);

    const res = await BankService.verifyPennyDrop('acc_101', mockHostId, mockUserId);

    expect(res.verification_status).toBe('verified');
    expect(updateAccountSpy).toHaveBeenCalledWith({
      where: { account_id: 'acc_101' },
      data: expect.objectContaining({
        verification_status: 'verified',
        bank_name: 'YES BANK',
        rejection_reason: null,
      }),
    });

    expect(updateProfileSpy).toHaveBeenCalledWith({
      where: { host_id: mockHostId },
      data: {
        draft_data: expect.objectContaining({
          bank_verification_audit: expect.objectContaining({
            acc_101: expect.objectContaining({
              provider: 'cashfree',
              providerRef: 'CF_REF_999',
              utr: 'UTR123456789',
              nameAtBank: 'APEX TRAVEL LLP',
              nameMatchResult: 'DIRECT_MATCH',
              nameMatchScore: 100,
              bankName: 'YES BANK',
            }),
          }),
        }),
      },
    });
  });

  // 5. verifyPennyDrop prevents duplicate verification
  it('[CF-005] verifyPennyDrop returns early if account is already verified', async () => {
    const mockVerifiedAccount = {
      account_id: 'acc_already_verified',
      host_id: mockHostId,
      user_id: mockUserId,
      bank_name: 'HDFC Bank',
      account_holder_name: 'Apex Travel LLP',
      bank_account_number: '123456789012',
      ifsc_code: 'HDFC0001234',
      upi_id: null,
      is_primary: true,
      verification_status: 'verified',
      rejection_reason: null,
      is_deleted: false,
    };

    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(mockVerifiedAccount as any);
    const validateSpy = vi.spyOn(PaymentsService, 'validateBankAccount');

    const res = await BankService.verifyPennyDrop('acc_already_verified', mockHostId, mockUserId);
    expect(res.verification_status).toBe('verified');
    expect(validateSpy).not.toHaveBeenCalled();
  });

  // 6. Name mismatch detection
  it('[CF-006] verifyPennyDrop rejects and marks account rejected when name mismatch occurs', async () => {
    const mockAccount = {
      account_id: 'acc_mismatch_1',
      host_id: mockHostId,
      user_id: mockUserId,
      bank_name: 'Commercial Bank',
      account_holder_name: 'Apex Travel LLP',
      bank_account_number: '123456789012',
      ifsc_code: 'HDFC0001234',
      upi_id: null,
      is_primary: false,
      verification_status: 'pending',
      rejection_reason: null,
      is_deleted: false,
    };

    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(mockAccount as any);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
      host_id: mockHostId,
      legal_business_name: 'Apex Travel LLP',
      display_name: 'Apex Travel',
      draft_data: {},
    } as any);

    vi.spyOn(PaymentsService, 'validateBankAccount').mockResolvedValue({
      status: 'verified',
      registeredName: 'COMPLETELY UNRELATED INDIVIDUAL',
      bankName: 'HDFC Bank',
      nameMatchResult: 'NO_MATCH',
      nameMatchScore: 10,
      providerRef: 'CF_REF_MISMATCH',
    });

    const updateSpy = vi.spyOn(prisma.hostBankAccount, 'update').mockResolvedValue({} as any);

    await expect(
      BankService.verifyPennyDrop('acc_mismatch_1', mockHostId, mockUserId)
    ).rejects.toThrow(/Beneficiary name mismatch/);

    expect(updateSpy).toHaveBeenCalledWith({
      where: { account_id: 'acc_mismatch_1' },
      data: expect.objectContaining({
        verification_status: 'rejected',
        is_primary: false,
      }),
    });
  });

  // 7. Cashfree provider failure / rejection
  it('[CF-007] verifyPennyDrop records rejection reason when Cashfree reports invalid account', async () => {
    const mockAccount = {
      account_id: 'acc_invalid_1',
      host_id: mockHostId,
      user_id: mockUserId,
      bank_name: 'Commercial Bank',
      account_holder_name: 'Apex Travel LLP',
      bank_account_number: '7766666585146',
      ifsc_code: 'YESB0000001',
      upi_id: null,
      is_primary: false,
      verification_status: 'pending',
      rejection_reason: null,
      is_deleted: false,
    };

    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(mockAccount as any);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(null);

    vi.spyOn(PaymentsService, 'validateBankAccount').mockResolvedValue({
      status: 'rejected',
      rejectionReason: 'Account validation failed: INVALID_BANK_ACCOUNT',
      providerRef: 'CF_REF_FAIL',
    });

    const updateSpy = vi.spyOn(prisma.hostBankAccount, 'update').mockResolvedValue({} as any);

    await expect(
      BankService.verifyPennyDrop('acc_invalid_1', mockHostId, mockUserId)
    ).rejects.toThrow('Account validation failed: INVALID_BANK_ACCOUNT');

    expect(updateSpy).toHaveBeenCalledWith({
      where: { account_id: 'acc_invalid_1' },
      data: expect.objectContaining({
        verification_status: 'rejected',
        rejection_reason: 'Account validation failed: INVALID_BANK_ACCOUNT',
      }),
    });
  });

  // 8. CashfreePaymentProvider unit testing with fetch mocking
  it('[CF-008] CashfreePaymentProvider handles HTTP success, failure, and timeout responses', async () => {
    const provider = new CashfreePaymentProvider();

    // Case A: Format validation rejects short account
    const resA = await provider.validateBankAccount({
      accountNumber: '1234',
      ifsc: 'YESB0000262',
      name: 'John Doe',
    });
    expect(resA.status).toBe('rejected');
    expect(resA.rejectionReason).toMatch(/at least 8 digits/);

    // Case B: Format validation rejects invalid IFSC
    const resB = await provider.validateBankAccount({
      accountNumber: '1234567890',
      ifsc: 'INVALID_IFSC',
      name: 'John Doe',
    });
    expect(resB.status).toBe('rejected');
    expect(resB.rejectionReason).toMatch(/Invalid IFSC code format/);

    // Case C: Real response mapping
    const origFetch = global.fetch;
    try {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          reference_id: 12345,
          name_at_bank: 'BHARATHTEST GKUMARUT',
          bank_name: 'YES BANK',
          name_match_result: 'DIRECT_MATCH',
          name_match_score: '100.00',
          account_status: 'VALID',
          account_status_code: 'ACCOUNT_IS_VALID',
          utr: 'UTR987654321',
        }),
      } as any);

      const resC = await provider.validateBankAccount({
        accountNumber: '026291800001191',
        ifsc: 'YESB0000262',
        name: 'BHARATHTEST GKUMARUT',
      });

      expect(resC.status).toBe('verified');
      expect(resC.registeredName).toBe('BHARATHTEST GKUMARUT');
      expect(resC.bankName).toBe('YES BANK');
      expect(resC.providerRef).toBe('12345');
      expect(resC.utr).toBe('UTR987654321');

      // Case D: IP whitelist error from Cashfree
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({
          type: 'authentication_error',
          code: 'ip_validation_failed',
          message: 'IP not whitelisted. Your current ip is 43.224.130.98.',
        }),
      } as any);

      await expect(
        provider.validateBankAccount({
          accountNumber: '026291800001191',
          ifsc: 'YESB0000262',
          name: 'BHARATHTEST GKUMARUT',
        })
      ).rejects.toThrow(/IP not whitelisted|Cashfree Secure ID could not verify/);
    } finally {
      global.fetch = origFetch;
    }
  });

  // 9. Primary account rules: only verified accounts can become primary
  it('[CF-009] setPrimary enforces status === verified, blocks pending or rejected', async () => {
    // Case A: Pending account
    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue({
      account_id: 'acc_pending_1',
      host_id: mockHostId,
      verification_status: 'pending',
      is_deleted: false,
    } as any);

    await expect(
      BankService.setPrimary('acc_pending_1', mockHostId, mockUserId)
    ).rejects.toThrow('Only verified bank accounts can be selected as the Primary payout account.');

    // Case B: Verified account succeeds atomically
    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue({
      account_id: 'acc_verified_1',
      host_id: mockHostId,
      verification_status: 'verified',
      is_deleted: false,
    } as any);

    vi.spyOn(prisma.hostBankAccount, 'updateMany').mockResolvedValue({ count: 1 } as any);
    vi.spyOn(prisma.hostBankAccount, 'update').mockResolvedValue({
      account_id: 'acc_verified_1',
      host_id: mockHostId,
      is_primary: true,
      verification_status: 'verified',
      bank_name: 'HDFC Bank',
    } as any);

    vi.spyOn(prisma, '$transaction').mockResolvedValue([
      { count: 1 },
      {
        account_id: 'acc_verified_1',
        host_id: mockHostId,
        is_primary: true,
        verification_status: 'verified',
        bank_name: 'HDFC Bank',
      },
    ] as any);

    vi.spyOn(prisma.hostProfile, 'findUnique').mockResolvedValue(null);

    const res = await BankService.setPrimary('acc_verified_1', mockHostId, mockUserId);
    expect(res.is_primary).toBe(true);
  });

  // 10. Account update resets verification status to pending and unsets primary
  it('[CF-010] updateAccount resets verification to pending and unsets is_primary', async () => {
    const mockExisting = {
      account_id: 'acc_edit_1',
      host_id: mockHostId,
      user_id: mockUserId,
      account_holder_name: 'Old Name',
      bank_account_number: '123456789012',
      ifsc_code: 'HDFC0001234',
      bank_name: 'HDFC Bank',
      upi_id: null,
      is_primary: true,
      verification_status: 'verified',
      is_deleted: false,
    };

    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(mockExisting as any);
    const updateSpy = vi.spyOn(prisma.hostBankAccount, 'update').mockImplementation((async ({ data }: any) => ({
      ...mockExisting,
      ...data,
      created_at: new Date(),
      updated_at: new Date(),
      verified_at: null,
      rejection_reason: null,
    })) as any);

    const res = await BankService.updateAccount(
      'acc_edit_1',
      { account_holder_name: 'Updated Business Name' },
      mockHostId,
      mockUserId
    );

    expect(updateSpy).toHaveBeenCalledWith({
      where: { account_id: 'acc_edit_1' },
      data: expect.objectContaining({
        account_holder_name: 'Updated Business Name',
        verification_status: 'pending',
        verified_at: null,
        is_primary: false,
      }),
    });
    expect(res.verification_status).toBe('pending');
    expect(res.is_primary).toBe(false);
  });

  // 11. Soft-delete bank account
  it('[CF-011] deleteAccount marks is_deleted = true and unsets is_primary', async () => {
    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue({
      account_id: 'acc_del_1',
      host_id: mockHostId,
      is_deleted: false,
    } as any);

    const updateSpy = vi.spyOn(prisma.hostBankAccount, 'update').mockResolvedValue({} as any);

    const res = await BankService.deleteAccount('acc_del_1', mockHostId, mockUserId);
    expect(res.success).toBe(true);
    expect(updateSpy).toHaveBeenCalledWith({
      where: { account_id: 'acc_del_1' },
      data: expect.objectContaining({
        is_deleted: true,
        is_primary: false,
      }),
    });
  });

  // 12. Auto-populates verified account holder name from Cashfree
  it('[CF-012] verifyPennyDrop automatically updates account_holder_name with verified name from Cashfree', async () => {
    const mockPendingAccount = {
      account_id: 'acc_pending_name_1',
      host_id: mockHostId,
      user_id: mockUserId,
      bank_name: 'Commercial Bank',
      account_holder_name: 'Pending Verification',
      bank_account_number: '123456789012',
      ifsc_code: 'HDFC0001234',
      upi_id: null,
      is_primary: false,
      verification_status: 'pending',
      rejection_reason: null,
      is_deleted: false,
    };

    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(mockPendingAccount as any);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
      host_id: mockHostId,
      legal_business_name: 'Apex Global Enterprises LLP',
      display_name: 'Apex Global',
      draft_data: {},
    } as any);

    vi.spyOn(PaymentsService, 'validateBankAccount').mockResolvedValue({
      status: 'verified',
      registeredName: 'APEX GLOBAL ENTERPRISES LLP',
      bankName: 'HDFC Bank',
      nameMatchResult: 'DIRECT_MATCH',
      nameMatchScore: 100,
      providerRef: 'CF_NAME_REF_1',
    });

    const updateSpy = vi.spyOn(prisma.hostBankAccount, 'update').mockImplementation((async ({ data }: any) => ({
      ...mockPendingAccount,
      ...data,
      created_at: new Date(),
      updated_at: new Date(),
    })) as any);

    const res = await BankService.verifyPennyDrop('acc_pending_name_1', mockHostId, mockUserId);

    expect(res.account_holder_name).toBe('APEX GLOBAL ENTERPRISES LLP');
    expect(updateSpy).toHaveBeenCalledWith({
      where: { account_id: 'acc_pending_name_1' },
      data: expect.objectContaining({
        account_holder_name: 'APEX GLOBAL ENTERPRISES LLP',
        bank_name: 'HDFC Bank',
        verification_status: 'verified',
      }),
    });
  });

  // 13. Does not fabricate account holder name if provider returns empty
  it('[CF-013] verifyPennyDrop preserves existing name without fabricating when provider does not return name', async () => {
    const mockAccount = {
      account_id: 'acc_no_name_1',
      host_id: mockHostId,
      user_id: mockUserId,
      bank_name: 'Commercial Bank',
      account_holder_name: 'Apex Travel LLP',
      bank_account_number: '123456789012',
      ifsc_code: 'HDFC0001234',
      upi_id: null,
      is_primary: false,
      verification_status: 'pending',
      rejection_reason: null,
      is_deleted: false,
    };

    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(mockAccount as any);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(null);

    vi.spyOn(PaymentsService, 'validateBankAccount').mockResolvedValue({
      status: 'verified',
      registeredName: undefined, // Provider did not return registered name
      bankName: 'HDFC Bank',
      providerRef: 'CF_REF_NO_NAME',
    });

    const updateSpy = vi.spyOn(prisma.hostBankAccount, 'update').mockImplementation((async ({ data }: any) => ({
      ...mockAccount,
      ...data,
      created_at: new Date(),
      updated_at: new Date(),
    })) as any);

    const res = await BankService.verifyPennyDrop('acc_no_name_1', mockHostId, mockUserId);

    // Name preserved exactly as originally entered without fabrication
    expect(res.account_holder_name).toBe('Apex Travel LLP');
    expect(updateSpy).toHaveBeenCalledWith({
      where: { account_id: 'acc_no_name_1' },
      data: expect.not.objectContaining({
        account_holder_name: expect.anything(),
      }),
    });
  });

  // 14. Duplicate account retry reuse vs verified duplicate prevention
  it('[CF-014] addAccount prevents duplicate verified accounts and reuses unverified account on retry', async () => {
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
      host_id: mockHostId,
      display_name: 'Apex Host',
    } as any);

    // Case A: Account already verified -> Throws 409
    vi.spyOn(prisma.hostBankAccount, 'count').mockResolvedValue(1);
    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue({
      account_id: 'acc_verified_dup',
      host_id: mockHostId,
      bank_account_number: '123456789012',
      verification_status: 'verified',
    } as any);

    await expect(
      BankService.addAccount(
        {
          bank_account_number: '123456789012',
          ifsc_code: 'HDFC0001234',
        },
        mockHostId,
        mockUserId
      )
    ).rejects.toThrow('This bank account is already verified and linked to your business entity.');

    // Case B: Account unverified -> Re-used on retry without creating duplicate record
    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue({
      account_id: 'acc_unverified_dup',
      host_id: mockHostId,
      bank_account_number: '123456789012',
      verification_status: 'rejected',
    } as any);

    const updateSpy = vi.spyOn(prisma.hostBankAccount, 'update').mockResolvedValue({
      account_id: 'acc_unverified_dup',
      host_id: mockHostId,
      bank_account_number: '123456789012',
      ifsc_code: 'HDFC0001234',
      bank_name: 'HDFC Bank',
      account_holder_name: 'Apex Host',
      verification_status: 'pending',
      is_primary: false,
    } as any);

    const resB = await BankService.addAccount(
      {
        bank_account_number: '123456789012',
        ifsc_code: 'HDFC0001234',
      },
      mockHostId,
      mockUserId
    );

    expect(resB.account_id).toBe('acc_unverified_dup');
    expect(resB.verification_status).toBe('pending');
    expect(updateSpy).toHaveBeenCalledWith({
      where: { account_id: 'acc_unverified_dup' },
      data: expect.objectContaining({
        verification_status: 'pending',
        rejection_reason: null,
      }),
    });
  });

  // 15. Account number masking never leaks full account number
  it('[CF-015] sanitizeBankAccount masks sensitive bank account numbers', async () => {
    vi.spyOn(prisma.hostBankAccount, 'findMany').mockResolvedValue([
      {
        account_id: 'acc_mask_1',
        host_id: mockHostId,
        user_id: mockUserId,
        bank_name: 'HDFC Bank',
        account_holder_name: 'Apex Travel LLP',
        bank_account_number: '98765432101234',
        ifsc_code: 'HDFC0001234',
        upi_id: null,
        is_primary: true,
        verification_status: 'verified',
        rejection_reason: null,
        created_at: new Date(),
        updated_at: new Date(),
        verified_at: new Date(),
        is_deleted: false,
      } as any,
    ]);

    const accounts = await BankService.getAccounts(mockHostId, mockUserId);
    expect(accounts[0].masked_account_number).toBe('•••• •••• 1234');
    expect(accounts[0].bank_account_number).toBe('•••• •••• 1234');
    expect(accounts[0].account_number_last4).toBe('1234');
  });
});
