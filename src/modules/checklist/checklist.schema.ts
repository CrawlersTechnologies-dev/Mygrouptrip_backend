import { z } from 'zod';

export const ItemIn = z.object({
  title: z.string().trim().min(1, 'Title is required'),
  category: z.string().optional().default('General'),
});

export const ItemUpdate = z.object({
  title: z.string().trim().min(1).optional(),
  category: z.string().optional(),
});

export const ToggleIn = z.object({
  done: z.boolean(),
});

export const TemplateIn = z.object({
  name: z.string().trim().optional(),
  template: z.string().trim().optional(),
  template_id: z.string().trim().optional(),
  category: z.string().optional().default('General'),
  items: z.array(z.string()).optional(),
});
