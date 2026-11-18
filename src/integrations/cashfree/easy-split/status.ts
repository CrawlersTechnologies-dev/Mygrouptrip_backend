import { assertCashfreeEnvironment } from '../environment.js';
import { env } from '../../../config/env.js';
import { httpError } from '../../../utils/httpError.js';

const text = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 200) : null;
const masked = (value: unknown) => { const clean = text(value); return clean ? `••••${clean.slice(-4)}` : null; };
const maskedEmail = (value: unknown) => {
  const clean = text(value);
  if (!clean?.includes('@')) return null;
  const [name, domain] = clean.split('@'); return `${name.slice(0, 1)}•••@${domain}`;
};
const documentKeys = ['pan', 'gst', 'uidai', 'driving_license', 'voter_id', 'passport_number', 'cin'] as const;

export function safeVendor(data: any, requestedId: string) {
  if (!data || String(data.vendor_id) !== requestedId || !text(data.status)) {
    throw httpError(502, 'Cashfree returned incomplete or mismatched vendor details. Please refresh the status.');
  }
  const docs = Array.isArray(data.related_docs) ? data.related_docs.slice(0, 30).map((item: any) => ({
    type: text(item.doc_type || item.document_type || item.type || item.doc_name || 'Document'),
    masked_value: masked(item.doc_value || item.document_value || item.value),
    status: text(item.status),
  })).filter((item: any) => Boolean(item.masked_value || (item.status && item.status !== 'ACTION_REQUIRED'))) : [];
  const kyc = data.kyc_details || {};
  return {
    vendor_id: requestedId, name: text(data.name), status: text(data.status), phone: masked(data.phone), email: maskedEmail(data.email),
    account_type: text(data.account_type || kyc.account_type), business_type: text(data.business_type || kyc.business_type),
    bank: data.bank ? {
      account_number: masked(Array.isArray(data.bank) ? data.bank[0]?.bank_account || data.bank[0]?.account_number : data.bank.account_number),
      account_holder: text(Array.isArray(data.bank) ? data.bank[0]?.holder_name || data.bank[0]?.account_holder : data.bank.account_holder),
      ifsc: text(Array.isArray(data.bank) ? data.bank[0]?.ifsc : data.bank.ifsc),
    } : null,
    vpa: maskedEmail(data.upi?.vpa), dashboard_access: typeof data.dashboard_access === 'boolean' ? data.dashboard_access : null,
    settlement_cycle: data.schedule_option && typeof data.schedule_option === 'object' ? {
      id: text(data.schedule_option.schedule_id), description: text(data.schedule_option.settlement_schedule_message),
    } : null,
    documents: docs, identifiers: Object.fromEntries(documentKeys.map(key => [key, masked(kyc[key])])),
    updated_on: text(data.updated_on)
  };
}

/** Read-only PG adapter. Never accepts credentials or an environment from a request. */
export class CashfreeEasySplitStatus {
  static async read(vendorId?: string) {
    const environment = String(env.CASHFREE_ENVIRONMENT).trim().toUpperCase();
    assertCashfreeEnvironment(environment);
    if (!['SANDBOX', 'PRODUCTION'].includes(environment)) throw httpError(503, 'Cashfree environment is invalid. Please check the server configuration.');
    if (vendorId !== undefined && !/^[A-Za-z0-9_]{1,100}$/.test(vendorId)) throw httpError(400, 'Enter a valid Cashfree vendor ID using letters, digits or underscores.');
    const id = env.CASHFREE_CLIENT_ID?.trim();
    const secret = env.CASHFREE_CLIENT_SECRET?.trim();
    const configured = Boolean(id && secret);
    const base = environment === 'PRODUCTION' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg';
    const get = async (path: string) => {
      const response = await fetch(`${base}${path}`, {
        method: 'GET', redirect: 'error',
        headers: { 'x-client-id': id!, 'x-client-secret': secret!, 'x-api-version': '2026-01-01' },
        signal: AbortSignal.timeout(6000)
      });
      if (!response.ok) {
        if (response.status === 404) throw httpError(404, `Vendor or capability was not found in Cashfree ${environment}.`);
        if ([401, 403].includes(response.status)) throw httpError(502, 'Cashfree rejected the configured credentials or permissions. Review the server configuration.');
        throw httpError(502, 'Cashfree status is temporarily unavailable. Please try again.');
      }
      return response.json();
    };
    const merchant = async () => {
      if (!configured) return { status: null, error: 'Cashfree PG credentials are not configured.' };
      // Cashfree documents this status endpoint for sandbox only. Never call /simulate in production.
      if (environment === 'PRODUCTION') return { status: null, error: 'Production merchant activation and settlement automation must be confirmed with Cashfree. The sandbox status endpoint is not valid in production.' };
      try {
        const data = await get('/simulate/easy-split/status') as any;
        return {
          status: text(data.status), on_demand_enabled: typeof data.on_demand_enabled === 'boolean' ? data.on_demand_enabled : null,
          static_split_enabled: typeof data.static_split_enabled === 'boolean' ? data.static_split_enabled : null, error: null
        };
      } catch { return { status: null, error: 'Cashfree merchant status could not be checked. Please refresh or review the configured credentials.' }; }
    };
    const vendor = async () => {
      if (!vendorId) return null;
      if (!configured) return { vendor_id: vendorId, status: null, error: 'Cashfree PG credentials are not configured.' };
      try { return { ...safeVendor(await get(`/easy-split/vendors/${encodeURIComponent(vendorId)}`), vendorId), error: null }; }
      catch (error) {
        const code = (error as { statusCode?: number }).statusCode;
        return { vendor_id: vendorId, status: null, error: code === 404 ? `Vendor not found in ${environment}. Check the vendor ID and environment.` : 'Vendor status could not be confirmed. Refresh or review server credentials and permissions.' };
      }
    };
    const [merchantResult, vendorResult] = await Promise.all([merchant(), vendor()]);
    return {
      environment, credentials_configured: configured, checked_at: new Date().toISOString(),
      merchant: merchantResult, vendor: vendorResult, provider_automation_confirmed: false, automatic_releases_enabled: false
    };
  }
}
