import { prisma } from '../../shared/database/prisma.client.js';
import type { ChatMessage } from '@prisma/client';

export async function findTripMember(trip_id: string, user_id: string) {
  return prisma.tripMember.findUnique({ where: { trip_id_user_id: { trip_id, user_id } } });
}

export async function findTripById(trip_id: string) {
  return prisma.trip.findUnique({ where: { trip_id } });
}

export async function createChatMessage(data: any): Promise<ChatMessage> {
  return prisma.chatMessage.create({ data });
}

export async function findTripChatMessages(trip_id: string, limit = 500): Promise<ChatMessage[]> {
  return prisma.chatMessage.findMany({
    where: { trip_id },
    orderBy: { created_at: 'asc' },
    take: limit,
  });
}

export async function findChatMessageById(msg_id: string): Promise<ChatMessage | null> {
  return prisma.chatMessage.findUnique({ where: { msg_id } });
}

export async function updateChatMessageText(msg_id: string, text: string): Promise<ChatMessage> {
  return prisma.chatMessage.update({
    where: { msg_id },
    data: { text, edited: true, updated_at: new Date() },
  });
}

export async function deleteChatMessage(msg_id: string): Promise<void> {
  await prisma.chatMessage.delete({ where: { msg_id } });
}
