import { z } from 'zod';

export const createEventSchema = z.object({
  title: z.string().min(3, 'Title must be at least 3 characters'),
  subtitle: z.string().optional(),
  description: z.string().min(10, 'Description must be at least 10 characters'),
  category: z.string().min(2),
  event_type: z.enum(['free', 'paid']),
  start_date: z.string(),
  start_time: z.string(),
  end_date: z.string().optional(),
  end_time: z.string().optional(),
  venue_name: z.string().min(2),
  address: z.string().optional(),
  city: z.string().min(2),
  state: z.string().optional(),
  country: z.string().optional(),
  zip_code: z.string().optional(),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
  cover_thumbnail: z.string().optional(),
  gallery_images: z.array(z.string()).optional(),
  max_participants: z.number().int().positive().optional(),
});
