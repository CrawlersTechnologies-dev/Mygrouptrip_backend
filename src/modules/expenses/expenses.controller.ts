import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import { ExpenseIn, SettleIn, SettlementCreateIn } from './expenses.schema.js';
import * as es from './expenses.service.js';

import { assertApprovedTripAccess } from '../../utils/tripAccess.js';

async function verifyMember(trip_id: string, user_id: string): Promise<string> {
  const trip = await assertApprovedTripAccess(trip_id, user_id);
  return trip.trip_id;
}

export async function listExpensesHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  return es.listExpenses(resolvedTripId);
}

export async function createExpenseHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = ExpenseIn.parse(request.body);
  const [result, err] = await es.createExpense(resolvedTripId, data as unknown as Parameters<typeof es.createExpense>[1], user);
  if (err || !result) throw httpError(400, err ?? 'Invalid expense');
  return result;
}

export async function expenseSummaryHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  return es.expenseSummary(resolvedTripId);
}

export async function deleteExpenseHandler(request: FastifyRequest) {
  const { trip_id, expense_id } = request.params as { trip_id: string; expense_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const [result, err] = await es.deleteExpense(resolvedTripId, expense_id, user);
  if (err || !result) {
    throw httpError(err && err.toLowerCase().includes('leader') ? 403 : 404, err ?? 'Expense not found');
  }
  return result;
}

export async function settleExpenseHandler(request: FastifyRequest) {
  const { trip_id, expense_id } = request.params as { trip_id: string; expense_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = SettleIn.parse(request.body);
  const [result, err] = await es.settleExpense(resolvedTripId, expense_id, user, data.settled);
  if (err || !result) throw httpError(404, err ?? 'Expense not found');
  return result;
}

export async function createSettlementHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const resolvedTripId = await verifyMember(trip_id, user.user_id);
  const data = SettlementCreateIn.parse(request.body);
  const [result, err] = await es.createSettlement(
    resolvedTripId,
    data.from_user_id,
    data.to_user_id,
    data.amount,
    user
  );
  if (err || !result) {
    throw httpError(err?.toLowerCase().includes('only the debtor') ? 403 : 400, err ?? 'Settlement failed');
  }
  return result;
}
