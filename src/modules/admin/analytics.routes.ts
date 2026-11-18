import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { rateLimit } from '../../utils/rateLimit.js';
import { getSearchConsoleAnalytics } from '../../services/searchConsole.service.js';
import { redisManager } from '../../utils/redisManager.js';
import { assertAdminSectionAccess } from './admin.middleware.js';

function requireAdminUser(request: FastifyRequest) {
  assertAdminSectionAccess(request);
  return requireUser(request);
}

// Centralized Event Taxonomy Definition
export const EVENT_TAXONOMY = [
  'page_view',
  'landing_page_view',
  'signup_started',
  'signup_completed',
  'login_completed',
  'trip_create_started',
  'trip_created',
  'trip_joined',
  'trip_invite_sent',
  'trip_invite_accepted',
  'event_viewed',
  'event_create_started',
  'event_created',
  'event_booking_started',
  'event_booking_completed',
  'payment_started',
  'payment_success',
  'payment_failed',
  'story_created',
  'story_viewed',
  'story_liked',
  'story_commented',
  'story_shared',
] as const;

interface TrackEventPayload {
  session_id: string;
  anonymous_id: string;
  user_id?: string;
  event_name: string;
  path?: string;
  landing_page?: string;
  landing_page_title?: string;
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
  referrer?: string;
  referrer_domain?: string;
  device_type?: string;
  browser?: string;
  os?: string;
  country?: string;
  region?: string;
  city?: string;
  properties?: Record<string, unknown>;
}

