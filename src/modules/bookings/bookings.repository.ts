import { prisma } from '../../shared/database/prisma.client.js';

const DEFAULT_EVENT_COVER = 'https://images.unsplash.com/photo-1501281668745-f7f57925c3b4?auto=format&fit=crop&w=800&q=80';

export class BookingsRepository {
  static async findById(booking_id: string) {
    return prisma.eventBooking.findUnique({
      where: { booking_id },
      include: { event: true, ticket_type: true, user: true },
    });
  }

  static async findByUser(user_id: string) {
    // 1. Fetch Event Bookings ONLY (No Trip Memberships)
    const rawBookings = await prisma.eventBooking.findMany({
      where: { user_id },
      include: {
        event: {
          select: {
            event_id: true,
            title: true,
            subtitle: true,
            cover_thumbnail: true,
            banner_url: true,
            start_date: true,
            start_time: true,
            venue_name: true,
            city: true,
            state: true,
            country: true,
          },
        },
        ticket_type: true,
      },
      orderBy: { created_at: 'desc' },
    });

    const eventBookings = rawBookings.map((b) => {
      const cover = b.event?.cover_thumbnail || b.event?.banner_url || DEFAULT_EVENT_COVER;
      return {
        booking_id: b.booking_id,
        event_id: b.event_id,
        event_title: b.event?.title || b.snapshot_title || 'Community Event',
        event_subtitle: b.event?.subtitle || '',
        event_cover: cover,
        cover_thumbnail: cover,
        banner_url: b.event?.banner_url || cover,
        start_date: b.event?.start_date || b.snapshot_start_date || '',
        start_time: b.event?.start_time || b.snapshot_start_time || '',
        venue_name: b.event?.venue_name || b.snapshot_venue || '',
        city: b.event?.city || '',
        state: b.event?.state || '',
        country: b.event?.country || '',
        ticket_type_id: b.ticket_type_id,
        ticket_name: b.ticket_type?.name || 'Pass',
        ticket_count: b.ticket_count,
        total_price: b.total_price,
        payment_status: b.payment_status,
        status: b.status,
        qr_code_hash: b.qr_code_hash,
        expires_at: b.expires_at,
        created_at: b.created_at,
        checked_in: b.checked_in,
        checked_in_at: b.checked_in_at,
        razorpay_order_id: b.razorpay_order_id,
        event: b.event ? { ...b.event, cover_thumbnail: cover } : null,
        ticket_type: b.ticket_type,
      };
    });

    // 2. Paid event orders from before EventBooking rows existed. Orders merged into a booking are
    // already counted in its ticket_count, and trip or tour orders are not event tickets.
    const legacyOrders = await prisma.paymentOrder.findMany({
      where: { user_id, status: { in: ['paid', 'completed'] } },
      orderBy: { created_at: 'desc' },
    });

    const existingRzpOrders = new Set(eventBookings.map((b) => b.razorpay_order_id).filter(Boolean));
    const existingBookingIds = new Set(eventBookings.map((b) => b.booking_id));

    const legacyBookings = (await Promise.all(
      legacyOrders
        .filter((o) => !existingRzpOrders.has(o.razorpay_order_id) && !(o.booking_id && existingBookingIds.has(o.booking_id)))
        .map(async (o) => {
          const event = await prisma.communityEvent.findUnique({
            where: { event_id: o.event_id },
            select: {
              event_id: true,
              title: true,
              subtitle: true,
              cover_thumbnail: true,
              banner_url: true,
              start_date: true,
              start_time: true,
              venue_name: true,
              city: true,
              state: true,
              country: true,
            },
          });
          if (!event) return null;
          const ticketType = await prisma.eventTicketType.findUnique({
            where: { ticket_type_id: o.ticket_type_id },
          });

          const cover = event.cover_thumbnail || event.banner_url || DEFAULT_EVENT_COVER;
          return {
            booking_id: `bk_legacy_${o.order_id}`,
            event_id: o.event_id,
            event_title: event?.title || 'Community Event',
            event_subtitle: event?.subtitle || '',
            event_cover: cover,
            cover_thumbnail: cover,
            banner_url: event?.banner_url || cover,
            start_date: event?.start_date || '',
            start_time: event?.start_time || '09:00',
            venue_name: event?.venue_name || '',
            city: event?.city || '',
            state: event?.state || '',
            country: event?.country || '',
            ticket_type_id: o.ticket_type_id,
            ticket_name: ticketType?.name || 'Standard Pass',
            ticket_count: o.ticket_count,
            total_price: o.amount,
            payment_status: 'completed',
            status: 'confirmed',
            qr_code_hash: `pass_legacy_${o.order_id}`,
            expires_at: null,
            created_at: o.created_at,
            checked_in: false,
            checked_in_at: null,
            razorpay_order_id: o.razorpay_order_id,
            event: event ? { ...event, cover_thumbnail: cover } : null,
            ticket_type: ticketType,
          };
        })
    )).filter((b): b is NonNullable<typeof b> => b !== null);

    const merged = [...eventBookings, ...legacyBookings];

    // Group and consolidate duplicate ticket records for the same event and ticket type
    const consolidatedMap = new Map<string, any>();
    for (const item of merged) {
      const groupKey = `${item.event_id}_${item.ticket_type_id || item.ticket_name}`;
      if (!consolidatedMap.has(groupKey)) {
        consolidatedMap.set(groupKey, { ...item });
      } else {
        const existing = consolidatedMap.get(groupKey);
        existing.ticket_count = (existing.ticket_count || 1) + (item.ticket_count || 1);
        existing.total_price = (existing.total_price || 0) + (item.total_price || 0);
      }
    }

    const consolidatedBookings = Array.from(consolidatedMap.values());
    consolidatedBookings.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    return consolidatedBookings;
  }

  static async reserveTicketTypeInventory(ticket_type_id: string, count: number) {
    const updated = await prisma.eventTicketType.updateMany({
      where: {
        ticket_type_id,
        quantity_sold: { lte: 999999 },
      },
      data: {
        quantity_sold: { increment: count },
      },
    });
    return updated.count > 0;
  }

  static async createBooking(data: any) {
    return prisma.eventBooking.create({ data });
  }

  static async updateBookingStatus(booking_id: string, status: string, payment_status: string) {
    return prisma.eventBooking.update({
      where: { booking_id },
      data: { status, payment_status },
    });
  }
}
