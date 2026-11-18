import { prisma } from '../../shared/database/prisma.client.js';
import type { Expense, TripMember } from '@prisma/client';

export async function findTripMembers(trip_id: string, only_going = true): Promise<Array<{ user_id: string; name: string; picture: string }>> {
  const rows = await prisma.tripMember.findMany({
    where: { trip_id, request_status: 'approved', ...(only_going ? { NOT: { status: 'not_going' } } : {}) },
  });
  return rows.map((r) => ({ user_id: r.user_id, name: r.name, picture: r.picture }));
}

export async function findTripById(trip_id: string) {
  return prisma.trip.findUnique({ where: { trip_id } });
}

export async function createExpenseRecord(data: any): Promise<Expense> {
  return prisma.expense.create({ data });
}

export async function findTripExpenses(trip_id: string): Promise<Expense[]> {
  return prisma.expense.findMany({
    where: { trip_id },
    orderBy: { created_at: 'desc' },
    take: 1000,
  });
}

export async function findExpenseById(expense_id: string, trip_id: string): Promise<Expense | null> {
  return prisma.expense.findFirst({ where: { expense_id, trip_id } });
}

export async function deleteExpenseRecord(expense_id: string): Promise<void> {
  await prisma.expense.delete({ where: { expense_id } });
}

export async function updateSettledBy(expense_id: string, settled_by: string[]): Promise<Expense> {
  return prisma.expense.update({
    where: { expense_id },
    data: { settled_by },
  });
}
