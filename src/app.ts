import { attachPublicTripCacheInvalidation } from './modules/trips/public-trip-cache.js';
import Fastify, { FastifyInstance, LogController } from 'fastify';

// Safely serialize native BigInt to string in JSON responses
if (typeof BigInt !== 'undefined') {
  (BigInt.prototype as any).toJSON = function () {
    return this.toString();
  };
}
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyCompress from '@fastify/compress';
import fastifyMultipart from '@fastify/multipart';
import fastifyWebsocket from '@fastify/websocket';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import { ZodError } from 'zod';
import { env, isAllowedOrigin } from './config/env.js';
import { logger } from './utils/logger.js';
import { HttpError } from './utils/httpError.js';
import { RateLimitError } from './utils/rateLimit.js';
import { attachTimingHooks } from './middleware/timing.js';
import { attachOpenTelemetryHooks } from './shared/telemetry/tracer.js';
import { registerWebSocketRoutes } from './websocket/routes.js';
import { authGuard, requireUser } from './middleware/auth.js';

// HTTP route modules
import { authRoutes } from './modules/auth/auth.routes.js';
import tripRoutes from './modules/trips/trips.routes.js';
import { resolveTripIdParam } from './modules/trips/tripIdResolver.js';
import { chatRoutes } from './modules/chat/chat.routes.js';
import { profileRoutes } from './modules/profile/profile.routes.js';
import { notificationsRoutes as notificationRoutes } from './modules/notifications/notifications.routes.js';
import healthRoutes from './routes/health.js';
import appVersionRoutes from './routes/appVersion.js';
import accountRoutes from './routes/account.js';
import { convoyRoutes } from './modules/convoy/convoy.routes.js';
import { sosRoutes } from './modules/sos/sos.routes.js';
import { expensesRoutes } from './modules/expenses/expenses.routes.js';
import { pollsRoutes as pollRoutes } from './modules/polls/polls.routes.js';
import { checklistRoutes, checklistTemplatesRoutes } from './modules/checklist/checklist.routes.js';
import { galleryTripRoutes, galleryGlobalRoutes } from './modules/gallery/gallery.routes.js';
import mapsRoutes from './routes/maps.js';
import { storiesRoutes } from './modules/stories/stories.routes.js'; // mounted at /api/stories
import { adminRoutes } from './modules/admin/admin.routes.js';
import { analyticsRoutes } from './modules/admin/analytics.routes.js';
import { bookingsRoutes } from './modules/bookings/bookings.routes.js';
import { paymentsRoutes } from './modules/payments/payments.routes.js';
import { eventsRoutes } from './modules/events/events.routes.js';
import { hostsRoutes } from './modules/hosts/hosts.routes.js';
import { agencyRoutes } from './modules/agency/agency.routes.js';
import { businessTeamRoutes } from './modules/business/business-team.routes.js';
import { ticketsRoutes } from './modules/tickets/tickets.routes.js';
import { guidesRoutes } from './modules/guides/guides.routes.js';
import { toursRoutes } from './modules/tours/tours.routes.js';
import { wishlistRoutes } from './modules/wishlist/wishlist.routes.js';


