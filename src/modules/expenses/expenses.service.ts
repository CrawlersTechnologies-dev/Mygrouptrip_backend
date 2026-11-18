import { addTripActivity } from '../../services/tripActivityService.js';
import { genExpenseId } from '../../utils/ids.js';
import { redisManager } from '../../utils/redisManager.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';
import type { ExpenseInput, Res } from './expenses.types.js';
import * as repo from './expenses.repository.js';

async function invalidateExpensesCache(trip_id: string): Promise<void> {
  await redisManager.del(`cache:trip:${trip_id}:expenses`, `cache:trip:${trip_id}:expenses_summary`).catch(() => { });
}

function round2(x: number): number {
  return Math.round((x || 0) * 100) / 100;
}

function computeShares(
  amount: number,
  split_type: string,
  paid_by: string,
  selected_members: string[],
  member_ids: string[],
  exact_shares?: Record<string, number> | null,
): Record<string, number> {
  if (split_type === 'exact') {
    const out: Record<string, number> = {};
    for (const [uid, v] of Object.entries(exact_shares ?? {})) {
      if (v) out[uid] = round2(v);
    }
    return out;
  }
  const pool = selected_members.length > 0 ? selected_members : member_ids;
  if (pool.length === 0) return {};
  const each = round2(amount / pool.length);
  const shares: Record<string, number> = {};
  for (const uid of pool) shares[uid] = each;
  const diff = round2(amount - each * pool.length);
  if (diff !== 0) {
    const target = pool.includes(paid_by) ? paid_by : pool[0];
    shares[target] = round2(shares[target] + diff);
  }
  return shares;
}

function serialize(e: {
  expense_id: string;
  trip_id: string;
  title: string;
  amount: number;
  currency: string;
  category: string;
  paid_by: string;
  split_type: string;
  selected_members: unknown;
  shares: unknown;
  notes: string;
  settled_by: unknown;
  created_by: string;
  created_at: Date;
}): Record<string, unknown> {
  return {
    expense_id: e.expense_id,
    trip_id: e.trip_id,
    title: e.title,
    amount: e.amount,
    currency: e.currency,
    category: e.category,
    paid_by: e.paid_by,
    split_type: e.split_type,
    selected_members: (e.selected_members as string[]) ?? [],
    shares: (e.shares as Record<string, number>) ?? {},
    notes: e.notes,
    settled_by: (e.settled_by as string[]) ?? [],
    created_by: e.created_by,
    created_at: e.created_at.toISOString(),
  };
}

export async function createExpense(trip_id: string, data: ExpenseInput, user: AuthenticatedUser): Promise<Res<Record<string, unknown>>> {
  const title = (data.title ?? '').trim();
  if (!title) return [null, 'Title is required'];
  const amount = Number(data.amount);
  if (!Number.isFinite(amount)) return [null, 'Invalid amount'];
  if (amount <= 0) return [null, 'Amount must be greater than 0'];

  const split_type = (data.split_type ?? 'equal').toLowerCase();
  if (!['equal', 'selected', 'exact'].includes(split_type)) return [null, 'Invalid split_type'];

  const paid_by = data.paid_by ?? user.user_id;
  const mems = await repo.findTripMembers(trip_id);
  const member_ids = mems.map((m) => m.user_id);
  if (!member_ids.includes(paid_by)) return [null, 'paid_by must be a trip member'];

  const selected = data.selected_members ?? [];
  const bad = selected.filter((u) => !member_ids.includes(u));
  if (bad.length > 0) return [null, 'selected_members contain non-trip-members'];
  if (split_type === 'selected' && selected.length === 0) return [null, "selected_members required for split_type='selected'"];

  const shares = computeShares(amount, split_type, paid_by, selected, member_ids, data.shares);
  if (split_type === 'exact') {
    const sum = round2(Object.values(shares).reduce((a, b) => a + b, 0));
    if (Math.abs(sum - amount) > 0.01) return [null, `Exact shares (${sum}) must sum to amount (${amount})`];
  }

  const created = await repo.createExpenseRecord({
    expense_id: genExpenseId(),
    trip_id,
    title,
    amount: round2(amount),
    currency: (data.currency ?? 'INR').toUpperCase().slice(0, 6),
    category: (data.category || 'general').toLowerCase().slice(0, 30),
    paid_by,
    split_type,
    selected_members: selected,
    shares,
    notes: (data.notes ?? '').slice(0, 500),
    settled_by: [],
    created_by: user.user_id,
  });

  await addTripActivity(
    trip_id,
    'expense_added',
    `${user.name} added expense "${title}" — ${created.currency} ${amount}`,
    user.user_id,
  );
  await invalidateExpensesCache(trip_id);
  return [serialize(created), null];
}

