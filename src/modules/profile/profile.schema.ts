import { z } from 'zod';

export const ProfileUpdateIn = z.object({
  name: z.string().nullable().optional(),
  picture: z.string().nullable().optional(),
  bio: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  gender: z.string().nullable().optional(),
  date_of_birth: z.string().nullable().optional(),
  travel_style: z.union([z.array(z.string()), z.string()]).optional(),
  theme: z.enum(['light', 'dark', 'system']).nullable().optional(),
});

export const ThemeIn = z.object({
  theme: z.enum(['light', 'dark', 'system']),
});

export const HiddenFeaturesIn = z.object({
  hidden_features: z.array(z.string()).optional().default([]),
});

export const UserLocationIn = z.object({
  country: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  district: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  latitude: z.number().nullable().optional(),
  longitude: z.number().nullable().optional(),
  timezone: z.string().nullable().optional(),
  manual_location: z.boolean().nullable().optional(),
  share_location: z.boolean().nullable().optional(),
  allow_nearby_recommendations: z.boolean().nullable().optional(),
});
