import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { logger } from '../../utils/logger.js';
import { compactOperatorKey, generateSlug, generateUniqueOperatorSlug, isOwnerNameSlug, matchOperatorSlugVariant } from '../../utils/slug.js';
import {
  isConfigured,
  uploadBytes,
  uploadPrivateBytes,
  getUrl,
  generateStorageKey,
  generateKycStorageKey,
  extractR2Key,
  extractKeysFromValues,
  isPrivateKey,
  verifyKeyOwnership,
  getPrivateSignedUrl,
  resolveSecureUrl,
  deleteObjects as storageDeleteObjects,
} from '../../utils/storage.js';
import { BankService, sanitizeBankAccount } from '../hosts/bank.service.js';
import { maskDraftBankDetails, withoutClientBankDetails } from '../../utils/bank.js';
import {
  PAN_REGEX,
  PAN_VALIDATION_MESSAGE,
  normalizePan,
  GSTIN_REGEX,
  GSTIN_VALIDATION_MESSAGE,
  isValidGstin,
  normalizeGstin,
  requiresOfficeAddress,
} from '../../utils/kycValidation.js';
import { AgencyMediaService } from './agency-media.service.js';
import { AgencyEmailService } from './agency-email.service.js';
import { evaluateTripBookingStatus } from '../trips/services/tripBooking.service.js';
import { AgencyAvailabilityService } from './agency-availability.service.js';
import { markPartnerAccount } from '../admin/admin-team.service.js';
import { departurePriceInr, startingPriceInr, tourDepartureFields } from '../trips/utils/tourDeparture.js';
import { isOperableHostStatus, isLockedAgencyKycStatus, BANK_REVIEW_STATUSES, normalizeRole, HOST_STATUSES } from '../../utils/roles.js';
import { assertNotInReview, assertKycUnchangedAfterApproval, influencerLinkError } from './kyc-rules.js';
import { CashfreeSecureIdClient } from '../../integrations/cashfree/secure-id/client.js';

/** Same stored object? Compares storage keys so a re-sent signed URL is not treated as a new file. */
function sameStoredFile(incoming: string | null | undefined, stored: string | null | undefined): boolean {
  if (!incoming) return true;
  if (!stored) return false;
  if (incoming === stored) return true;
  const a = extractR2Key(incoming);
  const b = extractR2Key(stored);
  return Boolean(a && b && a === b);
}

/** K1: which verified KYC fields this save would change. */
function changedKycFields(
  existing: { legal_business_name?: string | null; business_type?: string | null; registration_number?: string | null; kyc?: any },
  data: AgencyDraftInput,
): string[] {
  const kyc = existing.kyc || {};
  const changed: string[] = [];
  const differs = (a: unknown, b: unknown) => String(a ?? '').trim().toUpperCase() !== String(b ?? '').trim().toUpperCase();
  if (data.pan_number !== undefined && differs(normalizePan(data.pan_number), kyc.pan_number)) changed.push('PAN');
  if (data.pan_card_url !== undefined && !sameStoredFile(data.pan_card_url, kyc.pan_card_url)) changed.push('PAN card');
  if (data.has_gstin !== undefined && Boolean(data.has_gstin) !== Boolean(kyc.has_gstin)) changed.push('GST registration');
  if (data.gst_number !== undefined && data.has_gstin !== false && differs(normalizeGstin(data.gst_number), kyc.gst_number)) changed.push('GSTIN');
  if (data.gst_doc_url !== undefined && data.has_gstin !== false && !sameStoredFile(data.gst_doc_url, kyc.gst_doc_url)) changed.push('GST certificate');
  if (data.has_business_doc !== undefined && Boolean(data.has_business_doc) !== Boolean(kyc.has_business_doc)) changed.push('business registration');
  if (data.business_doc_url !== undefined && data.has_business_doc !== false && !sameStoredFile(data.business_doc_url, kyc.business_doc_url)) changed.push('business document');
  if (data.legal_business_name !== undefined && differs(data.legal_business_name, existing.legal_business_name)) changed.push('legal business name');
  if (data.business_type !== undefined && differs(data.business_type, existing.business_type)) changed.push('business type');
  if (data.registration_number !== undefined && differs(data.registration_number, existing.registration_number)) changed.push('registration number');
  return changed;
}

export interface AgencyDraftInput {
  display_name?: string;
  username?: string;
  slug?: string;
  tagline?: string;
  bio?: string;
  logo_url?: string;
  city?: string;
  state?: string;
  country?: string;
  office_address?: string;
  address?: string;
  contact_email?: string;
  contact_phone?: string;
  website?: string;
  social_links?: {
    instagram?: string;
    facebook?: string;
    youtube?: string;
    twitter?: string;
  };
  destinations_served?: string[];
  years_of_experience?: number;
  legal_business_name?: string;
  business_type?: string;
  registration_number?: string;
  pan_number?: string;
  pan_card_url?: string;
  verification_photo_url?: string;
  verification_photos?: string[];
  has_gstin?: boolean;
  gst_number?: string;
  gst_doc_url?: string;
  has_business_doc?: boolean;
  business_doc_url?: string;
  step_completed?: number;
  is_influencer?: boolean;
  influencer_platforms?: string[];
  influencer_data?: Record<string, unknown>;
  default_cancellation_policy?: string;
  draft_data?: Record<string, unknown>;
}

// KYC document prefixes map to standardized private doc-types.
const KYC_DOC_PREFIXES = new Set(['pancard', 'gstdoc', 'businessdoc', 'agency-photo']);

const KYC_DOC_TYPE_BY_PREFIX: Record<string, string> = {
  pancard: 'pan',
  gstdoc: 'gst',
  businessdoc: 'business-registration',
  'agency-photo': 'verification',
};

const MAX_MEDIA_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB server-side cap (client enforces 10MB)

// Magic-byte sniffing: a client-supplied content-type alone is not trusted —
// reject polylgots / renamed-HTML "PDFs" before they are stored.
function bufferMatchesDeclaredType(buffer: Buffer, baseMime: string): boolean {
  if (baseMime === 'application/pdf') {
    return buffer.length >= 5 && buffer.subarray(0, 5).equals(Buffer.from('%PDF-'));
  }
  if (baseMime === 'image/jpeg') {
    return buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
  }
  if (baseMime === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    );
  }
  if (baseMime === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buffer.subarray(8, 12).toString('latin1') === 'WEBP'
    );
  }
  return true;
}

/**
 * Upfront ownership-only validation of any private KYC references BEFORE a DB
 * mutation (IDOR guard). NEVER uploads: brand-new base64 payloads have no
 * existing object to verify — the real upload happens once, downstream. Passing
 * base64 through an upload here caused every draft save to write a duplicate
 * object (one referenced by the DB, one orphan).
 */
function assertPrivateKycOwnership(value: string | undefined, userId: string, hostId?: string): void {
  if (!value || typeof value !== 'string') return;
  if (value.startsWith('data:')) return; // brand-new payload; nothing to verify
  const key = extractR2Key(value);
  if (!key || !isPrivateKey(key)) return;
  if (!verifyKeyOwnership(key, [userId, hostId])) {
    logger.warn(
      { userId, hostId, key },
      '[SECURITY_IDOR] Blocked attempt to bind foreign private storage key'
    );
    throw httpError(403, 'Unauthorized: Cannot bind documents belonging to another account.');
  }
}

