import { describe, expect, it } from 'vitest';
import { startingPriceInr } from '../src/modules/trips/utils/tourDeparture.js';

const today = new Date('2026-10-22T00:00:00.000Z');
const dep = (start: string, status: string, rupees: number) => ({
  start_date: new Date(start),
  status,
  price_paise: BigInt(rupees * 100),
});

describe('startingPriceInr', () => {
  it('uses the lowest future OPEN departure price', () => {
    const deps = [
      dep('2026-11-01', 'OPEN', 12000),
      dep('2026-12-01', 'OPEN', 9500),
      dep('2026-12-15', 'SOLD_OUT', 7000),
      dep('2026-10-01', 'OPEN', 5000),
      dep('2026-11-20', 'CANCELLED', 4000),
    ];
    expect(startingPriceInr({ base_price: 15000 }, deps, today)).toBe(9500);
  });

  it('counts a departure starting today as future', () => {
    expect(startingPriceInr({ base_price: 0 }, [dep('2026-10-22', 'OPEN', 8000)], today)).toBe(8000);
  });

  it('falls back to base_price when no future OPEN departure has a price', () => {
    const deps = [dep('2026-12-15', 'SOLD_OUT', 7000), dep('2026-11-01', 'OPEN', 0)];
    expect(startingPriceInr({ base_price: 11000 }, deps, today)).toBe(11000);
  });

  it('returns null when neither a departure price nor a base price exists', () => {
    expect(startingPriceInr({ base_price: 0 }, [], today)).toBeNull();
    expect(startingPriceInr({ base_price: null }, undefined, today)).toBeNull();
  });
});
