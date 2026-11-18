import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { BankService } from '../src/modules/hosts/bank.service.js';
import { BusinessTeamService } from '../src/modules/business/business-team.service.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';

const fullNumber = '123456789012';
afterEach(() => vi.restoreAllMocks());
describe('business-scoped account number reveal', () => {
  it('requires finance-manage permission before reading sensitive data', async () => {
    vi.spyOn(BusinessTeamService, 'assertPermission').mockRejectedValue(new Error('Forbidden'));
    const read = vi.spyOn(prisma.hostBankAccount, 'findFirst');
    await expect(BankService.revealAccountNumber('host_a', 'acc_a', 'staff')).rejects.toThrow('Forbidden');
    expect(read).not.toHaveBeenCalled();
  });
  it('reveals only a non-deleted account within the authorized business, without provider calls', async () => {
    const permission = vi.spyOn(BusinessTeamService, 'assertPermission').mockResolvedValue({} as any);
    const read = vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue({ bank_account_number: fullNumber } as any);
    const verify = vi.spyOn(PaymentsService, 'validateBankAccount');
    await expect(BankService.revealAccountNumber('host_a', 'acc_a', 'finance')).resolves.toEqual({ account_id: 'acc_a', bank_account_number: fullNumber });
    expect(permission).toHaveBeenCalledWith('host_a', 'finance', 'FINANCE_MANAGE');
    expect(read).toHaveBeenCalledWith({ where: { account_id: 'acc_a', host_id: 'host_a', is_deleted: false }, select: { bank_account_number: true } });
    expect(verify).not.toHaveBeenCalled();
  });
  it('does not reveal foreign or deleted accounts', async () => {
    vi.spyOn(BusinessTeamService, 'assertPermission').mockResolvedValue({} as any);
    vi.spyOn(prisma.hostBankAccount, 'findFirst').mockResolvedValue(null);
    await expect(BankService.revealAccountNumber('host_a', 'foreign', 'finance')).rejects.toThrow('not found');
  });
});
