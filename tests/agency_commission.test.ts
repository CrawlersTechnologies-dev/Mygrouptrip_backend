import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/shared/database/prisma.client.js', () => ({ prisma: {} }));
import {
  clampCommissionRate,
  getPlatformCommissionRate,
  parsePlatformCommissionRate,
  resolveAgencyCommissionRate,
  splitCommission,
  summarizeOrderCommission,
} from '../src/modules/agency/agency-commission.js';

describe('agency commission', () => {
  it.each([[null, null], [undefined, null], ['', null], ['abc', null], [NaN, null], [-3, 0], [150, 100], [7.5, 7.5], ['12', 12]])(
    'clamps %j to %j', (input, expected) => {
      expect(clampCommissionRate(input)).toBe(expected);
    });

  it('falls back to 5% when the platform setting is missing or invalid', async () => {
    expect(parsePlatformCommissionRate(undefined)).toBe(5);
    expect(parsePlatformCommissionRate('nope')).toBe(5);
    const db = { platformSetting: { findUnique: vi.fn().mockResolvedValue({ value: '8' }) } };
    await expect(getPlatformCommissionRate(db)).resolves.toBe(8);
    expect(db.platformSetting.findUnique).toHaveBeenCalledWith({ where: { key: 'agency_trip_commission_percentage' } });
  });

  it('uses the admin override only when one is set', () => {
    expect(resolveAgencyCommissionRate(null, 5)).toBe(5);
    expect(resolveAgencyCommissionRate(undefined, 5)).toBe(5);
    expect(resolveAgencyCommissionRate(0, 5)).toBe(0);
    expect(resolveAgencyCommissionRate(12, 5)).toBe(12);
  });

  it('splits an amount into commission and net, rounded to paise', () => {
    expect(splitCommission(1999, 5)).toEqual({ commission_rate: 5, commission_amount: 99.95, net_amount: 1899.05 });
    expect(splitCommission(333.33, 7.5)).toEqual({ commission_rate: 7.5, commission_amount: 25, net_amount: 308.33 });
  });

  it('keeps each booking\'s stored commission and applies the current rate only to older bookings', () => {
    const orders = [
      { amount: 1000, commission_amount: 50 },   // paid at 5%
      { amount: 2000, commission_amount: 240 },  // paid at 12%
      { amount: 1000, commission_amount: null }, // paid before snapshots existed
    ];
    expect(summarizeOrderCommission(orders, 10)).toEqual({ gross: 4000, commission: 390 });
  });
});
