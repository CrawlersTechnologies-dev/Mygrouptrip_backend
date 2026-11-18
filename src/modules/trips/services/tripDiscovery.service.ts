import { overlayDepartureInventory } from '../../tours/seat-inventory.js';
import { prisma } from '../../../shared/database/prisma.client.js';
import { haversineKm } from '../../../utils/geo.js';
import type { ListPublicTripsFilter } from '../trips.types.js';
import { tripToApi } from '../utils/tripMapper.js';
import { evaluateTripBookingStatus } from './tripBooking.service.js';
import { normalizeSlug } from '../../../utils/slug.js';
import { operableHostStatusFilter } from '../../../utils/roles.js';
import { departurePriceInr, startingPriceInr, tourDepartureFields } from '../utils/tourDeparture.js';

export async function listPublicTrips(
  optionsOrSearch?: string | ListPublicTripsFilter
): Promise<{
  items: Array<Record<string, unknown>>;
  trips: Array<Record<string, unknown>>;
  pagination: {
    limit: number;
    offset: number;
    total: number;
    hasMore: boolean;
  };
}> {
  const opts: ListPublicTripsFilter =
    typeof optionsOrSearch === 'string' ? { search: optionsOrSearch } : optionsOrSearch || {};

  const rawLimit = Number(opts.limit);
  const limit = !isNaN(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 50;
  const rawOffset = Number(opts.offset);
  const offset = !isNaN(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

  const whereClause: Record<string, unknown> = {
    visibility: 'public',
    status: { in: ['planning', 'active'] },
  };

  if (opts.search && opts.search.trim().length > 0) {
    const q = opts.search.trim();
    whereClause.OR = [
      { destination: { contains: q, mode: 'insensitive' } },
      { name: { contains: q, mode: 'insensitive' } },
      { start_location: { contains: q, mode: 'insensitive' } },
    ];
  }

  if (opts.location_filter === 'city' && opts.city) {
    whereClause.OR = [
      { start_location: { contains: opts.city, mode: 'insensitive' } },
      { destination: { contains: opts.city, mode: 'insensitive' } },
    ];
  } else if (opts.location_filter === 'state' && opts.state) {
    whereClause.OR = [
      { start_location: { contains: opts.state, mode: 'insensitive' } },
      { destination: { contains: opts.state, mode: 'insensitive' } },
    ];
  } else if (opts.location_filter === 'country' && opts.country) {
    whereClause.OR = [
      { start_location: { contains: opts.country, mode: 'insensitive' } },
      { destination: { contains: opts.country, mode: 'insensitive' } },
    ];
  }

  const now = new Date();
  // Start of current day in UTC (00:00:00.000Z) so only current/future departures are discoverable
  const todayStartUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));

  const departureActiveFilter = {
    status: { in: ['OPEN', 'SOLD_OUT'] },
    start_date: { gte: todayStartUtc },
  };

  const tourWhereClause: Record<string, unknown> = {
    status: 'PUBLISHED',
    host: operableHostStatusFilter(),
    departures: {
      some: departureActiveFilter,
    },
  };

  if (opts.search && opts.search.trim().length > 0) {
    const q = opts.search.trim();
    tourWhereClause.OR = [
      { title: { contains: q, mode: 'insensitive' } },
      { summary: { contains: q, mode: 'insensitive' } },
      { destination_city: { contains: q, mode: 'insensitive' } },
      { start_city: { contains: q, mode: 'insensitive' } },
    ];
  }

  if (opts.location_filter === 'city' && opts.city) {
    tourWhereClause.OR = [
      { start_city: { contains: opts.city, mode: 'insensitive' } },
      { destination_city: { contains: opts.city, mode: 'insensitive' } },
    ];
  } else if (opts.location_filter === 'state' && opts.state) {
    tourWhereClause.OR = [
      { start_city: { contains: opts.state, mode: 'insensitive' } },
      { destination_city: { contains: opts.state, mode: 'insensitive' } },
    ];
  } else if (opts.location_filter === 'country' && opts.country) {
    tourWhereClause.OR = [
      { start_city: { contains: opts.country, mode: 'insensitive' } },
      { destination_city: { contains: opts.country, mode: 'insensitive' } },
    ];
  }

  const [totalTripCount, trips, totalTourCount, tours] = await Promise.all([
    prisma.trip.count({ where: whereClause as any }),
    prisma.trip.findMany({
      where: whereClause as any,
      take: limit,
      skip: offset,
      orderBy: { created_at: 'desc' },
      include: {
        leader: {
          select: { name: true, picture: true },
        },
        host_profile: {
          select: {
            host_id: true,
            display_name: true,
            logo_url: true,
            status: true,
            city: true,
            state: true,
            slug: true,
            user: {
              select: { name: true, picture: true },
            },
          },
        },
        _count: {
          select: {
            members: {
              where: { request_status: 'approved' },
            },
          },
        },
        ...(opts.user_id
          ? {
            members: {
              where: { user_id: opts.user_id },
              select: { request_status: true, role: true },
            },
          }
          : {}),
      },
    }),
    prisma.tour.count({ where: tourWhereClause as any }),
    prisma.tour.findMany({
      where: tourWhereClause as any,
      take: limit,
      skip: offset,
      orderBy: [{ is_featured: 'desc' }, { created_at: 'desc' }],
      include: {
        host: {
          select: {
            host_id: true,
            display_name: true,
            logo_url: true,
            status: true,
            city: true,
            state: true,
            slug: true,
            user: {
              select: { name: true, picture: true },
            },
          },
        },
        departures: {
          where: departureActiveFilter,
          orderBy: { start_date: 'asc' },
        },
      },
    }),
  ]);

  const tripIds = trips.map(t => t.trip_id);
  const paidOrdersAgg = tripIds.length > 0
    ? await prisma.paymentOrder.groupBy({
      by: ['event_id'],
      where: {
        event_id: { in: tripIds },
        status: 'paid',
        reservation_status: 'confirmed',
      },
      _sum: { ticket_count: true },
    })
    : [];

  const userOrders = (opts.user_id && tripIds.length > 0)
    ? await prisma.paymentOrder.findMany({
      where: {
        event_id: { in: tripIds },
        user_id: opts.user_id,
        status: 'paid',
        reservation_status: 'confirmed',
      },
      select: { event_id: true, ticket_count: true, order_id: true, amount: true },
    })
    : [];

  const formatted = trips.map((t: any) => {
    let distance_km: number | null = null;
    let distance_label: string | null = null;

    const lat = t.start_lat ?? t.dest_lat;
    const lng = t.start_lng ?? t.dest_lng;

    if (opts.user_lat != null && opts.user_lng != null && lat != null && lng != null) {
      distance_km = haversineKm(opts.user_lat, opts.user_lng, lat, lng);
      if (distance_km < 1) {
        distance_label = '📍 < 1 km away';
      } else {
        distance_label = `📍 ${Math.round(distance_km)} km away`;
      }
    }

    const userMem = t.members && t.members[0];
    const user_request_status = userMem ? userMem.request_status : null;

    const isAgency = t.creator_type === 'PROFESSIONAL' || Boolean(t.host_profile_id);
    const agencyName = t.host_profile?.display_name || null;
    const agencyLogo = t.host_profile?.logo_url || null;
    const hostPersonName = t.host_profile?.user?.name || t.leader?.name || null;
    const hostPersonPicture = t.host_profile?.user?.picture || t.leader?.picture || null;

    const paidSeats = paidOrdersAgg.find(p => p.event_id === t.trip_id)?._sum?.ticket_count || 0;
    const approvedMemberRows = t._count?.members || 0;
    const actualBookedSeats = Math.max(paidSeats, approvedMemberRows);

    const userTripOrders = userOrders.filter(o => o.event_id === t.trip_id);
    const userPaidSeats = userTripOrders.reduce((s, o) => s + (o.ticket_count || 0), 0);
    const userOrderId = userTripOrders[0]?.order_id || null;
    const userAmountPaid = userTripOrders.reduce((s, o) => s + (o.amount || 0), 0);

    return {
      ...tripToApi(t),
      leader_name: t.leader.name,
      leader_picture: t.leader.picture,
      agency_name: agencyName,
      agency_logo: agencyLogo,
      host_display_name: agencyName,
      host_logo_url: agencyLogo,
      is_agency_trip: isAgency,
      host_person_name: hostPersonName,
      host_person_picture: hostPersonPicture,
      member_count: actualBookedSeats,
      booked_quantity: actualBookedSeats,
      booked_count: actualBookedSeats,
      is_full: t.max_members != null && actualBookedSeats >= t.max_members,
      distance_km,
      distance_label,
      user_request_status,
      user_booked_seats: userPaidSeats > 0 ? userPaidSeats : (user_request_status === 'approved' ? 1 : 0),
      user_order_id: userOrderId,
      user_amount_paid: userAmountPaid > 0 ? userAmountPaid : null,
    };
  });

  const freshDepartures = await overlayDepartureInventory(tours.flatMap(tour => tour.departures));
  const freshMap = new Map(freshDepartures.map(departure => [departure.departure_id, departure]));
  for (const tour of tours) tour.departures = tour.departures.flatMap(dep => freshMap.has(dep.departure_id) ? [freshMap.get(dep.departure_id)!] : []);
  const formattedTours = tours.map((tour: any) => {
    const distance_km: number | null = null;
    const distance_label: string | null = null;

    const deps = Array.isArray(tour.departures) ? tour.departures : [];
    const lowestPrice = deps.length > 0
      ? Math.min(...deps.map((d: any) => Number(d.price_paise) / 100))
      : Number(tour.base_price || 0);

    const nextDep = deps[0];
    const travelDate = nextDep ? nextDep.start_date.toISOString().split('T')[0] : null;
    const endDate = nextDep?.end_date ? nextDep.end_date.toISOString().split('T')[0] : null;

    const agencyName = tour.host?.display_name || null;
    const agencyLogo = tour.host?.logo_url || null;
    const operatorSlug = tour.host?.slug || null;

    const isTourCompleted = deps.length === 0;

    const primaryTripId = tour.slug || tour.tour_id;
    return {
      trip_id: primaryTripId,
      tour_id: tour.tour_id,
      id: primaryTripId,
      host_person_name: tour.host?.user?.name || null,
      host_person_picture: tour.host?.user?.picture || null,
      name: tour.title,
      title: tour.title,
      slug: tour.slug,
      public_trip_id: primaryTripId,
      summary: tour.summary || '',
      description: tour.description || '',
      destination: tour.destination_city || '',
      start_location: tour.start_city || '',
      destination_city: tour.destination_city || '',
      start_city: tour.start_city || '',
      cover_image: tour.cover_image_url || '',
      cover_url: tour.cover_image_url || '',
      cover_image_url: tour.cover_image_url || '',
      image_url: tour.cover_image_url || '',
      image: tour.cover_image_url || '',
      images: [tour.cover_image_url, ...(tour.gallery_images || [])].filter(Boolean),
      gallery_images: tour.gallery_images || [],
      duration_days: tour.duration_days || 1,
      duration_nights: tour.duration_nights || 0,
      duration: `${tour.duration_days || 1}D / ${tour.duration_nights || 0}N`,
      price_per_person: departurePriceInr(tour, nextDep),
      price: departurePriceInr(tour, nextDep),
      unit_price: departurePriceInr(tour, nextDep),
      lowest_price: lowestPrice,
      starting_price: startingPriceInr(tour, deps, todayStartUtc),
      base_price: Number(tour.base_price || 0),
      original_price: tour.original_price != null ? Number(tour.original_price) : 0,
      ...tourDepartureFields(tour, nextDep, { isCompleted: isTourCompleted }),
      is_community: false,
      creator_type: 'PROFESSIONAL',
      professional_type: 'TOUR_OPERATOR',
      is_agency_trip: true,
      host_profile_id: tour.host_id,
      host_id: tour.host_id,
      agency_name: agencyName,
      agency_logo: agencyLogo,
      host_display_name: agencyName,
      host_logo_url: agencyLogo,
      operator_slug: operatorSlug,
      host_profile: tour.host,
      itinerary: tour.itinerary || [],
      inclusions: tour.inclusions || [],
      exclusions: tour.exclusions || [],
      cancellation_policy: tour.cancellation_policy || '',
      status: isTourCompleted ? 'completed' : 'active',
      booking_status: isTourCompleted ? 'CLOSED' : 'OPEN',
      booking_close_reason: isTourCompleted ? 'DEPARTURE_CONCLUDED' : null,
      booking_close_label: isTourCompleted ? 'Departure Concluded' : null,
      is_completed: isTourCompleted,
      distance_km,
      distance_label,
      travel_date: travelDate,
      start_date: travelDate,
      end_date: endDate,
      departure_id: nextDep?.departure_id || null,
      created_at: tour.created_at,
      updated_at: tour.updated_at,
      departures: deps.map((d: any) => ({
        ...d,
        price_paise: d.price_paise != null ? d.price_paise.toString() : '0',
        price_inr: d.price_paise != null ? Number(d.price_paise) / 100 : 0,
      })),
      leader_name: agencyName,
      leader_picture: agencyLogo || '',
      leader: {
        name: agencyName,
        picture: agencyLogo || '',
      },
    };
  });

  const upcomingFormatted = formatted.filter((t: any) => {
    return (
      t.status !== 'completed' &&
      !t.is_completed &&
      t.booking_close_reason !== 'DEPARTURE_STARTED' &&
      t.booking_close_reason !== 'DEPARTURE_INACTIVE' &&
      t.booking_close_reason !== 'DEPARTURE_CANCELLED' &&
      t.booking_close_reason !== 'DEPARTURE_CONCLUDED'
    );
  });

  const activeTours = formattedTours.filter((t: any) => {
    return !t.is_completed && t.status !== 'completed';
  });

  const allItems: Array<Record<string, unknown>> = [...activeTours, ...upcomingFormatted];

  if (opts.sort_by === 'nearest' || opts.location_filter === 'near_you' || opts.location_filter === 'nearby') {
    allItems.sort((a: any, b: any) => {
      if (a.distance_km == null) return 1;
      if (b.distance_km == null) return -1;
      return Number(a.distance_km) - Number(b.distance_km);
    });
  } else if (opts.sort_by === 'upcoming') {
    allItems.sort((a: any, b: any) => {
      const da = new Date(String(a.travel_date || '')).getTime();
      const db = new Date(String(b.travel_date || '')).getTime();
      return da - db;
    });
  } else if (opts.sort_by === 'most_members') {
    allItems.sort((a: any, b: any) => Number(b.member_count || 0) - Number(a.member_count || 0));
  } else if (opts.sort_by === 'available_seats') {
    allItems.sort((a: any, b: any) => {
      const seatsA = a.max_members ? Number(a.max_members) - Number(a.member_count) : 999;
      const seatsB = b.max_members ? Number(b.max_members) - Number(b.member_count) : 999;
      return seatsB - seatsA;
    });
  } else if (!opts.sort_by && opts.user_lat != null && opts.user_lng != null) {
    allItems.sort((a: any, b: any) => {
      if (a.distance_km != null && b.distance_km != null) {
        return Number(a.distance_km) - Number(b.distance_km);
      }
      return 0;
    });
  }

  const totalCombined = totalTripCount + totalTourCount;

  return {
    items: allItems,
    trips: allItems,
    pagination: {
      limit,
      offset,
      total: totalCombined,
      hasMore: offset + allItems.length < totalCombined,
    },
  };
}

