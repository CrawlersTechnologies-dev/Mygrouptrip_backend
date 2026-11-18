import { env } from '../../../config/env.js';
import { httpError } from '../../../utils/httpError.js';
import { deriveBankNameFromIfsc } from '../../../utils/bank.js';
import { assertCashfreeEnvironment } from '../environment.js';
import type { ValidateBankAccountParams, ValidateBankAccountResult } from '../../../modules/payments/providers/payment-provider.interface.js';

export interface IfscVerificationResult {
  valid: boolean;
  ifsc: string;
  bank: string;
  branch?: string;
  city?: string;
  state?: string;
  address?: string;
  micr?: string;
  upi?: boolean;
  neft?: boolean;
  imps?: boolean;
  rtgs?: boolean;
  message?: string;
}


export interface PanVerificationResult {
  /** valid = PAN exists at the tax department */
  valid: boolean;
  registeredName: string | null;
  nameMatchResult: string | null;
  nameMatchScore: number | null;
  providerRef: string;
  message: string;
}

const ifscCache = new Map<string, IfscVerificationResult>();

/** Cashfree Secure ID only. No Payment Gateway or legacy Razorpay credentials. */
export class CashfreeSecureIdClient {
  async validateBankAccount(params: ValidateBankAccountParams): Promise<ValidateBankAccountResult> {
    // Basic format validation before making external call or credential check
    const cleanAccount = String(params.accountNumber || '').replace(/\D/g, '');
    const cleanIfsc = String(params.ifsc || '').trim().toUpperCase();

    if (!cleanAccount || cleanAccount.length < 8) {
      return {
        status: 'rejected',
        rejectionReason: 'Invalid bank account number: must be at least 8 digits.',
      };
    }

    if (!cleanIfsc || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
      return {
        status: 'rejected',
        rejectionReason: 'Invalid IFSC code format (must be 11 characters like HDFC0001234).',
      };
    }

    const clientId = (process.env.CASHFREE_VERIFICATION_CLIENT_ID || env.CASHFREE_VERIFICATION_CLIENT_ID || '').trim();
    const clientSecret = (process.env.CASHFREE_VERIFICATION_CLIENT_SECRET || env.CASHFREE_VERIFICATION_CLIENT_SECRET || '').trim();

    if (!clientId || !clientSecret) {
      throw httpError(503, 'Cashfree Secure ID credentials are not configured. Please contact support.');
    }

    const rawEnv = (
      process.env.CASHFREE_VERIFICATION_ENVIRONMENT ||
      env.CASHFREE_VERIFICATION_ENVIRONMENT ||
      'SANDBOX'
    ).toUpperCase();

    assertCashfreeEnvironment(rawEnv);
    const verificationBaseUrl =
      rawEnv === 'PRODUCTION'
        ? 'https://api.cashfree.com/verification'
        : 'https://sandbox.cashfree.com/verification';

    const endpoint = `${verificationBaseUrl}/bank-account/sync`;

    try {
      const reqBody: Record<string, string> = {
        bank_account: cleanAccount,
        ifsc: cleanIfsc,
      };
      if (params.name?.trim()) {
        reqBody.name = params.name.trim();
      }
      const cleanPhone = String(params.phone || '').replace(/\D/g, '').slice(-10);
      if (cleanPhone.length === 10) {
        reqBody.phone = cleanPhone;
      }

      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'x-client-id': clientId,
          'x-client-secret': clientSecret,
          'x-api-version': '2024-12-01',
        },
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(10000),
      });

      const data = (await response.json()) as any;

      if (!response.ok || data.type === 'authentication_error' || data.code === 'ip_validation_failed') {
        const errorMsg = data.message || data.status_description || data.error || 'The bank verification service could not be reached. Please try again in a moment.';
        throw httpError(response.status >= 400 && response.status < 500 ? response.status : 502, errorMsg);
      }

      const isAccountValid =
        String(data.account_status || '').toUpperCase() === 'VALID' &&
        String(data.account_status_code || '').toUpperCase() === 'ACCOUNT_IS_VALID';

      if (!isAccountValid || !String(data.name_at_bank || "").trim()) {
        const statusCode = String(data.account_status_code || '').toUpperCase();
        let reason = data.status_description || data.message || '';

        if (statusCode === 'ACCOUNT_DOES_NOT_EXIST' || statusCode.includes('INVALID_ACCOUNT')) {
          reason = 'The bank could not find an account with this account number and IFSC code. Please check that you entered the correct account number and IFSC code.';
        } else if (statusCode.includes('INVALID_IFSC') || statusCode.includes('BRANCH')) {
          reason = 'The IFSC code is invalid or unrecognized by the issuing bank. Please check your 11-character IFSC code.';
        } else if (statusCode.includes('BLOCKED') || statusCode.includes('DORMANT') || statusCode.includes('INACTIVE')) {
          reason = 'This bank account is reported as inactive or blocked by the bank. Please verify with your bank.';
        } else if (!reason || reason.includes('Account validation failed') || reason.includes('failed')) {
          reason = 'Unable to verify this bank account. Please check that you entered the correct account number and IFSC code, and try again.';
        }

        return {
          status: 'rejected',
          rejectionReason: reason,
          providerRef: String(data.reference_id || data.verification_id || ''),
          rawResponse: data,
        };
      }

      return {
        status: 'verified',
        registeredName: String(data.name_at_bank).trim(),
        bankName: (data.bank_name && data.bank_name !== 'NOT_AVAILABLE' ? data.bank_name : (data.ifsc_details?.bank || deriveBankNameFromIfsc(cleanIfsc))),
        nameMatchResult: data.name_match_result,
        nameMatchScore: data.name_match_score != null ? parseFloat(data.name_match_score) : undefined,
        providerRef: String(data.reference_id || data.verification_id || data.utr || ''),
        utr: data.utr,
        rawResponse: data,
      };
    } catch (err: any) {
      if (err.name === 'TimeoutError' || err.code === 'ABORT_ERR') {
        throw httpError(504, 'The bank verification service timed out. Please check your connection and try again.');
      }
      if (err.statusCode) throw err;
      throw httpError(502, err.message || 'Unable to connect to the bank verification service. Please try again.');
    }
  }

  /**
   * K4: check a PAN against the tax department via Cashfree Secure ID (Verify PAN sync)
   * and compare the registered name with the name the partner entered.
   * Returns null when Secure ID is not configured, so callers can fall back to manual review.
   */
  async verifyPan(pan: string, name: string): Promise<PanVerificationResult | null> {
    const clientId = (process.env.CASHFREE_VERIFICATION_CLIENT_ID || env.CASHFREE_VERIFICATION_CLIENT_ID || '').trim();
    const clientSecret = (process.env.CASHFREE_VERIFICATION_CLIENT_SECRET || env.CASHFREE_VERIFICATION_CLIENT_SECRET || '').trim();
    if (!clientId || !clientSecret) return null;
    const rawEnv = (process.env.CASHFREE_VERIFICATION_ENVIRONMENT || env.CASHFREE_VERIFICATION_ENVIRONMENT || 'SANDBOX').toUpperCase();
    assertCashfreeEnvironment(rawEnv);
    const base = rawEnv === 'PRODUCTION' ? 'https://api.cashfree.com/verification' : 'https://sandbox.cashfree.com/verification';
    try {
      const response = await fetch(`${base}/pan`, {
        method: 'POST', redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'x-client-id': clientId,
          'x-client-secret': clientSecret,
          'x-api-version': '2024-12-01',
        },
        body: JSON.stringify({ pan: pan.trim().toUpperCase(), name: name.trim() }),
        signal: AbortSignal.timeout(10000),
      });
      const data = (await response.json().catch(() => ({}))) as Record<string, any>;
      if (!response.ok && response.status !== 422) {
        throw httpError(502, String(data.message || 'The PAN verification service could not be reached.'));
      }
      const score = data.name_match_score != null ? parseFloat(String(data.name_match_score)) : NaN;
      return {
        valid: data.valid === true,
        registeredName: data.registered_name ? String(data.registered_name).trim() : null,
        nameMatchResult: data.name_match_result && data.name_match_result !== '-' ? String(data.name_match_result) : null,
        nameMatchScore: Number.isFinite(score) ? score : null,
        providerRef: String(data.reference_id || ''),
        message: String(data.message || ''),
      };
    } catch (err: any) {
      if (err?.name === 'TimeoutError') throw httpError(504, 'The PAN verification service timed out.');
      if (err?.statusCode) throw err;
      throw httpError(502, err?.message || 'Unable to reach the PAN verification service.');
    }
  }

  /**
   * Verify and fetch official bank & branch details for an IFSC code via Cashfree IFSC API
   * with instant caching and fallback.
   */
  async verifyIfsc(ifsc: string): Promise<IfscVerificationResult> {
    const cleanIfsc = String(ifsc || '').trim().toUpperCase();
    if (!cleanIfsc || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
      return {
        valid: false,
        ifsc: cleanIfsc,
        bank: '',
        message: 'Invalid IFSC format. Must be 11 characters (e.g. HDFC0001234, IDFB0080153).',
      };
    }

    const rawEnv = (process.env.CASHFREE_VERIFICATION_ENVIRONMENT || env.CASHFREE_VERIFICATION_ENVIRONMENT || 'SANDBOX').toUpperCase();
    assertCashfreeEnvironment(rawEnv);
    const cacheKey = `${rawEnv}:${cleanIfsc}`;
    if (ifscCache.has(cacheKey)) return ifscCache.get(cacheKey)!;
    const clientId = (process.env.CASHFREE_VERIFICATION_CLIENT_ID || env.CASHFREE_VERIFICATION_CLIENT_ID || '').trim();
    const clientSecret = (process.env.CASHFREE_VERIFICATION_CLIENT_SECRET || env.CASHFREE_VERIFICATION_CLIENT_SECRET || '').trim();
    if (!clientId || !clientSecret) throw httpError(503, 'Cashfree Secure ID is not configured. Please contact support.');
    try {
      const response = await fetch(`${rawEnv === 'PRODUCTION' ? 'https://api.cashfree.com' : 'https://sandbox.cashfree.com'}/verification/ifsc`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json', 'x-client-id': clientId, 'x-client-secret': clientSecret, 'x-api-version': '2024-12-01' },
        body: JSON.stringify({ verification_id: `ifsc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, ifsc: cleanIfsc }),
      });
      if (!response.ok) throw httpError(502, 'We could not verify the IFSC. Please try again.');
      const data = await response.json() as any;
      if (data.ifsc !== cleanIfsc || !String(data.bank || data.bank_name || '').trim()) return { valid: false, ifsc: cleanIfsc, bank: '', message: 'Cashfree did not return matching bank details. Please check the IFSC.' };
      const result: IfscVerificationResult = { valid: true, ifsc: cleanIfsc, bank: data.bank || data.bank_name, branch: data.branch || '', city: data.city || data.center || '', state: data.state || '', address: data.address || '', micr: data.micr || '', upi: Boolean(data.upi), neft: Boolean(data.neft), imps: Boolean(data.imps), rtgs: Boolean(data.rtgs), message: 'IFSC verified via Cashfree Secure ID' };
      ifscCache.set(cacheKey, result); return result;
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode) throw error;
      throw httpError(502, 'Cashfree IFSC verification is unavailable. Please try again.');
    }
  }
}
