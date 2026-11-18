import { prisma } from '../../shared/database/prisma.client.js';
import { PaymentsService } from '../payments/payments.service.js';
import { httpError } from '../../utils/httpError.js';
import { env } from '../../config/env.js';
import { recipientHash } from '../agency/payout-math.js';
import { BANK_REVIEW_STATUSES, normalizeRole } from '../../utils/roles.js';
import { issueBankReceipt, readBankReceipt, bankReceiptAccountId } from '../../integrations/cashfree/secure-id/bank-receipt.js';

import { maskAccountNumber, deriveBankNameFromIfsc } from '../../utils/bank.js';
export { maskAccountNumber, deriveBankNameFromIfsc };

function branchFromVerification(rawResponse: unknown, ifsc: string): string | undefined {
  const raw = rawResponse as { ifsc_details?: { branch?: unknown; ifsc?: unknown } } | undefined;
  const details = raw?.ifsc_details;
  return typeof details?.branch === 'string' &&
    (!details.ifsc || String(details.ifsc).toUpperCase() === ifsc.toUpperCase())
    ? details.branch.trim().slice(0, 250) || undefined : undefined;
}

export interface SanitizedBankAccount {
  account_id: string;
  host_id: string;
  user_id: string;
  bank_name: string;
  branch: string | null;
  account_holder_name: string;
  phone?: string | null;
  ifsc_code: string;
  upi_id: string | null;
  is_primary: boolean;
  verification_status: string;
  rejection_reason: string | null;
  created_at: Date;
  updated_at: Date;
  verified_at: Date | null;
  masked_account_number: string;
  account_number_last4: string;
  bank_account_number: string;
}

export function sanitizeBankAccount(acc: any): SanitizedBankAccount {
  const rawNumber = acc?.bank_account_number || acc?.account_number || '';
  const last4 = rawNumber ? String(rawNumber).slice(-4) : '';
  const masked = maskAccountNumber(rawNumber);
  const phone = acc?.phone || acc?.host?.contact_phone || acc?.host?.user?.phone || null;

  return {
    account_id: acc?.account_id || '',
    host_id: acc?.host_id || '',
    user_id: acc?.user_id || '',
    bank_name: acc?.bank_name || '',
    branch: acc?.branch_name || null,
    account_holder_name: acc?.account_holder_name || '',
    phone,
    ifsc_code: acc?.ifsc_code || '',
    upi_id: acc?.upi_id || null,
    is_primary: Boolean(acc?.is_primary),
    verification_status: (acc?.verification_status || 'pending').toLowerCase(),
    rejection_reason: acc?.rejection_reason || null,
    created_at: acc?.created_at || new Date(),
    updated_at: acc?.updated_at || new Date(),
    verified_at: acc?.verified_at || null,
    masked_account_number: masked,
    account_number_last4: last4,
    bank_account_number: masked, // Masked representation for UI security
  };
}

export class BankService {
  /**
   * Get all active bank accounts for a business entity (Max 3), sorted with primary first.
   */
  static async getAccounts(businessIdOrUserId: string, actorUserId?: string) {
    const whereClause = actorUserId
      ? { host_id: businessIdOrUserId, is_deleted: false }
      : { OR: [{ host_id: businessIdOrUserId }, { user_id: businessIdOrUserId }], is_deleted: false };

    const accounts = await prisma.hostBankAccount.findMany({
      where: whereClause,
      include: {
        host: {
          select: {
            contact_phone: true,
            user: {
              select: {
                phone: true,
              },
            },
          },
        },
      },
      orderBy: [
        { is_primary: 'desc' },
        { created_at: 'desc' },
      ],
    });

    return accounts.map(sanitizeBankAccount);
  }