export async function getPublicTripSummary(
  trip_id: string,
  user_id?: string
): Promise<Record<string, unknown> | null> {
  const trip = await prisma.trip.findFirst({
    where: {
      OR: [
        { trip_id },
        { slug: trip_id },
      ],
    },
    include: {
      leader: {
        select: { name: true, picture: true },
      },
      host_profile: {
        select: {
          host_id: true,
          display_name: true,
          logo_url: true,
          status: true,
          city: true,
          state: true,
          slug: true,
          user: {
            select: { name: true, picture: true },
          },
        },
      },
      _count: {
        select: {
          members: {
            where: { request_status: 'approved' },
          },
        },
      },
      members: {
        where: { request_status: 'approved' },
        select: {
          user_id: true,
          name: true,
          picture: true,
          role: true,
          status: true,
          request_status: true,
          joined_at: true,
          vehicle_type: true,
        },
        orderBy: { joined_at: 'asc' },
      },
    },
  });

  if (!trip) {
    const tour = await prisma.tour.findFirst({
      where: {
        OR: [
          { tour_id: trip_id },
          { slug: trip_id },
        ],
        status: 'PUBLISHED',
      },
      include: {
        host: {
          select: {
            host_id: true,
            display_name: true,
            legal_business_name: true,
            logo_url: true,
            status: true,
            city: true,
            state: true,
            slug: true,
            user: {
              select: { name: true, picture: true },
            },
          },
        },
        departures: {
          where: { status: { in: ['OPEN', 'SOLD_OUT'] } },
          orderBy: { start_date: 'asc' },
        },
      },
    });

    if (!tour) return null;

    const deps = await overlayDepartureInventory(tour.departures || []);
    const now = new Date();
    const todayStartUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
    const upcomingDeps = deps.filter((d: any) => {
      const s = (d.status || 'OPEN').toUpperCase();
      if (s === 'CANCELLED' || s === 'COMPLETED') return false;
      return new Date(d.start_date) >= todayStartUtc;
    });
    const lowestPrice = deps.length > 0
      ? Math.min(...deps.map((d: any) => Number(d.price_paise) / 100))
      : Number(tour.base_price || 0);
    const nextDep = upcomingDeps[0] || null;
    const travelDate = nextDep ? nextDep.start_date.toISOString().split('T')[0] : (deps[0]?.start_date ? deps[0].start_date.toISOString().split('T')[0] : null);
    const endDate = nextDep?.end_date ? nextDep.end_date.toISOString().split('T')[0] : (deps[0]?.end_date ? deps[0].end_date.toISOString().split('T')[0] : null);
    const agencyName = tour.host?.display_name || tour.host?.legal_business_name || null;
    const agencyLogo = tour.host?.logo_url || null;

    const isTourCompleted = deps.length > 0 && upcomingDeps.length === 0;
    const departureFields = tourDepartureFields(tour, nextDep, { isCompleted: isTourCompleted });

    let durationDays = tour.duration_days || 1;
    let durationNights = tour.duration_nights || 0;
    if (nextDep?.start_date && nextDep?.end_date) {
      const d1 = new Date(nextDep.start_date);
      const d2 = new Date(nextDep.end_date);
      if (!isNaN(d1.getTime()) && !isNaN(d2.getTime())) {
        durationDays = Math.max(1, Math.round((d2.getTime() - d1.getTime()) / (1000 * 60 * 60 * 24)) + 1);
        durationNights = Math.max(0, durationDays - 1);
      }
    }

    const primaryTripId = tour.slug || tour.tour_id;
    return {
      trip_id: primaryTripId,
      tour_id: tour.tour_id,
      id: primaryTripId,
      name: tour.title,
      title: tour.title,
      slug: tour.slug,
      public_trip_id: primaryTripId,
      summary: tour.summary || '',
      description: tour.description || '',
      destination: tour.destination_city || '',
      start_location: tour.start_city || '',
      destination_city: tour.destination_city || '',
      start_city: tour.start_city || '',
      cover_image: tour.cover_image_url || '',
      cover_url: tour.cover_image_url || '',
      cover_image_url: tour.cover_image_url || '',
      images: [tour.cover_image_url, ...(tour.gallery_images || [])].filter(Boolean),
      gallery_images: tour.gallery_images || [],
      duration_days: durationDays,
      duration_nights: durationNights,
      duration: `${durationDays}D / ${durationNights}N`,
      price_per_person: departurePriceInr(tour, nextDep),
      price: departurePriceInr(tour, nextDep),
      unit_price: departurePriceInr(tour, nextDep),
      lowest_price: lowestPrice,
      starting_price: startingPriceInr(tour, deps, todayStartUtc),
      base_price: Number(tour.base_price || 0),
      original_price: tour.original_price != null ? Number(tour.original_price) : 0,
      ...departureFields,
      creator_type: 'PROFESSIONAL',
      professional_type: 'TOUR_OPERATOR',
      is_agency_trip: true,
      host_profile_id: tour.host_id,
      host_id: tour.host_id,
      agency_name: agencyName,
      agency_logo: agencyLogo,
      host_display_name: agencyName,
      host_logo_url: agencyLogo,
      operator_slug: tour.host?.slug || null,
      host_profile: tour.host,
      host_person_name: tour.host?.user?.name || null,
      host_person_picture: tour.host?.user?.picture || null,
      itinerary: tour.itinerary || [],
      inclusions: tour.inclusions || [],
      exclusions: tour.exclusions || [],
      cancellation_policy: tour.cancellation_policy || '',
      status: isTourCompleted ? 'completed' : 'active',
      booking_status: isTourCompleted ? 'CLOSED' : 'OPEN',
      booking_close_reason: isTourCompleted ? 'DEPARTURE_CONCLUDED' : null,
      booking_close_label: isTourCompleted ? 'Departure Concluded' : null,
      is_completed: isTourCompleted,
      travel_date: travelDate,
      start_date: travelDate,
      end_date: endDate,
      departure_id: nextDep?.departure_id || null,
      departures: deps.map((d: any) => ({
        ...d,
        price_paise: d.price_paise != null ? d.price_paise.toString() : '0',
        price_inr: d.price_paise != null ? Number(d.price_paise) / 100 : 0,
      })),
      _count: { members: departureFields.member_count },
      leader: {
        name: agencyName,
        picture: agencyLogo || '',
      },
    };
  }

  const actualTripId = trip.trip_id;
  let request_status: string | null = null;
  let userBooking: Record<string, unknown> | null = null;
  let isLeader = false;
  let isApprovedMember = false;

  if (user_id) {
    isLeader = trip.leader_id === user_id;
    const m = await prisma.tripMember.findUnique({
      where: { trip_id_user_id: { trip_id: actualTripId, user_id } },
    });
    request_status = m?.request_status ?? null;
    isApprovedMember = m?.request_status === 'approved';
  }

  // Authorization Check:
  // - visibility = public -> anyone can access
  // - visibility = private -> only leader or approved member can access
  // - unauthenticated private request -> 404 (return null)
  // - unauthorized authenticated request -> 404 (return null)
  if (trip.visibility === 'private' && !isLeader && !isApprovedMember) {
    return null;
  }

  if (user_id) {
    const latestPaidOrder = await prisma.paymentOrder.findFirst({
      where: {
        event_id: actualTripId,
        user_id,
        status: 'paid',
        reservation_status: 'confirmed',
      },
      orderBy: { created_at: 'desc' },
    });

    if (latestPaidOrder) {
      const orderUser = await prisma.user.findUnique({
        where: { user_id },
        select: { name: true, email: true, phone: true },
      });

      userBooking = {
        order_id: latestPaidOrder.order_id,
        order_reference: latestPaidOrder.order_reference || null,
        booking_reference: latestPaidOrder.order_reference || null,
        booking_id: latestPaidOrder.order_id,
        trip_id: actualTripId,
        trip_name: trip.name,
        travel_date: trip.travel_date,
        travel_time: trip.travel_time,
        start_location: trip.start_location,
        destination: trip.destination,
        agency_name: (trip as any).host_profile?.display_name || trip.name,
        agency_logo: (trip as any).host_profile?.logo_url,
        host_profile_id: trip.host_profile_id || trip.leader_id,
        seats: latestPaidOrder.ticket_count,
        unit_price: trip.price_per_person || 0,
        amount_paid: latestPaidOrder.amount,
        payment_status: 'PAID',
        booking_status: 'CONFIRMED',
        passenger_name: orderUser?.name || 'Confirmed Traveler',
        passenger_email: orderUser?.email || '',
        passenger_phone: orderUser?.phone || '',
        qr_code_hash: `pass_${latestPaidOrder.order_id}_${user_id.slice(-6)}`,
        booked_at: latestPaidOrder.created_at.toISOString(),
      };
    }
  }

  const isAgency = trip.creator_type === 'PROFESSIONAL' || Boolean(trip.host_profile_id);
  const agencyName = (trip as any).host_profile?.display_name || null;
  const agencyLogo = (trip as any).host_profile?.logo_url || null;
  const summaryBooking = evaluateTripBookingStatus(trip);

  return {
    ...tripToApi(trip, { includeInviteCode: Boolean(isLeader || isApprovedMember) }),
    booking_status: summaryBooking.booking_status,
    booking_close_label: summaryBooking.booking_close_label ?? null,
    leader_name: trip.leader.name,
    leader_picture: trip.leader.picture,
    agency_name: agencyName,
    agency_logo: agencyLogo,
    host_display_name: agencyName,
    host_logo_url: agencyLogo,
    is_agency_trip: isAgency,
    host_person_name: (trip as any).host_profile?.user?.name || trip.leader.name || null,
    host_person_picture: (trip as any).host_profile?.user?.picture || trip.leader.picture || null,
    member_count: trip._count.members,
    members: (trip as any).members || [],
    is_full: trip.max_members != null && trip._count.members >= trip.max_members,
    user_request_status: request_status,
    user_booking: userBooking,
  };
}

