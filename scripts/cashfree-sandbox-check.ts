/** Provider-only smoke checks. No database writes, checkout payment, refund or payout. */
import { writeFile } from 'node:fs/promises';
import { env } from '../src/config/env.js';
import { CashfreePaymentProvider } from '../src/integrations/cashfree/pg/client.js';
import { CashfreeSecureIdClient } from '../src/integrations/cashfree/secure-id/client.js';
import { CashfreePayoutsClient, payoutsConfigured } from '../src/integrations/cashfree/payouts/client.js';

if ([env.CASHFREE_ENVIRONMENT, env.CASHFREE_VERIFICATION_ENVIRONMENT, env.CASHFREE_PAYOUT_ENVIRONMENT].some(value => value !== 'SANDBOX')) {
  throw new Error('Set every Cashfree environment to SANDBOX before running provider checks.');
}
const report: Record<string, unknown> = { environment: 'SANDBOX', checked_at: new Date().toISOString(), payments_made: false, payouts_sent: false };
const requests: { path: string; http_status?: number; provider_code?: string; provider_message?: string }[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(String(input));
  if (url.origin !== 'https://sandbox.cashfree.com') throw new Error('Non-sandbox network request rejected by smoke test.');
  const record: { path: string; http_status?: number; provider_code?: string; provider_message?: string } = { path: url.pathname }; requests.push(record);
  const response = await originalFetch(input, { ...options, redirect: 'error' }); record.http_status = response.status;
  if (!response.ok) {
    const error = await response.clone().json().catch(() => ({})) as any;
    record.provider_code = String(error.code || error.type || '').slice(0, 80);
    record.provider_message = String(error.message || '').replace(/[a-z0-9]{24,}/gi, '[redacted]').replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[IP redacted]').slice(0, 240);
  }
  return response;
};
const pg = new CashfreePaymentProvider();
try {
  const created = process.env.CASHFREE_SANDBOX_ORDER_ID ? { providerOrderId: process.env.CASHFREE_SANDBOX_ORDER_ID, paymentSessionId: undefined } : await pg.createOrder({ amountInPaise: 100, currency: 'INR', receipt: `mgt_sandbox_${Date.now()}`, customer: { id: 'mgt_sandbox_smoke', name: 'Sandbox Test', phone: '9898989898', email: 'sandbox@example.invalid' } });
  const state = await pg.getVerifiedOrderPayment(created.providerOrderId);
  const refunds = await pg.getRefunds(created.providerOrderId);
  report.payment_gateway = { passed: Boolean(created.paymentSessionId || process.env.CASHFREE_SANDBOX_ORDER_ID) && state.orderStatus === 'ACTIVE' && Array.isArray(refunds), order_created: !process.env.CASHFREE_SANDBOX_ORDER_ID, checkout_session_received: process.env.CASHFREE_SANDBOX_ORDER_ID ? null : Boolean(created.paymentSessionId), order_id: created.providerOrderId, order_status: state.orderStatus, refunds_read: Array.isArray(refunds) };
} catch { report.payment_gateway = { passed: false, reason: 'Sandbox order/read check failed. Review the HTTP statuses and server credentials.' }; }
try {
  const result = await new CashfreeSecureIdClient().verifyIfsc('YESB0000262');
  report.secure_id = { passed: result.valid, ifsc: result.ifsc };
} catch { report.secure_id = { passed: false, reason: 'Sandbox Secure ID check failed. Dedicated sandbox keys and permissions may be required.' }; }
if (!payoutsConfigured()) report.payouts = { checked: false, reason: 'Dedicated sandbox Payouts credentials are missing.' };
else {
  try { await CashfreePayoutsClient.status(`mgt_probe_${Date.now()}`); report.payouts = { checked: true }; }
  catch { report.payouts = { checked: true, reason: 'A nonexistent sandbox reference was queried; inspect the HTTP status. No transfer was submitted.' }; }
}
for (const [product, path] of [['secure_id', '/verification/ifsc'], ['payouts', '/payout/transfers']] as const) {
  const request = requests.find(item => item.path === path);
  if (request?.http_status === 401 || request?.http_status === 403) {
    report[product] = { ...(report[product] as object), passed: false, authenticated: false, blocked: true,
      reason: 'Cashfree sandbox rejected API authorization. Review the product credentials and Test-mode two-factor authentication settings.',
      http_status: request.http_status, provider_code: request.provider_code };
  }
}
report.requests = requests;
const output = process.argv[2];
if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
globalThis.fetch = originalFetch;
