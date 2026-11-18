import { createHash } from 'node:crypto';
import { httpError } from '../../utils/httpError.js';
export const payoutHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item)).digest('hex');
export const recipientHash = (bank: { bank_account_number: string; ifsc_code: string; account_holder_name: string }) => payoutHash([bank.bank_account_number, bank.ifsc_code, bank.account_holder_name]);
export function splitNet(net: bigint, beforePercent: number) {
  if (net < 0n || !Number.isInteger(beforePercent) || beforePercent < 0 || beforePercent > 100) throw httpError(400, 'Invalid payout split. Review the net payable and percentage.');
  const before = net * BigInt(beforePercent) / 100n;
  return { before, after: net - before };
}
export function remainingNet(net: bigint, paid: bigint) {
  if (net < paid || paid < 0n) throw httpError(409, 'Paid advances exceed current net earnings. Hold the remaining stage for finance recovery review.');
  return net - paid;
}
