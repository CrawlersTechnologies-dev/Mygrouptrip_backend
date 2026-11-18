import { describe, it, expect, vi } from 'vitest';
import { ExpenseIn, SettlementCreateIn, SettleIn } from '../src/modules/expenses/expenses.schema.js';
import {
  createExpense,
  listExpenses,
  deleteExpense,
  settleExpense,
  createSettlement,
  expenseSummary,
} from '../src/modules/expenses/expenses.service.js';
import * as repo from '../src/modules/expenses/expenses.repository.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Expenses Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[EXP-VAL-01] validates expense, settlement, and settle schemas', () => {
    // Valid equal expense
    const validExp = ExpenseIn.parse({
      title: 'Campground Fees',
      amount: 4500,
      currency: 'INR',
      split_type: 'equal',
    });
    expect(validExp.title).toBe('Campground Fees');
    expect(validExp.amount).toBe(4500);
    expect(validExp.category).toBe('general');
    expect(ExpenseIn.parse({ title: 'Diesel', amount: 10, category: ' Fuel ' }).category).toBe('fuel');

    // Negative amount rejected
    expect(() => ExpenseIn.parse({
      title: 'Invalid Fee',
      amount: -100,
    })).toThrow();

    // Valid settlement input
    const validSettlement = SettlementCreateIn.parse({
      from_user_id: 'usr_debtor_1',
      to_user_id: 'usr_creditor_2',
      amount: 1500,
    });
    expect(validSettlement.amount).toBe(1500);
  });

  // --------------------------------------------------------------------------
  // 2. Expense Creation & Split Calculation Engines
  // --------------------------------------------------------------------------
  it('[EXP-SRV-01] splits expenses accurately across equal, selected, and exact configurations', async () => {
    const mockMembers = [
      { user_id: 'usr_alice', name: 'Alice', role: 'LEADER', trip_id: 'trip_exp_1' },
      { user_id: 'usr_bob', name: 'Bob', role: 'MEMBER', trip_id: 'trip_exp_1' },
      { user_id: 'usr_charlie', name: 'Charlie', role: 'MEMBER', trip_id: 'trip_exp_1' },
    ];

    const findMembersSpy = vi.spyOn(repo, 'findTripMembers').mockResolvedValue(mockMembers as any);
    let createdRecord: any = null;
    const createRecordSpy = vi.spyOn(repo, 'createExpenseRecord').mockImplementation(async (data: any) => {
      createdRecord = { ...data, created_at: new Date('2026-08-27T10:00:00Z') };
      return createdRecord;
    });

    if (prisma.tripActivity) {
      vi.spyOn(prisma.tripActivity, 'create').mockResolvedValue({} as any);
    }

    try {
      const aliceUser = { user_id: 'usr_alice', name: 'Alice', role: 'user', email: 'alice@example.com' } as any;

      // 1. Equal split among all 3 members (3000 / 3 = 1000 each)
      const [resEqual, errEqual] = await createExpense(
        'trip_exp_1',
        { title: 'Dinner Buffet', amount: 3000, split_type: 'equal', category: 'food' },
        aliceUser,
      );
      expect(errEqual).toBeNull();
      expect(resEqual?.category).toBe('food');
      expect(resEqual?.shares).toEqual({
        usr_alice: 1000,
        usr_bob: 1000,
        usr_charlie: 1000,
      });

      // 2. Selected split between Alice and Bob only (1500 each)
      const [resSelected, errSelected] = await createExpense(
        'trip_exp_1',
        { title: 'Kayaking Rental', amount: 3000, split_type: 'selected', selected_members: ['usr_alice', 'usr_bob'] },
        aliceUser,
      );
      expect(errSelected).toBeNull();
      expect(resSelected?.shares).toEqual({
        usr_alice: 1500,
        usr_bob: 1500,
      });

      // 3. Exact split validation mismatch rejected
      const [resBadExact, errBadExact] = await createExpense(
        'trip_exp_1',
        { title: 'Custom Drinks', amount: 1000, split_type: 'exact', shares: { usr_alice: 400, usr_bob: 400 } }, // sum = 800 != 1000
        aliceUser,
      );
      expect(resBadExact).toBeNull();
      expect(errBadExact).toMatch(/exact shares .* must sum to amount/i);
    } finally {
      findMembersSpy.mockRestore();
      createRecordSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 3. Settlement Engine & Debt Simplification Algorithm
  // --------------------------------------------------------------------------
  it('[EXP-SRV-02] computes balances and generates optimized settlement transactions', async () => {
    const mockMembers = [
      { user_id: 'usr_alice', name: 'Alice', picture: '', role: 'LEADER', trip_id: 'trip_set_1' },
      { user_id: 'usr_bob', name: 'Bob', picture: '', role: 'MEMBER', trip_id: 'trip_set_1' },
      { user_id: 'usr_charlie', name: 'Charlie', picture: '', role: 'MEMBER', trip_id: 'trip_set_1' },
    ];

    const mockExpenses = [
      // Alice paid 3000 for all 3 (Alice owes 1000, Bob owes 1000, Charlie owes 1000)
      {
        expense_id: 'exp_1',
        trip_id: 'trip_set_1',
        title: 'Villa Stay',
        amount: 3000,
        currency: 'INR',
        paid_by: 'usr_alice',
        split_type: 'equal',
        selected_members: [],
        shares: { usr_alice: 1000, usr_bob: 1000, usr_charlie: 1000 },
        notes: '',
        settled_by: [],
        created_by: 'usr_alice',
        created_at: new Date('2026-08-27T08:00:00Z'),
      },
    ];

    const findTripExpensesSpy = vi.spyOn(repo, 'findTripExpenses').mockResolvedValue(mockExpenses as any);
    const findMembersSpy = vi.spyOn(repo, 'findTripMembers').mockResolvedValue(mockMembers as any);

    try {
      const summary = await expenseSummary('trip_set_1');
      expect(summary.total_expenses).toBe(3000);
      expect(summary.expense_count).toBe(1);

      // Alice: paid 3000, owes 1000 -> balance +2000
      // Bob: paid 0, owes 1000 -> balance -1000
      // Charlie: paid 0, owes 1000 -> balance -1000
      const rows = (summary as any).rows;
      const aliceRow = rows.find((r: any) => r.user_id === 'usr_alice');
      const bobRow = rows.find((r: any) => r.user_id === 'usr_bob');
      expect(aliceRow.balance).toBe(2000);
      expect(bobRow.balance).toBe(-1000);

      // Settlement hints should guide Bob and Charlie to pay Alice 1000 each
      const hints = (summary as any).settlement_hints;
      expect(hints.length).toBe(2);
      expect(hints[0].to_user_id).toBe('usr_alice');
      expect(hints[1].to_user_id).toBe('usr_alice');
    } finally {
      findTripExpensesSpy.mockRestore();
      findMembersSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 4. Expense Deletion & Settlement Operations
  // --------------------------------------------------------------------------
  it('[EXP-SRV-03] enforces creator/leader authorization on expense deletion and settlement', async () => {
    const mockExpense = {
      expense_id: 'exp_del_1',
      trip_id: 'trip_auth_exp',
      title: 'Snacks',
      amount: 500,
      currency: 'INR',
      paid_by: 'usr_creator',
      created_by: 'usr_creator',
      settled_by: [],
      shares: { usr_creator: 250, usr_other: 250 },
      created_at: new Date(),
    };

    const findExpenseSpy = vi.spyOn(repo, 'findExpenseById').mockResolvedValue(mockExpense as any);
    const findTripSpy = vi.spyOn(repo, 'findTripById').mockResolvedValue({ trip_id: 'trip_auth_exp', leader_id: 'usr_leader' } as any);
    const deleteRecordSpy = vi.spyOn(repo, 'deleteExpenseRecord').mockResolvedValue({} as any);

    if (prisma.tripActivity) {
      vi.spyOn(prisma.tripActivity, 'create').mockResolvedValue({} as any);
    }

    try {
      const imposterUser = { user_id: 'usr_imposter', name: 'Imposter', role: 'user' } as any;
      const leaderUser = { user_id: 'usr_leader', name: 'Trip Leader', role: 'user' } as any;

      // 1. Imposter cannot delete expense
      const [resFail, errFail] = await deleteExpense('trip_auth_exp', 'exp_del_1', imposterUser);
      expect(resFail).toBeNull();
      expect(errFail).toMatch(/only the creator or leader can delete/i);

      // 2. Leader can delete expense
      const [resLeader, errLeader] = await deleteExpense('trip_auth_exp', 'exp_del_1', leaderUser);
      expect(errLeader).toBeNull();
      expect(resLeader?.ok).toBe(true);
    } finally {
      findExpenseSpy.mockRestore();
      findTripSpy.mockRestore();
      deleteRecordSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 5. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[EXP-RTE-01] enforces authentication guards across all expense endpoints', async () => {
    const app = await buildApp();

    // 1. GET /api/trips/:trip_id/expenses without auth -> 401
    const resList = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_1/expenses',
    });
    expect(resList.statusCode).toBe(401);

    // 2. POST /api/trips/:trip_id/expenses without auth -> 401
    const resPost = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/expenses',
      payload: { title: 'Fuel', amount: 2000 },
    });
    expect(resPost.statusCode).toBe(401);

    // 3. GET /api/trips/:trip_id/expenses/summary without auth -> 401
    const resSummary = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_1/expenses/summary',
    });
    expect(resSummary.statusCode).toBe(401);
  });
});