  /** Explicit finance-only reveal. List/profile responses remain masked. */
  static async revealAccountNumber(hostId: string, accountId: string, actorId: string) {
    const { BusinessTeamService } = await import('../business/business-team.service.js');
    await BusinessTeamService.assertPermission(hostId, actorId, 'FINANCE_MANAGE');
    const account = await prisma.hostBankAccount.findFirst({
      where: { account_id: accountId, host_id: hostId, is_deleted: false },
      select: { bank_account_number: true },
    });
    if (!account) throw httpError(404, 'Bank account not found for this business. Please refresh your accounts.');
    return { account_id: accountId, bank_account_number: account.bank_account_number };
  }

  /**
   * Add a new bank account to the business entity (Enforces MAX 3 active accounts per business).
   */
  static async addAccount(data: any, businessIdOrUserId: string, actorUserId?: string) {
    if (data?.is_verified || data?.verified || normalizeRole(data?.verification_status) === BANK_REVIEW_STATUSES.VERIFIED) {
      throw httpError(400, 'Server verification is required. Please verify and review your bank details before saving.');
    }
    if (data?.verification_token) {
      return this.saveReviewedAccount(data, businessIdOrUserId, actorUserId);
    }
    const actorId = actorUserId || businessIdOrUserId;
    let targetBusinessId = businessIdOrUserId;

    // Resolve host profile to get legal/business name as fallback holder name ONLY if not manually provided
    let profile: any = null;
    if (!data.account_holder_name && !data.accountHolder) {
      try {
        profile = await prisma.hostProfile.findFirst({
          where: {
            OR: [{ host_id: targetBusinessId }, { user_id: targetBusinessId }],
          },
        });
      } catch {
        // Resilient fallback when offline or in mocked environments
      }
    }

    if (!actorUserId && !profile && !data.account_holder_name && !data.accountHolder) {
      try {
        const upserted = await prisma.hostProfile.upsert({
          where: { user_id: businessIdOrUserId },
          create: { user_id: businessIdOrUserId, display_name: (data.account_holder_name || '').trim() },
          update: {},
        });
        targetBusinessId = upserted.host_id;
      } catch {
        // Resilient fallback
      }
    } else if (profile) {
      targetBusinessId = profile.host_id;
    }

    const existingCount = await prisma.hostBankAccount.count({
      where: { host_id: targetBusinessId, is_deleted: false },
    });

    if (existingCount >= 3) {
      throw httpError(400, 'Maximum of 3 bank accounts allowed. Please remove an existing account first.');
    }

    const defaultHolderName = (
      profile?.legal_business_name ||
      profile?.display_name ||
      'Pending Verification'
    ).trim();

    const holderName = (
      data.account_holder_name ||
      data.accountHolder ||
      data.name ||
      data.beneficiaryName ||
      defaultHolderName
    ).trim();
    const rawNumber = String(
      data.bank_account_number ||
      data.account_number ||
      data.accountNumber ||
      data.bank_account ||
      data.bankAccount ||
      ''
    ).replace(/\D/g, '');
    const ifsc = String(
      data.ifsc_code ||
      data.ifscCode ||
      data.ifsc ||
      ''
    ).trim().toUpperCase();
    const defaultBankName = deriveBankNameFromIfsc(ifsc);
    const bankName = (data.bank_name || data.bankName || defaultBankName).trim();

    if (!/^\d{8,34}$/.test(rawNumber)) {
      throw httpError(400, 'Valid bank account number (min 8 digits) is required.');
    }

    if (!ifsc || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw httpError(400, 'Valid 11-character IFSC code is required (e.g. HDFC0001234).');
    }

    // Duplicate account prevention: check if this account number already exists for this business entity
    const duplicate = await prisma.hostBankAccount.findFirst({
      where: {
        host_id: targetBusinessId,
        bank_account_number: rawNumber,
        is_deleted: false,
      },
    });
    // Legacy callers can submit pending details, but cannot grant verification.
    const isVerifiedSubmission = false;

    if (duplicate && duplicate.bank_account_number === rawNumber) {
      if (duplicate.verification_status === 'verified') {
        throw httpError(409, 'This bank account is already verified and linked to your business entity.');
      }
      // Re-use existing unverified account to prevent duplicate rows when verification is retried
      const updated = await prisma.hostBankAccount.update({
        where: { account_id: duplicate.account_id },
        data: {
          ifsc_code: ifsc,
          bank_name: bankName,
          account_holder_name: holderName,
          verification_status: isVerifiedSubmission ? 'verified' : 'pending',
          verified_at: isVerifiedSubmission ? new Date() : null,
          rejection_reason: null,
          is_primary: isVerifiedSubmission && existingCount <= 1 ? true : duplicate.is_primary,
        },
      });

      if (updated.is_primary) {
        try {
          const profile = await prisma.hostProfile.findUnique({ where: { host_id: targetBusinessId } });
          if (profile) {
            const draft = (profile.draft_data as any) || {};
            await prisma.hostProfile.update({
              where: { host_id: targetBusinessId },
              data: {
                draft_data: {
                  ...draft,
                  bank_name: updated.bank_name,
                  bank_account_number: updated.bank_account_number,
                  ifsc_code: updated.ifsc_code,
                  account_holder_name: updated.account_holder_name,
                  upi_id: updated.upi_id,
                  bank_verification_status: 'verified',
                },
              },
            });
          }
        } catch {
          // ignore draft update failure
        }
      }

      return sanitizeBankAccount(updated);
    }

    const isFirstAccount = existingCount === 0;
    const shouldBePrimary = isFirstAccount && isVerifiedSubmission;

    const newAccount = await prisma.hostBankAccount.create({
      data: {
        host_id: targetBusinessId,
        user_id: actorId, // Actor who registered the bank account
        bank_name: bankName,
        bank_account_number: rawNumber,
        ifsc_code: ifsc,
        account_holder_name: holderName,
        upi_id: data.upi_id || null,
        is_primary: shouldBePrimary,
        verification_status: isVerifiedSubmission ? 'verified' : 'pending',
        verified_at: isVerifiedSubmission ? new Date() : null,
      },
    });

    const phoneToSave = String(data.phone || data.mobile || data.phoneNumber || '').replace(/\D/g, '');

    try {
      const profile = await prisma.hostProfile.findUnique({ where: { host_id: targetBusinessId } });
      if (profile) {
        const draft = (profile.draft_data as any) || {};
        const updatePayload: any = {
          draft_data: {
            ...draft,
            bank_name: newAccount.bank_name,
            bank_account_number: newAccount.bank_account_number,
            ifsc_code: newAccount.ifsc_code,
            account_holder_name: newAccount.account_holder_name,
            phone: phoneToSave || draft.phone || '',
            upi_id: newAccount.upi_id,
            bank_verification_status: isVerifiedSubmission ? 'verified' : draft.bank_verification_status,
          },
        };
        if (phoneToSave && !profile.contact_phone) {
          updatePayload.contact_phone = phoneToSave;
        }
        await prisma.hostProfile.update({
          where: { host_id: targetBusinessId },
          data: updatePayload,
        });
      }
    } catch {
      // ignore draft update failure
    }

    return {
      ...sanitizeBankAccount(newAccount),
      phone: phoneToSave || null,
    };
  }

