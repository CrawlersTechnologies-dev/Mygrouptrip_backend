import type { Expense } from '@prisma/client';

export interface ExpenseInput {
  title: string;
  amount: number;
  currency?: string;
  category?: string;
  paid_by?: string;
  split_type: 'equal' | 'selected' | 'exact';
  selected_members?: string[];
  shares?: Record<string, number>;
  notes?: string;
}

export interface SettlementInput {
  from_user_id: string;
  to_user_id: string;
  amount: number;
}

export type Res<T> = [T | null, string | null];
