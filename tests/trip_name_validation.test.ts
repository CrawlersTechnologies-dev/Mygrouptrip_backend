import { describe, it, expect } from 'vitest';
import { validateTripName, cleanTripName } from '../src/utils/tripValidation.js';
import { TripIn } from '../src/modules/trips/trips.schema.js';

describe('Canonical Trip Name Validation', () => {
  describe('validateTripName', () => {
    it('accepts standard valid trip names', () => {
      expect(validateTripName('Goa Trip')).toEqual({
        isValid: true,
        error: null,
        cleaned: 'Goa Trip',
      });

      expect(validateTripName('Bangalore → Goa Road Trip')).toEqual({
        isValid: true,
        error: null,
        cleaned: 'Bangalore → Goa Road Trip',
      });

      expect(validateTripName('Manali 2026')).toEqual({
        isValid: true,
        error: null,
        cleaned: 'Manali 2026',
      });

      expect(validateTripName('Ooty & Coonoor Tour')).toEqual({
        isValid: true,
        error: null,
        cleaned: 'Ooty & Coonoor Tour',
      });

      expect(validateTripName('🌴 Goa Beach & Sun #1')).toEqual({
        isValid: true,
        error: null,
        cleaned: '🌴 Goa Beach & Sun #1',
      });
    });

    it('trims leading and trailing spaces and collapses repeated whitespace', () => {
      const result = validateTripName('   Goa   Trip   ');
      expect(result).toEqual({
        isValid: true,
        error: null,
        cleaned: 'Goa Trip',
      });
    });

    it('rejects empty or whitespace-only names', () => {
      expect(validateTripName('')).toEqual({
        isValid: false,
        error: 'Trip name is required.',
        cleaned: '',
      });

      expect(validateTripName('     ')).toEqual({
        isValid: false,
        error: 'Trip name is required.',
        cleaned: '',
      });

      expect(validateTripName(null)).toEqual({
        isValid: false,
        error: 'Trip name is required.',
        cleaned: '',
      });

      expect(validateTripName(undefined)).toEqual({
        isValid: false,
        error: 'Trip name is required.',
        cleaned: '',
      });
    });

    it('rejects names shorter than 3 characters', () => {
      const result = validateTripName('ab');
      expect(result).toEqual({
        isValid: false,
        error: 'Trip name must be at least 3 characters.',
        cleaned: 'ab',
      });

      const resultTrimmed = validateTripName('  a  ');
      expect(resultTrimmed).toEqual({
        isValid: false,
        error: 'Trip name must be at least 3 characters.',
        cleaned: 'a',
      });
    });

    it('rejects names longer than 50 characters', () => {
      const longName = 'A'.repeat(51);
      const result = validateTripName(longName);
      expect(result).toEqual({
        isValid: false,
        error: 'Trip name must be 50 characters or less.',
        cleaned: longName,
      });
    });

    it('accepts exactly 50 characters', () => {
      const maxName = 'Trip ' + 'a'.repeat(45);
      expect(maxName.length).toBe(50);
      const result = validateTripName(maxName);
      expect(result.isValid).toBe(true);
      expect(result.error).toBeNull();
    });

    it('supports custom dynamic maxLength option', () => {
      const customName = 'A'.repeat(31);
      const result = validateTripName(customName, { maxLength: 30 });
      expect(result).toEqual({
        isValid: false,
        error: 'Trip name must be 30 characters or less.',
        cleaned: customName,
      });
    });

    it('rejects names containing only spaces or special characters without letters/numbers', () => {
      expect(validateTripName('!!!@@@')).toEqual({
        isValid: false,
        error: 'Please enter a valid trip name.',
        cleaned: '!!!@@@',
      });

      expect(validateTripName('--- →→ ---')).toEqual({
        isValid: false,
        error: 'Please enter a valid trip name.',
        cleaned: '--- →→ ---',
      });

      expect(validateTripName('***###$$$')).toEqual({
        isValid: false,
        error: 'Please enter a valid trip name.',
        cleaned: '***###$$$',
      });
    });
  });

  describe('TripIn Zod Schema Integration', () => {
    const basePayload = {
      start_location: 'Bengaluru',
      destination: 'Goa',
      travel_date: '2026-10-15',
      travel_time: '06:00',
    };

    it('parses and stores cleaned/collapsed name', () => {
      const parsed = TripIn.parse({
        ...basePayload,
        name: '  Bangalore   to   Goa  ',
      });
      expect(parsed.name).toBe('Bangalore to Goa');
    });

    it('fails Zod parse on invalid name', () => {
      expect(() =>
        TripIn.parse({
          ...basePayload,
          name: 'ab',
        })
      ).toThrowError('Trip name must be at least 3 characters.');

      expect(() =>
        TripIn.parse({
          ...basePayload,
          name: '!!!@@@',
        })
      ).toThrowError('Please enter a valid trip name.');

      expect(() =>
        TripIn.parse({
          ...basePayload,
          name: '   ',
        })
      ).toThrowError('Trip name is required.');
    });
  });
});