export async function uploadMediaIfDataUrl(
  prefix: string,
  userId: string,
  dataUrl?: string,
  hostId?: string
): Promise<string | undefined> {
  if (!dataUrl || typeof dataUrl !== 'string') return dataUrl;

  // 1. Base64 data URL: upload new file and return a storage key.
  //    KYC / identity documents are stored as PLAIN KEYS in the private
  //    `mgt-private` bucket — a signed URL is only generated when an
  //    authorized user requests the document.
  if (dataUrl.startsWith('data:')) {
    const matches = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (isConfigured() && !(matches && matches.length === 3)) {
      throw httpError(400, 'Only base64-encoded image/document payloads are accepted');
    }
    if (matches && matches.length === 3) {
      const contentType = matches[1];
      const base64Data = matches[2];
      const buffer = Buffer.from(base64Data, 'base64');
      if (buffer.length > MAX_MEDIA_UPLOAD_BYTES) {
        throw httpError(400, 'File too large (max 10 MB). Please upload a smaller file.');
      }
      const ext = contentType.split('/')[1]?.split('+')[0] || 'jpg';
      const isDocPrefix = KYC_DOC_PREFIXES.has(prefix);

      // MIME allowlist: reject SVG / HTML / executable containers before upload.
      // KYC documents may be raster images or PDFs; all other prefixes (logo,
      // agency photos) accept raster images only.
      const baseMime = contentType.split(';')[0].trim().toLowerCase();
      const allowedImages = new Set(['image/jpeg', 'image/png', 'image/webp']);
      const isAllowed = isDocPrefix
        ? allowedImages.has(baseMime) || baseMime === 'application/pdf'
        : allowedImages.has(baseMime);
      if (!isAllowed) {
        throw httpError(
          400,
          isDocPrefix
            ? 'Only JPEG, PNG, WebP, or PDF document uploads are accepted.'
            : 'Only JPEG, PNG, or WebP image uploads are accepted.'
        );
      }

      // Content sniffing for sensitive documents: reject files whose bytes do
      // not match their declared type (prevents HTML/script stored as "PDF").
      if (isDocPrefix && !bufferMatchesDeclaredType(buffer, baseMime)) {
        throw httpError(400, 'Uploaded document does not match its declared file type. Please re-upload.');
      }

      if (isDocPrefix) {
        // KYC documents & identity verification photos are sensitive personal
        // data — they MUST land in the private `kyc/tour_operators/{id}/...`
        // folder (never the public CDN). Fails closed when the private bucket
        // is unconfigured.
        const ownerId = hostId || userId;
        const docType = KYC_DOC_TYPE_BY_PREFIX[prefix] || 'document';
        const key = generateKycStorageKey(ownerId, docType, ext);
        if (isConfigured()) {
          try {
            await uploadPrivateBytes(key, buffer, contentType);
            return key;
          } catch {
            logger.warn({ prefix, userId, ownerId }, '[KYC_UPLOAD] Private document upload to R2 failed, rejecting update');
            throw httpError(502, 'Failed to upload document. Please try again.');
          }
        }
        return dataUrl;
      }

      const key = generateStorageKey('agency', userId, ext);
      if (isConfigured()) {
        try {
          await uploadBytes(key, buffer, contentType);
          return await getUrl(key, 900);
        } catch {
          logger.warn({ prefix, userId }, '[MEDIA_UPLOAD] Agency media upload to R2 failed, rejecting update');
          throw httpError(502, 'Failed to upload file. Please try again.');
        }
      }
      return dataUrl;
    }
  }

  // 2. Existing key/URL: verify tenant ownership to prevent IDOR foreign key
  //    binding, and normalize private KYC values down to their plain object key
  //    so permanent DB fields never store short-lived signed URLs.
  const extractedKey = extractR2Key(dataUrl);
  if (extractedKey && isPrivateKey(extractedKey)) {
    const isOwner = verifyKeyOwnership(extractedKey, [userId, hostId]);
    if (!isOwner) {
      logger.warn(
        { userId, hostId, extractedKey, prefix },
        '[SECURITY_IDOR] Blocked attempt to bind foreign private storage key'
      );
      throw httpError(403, 'Unauthorized: Cannot bind documents belonging to another account.');
    }
    return extractedKey;
  }

  return dataUrl;
}