  private static async resolveReviewHost(target: string, actor?: string) {
    const profile = await prisma.hostProfile.findFirst({
      where: actor ? { host_id: target } : { user_id: target },
      select: { host_id: true },
    });
    if (!profile) throw httpError(404, 'Business profile not found. Please complete partner onboarding first.');
    return profile.host_id;
  }

  private static async saveReviewedAccount(data: any, target: string, actor?: string) {
    if (data.details_confirmed !== true) throw httpError(400, 'Please review and confirm the returned bank details before saving.');
    const account = String(data.bank_account_number || '').trim();
    const ifsc = String(data.ifsc_code || '').trim().toUpperCase();
    if (!/^\d{8,34}$/.test(account)) {
      throw httpError(400, 'Please enter a valid bank account number and verify again.');
    }
    const hostId = await this.resolveReviewHost(target, actor);
    const proof = readBankReceipt(data.verification_token, hostId, actor || target, account, ifsc);
    const accountId = bankReceiptAccountId(proof);
    const saved = await prisma.$transaction(async (tx) => {
      // Serializes reviewed saves for this host, including the account limit and primary choice.
      await tx.$queryRaw`SELECT host_id FROM host_profiles WHERE host_id = ${hostId} FOR UPDATE`;
      if (await tx.hostBankAccount.findUnique({ where: { account_id: accountId } })) {
        throw httpError(409, 'These bank details were already saved. Please refresh your accounts.');
      }
      const accounts = await tx.hostBankAccount.findMany({ where: { host_id: hostId, is_deleted: false } });
      if (accounts.length >= 3) throw httpError(400, 'Maximum of 3 bank accounts allowed. Please remove an existing account first.');
      if (accounts.some((item) => item.bank_account_number === account)) {
        throw httpError(409, 'This bank account is already linked. Please use its verification action or remove it before adding again.');
      }
      // Recheck expiry after waiting for the row lock.
      readBankReceipt(data.verification_token, hostId, actor || target, account, ifsc);
      return tx.hostBankAccount.create({ data: {
        account_id: accountId, host_id: hostId, user_id: actor || target,
        bank_account_number: account, ifsc_code: proof.ifsc,
        account_holder_name: proof.holder, bank_name: proof.bank, branch_name: proof.branch || null,
        verification_status: BANK_REVIEW_STATUSES.VERIFIED.toLowerCase(), verified_at: new Date(),
        verified_environment: proof.environment, verification_provider_ref: proof.reference,
        verification_fingerprint: recipientHash({ bank_account_number: account, ifsc_code: proof.ifsc, account_holder_name: proof.holder }),
        is_primary: !accounts.some((item) => item.is_primary),
      } });
    });
    return sanitizeBankAccount(saved);
  }

