import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { authGuard, requireUser } from '../../middleware/auth.js';
import { requireAdminUser } from '../admin/admin.middleware.js';
import { httpError } from '../../utils/httpError.js';
import { hasFullAdminAccess } from '../../utils/roles.js';
import { TwoStagePayoutService as Payouts } from './two-stage-payout.service.js';
import { DepartureEvidenceService as Evidence } from './departure-evidence.service.js';
import { payoutWorkerStatus, runTwoStagePayoutWorker } from '../../jobs/twoStagePayoutWorker.js';
import { payoutsConfigured, payoutsEnvironment } from '../../integrations/cashfree/payouts/client.js';
import { logger } from '../../utils/logger.js';

const ready = () => { if (env.CASHFREE_PAYOUTS_SCHEMA_READY !== 'true') throw httpError(503, 'The reviewed two-stage payout migration has not been activated. Automatic transfers remain disabled.'); };
export async function twoStageAdminRoutes(app: FastifyInstance) {
  app.get('/finance/payout-automation', async request => {
    requireAdminUser(request);
    return { ...payoutWorkerStatus(), environment: payoutsEnvironment(), sandbox_only: env.CASHFREE_TEST_MODE_ONLY === 'true',
      schema_ready: env.CASHFREE_PAYOUTS_SCHEMA_READY === 'true', payouts_configured: payoutsConfigured() };
  });
  app.post('/finance/payout-automation/preview', async request => {
    const admin = requireAdminUser(request); ready();
    const parsed = z.object({ reason: z.string().trim().min(5).max(500) }).strict().safeParse(request.body);
    if (!parsed.success) throw httpError(400, 'Enter a reason of 5–500 characters for running preview checks.');
    if (payoutWorkerStatus().running) throw httpError(409, 'Payout checks are already running. Please wait for the result.');
    await prisma.adminAuditLog.create({ data: { admin_id: admin.user_id, action: 'RUN_PAYOUT_PREVIEW', target_type: 'SYSTEM', target_id: 'PAYOUT_AUTOMATION', details: parsed.data.reason } });
    void runTwoStagePayoutWorker(true).catch(() => logger.error('Admin payout preview failed. No transfers were requested by preview.'));
    return { accepted: true, preview_only: true };
  });
  app.get('/finance/departure-payouts', async request => {
    requireAdminUser(request); ready();
    const query = z.object({ search: z.string().trim().max(100).default(''), cursor: z.string().max(200).optional() }).safeParse(request.query);
    if (!query.success) throw httpError(400, 'Enter a shorter departure search or refresh the list.');
    const { search, cursor } = query.data;
    const departures = await prisma.departure.findMany({ where: { booked_seats: { gt: 0 }, ...(cursor ? { departure_id: { gt: cursor } } : {}),
      ...(search ? { OR: [{ departure_id: { contains: search, mode: 'insensitive' as const } }, { tour: { title: { contains: search, mode: 'insensitive' as const } } }] } : {}) },
      include: { tour: { select: { title: true, host_id: true } } }, orderBy: { departure_id: 'asc' }, take: 101 });
    return { items: departures.slice(0, 100).map(dep => ({ departure_id: dep.departure_id, title: dep.tour.title, start_date: dep.start_date, end_date: dep.end_date, status: dep.status })),
      next_cursor: departures.length > 100 ? departures[99].departure_id : null };
  });
  app.get('/finance/departure-payouts/:id', async request => {
    requireAdminUser(request); ready(); return Payouts.view((request.params as { id: string }).id);
  });
  app.post('/finance/departure-payouts/:id/evaluate', async request => {
    const admin = requireAdminUser(request); ready();
    const id = (request.params as { id: string }).id;
    await Payouts.prepare(id);
    await prisma.adminAuditLog.create({ data: { admin_id: admin.user_id, action: 'EVALUATE_DEPARTURE_PAYOUT', target_type: 'DEPARTURE', target_id: id, details: 'Prepared or refreshed two-stage obligations; no transfer executed by this endpoint.' } });
    return Payouts.view(id);
  });
  app.post('/finance/payout-stages/:id/approve', async request => {
    const admin = requireAdminUser(request); ready();
    const body = z.object({ snapshot_hash: z.string().regex(/^[a-f0-9]{64}$/), reason: z.string().trim().min(5).max(500) }).strict().safeParse(request.body);
    if (!body.success) throw httpError(400, 'Review the payout snapshot and enter an approval reason of at least 5 characters.');
    return Payouts.approve((request.params as { id: string }).id, body.data.snapshot_hash, admin.user_id, body.data.reason);
  });
  app.post('/finance/payout-stages/:id/pay-now', async request => {
    const admin = requireAdminUser(request); ready();
    if (!hasFullAdminAccess(admin)) throw httpError(403, 'Only an Admin or Super Admin can send a payout.');
    const body = z.object({ snapshot_hash: z.string().regex(/^[a-f0-9]{64}$/), reason: z.string().trim().min(5).max(500) }).strict().safeParse(request.body);
    if (!body.success) throw httpError(400, 'Review the payout amount and enter a reason of at least 5 characters.');
    return Payouts.releaseNow((request.params as { id: string }).id, body.data.snapshot_hash, admin.user_id, body.data.reason);
  });
  app.post('/finance/payout-stages/:id/reconcile', async request => {
    requireAdminUser(request); ready(); return Payouts.reconcile((request.params as { id: string }).id);
  });
  app.post('/finance/payout-stages/:id/recover', async request => {
    const admin = requireAdminUser(request); ready();
    const body = z.object({ transfer_id: z.string().regex(/^[A-Za-z0-9_]{1,40}$/), reason: z.string().trim().min(5).max(500) }).strict().safeParse(request.body);
    if (!body.success) throw httpError(400, 'Refresh the failed transfer and enter a recovery reason of 5–500 characters.');
    return Payouts.recover((request.params as { id: string }).id, body.data.transfer_id, admin.user_id, body.data.reason);
  });
  app.get('/finance/departure-evidence/:id', async request => {
    requireAdminUser(request); ready(); return Evidence.view((request.params as { id: string }).id);
  });
  app.put('/finance/departure-evidence/:id', async request => {
    const admin = requireAdminUser(request); ready(); return Evidence.review((request.params as { id: string }).id, request.body, admin.user_id);
  });
}
export async function departureEvidenceRoutes(app: FastifyInstance) {
  app.get('/tours/departures/:id/payout-evidence', { preHandler: authGuard }, async request => {
    const user = requireUser(request); ready(); const id = (request.params as { id: string }).id;
    await Evidence.access(id, user.user_id); return Evidence.view(id);
  });
  app.post('/tours/departures/:id/payout-evidence/photos', { preHandler: authGuard }, async request => {
    const user = requireUser(request); ready(); const id = (request.params as { id: string }).id;
    await Evidence.access(id, user.user_id);
    const file = await request.file({ limits: { fileSize: 8 * 1024 * 1024, files: 1 } });
    if (!file) throw httpError(400, 'Choose a departure evidence photo.');
    return Evidence.upload(id, user.user_id, await file.toBuffer());
  });
  app.put('/tours/departures/:id/payout-evidence', { preHandler: authGuard }, async request => {
    const user = requireUser(request); ready(); return Evidence.submit((request.params as { id: string }).id, user.user_id, request.body);
  });
  app.post('/payments/cashfree-payout-webhook', async request => {
    const raw = (request as unknown as { rawBody?: string }).rawBody;
    if (typeof raw !== 'string') throw httpError(400, 'The original webhook body is required.');
    return Payouts.webhook(raw, String(request.headers['x-webhook-signature'] || ''), String(request.headers['x-webhook-timestamp'] || ''));
  });
}
