import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from '../../../shared/database/prisma.client.js';
import { httpError } from '../../../utils/httpError.js';
import { CREATOR_TYPES, TRIP_TYPES } from '../../../shared/constants/index.js';
import { BOOKING_STATUSES, TOUR_STATUSES, TRIP_LIFECYCLE_STATUSES, DEPARTURE_STATUSES, normalizeRole } from '../../../utils/roles.js';
import { normalizeReferenceInput } from '../../../utils/ids.js';
import { requireAdminUser } from '../admin.middleware.js';
import { TourRefundService } from '../../tours/tour-refund.service.js';
import { TourBookingService } from '../../tours/tour-booking.service.js';
import { getPlatformCommissionRate, resolveAgencyCommissionRate } from '../../agency/agency-commission.js';

export function mapTourToAdminTrip(tour: any) {
  const departures = [...(tour.departures || [])].sort((a, b) => new Date(a.start_date).getTime() - new Date(b.start_date).getTime());
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const nextDeparture = departures.find(d => new Date(d.start_date) >= today &&
    ![DEPARTURE_STATUSES.CANCELLED, DEPARTURE_STATUSES.COMPLETED].includes(normalizeRole(d.status) as any)) || departures.at(-1);
  const totalBooked = tour.departures?.reduce((sum: number, d: any) => sum + (d.booked_seats || 0), 0) || 0;
  const isDraft = normalizeRole(tour.status) === TOUR_STATUSES.DRAFT;
  const isArchived = normalizeRole(tour.status) === TOUR_STATUSES.ARCHIVED;
  const status = (isDraft ? TRIP_LIFECYCLE_STATUSES.PLANNING : isArchived ? TRIP_LIFECYCLE_STATUSES.ARCHIVED : TRIP_LIFECYCLE_STATUSES.ACTIVE).toLowerCase();

  return {
    trip_id: tour.tour_id,
    tour_id: tour.tour_id,
    name: tour.title,
    title: tour.title,
    slug: tour.slug,
    creator_type: CREATOR_TYPES.PROFESSIONAL,
    professional_type: 'TOUR_OPERATOR',
    is_agency_trip: true,
    cover_url: tour.cover_image_url || (Array.isArray(tour.gallery_images) && tour.gallery_images[0]) || null,
    status,
    visibility: 'public',
    start_location: tour.start_city,
    destination: tour.destination_city,
    start_date: nextDeparture?.start_date || null,
    end_date: nextDeparture?.end_date || null,
    travel_date: nextDeparture?.start_date || null,
    invite_code: null,
    price_per_person: tour.base_price,
    created_at: tour.created_at,
    leader_id: tour.host?.host_id || '',
    leader: {
      user_id: tour.host?.host_id || '',
      name: tour.host?.display_name || tour.host?.user?.name || 'Tour Operator',
      email: tour.host?.user?.email || '',
      picture: tour.host?.logo_url || tour.host?.user?.picture || '',
    },
    host_profile: {
      host_id: tour.host?.host_id,
      display_name: tour.host?.display_name,
      legal_business_name: tour.host?.legal_business_name,
      logo_url: tour.host?.logo_url,
      status: tour.host?.status,
      contact_phone: tour.host?.contact_phone || null,
      city: tour.host?.city,
    },
    _count: {
      members: totalBooked,
      trip_activities: 0,
      expenses: 0,
      gallery_images: Array.isArray(tour.gallery_images) ? tour.gallery_images.length : 0,
      trip_posts: 0,
      trip_stops: Array.isArray(tour.itinerary) ? tour.itinerary.length : 0,
    },
  };
}

