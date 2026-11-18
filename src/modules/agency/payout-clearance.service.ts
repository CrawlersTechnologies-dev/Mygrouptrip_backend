import { prisma } from '../../shared/database/prisma.client.js';
import { PAYMENT_STATUSES } from '../../utils/roles.js';

export interface ClearanceEvaluationResult {
  evaluatedCount: number;
  promotedToEligibleCount: number;
  promotedPayoutIds: string[];
}

export class PayoutClearanceService {
  /** Read-only during Off/Preview rollout. Provider release and eligibility promotions stay disabled. */
  static async evaluatePayoutClearance(_clearanceHours = 24): Promise<ClearanceEvaluationResult> {
    const pending = await prisma.payout.findMany({
      where: { status: { in: [PAYMENT_STATUSES.PENDING, PAYMENT_STATUSES.PENDING.toLowerCase()] } },
      select: { payout_id: true },
    });
    return { evaluatedCount: pending.length, promotedToEligibleCount: 0, promotedPayoutIds: [] };
  }
}
