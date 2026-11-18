import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BankService, sanitizeBankAccount } from '../src/modules/hosts/bank.service.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';

const details = { bank_account_number: '26291800001191', ifsc_code: 'YESB0000001', account_holder_name: 'Test Holder' };
describe('bank review and save integrity', () => {
  beforeEach(() => vi.restoreAllMocks());
  it.each([{ is_verified: true }, { verified: true }, { verification_status: 'VERIFIED' }])('rejects browser-granted verification %j', async (flags) => {
    await expect(BankService.addAccount({ ...details, ...flags }, 'host_test', 'user_test')).rejects.toThrow(/verify.*review|verification.*required/i);
  });
  it('never serializes the full bank account number', () => {
    const result = sanitizeBankAccount(details);
    expect(JSON.stringify(result)).not.toContain(details.bank_account_number);
    expect(result).not.toHaveProperty('raw_account_number');
  });
  it('does not fabricate the holder name when a provider response is incomplete', async () => {
    vi.spyOn(PaymentsService, 'validateBankAccount').mockResolvedValue({ status: 'verified' } as any);
    await expect(BankService.preVerifyAccountDetails(details, 'host_test', 'user_test')).rejects.toThrow(/name|incomplete/i);
  });
});

import { issueBankReceipt, readBankReceipt, bankReceiptAccountId } from '../src/integrations/cashfree/secure-id/bank-receipt.js';
const binding = { hostId: 'host_test', actorId: 'user_test', account: details.bank_account_number,
  ifsc: details.ifsc_code, holder: 'BANK RETURNED NAME', bank: 'YES BANK', branch: 'Test Branch', reference: 'cf_test_ref' };
const receipt = () => issueBankReceipt(binding);
const read = (token: string, override: Partial<typeof binding> = {}) => {
  const b = { ...binding, ...override };
  return readBankReceipt(token, b.hostId, b.actorId, b.account, b.ifsc);
};
describe('bank verification receipt', () => {
  beforeEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  it('binds the returned identity without including the full account number', () => {
    const proof = receipt();
    expect(read(proof.token).holder).toBe(binding.holder);
    expect(Buffer.from(proof.token.split('.')[0], 'base64url').toString()).not.toContain(binding.account);
  });
  it.each([{ hostId: 'other' }, { actorId: 'other' }, { account: '12345678901' }, { ifsc: 'SBIN0000001' }])('rejects changed binding %j', (override) => {
    expect(() => read(receipt().token, override)).toThrow(/expired|changed/);
  });
  it('rejects tampering and expires after ten minutes', () => {
    const proof = receipt();
    expect(() => read('e30.' + proof.token.split('.')[1])).toThrow();
    vi.spyOn(Date, 'now').mockReturnValue(proof.expiresAt);
    expect(() => read(proof.token)).toThrow(/expired/);
  });
  it('does not accept the receipt in a different provider environment', () => {
    const proof = receipt();
    vi.stubEnv('CASHFREE_VERIFICATION_ENVIRONMENT', read(proof.token).environment === 'PRODUCTION' ? 'SANDBOX' : 'PRODUCTION');
    try { expect(() => read(proof.token)).toThrow(); } finally { vi.unstubAllEnvs(); }
  });
});

