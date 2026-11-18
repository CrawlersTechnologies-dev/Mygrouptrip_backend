import { z } from 'zod';
import { httpError } from '../../utils/httpError.js';
import { KYC_CORRECTION_FIELDS } from '../agency/kyc-rules.js';

export const KycReviewIn = z.object({
  action: z.enum(['approve', 'reject', 'request_changes', 'block', 'unblock']),
  rejection_reason: z.string().trim().max(2000).optional(),
  // K8: which fields/documents the partner must correct (request_changes only).
  correction_fields: z.array(z.enum(KYC_CORRECTION_FIELDS)).max(KYC_CORRECTION_FIELDS.length).optional(),
}).strict().superRefine((value, context) => {
  if (['reject', 'request_changes'].includes(value.action) && !value.rejection_reason) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['rejection_reason'], message: 'Explain the decision so the partner knows what to correct.' });
  }
});

export const BankReviewIn = z.object({
  action: z.enum(['verify', 'reject']),
  rejection_reason: z.string().trim().max(2000).optional(),
  account_id: z.string().trim().min(1).optional(),
}).strict();

export function parseKycReview(body: unknown) {
  const result = KycReviewIn.safeParse(body);
  if (!result.success) throw httpError(400, result.error.issues[0]?.message || 'Review the application decision and try again.');
  return result.data;
}
