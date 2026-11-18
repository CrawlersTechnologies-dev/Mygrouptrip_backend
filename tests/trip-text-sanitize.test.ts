import { describe, expect, it } from 'vitest';
import { cleanTripDescription, cleanTripName, stripHtmlTags } from '../src/utils/tripValidation.js';

// B1: trip names/descriptions are rendered in public SEO JSON-LD; markup must never be stored.
describe('trip text sanitisation (B1)', () => {
  it('removes script-closing payloads from trip names', () => {
    const cleaned = cleanTripName('</script><script>alert(1)</script> Goa');
    expect(cleaned).not.toMatch(/[<>]/);
    expect(cleaned).toBe('alert(1) Goa');
  });

  it('removes tags and stray angle brackets from descriptions', () => {
    expect(cleanTripDescription('Fun <img src=x onerror=alert(1)> trip > beach <')).toBe('Fun   trip  beach');
  });

  it('keeps normal text unchanged', () => {
    expect(cleanTripName('  Bangalore   to Ooty  ')).toBe('Bangalore to Ooty');
    expect(stripHtmlTags('Plain & simple')).toBe('Plain & simple');
  });
});
