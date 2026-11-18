import { isValidPhoneNumber, isPossiblePhoneNumber, parsePhoneNumber, type CountryCode } from 'libphonenumber-js';
import { z } from 'zod';

export const phoneSchema = z.string().refine((val) => isPossiblePhoneNumber(val), {
  message: 'Please enter a valid phone number length.',
});

export interface PhoneValidationResult {
  valid: boolean;
  normalized?: string;
  country?: string;
  error?: string;
}

/**
 * Validates and normalizes phone numbers using Google's libphonenumber-js paired with Zod.
 */
export function validatePhoneNumber(phone: string, defaultCountry: CountryCode = 'IN'): PhoneValidationResult {
  if (!phone || typeof phone !== 'string') {
    return { valid: false, error: 'A valid mobile phone number is required.' };
  }

  const trimmed = phone.trim();
  if (!isPossiblePhoneNumber(trimmed, defaultCountry)) {
    return { valid: false, error: 'Invalid phone number length.' };
  }

  if (!isValidPhoneNumber(trimmed, defaultCountry)) {
    return { valid: false, error: 'Please enter a valid mobile number with country code.' };
  }

  try {
    const parsed = parsePhoneNumber(trimmed, defaultCountry);
    const type = parsed.getType();
    const isMobile = !type || type === 'MOBILE' || type === 'FIXED_LINE_OR_MOBILE';
    if (!isMobile) {
      return { valid: false, error: 'Only mobile phone numbers are allowed.' };
    }

    return {
      valid: true,
      normalized: parsed.number, // E.164 format, e.g. +919876543210
      country: parsed.country,
    };
  } catch {
    return { valid: false, error: 'Please enter a valid mobile phone number.' };
  }
}
