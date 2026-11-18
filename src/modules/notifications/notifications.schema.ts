import { z } from 'zod';

export const MarkReadParams = z.object({
  notif_id: z.string().min(1),
});
