import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { tripToApi } from '../trips/trips.service.js';
import { redisManager } from '../../utils/redisManager.js';
import { isOperableHostStatus } from '../../utils/roles.js';

export class AgencyDashboardService {
  /**
   * Invalidate short-TTL dashboard summary cache for an agency/operator
   */
  static async invalidateDashboardCache(hostIdOrUserId: string): Promise<void> {
    if (!hostIdOrUserId) return;
    try {
      const keysToDel = [
        `cache:agency:dashboard:${hostIdOrUserId}`,
        `cache:agency:dashboard:v2:${hostIdOrUserId}`,
        `cache:agency:dashboard:user:${hostIdOrUserId}`,
        `cache:agency:trips:${hostIdOrUserId}`,
        `cache:agency:manifest:${hostIdOrUserId}:all`,
        `cache:tours:operator:${hostIdOrUserId}`,
        `cache:tours:user:${hostIdOrUserId}`,
        `cache:tours:bookings:${hostIdOrUserId}:20`,
        `cache:tours:bookings:v3:${hostIdOrUserId}:20`,
        `cache:tours:bookings:user:${hostIdOrUserId}:20`,
      ];

      // Also lookup paired host_id / user_id
      const profile = await prisma.hostProfile.findFirst({
        where: {
          OR: [{ host_id: hostIdOrUserId }, { user_id: hostIdOrUserId }],
        },
        select: { host_id: true, user_id: true },
      }).catch(() => null);

      if (profile) {
        keysToDel.push(
          `cache:agency:dashboard:${profile.host_id}`,
          `cache:agency:dashboard:v2:${profile.host_id}`,
          `cache:agency:dashboard:user:${profile.user_id}`,
          `cache:agency:trips:${profile.user_id}`,
          `cache:agency:trips:${profile.host_id}`,
          `cache:agency:manifest:${profile.user_id}:all`,
          `cache:agency:manifest:${profile.host_id}:all`,
          `cache:tours:operator:${profile.host_id}`,
          `cache:tours:user:${profile.user_id}`,
          `cache:tours:bookings:${profile.host_id}:20`,
          `cache:tours:bookings:user:${profile.user_id}:20`,
        );
      }

      await Promise.allSettled(keysToDel.map((k) => redisManager.del(k)));
    } catch {
      // Graceful fallback
    }
  }

