import { httpError } from '../../utils/httpError.js';
import { HOST_STATUSES as H, isOperableHostStatus, normalizeRole } from '../../utils/roles.js';

/** K8: what an admin can ask a partner to correct. The partner app highlights exactly these. */
export const KYC_CORRECTION_FIELDS = [
  'display_name',
  'legal_business_name',
  'business_type',
  'office_address',
  'contact',
  'pan_number',
  'pan_card',
  'gst_number',
  'gst_certificate',
  'business_document',
  'verification_photos',
  'influencer_links',
] as const;
export type KycCorrectionField = (typeof KYC_CORRECTION_FIELDS)[number];

const IN_REVIEW = new Set<string>([H.SUBMITTED, H.UNDER_REVIEW, 'PENDING']);

/** K2: nothing in the application may change while an admin is reviewing it. */
export function assertNotInReview(status: string | null | undefined) {
  if (IN_REVIEW.has(normalizeRole(status))) {
    throw httpError(409, 'Your application is under review, so it cannot be changed right now. We will email you if anything needs correcting.');
  }
}

/** K1: once approved, KYC fields are locked; only profile/marketing fields can change. */
export function assertKycUnchangedAfterApproval(status: string | null | undefined, changedFields: string[]) {
  if (isOperableHostStatus(status) && changedFields.length > 0) {
    throw httpError(409, `Verified business details cannot be edited (${changedFields.join(', ')}). Contact MyGroupTrip support to request a KYC change; it will be reviewed again.`);
  }
}

/** K3: which review decisions are allowed from which application status. */
export function assertReviewTransition(status: string | null | undefined, action: string) {
  const current = normalizeRole(status);
  const reviewable = IN_REVIEW.has(current);
  if (action === 'approve' || action === 'reject' || action === 'request_changes') {
    if (!reviewable) {
      const hint = current === H.BLOCKED || current === H.SUSPENDED
        ? ' Blocked accounts must be unblocked first.'
        : current === H.APPROVED || current === H.VERIFIED
          ? ' It is already approved.'
          : ' The partner has not submitted it for review.';
      throw httpError(409, `This application cannot be ${action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'sent back for changes'} from status "${status ?? 'unknown'}".${hint}`);
    }
    return;
  }
  if (action === 'block') {
    if (current === H.BLOCKED) throw httpError(409, 'This account is already blocked.');
    return;
  }
  if (action === 'unblock') {
    if (current !== H.BLOCKED && current !== H.SUSPENDED) throw httpError(409, 'Only blocked accounts can be unblocked.');
    return;
  }
  throw httpError(400, 'Unknown review action.');
}

function isHttpsUrl(value: string, allowedHosts?: RegExp): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname.includes('.')) return false;
    return allowedHosts ? allowedHosts.test(url.hostname.toLowerCase()) : true;
  } catch {
    return false;
  }
}

const INSTAGRAM_HANDLE = /^@?[A-Za-z0-9._]{1,30}$/;

/** K13: real format checks for creator links (https only). Returns an error message or null. */
export function influencerLinkError(platform: string, data: Record<string, any>): string | null {
  if (platform === 'instagram') {
    const ig = String(data.instagram?.username_or_url || '').trim();
    if (!ig) return 'Instagram username or profile URL is required';
    if (ig.includes('/') || ig.includes(':')) {
      if (!isHttpsUrl(ig, /(^|\.)instagram\.com$/)) return 'Enter a valid https://instagram.com/… profile link or just your @username';
    } else if (!INSTAGRAM_HANDLE.test(ig)) {
      return 'Instagram username can only contain letters, numbers, dots and underscores';
    }
    return null;
  }
  if (platform === 'youtube') {
    if (!String(data.youtube?.channel_name || '').trim()) return 'YouTube channel name is required';
    const url = String(data.youtube?.channel_url || '').trim();
    if (!url) return 'YouTube channel URL is required';
    if (!isHttpsUrl(url, /(^|\.)(youtube\.com|youtu\.be)$/)) return 'Enter a valid https://youtube.com/… channel link';
    return null;
  }
  if (platform === 'blog' || platform === 'website') {
    if (!String(data.blog?.website_name || '').trim()) return 'Blog / Website name is required';
    const url = String(data.blog?.website_url || '').trim();
    if (!url) return 'Blog / Website URL is required';
    if (!isHttpsUrl(url)) return 'Enter a valid website address starting with https://';
    return null;
  }
  return null;
}
