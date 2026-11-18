import { describe, it, expect } from 'vitest';
import { validatePhoneNumber } from '../src/validators/phone.validator.js';

describe('Phone Number Validator (libphonenumber-js)', () => {
  it('accepts valid 10-digit Indian mobile numbers and formats to E.164', () => {
    const res = validatePhoneNumber('9876543210', 'IN');
    expect(res.valid).toBe(true);
    expect(res.normalized).toBe('+919876543210');
  });

  it('accepts valid international format mobile numbers', () => {
    const res = validatePhoneNumber('+91 98765 43210');
    expect(res.valid).toBe(true);
    expect(res.normalized).toBe('+919876543210');
  });

  it('rejects invalid or too short phone numbers', () => {
    expect(validatePhoneNumber('12345').valid).toBe(false);
    expect(validatePhoneNumber('abcdefghij').valid).toBe(false);
    expect(validatePhoneNumber('').valid).toBe(false);
  });
});