export async function buildApp(): Promise<FastifyInstance> {
  // Only trust proxies listed in TRUSTED_PROXIES (defaults to loopback only),
  // so spoofable X-Forwarded-For headers cannot forge request.ip for rate limiting.
  const trustedProxies = env.TRUSTED_PROXIES
    ? env.TRUSTED_PROXIES.split(',').map((s) => s.trim()).filter(Boolean)
    : ['loopback'];

  const app = Fastify({
    loggerInstance: logger as unknown as import('fastify').FastifyBaseLogger,
    trustProxy: trustedProxies,
    forceCloseConnections: true,
    // B5: 1 MB by default. Routes that accept base64 media get a larger limit below (onRoute)
    // or set their own bodyLimit explicitly.
    bodyLimit: 1 * 1024 * 1024,
    logController: new LogController({
      disableRequestLogging: env.NODE_ENV === 'production',
    }),
  });

  // Preserve raw body buffer for cryptographically verified webhooks (Cashfree, Razorpay)
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body: Buffer, done) => {
    try {
      (req as any).rawBody = body ? body.toString('utf8') : '';
      const json = body && body.length > 0 ? JSON.parse((req as any).rawBody) : {};
      done(null, json);
    } catch (err: any) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // -----------------------------------------------------------------------
  // Global plugins & Security Headers
  // -----------------------------------------------------------------------
  await app.register(fastifyCookie);

  await app.register(fastifyCors, {
    origin: (origin, cb) => {
      // Allow requests with no origin (like server-to-server, curl, mobile apps)
      if (!origin) return cb(null, true);

      return isAllowedOrigin(origin.trim())
        ? cb(null, true)
        : cb(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Accept-Language', 'Origin'],
    exposedHeaders: ['X-Response-Time-ms'],
    optionsSuccessStatus: 204,
  });

  // CSRF defence: browsers always attach an Origin header to cross-origin
  // state-changing requests. Reject any such request whose Origin is not one of
  // our trusted frontends, regardless of whether the browser would have sent
  // an accompanying auth cookie. Requests without an Origin (curl, native apps,
  // server-to-server) are unaffected.
  const CSRF_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  app.addHook('onRequest', async (request, reply) => {
    if (!CSRF_METHODS.has(request.method.toUpperCase())) return;
    const origin = request.headers.origin;
    if (origin && !isAllowedOrigin(origin)) {
      return reply.status(403).send({ detail: 'Cross-origin request blocked' });
    }
  });

  attachPublicTripCacheInvalidation(app);

  // Security & No-Index Headers hook (prevents search engine indexing of api.mygrouptrip.in)
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-XSS-Protection', '1; mode=block');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
    if (env.NODE_ENV === 'production') {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
  });

  // Serve Disallow-All robots.txt for API domain
  app.get('/robots.txt', async (_req, reply) => {
    reply.type('text/plain').send('User-agent: *\nDisallow: /\n');
  });

  await app.register(fastifyCompress, {
    global: true,
    encodings: ['br', 'gzip', 'deflate'],
    threshold: 1024,
  });
  await app.register(fastifyMultipart, {
    limits: { fileSize: 12 * 1024 * 1024 },
  });
  await app.register(fastifyWebsocket);


  // -----------------------------------------------------------------------
  // OpenAPI / Swagger
  // -----------------------------------------------------------------------
  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: 'MyGroupTrip API',
        description:
          'REST + WebSocket API for MyGroupTrip. Node.js + TypeScript + Fastify + Prisma + Supabase PostgreSQL.',
        version: '1.0.0',
      },
      servers: [{ url: '/', description: 'This server' }],
      components: {
        securitySchemes: {
          cookieAuth: { type: 'apiKey', in: 'cookie', name: 'access_token' },
          bearerAuth: { type: 'http', scheme: 'bearer' },
        },
      },
    },
  });
  await app.register(fastifySwaggerUi, {
    routePrefix: '/api/docs',
    uiConfig: { docExpansion: 'list' },
  });

  // -----------------------------------------------------------------------
  // Timing middleware + global error handler
  // -----------------------------------------------------------------------
  attachTimingHooks(app);
  attachOpenTelemetryHooks(app);

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof RateLimitError) {
      reply.header('Retry-After', String(err.retryAfter));
      return reply.status(429).send({ detail: err.message });
    }
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ detail: err.message });
    }
    if (err instanceof ZodError) {
      return reply
        .status(422)
        .send({ detail: err.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ') });
    }
    const anyErr = err as { validation?: unknown; statusCode?: number; message?: string };
    if (anyErr.validation) {
      return reply.status(422).send({ detail: anyErr.message ?? 'Validation error' });
    }
    if (anyErr.statusCode && anyErr.statusCode < 500) {
      return reply.status(anyErr.statusCode).send({ detail: anyErr.message ?? 'Error' });
    }
    request.log.error({ err }, 'Unhandled error');
    return reply.status(500).send({ detail: 'Internal server error' });
  });

  // B5: only route groups that accept base64 images/documents in JSON keep the old 25 MB
  // ceiling; payments, bookings, account, notifications etc. stay at the 1 MB default.
  const MEDIA_ROUTE_PREFIXES = ['/api/auth', '/api/profile', '/api/trips', '/api/stories', '/api/events', '/api/gallery',
    '/api/admin', '/api/host', '/api/agency', '/api/tours', '/api/business'];
  app.addHook('onRoute', (route) => {
    if (route.bodyLimit !== undefined) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (!methods.some((m) => ['POST', 'PUT', 'PATCH'].includes(String(m).toUpperCase()))) return;
    if (MEDIA_ROUTE_PREFIXES.some((prefix) => route.url === prefix || route.url.startsWith(`${prefix}/`))) {
      route.bodyLimit = 25 * 1024 * 1024;
    }
  });

  // -----------------------------------------------------------------------
  // HTTP routes — all mounted under /api
  // -----------------------------------------------------------------------
  await app.register(
    async (api) => {
      api.addHook('preValidation', resolveTripIdParam);
      await api.register(healthRoutes);
      await api.register(appVersionRoutes, { prefix: '/app' });
      await api.register(authRoutes, { prefix: '/auth' });
      await api.register(profileRoutes, { prefix: '/profile' });
      await api.register(tripRoutes, { prefix: '/trips' });
      await api.register(chatRoutes); // /trips/:trip_id/chat + edit/delete
      await api.register(notificationRoutes, { prefix: '/notifications' });
      await api.register(accountRoutes, { prefix: '/account' });
      await api.register(convoyRoutes, { prefix: '/trips' });
      await api.register(sosRoutes, { prefix: '/trips' });
      await api.register(expensesRoutes, { prefix: '/trips' });
      await api.register(pollRoutes, { prefix: '/trips' });
      await api.register(checklistRoutes, { prefix: '/trips' });
      await api.register(checklistTemplatesRoutes, { prefix: '/checklist' });
      await api.register(galleryTripRoutes, { prefix: '/trips' });
      await api.register(galleryGlobalRoutes, { prefix: '/gallery' });
      await api.register(mapsRoutes, { prefix: '/maps' });
      await api.register(storiesRoutes, { prefix: '/stories' });
      await api.register(eventsRoutes);
      await api.register(bookingsRoutes);
      await api.register(paymentsRoutes);
      await api.register(adminRoutes, { prefix: '/admin' });
      await api.register(analyticsRoutes);
      await api.register(hostsRoutes, { prefix: '/host' });
      await api.register(agencyRoutes, { prefix: '/agency' });
      await api.register(businessTeamRoutes, { prefix: '/business' });
      await api.register(ticketsRoutes, { prefix: '/tickets' });
      await api.register(guidesRoutes, { prefix: '/guides' });
      await api.register(toursRoutes, { prefix: '/tours' });
      await api.register(wishlistRoutes, { prefix: '/users/me/wishlist' });

      // Direct Departures Status Route Alias
      api.patch('/departures/:departureId/status', { preHandler: authGuard }, async (request) => {
        const user = requireUser(request);
        const { departureId } = request.params as { departureId: string };
        // B4: the status must be sent explicitly; a missing body used to reopen the departure.
        const status = (request.body as { status?: unknown } | undefined)?.status;
        if (typeof status !== 'string' || !status.trim()) {
          const { httpError } = await import('./utils/httpError.js');
          throw httpError(400, 'status is required');
        }
        const { DeparturesService } = await import('./modules/tours/departures.service.js');
        return DeparturesService.updateStatus(departureId, status, user.user_id, 'trip');
      });

      // Direct Departures Manifest Route Alias
      api.get('/departures/:departureId/manifest', { preHandler: authGuard }, async (request) => {
        const user = requireUser(request);
        const { departureId } = request.params as { departureId: string };
        const { ToursService } = await import('./modules/tours/tours.service.js');
        const { TourBookingService } = await import('./modules/tours/tour-booking.service.js');
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        return TourBookingService.listDepartureManifest(departureId, hostId, user.user_id);
      });
    },


    { prefix: '/api' },
  );

  // HTTP GET on WS chat path is removed — Fastify treats it as a duplicate
  // of the WebSocket route below (same method + path). WebSocket handshake
  // already answers this URL correctly for both HTTP probes and WS clients.

  // -----------------------------------------------------------------------
  // WebSocket routes
  // -----------------------------------------------------------------------
  registerWebSocketRoutes(app);

  return app;
}
