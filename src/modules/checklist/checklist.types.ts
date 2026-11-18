import type { ChecklistItem } from '@prisma/client';

export interface ItemInput {
  title: string;
  category?: string;
}

export interface ItemUpdateInput {
  title?: string;
  category?: string;
}

export interface TemplateInput {
  name: string;
  category?: string;
  items: string[];
}

export type Res<T> = [T | null, string | null];