export async function adminTripsRoutes(app: FastifyInstance): Promise<void> {
  // Trips Management
  app.get('/trips', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as {
      search?: string;
      status?: string;
      visibility?: string;
      type?: string;
      page?: string;
      limit?: string;
    };
    const page = Math.max(1, parseInt(q.page || '1', 10));
    const limit = Math.max(1, Math.min(parseInt(q.limit || '20', 10), 100));
    const skip = (page - 1) * limit;

    const isAgency = q.type === TRIP_TYPES.AGENCY || q.type === 'agency' || q.type === 'tour-packages';
    const isCommunity = q.type === TRIP_TYPES.COMMUNITY || q.type === 'community';

    // 1. If specifically querying Tour Packages (Agency trips)
    if (isAgency) {
      const tourWhere: Record<string, unknown> = {};
      if (q.status && q.status !== 'all') {
        const status = normalizeRole(q.status);
        if (status === TRIP_LIFECYCLE_STATUSES.PLANNING) tourWhere.status = { equals: TOUR_STATUSES.DRAFT, mode: 'insensitive' };
        else if (status === TRIP_LIFECYCLE_STATUSES.ACTIVE) tourWhere.status = { equals: TOUR_STATUSES.PUBLISHED, mode: 'insensitive' };
        else if (status === TRIP_LIFECYCLE_STATUSES.ARCHIVED) tourWhere.status = { equals: TOUR_STATUSES.ARCHIVED, mode: 'insensitive' };
        else tourWhere.tour_id = { in: [] }; // Completed/cancelled departures are not archived packages.
      }
      if (q.search && q.search.trim()) {
        const term = q.search.trim();
        tourWhere.OR = [
          { title: { contains: term, mode: 'insensitive' } },
          { start_city: { contains: term, mode: 'insensitive' } },
          { destination_city: { contains: term, mode: 'insensitive' } },
          { host: { display_name: { contains: term, mode: 'insensitive' } } },
        ];
      }

      // Check legacy commercial trips in prisma.trip
      const tripCommercialWhere: Record<string, unknown> = {
        OR: [
          { creator_type: CREATOR_TYPES.PROFESSIONAL },
          { host_profile_id: { not: null } },
        ],
      };
      if (q.status && q.status !== 'all') tripCommercialWhere.status = q.status;
      if (q.visibility && q.visibility !== 'all') tripCommercialWhere.visibility = q.visibility;
      if (q.search && q.search.trim()) {
        const term = q.search.trim();
        tripCommercialWhere.AND = [
          {
            OR: [
              { name: { contains: term, mode: 'insensitive' } },
              { start_location: { contains: term, mode: 'insensitive' } },
              { destination: { contains: term, mode: 'insensitive' } },
              { leader: { name: { contains: term, mode: 'insensitive' } } },
            ],
          },
        ];
      }

      const [
        totalTours,
        tours,
        totalTrips,
        commercialTrips,
        [totalTourAll, draftTours, publishedTours, archivedTours]
      ] = await Promise.all([
        prisma.tour.count({ where: tourWhere }),
        prisma.tour.findMany({
          where: tourWhere,
          include: {
            host: {
              select: {
                host_id: true,
                display_name: true,
                legal_business_name: true,
                logo_url: true,
                status: true,
                contact_phone: true,
                city: true,
                user: { select: { email: true, name: true, picture: true } },
              },
            },
            departures: { orderBy: { start_date: 'asc' } },
          },
          orderBy: { created_at: 'desc' },
          skip,
          take: limit,
        }),
        prisma.trip.count({ where: tripCommercialWhere }),
        prisma.trip.findMany({
          where: tripCommercialWhere,
          skip,
          take: limit,
          orderBy: { created_at: 'desc' },
          include: {
            leader: { select: { user_id: true, name: true, email: true, picture: true } },
            host_profile: { select: { host_id: true, display_name: true, legal_business_name: true, logo_url: true, status: true, contact_phone: true, city: true } },
            _count: { select: { members: true, trip_activities: true, expenses: true, gallery_images: true, trip_posts: true, trip_stops: true } },
          },
        }),
        Promise.all([
          prisma.tour.count(),
          prisma.tour.count({ where: { status: 'DRAFT' } }),
          prisma.tour.count({ where: { status: 'PUBLISHED' } }),
          prisma.tour.count({ where: { status: 'ARCHIVED' } }),
        ]),
      ]);

      const formattedTours = tours.map(mapTourToAdminTrip);
      const combinedTrips = [...formattedTours, ...commercialTrips].slice(0, limit);
      const totalCombined = totalTours + totalTrips;

      return {
        total: totalCombined,
        page,
        limit,
        total_pages: Math.ceil(totalCombined / limit) || 1,
        counts: {
          total: totalTourAll + totalTrips,
          planning: draftTours,
          active: publishedTours,
          completed: 0,
          archived: archivedTours,
          cancelled: 0,
        },
        trips: combinedTrips,
      };
    }

    // 2. If querying Community Trips or All Trips
    const where: Record<string, unknown> = {};
    if (q.status && q.status !== 'all') {
      where.status = q.status;
    }
    if (q.visibility && q.visibility !== 'all') {
      where.visibility = q.visibility;
    }
    if (isCommunity) {
      where.creator_type = CREATOR_TYPES.INDIVIDUAL;
      where.host_profile_id = null;
    }

    if (q.search && q.search.trim()) {
      const term = q.search.trim();
      where.AND = [
        {
          OR: [
            { name: { contains: term, mode: 'insensitive' } },
            { start_location: { contains: term, mode: 'insensitive' } },
            { destination: { contains: term, mode: 'insensitive' } },
            { invite_code: { contains: term, mode: 'insensitive' } },
            { leader: { name: { contains: term, mode: 'insensitive' } } },
            { leader: { email: { contains: term, mode: 'insensitive' } } },
          ],
        },
      ];
    }

    const countWhereBase = isCommunity ? { creator_type: CREATOR_TYPES.INDIVIDUAL, host_profile_id: null } : {};

    const [total, trips, [totalAll, planningCount, activeCount, completedCount, cancelledCount], toursForMerge] = await Promise.all([
      prisma.trip.count({ where }),
      prisma.trip.findMany({
        where,
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
        include: {
          leader: {
            select: {
              user_id: true,
              name: true,
              email: true,
              picture: true,
            },
          },
          host_profile: {
            select: {
              host_id: true,
              display_name: true,
              legal_business_name: true,
              logo_url: true,
              status: true,
              contact_phone: true,
              city: true,
            },
          },
          _count: {
            select: {
              members: true,
              trip_activities: true,
              expenses: true,
              gallery_images: true,
              trip_posts: true,
              trip_stops: true,
            },
          },
        },
      }),
      Promise.all([
        prisma.trip.count({ where: countWhereBase }),
        prisma.trip.count({ where: { ...countWhereBase, status: 'planning' } }),
        prisma.trip.count({ where: { ...countWhereBase, status: 'active' } }),
        prisma.trip.count({ where: { ...countWhereBase, status: 'completed' } }),
        prisma.trip.count({ where: { ...countWhereBase, status: 'cancelled' } }),
      ]),
      // If "all" and on page 1, optionally fetch top tours to include
      (!isCommunity && page === 1)
        ? prisma.tour.findMany({
          take: 5,
          include: {
            host: {
              select: {
                host_id: true,
                display_name: true,
                legal_business_name: true,
                logo_url: true,
                status: true,
                contact_phone: true,
                city: true,
                user: { select: { email: true, name: true, picture: true } },
              },
            },
            departures: { orderBy: { start_date: 'asc' } },
          },
          orderBy: { created_at: 'desc' },
        })
        : Promise.resolve([]),
    ]);

    const formattedToursForMerge = toursForMerge.map(mapTourToAdminTrip);
    const resultTrips = isCommunity ? trips : [...formattedToursForMerge, ...trips].slice(0, limit);
    const finalTotal = isCommunity ? total : total + formattedToursForMerge.length;

    return {
      total: finalTotal,
      page,
      limit,
      total_pages: Math.ceil(finalTotal / limit) || 1,
      counts: {
        total: totalAll + formattedToursForMerge.length,
        planning: planningCount,
        active: activeCount + formattedToursForMerge.length,
        completed: completedCount,
        cancelled: cancelledCount,
      },
      trips: resultTrips,
    };
  });

  app.put('/trips/:tripId/status', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { tripId } = request.params as { tripId: string };
    const { status, visibility } = request.body as { status?: string; visibility?: string };

    const updateData: Record<string, unknown> = {};
    if (status) {
      if (!['planning', 'active', 'completed', 'cancelled'].includes(status)) {
        throw httpError(400, 'Invalid trip status');
      }
      updateData.status = status;
      if (status === 'completed') updateData.completed_at = new Date();
      if (status === 'cancelled') updateData.cancelled_at = new Date();
    }
    if (visibility) {
      if (!['private', 'public'].includes(visibility)) {
        throw httpError(400, 'Invalid trip visibility');
      }
      updateData.visibility = visibility;
    }

    const trip = await prisma.trip.findUnique({ where: { trip_id: tripId } });
    if (!trip) {
      // Check if it's a tour package
      const tour = await prisma.tour.findUnique({ where: { tour_id: tripId } });
      if (tour) {
        let tourStatus = tour.status;
        if (status === 'planning') tourStatus = 'DRAFT';
        else if (status === 'active') tourStatus = 'PUBLISHED';
        else if (status === 'completed' || status === 'cancelled') tourStatus = 'ARCHIVED';

        const updatedTour = await prisma.tour.update({
          where: { tour_id: tripId },
          data: { status: tourStatus },
          include: {
            host: {
              select: {
                host_id: true,
                display_name: true,
                legal_business_name: true,
                logo_url: true,
                status: true,
                contact_phone: true,
                city: true,
                user: { select: { email: true, name: true, picture: true } },
              },
            },
            departures: { orderBy: { start_date: 'asc' } },
          },
        });

        await prisma.adminAuditLog.create({
          data: {
            admin_id: admin.user_id,
            admin_name: admin.name,
            action: 'UPDATE_TOUR_STATUS',
            target_type: 'TRIP',
            target_id: tripId,
            details: `Updated tour package ${updatedTour.title} (Status: ${tourStatus})`,
          },
        });

        return mapTourToAdminTrip(updatedTour);
      }
      throw httpError(404, 'Trip or Tour Package not found');
    }

    const updated = await prisma.trip.update({
      where: { trip_id: tripId },
      data: updateData,
    });

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: 'UPDATE_TRIP_STATUS',
        target_type: 'TRIP',
        target_id: tripId,
        details: `Updated trip ${updated.name} (Status: ${status || 'unchanged'}, Visibility: ${visibility || 'unchanged'})`,
      },
    });

    return updated;
  });

  app.delete('/trips/:tripId', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { tripId } = request.params as { tripId: string };

    const trip = await prisma.trip.findUnique({ where: { trip_id: tripId } });
    if (!trip) {
      const tour = await prisma.tour.findUnique({ where: { tour_id: tripId } });
      if (tour) {
        await prisma.tour.delete({ where: { tour_id: tripId } });
        await prisma.adminAuditLog.create({
          data: {
            admin_id: admin.user_id,
            admin_name: admin.name,
            action: 'DELETE_TOUR',
            target_type: 'TRIP',
            target_id: tripId,
            details: `Deleted tour package ${tour.title} (${tour.tour_id})`,
          },
        });
        return { ok: true, message: `Tour package ${tour.title} deleted successfully` };
      }
      throw httpError(404, 'Trip or Tour Package not found');
    }

    await prisma.trip.delete({ where: { trip_id: tripId } });

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: 'DELETE_TRIP',
        target_type: 'TRIP',
        target_id: tripId,
        details: `Deleted trip ${trip.name} (${trip.trip_id})`,
      },
    });

    return { ok: true, message: `Trip ${trip.name} deleted successfully` };
  });

  // Event Management & Moderation Queue
  app.get('/events', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { search?: string; visibility?: string };
    const where: Record<string, unknown> = {};

    if (q.visibility && q.visibility !== 'all') {
      where.visibility = q.visibility;
    }
    if (q.search && q.search.trim()) {
      where.title = { contains: q.search.trim(), mode: 'insensitive' };
    }

    const events = await prisma.communityEvent.findMany({
      where,
      include: {
        host: {
          select: {
            user_id: true,
            name: true,
            email: true,
          },
        },
        _count: {
          select: { bookings: true, reviews: true },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    return events;
  });

  app.put('/events/:eventId/status', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { eventId } = request.params as { eventId: string };
    const { visibility, is_featured } = request.body as { visibility?: string; is_featured?: boolean };

    const updateData: Record<string, unknown> = {};
    if (visibility) updateData.visibility = visibility;
    if (is_featured !== undefined) updateData.is_featured = is_featured;

    const updated = await prisma.communityEvent.update({
      where: { event_id: eventId },
      data: updateData,
    });

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: 'UPDATE_EVENT_STATUS',
        target_type: 'EVENT',
        target_id: eventId,
        details: `Visibility: ${visibility || 'Unchanged'}, Featured: ${is_featured ?? 'Unchanged'}`,
      },
    });

    return updated;
  });

  app.put('/events/:eventId/price', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { eventId } = request.params as { eventId: string };
    const { ticket_price, is_free } = request.body as { ticket_price: number; is_free?: boolean };

    const priceNum = Math.max(0, Number(ticket_price) || 0);
    const isFreeBool = is_free !== undefined ? is_free : priceNum === 0;

    const updated = await prisma.communityEvent.update({
      where: { event_id: eventId },
      data: {
        event_type: isFreeBool ? 'free' : 'paid',
      },
    });

    await prisma.eventTicketType.updateMany({
      where: { event_id: eventId },
      data: { price: priceNum },
    });

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: 'UPDATE_EVENT_PRICE',
        target_type: 'EVENT',
        target_id: eventId,
        details: `Set Ticket Price: ₹${priceNum} (Is Free: ${isFreeBool})`,
      },
    });

    return updated;
  });

  // ---------------------------------------------------------------------------
  // TOUR PACKAGES BOOKING HISTORY (ADMIN PORTAL)
  // ---------------------------------------------------------------------------
  const paymentMethodDetailsCache = new Map<string, any>();

  async function resolvePaymentDetails(b: any) {
    const paymentId = b.provider_payment_id;
    const provider = b.payment_provider || 'razorpay';

    if (!paymentId) {
      return {
        provider,
        method: 'PENDING',
        method_type: 'pending',
        method_label: 'Pending Payment',
        vpa: null,
        card_network: null,
        card_last4: null,
        card_type: null,
        bank: null,
        wallet: null,
      };
    }

    if (paymentMethodDetailsCache.has(paymentId)) {
      return paymentMethodDetailsCache.get(paymentId);
    }

    // Offline / manual bookings: driven by stored provider or transaction format
    if (provider === 'offline' || b.is_online_payment === false || paymentId.startsWith('tx_man_') || paymentId.startsWith('MANUAL_')) {
      const details = {
        provider: 'offline',
        method: 'CASH',
        method_type: 'cash',
        method_label: 'Cash / Manual Offline',
        vpa: null,
        card_network: null,
        card_last4: null,
        card_type: null,
        bank: null,
        wallet: null,
      };
      paymentMethodDetailsCache.set(paymentId, details);
      return details;
    }

    // Razorpay online gateway: determined from stored provider field (with prefix fallback for legacy rows)
    if (provider === 'razorpay' || (!b.payment_provider && paymentId.startsWith('pay_'))) {
      try {
        const key = process.env.RAZORPAY_KEY_ID;
        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (key && secret) {
          const auth = 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64');
          const res = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
            headers: { Authorization: auth },
            signal: AbortSignal.timeout(3500),
          });
          if (res.ok) {
            const p: any = await res.json();
            const rawMethod = (p.method || 'online').toLowerCase();
            let methodType = rawMethod;
            let methodLabel = rawMethod.toUpperCase();

            if (rawMethod === 'upi') {
              methodType = 'upi';
              methodLabel = p.vpa ? `UPI · ${p.vpa}` : 'UPI';
            } else if (rawMethod === 'card') {
              methodType = 'card';
              const card = p.card || {};
              const net = card.network || 'Card';
              const last4 = card.last4 ? `•••• ${card.last4}` : '';
              methodLabel = `${net} ${last4}`.trim();
            } else if (rawMethod === 'netbanking') {
              methodType = 'netbanking';
              methodLabel = `Net Banking (${p.bank || 'Bank'})`;
            } else if (rawMethod === 'wallet') {
              methodType = 'wallet';
              methodLabel = `Wallet (${p.wallet || 'Online'})`;
            }

            const details = {
              provider: 'razorpay',
              method: rawMethod.toUpperCase(),
              method_type: methodType,
              method_label: methodLabel,
              vpa: p.vpa || null,
              card_network: p.card?.network || null,
              card_last4: p.card?.last4 || null,
              card_type: p.card?.type || null,
              bank: p.bank || null,
              wallet: p.wallet || null,
              fee_inr: p.fee ? Number(p.fee) / 100 : null,
              tax_inr: p.tax ? Number(p.tax) / 100 : null,
            };
            paymentMethodDetailsCache.set(paymentId, details);
            return details;
          }
        }
      } catch (err) {
        // Fallback on timeout or sandbox restriction
      }
    }

    const fallback = {
      provider,
      method: provider ? `${provider.toUpperCase()} GATEWAY` : 'ONLINE GATEWAY',
      method_type: 'gateway',
      method_label: provider ? `${provider.toUpperCase()} Online` : 'Online Gateway',
      vpa: null,
      card_network: null,
      card_last4: null,
      card_type: null,
      bank: null,
      wallet: null,
    };
    paymentMethodDetailsCache.set(paymentId, fallback);
    return fallback;
  }

  app.get('/tour-bookings', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as {
      tour_id?: string;
      departure_id?: string;
      host_id?: string;
      status?: string;
      search?: string;
      page?: string;
      limit?: string;
    };

    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(Math.max(1, Number(q.limit) || 20), 100);

    const departureFilter: any = {};
    if (q.tour_id) departureFilter.tour_id = q.tour_id;
    if (q.departure_id) departureFilter.departure_id = q.departure_id;
    if (q.host_id) departureFilter.tour = { host_id: q.host_id };

    const whereClause: any = {
      items: {
        some: {
          departure_id: { not: null },
          ...(Object.keys(departureFilter).length > 0 ? { departure: departureFilter } : {}),
        },
      },
    };

    if (q.status && q.status !== 'all') {
      whereClause.status = q.status;
    }

    if (q.search && q.search.trim()) {
      const searchTrim = q.search.trim();
      const cleanRef = normalizeReferenceInput(searchTrim);
      whereClause.OR = [
        { booking_reference: { contains: searchTrim, mode: 'insensitive' } },
        ...(cleanRef && cleanRef !== searchTrim.toUpperCase()
          ? [{ booking_reference: { contains: cleanRef, mode: 'insensitive' } }]
          : []),
        { user: { name: { contains: searchTrim, mode: 'insensitive' } } },
        { user: { email: { contains: searchTrim, mode: 'insensitive' } } },
        { user: { phone: { contains: searchTrim, mode: 'insensitive' } } },
        { items: { some: { departure: { tour: { title: { contains: searchTrim, mode: 'insensitive' } } } } } },
        { items: { some: { departure: { tour: { host: { display_name: { contains: searchTrim, mode: 'insensitive' } } } } } } },
      ];
    }

    const financialWhereClause: any = {
      ...whereClause,
      ...(q.status && q.status !== 'all' ? {} : { status: { in: ['CONFIRMED', 'PAID'] } }),
    };

    const [total, rowsRaw, statusCounts, allTours, totalsAgg, globalPlatformRate] = await Promise.all([
      prisma.booking.count({ where: whereClause }),
      prisma.booking.findMany({
        where: whereClause,
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: {
            select: {
              user_id: true,
              name: true,
              email: true,
              phone: true,
              picture: true,
              city: true,
              state: true,
              country: true,
              gender: true,
              date_of_birth: true,
              role: true,
              auth_provider: true,
              created_at: true,
              email_verified: true,
              phone_verified_at: true,
            },
          },
          items: {
            include: {
              departure: {
                include: {
                  tour: {
                    include: {
                      host: {
                        select: {
                          host_id: true,
                          display_name: true,
                          legal_business_name: true,
                          slug: true,
                          logo_url: true,
                          contact_phone: true,
                          contact_email: true,
                          city: true,
                          state: true,
                          status: true,
                          commission_rate_override: true,
                          user: {
                            select: {
                              name: true,
                              email: true,
                              phone: true,
                              picture: true,
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          tickets: {
            select: {
              ticket_id: true,
              attendee_name: true,
              attendee_email: true,
              qr_code_hash: true,
              checked_in: true,
              checked_in_at: true,
            },
          },
        },
      }),
      Promise.all([
        prisma.booking.count({ where: { items: { some: { departure_id: { not: null } } } } }),
        prisma.booking.count({ where: { items: { some: { departure_id: { not: null } } }, status: 'CONFIRMED' } }),
        prisma.booking.count({ where: { items: { some: { departure_id: { not: null } } }, status: 'PENDING_PAYMENT' } }),
        prisma.booking.count({ where: { items: { some: { departure_id: { not: null } } }, status: 'CANCELLED' } }),
        prisma.booking.count({ where: { items: { some: { departure_id: { not: null } } }, status: 'REFUNDED' } }),
      ]),
      prisma.tour.findMany({
        select: {
          tour_id: true,
          title: true,
          slug: true,
          host: { select: { host_id: true, display_name: true } },
        },
        orderBy: { title: 'asc' },
      }),
      prisma.booking.aggregate({
        where: financialWhereClause,
        _sum: {
          total_price_paise: true,
          commission_amount_paise: true,
          net_amount_paise: true,
        },
      }),
      getPlatformCommissionRate(),
    ]);

    const inr = (paise: bigint | null | undefined) => (paise == null ? 0 : Number(paise) / 100);
    const rows = rowsRaw as any[];

    const bookings = await Promise.all(
      rows.map(async (b: any) => {
        const item = b.items?.[0];
        const departure = item?.departure;
        const tour = departure?.tour;
        const host = tour?.host;
        const seats = b.items?.reduce((acc: number, curr: any) => acc + (curr.quantity || 1), 0) || 1;
        const paymentInfo = await resolvePaymentDetails(b);

        // Dynamic commission rate: resolve host custom override or live platform setting
        const activeRate = resolveAgencyCommissionRate(host?.commission_rate_override, globalPlatformRate);
        const grossInr = inr(b.total_price_paise);
        const commissionInr = Number(((grossInr * activeRate) / 100).toFixed(2));
        const netPayableInr = Math.max(0, Number((grossInr - commissionInr).toFixed(2)));

        return {
          booking_id: b.booking_id,
          booking_reference: b.booking_reference,
          tour_id: tour?.tour_id || null,
          departure_id: departure?.departure_id || null,
          status: b.status,
          total_price_inr: grossInr,
          gross_inr: grossInr,
          commission_rate: activeRate,
          commission_inr: commissionInr,
          net_payable_inr: netPayableInr,
          payment_provider: b.payment_provider || 'razorpay',
          payment_method: paymentInfo.method,
          payment_method_type: paymentInfo.method_type,
          payment_method_label: paymentInfo.method_label,
          payment_details: paymentInfo,
          provider_order_id: b.provider_order_id || null,
          provider_payment_id: b.provider_payment_id || null,
          paid_at: b.paid_at || null,
          created_at: b.created_at,
          seats,
          traveler: {
            user_id: b.user?.user_id || '',
            name: b.user?.name || 'Guest Traveler',
            email: b.user?.email || '',
            phone: b.user?.phone || null,
            picture: b.user?.picture || null,
            city: b.user?.city || null,
            state: b.user?.state || null,
            country: b.user?.country || 'India',
            gender: b.user?.gender || null,
            date_of_birth: b.user?.date_of_birth ? b.user.date_of_birth.toISOString() : null,
            role: b.user?.role || 'user',
            auth_provider: b.user?.auth_provider || 'email',
            member_since: b.user?.created_at ? b.user.created_at.toISOString() : null,
            email_verified: Boolean(b.user?.email_verified),
            phone_verified: Boolean(b.user?.phone_verified_at),
          },
          tour: tour
            ? {
              tour_id: tour.tour_id,
              title: tour.title,
              slug: tour.slug,
              cover_image_url: tour.cover_image_url || null,
              start_city: tour.start_city || null,
              destination_city: tour.destination_city || null,
              duration_days: tour.duration_days || null,
              duration_nights: tour.duration_nights || null,
              base_price: tour.base_price,
            }
            : null,
          departure: departure
            ? {
              departure_id: departure.departure_id,
              start_date: departure.start_date,
              end_date: departure.end_date,
              total_seats: departure.total_seats,
              booked_seats: departure.booked_seats,
            }
            : null,
          agency: host
            ? {
              host_id: host.host_id,
              display_name: host.display_name || host.legal_business_name || host.user?.name || 'Tour Operator',
              legal_business_name: host.legal_business_name || null,
              slug: host.slug || null,
              logo_url: host.logo_url || host.user?.picture || null,
              contact_phone: host.contact_phone || host.user?.phone || null,
              contact_email: host.contact_email || host.user?.email || null,
              city: host.city || null,
              state: host.state || null,
              status: host.status || null,
            }
            : null,
          tickets: (b.tickets || []).map((t: any) => ({
            ticket_id: t.ticket_id,
            attendee_name: t.attendee_name,
            attendee_email: t.attendee_email,
            qr_code_hash: t.qr_code_hash,
            checked_in: Boolean(t.checked_in),
            checked_in_at: t.checked_in_at ? t.checked_in_at.toISOString() : null,
            created_at: t.created_at ? t.created_at.toISOString() : null,
          })),
        };
      }));

    const totalPages = Math.ceil(total / limit) || 1;

    return {
      total,
      page,
      limit,
      total_pages: totalPages,
      counts: {
        total: statusCounts[0],
        confirmed: statusCounts[1],
        pending: statusCounts[2],
        cancelled: statusCounts[3],
        refunded: statusCounts[4],
      },
      totals: {
        gross_inr: inr(totalsAgg?._sum?.total_price_paise),
        commission_inr: bookings.length > 0
          ? Number(
            bookings
              .filter((b) => (q.status && q.status !== 'all' ? true : b.status === 'CONFIRMED' || b.status === 'PAID'))
              .reduce((sum, b) => sum + (Number(b.commission_inr) || 0), 0)
              .toFixed(2)
          )
          : Number(((inr(totalsAgg?._sum?.total_price_paise) * globalPlatformRate) / 100).toFixed(2)),
        net_inr: bookings.length > 0
          ? Number(
            bookings
              .filter((b) => (q.status && q.status !== 'all' ? true : b.status === 'CONFIRMED' || b.status === 'PAID'))
              .reduce((sum, b) => sum + (Number(b.net_payable_inr) || 0), 0)
              .toFixed(2)
          )
          : Math.max(0, Number((inr(totalsAgg?._sum?.total_price_paise) - ((inr(totalsAgg?._sum?.total_price_paise) * globalPlatformRate) / 100)).toFixed(2))),
      },
      tour_options: allTours.map((t) => ({
        tour_id: t.tour_id,
        title: t.title,
        agency_name: t.host?.display_name || 'Agency',
      })),
      bookings,
    };
  });

  // B21: bookings whose payment state the automatic reconciler could not settle.
  // Read-only DB checks (no gateway calls) so the queue is cheap to load.
  app.get('/tour-bookings/reconciliation', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const stuckBefore = new Date(Date.now() - 30 * 60 * 1000);
    const select = {
      booking_id: true, booking_reference: true, status: true, total_price_paise: true,
      refunded_amount_paise: true, provider_order_id: true, provider_payment_id: true,
      payment_provider: true, paid_at: true, created_at: true, checkout_expires_at: true,
      user: { select: { name: true, email: true } },
    } as const;
    const [stuckPending, confirmedWithoutPayment, partialRefunds] = await Promise.all([
      prisma.booking.findMany({
        where: {
          status: BOOKING_STATUSES.PENDING_PAYMENT, provider_order_id: { not: null },
          OR: [{ checkout_expires_at: { lte: stuckBefore } }, { checkout_expires_at: null, created_at: { lte: stuckBefore } }],
        },
        orderBy: { created_at: 'asc' }, take: 100, select,
      }),
      prisma.booking.findMany({
        where: {
          status: { in: [BOOKING_STATUSES.CONFIRMED, BOOKING_STATUSES.CHECKED_IN] }, provider_order_id: { not: null },
          OR: [{ provider_payment_id: null }, { paid_at: null }],
        },
        orderBy: { created_at: 'asc' }, take: 100, select,
      }),
      prisma.booking.findMany({
        where: { refunded_amount_paise: { gt: 0 }, status: { not: BOOKING_STATUSES.REFUNDED } },
        orderBy: { created_at: 'asc' }, take: 100, select,
      }),
    ]);
    const shape = (reason: string) => (b: (typeof stuckPending)[number]) => ({
      ...b,
      reason,
      total_price_paise: b.total_price_paise.toString(),
      refunded_amount_paise: (b.refunded_amount_paise ?? 0n).toString(),
    });
    const items = [
      ...stuckPending.map(shape('Checkout expired over 30 minutes ago but the payment was never settled')),
      ...confirmedWithoutPayment.map(shape('Confirmed online booking has no recorded gateway payment')),
      ...partialRefunds.map(shape('Money was refunded but the booking is not marked refunded')),
    ];
    return { count: items.length, items };
  });

  // B21: ask the gateway again for one booking and apply the result.
  app.post('/tour-bookings/:bookingId/reconcile', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { bookingId } = request.params as { bookingId: string };
    const booking = await prisma.booking.findUnique({ where: { booking_id: bookingId }, select: { user_id: true, booking_reference: true } });
    if (!booking) throw httpError(404, 'Tour booking not found');
    const result = await TourBookingService.recoverCheckout(bookingId, booking.user_id);
    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id, admin_name: admin.name, action: 'RECONCILE_TOUR_BOOKING',
        target_type: 'BOOKING', target_id: bookingId,
        details: `Re-checked ${booking.booking_reference} with the gateway: ${result?.state ?? 'unknown'}`,
      },
    });
    return { booking_id: bookingId, state: result?.state ?? null };
  });

  // B19: full gateway refund for a paid package booking (releases seats, audited).
  app.post('/tour-bookings/:bookingId/refund', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { bookingId } = request.params as { bookingId: string };
    const reason = String((request.body as { reason?: unknown } | undefined)?.reason ?? '').trim();
    if (!reason) throw httpError(400, 'Please provide a reason for the refund.');
    if (reason.length > 2000) throw httpError(400, 'Reason is too long.');
    return TourRefundService.refundBooking(bookingId, { user_id: admin.user_id, name: admin.name }, reason);
  });

  app.put('/tour-bookings/:bookingId/status', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { bookingId } = request.params as { bookingId: string };
    const { status, note } = request.body as { status: string; note?: string };

    const validStatuses: string[] = [BOOKING_STATUSES.CONFIRMED, BOOKING_STATUSES.PENDING_PAYMENT, BOOKING_STATUSES.CANCELLED, BOOKING_STATUSES.REFUNDED];
    if (!validStatuses.includes(status)) {
      throw httpError(400, `Invalid status. Must be one of: ${validStatuses.join(', ')}`);
    }

    const booking = await prisma.booking.findUnique({
      where: { booking_id: bookingId },
      include: {
        items: {
          include: {
            departure: {
              include: {
                tour: true,
              },
            },
          },
        },
      },
    });

    if (!booking) {
      throw httpError(404, 'Tour booking not found');
    }

    // Gateway state may change only through verified fulfillment/refund operations.
    if (booking.provider_order_id || status === BOOKING_STATUSES.REFUNDED) {
      throw httpError(409, 'Online payments and refunds cannot be changed manually. Please reconcile the payment or use the refund workflow.');
    }
    if (!note?.trim()) throw httpError(400, 'Please provide a reason for the manual booking adjustment.');
    const updated = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT booking_id FROM bookings WHERE booking_id = ${bookingId} FOR UPDATE`;
      const current = await tx.booking.findUnique({ where: { booking_id: bookingId } });
      if (!current || current.provider_order_id || normalizeRole(current.status) !== normalizeRole(booking.status)) {
        throw httpError(409, 'Booking changed. Please refresh before adjusting it.');
      }
      // A reservation adjustment is not evidence of money received.
      const result = await tx.booking.update({ where: { booking_id: bookingId }, data: { status } });
      await tx.adminAuditLog.create({
        data: {
          admin_id: admin.user_id, admin_name: admin.name, action: 'UPDATE_TOUR_BOOKING_STATUS',
          target_type: 'BOOKING', target_id: bookingId,
          details: `Manual reservation ${booking.booking_reference}: ${booking.status} to ${status}. Reason: ${note.trim()}`,
        },
      });
      return result;
    });

    return updated;
  });

  app.put('/tour-bookings/tickets/:ticketId/check-in', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { ticketId } = request.params as { ticketId: string };
    const { checked_in } = (request.body as { checked_in?: boolean }) || {};
    const newStatus = checked_in !== false;

    const ticket = await prisma.tourTicket.findUnique({
      where: { ticket_id: ticketId },
      include: { booking: true },
    });

    if (!ticket) {
      throw httpError(404, 'Tour ticket not found');
    }

    const updated = await prisma.tourTicket.update({
      where: { ticket_id: ticketId },
      data: {
        checked_in: newStatus,
        checked_in_at: newStatus ? new Date() : null,
      },
    });

    await prisma.adminAuditLog.create({
      data: {
        admin_id: admin.user_id,
        admin_name: admin.name,
        action: 'TOGGLE_TOUR_TICKET_CHECKIN',
        target_type: 'TOUR_TICKET',
        target_id: ticketId,
        details: `Ticket ${ticketId} check-in set to ${newStatus} for booking ${ticket.booking?.booking_reference}.`,
      },
    });

    return {
      success: true,
      ticket: {
        ticket_id: updated.ticket_id,
        checked_in: updated.checked_in,
        checked_in_at: updated.checked_in_at,
      },
    };
  });
}