  /**
   * Pre-verifies bank account number and IFSC without creating a bank account.
   * Returns verified details (registered account holder name, bank name, etc.)
   * so the user can review and explicitly confirm before saving to the DB.
   */
  static async preVerifyAccountDetails(data: any, businessIdOrUserId: string, actorUserId?: string) {
    const actorId = actorUserId || businessIdOrUserId;
    const rawNumber = String(
      data?.bank_account_number ||
      data?.account_number ||
      data?.accountNumber ||
      data?.bank_account ||
      data?.bankAccount ||
      ''
    ).replace(/\D/g, '');

    const ifsc = String(
      data?.ifsc_code ||
      data?.ifscCode ||
      data?.ifsc ||
      ''
    ).trim().toUpperCase();

    if (!/^\d{8,34}$/.test(rawNumber)) {
      throw httpError(400, 'Valid bank account number (min 8 digits) is required.');
    }

    if (!ifsc || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw httpError(400, 'Valid 11-character IFSC code is required (e.g. HDFC0001234, IDFB0080153).');
    }

    const providedName = String(
      data?.account_holder_name ||
      data?.accountHolderName ||
      data?.name ||
      data?.beneficiaryName ||
      ''
    ).trim();

    const providedPhone = String(
      data?.phone ||
      data?.phoneNumber ||
      data?.mobile ||
      ''
    ).replace(/\D/g, '');

    // Call payment provider verification (dynamic: BANK_VERIFICATION_PROVIDER or fallback)
    const verificationProvider = 'cashfree';

    const result = await PaymentsService.validateBankAccount({
      accountNumber: rawNumber,
      ifsc: ifsc,
      name: providedName || '',
      phone: providedPhone.length === 10 ? providedPhone : undefined,
      userId: actorId,
    }, verificationProvider);

    if (normalizeRole(result.status) === BANK_REVIEW_STATUSES.VERIFIED) {
      const verifiedBeneficiaryName = result.registeredName?.trim();
      if (!verifiedBeneficiaryName || !result.providerRef) {
        throw httpError(502, 'The bank returned incomplete verification details or no account name. Please try verification again.');
      }
      const verifiedBankName = result.bankName || deriveBankNameFromIfsc(ifsc);
      const verifiedBranch = branchFromVerification(result.rawResponse, ifsc);
      const hostId = await this.resolveReviewHost(businessIdOrUserId, actorUserId);
      const receipt = issueBankReceipt({ hostId, actorId, account: rawNumber, ifsc,
        holder: verifiedBeneficiaryName, bank: verifiedBankName, branch: verifiedBranch, reference: result.providerRef });

      return {
        success: true,
        status: BANK_REVIEW_STATUSES.VERIFIED,
        verification_token: receipt.token,
        verification_expires_at: new Date(receipt.expiresAt).toISOString(),
        registeredName: verifiedBeneficiaryName,
        accountHolderName: verifiedBeneficiaryName,
        beneficiaryName: verifiedBeneficiaryName,
        bankName: verifiedBankName,
        branch: verifiedBranch || null,
        maskedAccountNumber: maskAccountNumber(rawNumber),
        ifsc: ifsc,
        phone: providedPhone || null,
        referenceId: result.providerRef || (result as any).referenceId || null,
        message: 'Bank details fetched. Please review and confirm before saving.',
      };
    }

    // Account verification failed or was rejected by issuing bank
    const reason = result.rejectionReason || 'The bank could not verify this account. Please check your account number and IFSC code.';
    throw httpError(400, reason);
  }

