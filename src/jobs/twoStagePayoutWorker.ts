import { env } from '../config/env.js';
import { prisma } from '../shared/database/prisma.client.js';
import { payoutsConfigured, payoutsEnvironment } from '../integrations/cashfree/payouts/client.js';
import { SettlementControlsService } from '../modules/agency/settlement-controls.service.js';
import { TwoStagePayoutService } from '../modules/agency/two-stage-payout.service.js';
import { SETTLEMENT_MODES, PAYOUT_STATES as S } from '../utils/roles.js';
import { logger } from '../utils/logger.js';

type WorkerRun = { started_at: string; finished_at: string | null; preview_only: boolean; checked: number; reconciled: number; errors: number };
let running = false;
let lastRun: WorkerRun | null = null;
export const payoutWorkerStatus = () => ({ running, interval_minutes: 15, last_run: lastRun ? { ...lastRun } : null });

export async function runTwoStagePayoutWorker(previewOnly = false) {
  if (running) return { already_running: true };
  running = true;
  const result: WorkerRun = { started_at: new Date().toISOString(), finished_at: null, preview_only: previewOnly, checked: 0, reconciled: 0, errors: 0 };
  lastRun = result;
  try {
  if (env.CASHFREE_PAYOUTS_SCHEMA_READY !== 'true') return;
  // Pending transfer reconciliation remains enabled during a global pause.
  if (payoutsConfigured()) {
    // Keyset pagination visits every submitted reference, even when older requests fail.
    let after: string | undefined;
    do {
      const submitted = await prisma.departurePayoutStage.findMany({ where: { status: S.PROCESSING, plan: { environment: payoutsEnvironment() }, ...(after ? { stage_id: { gt: after } } : {}) }, take: 100, orderBy: { stage_id: 'asc' } });
      if (!submitted.length) break;
      for (const stage of submitted) {
        try { await TwoStagePayoutService.reconcile(stage.stage_id); result.reconciled++; }
        catch { result.errors++; logger.warn({ stageId: stage.stage_id }, 'Cashfree payout remains uncertain; no resubmission performed'); }
      }
      after = submitted[submitted.length - 1].stage_id;
    } while (after);
  }
  const policy = await SettlementControlsService.policy();
  if (!previewOnly && ![SETTLEMENT_MODES.PREVIEW, SETTLEMENT_MODES.AUTOMATIC].includes(policy.mode as any)) return;
  const execute = !previewOnly && policy.automatic_releases_enabled;
  let cursor: string | undefined;
  do {
    const departures = await prisma.departure.findMany({ where: { booked_seats: { gt: 0 } }, select: { departure_id: true }, take: 100, orderBy: { departure_id: 'asc' }, ...(cursor ? { cursor: { departure_id: cursor }, skip: 1 } : {}) });
    if (!departures.length) break;
    for (const dep of departures) {
      try {
        await TwoStagePayoutService.prepare(dep.departure_id);
        result.checked++;
        const plan = await prisma.departurePayoutPlan.findUniqueOrThrow({ where: { departure_id: dep.departure_id }, include: { stages: true } });
        for (const stage of plan.stages) if (execute && stage.status === S.ELIGIBLE) await TwoStagePayoutService.dispatch(stage.stage_id);
      } catch { result.errors++; logger.warn({ departureId: dep.departure_id }, 'Departure payout blocked; finance review may be required'); }
    }
    cursor = departures[departures.length - 1].departure_id;
  } while (cursor);
  } catch (error) { result.errors++; throw error; } finally { result.finished_at = new Date().toISOString(); running = false; }
  return result;
}
export function startTwoStagePayoutWorker(intervalMs = 15 * 60 * 1000) {
  const run = () => { runTwoStagePayoutWorker().catch(() => logger.error('Two-stage payout worker failed; no uncertain transfer will be blindly retried')); };
  run(); const timer = setInterval(run, intervalMs); timer.unref(); return timer;
}
