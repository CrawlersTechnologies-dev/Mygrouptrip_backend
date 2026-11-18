import { PrismaClient } from '@prisma/client';
import { env } from '../../config/env.js';

/**
 * Canonical Prisma singleton instance. Uses connection pooling via DATABASE_URL.
 */
declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined;
}

export const prisma =
  global.__prisma ??
  new PrismaClient({
    log: ['query', 'warn', 'error'],
  });

if (env.NODE_ENV !== 'production') {
  global.__prisma = prisma;
}

export async function disconnectPrisma(): Promise<void> {
  await prisma.$disconnect();
}
