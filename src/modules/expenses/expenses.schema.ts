import { z } from 'zod';

export const ExpenseIn = z.object({
  title: z.string().trim().min(1, 'Title is required'),
  amount: z.number().positive('Amount must be greater than 0'),
  currency: z.string().optional().default('INR'),
  category: z.string().trim().toLowerCase().max(30).optional().default('general'),
  paid_by: z.string().optional(),
  split_type: z.enum(['equal', 'selected', 'exact']).optional().default('equal'),
  selected_members: z.array(z.string()).optional().default([]),
  shares: z.record(z.string(), z.number()).optional(),
  notes: z.string().optional().default(''),
});

export const SettleIn = z.object({
  settled: z.boolean(),
});

export const SettlementCreateIn = z.object({
  from_user_id: z.string().min(1),
  to_user_id: z.string().min(1),
  amount: z.number().positive(),
});
