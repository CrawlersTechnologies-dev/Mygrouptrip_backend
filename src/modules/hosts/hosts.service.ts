import { KycService } from './kyc.service.js';
import { BankService, sanitizeBankAccount } from './bank.service.js';
import { PayoutService } from './payout.service.js';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma.client.js';
import { maskDraftBankDetails, serverBankDetails, withoutClientBankDetails } from '../../utils/bank.js';

function forBrowser<T extends { draft_data?: unknown } | null>(profile: T): T {
  if (!profile) return profile;
  const bankAccounts = (profile as { bank_accounts?: unknown }).bank_accounts;
  return {
    ...profile,
    draft_data: maskDraftBankDetails(profile.draft_data),
    ...(Array.isArray(bankAccounts) ? { bank_accounts: bankAccounts.map(sanitizeBankAccount) } : {}),
  };
}

async function replacementDraft(data: unknown, userId: string) {
  const existing = await prisma.hostProfile.findFirst({ where: { user_id: userId }, select: { draft_data: true } });
  return { ...withoutClientBankDetails(data), ...serverBankDetails(existing?.draft_data) } as Prisma.InputJsonObject;
}

export class HostsService {
  static async getProfile(userId: string) {
    return forBrowser(await prisma.hostProfile.findFirst({ where: { user_id: userId } }));
  }

  static async saveDraft(data: any, userId: string) {
    const draft = await replacementDraft(data, userId);
    return forBrowser(await prisma.hostProfile.upsert({
      where: { user_id: userId },
      create: { user_id: userId, draft_data: draft },
      update: { draft_data: draft },
    }));
  }

  static async submitOnboarding(data: any, userId: string) {
    const draft = await replacementDraft(data, userId);
    return forBrowser(await prisma.hostProfile.upsert({
      where: { user_id: userId },
      create: { user_id: userId, status: 'pending', draft_data: draft },
      update: { status: 'pending', draft_data: draft },
    }));
  }

  static async verifyPan(panNumber: string, userId: string) {
    return KycService.verifyPan(panNumber, userId);
  }

  static async getBankAccounts(userId: string) {
    return BankService.getAccounts(userId);
  }

  static async addBankAccount(data: any, userId: string) {
    return BankService.addAccount(data, userId);
  }

  static async updateBankAccount(accountId: string, data: any, userId: string) {
    return BankService.updateAccount(accountId, data, userId);
  }

  static async setPrimaryBankAccount(accountId: string, userId: string) {
    return BankService.setPrimary(accountId, userId);
  }

  static async verifyPennyDrop(accountId: string, userId: string) {
    return BankService.verifyPennyDrop(accountId, userId);
  }

  static async deleteBankAccount(accountId: string, userId: string) {
    return BankService.deleteAccount(accountId, userId);
  }

  static async getDashboardAnalytics(userId: string) {
    return PayoutService.getDashboardAnalytics(userId);
  }

  static async getSettlementDetails(eventId: string, userId: string) {
    return PayoutService.getSettlementDetails(eventId, userId);
  }
}
