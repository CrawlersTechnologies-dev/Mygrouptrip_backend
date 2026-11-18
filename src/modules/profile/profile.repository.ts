import { prisma } from '../../shared/database/prisma.client.js';

export async function findUserById(user_id: string) {
  return prisma.user.findUnique({ where: { user_id } });
}

export async function updateUser(user_id: string, data: Record<string, unknown>) {
  return prisma.user.update({ where: { user_id }, data });
}