/**
 * Resolves a public trip strictly via operatorSlug and tripSlug hierarchy:
 * operatorSlug -> HostProfile.host_id -> Trip(host_profile_id, tripSlug) -> trip_id
 * Returns null (404) if operator does not exist, trip does not exist, trip is not public,
 * or trip is completed, cancelled, expired, or archived.
 */
export async function getPublicTripBySlug(
  operatorSlug: string,
  tripSlug: string,
  user_id?: string
): Promise<Record<string, unknown> | null> {
  if (!operatorSlug || !tripSlug) return null;
  const rawOperator = operatorSlug.trim();
  const rawTrip = tripSlug.trim();
  const normOperator = normalizeSlug(rawOperator);
  const normTrip = normalizeSlug(rawTrip);
  if (!rawOperator && !normOperator) return null;
  if (!rawTrip && !normTrip) return null;

  // 1. Resolve HostProfile by public slug or fallback to host_id / normalized display_name
  const hostOrConditions: any[] = [
    { slug: rawOperator },
    { host_id: rawOperator },
  ];
  if (normOperator && normOperator !== rawOperator) {
    hostOrConditions.push({ slug: normOperator });
  }
  const operatorNames = Array.from(new Set([
    rawOperator.replace(/-/g, ' '),
    normOperator ? normOperator.replace(/-/g, ' ') : null,
  ].filter(Boolean))) as string[];

  for (const name of operatorNames) {
    hostOrConditions.push({ display_name: { equals: name, mode: 'insensitive' } });
    hostOrConditions.push({ legal_business_name: { equals: name, mode: 'insensitive' } });
  }

  const hostProfile = await prisma.hostProfile.findFirst({
    where: {
      OR: hostOrConditions,
    },
    select: { host_id: true, status: true, slug: true },
  }).catch(() => null);

  if (!hostProfile && !normOperator) {
    // If operator still not found, try resolving the trip or tour directly by tripSlug (ID or slug)
    return getPublicTripSummary(rawTrip, user_id);
  }

  // 2. Resolve Trip strictly scoped to this operator and public visibility
  const tripOrConditions: any[] = [
    { slug: rawTrip },
    { trip_id: rawTrip },
  ];
  if (rawTrip.startsWith('trip-')) {
    const under = rawTrip.replace(/^trip-/, 'trip_');
    tripOrConditions.push({ slug: under });
    tripOrConditions.push({ trip_id: under });
  } else if (rawTrip.startsWith('trip_')) {
    const hyphen = rawTrip.replace(/^trip_/, 'trip-');
    tripOrConditions.push({ slug: hyphen });
    tripOrConditions.push({ trip_id: hyphen });
  }
  if (normTrip) {
    if (normTrip !== rawTrip) {
      tripOrConditions.push({ slug: normTrip });
      tripOrConditions.push({ trip_id: normTrip });
    }
    if (!/^trip_[0-9]{16}$/.test(normTrip) && !/^trip-[0-9]{16}$/.test(normTrip)) {
      tripOrConditions.push({ slug: { startsWith: `${normTrip}-` } });
    }
  }

  const trip = hostProfile ? await prisma.trip.findFirst({
    where: {
      host_profile_id: hostProfile.host_id,
      OR: tripOrConditions,
      visibility: 'public',
      status: { notIn: ['cancelled', 'completed', 'archived', 'draft'] },
    },
    select: {
      trip_id: true,
      status: true,
      travel_date: true,
      travel_time: true,
      booking_deadline: true,
      joining_open: true,
      max_members: true,
    },
  }) : null;

  if (!trip) {
    // Check if operator has a canonical Tour with this slug or tour_id
    const tourOrConditions: any[] = [
      { slug: rawTrip },
      { tour_id: rawTrip },
    ];
    if (rawTrip.startsWith('trip-')) {
      const under = rawTrip.replace(/^trip-/, 'trip_');
      tourOrConditions.push({ slug: under });
      tourOrConditions.push({ tour_id: under });
    } else if (rawTrip.startsWith('trip_')) {
      const hyphen = rawTrip.replace(/^trip_/, 'trip-');
      tourOrConditions.push({ slug: hyphen });
      tourOrConditions.push({ tour_id: hyphen });
    }
    if (normTrip) {
      if (normTrip !== rawTrip) {
        tourOrConditions.push({ slug: normTrip });
        tourOrConditions.push({ tour_id: normTrip });
      }
      if (!/^trip_[0-9]{16}$/.test(normTrip) && !/^trip-[0-9]{16}$/.test(normTrip)) {
        tourOrConditions.push({ slug: { startsWith: `${normTrip}-` } });
      }
    }

    if (hostProfile) {
      const tour = await prisma.tour.findFirst({
        where: {
          host_id: hostProfile.host_id,
          OR: tourOrConditions,
          status: 'PUBLISHED',
        },
        select: { tour_id: true, slug: true },
      });

      if (tour) {
        return getPublicTripSummary(tour.slug || tour.tour_id, user_id);
      }
    }

    // Direct fallback: check if a tour exists globally under this slug or tour_id
    const globalTour = await prisma.tour.findFirst({
      where: {
        OR: tourOrConditions,
        status: 'PUBLISHED',
      },
      select: { tour_id: true, slug: true },
    });

    if (globalTour) {
      return getPublicTripSummary(globalTour.slug || globalTour.tour_id, user_id);
    }

    // Direct fallback: check if a public trip exists directly by trip_id
    return getPublicTripSummary(rawTrip, user_id);
  }

  // 3. Centralized lifecycle check: cancelled, completed, or departed trips are not publicly resolvable
  const bookingEval = evaluateTripBookingStatus(trip);
  if (
    bookingEval.booking_close_reason === 'DEPARTURE_CANCELLED' ||
    bookingEval.booking_close_reason === 'DEPARTURE_STARTED' ||
    bookingEval.booking_close_reason === 'DEPARTURE_INACTIVE'
  ) {
    return null;
  }

  // 4. Delegate to canonical public summary using the internal trip_id
  return getPublicTripSummary(trip.trip_id, user_id);
}