export async function listExpenses(trip_id: string): Promise<Array<Record<string, unknown>>> {
  const cacheKey = `cache:trip:${trip_id}:expenses`;
  try {
    const cached = await redisManager.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch {
    /* fallback to db */
  }

  const rows = await repo.findTripExpenses(trip_id);
  const payloads = rows.map(serialize);

  await redisManager.set(cacheKey, JSON.stringify(payloads), 600).catch(() => { });
  return payloads;
}

export async function deleteExpense(trip_id: string, expense_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  const exp = await repo.findExpenseById(expense_id, trip_id);
  if (!exp) return [null, 'Expense not found'];
  const trip = await repo.findTripById(trip_id);
  const is_leader = trip && trip.leader_id === user.user_id;
  if (exp.created_by !== user.user_id && !is_leader) return [null, 'Only the creator or leader can delete this expense'];
  await repo.deleteExpenseRecord(expense_id);
  await addTripActivity(trip_id, 'expense_removed', `${user.name} removed expense "${exp.title}"`, user.user_id);
  await invalidateExpensesCache(trip_id);
  return [{ ok: true }, null];
}

export async function settleExpense(trip_id: string, expense_id: string, user: AuthenticatedUser, settled: boolean): Promise<Res<Record<string, unknown>>> {
  const exp = await repo.findExpenseById(expense_id, trip_id);
  if (!exp) return [null, 'Expense not found'];
  const list = new Set(((exp.settled_by as string[]) ?? []) as string[]);
  if (settled) list.add(user.user_id);
  else list.delete(user.user_id);
  const updated = await repo.updateSettledBy(expense_id, Array.from(list));
  await invalidateExpensesCache(trip_id);
  return [serialize(updated), null];
}

export async function createSettlement(
  trip_id: string,
  from_user_id: string,
  to_user_id: string,
  amount: number,
  user: AuthenticatedUser
): Promise<Res<Record<string, unknown>>> {
  if (!from_user_id || !to_user_id) return [null, 'Both debtor and creditor are required'];
  if (from_user_id === to_user_id) return [null, 'Cannot settle with yourself'];

  const trip = await repo.findTripById(trip_id);
  if (!trip) return [null, 'Trip not found'];

  const is_leader = trip.leader_id === user.user_id;

  if (user.user_id !== from_user_id && user.user_id !== to_user_id && !is_leader) {
    return [null, 'Only the debtor, creditor, or leader can settle this debt'];
  }

  const mems = await repo.findTripMembers(trip_id, false);
  const fromMem = mems.find((m) => m.user_id === from_user_id);
  const toMem = mems.find((m) => m.user_id === to_user_id);
  if (!fromMem || !toMem) return [null, 'Debtor or creditor is not a member of this trip'];

  const roundAmt = round2(amount);

  const created = await repo.createExpenseRecord({
    expense_id: genExpenseId(),
    trip_id,
    title: `Settlement: ${fromMem.name} ${toMem.name}`,
    amount: roundAmt,
    currency: 'INR',
    paid_by: from_user_id,
    split_type: 'exact',
    selected_members: [to_user_id],
    shares: { [to_user_id]: roundAmt },
    notes: `Settled by ${user.name}`,
    settled_by: [from_user_id, to_user_id],
    created_by: user.user_id,
  });

  await addTripActivity(
    trip_id,
    'expense_settled',
    `💸 ${fromMem.name} paid ${toMem.name} ₹${roundAmt}`,
    user.user_id
  );
  await invalidateExpensesCache(trip_id);

  return [serialize(created), null];
}

export async function expenseSummary(trip_id: string): Promise<Record<string, unknown>> {
  const cacheKey = `cache:trip:${trip_id}:expenses_summary`;
  try {
    const cached = await redisManager.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch {
    /* fallback to db computation */
  }

  const [expenses, mems] = await Promise.all([listExpenses(trip_id), repo.findTripMembers(trip_id, false)]);
  const byUser = new Map<string, { user_id: string; name: string; picture: string; paid: number; owes: number; balance: number }>();
  for (const m of mems) {
    byUser.set(m.user_id, { user_id: m.user_id, name: m.name, picture: m.picture, paid: 0, owes: 0, balance: 0 });
  }
  let total_amount = 0;
  const currencies: Record<string, number> = {};
  for (const exp of expenses) {
    const cur = (exp.currency as string) || 'INR';
    currencies[cur] = (currencies[cur] ?? 0) + (exp.amount as number);
    total_amount += exp.amount as number;
    const payer = exp.paid_by as string;
    if (byUser.has(payer)) {
      const row = byUser.get(payer)!;
      row.paid = round2(row.paid + (exp.amount as number));
    }
    const settled_by = (exp.settled_by as string[]) ?? [];
    for (const [uid, share] of Object.entries((exp.shares as Record<string, number>) ?? {})) {
      if (byUser.has(uid) && !settled_by.includes(uid)) {
        const row = byUser.get(uid)!;
        row.owes = round2(row.owes + (share as number));
      }
    }
  }
  const rows = Array.from(byUser.values()).map((r) => ({ ...r, balance: round2(r.paid - r.owes) }));
  rows.sort((a, b) => b.balance - a.balance);

  const debtors = rows.filter((r) => r.balance < -0.01).sort((a, b) => a.balance - b.balance);
  const creditors = rows.filter((r) => r.balance > 0.01).sort((a, b) => b.balance - a.balance);
  const hints: Array<Record<string, unknown>> = [];
  let i = 0;
  let j = 0;
  const dCopy = debtors.map((r) => ({ ...r }));
  const cCopy = creditors.map((r) => ({ ...r }));
  while (i < dCopy.length && j < cCopy.length) {
    const pay = round2(Math.min(-dCopy[i].balance, cCopy[j].balance));
    if (pay <= 0) break;
    hints.push({
      from_user_id: dCopy[i].user_id,
      from_name: dCopy[i].name,
      to_user_id: cCopy[j].user_id,
      to_name: cCopy[j].name,
      amount: pay,
    });
    dCopy[i].balance = round2(dCopy[i].balance + pay);
    cCopy[j].balance = round2(cCopy[j].balance - pay);
    if (Math.abs(dCopy[i].balance) < 0.01) i++;
    if (Math.abs(cCopy[j].balance) < 0.01) j++;
  }
  const result = {
    trip_id,
    total_expenses: round2(total_amount),
    expense_count: expenses.length,
    currencies,
    rows,
    settlement_hints: hints,
  };

  await redisManager.set(cacheKey, JSON.stringify(result), 600).catch(() => { });
  return result;
}
