import { z } from 'zod';
import Mailcheck from 'mailcheck';

export const emailSchema = z
  .string({ required_error: 'Please enter a valid email address.' })
  .trim()
  .min(1, 'Please enter a valid email address.')
  .email('Please enter a valid email address format (e.g., name@example.com).')
  .max(254, 'Email address cannot exceed 254 characters.');

export interface EmailValidationResult {
  valid: boolean;
  error?: string;
  normalized?: string;
  suggestion?: string;
}

// Export for backward compatibility with existing imports
export const COMMON_DOMAIN_TYPOS: Record<string, string> = {};

/**
 * Validates email format using Zod paired with Mailcheck for intelligent domain typo suggestions.
 */
export function validateEmailAddress(email?: string | null): EmailValidationResult {
  if (!email || typeof email !== 'string') {
    return { valid: false, error: 'Please enter a valid email address.' };
  }

  // 1. Validate email format with Zod
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) {
    return {
      valid: false,
      error: parsed.error.errors[0]?.message || 'Please enter a valid email address.',
    };
  }

  const cleaned = parsed.data.toLowerCase();

  // 2. Detect domain typos using Mailcheck (e.g. agmail.com, gamail.com, outlok.com)
  const typo = Mailcheck.run({ email: cleaned });
  if (typo) {
    const [, domain] = cleaned.split('@');
    return {
      valid: false,
      error: `Invalid email domain "${domain}". Did you mean @${typo.domain}?`,
      suggestion: typo.full,
    };
  }

  return {
    valid: true,
    normalized: cleaned,
  };
}
