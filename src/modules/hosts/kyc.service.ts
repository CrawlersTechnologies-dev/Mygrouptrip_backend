import { prisma } from '../../shared/database/prisma.client.js';
import { HttpError } from '../../utils/httpError.js';
import { HOST_STATUSES, isLockedHostStatus, isOperableHostStatus, normalizeRole } from '../../utils/roles.js';
import { PAN_REGEX, PAN_VALIDATION_MESSAGE } from '../../utils/kycValidation.js';

export class KycService {
  static async verifyPan(panNumber: string, userId: string) {
    const normalizedPan = (panNumber || '').trim().toUpperCase();
    if (!PAN_REGEX.test(normalizedPan)) {
      throw new HttpError(422, PAN_VALIDATION_MESSAGE);
    }

    const existing = await prisma.hostProfile.findFirst({ where: { user_id: userId } });
    const existingDraft = (existing?.draft_data as Record<string, any>) || {};

    const currentStatus = normalizeRole(existing?.status || 'draft');
    if (isLockedHostStatus(currentStatus)) {
      throw new HttpError(
        403,
        `Your host account is currently ${currentStatus.toLowerCase()}. PAN updates cannot be processed until an admin reviews your account.`
      );
    }
    if (isOperableHostStatus(currentStatus) || currentStatus === HOST_STATUSES.UNDER_REVIEW) {
      if (String(existingDraft.pan_number || '').trim().toUpperCase() === normalizedPan) {
        return { success: true, pan_submitted: true, status: currentStatus.toLowerCase(), profile: existing };
      }
      throw new HttpError(409, 'PAN changes require a new KYC review. Contact an administrator before replacing the reviewed PAN.');
    }

    // PAN submission stores the number and moves the profile to 'submitted' for
    // admin review. It NEVER self-grants a verified/approved status and never
    // clears an existing suspension/rejection (handled above).
    const nextStatus =
      currentStatus === HOST_STATUSES.APPROVED ||
      currentStatus === HOST_STATUSES.VERIFIED ||
      currentStatus === HOST_STATUSES.UNDER_REVIEW
        ? currentStatus.toLowerCase()
        : HOST_STATUSES.SUBMITTED.toLowerCase();

    const profile = await prisma.hostProfile.upsert({
      where: { user_id: userId },
      create: {
        user_id: userId,
        display_name: 'Host',
        status: 'submitted',
        draft_data: { ...existingDraft, pan_number: normalizedPan },
      },
      update: {
        status: nextStatus,
        draft_data: { ...existingDraft, pan_number: normalizedPan },
      },
    });
    return { success: true, pan_submitted: true, status: nextStatus, profile };
  }
}
