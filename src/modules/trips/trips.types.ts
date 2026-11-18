import type { Trip, TripMember, Location } from '@prisma/client';

export interface TripInput {
  name: string;
  start_location: string;
  start_lat: number;
  start_lng: number;
  destination: string;
  dest_lat: number;
  dest_lng: number;
  travel_date: string;
  travel_time: string;
  description?: string;
  vehicle_type?: string;
  visibility?: 'private' | 'public';
  join_mode?: 'approval' | 'auto';
  max_members?: number | null;
  joining_open?: boolean;
  waitlist_enabled?: boolean;
  invite_link_enabled?: boolean;
  trip_code_enabled?: boolean;
  cover_url?: string | null;
  images?: string[];
  updated_at?: string;
  creator_type?: 'INDIVIDUAL' | 'PROFESSIONAL';
  professional_type?: string | null;
  host_profile_id?: string | null;
  price_per_person?: number | null;
  end_date?: string | null;
  min_members?: number | null;
  inclusions?: string[];
  exclusions?: string[];
  cancellation_policy?: string | null;
  refund_policy?: string | null;
  booking_deadline?: string | null;
  difficulty_level?: string | null;
  age_requirement?: string | null;
  itinerary?: any;
}

export interface TripSettingsInput {
  visibility?: 'private' | 'public';
  join_mode?: 'approval' | 'auto';
  max_members?: number | null;
  joining_open?: boolean;
  waitlist_enabled?: boolean;
  invite_link_enabled?: boolean;
  trip_code_enabled?: boolean;
  disabled_features?: string[];
}

export interface UpdateDestinationInput {
  destination?: string | null;
  dest_lat?: number | null;
  dest_lng?: number | null;
  start_location?: string | null;
  start_lat?: number | null;
  start_lng?: number | null;
}

export interface LocationInput {
  lat: number;
  lng: number;
  speed?: number;
  heading?: number;
}

export interface MeetingPointInput {
  name: string;
  type: string;
  lat: number;
  lng: number;
  address?: string | null;
  photo_url?: string | null;
}

export interface ListPublicTripsFilter {
  search?: string;
  user_lat?: number;
  user_lng?: number;
  city?: string;
  state?: string;
  country?: string;
  location_filter?: string;
  sort_by?: string;
  user_id?: string;
  limit?: number;
  offset?: number;
}
