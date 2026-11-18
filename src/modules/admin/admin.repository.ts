import { prisma } from '../../shared/database/prisma.client.js';

export async function getDashboardMetrics() {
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
  ] = await Promise.all([
    prisma.user.count(),
    prisma.hostProfile.count({ where: { status: 'approved' } }),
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
  ]);

  return {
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
  };
}

export async function createAuditLog(data: any) {
  return prisma.adminAuditLog.create({ data });
}

export async function getAuditLogs(limit = 100) {
  return prisma.adminAuditLog.findMany({
    take: limit,
    orderBy: { created_at: 'desc' },
  });
}

export async function getPlatformSettings() {
  return prisma.platformSetting.findMany();
}

export async function upsertPlatformSetting(key: string, value: string, description?: string) {
  return prisma.platformSetting.upsert({
    where: { key },
    create: { key, value, description: description || '' },
    update: { value, description: description || '' },
  });
}
