import { prisma } from '../../shared/database/prisma.client.js';

export const AGENCY_COMMISSION_SETTING_KEY = 'agency_trip_commission_percentage';
export const DEFAULT_AGENCY_COMMISSION_RATE = 5;

type PlatformSettingReader = {
  platformSetting: { findUnique: (args: { where: { key: string } }) => Promise<{ value: string } | null> };
};

const round2 = (value: number) => Math.round(value * 100) / 100;

export function clampCommissionRate(rate: unknown): number | null {
  if (rate === null || rate === undefined || rate === '') return null;
  const value = Number(rate);
  if (!Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

export function parsePlatformCommissionRate(value: string | null | undefined): number {
  return clampCommissionRate(value) ?? DEFAULT_AGENCY_COMMISSION_RATE;
}

export async function getPlatformCommissionRate(db: PlatformSettingReader = prisma): Promise<number> {
  try {
    const setting = await db?.platformSetting?.findUnique({ where: { key: AGENCY_COMMISSION_SETTING_KEY } });
    return parsePlatformCommissionRate(setting?.value);
  } catch {
    return DEFAULT_AGENCY_COMMISSION_RATE;
  }
}

export function resolveAgencyCommissionRate(override: number | null | undefined, platformRate: number): number {
  return clampCommissionRate(override) ?? platformRate;
}

export function splitCommission(amount: number, rate: number) {
  const commission_amount = round2(((amount || 0) * rate) / 100);
  return {
    commission_rate: rate,
    commission_amount,
    net_amount: round2((amount || 0) - commission_amount),
  };
}

/**
 * Gross and commission for paid orders. Orders confirmed after the snapshot columns existed use
 * their stored commission; older orders fall back to `currentRate`, matching the previous behaviour.
 */
export function summarizeOrderCommission(
  orders: Array<{ amount: number | null; commission_amount?: number | null }>,
  currentRate: number
) {
  let gross = 0;
  let snapshotCommission = 0;
  let legacyGross = 0;
  for (const order of orders) {
    const amount = order.amount || 0;
    gross += amount;
    if (order.commission_amount === null || order.commission_amount === undefined) legacyGross += amount;
    else snapshotCommission += order.commission_amount;
  }
  return {
    gross: round2(gross),
    commission: round2(snapshotCommission + (legacyGross * currentRate) / 100),
  };
}


/** Captured gross includes fully refunded orders; refunds are deducted exactly once.
 * Retained commission is calculated only on the remaining paid orders.
 */
export function summarizeSettlementOrders(
  paid: Array<{ amount: number | null; commission_amount?: number | null }>,
  refunded: Array<{ amount: number | null }>,
  rate: number,
) {
  const retained = summarizeOrderCommission(paid, rate);
  const refunds = round2(refunded.reduce((sum, order) => sum + (order.amount || 0), 0));
  return { gross: round2(retained.gross + refunds), commission: retained.commission, refunds,
    net: Math.max(0, round2(retained.gross - retained.commission)) };
}
