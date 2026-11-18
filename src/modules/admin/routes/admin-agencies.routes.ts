import type { FastifyInstance, FastifyRequest } from 'fastify';
import { assertBusinessHasNoTradingHistory } from '../../../services/businessDeletionGuard.js';
import { prisma } from '../../../shared/database/prisma.client.js';
import { httpError } from '../../../utils/httpError.js';
import { PROFESSIONAL_TYPES } from '../../../shared/constants/index.js';
import { requireAdminUser } from '../admin.middleware.js';
import { AgencyEmailService } from '../../agency/agency-email.service.js';
import { clampCommissionRate, getPlatformCommissionRate } from '../../agency/agency-commission.js';
import { extractR2Key, getUrl, isConfigured, extractKeysFromValues, deleteObjects } from '../../../utils/storage.js';
import { logger } from '../../../utils/logger.js';
import { env } from '../../../config/env.js';
import { CashfreeEasySplitVendor } from '../../../integrations/cashfree/easy-split/vendor.js';
import { parseKycReview, BankReviewIn } from '../kyc-review.schema.js';
import { sanitizeBankAccount } from '../../hosts/bank.service.js';
import { BANK_REVIEW_STATUSES, USER_ROLES, HOST_STATUSES, normalizeRole } from '../../../utils/roles.js';
import { assertReviewTransition } from '../../agency/kyc-rules.js';

// Collects every object key still referenced by a host and deletes them from
// R2 (private KYC docs in `mgt-private` + public media) so deleting an agency
// account does not orphan sensitive personal data in storage.
async function purgeHostObjectStorage(profile: {
  kyc?: Record<string, any> | null;
  documents?: Array<Record<string, any>>;
  draft_data?: any;
}): Promise<void> {
  const keys = extractKeysFromValues([
    profile.kyc?.pan_card_url,
    profile.kyc?.identity_proof_url,
    profile.kyc?.gst_doc_url,
    profile.kyc?.business_doc_url,
    profile.kyc?.verification_photo_url,
    profile.kyc?.address_proof_url,
    ...(Array.isArray(profile.kyc?.verification_photos) ? profile.kyc.verification_photos : []),
    ...(profile.documents || []).map((d) => d.file_url),
    profile.draft_data?.pan_card_url,
    profile.draft_data?.gst_doc_url,
    profile.draft_data?.business_doc_url,
    profile.draft_data?.identity_proof_url,
    profile.draft_data?.verification_photo_url,
    profile.draft_data?.address_proof_url,
    ...(Array.isArray(profile.draft_data?.verification_photos) ? profile.draft_data.verification_photos : []),
  ]);
  if (keys.length > 0) {
    await deleteObjects(keys);
  }
}

