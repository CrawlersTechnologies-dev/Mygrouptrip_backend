import type { Poll } from '@prisma/client';

export interface PollInput {
  question: string;
  options: string[];
  multiple?: boolean;
}

export interface VoteInput {
  option_id: string;
}

export interface CloseInput {
  finalize_option_id?: string | null;
}

export type Res<T> = [T | null, string | null];
