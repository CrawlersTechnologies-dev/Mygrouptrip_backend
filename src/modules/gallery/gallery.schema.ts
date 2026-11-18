import { z } from 'zod';

export const CaptionUpdate = z.object({
  caption: z.string().max(500, 'Caption cannot exceed 500 characters'),
});
