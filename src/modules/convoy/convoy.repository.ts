import { prisma } from '../../shared/database/prisma.client.js';
import type { ConvoyState } from '@prisma/client';

export async function findTripMember(trip_id: string, user_id: string) {
  return prisma.tripMember.findUnique({ where: { trip_id_user_id: { trip_id, user_id } } });
}

export async function findTripMembers(trip_id: string) {
  return prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved' } });
}

export async function findTripById(trip_id: string) {
  return prisma.trip.findUnique({ where: { trip_id } });
}

export async function findConvoyState(trip_id: string): Promise<ConvoyState | null> {
  return prisma.convoyState.findUnique({ where: { trip_id } });
}

export async function upsertConvoyState(
  trip_id: string,
  createData: any,
  updateData: any
): Promise<ConvoyState> {
  return prisma.convoyState.upsert({
    where: { trip_id },
    create: createData,
    update: updateData,
  });
}

export async function findConvoyActivities(trip_id: string, limit = 500) {
  return prisma.tripActivity.findMany({
    where: { trip_id, kind: { in: ['convoy_started', 'convoy_stopped', 'convoy_regroup_alert'] } },
    orderBy: { created_at: 'desc' },
    take: limit,
  });
}
