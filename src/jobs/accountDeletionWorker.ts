import { prisma } from '../shared/database/prisma.client.js';
import { logger } from '../utils/logger.js';
import { anonymizeUserAccount } from '../services/accountAnonymization.js';

/**
 * Idempotent 30-day Account Deletion & Safe Anonymization Worker
 * Finds users in PENDING_DELETION state whose deletion_scheduled_at <= now()
 * Anonymizes PII while preserving financial, booking, and ticket integrity.
 */
export async function runAccountDeletionWorker(): Promise<{ processedCount: number }> {
  const now = new Date();
  const expiredUsers = await prisma.user.findMany({
    where: {
      account_status: 'PENDING_DELETION',
      deletion_scheduled_at: { lte: now },
    },
    select: { user_id: true, email: true },
  });

  if (expiredUsers.length === 0) {
    return { processedCount: 0 };
  }

  logger.info(`Found ${expiredUsers.length} accounts scheduled for permanent anonymization & deletion.`);
  let processedCount = 0;

  for (const u of expiredUsers) {
    try {
      await prisma.$transaction(async (tx) => {
        // Re-verify current status inside transaction for idempotency
        const currentUser = await tx.user.findUnique({ where: { user_id: u.user_id } });
        if (!currentUser || currentUser.account_status !== 'PENDING_DELETION') {
          return;
        }

        // Shared with admin deletion so both paths anonymise identically.
        await anonymizeUserAccount(tx, currentUser, { now, completedBy: 'system_worker' });
      });

      processedCount++;
      logger.info(`Successfully anonymized & processed deletion for user_id: ${u.user_id}`);
    } catch (err) {
      logger.error({ err, userId: u.user_id }, 'Failed to anonymize account during deletion worker run');
    }
  }

  return { processedCount };
}

/**
 * Starts periodic background scheduler running every 1 hour
 */
export function startAccountDeletionScheduler(intervalMs = 60 * 60 * 1000): NodeJS.Timeout {
  logger.info('Starting 30-day Account Deletion background scheduler...');
  // Initial run on boot
  runAccountDeletionWorker().catch((err) => {
    logger.error({ err }, 'Error running initial account deletion worker');
  });

  const timer = setInterval(() => {
    runAccountDeletionWorker().catch((err) => {
      logger.error({ err }, 'Error running scheduled account deletion worker');
    });
  }, intervalMs);
  timer.unref();
  return timer;
}