  /**
   * Fast, indexed query for an Agency's Trips with pre-aggregated booking counts
   */
  static async getAgencyTrips(userId: string) {
    const profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [{ user_id: userId }, { host_id: userId }],
      },
    });

    if (!profile || !isOperableHostStatus(profile.status)) {
      return [];
    }

    const hostId = profile.host_id;
    const cacheKey = `cache:agency:trips:${hostId}`;
    const cached = await redisManager.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        // proceed
      }
    }

    const trips = await prisma.trip.findMany({
      where: {
        OR: [
          ...(hostId ? [{ host_profile_id: hostId }] : []),
          { leader_id: userId, creator_type: 'PROFESSIONAL' },
        ],
        creator_type: { not: 'INDIVIDUAL' },
      },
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
          },
        },
        _count: {
          select: {
            members: {
              where: { request_status: 'approved' },
            },
          },
        },
      },
    });

    if (trips.length === 0) return [];

    const tripIds = trips.map((t) => t.trip_id);

    const [memberStats, paidOrdersAgg] = await Promise.all([
      prisma.tripMember.groupBy({
        by: ['trip_id', 'request_status'],
        where: { trip_id: { in: tripIds } },
        _count: { _all: true },
      }),
      prisma.paymentOrder.groupBy({
        by: ['event_id'],
        where: {
          event_id: { in: tripIds },
          status: 'paid',
          reservation_status: 'confirmed',
        },
        _sum: { ticket_count: true },
      }),
    ]);

    const agencyName = profile?.display_name || trips[0]?.host_profile?.display_name || null;
    const agencyLogo = profile?.logo_url || trips[0]?.host_profile?.logo_url || null;

    const result = trips.map((t) => {
      const approvedCount = memberStats.find((s) => s.trip_id === t.trip_id && s.request_status === 'approved')?._count._all || 0;
      const pendingCount = memberStats.find((s) => s.trip_id === t.trip_id && s.request_status === 'pending')?._count._all || 0;
      const paidSeats = paidOrdersAgg.find((p) => p.event_id === t.trip_id)?._sum?.ticket_count || 0;
      const actualBookedSeats = Math.max(paidSeats, approvedCount);

      return {
        ...tripToApi(t),
        leader_name: t.leader?.name || 'Organizer',
        leader_picture: t.leader?.picture || null,
        agency_name: t.host_profile?.display_name || agencyName,
        agency_logo: t.host_profile?.logo_url || agencyLogo,
        host_display_name: t.host_profile?.display_name || agencyName,
        host_logo_url: t.host_profile?.logo_url || agencyLogo,
        is_agency_trip: true,
        member_count: actualBookedSeats,
        booked_quantity: actualBookedSeats,
        booked_count: actualBookedSeats,
        request_count: pendingCount,
      };
    });

    await redisManager.set(cacheKey, JSON.stringify(result), 300).catch(() => { });
    return result;
  }

  /**
   * Fast, optimized Agency Organizer Dashboard metrics using database-level aggregations
   */
  static async getAgencyDashboard(userId: string) {
    let profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [
          { user_id: userId },
          { host_id: userId },
        ],
      },
    });

    if (!profile) {
      const membership = await prisma.businessMember.findFirst({
        where: { user_id: userId, status: 'ACTIVE' },
        include: { host: true },
      }).catch(() => null);
      if (membership?.host) {
        profile = membership.host;
      }
    }

    if (!profile || !isOperableHostStatus(profile.status)) {
      return {
        metrics: {
          active_trips: 0,
          published_trips: 0,
          draft_trips: 0,
          completed_trips: 0,
          active_departures: 0,
          total_revenue: 0,
          gross_revenue: 0,
          total_bookings: 0,
          total_travelers: 0,
          total_confirmed_travelers: 0,
          pending_inquiries: 0,
          total_reviews: 0,
        },
        trips: [],
        recent_bookings: [],
        upcoming_departures: [],
        settlement_summary: null,
      };
    }

    const cacheKey = `cache:agency:dashboard:v2:${profile.host_id}`;
    const cached = await redisManager.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        // proceed
      }
    }

    const [
      publishedCount,
      draftCount,
      completedCount,
      tripsList,
      commercialTours,
      commercialBookings,
    ] = await Promise.all([
      prisma.trip.count({
        where: {
          OR: [
            { leader_id: userId, creator_type: 'PROFESSIONAL' },
            { host_profile_id: profile.host_id },
          ],
          status: { in: ['planning', 'active'] },
        },
      }),
      prisma.trip.count({
        where: {
          OR: [
            { leader_id: userId, creator_type: 'PROFESSIONAL' },
            { host_profile_id: profile.host_id },
          ],
          status: 'draft',
        },
      }),
      prisma.trip.count({
        where: {
          OR: [
            { leader_id: userId, creator_type: 'PROFESSIONAL' },
            { host_profile_id: profile.host_id },
          ],
          status: 'completed',
        },
      }),
      prisma.trip.findMany({
        where: {
          OR: [
            { leader_id: userId, creator_type: 'PROFESSIONAL' },
            { host_profile_id: profile.host_id },
          ],
        },
        select: {
          trip_id: true,
          price_per_person: true,
          _count: {
            select: {
              members: {
                where: {
                  request_status: 'approved',
                  user_id: { not: userId },
                },
              },
            },
          },
        },
      }),
      // Commercial Tour Packages & Departures
      prisma.tour
        ? prisma.tour.findMany({
          where: { host_id: profile.host_id },
          select: {
            tour_id: true,
            status: true,
            departures: {
              select: {
                departure_id: true,
                status: true,
                total_seats: true,
                booked_seats: true,
                start_date: true,
              },
            },
          },
        }).catch(() => [])
        : Promise.resolve([]),
      // Commercial Confirmed Bookings
      prisma.booking
        ? prisma.booking.findMany({
          where: {
            items: {
              some: {
                departure: {
                  tour: { host_id: profile.host_id },
                },
              },
            },
            status: { in: ['CONFIRMED', 'PAID'] },
          },
          select: {
            booking_id: true,
            total_price_paise: true,
            items: {
              select: {
                quantity: true,
              },
            },
          },
        }).catch(() => [])
        : Promise.resolve([]),
    ]);

    const tripIds = tripsList.map((t: { trip_id: string }) => t.trip_id);
    const paidOrdersAgg = tripIds.length > 0
      ? await prisma.paymentOrder.aggregate({
        where: {
          event_id: { in: tripIds },
          status: 'paid',
          reservation_status: 'confirmed',
        },
        _sum: { ticket_count: true, amount: true },
        _count: { order_id: true },
      })
      : { _sum: { ticket_count: 0, amount: 0 }, _count: { order_id: 0 } };

    const tripPaidAmount = paidOrdersAgg._sum?.amount || 0;
    const tripPaidSeats = paidOrdersAgg._sum?.ticket_count || 0;
    const totalBookingsCount = paidOrdersAgg._count?.order_id || 0;

    const tripMemberSeats = tripsList.reduce((sum: number, t: { _count?: { members?: number } }) => sum + (t._count?.members || 0), 0);
    const estimatedFallbackRevenue = tripsList.reduce((sum: number, t: { price_per_person: number | null; _count?: { members?: number } }) => sum + ((t.price_per_person || 0) * (t._count?.members || 0)), 0);

    const tripRevenue = tripPaidAmount > 0 ? tripPaidAmount : estimatedFallbackRevenue;
    const legacyTravelers = Math.max(tripPaidSeats, tripMemberSeats);

    // Commercial Tour aggregations
    const commPublishedCount = (commercialTours as any[]).filter((t: any) =>
      ['PUBLISHED', 'OPEN'].includes((t.status || '').toUpperCase()) || (t.departures && t.departures.length > 0)
    ).length;
    const commDraftCount = (commercialTours as any[]).filter((t: any) =>
      (t.status || '').toUpperCase() === 'DRAFT' && (!t.departures || t.departures.length === 0)
    ).length;

    const commDepartures = (commercialTours as any[]).flatMap((t: any) => t.departures || []);
    const commActiveDeparturesCount = commDepartures.filter((d: any) =>
      ['OPEN', 'SOLD_OUT', 'CONFIRMED'].includes((d.status || 'OPEN').toUpperCase())
    ).length;
    const commBookedSeats = commDepartures.reduce((sum: number, d: any) => sum + (Number(d.booked_seats) || 0), 0);

    const commBookingsCount = (commercialBookings as any[]).length;
    const commRevenue = (commercialBookings as any[]).reduce((sum: number, b: any) => sum + (Number(b.total_price_paise || 0) / 100), 0);
    const commPassengers = (commercialBookings as any[]).reduce((sum: number, b: any) => {
      const q = b.items?.reduce((itemSum: number, i: any) => itemSum + (Number(i.quantity) || 1), 0) || 1;
      return sum + q;
    }, 0);

    const totalPublished = publishedCount + commPublishedCount;
    const totalDrafts = draftCount + commDraftCount;
    const totalActiveDepartures = publishedCount + (commActiveDeparturesCount > 0 ? commActiveDeparturesCount : commDepartures.length);
    const totalBookings = totalBookingsCount + commBookingsCount;
    const totalTravelers = legacyTravelers + Math.max(commBookedSeats, commPassengers);
    const totalGrossRevenue = Number((tripRevenue + commRevenue).toFixed(2));

    const result = {
      status: profile.status.toUpperCase(),
      host_id: profile.host_id,
      agency_id: profile.host_id,
      display_name: profile.display_name,
      logo_url: profile.logo_url,
      city: profile.city,
      state: profile.state,
      country: profile.country,
      tagline: profile.tagline,
      bio: profile.bio,
      contact_phone: profile.contact_phone,
      contact_email: profile.contact_email,
      website: profile.website,
      rating: null,
      metrics: {
        published_trips: totalPublished,
        draft_trips: totalDrafts,
        completed_trips: completedCount,
        active_departures: totalActiveDepartures,
        total_bookings: totalBookings,
        total_travelers: totalTravelers,
        total_confirmed_travelers: totalTravelers,
        gross_revenue: totalGrossRevenue,
        total_revenue: totalGrossRevenue,
        total_reviews: 0,
      },
    };

    await redisManager.set(cacheKey, JSON.stringify(result), 60).catch(() => { });
    return result;
  }
}
