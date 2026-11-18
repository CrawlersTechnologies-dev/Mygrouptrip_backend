import { prisma } from '../../shared/database/prisma.client.js';
import type { Poll } from '@prisma/client';

export async function findTripById(trip_id: string) {
  return prisma.trip.findUnique({ where: { trip_id } });
}

export async function findTripMember(trip_id: string, user_id: string) {
  return prisma.tripMember.findUnique({ where: { trip_id_user_id: { trip_id, user_id } } });
}

export async function findTripPolls(trip_id: string): Promise<Poll[]> {
  return prisma.poll.findMany({
    where: { trip_id },
    orderBy: { created_at: 'desc' },
    take: 200,
  });
}

export async function findPollById(poll_id: string): Promise<Poll | null> {
  return prisma.poll.findUnique({
    where: { poll_id },
  });
}

export async function createPollRecord(data: any): Promise<Poll> {
  return prisma.poll.create({ data });
}

export async function updatePollRecord(poll_id: string, data: any): Promise<Poll> {
  return prisma.poll.update({
    where: { poll_id },
    data,
  });
}

export async function deletePollRecord(poll_id: string): Promise<void> {
  await prisma.poll.delete({ where: { poll_id } });
}
