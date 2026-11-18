import { z } from 'zod';
import { validateTripName, cleanTripName, cleanTripDescription } from '../../utils/tripValidation.js';

export const TripIn = z.object({
  name: z.string().transform((v) => cleanTripName(v)).superRefine((val, ctx) => {
    const res = validateTripName(val);
    if (!res.isValid && res.error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: res.error,
      });
    }
  }),
  start_location: z.string().trim().min(1, 'Start location is required'),
  start_lat: z.union([z.number(), z.string().transform((v) => (v ? Number(v) : 0))]).optional().default(0),
  start_lng: z.union([z.number(), z.string().transform((v) => (v ? Number(v) : 0))]).optional().default(0),
  destination: z.string().trim().min(1, 'Destination is required'),
  dest_lat: z.union([z.number(), z.string().transform((v) => (v ? Number(v) : 0))]).optional().default(0),
  dest_lng: z.union([z.number(), z.string().transform((v) => (v ? Number(v) : 0))]).optional().default(0),
  travel_date: z.string().trim().min(1, 'Travel date is required'),
  travel_time: z.string().trim().min(1, 'Travel time is required'),
  description: z.string().optional().default('').transform((v) => cleanTripDescription(v)),
  vehicle_type: z.string().optional().default('Car'),
  visibility: z.enum(['private', 'public']).optional().default('private'),
  join_mode: z.enum(['approval', 'auto']).optional().default('auto'),
  max_members: z.union([z.number(), z.string().transform((v) => (v ? parseInt(v, 10) : null))]).optional().nullable(),
  joining_open: z.boolean().optional().default(true),
  waitlist_enabled: z.boolean().optional().default(false),
  invite_link_enabled: z.boolean().optional().default(true),
  trip_code_enabled: z.boolean().optional().default(true),
  cover_url: z.string().optional().nullable(),
  images: z.array(z.string()).optional(),

  // Commercial Agency & Identity Fields
  creator_type: z.enum(['INDIVIDUAL', 'PROFESSIONAL']).optional().default('INDIVIDUAL'),
  professional_type: z.string().optional().nullable(),
  host_profile_id: z.string().optional().nullable(),
  price_per_person: z.union([z.number(), z.string().transform((v) => (v ? Number(v) : null))]).optional().nullable(),
  end_date: z.string().optional().nullable(),
  min_members: z.union([z.number(), z.string().transform((v) => (v ? parseInt(v, 10) : null))]).optional().nullable(),
  inclusions: z.array(z.string()).optional().default([]),
  exclusions: z.array(z.string()).optional().default([]),
  cancellation_policy: z.string().optional().nullable(),
  refund_policy: z.string().optional().nullable(),
  booking_deadline: z.string().optional().nullable(),
  difficulty_level: z.string().optional().nullable(),
  age_requirement: z.string().optional().nullable(),
  itinerary: z.any().optional().nullable(),
  updated_at: z.any().optional(),
}).refine(
  (data) => {
    if (data.min_members != null && data.max_members != null) {
      return Number(data.min_members) <= Number(data.max_members);
    }
    return true;
  },
  {
    message: 'Minimum members threshold cannot exceed maximum capacity',
    path: ['min_members'],
  }
);

export const TripCoverIn = z.object({
  cover_url: z.string().optional().nullable(),
});

export const TripSettingsIn = z.object({
  visibility: z.enum(['private', 'public']).optional(),
  join_mode: z.enum(['approval', 'auto']).optional(),
  max_members: z.number().int().min(1, 'Max members must be at least 1').max(1000, 'Max members cannot exceed 1000').nullable().optional(),
  joining_open: z.boolean().optional(),
  waitlist_enabled: z.boolean().optional(),
  invite_link_enabled: z.boolean().optional(),
  trip_code_enabled: z.boolean().optional(),
  disabled_features: z.array(z.string()).optional(),
});

export const UpdateRequestStatusIn = z.object({
  status: z.enum(['approved', 'rejected', 'declined', 'waitlisted', 'pending']).transform((s) => s === 'declined' ? 'rejected' : s),
});

export const JoinTripIn = z.object({
  invite_code: z.string(),
  vehicle_type: z.string().optional().default('Car'),
});

export const UpdateDestinationIn = z.object({
  destination: z.string().nullish(),
  dest_lat: z.number().nullish(),
  dest_lng: z.number().nullish(),
  start_location: z.string().nullish(),
  start_lat: z.number().nullish(),
  start_lng: z.number().nullish(),
});

export const UpdateMemberVehicleIn = z.object({
  vehicle_type: z.string().min(1),
});

export const AttendanceIn = z.object({
  going: z.boolean(),
});

export const LocationIn = z.object({
  lat: z.number(),
  lng: z.number(),
  speed: z.number().optional().default(0),
  heading: z.number().optional().default(0),
});

export const MeetingPointIn = z.object({
  name: z.string().min(1),
  type: z.string().min(1),
  lat: z.number(),
  lng: z.number(),
  address: z.string().nullish(),
  photo_url: z.string().nullish(),
});

export const AssignTripRoleIn = z.object({
  role: z.string().min(1, 'Role is required'),
});

export const TransferOwnershipIn = z.object({
  new_leader_id: z.string().min(1, 'new_leader_id is required'),
});

