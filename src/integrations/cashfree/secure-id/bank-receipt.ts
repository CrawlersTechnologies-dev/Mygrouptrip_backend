import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { env } from '../../../config/env.js';
import { httpError } from '../../../utils/httpError.js';

interface BankReceipt {
  version: 1;
  nonce: string;
  hostId: string;
  actorId: string;
  accountHash: string;
  ifsc: string;
  holder: string;
  bank: string;
  branch?: string;
  reference: string;
  environment: string;
  expiresAt: number;
}

const fingerprint = (account: string) => createHash('sha256').update(account).digest('hex');
const signature = (payload: string) => createHmac('sha256', env.JWT_SECRET)
  .update('cashfree-bank-review:v1:').update(payload).digest();
const environment = () => (process.env.CASHFREE_VERIFICATION_ENVIRONMENT || env.CASHFREE_VERIFICATION_ENVIRONMENT || 'SANDBOX').toUpperCase();

export function issueBankReceipt(details: Omit<BankReceipt, 'version' | 'nonce' | 'accountHash' | 'environment' | 'expiresAt'> & { account: string }) {
  const { account, ...rest } = details;
  const receipt: BankReceipt = { ...rest, version: 1, nonce: randomUUID(), accountHash: fingerprint(account),
    environment: environment(), expiresAt: Date.now() + 10 * 60 * 1000 };
  const payload = Buffer.from(JSON.stringify(receipt)).toString('base64url');
  return { token: `${payload}.${signature(payload).toString('base64url')}`, expiresAt: receipt.expiresAt };
}

export function readBankReceipt(token: unknown, hostId: string, actorId: string, account: string, ifsc: string): BankReceipt {
  try {
    if (typeof token !== 'string' || token.length > 8192) throw new Error();
    const parts = token.split('.');
    if (parts.length !== 2) throw new Error();
    const received = Buffer.from(parts[1], 'base64url');
    const expected = signature(parts[0]);
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new Error();
    const proof = JSON.parse(Buffer.from(parts[0], 'base64url').toString()) as BankReceipt;
    if (proof.version !== 1 || !proof.nonce || !proof.holder?.trim() || !proof.reference ||
        !Number.isFinite(proof.expiresAt) || proof.expiresAt <= Date.now() ||
        proof.hostId !== hostId || proof.actorId !== actorId || proof.accountHash !== fingerprint(account) ||
        proof.ifsc !== ifsc || proof.environment !== environment() ||
        (env.NODE_ENV === 'production' && proof.environment !== 'PRODUCTION')) throw new Error();
    return proof;
  } catch {
    throw httpError(400, 'Bank verification expired or details changed. Please verify and review the account again.');
  }
}

// A consumed receipt keeps the same primary key even after soft deletion.
export const bankReceiptAccountId = (receipt: BankReceipt) => `bank_${createHash('sha256').update(receipt.nonce).digest('hex')}`;
