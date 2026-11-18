export interface ProfileUpdateInput {
  name?: string | null;
  picture?: string | null;
  bio?: string | null;
  location?: string | null;
  phone?: string | null;
  travel_style?: string[] | string | null;
  theme?: 'light' | 'dark' | 'system' | null;
}

export interface UserLocationInput {
  country?: string | null;
  state?: string | null;
  district?: string | null;
  city?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  timezone?: string | null;
  manual_location?: boolean | null;
  share_location?: boolean | null;
  allow_nearby_recommendations?: boolean | null;
}
