import { assertCashfreeEnvironment } from '../environment.js';
import { env } from '../../../config/env.js';
import { prisma } from '../../../shared/database/prisma.client.js';
import { httpError } from '../../../utils/httpError.js';
import { formatCashfreeVendorId } from '../../../utils/ids.js';
import { safeVendor } from './status.js';

export { formatCashfreeVendorId };

export interface CashfreeVendorPayload {
  vendor_id: string;
  status: 'ACTIVE' | 'INACTIVE';
  name: string;
  email: string;
  phone: string;
  verify_account?: boolean;
  dashboard_access?: boolean;
  schedule_option?: number;
  bank?: {
    account_number: string;
    account_holder: string;
    ifsc: string;
  };
  kyc_details?: {
    account_type: 'BUSINESS' | 'INDIVIDUAL';
    business_type: string;
    pan?: string;
    gst?: string;
  };
}

export function buildCashfreeVendorPayload(profile: any): CashfreeVendorPayload {
  if (!profile) throw httpError(404, 'Host profile not found.');

  const draftData = (profile.draft_data as any) || {};
  const isOldVndId = typeof draftData.cashfree_vendor_id === 'string' &&
    (draftData.cashfree_vendor_id.startsWith('vnd_') || draftData.cashfree_vendor_id.startsWith('v_'));

  const vendorId = (!isOldVndId && draftData.cashfree_vendor_id) || formatCashfreeVendorId(profile.host_id);

  const name = (
    profile.legal_business_name ||
    profile.kyc?.business_name ||
    profile.display_name ||
    profile.user?.name ||
    'Verified Partner'
  ).trim().slice(0, 100);

  const email = (profile.contact_email || profile.user?.email || '').trim();
  if (!email || !email.includes('@')) {
    throw httpError(400, 'Host profile must have a valid contact email to sync to Cashfree.');
  }

  const rawPhone = (profile.contact_phone || profile.user?.phone || '').replace(/\D/g, '');
  const phone = rawPhone.length >= 10 ? rawPhone.slice(-10) : '';
  if (!phone || phone.length < 10) {
    throw httpError(400, 'Host profile must have a valid 10-digit contact phone number to sync to Cashfree.');
  }

  // Find primary or verified bank account
  const activeBanks = Array.isArray(profile.bank_accounts)
    ? profile.bank_accounts.filter((b: any) => !b.is_deleted)
    : [];

  const primaryBank =
    activeBanks.find((b: any) => b.is_primary && b.verification_status === 'verified') ||
    activeBanks.find((b: any) => b.verification_status === 'verified') ||
    activeBanks.find((b: any) => b.is_primary) ||
    activeBanks[0] ||
    (draftData.bank_account_number
      ? {
        bank_account_number: draftData.bank_account_number,
        ifsc_code: draftData.ifsc_code,
        account_holder_name: draftData.account_holder_name || name,
      }
      : null);

  if (!primaryBank || !primaryBank.bank_account_number || !primaryBank.ifsc_code) {
    throw httpError(400, 'Host has no bank account configured. Add and verify a bank account before syncing to Cashfree.');
  }

  const kyc = profile.kyc || {};
  const rawPan = (kyc.pan_number || draftData.pan_number || '').trim().toUpperCase();
  const pan = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(rawPan) ? rawPan : undefined;

  const rawGst = (kyc.gst_number || draftData.gst_number || '').trim().toUpperCase();
  const gst = rawGst.length >= 15 ? rawGst.slice(0, 15) : undefined;

  const rawBiz = (profile.business_type || kyc.business_type || draftData.business_type || '').toLowerCase();
  const isBusiness = Boolean(gst || ['registered_company', 'partnership', 'pvt_ltd', 'private_limited', 'llp'].includes(rawBiz));
  const accountType = isBusiness ? 'BUSINESS' : 'INDIVIDUAL';

  // Cashfree Easy Split accepted business types enum: 'B2B'
  const businessType = 'B2B';

  const kycDetails: CashfreeVendorPayload['kyc_details'] = {
    account_type: accountType,
    business_type: businessType,
    ...(pan ? { pan } : {}),
    ...(gst ? { gst } : {}),
  };

  return {
    vendor_id: vendorId,
    status: 'ACTIVE',
    name,
    email,
    phone,
    verify_account: false,
    dashboard_access: false,
    schedule_option: 1,
    bank: {
      account_number: String(primaryBank.bank_account_number).trim(),
      account_holder: (primaryBank.account_holder_name || name).trim(),
      ifsc: String(primaryBank.ifsc_code).trim().toUpperCase(),
    },
    kyc_details: kycDetails,
  };
}

export class CashfreeEasySplitVendor {
  private static getCredentials() {
    const environment = String(env.CASHFREE_ENVIRONMENT).trim().toUpperCase();
    if (!['SANDBOX', 'PRODUCTION'].includes(environment)) {
      throw httpError(503, 'Cashfree environment is invalid. Please check the server configuration.');
    }
    const id = env.CASHFREE_CLIENT_ID?.trim();
    const secret = env.CASHFREE_CLIENT_SECRET?.trim();
    if (!id || !secret) {
      throw httpError(503, 'Cashfree PG credentials are not configured.');
    }
    const base = environment === 'PRODUCTION' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg';
    return { environment, id, secret, base };
  }

