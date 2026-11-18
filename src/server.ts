import { buildApp } from './app.js';
import { env } from './config/env.js';
// MyGroupTrip Server Runtime (Live SMS Mode)
import { logger } from './utils/logger.js';
import { prisma, disconnectPrisma } from './shared/database/prisma.client.js';
import { redisManager } from './utils/redisManager.js';
import { initWsPubSub, closeWsPubSub } from './websocket/redisPubSub.js';
import { initBullQueue, closeBullQueue } from './shared/queue/bullQueue.js';
import { hashPassword, verifyPassword } from './utils/password.js';
import { genUserId } from './utils/ids.js';
import { ADMIN_ROLES } from './utils/roles.js';

async function seedAdmin(): Promise<void> {
  const email = env.ADMIN_EMAIL.toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email } });
  const passwordHash = await hashPassword(env.ADMIN_PASSWORD);

  if (!existing) {
    const userId = genUserId();
    await prisma.user.create({
      data: {
        user_id: userId,
        email,
        name: 'Admin',
        password_hash: passwordHash,
        picture: '',
        role: 'admin',
        admin_role: ADMIN_ROLES.SUPER_ADMIN,
        auth_provider: 'email',
        email_verified: true,
      },
    });
    try {
      await (prisma as any).userRole?.upsert({
        where: { user_id_role: { user_id: userId, role: 'ADMIN' } },
        create: { user_id: userId, role: 'ADMIN' },
        update: {},
      });
    } catch {
      // ignore if userRole table not present
    }
    logger.info(`Seeded admin user ${email}`);
  } else {
    await prisma.user.update({
      where: { email },
      data: {
        role: 'admin',
        admin_role: ADMIN_ROLES.SUPER_ADMIN,
        email_verified: true,
        // An account promoted to admin without a password would still be sent to OTP sign-in.
        // Give it ADMIN_PASSWORD only when it has none; an existing password is never replaced.
        ...(existing.password_hash ? {} : { password_hash: passwordHash }),
      },
    });
    try {
      await (prisma as any).userRole?.upsert({
        where: { user_id_role: { user_id: existing.user_id, role: 'ADMIN' } },
        create: { user_id: existing.user_id, role: 'ADMIN' },
        update: {},
      });
    } catch {
      // ignore if userRole table not present
    }
    logger.info(
      existing.password_hash
        ? `Synchronized admin user and role for ${email} (password hash preserved)`
        : `Synchronized admin user and role for ${email} (password set from ADMIN_PASSWORD)`,
    );
  }
}

async function main(): Promise<void> {
  // Optional Redis — degrades gracefully if unavailable.
  await redisManager.connect();
  await initWsPubSub();
  await initBullQueue();

  // Ensure DB is reachable early so we fail fast on a bad DATABASE_URL.
  try {
    await prisma.$queryRawUnsafe('SELECT 1');
  } catch (err) {
    logger.error({ err }, 'Database connectivity check failed — did you run `prisma migrate deploy`?');
    process.exit(1);
  }

  try {
    await seedAdmin();
  } catch (err) {
    logger.warn({ err }, 'Admin seed skipped');
  }

  const app = await buildApp();

  let stopBookingReconciliation: (() => void) | null = null;
  app.addHook('onClose', async () => {
    if (stopBookingReconciliation) {
      stopBookingReconciliation();
    }
  });

  try {
    await app.listen({ host: env.HOST, port: env.PORT });
    logger.info(`MyGroupTrip API listening on http://${env.HOST}:${env.PORT}`);
    logger.info(`Swagger UI:                 http://${env.HOST}:${env.PORT}/api/docs`);

    // Start 30-day Account Deletion & Safe Anonymization Scheduler
    const { startAccountDeletionScheduler } = await import('./jobs/accountDeletionWorker.js');
    startAccountDeletionScheduler();
    const { startBookingReconciliationWorker } = await import('./jobs/bookingReconciliationWorker.js');
    stopBookingReconciliation = startBookingReconciliationWorker();

    // Start Payout Clearance Scheduler
    const { startPayoutClearanceScheduler } = await import('./jobs/payoutClearanceWorker.js');
    startPayoutClearanceScheduler();
    const { startTwoStagePayoutWorker } = await import('./jobs/twoStagePayoutWorker.js');
    startTwoStagePayoutWorker();
  } catch (err) {
    logger.error({ err }, 'Failed to start server');
    process.exit(1);
  }

  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) {
      // Second signal received (e.g. repeated Ctrl+C) — force exit immediately
      process.exit(1);
    }
    isShuttingDown = true;
    logger.info(`Received ${signal}, shutting down`);

    // Safety timeout: ensure process exits within 2.5s even if external resources hang
    const forceExitTimer = setTimeout(() => {
      logger.warn('Graceful shutdown timed out after 2.5s, forcing exit');
      process.exit(1);
    }, 2500);
    forceExitTimer.unref();

    try {
      await Promise.allSettled([
        app.close(),
        closeBullQueue(),
        closeWsPubSub(),
        disconnectPrisma(),
        redisManager.close(),
      ]);
    } catch (err) {
      logger.error({ err }, 'Error during shutdown');
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
