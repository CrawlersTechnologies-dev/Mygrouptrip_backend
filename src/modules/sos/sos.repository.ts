import { prisma } from '../../shared/database/prisma.client.js';
import type { SosEvent } from '@prisma/client';

export async function findTripMember(trip_id: string, user_id: string) {
  return prisma.tripMember.findUnique({ where: { trip_id_user_id: { trip_id, user_id } } });
}

export async function findTripMembers(trip_id: string) {
  return prisma.tripMember.findMany({ where: { trip_id, request_status: 'approved' } });
}

export async function createSOSEvent(data: any): Promise<SosEvent> {
  return prisma.sosEvent.create({ data });
}

export async function findTripSOSEvents(trip_id: string): Promise<SosEvent[]> {
  return prisma.sosEvent.findMany({
    where: { trip_id },
    orderBy: { created_at: 'desc' },
    take: 100,
  });
}

export async function findSOSById(sos_id: string, trip_id: string): Promise<SosEvent | null> {
  return prisma.sosEvent.findFirst({ where: { sos_id, trip_id } });
}

export async function resolveSOSEvent(sos_id: string, resolved_by: string): Promise<SosEvent> {
  return prisma.sosEvent.update({
    where: { sos_id },
    data: {
      status: 'resolved',
      resolved_at: new Date(),
      resolved_by,
    },
  });
}
