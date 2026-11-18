export interface EventFilterQuery {
  page?: number;
  limit?: number;
  search?: string;
  category?: string;
  city?: string;
  is_free?: boolean;
}

export interface CreateEventInput {
  title: string;
  subtitle?: string;
  description: string;
  category: string;
  event_type: 'free' | 'paid';
  start_date: string;
  start_time: string;
  end_date?: string;
  end_time?: string;
  venue_name: string;
  address?: string;
  city: string;
  state?: string;
  country?: string;
  zip_code?: string;
  latitude?: number;
  longitude?: number;
  cover_thumbnail?: string;
  gallery_images?: string[];
  max_participants?: number;
  ticket_types?: Array<{
    name: string;
    description?: string;
    price: number;
    quantity: number;
    max_per_user?: number;
  }>;
}
