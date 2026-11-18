import type { FastifyInstance, FastifyRequest } from 'fastify';
import { assertBusinessHasNoTradingHistory } from '../../../services/businessDeletionGuard.js';
import { prisma } from '../../../shared/database/prisma.client.js';
import { httpError } from '../../../utils/httpError.js';
import { requireAdminUser } from '../admin.middleware.js';
import { parseKycReview } from '../kyc-review.schema.js';
import { assertReviewTransition } from '../../agency/kyc-rules.js';
import { HOST_STATUSES, normalizeRole } from '../../../utils/roles.js';
import { PROFESSIONAL_TYPES } from '../../../shared/constants/index.js';

export async function adminKycRoutes(app: FastifyInstance): Promise<void> {
  // Host Applications & KYC Review Queue
  app.get('/hosts', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { status?: string };
    let statusFilter = q.status && normalizeRole(q.status) !== 'ALL' ? normalizeRole(q.status) : undefined;
    if (statusFilter === HOST_STATUSES.VERIFIED) statusFilter = HOST_STATUSES.APPROVED;
    if (statusFilter === 'FAILED') statusFilter = HOST_STATUSES.REJECTED;

    const hostList = await prisma.hostProfile.findMany({
      where: {
        OR: [
          { professional_type: null },
          { NOT: { professional_type: { equals: PROFESSIONAL_TYPES.TOUR_OPERATOR, mode: 'insensitive' } } },
        ],
        ...(statusFilter ? { status: { equals: statusFilter, mode: 'insensitive' } } : {}),
      },
      include: {
        kyc: true,
        bank_accounts: {
          where: { is_deleted: false },
          orderBy: [{ is_primary: 'desc' }, { created_at: 'desc' }],
        },
        documents: true,
        review_history: {
          orderBy: { created_at: 'desc' },
          take: 5,
        },
        user: {
          select: {
            user_id: true,
            name: true,
            email: true,
            picture: true,
            created_at: true,
          },
        },
      },
      orderBy: { submitted_at: 'desc' },
    });

    return hostList;
  });

  app.post('/hosts/:hostId/review', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { hostId } = request.params as { hostId: string };
    const { action, rejection_reason } = parseKycReview(request.body);
    if (action === 'block' || action === 'unblock') throw httpError(400, 'Use the account suspension control to block or unblock this host.');

    const profile = await prisma.hostProfile.findFirst({
      where: { OR: [{ host_id: hostId }, { user_id: hostId }] },
    });

    if (!profile) throw httpError(404, 'Host submission not found');
    assertReviewTransition(profile.status, action); // K3

    let profileStatus = 'pending';
    if (action === 'approve') {
      profileStatus = 'approved';

      await prisma.hostDocument.updateMany({
        where: { host_id: profile.host_id },
        data: { status: 'verified' },
      });

      // KYC review cannot substitute for Cashfree bank verification.

      await prisma.hostKyc.updateMany({
        where: { host_id: profile.host_id },
        data: { pan_status: 'verified', verified_at: new Date() },
      });
    } else if (action === 'reject') {
      profileStatus = 'rejected';

      if (!rejection_reason || !rejection_reason.trim()) {
        throw httpError(400, 'Rejection reason is required when rejecting a host application');
      }

      await prisma.hostDocument.updateMany({
        where: { host_id: profile.host_id },
        data: { status: 'rejected' },
      });
    } else if (action === 'request_changes') {
      profileStatus = 'draft';
    }

    await prisma.hostProfile.update({
      where: { host_id: profile.host_id },
      data: {
        status: profileStatus,
        rejection_reason: rejection_reason || null,
        approved_at: action === 'approve' ? new Date() : null,
      },
    });

    await prisma.hostReviewHistory.create({
      data: {
        host_id: profile.host_id,
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: action,
        rejection_reason: rejection_reason || null,
      },
    });

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: `HOST_KYC_${action.toUpperCase()}`,
        target_type: 'HOST',
        target_id: profile.user_id,
        details: `Decision: ${action}. Reason: ${rejection_reason || 'None'}`,
      },
    });

    return { ok: true, status: profileStatus };
  });

  app.post('/hosts/:hostId/delete', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { hostId } = request.params as { hostId: string };
    const profile = await prisma.hostProfile.findFirst({
      where: { OR: [{ host_id: hostId }, { user_id: hostId }] },
    });

    if (!profile) throw httpError(404, 'Host submission not found');

    // B17: never delete a business with bookings or payouts; do it atomically.
    await assertBusinessHasNoTradingHistory(profile.host_id, profile.user_id);

    await prisma.$transaction(async (tx) => {
      await tx.businessMember.deleteMany({ where: { host_id: profile.host_id } });
      await tx.hostDocument.deleteMany({ where: { host_id: profile.host_id } });
      await tx.hostBankAccount.deleteMany({ where: { host_id: profile.host_id } });
      await tx.hostKyc.deleteMany({ where: { host_id: profile.host_id } });
      await tx.hostProfile.delete({ where: { host_id: profile.host_id } });

      await tx.adminAuditLog.create({
        data: {
          admin_id: admin.user_id,
          admin_name: admin.name,
          action: 'HOST_ACCOUNT_DELETED',
          target_type: 'HOST',
          target_id: profile.user_id,
          details: 'Event Host account deleted by Admin. User role reset to USER.',
        },
      });
    });

    return { ok: true, message: 'Host account deleted successfully. User role reset to USER.' };
  });
}
