import { z } from 'zod';

export const PollIn = z.object({
  question: z.string().trim().min(1, 'Question is required'),
  options: z.array(z.string().trim().min(1)).min(2, 'At least 2 options are required'),
  multiple: z.boolean().optional().default(false),
});

export const VoteIn = z.object({
  option_id: z.string().min(1),
});

export const CloseIn = z.object({
  finalize_option_id: z.string().nullable().optional(),
});
