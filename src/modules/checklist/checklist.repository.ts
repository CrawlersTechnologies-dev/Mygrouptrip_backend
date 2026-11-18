import { prisma } from '../../shared/database/prisma.client.js';
import type { ChecklistItem } from '@prisma/client';

export async function findTripById(trip_id: string) {
  return prisma.trip.findUnique({ where: { trip_id } });
}

export async function findTripMember(trip_id: string, user_id: string) {
  return prisma.tripMember.findUnique({ where: { trip_id_user_id: { trip_id, user_id } } });
}

export async function findChecklistItems(trip_id: string): Promise<ChecklistItem[]> {
  return prisma.checklistItem.findMany({
    where: { trip_id },
    orderBy: { created_at: 'asc' },
  });
}

export async function createChecklistItem(data: any): Promise<ChecklistItem> {
  return prisma.checklistItem.create({ data });
}

export async function findChecklistItemById(item_id: string, trip_id: string): Promise<ChecklistItem | null> {
  return prisma.checklistItem.findFirst({ where: { item_id, trip_id } });
}

export async function updateChecklistItem(item_id: string, data: any): Promise<ChecklistItem> {
  return prisma.checklistItem.update({ where: { item_id }, data });
}

export async function deleteChecklistItem(item_id: string): Promise<void> {
  await prisma.checklistItem.delete({ where: { item_id } });
}
