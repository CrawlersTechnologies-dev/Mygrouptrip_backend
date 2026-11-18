/**
 * Canonical Trip Name validation and sanitization utility for MyGroupTrip.
 * Rules:
 * - Required
 * - Trims leading/trailing whitespace
 * - Collapses repeated internal whitespace to a single space
 * - Minimum 3 characters
 * - Maximum 50 characters
 * - Must contain at least one letter or number (supports Unicode characters)
 * - Rejects names containing only spaces/special characters
 */

export const MIN_TRIP_NAME_LENGTH = 3;
export const MAX_TRIP_NAME_LENGTH = 50;
export const MAX_NAME_LEN = 50;
export const MAX_DESC_LEN = 500;
export const MAX_AGENCY_DESC_LEN = 1000;

export interface TripNameValidationOptions {
  minLength?: number;
  maxLength?: number;
}

/**
 * Removes HTML/markup from user-entered plain text (trip names, descriptions).
 * These values are rendered on public pages and in SEO structured data, so they
 * must never carry tags or angle brackets (bug B1 — stored XSS).
 */
export function stripHtmlTags(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<[^>]*>/g, ' ') // drop complete tags
    .replace(/[<>]/g, '');    // drop any stray angle brackets
}

export function cleanTripName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return stripHtmlTags(name).trim().replace(/\s+/g, ' ');
}

export function cleanTripDescription(description: unknown): string {
  if (typeof description !== 'string') return '';
  return stripHtmlTags(description).trim();
}

export interface TripNameValidationResult {
  isValid: boolean;
  error: string | null;
  cleaned: string;
}

export function validateTripName(
  name: unknown,
  options: TripNameValidationOptions = {}
): TripNameValidationResult {
  const minLength = options.minLength ?? MIN_TRIP_NAME_LENGTH;
  const maxLength = options.maxLength ?? MAX_TRIP_NAME_LENGTH;
  const cleaned = cleanTripName(name);

  if (!cleaned) {
    return {
      isValid: false,
      error: 'Trip name is required.',
      cleaned: '',
    };
  }

  // Must contain at least one letter or number across any Unicode language/script
  const hasAlphanumeric = /[\p{L}\p{N}]/u.test(cleaned);
  if (!hasAlphanumeric) {
    return {
      isValid: false,
      error: 'Please enter a valid trip name.',
      cleaned,
    };
  }

  if (cleaned.length < minLength) {
    return {
      isValid: false,
      error: `Trip name must be at least ${minLength} characters.`,
      cleaned,
    };
  }

  if (cleaned.length > maxLength) {
    return {
      isValid: false,
      error: `Trip name must be ${maxLength} characters or less.`,
      cleaned,
    };
  }

  return {
    isValid: true,
    error: null,
    cleaned,
  };
}
