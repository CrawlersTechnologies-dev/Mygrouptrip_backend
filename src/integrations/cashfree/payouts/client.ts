import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../../config/env.js';
import { httpError } from '../../../utils/httpError.js';
import { PAYOUT_STATES as S } from '../../../utils/roles.js';
import { assertCashfreeEnvironment } from '../environment.js';

export class PayoutOutcomeUnknown extends Error {}
export const payoutsEnvironment = () => env.CASHFREE_PAYOUT_ENVIRONMENT;
export function payoutsConfigured() {
  return Boolean(env.CASHFREE_PAYOUT_CLIENT_ID?.trim() && env.CASHFREE_PAYOUT_CLIENT_SECRET?.trim());
}
export function payoutsEnabled() {
  return env.CASHFREE_PAYOUTS_ENABLED === 'true' && env.CASHFREE_PAYOUTS_ROUTE_CONFIRMED === 'true' && env.CASHFREE_PAYOUTS_SCHEMA_READY === 'true' && payoutsConfigured() &&
    !(env.NODE_ENV === 'production' && payoutsEnvironment() !== 'PRODUCTION');
}
export function decimalPaise(value: unknown): bigint {
  const str = String(value);
  if (!/^\d+(\.\d{1,2})?$/.test(str)) throw httpError(502, 'Cashfree returned an invalid transfer amount. Please reconcile the transfer.');
  const [whole, fraction = ''] = str.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}
export function transferResult(data: any, transferId: string, expectedAmount?: bigint) {
  if (!transferId || data?.transfer_id !== transferId || !data?.status || !data.cf_transfer_id || data.transfer_amount == null) {
    throw new PayoutOutcomeUnknown('Cashfree returned incomplete or mismatched transfer evidence.');
  }
  const amount = decimalPaise(data.transfer_amount);
  if (data.transfer_currency && data.transfer_currency !== 'INR') throw new PayoutOutcomeUnknown('Cashfree returned a mismatched transfer currency.');
  if (expectedAmount != null && amount !== expectedAmount) throw new PayoutOutcomeUnknown('Cashfree transfer amount does not match the reserved amount.');
  const status = String(data.status).toUpperCase();
  const code = String(data.status_code || '').toUpperCase();
  const state = status === 'SUCCESS' && code === 'COMPLETED' ? S.COMPLETED : status === 'REVERSED' ? S.REVERSED :
    ['FAILED', 'REJECTED'].includes(status) ? S.FAILED : S.PROCESSING;
  return { state, transferId, cfTransferId: String(data.cf_transfer_id), amount,
    utr: typeof data.transfer_utr === 'string' ? data.transfer_utr : null,
    providerStatus: status, providerCode: code, updatedAt: data.updated_on ? new Date(data.updated_on) : null };
}

export class CashfreePayoutsClient {
  private static config() {
    assertCashfreeEnvironment(payoutsEnvironment());
    if (!payoutsConfigured()) throw httpError(503, 'Dedicated Cashfree Payouts credentials are missing. Configure them on the server.');
    return { base: payoutsEnvironment() === 'PRODUCTION' ? 'https://api.cashfree.com/payout' : 'https://sandbox.cashfree.com/payout',
      headers: { 'Content-Type': 'application/json', 'x-client-id': env.CASHFREE_PAYOUT_CLIENT_ID!,
        'x-client-secret': env.CASHFREE_PAYOUT_CLIENT_SECRET!, 'x-api-version': '2024-01-01' } };
  }
  static async status(transferId: string, amount?: bigint) {
    if (!/^[A-Za-z0-9_]{1,40}$/.test(transferId)) throw httpError(400, 'Invalid transfer reference. Please refresh the payout.');
    const c = this.config();
    const res = await fetch(`${c.base}/transfers?transfer_id=${encodeURIComponent(transferId)}`, {
      headers: c.headers, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new PayoutOutcomeUnknown('Cashfree transfer status is not confirmed. Reconcile before attempting any further transfer.');
    return transferResult(await res.json(), transferId, amount);
  }
  static async submit(input: { transferId: string; amount: bigint; name: string; email: string; phone: string; account: string; ifsc: string }) {
    if (!payoutsEnabled()) throw httpError(409, 'Cashfree payout execution is disabled or its funding route is not confirmed.');
    if (!/^[A-Za-z0-9_]{1,40}$/.test(input.transferId) || input.amount < 100n || input.amount > 9007199254740991n ||
      !input.name.trim() || !/^\d{8,34}$/.test(input.account) || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(input.ifsc) ||
      !/^\d{10}$/.test(input.phone) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) throw httpError(400, 'Payout recipient or amount is incomplete. Review the verified bank and real partner contact details.');
    const c = this.config();
    const decimal = `${input.amount / 100n}.${String(input.amount % 100n).padStart(2, '0')}`;
    const numeric = Number(decimal);
    if (decimalPaise(numeric) !== input.amount) throw httpError(400, 'Payout amount cannot be represented exactly. Please contact finance.');
    try {
      const res = await fetch(`${c.base}/transfers`, { method: 'POST', headers: c.headers, redirect: 'error', signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ transfer_id: input.transferId, transfer_amount: numeric, transfer_currency: 'INR', transfer_mode: 'banktransfer',
          beneficiary_details: { beneficiary_name: input.name, beneficiary_contact_details: { beneficiary_email: input.email, beneficiary_phone: input.phone },
            beneficiary_instrument_details: { bank_account_number: input.account, bank_ifsc: input.ifsc } }, transfer_remarks: 'MyGroupTrip departure settlement' }) });
      if (!res.ok) {
        if (res.status >= 500 || res.status === 409) return await this.status(input.transferId, input.amount);
        // Never infer that no debit occurred from an error alone; keep the operation reserved for reconciliation.
        throw new PayoutOutcomeUnknown('Cashfree did not confirm transfer acceptance. Review credentials, IP allowlisting and transfer status.');
      }
      return transferResult(await res.json(), input.transferId, input.amount);
    } catch {
      try { return await this.status(input.transferId, input.amount); }
      catch { throw new PayoutOutcomeUnknown('Transfer outcome is uncertain. Do not resubmit; reconcile the existing reference.'); }
    }
  }
  static verifySignature(raw: string, signature: string, timestamp: string) {
    const secret = env.CASHFREE_PAYOUT_WEBHOOK_SECRET || env.CASHFREE_PAYOUT_CLIENT_SECRET;
    if (!secret || !raw || !/^\d{10,16}$/.test(timestamp) || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return false;
    const expected = createHmac('sha256', secret).update(timestamp + raw).digest();
    const received = Buffer.from(signature, 'base64');
    return received.length === expected.length && timingSafeEqual(received, expected);
  }
}
