import { prisma } from '../../shared/database/prisma.client.js';

export interface ExploreEventOptions {
  search?: string;
  category?: string;
  event_type?: string;
  city?: string;
  state?: string;
  country?: string;
  user_lat?: number;
  user_lng?: number;
  date_preset?: string;
  sort_by?: string;
  user_id?: string;
}

function calculateDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) *
    Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) *
    Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}

export class EventsRepository {
  static async findById(event_id: string) {
    return prisma.communityEvent.findUnique({
      where: { event_id },
      include: {
        host: { select: { user_id: true, name: true, picture: true } },
        ticket_types: true,
        announcements: { orderBy: { created_at: 'desc' } },
        reviews: { orderBy: { created_at: 'desc' } },
        _count: { select: { bookings: true, reviews: true } },
      },
    });
  }

  static async findManyPublished(opts: ExploreEventOptions = {}): Promise<Array<Record<string, unknown>>> {
    const where: Record<string, unknown> = {
      visibility: { in: ['public', 'PUBLIC'] },
      status: { in: ['published', 'PUBLISHED', 'booking_closed', 'BOOKING_CLOSED'] },
    };

    if (opts.search && opts.search.trim().length > 0) {
      const q = opts.search.trim();
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { subtitle: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
        { city: { contains: q, mode: 'insensitive' } },
        { venue_name: { contains: q, mode: 'insensitive' } },
      ];
    }

    if (opts.event_type && opts.event_type !== 'all') {
      where.event_type = opts.event_type;
    }

    if (opts.category && opts.category !== 'all') {
      where.category = { contains: opts.category, mode: 'insensitive' };
    }

    if (opts.city && opts.city !== 'all') {
      where.city = { contains: opts.city, mode: 'insensitive' };
    }

    const events = await prisma.communityEvent.findMany({
      where,
      orderBy: { start_date: 'asc' },
      include: {
        host: { select: { user_id: true, name: true, picture: true } },
        ticket_types: true,
        _count: { select: { bookings: true, reviews: true } },
      },
    });

    const userBookingsMap = new Map<string, any>();
    if (opts.user_id) {
      const userBookings = await prisma.eventBooking.findMany({
        where: {
          user_id: opts.user_id,
          event_id: { in: events.map((e) => e.event_id) },
          status: { in: ['confirmed', 'checked_in'] },
        },
        include: { ticket_type: true },
      });
      for (const b of userBookings) {
        if (!userBookingsMap.has(b.event_id)) {
          userBookingsMap.set(b.event_id, { ...b });
        } else {
          const existing = userBookingsMap.get(b.event_id);
          existing.ticket_count = (existing.ticket_count || 1) + (b.ticket_count || 1);
        }
      }
    }

    const eventIds = events.map((e) => e.event_id);

    const confirmedGroup = await prisma.eventBooking.groupBy({
      by: ['event_id'],
      where: {
        event_id: { in: eventIds },
        status: { in: ['confirmed', 'checked_in'] },
      },
      _sum: {
        ticket_count: true,
      },
    });

    const confirmedTicketsSoldMap = new Map<string, number>();
    for (const group of confirmedGroup) {
      confirmedTicketsSoldMap.set(group.event_id, group._sum.ticket_count || 0);
    }

    const formatted = events.map((e) => {
      let distance_km: number | null = null;
      let distance_label: string | null = null;

      if (opts.user_lat != null && opts.user_lng != null && e.lat != null && e.lng != null) {
        distance_km = calculateDistanceKm(opts.user_lat, opts.user_lng, e.lat, e.lng);
        distance_label = distance_km < 1 ? '📍 < 1 km away' : `📍 ${Math.round(distance_km)} km away`;
      }

      const paidPrices = e.ticket_types.map((t) => Number(t.price)).filter((p) => p > 0);
      const minPrice = paidPrices.length > 0 ? Math.min(...paidPrices) : 0;
      const isPaidEvent = e.event_type === 'paid';

      const userBooking = userBookingsMap.get(e.event_id);

      const ticketCapacitySum = e.ticket_types && e.ticket_types.length > 0
        ? e.ticket_types.reduce((acc, t) => acc + (t.quantity || 0), 0)
        : e.max_participants;
      const effectiveCapacity = ticketCapacitySum || e.max_participants || 10;

      const ticketsSoldSum = confirmedTicketsSoldMap.get(e.event_id) ?? (e.ticket_types && e.ticket_types.length > 0
        ? e.ticket_types.reduce((acc, t) => acc + (t.quantity_sold || 0), 0)
        : e._count.bookings);

      return {
        event_id: e.event_id,
        trip_id: e.trip_id,
        title: e.title,
        subtitle: e.subtitle,
        description: e.description,
        category: e.category,
        event_type: e.event_type,
        pricing_type: e.pricing_type,
        visibility: e.visibility,
        status: e.status,
        allow_booking: e.allow_booking,
        cover_thumbnail: e.cover_thumbnail,
        banner_url: e.banner_url,
        start_date: e.start_date,
        start_time: e.start_time,
        venue_name: e.venue_name,
        city: e.city,
        state: e.state,
        country: e.country,
        max_participants: effectiveCapacity,
        booking_count: ticketsSoldSum,
        seats_remaining: Math.max(0, effectiveCapacity - ticketsSoldSum),
        ticket_types: e.ticket_types,
        host_id: e.host_id,
        host_name: e.host?.name || 'Event Host',
        host_picture: e.host?.picture || '',
        min_price: minPrice,
        price_label: isPaidEvent ? (minPrice > 0 ? `₹${minPrice}` : 'Paid') : 'FREE',
        distance_km,
        distance_label,
        is_booked: !!userBooking,
        my_booking: userBooking
          ? {
            booking_id: userBooking.booking_id,
            ticket_name: userBooking.ticket_type?.name || 'Pass',
            ticket_count: userBooking.ticket_count || 1,
            status: userBooking.status,
            qr_code_hash: userBooking.qr_code_hash,
          }
          : null,
      };
    });

    if (opts.sort_by === 'nearest') {
      formatted.sort((a, b) => (a.distance_km ?? 9999) - (b.distance_km ?? 9999));
    } else if (opts.sort_by === 'price_asc') {
      formatted.sort((a, b) => a.min_price - b.min_price);
    } else if (opts.sort_by === 'price_desc') {
      formatted.sort((a, b) => b.min_price - a.min_price);
    } else if (opts.sort_by === 'most_booked') {
      formatted.sort((a, b) => b.booking_count - a.booking_count);
    }

    return formatted;
  }
}