  /**
   * Dynamically onboard or sync a host/agency as a Cashfree Easy Split vendor.
   * Calls POST /pg/easy-split/vendors, or PUT /pg/easy-split/vendors/{vendor_id} if vendor exists.
   */
  static async syncVendorForHost(hostId: string) {
    if (!hostId || typeof hostId !== 'string') {
      throw httpError(400, 'Valid host ID is required.');
    }

    const profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [{ host_id: hostId }, { user_id: hostId }],
      },
      include: {
        user: { select: { user_id: true, name: true, email: true, phone: true } },
        kyc: true,
        bank_accounts: {
          where: { is_deleted: false },
          orderBy: [{ is_primary: 'desc' }, { created_at: 'desc' }],
        },
      },
    });

    if (!profile) {
      throw httpError(404, `Agency or host profile not found for ID: ${hostId}`);
    }

    const payload = buildCashfreeVendorPayload(profile);
    const { id, secret, base, environment } = this.getCredentials();

    const headers = {
      'Content-Type': 'application/json',
      'x-client-id': id,
      'x-client-secret': secret,
      'x-api-version': '2026-01-01',
    };

    let resultData: any = null;
    let actionTaken = 'created';

    // 1. Attempt POST to create vendor
    const postRes = await (assertCashfreeEnvironment(String(env.CASHFREE_ENVIRONMENT).toUpperCase()), fetch)(`${base}/easy-split/vendors`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });

    if (postRes.ok) {
      resultData = await postRes.json();
    } else if (postRes.status === 409 || postRes.status === 400) {
      // Check if error is because vendor already exists
      const errorJson = (await postRes.json().catch(() => ({}))) as any;
      const message = String(errorJson?.message || errorJson?.error || '');
      const isAlreadyExists =
        postRes.status === 409 ||
        message.toLowerCase().includes('already exists') ||
        message.toLowerCase().includes('duplicate');

      if (isAlreadyExists) {
        // 2. Call PATCH /easy-split/vendors/{vendor_id} to update existing vendor.
        // Omit `status` from payload: when a vendor is in BANK_VALIDATION_FAILED or IN_BANK_VALIDATION,
        // Cashfree rejects explicit status changes with "Invalid state. Allowed states are: []".
        const { vendor_id, status: _targetStatus, ...updateFields } = payload;
        const patchRes = await (assertCashfreeEnvironment(String(env.CASHFREE_ENVIRONMENT).toUpperCase()), fetch)(`${base}/easy-split/vendors/${encodeURIComponent(vendor_id)}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify(updateFields),
          signal: AbortSignal.timeout(8000),
        });

        if (!patchRes.ok) {
          const patchError = (await patchRes.json().catch(() => ({}))) as any;
          throw httpError(502, `Failed to update vendor in Cashfree: ${patchError?.message || patchError?.error || patchRes.statusText}`);
        }
        resultData = await patchRes.json();
        actionTaken = 'updated';
      } else {
        throw httpError(postRes.status === 400 ? 400 : 502, `Cashfree rejected vendor creation: ${message || postRes.statusText}`);
      }
    } else {
      if ([401, 403].includes(postRes.status)) {
        throw httpError(502, 'Cashfree credentials or permissions rejected. Check server configuration.');
      }
      throw httpError(502, `Cashfree vendor onboarding error: HTTP ${postRes.status}`);
    }

    const safe = safeVendor(resultData, payload.vendor_id);

    // Save synced vendor id and timestamp in draft_data
    const draftData = (profile.draft_data as any) || {};
    await prisma.hostProfile.update({
      where: { host_id: profile.host_id },
      data: {
        draft_data: {
          ...draftData,
          cashfree_vendor_id: payload.vendor_id,
          cashfree_vendor_synced_at: new Date().toISOString(),
          cashfree_vendor_status: safe.status,
        },
      },
    });

    return {
      success: true,
      action: actionTaken,
      environment,
      vendor_id: payload.vendor_id,
      vendor: safe,
      message: `Partner successfully ${actionTaken} as Cashfree vendor (${payload.vendor_id}).`,
    };
  }

  /**
   * Get vendor details for a specific host by querying Cashfree API.
   */
  static async getVendorForHost(hostId: string) {
    if (!hostId || typeof hostId !== 'string') {
      throw httpError(400, 'Valid host ID is required.');
    }

    const profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [{ host_id: hostId }, { user_id: hostId }],
      },
      select: {
        host_id: true,
        slug: true,
        display_name: true,
        legal_business_name: true,
        draft_data: true,
      },
    });

    if (!profile) {
      throw httpError(404, `Agency or host profile not found for ID: ${hostId}`);
    }

    const draftData = (profile.draft_data as any) || {};
    const isOldVndId = typeof draftData.cashfree_vendor_id === 'string' &&
      (draftData.cashfree_vendor_id.startsWith('vnd_') || draftData.cashfree_vendor_id.startsWith('v_'));
    const vendorId = (!isOldVndId && draftData.cashfree_vendor_id) || formatCashfreeVendorId(profile.host_id);

    const { id, secret, base, environment } = this.getCredentials();
    const res = await (assertCashfreeEnvironment(String(env.CASHFREE_ENVIRONMENT).toUpperCase()), fetch)(`${base}/easy-split/vendors/${encodeURIComponent(vendorId)}`, {
      method: 'GET',
      headers: {
        'x-client-id': id,
        'x-client-secret': secret,
        'x-api-version': '2026-01-01',
      },
      signal: AbortSignal.timeout(6000),
    });

    if (res.status === 404) {
      return {
        configured: true,
        synced: false,
        environment,
        host_id: profile.host_id,
        suggested_vendor_id: vendorId,
        vendor: null,
        message: 'Vendor record does not exist in Cashfree yet.',
      };
    }

    if (!res.ok) {
      throw httpError(502, `Cashfree lookup failed: HTTP ${res.status}`);
    }

    const data = await res.json();
    return {
      configured: true,
      synced: true,
      environment,
      host_id: profile.host_id,
      vendor_id: vendorId,
      vendor: safeVendor(data, vendorId),
    };
  }
}
