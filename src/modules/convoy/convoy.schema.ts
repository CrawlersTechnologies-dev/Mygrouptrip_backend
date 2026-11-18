import { z } from 'zod';

export const ConvoyOrderIn = z.object({
  order: z.array(z.string()).min(1, 'At least 1 user ID required in order'),
});