  /**
   * Verify an IFSC code and return detailed bank and branch information.
   */
  static async verifyIfsc(ifsc: string) {
    const { CashfreeSecureIdClient } = await import('../../integrations/cashfree/secure-id/client.js');
    const client = new CashfreeSecureIdClient();
    return client.verifyIfsc(ifsc);
  }

  /**
   * Update / Edit bank account details for a business entity (resets verification to pending).
   */
  static async updateAccount(accountId: string, data: any, businessIdOrUserId: string, actorUserId?: string) {
    const existing = await prisma.hostBankAccount.findFirst({
      where: {
        account_id: accountId,
        OR: [{ host_id: businessIdOrUserId }, { user_id: businessIdOrUserId }],
        is_deleted: false,
      },
    });

    if (!existing) {
      throw httpError(404, 'Bank account not found or access denied.');
    }

    const holderName = data.account_holder_name !== undefined
      ? String(data.account_holder_name).trim()
      : existing.account_holder_name;

    const rawNumber = data.bank_account_number !== undefined
      ? String(data.bank_account_number).replace(/\D/g, '')
      : existing.bank_account_number;

    const ifsc = data.ifsc_code
      ? String(data.ifsc_code).trim().toUpperCase()
      : existing.ifsc_code;

    const bankName = data.bank_name !== undefined
      ? String(data.bank_name).trim()
      : existing.bank_name;

    if (ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw httpError(400, 'Valid 11-character IFSC code is required.');
    }

    const updated = await prisma.hostBankAccount.update({
      where: { account_id: accountId },
      data: {
        account_holder_name: holderName,
        bank_account_number: rawNumber,
        ifsc_code: ifsc,
        bank_name: bankName,
        branch_name: null,
        upi_id: data.upi_id !== undefined ? data.upi_id : existing.upi_id,
        verification_status: 'pending',
        verified_at: null,
        rejection_reason: null,
        is_primary: false, // Reset primary if details were changed and need re-verification
        verified_environment: null,
        verification_provider_ref: null,
        verification_fingerprint: null,
      },
    });

    return sanitizeBankAccount(updated);
  }