export async function adminAgenciesRoutes(app: FastifyInstance): Promise<void> {
  // Travel Agency Applications & KYC Review Queue
  app.get('/agencies', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { status?: string };
    const rawFilter = q.status && q.status !== 'all' ? q.status.toLowerCase() : undefined;
    let statusCondition: any = undefined;

    if (rawFilter) {
      if (rawFilter === 'submitted' || rawFilter === 'pending_review' || rawFilter === 'under_review') {
        statusCondition = { in: ['submitted', 'under_review', 'pending'] };
      } else if (rawFilter === 'draft' || rawFilter === 'kyc_pending') {
        statusCondition = { in: ['draft', 'needs_changes', 'changes_requested', 'correction_required'] };
      } else if (rawFilter === 'approved' || rawFilter === 'verified') {
        statusCondition = { in: ['approved', 'verified', 'active'] };
      } else if (rawFilter === 'blocked' || rawFilter === 'suspended') {
        statusCondition = { in: ['blocked', 'suspended'] };
      } else if (rawFilter === 'rejected' || rawFilter === 'failed') {
        statusCondition = { in: ['rejected', 'failed', 'not_approved'] };
      } else {
        statusCondition = rawFilter;
      }
    }

    const agencyList = await prisma.hostProfile.findMany({
      where: {
        OR: [
          { professional_type: { in: ['TOUR_OPERATOR'] } },
          { host_type: 'business' },
        ],
        ...(statusCondition ? { status: statusCondition } : {}),
      },

      include: {
        kyc: true,
        bank_accounts: {
          where: { is_deleted: false },
          orderBy: [
            { is_primary: 'desc' },
            { created_at: 'desc' },
          ],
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
            phone: true,
            phone_verified_at: true,
            picture: true,
            created_at: true,
          },
        },
      },
      orderBy: [
        { updated_at: 'desc' },
        { created_at: 'desc' },
      ],
    });

    if (!isConfigured()) {
      return agencyList;
    }

    const resolvedAgencies = await Promise.all(
      agencyList.map(async (agency) => {
        try {
          if (agency.kyc) {
            const panKey = extractR2Key(agency.kyc.pan_card_url);
            if (panKey) {
              try { agency.kyc.pan_card_url = await getUrl(panKey, 900); } catch { /* best-effort: tolerate failure */ }
            }
            const gstKey = extractR2Key(agency.kyc.gst_doc_url);
            if (gstKey) {
              try { agency.kyc.gst_doc_url = await getUrl(gstKey, 900); } catch { /* best-effort: tolerate failure */ }
            }
            const bizKey = extractR2Key(agency.kyc.business_doc_url);
            if (bizKey) {
              try { agency.kyc.business_doc_url = await getUrl(bizKey, 900); } catch { /* best-effort: tolerate failure */ }
            }
          }
          if (agency.draft_data && typeof agency.draft_data === 'object') {
            const draft = agency.draft_data as Record<string, any>;
            if (draft.pan_card_url) {
              const panKey = extractR2Key(draft.pan_card_url);
              if (panKey) {
                try { draft.pan_card_url = await getUrl(panKey, 900); } catch { /* best-effort: tolerate failure */ }
              }
            }
            if (draft.gst_doc_url) {
              const gstKey = extractR2Key(draft.gst_doc_url);
              if (gstKey) {
                try { draft.gst_doc_url = await getUrl(gstKey, 900); } catch { /* best-effort: tolerate failure */ }
              }
            }
            if (draft.business_doc_url) {
              const bizKey = extractR2Key(draft.business_doc_url);
              if (bizKey) {
                try { draft.business_doc_url = await getUrl(bizKey, 900); } catch { /* best-effort: tolerate failure */ }
              }
            }
          }
        } catch { /* best-effort: tolerate failure */ }
        return agency;
      })
    );

    return resolvedAgencies;
  });

  app.post('/agencies/:agencyId/review', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { agencyId } = request.params as { agencyId: string };
    const { action, rejection_reason, correction_fields } = parseKycReview(request.body);

    const profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [{ host_id: agencyId }, { user_id: agencyId }],
        professional_type: PROFESSIONAL_TYPES.TOUR_OPERATOR,
      },
      include: {
        user: { select: { user_id: true, name: true, email: true } },
        kyc: true,
      },
    });

    if (!profile) throw httpError(404, 'Travel Agency application not found');

    // K3: only legal transitions (e.g. never approve a draft or silently re-enable a blocked account).
    assertReviewTransition(profile.status, action);
    if (action === 'approve' && (!profile.kyc?.pan_number || !profile.kyc?.pan_card_url)) {
      throw httpError(409, 'A PAN number and PAN card are required before this business can be approved.');
    }
    if (action === 'request_changes' && !correction_fields?.length) {
      throw httpError(400, 'Tick at least one field or document the partner must correct.');
    }

    const reason = rejection_reason?.trim() || null;
    let profileStatus: string;
    if (action === 'approve') profileStatus = 'approved';
    else if (action === 'reject') profileStatus = 'rejected';
    else if (action === 'block') profileStatus = 'blocked';
    else if (action === 'unblock') profileStatus = profile.approved_at ? 'approved' : 'draft';
    else profileStatus = HOST_STATUSES.NEEDS_CHANGES.toLowerCase(); // matches the admin "needs changes" filter

    // K11: every write of a decision happens in one transaction.
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT host_id FROM host_profiles WHERE host_id = ${profile.host_id} FOR UPDATE`;
      const current = await tx.hostProfile.findUnique({ where: { host_id: profile.host_id }, select: { status: true } });
      if (normalizeRole(current?.status) !== normalizeRole(profile.status)) {
        throw httpError(409, 'This application changed while you were reviewing it. Refresh and review again.');
      }

      if (action === 'approve') {
        // Only the documents on the current KYC record are accepted; anything stale is dropped.
        const currentFiles = [profile.kyc?.pan_card_url, profile.kyc?.has_gstin ? profile.kyc?.gst_doc_url : null, profile.kyc?.has_business_doc ? profile.kyc?.business_doc_url : null]
          .filter((v): v is string => Boolean(v));
        await tx.hostDocument.deleteMany({ where: { host_id: profile.host_id, file_url: { notIn: currentFiles } } });
        await tx.hostDocument.updateMany({ where: { host_id: profile.host_id }, data: { status: 'verified' } });
        await tx.hostKyc.updateMany({ where: { host_id: profile.host_id }, data: { pan_status: 'verified', verified_at: new Date() } });
        // Application approval does not establish bank ownership or Cashfree verification.
        if (profile.user_id) {
          await tx.businessMember.upsert({
            where: { host_id_user_id: { host_id: profile.host_id, user_id: profile.user_id } },
            create: { host_id: profile.host_id, user_id: profile.user_id, role: 'OWNER', status: 'ACTIVE' },
            update: { role: 'OWNER', status: 'ACTIVE' },
          });
        }
      } else if (action === 'reject') {
        await tx.businessMember.updateMany({ where: { host_id: profile.host_id }, data: { status: 'SUSPENDED' } });
        await tx.hostDocument.updateMany({ where: { host_id: profile.host_id }, data: { status: 'rejected' } });
        await tx.hostKyc.updateMany({ where: { host_id: profile.host_id }, data: { pan_status: 'failed' } });
      } else if (action === 'block') {
        await tx.businessMember.updateMany({ where: { host_id: profile.host_id }, data: { status: 'SUSPENDED' } });
      } else if (action === 'unblock') {
        if (profile.approved_at) {
          await tx.businessMember.updateMany({ where: { host_id: profile.host_id, user_id: profile.user_id }, data: { status: 'ACTIVE' } });
        }
      }
      // request_changes: documents keep their status; the partner fixes only the ticked fields (K6/K8).

      const row = await tx.hostProfile.update({
        where: { host_id: profile.host_id },
        data: {
          status: profileStatus,
          rejection_reason: reason || (action === 'block' ? 'Agency account has been blocked by Admin.' : null),
          // Blocking keeps the approval date so an unblock can restore it.
          ...(action === 'approve' ? { approved_at: new Date() } : action === 'reject' ? { approved_at: null } : {}),
          correction_fields: action === 'request_changes' ? correction_fields : [],
          ...(action === 'approve' || action === 'reject' ? { corrections_submitted_at: null } : {}),
        },
      });

      // K12: actor recorded as admin; reason and note kept in their own columns.
      await tx.hostReviewHistory.create({
        data: {
          host_id: profile.host_id,
          admin_id: admin.user_id,
          admin_name: admin.name,
          actor_type: 'admin',
          action,
          rejection_reason: action === 'reject' || action === 'request_changes' ? reason : null,
          note: action === 'request_changes'
            ? `Fields to correct: ${(correction_fields || []).join(', ')}`
            : action === 'block' ? reason || 'Agency blocked by Admin'
              : action === 'unblock' ? `Unblocked to ${profileStatus}` : null,
        },
      });

      await tx.adminAuditLog.create({
        data: {
          admin_id: admin.user_id,
          admin_name: admin.name,
          action: `AGENCY_KYC_${action.toUpperCase()}`,
          target_type: 'AGENCY',
          target_id: profile.user_id,
          details: `Decision: ${action}. Reason: ${reason || 'None'}${correction_fields?.length ? `. Fields: ${correction_fields.join(', ')}` : ''}`,
        },
      });
      return row;
    });

    if (action === 'approve' && env.CASHFREE_CLIENT_ID && env.CASHFREE_CLIENT_SECRET) {
      CashfreeEasySplitVendor.syncVendorForHost(profile.host_id).catch((err) => {
        logger.warn({ err, host_id: profile.host_id }, 'Automatic Cashfree vendor sync deferred after agency approval');
      });
    }

    // Dispatch KYC Decision Email (Approved vs. Changes Requested vs. Rejected)
    if (profile.user?.email) {
      const recipientEmail = profile.user.email;
      const operatorName = profile.display_name || profile.legal_business_name || profile.user.name || undefined;

      if (action === 'approve') {
        AgencyEmailService.sendOperatorKycApprovedEmail({
          to: recipientEmail,
          operatorName,
        }).catch((err) => {
          logger.warn({ err, email: recipientEmail }, '[ADMIN_REVIEW] Failed to dispatch approval email');
        });
      } else if (action === 'request_changes') {
        AgencyEmailService.sendOperatorKycChangesRequestedEmail({
          to: recipientEmail,
          operatorName,
          reason: rejection_reason || 'Application updates required before verification approval.',
        }).catch((err) => {
          logger.warn({ err, email: recipientEmail }, '[ADMIN_REVIEW] Failed to dispatch revisions requested email');
        });
      } else if (action === 'reject') {
        AgencyEmailService.sendOperatorKycRejectedEmail({
          to: recipientEmail,
          operatorName,
          reason: rejection_reason || 'Application did not meet operator onboarding requirements.',
        }).catch((err) => {
          logger.warn({ err, email: recipientEmail }, '[ADMIN_REVIEW] Failed to dispatch rejection email');
        });
      }
    }

    return { ok: true, status: updated.status };
  });

  // POST /delete and DELETE are aliases; both share one guarded handler (B7/B17).
  const deleteAgency = async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { agencyId } = request.params as { agencyId: string };

    const profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [{ host_id: agencyId }, { user_id: agencyId }],
        professional_type: PROFESSIONAL_TYPES.TOUR_OPERATOR,
      },
      include: { kyc: true, documents: true },
    });

    if (!profile) throw httpError(404, 'Travel Agency application not found');

    // B17: a business with bookings or payouts is suspended/blocked, never deleted.
    await assertBusinessHasNoTradingHistory(profile.host_id, profile.user_id);

    await prisma.$transaction(async (tx) => {
      await tx.businessMember.deleteMany({ where: { host_id: profile.host_id } });
      await tx.hostDocument.deleteMany({ where: { host_id: profile.host_id } });
      await tx.hostBankAccount.deleteMany({ where: { host_id: profile.host_id } });
      await tx.hostKyc.deleteMany({ where: { host_id: profile.host_id } });
      await tx.hostProfile.delete({ where: { host_id: profile.host_id } });

      if (profile.user_id) {
        await tx.user.updateMany({
          where: { user_id: profile.user_id, NOT: { role: { equals: USER_ROLES.ADMIN, mode: 'insensitive' } } },
          data: { role: USER_ROLES.USER },
        });
      }

      await tx.adminAuditLog.create({
        data: {
          admin_id: admin.user_id,
          admin_name: admin.name,
          action: 'AGENCY_ACCOUNT_DELETED',
          target_type: 'AGENCY',
          target_id: profile.user_id,
          details: 'Travel Agency application deleted by Admin (no bookings or payouts). User role reset to USER.',
        },
      });
    });

    // Files are only removed after the database change has committed.
    await purgeHostObjectStorage(profile).catch(() => { });

    return { ok: true, message: 'Travel Agency account deleted successfully.' };
  };

  app.post('/agencies/:agencyId/delete', deleteAgency);
  app.delete('/agencies/:agencyId', deleteAgency);

  // Update Custom Commission Rate for a Specific Travel Agency
  app.put('/agencies/:agencyId/commission', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { agencyId } = request.params as { agencyId: string };
    const { commission_rate } = (request.body || {}) as { commission_rate?: number | null };

    // null clears the override so the agency follows the platform default again.
    const rateNum = commission_rate === null ? null : clampCommissionRate(commission_rate);
    if (commission_rate !== null && rateNum === null) {
      throw httpError(400, 'commission_rate must be a number between 0 and 100, or null to use the platform default');
    }

    const profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [{ host_id: agencyId }, { user_id: agencyId }],
      },
    });

    if (!profile) throw httpError(404, 'Agency profile not found');

    await prisma.hostProfile.update({
      where: { host_id: profile.host_id },
      data: { commission_rate_override: rateNum },
    });

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: 'UPDATE_AGENCY_COMMISSION',
        target_type: 'AGENCY',
        target_id: profile.host_id,
        details: rateNum === null
          ? `Cleared custom commission rate for ${profile.display_name} (uses platform default)`
          : `Set custom commission rate to ${rateNum}% for ${profile.display_name}`,
      },
    });

    return {
      ok: true,
      host_id: profile.host_id,
      commission_rate_override: rateNum,
      platform_commission_rate: await getPlatformCommissionRate(),
    };
  });

  // Verify or Reject Specific Agency Bank Account
  app.post('/agencies/:agencyId/bank/review', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { agencyId } = request.params as { agencyId: string };
    const { action, rejection_reason, account_id } = BankReviewIn.parse(request.body);
    if (action === 'verify') throw httpError(409, 'Bank verification requires a successful Cashfree check and partner confirmation. Ask the partner to verify and save the account in the Partner Portal.');
    if (!rejection_reason) throw httpError(400, 'Explain why the bank account was rejected.');

    const profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [{ host_id: agencyId }, { user_id: agencyId }],
      },
    });

    if (!profile) throw httpError(404, 'Agency profile not found');

    const newStatus = BANK_REVIEW_STATUSES.REJECTED.toLowerCase();

    await prisma.hostBankAccount.updateMany({
      where: {
        host_id: profile.host_id,
        is_deleted: false,
        ...(account_id ? { account_id } : {}),
      },
      data: {
        verification_status: newStatus,
        verified_at: null,
        rejection_reason,
      },
    });

    // Sync draft_data
    const draftData = (profile.draft_data as any) || {};
    await prisma.hostProfile.update({
      where: { host_id: profile.host_id },
      data: {
        draft_data: {
          ...draftData,
          bank_verification_status: newStatus,
        },
      },
    });

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: `AGENCY_BANK_${action.toUpperCase()}`,
        target_type: 'BANK_ACCOUNT',
        target_id: account_id || profile.host_id,
        details: `Bank account ${action}ed by admin. Reason: ${rejection_reason || 'N/A'}`,
      },
    });

    const updatedAccounts = await prisma.hostBankAccount.findMany({
      where: { host_id: profile.host_id, is_deleted: false },
      orderBy: [{ is_primary: 'desc' }, { created_at: 'desc' }],
    });

    return { ok: true, verification_status: newStatus, bank_accounts: updatedAccounts.map(sanitizeBankAccount) };
  });
}
