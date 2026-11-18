export const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;

export const PAN_VALIDATION_MESSAGE =
  'Invalid PAN format. Must be 10 characters: 5 letters, 4 digits, 1 letter (e.g. ABCDE1234F).';

export function isValidPan(input: string | null | undefined): boolean {
  return typeof input === 'string' && PAN_REGEX.test(input.trim().toUpperCase());
}

export function normalizePan(input: string | null | undefined): string {
  return (input || '').trim().toUpperCase();
}

export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

export const GSTIN_VALIDATION_MESSAGE =
  'Invalid GSTIN format. Must be 15 characters matching Indian GSTIN standard (e.g. 22AAAAA0000A1Z5).';

export function isValidGstin(input: string | null | undefined): boolean {
  return typeof input === 'string' && GSTIN_REGEX.test(input.trim().toUpperCase());
}

export function normalizeGstin(input: string | null | undefined): string {
  return (input || '').trim().toUpperCase();
}

export function requiresOfficeAddress(businessType: string | null | undefined): boolean {
  const normalized = String(businessType || 'proprietorship').trim().toLowerCase().replace(/[\s_-]+/g, '');
  return !['soleproprietorship', 'soleproprietor', 'proprietorship'].includes(normalized);
}
