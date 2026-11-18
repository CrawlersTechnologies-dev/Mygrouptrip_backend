import { prisma } from '../../shared/database/prisma.client.js';
import type { Trip, TripMember, Location } from '@prisma/client';
import type { TripInput, ListPublicTripsFilter } from './trips.types.js';

export async function findTripById(trip_id: string): Promise<Trip | null> {
  return prisma.trip.findUnique({ where: { trip_id } });
}

export async function findTripMember(trip_id: string, user_id: string): Promise<TripMember | null> {
  return prisma.tripMember.findUnique({
    where: {
      trip_id_user_id: { trip_id, user_id },
    },
  });
}

export async function findUserTripsWithMemberCount(user_id: string) {
  return prisma.tripMember.findMany({
    where: {
      user_id,
      request_status: 'approved',
    },
    select: {
      trip: {
        include: {
          _count: {
            select: {
              members: {
                where: {
                  request_status: 'approved',
                },
              },
            },
          },
        },
      },
    },
  });
}

export async function deleteTripById(trip_id: string): Promise<void> {
  await prisma.trip.delete({ where: { trip_id } });
}
