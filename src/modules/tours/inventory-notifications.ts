import { randomUUID } from 'node:crypto';
import { prisma } from '../../shared/database/prisma.client.js';
import { logger } from '../../utils/logger.js';
import { redisManager } from '../../utils/redisManager.js';
import { publishWsEvent } from '../../websocket/redisPubSub.js';
import { invalidatePublicTripDetails } from '../trips/public-trip-cache.js';
import { AgencyDashboardService } from '../agency/agency-dashboard.service.js';
import { readDepartureInventory } from './seat-inventory.js';

/** Post-commit invalidation only. Notification failure must never undo a paid booking. */
export async function notifyDepartureInventory(departureId: string) {
  try {
    const snapshot = await prisma.$transaction((tx) => readDepartureInventory(tx, departureId), {
      isolationLevel: 'RepeatableRead',
    });
    if (!snapshot) return;
    const tour = await prisma.tour.findUnique({
      where: { tour_id: snapshot.tour_id },
      select: { host_id: true },
    });
    await invalidatePublicTripDetails();
    if (tour) {
      await Promise.all([
        AgencyDashboardService.invalidateDashboardCache(tour.host_id),
        redisManager.del(
          `cache:tours:operator:${tour.host_id}`,
          `cache:tours:departures:${snapshot.tour_id}`,
          `cache:tours:detail:${snapshot.tour_id}`,
          `cache:agency:manifest:v4:${tour.host_id}:all`,
          `cache:agency:manifest:v4:${tour.host_id}:${snapshot.tour_id}`,
          `cache:agency:manifest:v4:${tour.host_id}:${departureId}`,
          `cache:tours:manifest:${tour.host_id}:${departureId}`,
          `cache:tours:manifest:${snapshot.tour_id}:${departureId}`,
          `cache:tours:manifest:${departureId}`,
          ...[20, 50, 100].map((n) => `cache:tours:bookings:v3:${tour.host_id}:${n}`),
        ),
      ]);
    }
    // This is an invalidation hint, not an ordered inventory revision. Clients refetch.
    // Only public identifiers are broadcast; passenger and business data stay in authorized APIs.
    const event = {
      type: 'TRIP_INVENTORY_UPDATED',
      event_id: randomUUID(),
      payload: {
        tripId: snapshot.tour_id,
        trip_id: snapshot.tour_id,
        departureId,
        departure_id: departureId,
        refresh_required: true,
      },
    };
    // The existing adapter forwards the tour notification to the aggregate room once.
    await publishWsEvent('trip_inventory', snapshot.tour_id, event);
    await publishWsEvent('trip_inventory', departureId, { ...event, suppress_aggregate: true });
  } catch (err) {
    logger.warn(
      { err, departureId },
      'Departure inventory notification failed; clients will refresh on reconnect/poll',
    );
  }
}
