import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import { ToursService } from './tours.service.js';
import { DeparturesService } from './departures.service.js';
import { SeatHoldService } from './seat-hold.service.js';
import { TourBookingService } from './tour-booking.service.js';
import { redisManager } from '../../utils/redisManager.js';

export const toursRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // ─── Public Marketplace Routes ─────────────────────────────────────────────

  /**
   * GET /api/tours - Explore and filter published commercial tours
   */
  app.get('/', async (request) => {
    return ToursService.listPublicTours(request.query as any);
  });

  /**
   * GET /api/tours/departures/:departureId - Real-time seat availability
   */
  app.get<{ Params: { departureId: string } }>(
    '/departures/:departureId',
    async (request) => {
      return DeparturesService.getDeparture(request.params.departureId);
    }
  );

  /**
   * GET /api/tours/departures/:departureId/departures - List all departures for a tour
   */
  app.get<{ Params: { tourId: string } }>(
    '/:tourId/departures',
    async (request) => {
      return DeparturesService.listTourDepartures(request.params.tourId);
    }
  );

  /**
   * GET /api/tours/:slug - Get Tour by Slug or ID with upcoming departures
   */
  app.get<{ Params: { slug: string } }>(
    '/:slug',
    async (request) => {
      return ToursService.getTourBySlug(request.params.slug);
    }
  );

  // ─── Authenticated Checkout & Booking Routes ───────────────────────────────

  app.register(async (authApp) => {
    authApp.addHook('preHandler', authGuard);

    /**
     * POST /api/tours/departures/:departureId/hold - Acquire 10-min seat lock
     */
    authApp.post<{
      Params: { departureId: string };
      Body: { seats_count?: number };
    }>(
      '/departures/:departureId/hold',
      async (request) => {
        const user = requireUser(request);
        const seatsCount = request.body?.seats_count || 1;
        return SeatHoldService.acquireHold(request.params.departureId, user.user_id, seatsCount);
      }
    );

    /**
     * DELETE /api/tours/holds/:holdId - Release seat lock
     */
    authApp.delete<{ Params: { holdId: string } }>(
      '/holds/:holdId',
      async (request) => {
        const user = requireUser(request);
        return SeatHoldService.releaseHold(request.params.holdId, user.user_id);
      }
    );

    /**
     * POST /api/tours/departures/:departureId/checkout - Create checkout session
     */
    authApp.post<{
      Params: { departureId: string };
      Body: { seats_count?: number; hold_id?: string; expected_total_paise?: string; travelers?: unknown };
    }>(
      '/departures/:departureId/checkout',
      async (request) => {
        const user = requireUser(request);
        const seatsCount = request.body?.seats_count || 1;
        const holdId = request.body?.hold_id;
        return TourBookingService.createCheckoutSession(
          request.params.departureId,
          user.user_id,
          seatsCount,
          holdId,
          request.body?.expected_total_paise,
          request.body?.travelers
        );
      }
    );

    authApp.post<{ Params: { departureId: string } }>('/departures/:departureId/checkout/recover', async request => {
      const user = requireUser(request);
      return TourBookingService.recoverDepartureCheckout(request.params.departureId, user.user_id);
    });
    authApp.post<{ Params: { bookingId: string } }>('/bookings/:bookingId/recover', async request => {
      const user = requireUser(request);
      return TourBookingService.recoverCheckout(request.params.bookingId, user.user_id);
    });

    /**
     * POST /api/tours/departures/:departureId/checkout/cancel - Cancel pending checkout and release held seats
     */
    authApp.post<{ Params: { departureId: string } }>('/departures/:departureId/checkout/cancel', async request => {
      const user = requireUser(request);
      return TourBookingService.cancelDeparturePendingCheckout(request.params.departureId, user.user_id);
    });

    /**
     * POST /api/tours/bookings/:bookingId/cancel - Cancel pending booking and release held seats
     */
    authApp.post<{ Params: { bookingId: string } }>('/bookings/:bookingId/cancel', async request => {
      const user = requireUser(request);
      return TourBookingService.cancelPendingCheckout(request.params.bookingId, user.user_id);
    });

    /**
     * POST /api/tours/bookings/:bookingId/verify - Confirm payment & generate tickets
     */
    authApp.post<{
      Params: { bookingId: string };
      Body: {
        razorpay_order_id: string;
        razorpay_payment_id: string;
        razorpay_signature: string;
        attendees?: any[];
      };
    }>(
      '/bookings/:bookingId/verify',
      async (request) => {
        const user = requireUser(request);
        return TourBookingService.verifyBookingPayment(
          request.params.bookingId,
          user.user_id,
          request.body
        );
      }
    );

    /**
     * GET /api/tours/bookings/my - List current user's tour bookings
     */
    authApp.get('/bookings/my', async (request) => {
      const user = requireUser(request);
      return TourBookingService.listUserBookings(user.user_id);
    });

    /**
     * GET /api/tours/bookings/:bookingId - Get booking details
     */
    authApp.get<{ Params: { bookingId: string } }>(
      '/bookings/:bookingId',
      async (request) => {
        const user = requireUser(request);
        return TourBookingService.getBookingDetails(request.params.bookingId, user.user_id);
      }
    );

    // ─── Operator Management Routes ──────────────────────────────────────────

    /**
     * GET /api/tours/business/mine - List authenticated operator's tours
     */
    authApp.get('/business/mine', async (request) => {
      const user = requireUser(request);
      try {
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        const res = await ToursService.listOperatorTours(hostId, user.user_id);
        return res;
      } catch (err: any) {
        // If 404/403 (e.g. user is an agency, not commercial tour operator), return []
        if (err?.statusCode === 404 || err?.statusCode === 403) {
          return [];
        }
        throw err;
      }
    });

    /**
     * POST /api/tours/business/mine - Create new Tour for authenticated operator
     */
    authApp.post<{ Body: any }>('/business/mine', { bodyLimit: 50 * 1024 * 1024 }, async (request) => {
      const user = requireUser(request);
      const hostId = await ToursService.resolveUserHostId(user.user_id);
      return ToursService.createTour(hostId, request.body as any, user.user_id);
    });

    /**
     * GET /api/tours/business/mine/:tourId - Get single Tour by ID for authenticated operator
     */
    authApp.get<{ Params: { tourId: string } }>(
      '/business/mine/:tourId',
      async (request) => {
        const user = requireUser(request);
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        return ToursService.getOperatorTourById(request.params.tourId, hostId, user.user_id);
      }
    );

    /**
     * PATCH /api/tours/business/mine/:tourId - Update Tour for authenticated operator
     */
    authApp.patch<{ Params: { tourId: string }; Body: any }>(
      '/business/mine/:tourId',
      { bodyLimit: 50 * 1024 * 1024 },
      async (request) => {
        const user = requireUser(request);
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        return ToursService.updateTour(request.params.tourId, hostId, request.body as any, user.user_id);
      }
    );

    /**
     * DELETE /api/tours/business/mine/empty-drafts - Bulk purge empty untitled drafts
     */
    authApp.delete(
      '/business/mine/empty-drafts',
      async (request) => {
        const user = requireUser(request);
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        return ToursService.purgeEmptyDrafts(hostId, user.user_id);
      }
    );

    /**
     * DELETE /api/tours/business/mine/:tourId - Archive or permanently delete Tour for authenticated operator
     */
    authApp.delete<{ Params: { tourId: string }; Querystring: { permanent?: string } }>(
      '/business/mine/:tourId',
      async (request) => {
        const user = requireUser(request);
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        const permanent = request.query.permanent === 'true';
        return ToursService.archiveTour(request.params.tourId, hostId, user.user_id, permanent);
      }
    );

    /**
     * POST /api/tours/business/mine/:tourId/departures - Add Departure schedule for authenticated operator
     */
    authApp.post<{ Params: { tourId: string }; Body: any }>(
      '/business/mine/:tourId/departures',
      async (request) => {
        const user = requireUser(request);
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        return DeparturesService.createDeparture(
          request.params.tourId,
          hostId,
          request.body as any,
          user.user_id
        );
      }
    );

    /**
     * PATCH /api/tours/business/mine/departures/:departureId - Update Departure for authenticated operator
     */
    authApp.patch<{ Params: { departureId: string }; Body: any }>(
      '/business/mine/departures/:departureId',
      async (request) => {
        const user = requireUser(request);
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        return DeparturesService.updateDeparture(
          request.params.departureId,
          hostId,
          request.body as any,
          user.user_id
        );
      }
    );

    /**
     * PATCH /api/tours/business/mine/departures/:departureId/status - Update Departure Status (Operator Alias)
     */
    authApp.patch<{ Params: { departureId: string }; Body: { status: string } }>(
      '/business/mine/departures/:departureId/status',
      async (request) => {
        const user = requireUser(request);
        return DeparturesService.updateStatus(
          request.params.departureId,
          request.body?.status || 'OPEN',
          user.user_id
        );
      }
    );

    /**
     * DELETE /api/tours/business/mine/departures/:departureId - Delete unbooked departure batch
     */
    authApp.delete<{ Params: { departureId: string } }>(
      '/business/mine/departures/:departureId',
      async (request) => {
        const user = requireUser(request);
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        return DeparturesService.deleteDeparture(
          request.params.departureId,
          hostId,
          user.user_id
        );
      }
    );

    /**
     * GET /api/tours/business/mine/departures/:departureId/manifest - Passenger Manifest for departure
     */
    authApp.get<{ Params: { departureId: string } }>(
      '/business/mine/departures/:departureId/manifest',
      async (request) => {
        const user = requireUser(request);
        const hostId = await ToursService.resolveUserHostId(user.user_id);
        return TourBookingService.listDepartureManifest(
          request.params.departureId,
          hostId,
          user.user_id
        );
      }
    );

    /**
     * GET /api/tours/business/mine/bookings - Unified recent bookings for authenticated operator
     */
    authApp.get<{ Querystring: { limit?: string } }>(
      '/business/mine/bookings',
      async (request) => {
        const user = requireUser(request);
        const limit = request.query.limit ? parseInt(request.query.limit, 10) : 20;
        try {
          const hostId = await ToursService.resolveUserHostId(user.user_id);
          const res = await TourBookingService.listOperatorRecentBookings(hostId, user.user_id, limit);
          return res;
        } catch (err: any) {
          // If 404/403 (e.g. agency profile), return []
          if (err?.statusCode === 404 || err?.statusCode === 403) {
            return [];
          }
          throw err;
        }
      }
    );

    /**
     * POST /api/tours/business/:hostId - Create new Tour
     */
    authApp.post<{
      Params: { hostId: string };
      Body: any;
    }>(
      '/business/:hostId',
      async (request) => {
        const user = requireUser(request);
        return ToursService.createTour(request.params.hostId, request.body as any, user.user_id);
      }
    );

    /**
     * GET /api/tours/business/:hostId - List operator's tours
     */
    authApp.get<{ Params: { hostId: string } }>(
      '/business/:hostId',
      async (request) => {
        const user = requireUser(request);
        return ToursService.listOperatorTours(request.params.hostId, user.user_id);
      }
    );

    /**
     * PATCH /api/tours/business/:hostId/:tourId - Update Tour
     */
    authApp.patch<{
      Params: { hostId: string; tourId: string };
      Body: any;
    }>(
      '/business/:hostId/:tourId',
      async (request) => {
        const user = requireUser(request);
        return ToursService.updateTour(
          request.params.tourId,
          request.params.hostId,
          request.body as any,
          user.user_id
        );
      }
    );

    /**
     * DELETE /api/tours/business/:hostId/:tourId - Archive Tour
     */
    authApp.delete<{
      Params: { hostId: string; tourId: string };
    }>(
      '/business/:hostId/:tourId',
      async (request) => {
        const user = requireUser(request);
        return ToursService.archiveTour(
          request.params.tourId,
          request.params.hostId,
          user.user_id
        );
      }
    );

    /**
     * POST /api/tours/business/:hostId/:tourId/departures - Add Departure schedule
     */
    authApp.post<{
      Params: { hostId: string; tourId: string };
      Body: any;
    }>(
      '/business/:hostId/:tourId/departures',
      async (request) => {
        const user = requireUser(request);
        return DeparturesService.createDeparture(
          request.params.tourId,
          request.params.hostId,
          request.body as any,
          user.user_id
        );
      }
    );

    /**
     * PATCH /api/tours/departures/:departureId/status - Update Departure Status
     */
    authApp.patch<{
      Params: { departureId: string };
      Body: { status: string };
    }>(
      '/departures/:departureId/status',
      async (request) => {
        const user = requireUser(request);
        return DeparturesService.updateStatus(
          request.params.departureId,
          request.body?.status || 'OPEN',
          user.user_id
        );
      }
    );

    /**
     * PATCH /api/tours/business/:hostId/departures/:departureId - Update Departure
     */
    authApp.patch<{
      Params: { hostId: string; departureId: string };
      Body: any;
    }>(
      '/business/:hostId/departures/:departureId',
      async (request) => {
        const user = requireUser(request);
        return DeparturesService.updateDeparture(
          request.params.departureId,
          request.params.hostId,
          request.body as any,
          user.user_id
        );
      }
    );

    /**
     * GET /api/tours/business/:hostId/departures/:departureId/manifest - Passenger Manifest
     */
    authApp.get<{
      Params: { hostId: string; departureId: string };
    }>(
      '/business/:hostId/departures/:departureId/manifest',
      async (request) => {
        const user = requireUser(request);
        return TourBookingService.listDepartureManifest(
          request.params.departureId,
          request.params.hostId,
          user.user_id
        );
      }
    );

    /**
     * GET /api/tours/business/:hostId/bookings - Unified recent bookings for specific business
     */
    authApp.get<{ Params: { hostId: string }; Querystring: { limit?: string } }>(
      '/business/:hostId/bookings',
      async (request) => {
        const user = requireUser(request);
        const limit = request.query.limit ? parseInt(request.query.limit, 10) : 20;
        return TourBookingService.listOperatorRecentBookings(request.params.hostId, user.user_id, limit);
      }
    );
  });
};
