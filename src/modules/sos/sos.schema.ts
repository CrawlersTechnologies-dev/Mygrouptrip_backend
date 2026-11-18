import { z } from 'zod';

export const SOSIn = z.object({
  emergency_type: z.enum(['police', 'hospital', 'fire', 'breakdown', 'medical', 'other']),
  lat: z.number(),
  lng: z.number(),
  note: z.string().optional().default(''),
});

export const NearbyIn = z.object({
  emergency_type: z.string(),
  lat: z.number(),
  lng: z.number(),
  radius_m: z.number().positive().optional().default(5000),
});
