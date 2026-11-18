import { describe, it, expect, vi } from 'vitest';
import { runAccountDeletionWorker } from '../src/jobs/accountDeletionWorker.js';
import { runPayoutClearanceWorker } from '../src/jobs/payoutClearanceWorker.js';
import { PayoutClearanceService } from '../src/modules/agency/payout-clearance.service.js';
import { getNotificationQueueStatus, getMainQueue } from '../src/shared/queue/queueMonitor.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Background Workers & Queue Jobs Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Account Deletion & Safe Anonymization Worker
  // --------------------------------------------------------------------------
  it('[JOB-DEL-01] anonymizes expired accounts scheduled for deletion while preserving financial history', async () => {
    const now = new Date();
    const expiredUsers = [
      { user_id: 'usr_to_delete_1', email: 'delete1@example.com' },
    ];

    let userUpdated: any = null;
    let deletionRequestUpdated: any = null;
    let wishlistDeletedFor: string | null = null;

    const origUserFindMany = prisma.user.findMany;
    const origTransaction = prisma.$transaction;

    prisma.user.findMany = (async () => expiredUsers) as any;

    prisma.$transaction = (async (callback: any) => {
      const txMock = {
        user: {
          findUnique: async () => ({
            user_id: 'usr_to_delete_1',
            name: 'Soon Deleted',
            account_status: 'PENDING_DELETION',
          }),
          update: async ({ data }: any) => {
            userUpdated = data;
            return { user_id: 'usr_to_delete_1', ...data };
          },
        },
        accountDeletionRequest: {
          updateMany: async ({ data }: any) => {
            deletionRequestUpdated = data;
            return { count: 1 };
          },
        },
        userSession: {
          deleteMany: async () => ({ count: 1 }),
        },
        passwordResetToken: {
          deleteMany: async () => ({ count: 0 }),
        },
        passwordResetOtp: {
          deleteMany: async () => ({ count: 0 }),
        },
        wishlistItem: {
          deleteMany: async ({ where }: any) => {
            wishlistDeletedFor = where.user_id;
            return { count: 2 };
          },
        },
      };
      return callback(txMock);
    }) as any;

    try {
      const result = await runAccountDeletionWorker();
      expect(result.processedCount).toBe(1);
      expect(wishlistDeletedFor).toBe('usr_to_delete_1');
      expect(userUpdated.account_status).toBe('DELETED');
      expect(userUpdated.email).toBe('deleted_usr_to_delete_1@deleted.mygrouptrip.local');
      expect(userUpdated.password_hash).toBeNull();
      expect(deletionRequestUpdated.status).toBe('completed');
    } finally {
      prisma.user.findMany = origUserFindMany;
      prisma.$transaction = origTransaction;
    }
  });

  // --------------------------------------------------------------------------
  // 2. Payout Clearance Evaluation Worker
  // --------------------------------------------------------------------------
  it('[JOB-PAY-01] executes payout clearance evaluation for eligible agency and host payouts', async () => {
    const mockResult = {
      evaluatedCount: 8,
      promotedToEligibleCount: 3,
      alreadyEligibleCount: 2,
      ineligibleCount: 3,
    };

    const clearanceSpy = vi.spyOn(PayoutClearanceService, 'evaluatePayoutClearance').mockResolvedValue(mockResult as any);

    try {
      const result = await runPayoutClearanceWorker(48);
      expect(result.evaluatedCount).toBe(8);
      expect(result.promotedToEligibleCount).toBe(3);
      expect(clearanceSpy).toHaveBeenCalledWith(48);
    } finally {
      clearanceSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 3. Queue Monitoring & Fallback Metrics
  // --------------------------------------------------------------------------
  it('[JOB-QUE-01] reports queue status metrics and falls back gracefully when Redis is inactive', async () => {
    // When mainQueue is null / inactive (in-memory execution fallback)
    const metrics = await getNotificationQueueStatus();

    expect(metrics.name).toBe('mygrouptrip-jobs');
    expect(metrics.waiting).toBe(0);
    expect(metrics.active).toBe(0);
    expect(metrics.completed).toBe(0);
    expect(metrics.failed).toBe(0);
  });
});