describe('reviewed bank save', () => {
  beforeEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const saveData = () => ({ ...details, verification_token: receipt().token, details_confirmed: true,
    bank_name: 'FORGED BANK', branch_name: 'FORGED BRANCH', account_holder_name: 'FORGED HOLDER' });
  function mockTransaction(existing: any[] = [], consumed: any = null) {
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({ host_id: binding.hostId } as any);
    const tx = { $queryRaw: vi.fn().mockResolvedValue([{ host_id: binding.hostId }]), hostBankAccount: {
      findUnique: vi.fn().mockResolvedValue(consumed), findMany: vi.fn().mockResolvedValue(existing),
      create: vi.fn().mockImplementation(async ({ data }) => data),
    } };
    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(tx)) as any);
    return tx;
  }
  it('saves only the provider identity after explicit confirmation and returns masked data', async () => {
    const tx = mockTransaction();
    const result = await BankService.addAccount(saveData(), binding.hostId, binding.actorId);
    expect(result.account_holder_name).toBe(binding.holder);
    expect(result.bank_name).toBe(binding.bank);
    expect(result.branch).toBe(binding.branch);
    expect(tx.hostBankAccount.create.mock.calls[0][0].data.branch_name).toBe(binding.branch);
    expect(result.verification_status).toBe('verified');
    expect(result.is_primary).toBe(true);
    expect(JSON.stringify(result)).not.toContain(binding.account);
    expect(tx.$queryRaw).toHaveBeenCalledOnce();
  });
  it('requires explicit review and an account bound to the verification receipt', async () => {
    mockTransaction();
    await expect(BankService.addAccount({ ...saveData(), details_confirmed: false }, binding.hostId, binding.actorId)).rejects.toThrow(/confirm/);
    await expect(BankService.addAccount({ ...saveData(), bank_account_number: '12345678' }, binding.hostId, binding.actorId)).rejects.toThrow(/expired|changed/);
  });
  it('rejects a fourth account under the same transaction lock', async () => {
    const tx = mockTransaction([{}, {}, {}]);
    await expect(BankService.addAccount(saveData(), binding.hostId, binding.actorId)).rejects.toThrow(/Maximum/);
    expect(tx.hostBankAccount.create).not.toHaveBeenCalled();
  });
  it('cannot consume a saved receipt again, including after soft deletion', async () => {
    const data = saveData();
    const tx = mockTransaction([], { account_id: bankReceiptAccountId(read(data.verification_token)), is_deleted: true });
    await expect(BankService.addAccount(data, binding.hostId, binding.actorId)).rejects.toThrow(/already saved/);
    expect(tx.hostBankAccount.create).not.toHaveBeenCalled();
  });
});


describe('saved bank details and explicit reveal', () => {
  beforeEach(() => vi.restoreAllMocks());
  it('reads saved branch details without invoking verification', async () => {
    vi.spyOn(prisma.hostBankAccount, 'findMany').mockResolvedValue([{ ...details, branch_name: 'Saved Branch' }] as any);
    const verify = vi.spyOn(PaymentsService, 'validateBankAccount');
    const result = await BankService.getAccounts('host_test', 'user_test');
    expect(result[0].branch).toBe('Saved Branch');
    expect(JSON.stringify(result)).not.toContain(details.bank_account_number);
    expect(verify).not.toHaveBeenCalled();
  });
  it('carries provider branch into the signed review receipt', async () => {
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({ host_id: binding.hostId } as any);
    vi.spyOn(PaymentsService, 'validateBankAccount').mockResolvedValue({ status: 'verified', registeredName: binding.holder,
      providerRef: binding.reference, bankName: binding.bank,
      rawResponse: { ifsc_details: { ifsc: details.ifsc_code, branch: 'Provider Branch' } } });
    const result = await BankService.preVerifyAccountDetails(details, binding.hostId, binding.actorId);
    expect(result.branch).toBe('Provider Branch');
    expect(read(result.verification_token).branch).toBe('Provider Branch');
  });
  it('does not persist a branch returned for a different IFSC', async () => {
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({ host_id: binding.hostId } as any);
    vi.spyOn(PaymentsService, 'validateBankAccount').mockResolvedValue({ status: 'verified', registeredName: binding.holder,
      providerRef: binding.reference, rawResponse: { ifsc_details: { ifsc: 'SBIN0000001', branch: 'Wrong Branch' } } });
    const result = await BankService.preVerifyAccountDetails(details, binding.hostId, binding.actorId);
    expect(result.branch).toBeNull();
    expect(read(result.verification_token).branch).toBeUndefined();
  });
});