export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  // ---------------------------------------------------------------------------
  // 1. PUBLIC ANALYTICS INGESTION ENDPOINT
  // ---------------------------------------------------------------------------
  app.post<{ Body: TrackEventPayload }>(
    '/analytics/track',
    {
      bodyLimit: 51200, // 50 KB max payload limit for abuse protection
    },
    async (request, reply) => {
      const body = request.body || {};
      const {
        session_id,
        anonymous_id,
        user_id,
        event_name,
        path = '/',
        landing_page = '/',
        landing_page_title,
        source = 'direct',
        medium = 'none',
        campaign,
        term,
        content,
        referrer,
        referrer_domain,
        device_type = 'desktop',
        browser,
        os,
        country,
        region,
        city,
        properties,
      } = body;

      if (!session_id || !anonymous_id || !event_name) {
        return reply.status(400).send({ error: 'Missing required tracking parameters (session_id, anonymous_id, event_name)' });
      }

      // Per-IP rate limit: a public ingestion endpoint is a free DB-write vector
      // if unlimited. 60 events/min/IP is generous for real browsing.
      await rateLimit('analytics_track', 60, 60, request);

      // Only accept attribution/linking for users that actually exist; otherwise
      // anyone could flood attribution rows for arbitrary (or fake) user_ids.
      if (user_id) {
        const exists = await prisma.user.findUnique({
          where: { user_id },
          select: { user_id: true },
        });
        if (!exists) {
          return reply.status(400).send({ error: 'Unknown user_id' });
        }
      }

      // Sanitize event name and sources
      const cleanEventName = String(event_name).trim().toLowerCase();
      let cleanSource = (source || 'direct').trim();
      let cleanMedium = (medium || 'none').trim();
      if (cleanSource.toLowerCase().includes('localhost') || cleanSource === '127.0.0.1' || cleanSource === '0.0.0.0') {
        cleanSource = 'direct';
        cleanMedium = 'none';
      }

      try {
        // Upsert Session
        const session = await prisma.analyticsSession.upsert({
          where: { session_id },
          create: {
            session_id,
            anonymous_id,
            user_id: user_id || null,
            landing_page,
            landing_page_path: landing_page.split('?')[0] || '/',
            landing_page_title,
            source: cleanSource,
            medium: cleanMedium,
            campaign: campaign || null,
            term: term || null,
            content: content || null,
            referrer: referrer || null,
            referrer_domain: referrer_domain || null,
            device_type: device_type || 'desktop',
            browser: browser || null,
            os: os || null,
            country: country || null,
            region: region || null,
            city: city || null,
          },
          update: {
            user_id: user_id ? user_id : undefined,
            last_active_at: new Date(),
          },
        });

        // Insert Event
        await prisma.analyticsEvent.create({
          data: {
            event_name: cleanEventName,
            session_id,
            anonymous_id,
            user_id: user_id || session.user_id || null,
            path: path || '/',
            source: cleanSource || session.source,
            medium: cleanMedium || session.medium,
            campaign: campaign || session.campaign,
            properties: properties ? (properties as any) : undefined,
          },
        });

        // First-Touch Attribution Recording
        if (user_id) {
          const existingAttr = await prisma.userAttribution.findUnique({
            where: { user_id },
          });

          if (!existingAttr) {
            await prisma.userAttribution.create({
              data: {
                user_id,
                first_source: cleanSource || 'direct',
                first_medium: cleanMedium || 'none',
                first_campaign: campaign || null,
                first_landing_page: landing_page,
                last_source: cleanSource || 'direct',
                last_medium: cleanMedium || 'none',
                last_campaign: campaign || null,
                last_landing_page: landing_page,
              },
            });
          } else {
            await prisma.userAttribution.update({
              where: { user_id },
              data: {
                last_source: cleanSource || 'direct',
                last_medium: cleanMedium || 'none',
                last_campaign: campaign || null,
                last_landing_page: landing_page,
                updated_at: new Date(),
              },
            });
          }
        }

        return reply.status(200).send({ success: true });
      } catch (err) {
        request.log.error(err, 'Failed to record analytics tracking event');
        return reply.status(500).send({ error: 'Internal analytics error' });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // ADMIN ANALYTICS ENDPOINTS (Require Admin Authorization)
  // ---------------------------------------------------------------------------

  // 2. OVERVIEW DASHBOARD METRICS
  app.get('/admin/analytics/overview', { preHandler: [authGuard] }, async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { days?: string };
    const days = Math.max(1, Math.min(parseInt(q.days || '28', 10), 365));

    const cacheKey = `admin:analytics:overview:${days}`;
    const cached = await redisManager.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        /* proceed to db */
      }
    }

    const now = new Date();
    const startDate = new Date(now.getTime() - days * 86400000);
    const priorStartDate = new Date(now.getTime() - days * 2 * 86400000);

    // Optimized distinct counts & entity metrics in parallel
    const [
      currVisitorsRow,
      priorVisitorsRow,
      sessionsCount,
      pageViews,
      signupsCount,
      tripsCreatedCount,
      eventsCreatedCount,
      bookingsCount,
      revenueResult,
      priorSessionsCount,
      priorPageViews,
      priorSignups,
      priorTrips,
      priorEvents,
      priorBookings,
      priorRevenueResult,
      timeSeriesRows,
    ] = await Promise.all([
      // Current unique visitors (SQL COUNT DISTINCT instead of fetching all IDs)
      prisma.$queryRaw<{ count: string | number | bigint }[]>`
        SELECT COUNT(DISTINCT anonymous_id)::text as count FROM "analytics_sessions" WHERE created_at >= ${startDate}
      `,
      // Prior unique visitors
      prisma.$queryRaw<{ count: string | number | bigint }[]>`
        SELECT COUNT(DISTINCT anonymous_id)::text as count FROM "analytics_sessions" WHERE created_at >= ${priorStartDate} AND created_at < ${startDate}
      `,
      // Current counts
      prisma.analyticsSession.count({ where: { created_at: { gte: startDate } } }),
      prisma.analyticsEvent.count({
        where: { event_name: 'page_view', created_at: { gte: startDate } },
      }),
      prisma.user.count({ where: { created_at: { gte: startDate } } }),
      prisma.trip.count({ where: { created_at: { gte: startDate } } }),
      prisma.communityEvent.count({ where: { created_at: { gte: startDate } } }),
      prisma.eventBooking.count({ where: { status: 'confirmed', created_at: { gte: startDate } } }),
      prisma.eventBooking.aggregate({
        _sum: { total_price: true, commission_amount: true },
        where: { status: 'confirmed', created_at: { gte: startDate } },
      }),
      // Prior counts
      prisma.analyticsSession.count({ where: { created_at: { gte: priorStartDate, lt: startDate } } }),
      prisma.analyticsEvent.count({
        where: { event_name: 'page_view', created_at: { gte: priorStartDate, lt: startDate } },
      }),
      prisma.user.count({ where: { created_at: { gte: priorStartDate, lt: startDate } } }),
      prisma.trip.count({ where: { created_at: { gte: priorStartDate, lt: startDate } } }),
      prisma.communityEvent.count({ where: { created_at: { gte: priorStartDate, lt: startDate } } }),
      prisma.eventBooking.count({ where: { status: 'confirmed', created_at: { gte: priorStartDate, lt: startDate } } }),
      prisma.eventBooking.aggregate({
        _sum: { total_price: true, commission_amount: true },
        where: { status: 'confirmed', created_at: { gte: priorStartDate, lt: startDate } },
      }),
      // Daily Time-Series Trend Aggregation (PostgreSQL date-bucketed conditional count)
      prisma.$queryRaw<{ date: string; page_views: number; signups: number; trips: number; bookings: number }[]>`
        SELECT 
          TO_CHAR(created_at, 'YYYY-MM-DD') as date,
          COUNT(CASE WHEN event_name = 'page_view' THEN 1 END)::int as page_views,
          COUNT(CASE WHEN event_name = 'signup_completed' THEN 1 END)::int as signups,
          COUNT(CASE WHEN event_name = 'trip_created' THEN 1 END)::int as trips,
          COUNT(CASE WHEN event_name = 'event_booking_completed' THEN 1 END)::int as bookings
        FROM "analytics_events"
        WHERE created_at >= ${startDate}
        GROUP BY TO_CHAR(created_at, 'YYYY-MM-DD')
        ORDER BY date ASC
      `,
    ]);

    const uniqueVisitorsCount = Number(currVisitorsRow[0]?.count || 0);
    const priorVisitorsCount = Number(priorVisitorsRow[0]?.count || 0);

    const calcTrend = (curr: number, prev: number) => {
      if (prev === 0) return curr > 0 ? 100 : 0;
      return Number((((curr - prev) / prev) * 100).toFixed(1));
    };

    // Build complete zero-filled daily date map for the period
    const timeSeriesMap = new Map((timeSeriesRows || []).map((r) => [r.date, r]));
    const dateMap: Record<string, { date: string; page_views: number; signups: number; trips: number; bookings: number }> = {};

    for (let i = 0; i < days; i++) {
      const d = new Date(startDate.getTime() + i * 86400000);
      const dateStr = d.toISOString().split('T')[0];
      const existing = timeSeriesMap.get(dateStr);
      dateMap[dateStr] = {
        date: dateStr,
        page_views: existing ? Number(existing.page_views) : 0,
        signups: existing ? Number(existing.signups) : 0,
        trips: existing ? Number(existing.trips) : 0,
        bookings: existing ? Number(existing.bookings) : 0,
      };
    }

    const currRev = revenueResult._sum.total_price || 0;
    const prevRev = priorRevenueResult._sum.total_price || 0;

    const result = {
      period_days: days,
      metrics: {
        visitors: { current: uniqueVisitorsCount, prior: priorVisitorsCount, change_pct: calcTrend(uniqueVisitorsCount, priorVisitorsCount) },
        sessions: { current: sessionsCount, prior: priorSessionsCount, change_pct: calcTrend(sessionsCount, priorSessionsCount) },
        page_views: { current: pageViews, prior: priorPageViews, change_pct: calcTrend(pageViews, priorPageViews) },
        signups: { current: signupsCount, prior: priorSignups, change_pct: calcTrend(signupsCount, priorSignups) },
        trips_created: { current: tripsCreatedCount, prior: priorTrips, change_pct: calcTrend(tripsCreatedCount, priorTrips) },
        events_created: { current: eventsCreatedCount, prior: priorEvents, change_pct: calcTrend(eventsCreatedCount, priorEvents) },
        bookings: { current: bookingsCount, prior: priorBookings, change_pct: calcTrend(bookingsCount, priorBookings) },
        gross_revenue: { current: currRev, prior: prevRev, change_pct: calcTrend(currRev, prevRev) },
        platform_revenue: { current: revenueResult._sum.commission_amount || 0, prior: priorRevenueResult._sum.commission_amount || 0, change_pct: calcTrend(revenueResult._sum.commission_amount || 0, priorRevenueResult._sum.commission_amount || 0) },
      },
      time_series: Object.values(dateMap),
    };

    // Cache in Redis with 45s TTL
    await redisManager.set(cacheKey, JSON.stringify(result), 45).catch(() => {});

    return result;
  });

  // 3. ACQUISITION TRAFFIC SOURCES
  app.get('/admin/analytics/acquisition', { preHandler: [authGuard] }, async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { days?: string };
    const days = Math.max(1, Math.min(parseInt(q.days || '28', 10), 365));

    const cacheKey = `admin:analytics:acquisition:${days}`;
    const cached = await redisManager.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        /* proceed to db */
      }
    }

    const startDate = new Date(Date.now() - days * 86400000);

    const [sourcesGroup, mediumsGroup, campaignsGroup, devicesGroup] = await Promise.all([
      prisma.analyticsSession.groupBy({
        by: ['source'],
        _count: { id: true },
        where: { created_at: { gte: startDate } },
        orderBy: { _count: { id: 'desc' } },
        take: 20,
      }),
      prisma.analyticsSession.groupBy({
        by: ['medium'],
        _count: { id: true },
        where: { created_at: { gte: startDate } },
        orderBy: { _count: { id: 'desc' } },
        take: 20,
      }),
      prisma.analyticsSession.groupBy({
        by: ['campaign'],
        _count: { id: true },
        where: { created_at: { gte: startDate }, campaign: { not: null } },
        orderBy: { _count: { id: 'desc' } },
        take: 20,
      }),
      prisma.analyticsSession.groupBy({
        by: ['device_type'],
        _count: { id: true },
        where: { created_at: { gte: startDate } },
        orderBy: { _count: { id: 'desc' } },
      }),
    ]);

    // Calculate source conversions
    const attributions = await prisma.userAttribution.findMany({
      select: { first_source: true, first_medium: true, user_id: true },
      where: { created_at: { gte: startDate } },
    });

    const sourceStats: Record<string, { source: string; sessions: number; signups: number }> = {};

    sourcesGroup.forEach((sg) => {
      let rawSource = (sg.source || 'direct').trim();
      if (rawSource.toLowerCase().includes('localhost') || rawSource === '127.0.0.1' || rawSource === '0.0.0.0') {
        rawSource = 'direct';
      }
      if (!sourceStats[rawSource]) {
        sourceStats[rawSource] = { source: rawSource, sessions: 0, signups: 0 };
      }
      sourceStats[rawSource].sessions += sg._count.id;
    });

    attributions.forEach((attr) => {
      let src = (attr.first_source || 'direct').trim();
      if (src.toLowerCase().includes('localhost') || src === '127.0.0.1' || src === '0.0.0.0') {
        src = 'direct';
      }
      if (!sourceStats[src]) {
        sourceStats[src] = { source: src, sessions: 0, signups: 0 };
      }
      sourceStats[src].signups++;
    });

    const result = {
      sources: Object.values(sourceStats).sort((a, b) => b.sessions - a.sessions),
      mediums: mediumsGroup.map((mg) => ({ medium: mg.medium, count: mg._count.id })),
      campaigns: campaignsGroup.map((cg) => ({ campaign: cg.campaign || 'none', count: cg._count.id })),
      devices: devicesGroup.map((dg) => ({ device: dg.device_type, count: dg._count.id })),
    };

    // Cache in Redis with 45s TTL
    await redisManager.set(cacheKey, JSON.stringify(result), 45).catch(() => {});

    return result;
  });

  // 4. GOOGLE SEARCH CONSOLE INTEGRATION
  app.get('/admin/analytics/search', { preHandler: [authGuard] }, async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { startDate?: string; endDate?: string };
    const result = await getSearchConsoleAnalytics(q.startDate, q.endDate);
    return result;
  });

  // 5. LANDING PAGES PERFORMANCE
  app.get('/admin/analytics/landing-pages', { preHandler: [authGuard] }, async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { days?: string };
    const days = Math.max(1, Math.min(parseInt(q.days || '28', 10), 365));

    const cacheKey = `admin:analytics:landing_pages:${days}`;
    const cached = await redisManager.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        /* proceed to db */
      }
    }

    const startDate = new Date(Date.now() - days * 86400000);

    const landingGroup = await prisma.analyticsSession.groupBy({
      by: ['landing_page_path'],
      _count: { id: true },
      where: { created_at: { gte: startDate } },
      orderBy: { _count: { id: 'desc' } },
      take: 25,
    });

    const result = {
      landing_pages: landingGroup.map((lg) => ({
        path: lg.landing_page_path,
        sessions: lg._count.id,
      })),
    };

    // Cache in Redis with 300s (5 min) TTL
    await redisManager.set(cacheKey, JSON.stringify(result), 300).catch(() => {});

    return result;
  });

  // 6. CONVERSION FUNNEL
  app.get('/admin/analytics/funnel', { preHandler: [authGuard] }, async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { days?: string };
    const days = Math.max(1, Math.min(parseInt(q.days || '28', 10), 365));

    const cacheKey = `admin:analytics:funnel:${days}`;
    const cached = await redisManager.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        /* proceed to db */
      }
    }

    const startDate = new Date(Date.now() - days * 86400000);

    const [
      visitorsCount,
      signupStartedCount,
      signupsCompletedCount,
      tripsCreatedCount,
      bookingsCount,
      paymentsCount,
    ] = await Promise.all([
      prisma.analyticsSession.count({ where: { created_at: { gte: startDate } } }),
      prisma.analyticsEvent.count({ where: { event_name: 'signup_started', created_at: { gte: startDate } } }),
      prisma.user.count({ where: { created_at: { gte: startDate } } }),
      prisma.trip.count({ where: { created_at: { gte: startDate } } }),
      prisma.eventBooking.count({ where: { status: 'confirmed', created_at: { gte: startDate } } }),
      prisma.paymentTransaction.count({ where: { status: 'captured', created_at: { gte: startDate } } }),
    ]);

    const calcPct = (val: number, base: number) => (base > 0 ? Number(((val / base) * 100).toFixed(1)) : 0);

    const funnelSteps = [
      { step: 1, name: 'Visitors', count: visitorsCount, pct_of_top: 100, pct_of_prev: 100 },
      { step: 2, name: 'Signup Started', count: signupStartedCount, pct_of_top: calcPct(signupStartedCount, visitorsCount), pct_of_prev: calcPct(signupStartedCount, visitorsCount) },
      { step: 3, name: 'Signups Completed', count: signupsCompletedCount, pct_of_top: calcPct(signupsCompletedCount, visitorsCount), pct_of_prev: calcPct(signupsCompletedCount, signupStartedCount || visitorsCount) },
      { step: 4, name: 'Trips Created', count: tripsCreatedCount, pct_of_top: calcPct(tripsCreatedCount, visitorsCount), pct_of_prev: calcPct(tripsCreatedCount, signupsCompletedCount || 1) },
      { step: 5, name: 'Event Bookings', count: bookingsCount, pct_of_top: calcPct(bookingsCount, visitorsCount), pct_of_prev: calcPct(bookingsCount, signupsCompletedCount || 1) },
      { step: 6, name: 'Payments Captured', count: paymentsCount, pct_of_top: calcPct(paymentsCount, visitorsCount), pct_of_prev: calcPct(paymentsCount, bookingsCount || 1) },
    ];

    const result = { funnel: funnelSteps };

    // Cache in Redis with 60s TTL
    await redisManager.set(cacheKey, JSON.stringify(result), 60).catch(() => {});

    return result;
  });

  // 7. PRODUCT EVENT TAXONOMY METRICS
  app.get('/admin/analytics/events', { preHandler: [authGuard] }, async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { days?: string };
    const days = Math.max(1, Math.min(parseInt(q.days || '28', 10), 365));

    const cacheKey = `admin:analytics:events:${days}`;
    const cached = await redisManager.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        /* proceed to db */
      }
    }

    const startDate = new Date(Date.now() - days * 86400000);

    const eventsGroup = await prisma.analyticsEvent.groupBy({
      by: ['event_name'],
      _count: { id: true },
      where: { created_at: { gte: startDate } },
      orderBy: { _count: { id: 'desc' } },
    });

    const result = {
      taxonomy: EVENT_TAXONOMY,
      event_counts: eventsGroup.map((eg) => ({
        event_name: eg.event_name,
        count: eg._count.id,
      })),
    };

    // Cache in Redis with 60s TTL
    await redisManager.set(cacheKey, JSON.stringify(result), 60).catch(() => {});

    return result;
  });

  // 8. REVENUE ATTRIBUTION
  app.get('/admin/analytics/revenue', { preHandler: [authGuard] }, async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { days?: string };
    const days = Math.max(1, Math.min(parseInt(q.days || '28', 10), 365));

    const cacheKey = `admin:analytics:revenue:${days}`;
    const cached = await redisManager.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        /* proceed to db */
      }
    }

    const startDate = new Date(Date.now() - days * 86400000);

    const bookings = await prisma.eventBooking.findMany({
      where: { status: 'confirmed', created_at: { gte: startDate } },
      select: {
        total_price: true,
        commission_amount: true,
        user_id: true,
      },
    });

    const userIds = Array.from(new Set(bookings.map((b) => b.user_id)));
    const attributions = await prisma.userAttribution.findMany({
      where: { user_id: { in: userIds } },
      select: { user_id: true, first_source: true, last_source: true },
    });

    const attrMap = new Map(attributions.map((a) => [a.user_id, a]));

    const revBySource: Record<string, { source: string; bookings_count: number; revenue: number }> = {};

    bookings.forEach((b) => {
      const attr = attrMap.get(b.user_id);
      const src = attr?.first_source || 'direct';

      if (!revBySource[src]) {
        revBySource[src] = { source: src, bookings_count: 0, revenue: 0 };
      }
      revBySource[src].bookings_count++;
      revBySource[src].revenue += b.total_price || 0;
    });

    const result = {
      revenue_by_source: Object.values(revBySource).map((r) => ({
        ...r,
        revenue: Number(r.revenue.toFixed(2)),
      })).sort((a, b) => b.revenue - a.revenue),
    };

    // Cache in Redis with 60s TTL
    await redisManager.set(cacheKey, JSON.stringify(result), 60).catch(() => {});

    return result;
  });

  // 9. DEVICES & PLATFORMS BREAKDOWN
  app.get('/admin/analytics/devices', { preHandler: [authGuard] }, async (request: FastifyRequest) => {
    requireAdminUser(request);
    const q = request.query as { days?: string };
    const days = Math.max(1, Math.min(parseInt(q.days || '28', 10), 365));

    const cacheKey = `admin:analytics:devices:${days}`;
    const cached = await redisManager.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        /* proceed to db */
      }
    }

    const startDate = new Date(Date.now() - days * 86400000);

    const [devicesGroup, browsersGroup, osGroup, authenticatedDevicesGroup] = await Promise.all([
      prisma.analyticsSession.groupBy({
        by: ['device_type'],
        _count: { id: true },
        where: { created_at: { gte: startDate } },
        orderBy: { _count: { id: 'desc' } },
      }),
      prisma.analyticsSession.groupBy({
        by: ['browser'],
        _count: { id: true },
        where: { created_at: { gte: startDate }, browser: { not: null } },
        orderBy: { _count: { id: 'desc' } },
        take: 10,
      }),
      prisma.analyticsSession.groupBy({
        by: ['os'],
        _count: { id: true },
        where: { created_at: { gte: startDate }, os: { not: null } },
        orderBy: { _count: { id: 'desc' } },
        take: 10,
      }),
      prisma.analyticsSession.groupBy({
        by: ['device_type'],
        _count: { id: true },
        where: { created_at: { gte: startDate }, user_id: { not: null } },
        orderBy: { _count: { id: 'desc' } },
      }),
    ]);

    const result = {
      devices: devicesGroup.map((d) => ({ device_type: d.device_type || 'desktop', count: d._count.id })),
      browsers: browsersGroup.map((b) => ({ browser: b.browser || 'Unknown', count: b._count.id })),
      os: osGroup.map((o) => ({ os: o.os || 'Unknown', count: o._count.id })),
      authenticated_devices: authenticatedDevicesGroup.map((d) => ({
        device_type: d.device_type || 'desktop',
        count: d._count.id,
      })),
    };

    // Cache in Redis with 300s (5 min) TTL
    await redisManager.set(cacheKey, JSON.stringify(result), 300).catch(() => {});

    return result;
  });
}
