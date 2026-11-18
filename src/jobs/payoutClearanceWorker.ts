import { PayoutClearanceService, ClearanceEvaluationResult } from '../modules/agency/payout-clearance.service.js';
import { logger } from '../utils/logger.js';

/**
 * Executes payout clearance evaluation for all pending agency and host payouts.
 * Off/Preview rollout: evaluates pending counts without changing eligibility or recipients.
 */
export async function runPayoutClearanceWorker(clearanceHours = 24): Promise<ClearanceEvaluationResult> {
  try {
    const result = await PayoutClearanceService.evaluatePayoutClearance(clearanceHours);
    if (result.promotedToEligibleCount > 0) {
      logger.info(
        `[payout-clearance-worker] Evaluated ${result.evaluatedCount} pending payouts. Promoted ${result.promotedToEligibleCount} to ELIGIBLE.`
      );
    }
    return result;
  } catch (err) {
    logger.error({ err }, '[payout-clearance-worker] Error running payout clearance evaluation');
    throw err;
  }
}

/**
 * Starts the read-only clearance scheduler every 1 hour (configurable).
 */
export function startPayoutClearanceScheduler(intervalMs = 60 * 60 * 1000, clearanceHours = 24): NodeJS.Timeout {
  logger.info('Starting Payout Clearance background scheduler...');
  // Initial run on boot
  runPayoutClearanceWorker(clearanceHours).catch((err) => {
    logger.error({ err }, 'Error during initial payout clearance evaluation');
  });

  const timer = setInterval(() => {
    runPayoutClearanceWorker(clearanceHours).catch((err) => {
      logger.error({ err }, 'Error during scheduled payout clearance evaluation');
    });
  }, intervalMs);
  timer.unref();
  return timer;
}