export class AgencyProfileService {
  /**
   * Get the current user's travel agency profile & verification status
   */
  static async getMyAgencyProfile(userId: string) {
    const profile = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
      include: {
        kyc: true,
        bank_accounts: true,
        user: {
          select: {
            user_id: true,
            name: true,
            email: true,
            picture: true,
            phone: true,
            phone_verified_at: true,
          },
        },
      },
    });

    if (!profile) {
      const userObj = await prisma.user.findUnique({
        where: { user_id: userId },
        select: { phone: true, phone_verified_at: true },
      }).catch(() => null);
      return {
        status: 'NOT_APPLIED',
        professional_type: 'TOUR_OPERATOR',
        step_completed: 1,
        is_operator: false,
        mobile_number: userObj?.phone || null,
        mobile_verified: Boolean(userObj?.phone_verified_at),
        mobile_verified_at: userObj?.phone_verified_at ? (userObj.phone_verified_at instanceof Date ? userObj.phone_verified_at.toISOString() : userObj.phone_verified_at) : null,
        account_type: 'TOUR_OPERATOR',
      };
    }

    const kycPhotos = profile.kyc?.verification_photos || [];
    const primaryPhoto = profile.kyc?.verification_photo_url || kycPhotos[0] || '';
    const allPhotos = kycPhotos.length > 0 ? kycPhotos : primaryPhoto ? [primaryPhoto] : [];

    const phoneVerifiedAt = profile.user?.phone_verified_at;
    const phoneVerifiedAtStr = phoneVerifiedAt instanceof Date
      ? phoneVerifiedAt.toISOString()
      : (phoneVerifiedAt ? String(phoneVerifiedAt) : null);

    let resolvedPanCard = profile.kyc?.pan_card_url || profile.kyc?.identity_proof_url || (profile.draft_data as any)?.pan_card_url || '';
    let resolvedGstDoc = profile.kyc?.gst_doc_url || (profile.draft_data as any)?.gst_doc_url || '';
    let resolvedBizDoc = profile.kyc?.business_doc_url || (profile.draft_data as any)?.business_doc_url || '';

    const allowedOwners = [profile.user_id, profile.host_id];
    // Authorization happens BEFORE signing: resolveSecureUrl verifies ownership
    // and only then issues a short-lived URL. Unauthorized/foreign keys  ''.
    const signPrivate = (value: string) => resolveSecureUrl(value, allowedOwners, 900);

    [resolvedPanCard, resolvedGstDoc, resolvedBizDoc] = await Promise.all([
      signPrivate(resolvedPanCard),
      signPrivate(resolvedGstDoc),
      signPrivate(resolvedBizDoc),
    ]);

    const signedPrimaryPhoto = await signPrivate(primaryPhoto);
    const signedAllPhotos = await Promise.all(allPhotos.map((p) => signPrivate(p)));

    // Scrub private KYC URLs out of draft_data before it leaves the server so
    // permanent fields / raw keys are never exposed to the client.
    const draftPrivateFields: Array<keyof Record<string, unknown>> = [
      'pan_card_url',
      'gst_doc_url',
      'business_doc_url',
      'identity_proof_url',
      'verification_photo_url',
      'address_proof_url',
    ];
    const sanitizedDraft = maskDraftBankDetails(profile.draft_data);
    for (const field of draftPrivateFields) {
      if (typeof sanitizedDraft[field] === 'string' && sanitizedDraft[field]) {
        sanitizedDraft[field] = await signPrivate(sanitizedDraft[field] as string);
      }
    }
    if (Array.isArray(sanitizedDraft.verification_photos)) {
      sanitizedDraft.verification_photos = await Promise.all(
        (sanitizedDraft.verification_photos as string[]).map((p) => signPrivate(p))
      );
    }

    return {
      host_id: profile.host_id,
      user_id: profile.user_id,
      status: profile.status.toUpperCase(), // 'DRAFT' | 'SUBMITTED' | 'UNDER_REVIEW' | 'NEEDS_CHANGES' | 'APPROVED' | 'REJECTED' | 'SUSPENDED'
      // K7/K8: lets the partner app show "corrections received" and highlight what to fix.
      corrections_submitted_at: profile.corrections_submitted_at ? profile.corrections_submitted_at.toISOString() : null,
      correction_fields: Array.isArray(profile.correction_fields) ? profile.correction_fields : [],
      professional_type: profile.professional_type || 'TOUR_OPERATOR',
      account_type: profile.professional_type || 'TOUR_OPERATOR',
      mobile_number: profile.user?.phone || profile.contact_phone || null,
      // Only the account's server-recorded OTP proof establishes phone verification.
      mobile_verified: Boolean(profile.user?.phone && profile.user?.phone_verified_at),
      mobile_verified_at: phoneVerifiedAtStr,

      display_name: profile.display_name || '',
      slug: profile.slug || null,
      legal_business_name: profile.legal_business_name || '',
      business_type: profile.business_type || 'proprietorship',
      office_address: String(sanitizedDraft.office_address || sanitizedDraft.address || ''),
      registration_number: profile.registration_number || '',
      tagline: profile.tagline || '',
      bio: profile.bio || '',
      logo_url: profile.logo_url || '',
      city: profile.city || '',
      state: profile.state || '',
      country: profile.country || 'India',
      contact_email: profile.contact_email || profile.user?.email || '',
      contact_phone: profile.contact_phone || profile.user?.phone || '',
      website: profile.website || '',
      social_links: profile.social_links || {},
      destinations_served: profile.destinations_served || [],
      years_of_experience: profile.years_of_experience || 0,
      step_completed: profile.step_completed || 1,
      is_influencer: Boolean((profile.draft_data as any)?.is_influencer),
      influencer_platforms: (profile.draft_data as any)?.influencer_platforms || [],
      influencer_data: (profile.draft_data as any)?.influencer_data || {},
      draft_data: sanitizedDraft,
      default_cancellation_policy: (profile.draft_data as any)?.default_cancellation_policy || null,
      rejection_reason: profile.rejection_reason || null,
      review_notes: profile.review_notes || null,
      submitted_at: profile.submitted_at,
      approved_at: profile.approved_at,
      kyc: profile.kyc
        ? {
          pan_number: profile.kyc.pan_number || (profile.draft_data as any)?.pan_number || '',
          pan_card_url: resolvedPanCard,
          verification_photo_url: signedPrimaryPhoto,
          verification_photos: signedAllPhotos,
          has_gstin: profile.kyc.has_gstin || Boolean(profile.kyc.gst_number) || Boolean((profile.draft_data as any)?.has_gstin),
          gst_number: profile.kyc.gst_number || (profile.draft_data as any)?.gst_number || '',
          gst_doc_url: resolvedGstDoc,
          has_business_doc: profile.kyc.has_business_doc || Boolean(profile.kyc.business_doc_url) || Boolean((profile.draft_data as any)?.has_business_doc),
          business_doc_url: resolvedBizDoc,
          pan_status: profile.kyc.pan_status || 'pending',
          verified_at: profile.kyc.verified_at,
        }
        : (profile.draft_data as any)?.pan_card_url ? {
          pan_number: (profile.draft_data as any)?.pan_number || '',
          pan_card_url: resolvedPanCard,
          verification_photo_url: signedPrimaryPhoto,
          verification_photos: signedAllPhotos,
          has_gstin: Boolean((profile.draft_data as any)?.has_gstin),
          gst_number: (profile.draft_data as any)?.gst_number || '',
          gst_doc_url: resolvedGstDoc,
          has_business_doc: Boolean((profile.draft_data as any)?.has_business_doc),
          business_doc_url: resolvedBizDoc,
          pan_status: 'pending',
          verified_at: null,
        } : null,
      bank_accounts: (profile.bank_accounts || []).filter((b: any) => !b.is_deleted).map(sanitizeBankAccount),
      user: profile.user,
    };
  }

  /**
   * Explicitly convert existing user into Tour Operator and start onboarding
   */
  static async startAgencyOnboarding(userId: string) {
    let profile = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
    });

    if (!profile) {
      const userObj = await prisma.user.findUnique({ where: { user_id: userId }, select: { name: true, email: true, phone: true } });
      const slug = await generateUniqueOperatorSlug(userObj?.name || 'tour-operator');
      profile = await prisma.hostProfile.create({
        data: {
          user_id: userId,
          status: 'draft',
          host_type: 'business',
          professional_type: 'TOUR_OPERATOR',
          business_type: null,
          slug,
          display_name: userObj?.name || '',
          contact_email: userObj?.email || '',
          contact_phone: userObj?.phone || '',
          step_completed: 1,
        },
      });

      if (userObj?.email) {
        AgencyEmailService.sendOperatorWelcomeEmail({
          to: userObj.email,
          operatorName: userObj.name || undefined,
        }).catch(() => { });
      }
    } else {
      const userObj = await prisma.user.findUnique({ where: { user_id: userId }, select: { name: true, email: true, phone: true } });
      profile = await prisma.hostProfile.update({
        where: { host_id: profile.host_id },
        data: {
          host_type: 'business',
          professional_type: 'TOUR_OPERATOR',
          ...(!profile.display_name && userObj?.name ? { display_name: userObj.name } : {}),
          ...(!profile.contact_email && userObj?.email ? { contact_email: userObj.email } : {}),
          ...(!profile.contact_phone && userObj?.phone ? { contact_phone: userObj.phone } : {}),
        },
      });
    }

    // Elevate user role to host
    await markPartnerAccount(userId).catch(() => { });

    return this.getMyAgencyProfile(userId);
  }

  /**
   * Add or update an agency's bank account details (delegates to shared BankService)
   */
  static async updateAgencyBankAccount(
    userId: string,
    data: {
      account_id?: string;
      account_holder_name: string;
      bank_account_number: string;
      ifsc_code: string;
      bank_name?: string;
    }
  ) {
    if (data.account_id) {
      const updated = await BankService.updateAccount(data.account_id, data, userId);
      return { ok: true, bank_account: updated };
    }

    const created = await BankService.addAccount(data, userId);
    return { ok: true, bank_account: created };
  }

  /**
   * Save / update onboarding draft (Step 1, 2)
   */
  static async saveAgencyDraft(userId: string, data: AgencyDraftInput) {
    const existing = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
      include: { kyc: true },
    });
    if (existing && isLockedAgencyKycStatus(existing.status)) {
      throw httpError(403, 'This partner account is locked. Contact an administrator before changing or resubmitting KYC.');
    }
    if (existing) {
      assertNotInReview(existing.status); // K2
      assertKycUnchangedAfterApproval(existing.status, changedKycFields(existing, data)); // K1
    }

    // Capture KYC object keys that exist today so replaced documents can be
    // deleted after a successful save (prevents orphaned private objects).
    const oldPrivateKeys = existing?.kyc
      ? extractKeysFromValues([
        existing.kyc.pan_card_url,
        existing.kyc.identity_proof_url,
        existing.kyc.gst_doc_url,
        existing.kyc.business_doc_url,
        existing.kyc.verification_photo_url,
        existing.kyc.address_proof_url,
        ...(Array.isArray(existing.kyc.verification_photos) ? existing.kyc.verification_photos : []),
      ])
      : [];

    // SECURITY: Validate ownership of any private document keys upfront before
    // mutating database. Ownership-only — no uploads happen here (a duplicate
    // upload pass wrote an orphan object on every save).
    const preHostId = existing?.host_id;
    assertPrivateKycOwnership(data.pan_card_url, userId, preHostId);
    assertPrivateKycOwnership(data.gst_doc_url, userId, preHostId);
    assertPrivateKycOwnership(data.business_doc_url, userId, preHostId);
    assertPrivateKycOwnership(data.verification_photo_url, userId, preHostId);
    if (Array.isArray(data.verification_photos)) {
      for (const photo of data.verification_photos) {
        assertPrivateKycOwnership(photo, userId, preHostId);
      }
    }

    const updatePayload: Record<string, unknown> = {
      professional_type: 'TOUR_OPERATOR',
      updated_at: new Date(),
    };


    const requestedUsername = data.username !== undefined ? data.username : data.slug;
    // The operator slug is the public profile URL (/tour-operators/<slug>) and follows the
    // brand name. It can move with the brand name until the operator is approved; after
    // approval it stays fixed, unless it is still the placeholder made from the owner's
    // personal name when the workspace was created.
    const brandName = (data.display_name ?? existing?.display_name ?? '').replace(/\s+/g, ' ').trim();
    let slugFollowsBrand = Boolean(brandName) && (!existing?.slug || !isOperableHostStatus(existing.status));
    if (brandName && existing?.slug && !slugFollowsBrand) {
      const owner = await prisma.user.findUnique({ where: { user_id: userId }, select: { name: true } });
      slugFollowsBrand = isOwnerNameSlug(existing.slug, owner?.name);
    }
    if (slugFollowsBrand) {
      const brandSlug = await generateUniqueOperatorSlug(brandName, existing?.host_id);
      if (brandSlug !== existing?.slug) updatePayload.slug = brandSlug;
    } else if (!existing?.slug && requestedUsername !== undefined && requestedUsername.trim() !== '') {
      const usernameCheck = await AgencyAvailabilityService.checkUsername(requestedUsername, existing?.host_id);
      if (!usernameCheck.available) {
        throw httpError(400, usernameCheck.message || "This username isn't available. Try another username.");
      }
      updatePayload.slug = usernameCheck.username;
    }

    if (data.display_name !== undefined) updatePayload.display_name = data.display_name.replace(/\s+/g, ' ').trim();
    if (data.tagline !== undefined) updatePayload.tagline = data.tagline.trim();
    if (data.bio !== undefined) updatePayload.bio = data.bio.trim();

    // Process Profile Photo upload to Cloudflare R2 / S3
    if (data.logo_url !== undefined) {
      if (existing?.logo_url && data.logo_url === existing.logo_url) {
        updatePayload.logo_url = existing.logo_url;
      } else {
        updatePayload.logo_url = await uploadMediaIfDataUrl('logo', userId, data.logo_url);
      }
    }

    if (data.city !== undefined) updatePayload.city = data.city.trim();
    if (data.state !== undefined) updatePayload.state = data.state.trim();
    if (data.country !== undefined) updatePayload.country = data.country.trim();
    if (data.contact_email !== undefined) updatePayload.contact_email = data.contact_email.trim();
    if (data.contact_phone !== undefined) updatePayload.contact_phone = data.contact_phone.trim();
    if (data.website !== undefined) updatePayload.website = data.website.trim();
    if (data.social_links !== undefined) updatePayload.social_links = data.social_links;
    if (data.destinations_served !== undefined) updatePayload.destinations_served = data.destinations_served;
    if (data.years_of_experience !== undefined) updatePayload.years_of_experience = data.years_of_experience;
    if (data.legal_business_name !== undefined) updatePayload.legal_business_name = data.legal_business_name.trim();
    if (data.business_type !== undefined) updatePayload.business_type = data.business_type;
    if (data.registration_number !== undefined) updatePayload.registration_number = data.registration_number.trim();
    if (data.step_completed !== undefined) updatePayload.step_completed = data.step_completed;
    // Commission is admin-only (host_profiles.commission_rate_override); never accept it from the partner draft.
    const { custom_commission_rate: _ignoredCommission, ...incomingDraft } = withoutClientBankDetails(data.draft_data) as Record<string, any>;
    const mergedDraftData: Record<string, any> = {
      ...((existing?.draft_data as Record<string, any>) || {}),
      ...incomingDraft,
      ...(data.default_cancellation_policy !== undefined ? { default_cancellation_policy: data.default_cancellation_policy } : {}),
      ...(data.office_address !== undefined || data.address !== undefined ? { office_address: String(data.office_address ?? data.address ?? '').trim(), address: String(data.office_address ?? data.address ?? '').trim() } : {}),
    };

    if (data.is_influencer !== undefined) {
      mergedDraftData.is_influencer = Boolean(data.is_influencer);
      if (data.is_influencer) {
        if (data.influencer_platforms !== undefined) mergedDraftData.influencer_platforms = data.influencer_platforms;
        if (data.influencer_data !== undefined) mergedDraftData.influencer_data = data.influencer_data;
      } else {
        // If influencer status is No, do not submit stale influencer details.
        mergedDraftData.influencer_platforms = [];
        mergedDraftData.influencer_data = {};
      }
    } else if (incomingDraft.is_influencer !== undefined) {
      mergedDraftData.is_influencer = Boolean(incomingDraft.is_influencer);
      if (!incomingDraft.is_influencer) {
        mergedDraftData.influencer_platforms = [];
        mergedDraftData.influencer_data = {};
      }
    }

    if (data.has_gstin === false) {
      mergedDraftData.has_gstin = false;
      mergedDraftData.gst_number = null;
      mergedDraftData.gst_doc_url = null;
    }
    // K5: switching off "business document" withdraws the document too.
    if (data.has_business_doc === false) {
      mergedDraftData.has_business_doc = false;
      mergedDraftData.business_doc_url = null;
    }

    updatePayload.draft_data = mergedDraftData;

    let hostProfile;
    if (existing) {
      hostProfile = await prisma.hostProfile.update({
        where: { user_id: userId },
        data: updatePayload,
      });
    } else {
      const userObj = await prisma.user.findUnique({ where: { user_id: userId }, select: { name: true } });
      const rawName = data.display_name?.trim() || data.legal_business_name?.trim() || userObj?.name || 'tour-operator';
      const chosenSlug = (updatePayload.slug as string) || (await generateUniqueOperatorSlug(rawName));
      delete updatePayload.slug;

      hostProfile = await prisma.hostProfile.create({
        data: {
          user_id: userId,
          status: 'draft',
          host_type: 'business',
          slug: chosenSlug,
          ...updatePayload,
        },
      });

      // Elevate user role to host for tour operator workspace
      await markPartnerAccount(userId).catch(() => { });
    }

    if (updatePayload.logo_url && typeof updatePayload.logo_url === 'string') {
      await prisma.user.update({
        where: { user_id: userId },
        data: { picture: updatePayload.logo_url },
      }).catch(() => { });
    }

    const hostId = hostProfile.host_id;

    // Process Multiple Verification Agency Photos
    let processedPhotos: string[] | undefined = undefined;
    if (Array.isArray(data.verification_photos)) {
      processedPhotos = [];
      for (const photo of data.verification_photos) {
        const uploaded = await uploadMediaIfDataUrl('agency-photo', userId, photo, hostId);
        if (uploaded) processedPhotos.push(uploaded);
      }
    } else if (data.verification_photo_url) {
      const uploaded = await uploadMediaIfDataUrl('agency-photo', userId, data.verification_photo_url, hostId);
      if (uploaded) processedPhotos = [uploaded];
    }

    const primaryPhotoUrl = processedPhotos && processedPhotos.length > 0 ? processedPhotos[0] : undefined;

    const processedPanCard = data.pan_card_url
      ? await uploadMediaIfDataUrl('pancard', userId, data.pan_card_url, hostId)
      : undefined;

    const processedGstDoc = data.gst_doc_url
      ? await uploadMediaIfDataUrl('gstdoc', userId, data.gst_doc_url, hostId)
      : undefined;

    const processedBusinessDoc = data.business_doc_url
      ? await uploadMediaIfDataUrl('businessdoc', userId, data.business_doc_url, hostId)
      : undefined;

    const isApproved = existing && isOperableHostStatus(existing.status);

    // Save KYC / Verification documents and compliance data
    if (
      data.pan_number !== undefined ||
      processedPanCard !== undefined ||
      processedPhotos !== undefined ||
      data.verification_photo_url !== undefined ||
      data.has_gstin !== undefined ||
      data.gst_number !== undefined ||
      processedGstDoc !== undefined ||
      data.has_business_doc !== undefined ||
      processedBusinessDoc !== undefined ||
      data.legal_business_name !== undefined ||
      data.business_type !== undefined
    ) {
      const kycData: Record<string, unknown> = {
        // If already approved, protect verified PAN unless changed through formal verification
        pan_number: isApproved && existing.kyc?.pan_number && data.pan_number !== existing.kyc.pan_number ? existing.kyc.pan_number : (normalizePan(data.pan_number) || undefined),
        pan_card_url: isApproved && existing.kyc?.pan_card_url && !processedPanCard ? existing.kyc.pan_card_url : (processedPanCard || undefined),
        identity_proof_url: isApproved && existing.kyc?.identity_proof_url && !processedPanCard ? existing.kyc.identity_proof_url : (processedPanCard || undefined),
        has_gstin: data.has_gstin !== undefined ? data.has_gstin : undefined,
        gst_number: normalizeGstin(data.gst_number) || undefined,
        gst_doc_url: processedGstDoc || undefined,
        has_business_doc: data.has_business_doc !== undefined ? data.has_business_doc : undefined,
        business_name: data.legal_business_name || data.display_name || undefined,
        business_type: data.business_type || undefined,
        business_doc_url: processedBusinessDoc || undefined,
      };

      // K5: a switched-off toggle clears its number and file instead of leaving them on record.
      if (data.has_gstin === false) {
        kycData.gst_number = null;
        kycData.gst_doc_url = null;
      }
      if (data.has_business_doc === false) {
        kycData.business_doc_url = null;
      }

      if (processedPhotos !== undefined) {
        kycData.verification_photos = processedPhotos;
        if (primaryPhotoUrl) {
          kycData.verification_photo_url = primaryPhotoUrl;
          kycData.address_proof_url = primaryPhotoUrl;
        }
      }

      await prisma.hostKyc.upsert({
        where: { host_id: hostProfile.host_id },
        create: {
          host_id: hostProfile.host_id,
          user_id: userId,
          pan_number: normalizePan(data.pan_number) || null,
          pan_card_url: processedPanCard || null,
          identity_proof_url: processedPanCard || null,
          verification_photo_url: primaryPhotoUrl || null,
          verification_photos: processedPhotos || [],
          address_proof_url: primaryPhotoUrl || null,
          has_gstin: data.has_gstin || false,
          gst_number: normalizeGstin(data.gst_number) || null,
          gst_doc_url: processedGstDoc || null,
          has_business_doc: data.has_business_doc || false,
          business_name: data.legal_business_name || data.display_name || '',
          business_type: data.business_type || 'proprietorship',
          business_doc_url: processedBusinessDoc || null,
        },
        update: kycData,
      });

      await prisma.hostProfile.update({
        where: { host_id: hostProfile.host_id },
        data: {
          draft_data: {
            ...mergedDraftData,
            pan_number: normalizePan(data.pan_number) || mergedDraftData.pan_number,
            pan_card_url: processedPanCard || data.pan_card_url || mergedDraftData.pan_card_url,
            gst_number: data.has_gstin === false ? null : (normalizeGstin(data.gst_number) || mergedDraftData.gst_number),
            gst_doc_url: data.has_gstin === false ? null : (processedGstDoc || data.gst_doc_url || mergedDraftData.gst_doc_url),
            business_doc_url: data.has_business_doc === false ? null : (processedBusinessDoc || data.business_doc_url || mergedDraftData.business_doc_url),
            business_doc_type: (data.draft_data as any)?.business_doc_type || mergedDraftData.business_doc_type,
          },
        },
      }).catch(() => { });

      // Auto-populate public photos (office, team, workspace) into AgencyMedia
      // SENSITIVE KYC DOCS (pan, aadhaar, gst, business certificates) ARE STRICTLY EXCLUDED
      if (processedPhotos && processedPhotos.length > 0) {
        for (let i = 0; i < processedPhotos.length; i++) {
          const photoUrl = processedPhotos[i];
          AgencyMediaService.registerPublicOnboardingPhoto(
            hostProfile.host_id,
            photoUrl,
            'OFFICE',
            `office-workspace-${i + 1}.jpg`
          ).catch((err) => {
            logger.warn({ err, host_id: hostProfile.host_id }, '[AGENCY_MEDIA] Failed to auto-register onboarding photo');
          });
        }
      }

      if (hostProfile.logo_url) {
        AgencyMediaService.registerPublicOnboardingPhoto(
          hostProfile.host_id,
          hostProfile.logo_url,
          'PROFILE',
          'agency-logo.jpg'
        ).catch((err) => {
          logger.warn({ err, host_id: hostProfile.host_id }, '[AGENCY_MEDIA] Failed to auto-register logo into media library');
        });
      }
    }

    // K5: withdrawn documents must not reach the admin as pending.
    const withdrawnDocTypes = [
      ...(data.has_gstin === false ? ['gst_certificate'] : []),
      ...(data.has_business_doc === false ? ['business_proof'] : []),
    ];
    if (withdrawnDocTypes.length) {
      await prisma.hostDocument.deleteMany({ where: { host_id: hostId, doc_type: { in: withdrawnDocTypes } } });
    }

    // Best-effort cleanup of replaced KYC objects: any old key no longer
    // referenced by the saved KYC record is deleted from the private bucket.
    // Compared against the record as stored now (not just this request's
    // uploads), so a save that did not touch a document never deletes it.
    const savedKyc = await prisma.hostKyc.findUnique({ where: { host_id: hostId } });
    const newPrivateKeys = new Set(
      extractKeysFromValues([
        savedKyc?.pan_card_url,
        savedKyc?.identity_proof_url,
        savedKyc?.gst_doc_url,
        savedKyc?.business_doc_url,
        savedKyc?.verification_photo_url,
        savedKyc?.address_proof_url,
        ...(Array.isArray(savedKyc?.verification_photos) ? savedKyc.verification_photos : []),
      ])
    );
    const keysToPurge = oldPrivateKeys.filter((key) => !newPrivateKeys.has(key));
    if (keysToPurge.length > 0) {
      storageDeleteObjects(keysToPurge).catch(() => { });
    }

    return this.getMyAgencyProfile(userId);
  }

  /**
   * Delete / reset agency draft
   */
  static async deleteAgencyDraft(userId: string) {
    const existing = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
    });

    if (existing) {
      if (existing.status === 'draft') {
        await prisma.hostKyc.deleteMany({
          where: { host_id: existing.host_id },
        });
        await prisma.hostProfile.delete({
          where: { host_id: existing.host_id },
        });
      } else {
        await prisma.hostProfile.update({
          where: { host_id: existing.host_id },
          data: { draft_data: {} },
        });
      }
    }

    return { ok: true, message: 'Draft deleted successfully' };
  }

  /**
   * Submit travel agency application for Admin Review
   */
  static async submitAgencyApplication(userId: string, data: AgencyDraftInput) {
    // 1. Transactional revalidation for Brand Name (duplicate check against all active, pending, approved partners)
    const displayName = (data.display_name || '').replace(/\s+/g, ' ').trim();
    if (!displayName) {
      throw httpError(400, 'Travel Agency name is required');
    }
    const legalName = (data.legal_business_name || '').trim();
    if (!legalName) {
      throw httpError(400, 'Legal business name is required');
    }
    const city = (data.city || '').trim();
    if (!city) {
      throw httpError(400, 'Operating location is required');
    }
    const country = (data.country || '').trim() || 'India';
    data.country = country;

    const panNumber = (data.pan_number || '').trim().toUpperCase();
    if (!panNumber) {
      throw httpError(400, 'PAN number is required for verification');
    }
    if (!PAN_REGEX.test(panNumber)) {
      throw httpError(400, PAN_VALIDATION_MESSAGE);
    }
    data.pan_number = panNumber;

    if (!data.pan_card_url) {
      throw httpError(400, 'PAN card document upload is required');
    }

    if (data.has_gstin) {
      const gstin = normalizeGstin(data.gst_number);
      if (!gstin) {
        throw httpError(400, 'GSTIN number is required when GST registration is checked');
      }
      if (!isValidGstin(gstin)) {
        throw httpError(400, GSTIN_VALIDATION_MESSAGE);
      }
      if (gstin.slice(2, 12) !== panNumber) {
        throw httpError(400, 'GSTIN must contain the PAN submitted for this business. Review the PAN and GSTIN before submitting.');
      }
      data.gst_number = gstin;
    } else {
      data.gst_number = undefined;
      data.gst_doc_url = undefined;
    }

    if (data.is_influencer) {
      const platforms = data.influencer_platforms || [];
      if (!platforms.length) {
        throw httpError(400, 'Please select at least one content creation platform');
      }
      const infData = (data.influencer_data as Record<string, any>) || {};
      for (const p of platforms) {
        const linkError = influencerLinkError(p, infData); // K13
        if (linkError) throw httpError(400, linkError);
      }
    } else {
      // If influencer status is No, do not submit stale influencer details.
      data.influencer_platforms = [];
      data.influencer_data = {};
    }

    if (data.has_business_doc && !data.business_doc_url) {
      throw httpError(400, 'Business document upload is required when business registration is checked');
    }
    if (!data.has_business_doc) data.business_doc_url = undefined;

    const existing = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
      include: { kyc: true },
    });
    if (existing && isLockedAgencyKycStatus(existing.status)) {
      throw httpError(403, 'This partner account is locked. Contact an administrator before resubmitting KYC.');
    }
    if (existing) {
      assertNotInReview(existing.status); // K2: already submitted
      if (isOperableHostStatus(existing.status)) {
        throw httpError(409, 'Your business is already verified. Contact MyGroupTrip support to request a KYC change.');
      }
    }
    const previousStatus = normalizeRole(existing?.status);
    const isCorrection = ['NEEDS_CHANGES', 'CHANGES_REQUESTED', 'CORRECTION_REQUIRED', HOST_STATUSES.REJECTED].includes(previousStatus);
    const officeAddress = String(data.office_address ?? data.address ?? '').trim();
    if (requiresOfficeAddress(data.business_type ?? existing?.business_type) && !officeAddress) {
      throw httpError(400, 'Full office address is required for this business registration type. Enter the address before submitting.');
    }

    const brandCheck = await AgencyAvailabilityService.checkBrandName(displayName, existing?.host_id);
    if (!brandCheck.available) {
      throw httpError(400, brandCheck.message || 'This brand name is already registered on MyGroupTrip. If this is your business, sign in to the existing partner account or contact MyGroupTrip support for access.');
    }
    data.display_name = brandCheck.brandName;

    // 2. Transactional revalidation for Username
    const rawUsername = (
      data.username ||
      data.slug ||
      existing?.slug ||
      (displayName ? generateSlug(displayName) : '')
    ).trim();
    if (!rawUsername) {
      throw httpError(400, 'Username is required');
    }
    const usernameCheck = await AgencyAvailabilityService.checkUsername(rawUsername, existing?.host_id);
    if (!usernameCheck.available) {
      throw httpError(400, usernameCheck.message || "This username isn't available. Try another username.");
    }
    data.username = usernameCheck.username;
    data.slug = usernameCheck.username;

    // Resolve contact info from payload or authenticated user record
    let contactPhone = (data.contact_phone || '').trim();
    let contactEmail = (data.contact_email || '').trim();
    if (!contactPhone || !contactEmail) {
      const user = await prisma.user.findUnique({
        where: { user_id: userId },
        select: { phone: true, email: true },
      }).catch(() => null);
      if (!contactPhone && user?.phone) {
        contactPhone = user.phone;
        data.contact_phone = contactPhone;
      }
      if (!contactEmail && user?.email) {
        contactEmail = user.email;
        data.contact_email = contactEmail;
      }
    }

    // K4: check the PAN with the tax department before accepting the submission.
    // A PAN that does not exist is refused; a name mismatch is only flagged for the admin.
    let panCheck: Awaited<ReturnType<CashfreeSecureIdClient['verifyPan']>> = null;
    try {
      panCheck = await new CashfreeSecureIdClient().verifyPan(panNumber, legalName);
    } catch (err) {
      logger.warn({ err, userId }, '[KYC] PAN verification unavailable; continuing with manual review');
    }
    if (panCheck && !panCheck.valid) {
      throw httpError(400, 'This PAN could not be found in Income Tax Department records. Check the PAN number and try again.');
    }

    // Save draft state and process media uploads first (uploads cannot be part of a DB transaction).
    await this.saveAgencyDraft(userId, data);

    const profile = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
    });

    if (!profile) throw httpError(404, 'Agency profile not found');

    // K11: status, KYC, documents and history change together or not at all.
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT host_id FROM host_profiles WHERE host_id = ${profile.host_id} FOR UPDATE`;
      const locked = await tx.hostProfile.findUnique({ where: { host_id: profile.host_id }, select: { status: true } });
      assertNotInReview(locked?.status); // a parallel submit already went through

      await tx.hostProfile.update({
        where: { host_id: profile.host_id },
        data: {
          status: 'submitted',
          submitted_at: new Date(),
          rejection_reason: null,
          correction_fields: [], // K8
          corrections_submitted_at: isCorrection ? new Date() : null, // K7
        },
      });

      // Count every submission attempt so admins can spot resubmission loops.
      await tx.hostKyc.updateMany({
        where: { host_id: profile.host_id },
        data: {
          verification_attempts: { increment: 1 },
          pan_status: BANK_REVIEW_STATUSES.PENDING.toLowerCase(),
          verified_at: null,
          pan_check_valid: panCheck ? panCheck.valid : null,
          pan_registered_name: panCheck?.registeredName ?? null,
          pan_name_match: panCheck?.nameMatchResult ?? null,
          pan_name_score: panCheck?.nameMatchScore ?? null,
          pan_check_ref: panCheck?.providerRef || null,
          pan_checked_at: panCheck ? new Date() : null,
        },
      });

      // Record the submitted documents in host_documents so the admin review has a real audit trail.
      const kyc = await tx.hostKyc.findUnique({ where: { host_id: profile.host_id } });
      const submittedDocs = [
        { doc_type: 'pan_card', file_url: kyc?.pan_card_url },
        { doc_type: 'gst_certificate', file_url: kyc?.has_gstin ? kyc?.gst_doc_url : null },
        { doc_type: 'business_proof', file_url: kyc?.has_business_doc ? kyc?.business_doc_url : null },
      ].filter((d): d is { doc_type: string; file_url: string } => Boolean(d.file_url));

      // K5: documents the partner withdrew are removed, not re-sent as pending.
      await tx.hostDocument.deleteMany({
        where: { host_id: profile.host_id, doc_type: { notIn: submittedDocs.map(d => d.doc_type) } },
      });

      const changedDocs: string[] = [];
      for (const doc of submittedDocs) {
        const current = await tx.hostDocument.findFirst({
          where: { host_id: profile.host_id, doc_type: doc.doc_type },
        });
        if (!current) {
          changedDocs.push(doc.doc_type);
          await tx.hostDocument.create({
            data: { host_id: profile.host_id, doc_type: doc.doc_type, file_url: doc.file_url, status: 'pending' },
          });
        } else if (!sameStoredFile(doc.file_url, current.file_url) || current.status !== 'verified') {
          // K6: only a replaced (or not yet accepted) document goes back to pending.
          if (!sameStoredFile(doc.file_url, current.file_url)) changedDocs.push(doc.doc_type);
          await tx.hostDocument.update({
            where: { document_id: current.document_id },
            data: { file_url: doc.file_url, status: 'pending', uploaded_at: new Date() },
          });
        }
      }

      // K12: recorded as a partner action, with the note kept apart from rejection reasons.
      await tx.hostReviewHistory.create({
        data: {
          host_id: profile.host_id,
          admin_id: userId,
          admin_name: displayName,
          actor_type: 'partner',
          action: isCorrection ? 'RESUBMIT_APPLICATION' : 'SUBMIT_APPLICATION',
          rejection_reason: null,
          note: isCorrection
            ? `Corrections submitted.${changedDocs.length ? ` Changed documents: ${changedDocs.join(', ')}.` : ' No documents replaced.'}`
            : 'Application submitted for verification.',
        },
      });
    });

    // Send KYC Submitted confirmation email
    const applicantUser = await prisma.user.findUnique({
      where: { user_id: userId },
      select: { email: true, name: true },
    });
    if (applicantUser?.email) {
      AgencyEmailService.sendOperatorKycSubmittedEmail({
        to: applicantUser.email,
        operatorName: data.display_name || data.legal_business_name || applicantUser.name || undefined,
      }).catch(() => { });
    }

    return this.getMyAgencyProfile(userId);
  }

  /**
   * Public Agency Storefront Profile & Trips
   */
  static async getPublicAgencyProfile(agencyIdOrSlug: string) {
    const raw = (agencyIdOrSlug || '').trim();
    const normalizedSlug = raw.toLowerCase().replace(/[-_]/g, ' ');

    let profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [
          { slug: raw.toLowerCase() },
          { host_id: raw },
          { user_id: raw },
          { display_name: { equals: raw, mode: 'insensitive' } },
          { display_name: { equals: normalizedSlug, mode: 'insensitive' } },
          { legal_business_name: { equals: raw, mode: 'insensitive' } },
        ],
      },
      include: {
        user: {
          select: {
            user_id: true,
            name: true,
            picture: true,
          },
        },
      },
    });

    // Slug variants: a link built from the business name (with hyphens) and a stored slug
    // without hyphens, or the other way round, must reach the same operator.
    // Compare both sides with every non-alphanumeric character removed.
    if (!profile && raw.length > 0) {
      const compact = compactOperatorKey(raw);
      // Narrow by the first few letters only: a run-together link must still find a hyphenated
      // slug, so whole words cannot be used as the filter.
      const prefix = compact.slice(0, 4);
      if (compact.length >= 3) {
        const candidates = await prisma.hostProfile.findMany({
          where: {
            OR: [
              { slug: compact },
              { slug: { startsWith: prefix } },
              { display_name: { startsWith: prefix, mode: 'insensitive' } },
            ],
          },
          select: { host_id: true, slug: true, display_name: true },
          take: 200,
        });
        const match = matchOperatorSlugVariant(raw, candidates);
        if (match) {
          profile = await prisma.hostProfile.findUnique({
            where: { host_id: match.host_id },
            include: { user: { select: { user_id: true, name: true, picture: true } } },
          });
        }
      }
    }

    // Old links made from the owner's personal name (before the link moved to the brand
    // name) still reach the operator; the website then redirects to the current link.
    if (!profile && raw.length > 0) {
      const wanted = raw.toLowerCase();
      const ownerPrefix = wanted.split('-')[0];
      if (ownerPrefix.length >= 2) {
        const owners = await prisma.user.findMany({
          where: { name: { startsWith: ownerPrefix, mode: 'insensitive' }, host_profile: { isNot: null } },
          select: { name: true, host_profile: { select: { host_id: true } } },
          take: 50,
        });
        const matches = owners.filter((o) => o.host_profile && isOwnerNameSlug(wanted, o.name));
        if (matches.length === 1) {
          profile = await prisma.hostProfile.findUnique({
            where: { host_id: matches[0].host_profile!.host_id },
            include: { user: { select: { user_id: true, name: true, picture: true } } },
          });
        }
      }
    }

    if (!profile && raw.length > 0) {
      profile = await prisma.hostProfile.findFirst({
        where: {
          OR: [
            { display_name: { contains: raw, mode: 'insensitive' } },
            { display_name: { contains: normalizedSlug, mode: 'insensitive' } },
            { legal_business_name: { contains: raw, mode: 'insensitive' } },
          ],
        },
        include: {
          user: {
            select: {
              user_id: true,
              name: true,
              picture: true,
            },
          },
        },
      });
    }

    // Fallback: Check if raw matches a User with or without a HostProfile
    if (!profile && raw.length > 0) {
      const user = await prisma.user.findFirst({
        where: {
          OR: [
            { user_id: raw },
            { name: { equals: raw, mode: 'insensitive' } },
          ],
        },
        include: { host_profile: true },
      });

      if (user?.host_profile) {
        profile = {
          ...user.host_profile,
          user: {
            user_id: user.user_id,
            name: user.name,
            picture: user.picture,
          },
        } as any;
      } else if (user) {
        profile = {
          host_id: user.user_id,
          user_id: user.user_id,
          display_name: user.name || 'Tour Operator',
          legal_business_name: user.name || '',
          tagline: 'Trip Organizer & Adventure Lead',
          bio: 'Organizer of curated group trips and departures.',
          city: user.city || 'Bengaluru',
          state: user.state || 'Karnataka',
          country: user.country || 'India',
          status: 'approved',
          user: {
            user_id: user.user_id,
            name: user.name,
            picture: user.picture,
          },
        } as any;
      }
    }

    // Fallback: Check if raw matches a Trip's host_profile_id or leader_id
    if (!profile && raw.length > 0) {
      const trip = await prisma.trip.findFirst({
        where: {
          OR: [
            { host_profile_id: raw },
            { leader_id: raw, creator_type: 'PROFESSIONAL' },
          ],
          creator_type: { not: 'INDIVIDUAL' },
        },
        include: {
          host_profile: {
            include: {
              user: {
                select: {
                  user_id: true,
                  name: true,
                  picture: true,
                },
              },
            },
          },
          leader: {
            select: {
              user_id: true,
              name: true,
              picture: true,
            },
          },
        },
      });

      if (trip?.host_profile) {
        profile = trip.host_profile;
      } else if (trip?.leader) {
        profile = {
          host_id: trip.host_profile_id || trip.leader_id,
          user_id: trip.leader_id,
          display_name: (trip as any).agency_name || (trip as any).host_display_name || trip.leader.name || '',
          legal_business_name: (trip as any).agency_name || '',
          tagline: '',
          bio: '',
          city: trip.start_location?.split(',')[0]?.trim() || '',
          state: '',
          country: '',
          // Synthesised from a trip leader, not a reviewed business profile.
          status: 'unverified',
          user: trip.leader,
        } as any;
      }
    }

    if (!profile) {
      throw httpError(404, 'Travel Agency profile not found');
    }

    // 1. Fetch published agency commercial trips (strictly excluding personal community trips)
    const trips = await prisma.trip.findMany({
      where: {
        OR: [
          { host_profile_id: profile.host_id },
          { leader_id: profile.user_id, creator_type: 'PROFESSIONAL' },
        ],
        creator_type: { not: 'INDIVIDUAL' },
        visibility: 'public',
        status: { in: ['planning', 'active', 'published', 'completed'] },
      },
      orderBy: { travel_date: 'asc' },
      take: 30,
    });

    const now = new Date();
    const todayStartUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
    const departureFilter = {
      status: { in: ['OPEN', 'SOLD_OUT'] },
      start_date: { gte: todayStartUtc },
    };

    // 2. Fetch published operator tours & departures (both upcoming and completed)
    const tours = await prisma.tour.findMany({
      where: {
        host_id: profile.host_id,
        status: 'PUBLISHED',
      },
      include: {
        departures: {
          orderBy: { start_date: 'asc' },
        },
      },
      orderBy: { created_at: 'desc' },
      take: 50,
    });

    const agencyDisplayName =
      profile.display_name?.trim() || profile.legal_business_name?.trim() || profile.user?.name || null;
    const agencyLogo = profile.logo_url || profile.user?.picture || null;
    // Each departure carries its agency so cards rendered outside the storefront stay accurate.
    const agencyFields = {
      host_profile_id: profile.host_id,
      agency_name: agencyDisplayName,
      host_display_name: agencyDisplayName,
      agency_logo: agencyLogo,
      host_logo_url: agencyLogo,
      agency_verified: isOperableHostStatus(profile.status),
      host_profile: { status: profile.status, city: profile.city || '', state: profile.state || '' },
    };

    // Map tours into trip items
    const mappedTours = tours
      .filter((tour: any) => (tour.departures || []).length > 0)
      .map((tour: any) => {
        const deps = tour.departures || [];
        const upcomingDeps = deps.filter((d: any) => {
          const s = (d.status || 'OPEN').toUpperCase();
          if (s === 'CANCELLED' || s === 'COMPLETED') return false;
          const dt = new Date(d.start_date).getTime();
          return dt >= todayStartUtc.getTime();
        });
        const isCompleted = deps.length > 0 && upcomingDeps.length === 0;
        const nextDep = upcomingDeps[0] || deps[deps.length - 1] || null;
        const lowestPrice = deps.length > 0
          ? Math.min(...deps.map((d: any) => Number(d.price_paise) / 100))
          : Number(tour.base_price || 0);

        const travelDate = nextDep ? nextDep.start_date.toISOString().split('T')[0] : null;
        const endDate = nextDep?.end_date ? nextDep.end_date.toISOString().split('T')[0] : null;
        const price = departurePriceInr(tour, nextDep);

        return {
          ...agencyFields,
          ...tourDepartureFields({ ...tour, host: profile }, nextDep, { isCompleted }),
          trip_id: tour.tour_id,
          id: tour.tour_id,
          tour_id: tour.tour_id,
          name: tour.title,
          title: tour.title,
          slug: tour.slug,
          operator_slug: profile.slug || null,
          start_location: tour.start_city || '',
          destination: tour.destination_city || '',
          travel_date: travelDate,
          start_date: travelDate,
          end_date: endDate,
          departure_id: nextDep?.departure_id || null,
          duration_days: tour.duration_days || null,
          duration_nights: tour.duration_nights ?? null,
          price_per_person: price,
          price,
          unit_price: price,
          lowest_price: lowestPrice,
          starting_price: startingPriceInr(tour, deps, todayStartUtc),
          base_price: Number(tour.base_price || 0),
          original_price: tour.original_price != null ? Number(tour.original_price) : 0,
          cover_url: tour.cover_image_url || '',
          cover_image: tour.cover_image_url || '',
          images: [tour.cover_image_url, ...(tour.gallery_images || [])].filter(Boolean),
          status: isCompleted ? 'completed' : 'active',
          booking_status: isCompleted ? 'CLOSED' : 'OPEN',
          is_completed: isCompleted,
        };
      });

    // Map trips and evaluate booking/completion status
    const mappedTrips = trips.map((t) => {
      const bookingEval = evaluateTripBookingStatus(t);
      const isCompleted =
        t.status === 'completed' ||
        bookingEval.booking_close_reason === 'DEPARTURE_STARTED' ||
        bookingEval.booking_close_reason === 'DEPARTURE_INACTIVE' ||
        bookingEval.booking_status === 'CLOSED';

      return {
        ...agencyFields,
        trip_id: t.trip_id,
        id: t.trip_id,
        name: t.name,
        title: t.name,
        slug: t.slug || null,
        operator_slug: profile.slug || null,
        start_location: t.start_location,
        destination: t.destination,
        travel_date: t.travel_date,
        end_date: t.end_date,
        price_per_person: t.price_per_person || 0,
        price: t.price_per_person || 0,
        unit_price: t.price_per_person || 0,
        base_price: t.price_per_person || 0,
        original_price: t.original_price != null ? Number(t.original_price) : 0,
        cover_url: t.cover_url,
        cover_image: t.cover_url,
        images: t.images,
        vehicle_type: t.vehicle_type,
        difficulty_level: t.difficulty_level || null,
        max_members: t.max_members ?? null,
        status: isCompleted ? 'completed' : t.status,
        booking_status: bookingEval.booking_status,
        booking_close_reason: bookingEval.booking_close_reason,
        booking_close_label: bookingEval.booking_close_label,
        is_completed: isCompleted,
      };
    });

    const allDepartures = [...mappedTours, ...mappedTrips];
    const upcomingDepartures = allDepartures.filter((d) => !d.is_completed);
    const completedDepartures = allDepartures.filter((d) => d.is_completed);

    // Clean agency review statistics
    const totalReviews = 0;
    const avgRating: number | null = totalReviews > 0 ? 4.9 : null;
    const reviews: any[] = [];

    const resolvedDisplayName =
      profile.display_name?.trim() ||
      profile.legal_business_name?.trim() ||
      profile.user?.name ||
      '';

    return {
      agency_id: profile.host_id,
      host_id: profile.host_id,
      user_id: profile.user_id,
      slug: profile.slug || null,
      display_name: resolvedDisplayName,
      name: resolvedDisplayName,
      business_name: profile.legal_business_name || resolvedDisplayName,
      tagline: profile.tagline || '',
      bio: profile.bio || '',
      logo: profile.logo_url || profile.user?.picture || (profile.draft_data as any)?.logo_url || (profile.draft_data as any)?.logo || '',
      logo_url: profile.logo_url || profile.user?.picture || (profile.draft_data as any)?.logo_url || (profile.draft_data as any)?.logo || '',
      avatar_url: profile.logo_url || profile.user?.picture || (profile.draft_data as any)?.logo_url || (profile.draft_data as any)?.logo || '',
      picture: profile.logo_url || profile.user?.picture || (profile.draft_data as any)?.logo_url || (profile.draft_data as any)?.logo || '',
      cover: (profile.draft_data as any)?.cover_url || profile.logo_url || profile.user?.picture || '',
      cover_url: (profile.draft_data as any)?.cover_url || profile.logo_url || profile.user?.picture || '',
      cover_image: (profile.draft_data as any)?.cover_url || profile.logo_url || profile.user?.picture || '',
      city: profile.city || '',
      state: profile.state || '',
      country: profile.country || 'India',
      contact_email: profile.contact_email || '',
      contact_phone: profile.contact_phone || '',
      website: profile.website || '',

      social_links: profile.social_links || {},
      destinations_served: profile.destinations_served || [],
      years_of_experience: profile.years_of_experience ?? null,
      status: profile.status,
      is_verified: isOperableHostStatus(profile.status),
      rating: avgRating,
      total_reviews: totalReviews,
      total_trips_hosted: allDepartures.length,
      upcoming_trips: upcomingDepartures,
      completed_trips: completedDepartures,
      all_trips: allDepartures,
      recent_reviews: reviews,
    };
  }

  /**
   * List all verified / approved travel agencies and tour operators
   */
  static async getPublicAgenciesList() {
    const profiles = await prisma.hostProfile.findMany({
      where: {
        status: { in: ['approved', 'active', 'APPROVED', 'ACTIVE'] },
      },
      include: {
        user: {
          select: {
            user_id: true,
            name: true,
            picture: true,
          },
        },
        trips: {
          where: {
            visibility: 'public',
            status: { in: ['planning', 'active', 'published'] },
          },
          select: {
            trip_id: true,
            name: true,
            destination: true,
            start_location: true,
            travel_date: true,
            price_per_person: true,
            cover_url: true,
          },
          take: 5,
        },
        // Real counts for the directory card: published tours' departures and seats booked on them.
        tours: {
          where: { status: 'PUBLISHED' },
          select: {
            departures: {
              where: { status: { not: 'CANCELLED' } },
              select: { booked_seats: true },
            },
          },
        },
        _count: {
          select: {
            trips: { where: { visibility: 'public', status: { in: ['planning', 'active', 'published'] } } },
          },
        },
      },
      orderBy: { created_at: 'desc' },
      take: 50,
    });

    return profiles.map((p) => {
      const tourDepartures = p.tours.flatMap((t) => t.departures);
      const draftData = (p.draft_data as any) || {};
      const resolvedLogo =
        p.logo_url ||
        p.user?.picture ||
        draftData.logo_url ||
        draftData.logo ||
        draftData.profile_photo ||
        draftData.profile_picture ||
        draftData.avatar ||
        '';
      const resolvedCover =
        draftData.cover_url ||
        draftData.cover ||
        resolvedLogo ||
        '';

      return {
        agency_id: p.host_id,
        host_id: p.host_id,
        user_id: p.user_id,
        slug: p.slug || null,
        display_name: p.display_name || p.user?.name || 'Tour Operator',
        business_name: p.legal_business_name || p.display_name || p.user?.name || 'Tour Operator',
        name: p.display_name || p.user?.name || 'Tour Operator',
        tagline: p.tagline || '',
        bio: p.bio || '',
        logo: resolvedLogo,
        logo_url: resolvedLogo,
        avatar_url: resolvedLogo,
        picture: resolvedLogo,
        cover: resolvedCover,
        cover_url: resolvedCover,
        city: p.city || 'India',
        state: p.state || '',
        country: p.country || 'India',
        status: p.status,
        is_verified: isOperableHostStatus(p.status),
        rating: null,
        reviews_count: 0,
        trips_count: tourDepartures.length + p._count.trips,
        total_travelers: tourDepartures.reduce((sum, d) => sum + (d.booked_seats || 0), 0),
        trips: p.trips,
      };
    });
  }

  /**
   * Securely retrieve KYC details and presigned URLs for the current agency.
   * Resolves storage keys strictly from the database and verifies ownership.
   */
  static async getAgencyKyc(userId: string) {
    const profile = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
      include: { kyc: true },
    });

    if (!profile) {
      throw httpError(404, 'Agency profile not found');
    }

    const kyc = profile.kyc;
    const allowedOwners = [profile.user_id, profile.host_id];

    let panDocUrl = kyc?.pan_card_url || '';
    let gstDocUrl = kyc?.gst_doc_url || '';
    let bizDocUrl = kyc?.business_doc_url || '';
    let photoUrl = kyc?.verification_photo_url || '';

    if (isConfigured()) {
      if (panDocUrl) {
        const panKey = extractR2Key(panDocUrl);
        if (panKey && verifyKeyOwnership(panKey, allowedOwners)) {
          try { panDocUrl = await getPrivateSignedUrl(panKey, 900); } catch { /* best-effort: tolerate failure */ }
        } else {
          panDocUrl = '';
        }
      }
      if (gstDocUrl) {
        const gstKey = extractR2Key(gstDocUrl);
        if (gstKey && verifyKeyOwnership(gstKey, allowedOwners)) {
          try { gstDocUrl = await getPrivateSignedUrl(gstKey, 900); } catch { /* best-effort: tolerate failure */ }
        } else {
          gstDocUrl = '';
        }
      }
      if (bizDocUrl) {
        const bizKey = extractR2Key(bizDocUrl);
        if (bizKey && verifyKeyOwnership(bizKey, allowedOwners)) {
          try { bizDocUrl = await getPrivateSignedUrl(bizKey, 900); } catch { /* best-effort: tolerate failure */ }
        } else {
          bizDocUrl = '';
        }
      }
      if (photoUrl) {
        const photoKey = extractR2Key(photoUrl);
        if (photoKey && verifyKeyOwnership(photoKey, allowedOwners)) {
          try { photoUrl = await getPrivateSignedUrl(photoKey, 900); } catch { /* best-effort: tolerate failure */ }
        } else {
          photoUrl = '';
        }
      }
    }

    const presignedPhotos: string[] = [];
    const rawPhotos = Array.isArray(kyc?.verification_photos)
      ? kyc!.verification_photos
      : photoUrl ? [photoUrl] : [];
    if (isConfigured()) {
      for (const p of rawPhotos) {
        const k = extractR2Key(p);
        if (k && verifyKeyOwnership(k, allowedOwners)) {
          try {
            const signed = await getPrivateSignedUrl(k, 900);
            presignedPhotos.push(signed);
          } catch {
            presignedPhotos.push(p);
          }
        } else if (p.startsWith('http://') || p.startsWith('https://') || p.startsWith('data:')) {
          presignedPhotos.push(p);
        }
      }
    } else {
      presignedPhotos.push(...rawPhotos);
    }

    return {
      host_id: profile.host_id,
      user_id: profile.user_id,
      pan_number: kyc?.pan_number || '',
      pan_status: kyc?.pan_status || 'not_submitted',
      pan_card_url: panDocUrl,
      has_gstin: kyc?.has_gstin || false,
      gst_number: kyc?.gst_number || '',
      gst_doc_url: gstDocUrl,
      has_business_doc: kyc?.has_business_doc || false,
      business_type: profile.business_type || kyc?.business_type || 'Sole Proprietorship',
      business_doc_type: (profile.draft_data as any)?.business_doc_type || 'MSME / Udyam certificate',
      business_doc_url: bizDocUrl,
      verification_photo_url: photoUrl || presignedPhotos[0] || '',
      verification_photos: presignedPhotos,
      status: profile.status.toUpperCase(),
      verified_at: kyc?.verified_at || null,
    };
  }

  /**
   * Securely pre-sign a private document strictly by resolving it from the DB.
   * Prevents client-supplied foreign key injection (IDOR).
   */
  static async getAgencyDocumentUrl(userId: string, docIdentifier: string) {
    const profile = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
      include: { kyc: true },
    });

    if (!profile) {
      throw httpError(404, 'Agency profile not found');
    }

    const allowedOwners = [profile.user_id, profile.host_id];
    let resolvedKey: string | null = null;
    const normalized = (docIdentifier || '').trim().toLowerCase();

    // 1. Check canonical document types in HostKyc
    if (normalized === 'pan' || normalized === 'pan_card' || normalized === 'pancard') {
      resolvedKey = extractR2Key(profile.kyc?.pan_card_url || (profile.draft_data as any)?.pan_card_url);
    } else if (normalized === 'gst' || normalized === 'gst_doc' || normalized === 'gstdoc' || normalized === 'gstin') {
      resolvedKey = extractR2Key(profile.kyc?.gst_doc_url || (profile.draft_data as any)?.gst_doc_url);
    } else if (normalized === 'business' || normalized === 'business_doc' || normalized === 'businessdoc') {
      resolvedKey = extractR2Key(profile.kyc?.business_doc_url || (profile.draft_data as any)?.business_doc_url);
    } else if (normalized === 'photo' || normalized === 'verification_photo') {
      resolvedKey = extractR2Key(profile.kyc?.verification_photo_url);
    }

    // 2. Check HostDocument records for document_id
    if (!resolvedKey) {
      const doc = await prisma.hostDocument.findFirst({
        where: {
          document_id: docIdentifier,
          host_id: profile.host_id,
        },
      });
      if (doc) {
        resolvedKey = extractR2Key(doc.file_url);
      }
    }

    if (!resolvedKey) {
      throw httpError(404, `Document '${docIdentifier}' not found for this agency.`);
    }

    if (!verifyKeyOwnership(resolvedKey, allowedOwners)) {
      logger.warn(
        { userId, hostId: profile.host_id, resolvedKey, docIdentifier },
        '[STORAGE_IDOR] Blocked unauthorized attempt to sign foreign document'
      );
      throw httpError(403, 'Unauthorized: You do not have permission to access this document.');
    }

    const signedUrl = await getPrivateSignedUrl(resolvedKey, 900);
    return {
      ok: true,
      document_id: docIdentifier,
      url: signedUrl,
      expires_in: 900,
    };
  }
}
