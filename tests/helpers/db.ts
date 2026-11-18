import { prisma } from '../../src/shared/database/prisma.client.js';

/** True when the configured database answers; CI runs with a placeholder URL and no database. */
export async function isDatabaseReachable(timeoutMs = 5000): Promise<boolean> {
  const probe = prisma.$queryRawUnsafe('SELECT 1').then(
    () => true,
    () => false,
  );
  const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs));
  return Promise.race([probe, timeout]);
}
