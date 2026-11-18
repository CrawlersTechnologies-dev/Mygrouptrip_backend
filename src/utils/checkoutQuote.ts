import { httpError } from './httpError.js';

export function assertCheckoutQuote(quote: unknown, actual: bigint) {
  if (quote === undefined) return; // Older clients remain compatible; the server still controls pricing.
  if ((typeof quote !== 'string' && typeof quote !== 'number') || !/^\d{1,16}$/.test(String(quote)) || BigInt(String(quote)) !== actual) {
    throw httpError(409, 'The booking price changed or is unavailable. Refresh and review the amount before paying.');
  }
}