  /**
   * Verify bank account via Cashfree Bank Account Verification Sync API (Penny Drop / BAV).
   */
  static async verifyPennyDrop(accountId: string, businessIdOrUserId: string, actorUserId?: string, overrideData?: any) {
    const actorId = actorUserId || businessIdOrUserId;
    const existing = await prisma.hostBankAccount.findFirst({
      where: {
        account_id: accountId,
        OR: [{ host_id: businessIdOrUserId }, { user_id: businessIdOrUserId }],
        is_deleted: false,
      },
    });

    if (!existing) {
      throw httpError(404, 'Bank account not found or access denied.');
    }

    // Duplicate verification prevention: already verified accounts do not need re-verification
    if ((existing.verification_status || '').toLowerCase() === 'verified') {
      return sanitizeBankAccount(existing);
    }

    // Resolve registered partner business profile for name comparison
    const businessId = existing.host_id || businessIdOrUserId;
    const profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [{ host_id: businessId }, { user_id: businessId }],
      },
      include: { user: true },
    });

    // If existing account_holder_name is generic/pending, pass registered legal profile name or empty
    const verificationName = (
      overrideData?.name ||
      (existing.account_holder_name && existing.account_holder_name !== 'Pending Verification'
        ? existing.account_holder_name
        : profile?.legal_business_name || profile?.display_name || '')
    ).trim();

    const verificationPhone = (
      overrideData?.phone ||
      profile?.contact_phone ||
      (profile as any)?.user?.phone_number ||
      ''
    ).trim();

    // Call verification service (dynamic provider: BANK_VERIFICATION_PROVIDER or fallback)
    const verificationProvider = 'cashfree';

    const result = await PaymentsService.validateBankAccount({
      accountNumber: existing.bank_account_number,
      ifsc: existing.ifsc_code,
      name: verificationName || '',
      phone: verificationPhone.length >= 10 ? verificationPhone.slice(-10) : undefined,
      userId: actorId,
      accountId,
    }, verificationProvider);

    if (result.status === 'verified') {
      const verifiedBeneficiaryName = result.registeredName || existing.account_holder_name || '';
      const verifiedBankName = result.bankName || deriveBankNameFromIfsc(existing.ifsc_code);

      // Compare verified beneficiary name with registered partner identity if a specific name was provided
      const hasComparableName = Boolean(verificationName && verificationName !== 'Pending Verification');
      const isExplicitMismatch =
        hasComparableName &&
        (result.nameMatchResult === 'NO_MATCH' ||
          (result.nameMatchScore !== undefined && result.nameMatchScore < 30));

      if (isExplicitMismatch) {
        const mismatchReason = `Beneficiary name mismatch: Bank returned "${result.registeredName}", registered as "${verificationName}".`;
        await prisma.hostBankAccount.update({
          where: { account_id: accountId },
          data: {
            verification_status: 'rejected',
            verified_at: null,
            rejection_reason: mismatchReason,
            is_primary: false,
          },
        });
        throw httpError(400, mismatchReason);
      }

      // Update bank account to verified with verified bank name AND verified account holder name from bank verification
      const verified = await prisma.hostBankAccount.update({
        where: { account_id: accountId },
        data: {
          verification_status: 'verified',
          verified_at: new Date(),
          rejection_reason: null,
          ...(result.registeredName ? { account_holder_name: result.registeredName } : {}),
          verified_environment: result.registeredName && result.providerRef ? (process.env.CASHFREE_VERIFICATION_ENVIRONMENT || env.CASHFREE_VERIFICATION_ENVIRONMENT || 'SANDBOX').toUpperCase() : null,
          verification_provider_ref: result.registeredName && result.providerRef ? result.providerRef : null,
          verification_fingerprint: result.registeredName && result.providerRef ? recipientHash({ bank_account_number: existing.bank_account_number, ifsc_code: existing.ifsc_code, account_holder_name: result.registeredName }) : null,
          ...(verifiedBankName ? { bank_name: verifiedBankName } : {}),
          branch_name: branchFromVerification(result.rawResponse, existing.ifsc_code) || null,
        },
      });

      // Record verification audit history in HostProfile draft_data
      if (profile) {
        try {
          const draft = (profile.draft_data as any) || {};
          const audit = draft.bank_verification_audit || {};
          audit[accountId] = {
            provider: verificationProvider,
            providerRef: result.providerRef,
            utr: result.utr,
            nameAtBank: result.registeredName,
            nameMatchResult: result.nameMatchResult,
            nameMatchScore: result.nameMatchScore,
            bankName: result.bankName,
            verifiedAt: new Date().toISOString(),
          };
          await prisma.hostProfile.update({
            where: { host_id: profile.host_id },
            data: {
              draft_data: {
                ...draft,
                bank_verification_audit: audit,
              },
            },
          });
        } catch {
          // Non-blocking draft audit log update
        }
      }

      return sanitizeBankAccount(verified);
    } else {
      const failReason = result.rejectionReason || `Bank account verification failed with ${verificationProvider}.`;
      await prisma.hostBankAccount.update({
        where: { account_id: accountId },
        data: {
          verification_status: 'rejected',
          verified_at: null,
          rejection_reason: failReason,
          is_primary: false,
        },
      });
      throw httpError(400, failReason);
    }
  }

  /**
   * Set an account as Primary for a business entity (Atomic transaction, requires status === 'verified').
   */
  static async setPrimary(accountId: string, businessIdOrUserId: string, actorUserId?: string) {
    const target = await prisma.hostBankAccount.findFirst({
      where: {
        account_id: accountId,
        OR: [{ host_id: businessIdOrUserId }, { user_id: businessIdOrUserId }],
        is_deleted: false,
      },
    });

    if (!target) {
      throw httpError(404, 'Bank account not found or access denied.');
    }

    if ((target.verification_status || '').toLowerCase() !== 'verified') {
      throw httpError(400, 'Only verified bank accounts can be selected as the Primary payout account.');
    }

    const businessId = target.host_id;

    // Atomic transaction: unset old primary for business, set new primary
    const [, updatedPrimary] = await prisma.$transaction([
      prisma.hostBankAccount.updateMany({
        where: { host_id: businessId },
        data: { is_primary: false },
      }),
      prisma.hostBankAccount.update({
        where: { account_id: accountId },
        data: { is_primary: true },
      }),
    ]);

    // Synchronize to HostProfile draft_data for backward compatibility
    try {
      const profile = await prisma.hostProfile.findUnique({ where: { host_id: businessId } });
      if (profile) {
        const draft = (profile.draft_data as any) || {};
        await prisma.hostProfile.update({
          where: { host_id: businessId },
          data: {
            draft_data: {
              ...draft,
              bank_name: updatedPrimary.bank_name,
              bank_account_number: updatedPrimary.bank_account_number,
              ifsc_code: updatedPrimary.ifsc_code,
              account_holder_name: updatedPrimary.account_holder_name,
              upi_id: updatedPrimary.upi_id,
              bank_verification_status: 'verified',
            },
          },
        });
      }
    } catch {
      // ignore draft update failure in test mocks
    }

    return sanitizeBankAccount(updatedPrimary);
  }

  /**
   * Delete bank account (Soft Delete to preserve historical audit trail & payout references).
   */
  static async deleteAccount(accountId: string, businessIdOrUserId: string, actorUserId?: string) {
    const target = await prisma.hostBankAccount.findFirst({
      where: {
        account_id: accountId,
        OR: [{ host_id: businessIdOrUserId }, { user_id: businessIdOrUserId }],
        is_deleted: false,
      },
    });

    if (!target) {
      throw httpError(404, 'Bank account not found or access denied.');
    }

    await prisma.hostBankAccount.update({
      where: { account_id: accountId },
      data: {
        is_deleted: true,
        deleted_at: new Date(),
        is_primary: false,
      },
    });

    return { success: true, message: 'Bank account removed successfully.' };
  }
}
