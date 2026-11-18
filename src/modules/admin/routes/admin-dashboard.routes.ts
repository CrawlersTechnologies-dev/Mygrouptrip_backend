import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma } from '../../../shared/database/prisma.client.js';
import { requireAdminUser } from '../admin.middleware.js';
import { redisManager } from '../../../utils/redisManager.js';
import { operableHostStatusFilter } from '../../../utils/roles.js';

export async function adminDashboardRoutes(app: FastifyInstance): Promise<void> {
  // 1. Dashboard Metrics Overview KPI
  app.get('/dashboard', async (request: FastifyRequest) => {
    requireAdminUser(request);

    const cacheKey = 'admin:dashboard:overview';
    const cached = await redisManager.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        /* proceed to db */
      }
    }

    const [
      totalUsers,
      totalHosts,
      pendingKyc,
      pendingEvents,
      liveEvents,
      totalBookings,
      revenueResult,
      refundRequests,
      recentActivity,
      totalTrips,
      activeTrips,
      completedTrips,
    ] = await Promise.all([
      prisma.user.count(),
      prisma.hostProfile.count({ where: { ...operableHostStatusFilter() } }),
      prisma.hostProfile.count({ where: { status: 'pending' } }),
      prisma.communityEvent.count({ where: { visibility: 'pending' } }),
      prisma.communityEvent.count({ where: { visibility: 'public' } }),
      prisma.eventBooking.count({ where: { status: 'confirmed' } }),
      prisma.eventBooking.aggregate({
        _sum: {
          total_price: true,
          commission_amount: true,
        },
        where: { status: 'confirmed' },
      }),
      prisma.eventBooking.count({ where: { refund_status: 'requested' } }),
      prisma.adminAuditLog.findMany({
        take: 10,
        orderBy: { created_at: 'desc' },
      }),
      prisma.trip.count(),
      prisma.trip.count({ where: { status: 'active' } }),
      prisma.trip.count({ where: { status: 'completed' } }),
    ]);

    const result = {
      total_users: totalUsers,
      total_hosts: totalHosts,
      pending_kyc: pendingKyc,
      pending_events: pendingEvents,
      live_events: liveEvents,
      total_bookings: totalBookings,
      gross_revenue: Number((Math.round((revenueResult._sum.total_price || 0) * 100) / 100).toFixed(2)),
      platform_revenue: Number((Math.round((revenueResult._sum.commission_amount || 0) * 100) / 100).toFixed(2)),
      refund_requests: refundRequests,
      recent_activity: recentActivity,
      total_trips: totalTrips,
      active_trips: activeTrips,
      completed_trips: completedTrips,
    };

    // Cache in Redis with 20s TTL for fast admin overview responses
    await redisManager.set(cacheKey, JSON.stringify(result), 20).catch(() => {});

    return result;
  });
}
