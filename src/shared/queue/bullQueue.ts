import { Queue, Worker, Job } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { sendEmailDirect } from '../../modules/notifications/email.service.js';
import { BookingsSweeper } from '../../modules/bookings/bookings.sweeper.js';

export interface EmailJobData {
  type: 'email';
  to: string;
  subject: string;
  html: string;
}

export interface BookingSweepJobData {
  type: 'booking_sweep';
}

export interface WebhookJobData {
  type: 'webhook_event';
  eventId: string;
  provider: string;
  payload: any;
}

export type QueueJobData = EmailJobData | BookingSweepJobData | WebhookJobData;

let mainQueue: Queue<QueueJobData> | null = null;
let mainWorker: Worker<QueueJobData> | null = null;
let isQueueActive = false;

export function getMainQueue(): Queue<QueueJobData> | null {
  return isQueueActive ? mainQueue : null;
}

export async function initBullQueue(): Promise<void> {
  if (!env.REDIS_URL) {
    logger.info('[bullmq] REDIS_URL not set — using direct in-memory background worker execution');
    return;
  }

  // Pre-check Redis connection so we don't instantiate worker retry loops if Redis is offline
  try {
    const probe = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      enableOfflineQueue: false,
      retryStrategy(times: number) {
        if (times > 1) return null;
        return 200;
      },
    });
    probe.on('error', () => { });
    await probe.connect();
    await probe.ping();
    await probe.quit();
  } catch {
    logger.warn('[bullmq] Redis server not reachable — using direct in-memory background worker execution');
    isQueueActive = false;
    return;
  }

  try {
    const connectionOptions = {
      url: env.REDIS_URL,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    };

    mainQueue = new Queue<QueueJobData>('mygrouptrip-jobs', {
      connection: connectionOptions,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    });
    mainQueue.on('error', (err) => {
      logger.warn(`[bullmq] Queue error: ${err.message}`);
    });

    mainWorker = new Worker<QueueJobData>(
      'mygrouptrip-jobs',
      async (job: Job<QueueJobData>) => {
        logger.info(`[bullmq] Processing job ${job.id} of type: ${job.data.type}`);
        switch (job.data.type) {
          case 'email':
            await sendEmailDirect(job.data.to, job.data.subject, job.data.html);
            break;
          case 'booking_sweep':
            await BookingsSweeper.sweepExpiredPendingBookings();
            break;
          case 'webhook_event':
            logger.info(`[bullmq] Webhook job ${job.data.eventId} processed`);
            break;
        }
      },
      { connection: connectionOptions, lockDuration: 60000 }
    );

    mainWorker.on('completed', (job) => {
      logger.info(`[bullmq] Job ${job.id} completed successfully`);
    });

    mainWorker.on('failed', (job, err) => {
      logger.warn(`[bullmq] Job ${job?.id} failed: ${err.message}`);
    });

    mainWorker.on('error', (err) => {
      logger.warn(`[bullmq] Worker error: ${err.message}`);
    });

    isQueueActive = true;
    logger.info('[bullmq] BullMQ background job queue & worker initialized');

    // Automatically schedule booking sweeper to run every 60s
    await scheduleBookingSweeper();
  } catch (err) {
    logger.warn('[bullmq] Failed to initialize BullMQ worker — using direct execution fallback: ' + (err as Error).message);
    isQueueActive = false;
  }
}

export function setMainQueueForTesting(q: any): void {
  mainQueue = q;
  isQueueActive = !!q;
}

export async function scheduleBookingSweeper(queueInstance?: Queue<QueueJobData> | null): Promise<boolean> {
  const queue = queueInstance !== undefined ? queueInstance : (mainQueue || getMainQueue());
  if (!queue) return false;
  try {
    if (typeof queue.upsertJobScheduler === 'function') {
      await queue.upsertJobScheduler(
        'booking_sweep_scheduler',
        { every: 60 * 1000 },
        {
          name: 'booking_sweep',
          data: { type: 'booking_sweep' },
          opts: { removeOnComplete: 10, removeOnFail: 50 },
        },
      );
      logger.info('[bullmq] Registered repeatable booking sweeper job scheduler (every 60s)');
      return true;
    }
    await queue.add(
      'booking_sweep',
      { type: 'booking_sweep' },
      {
        repeat: { every: 60 * 1000 },
        jobId: 'booking_sweep_repeat',
      } as any,
    );
    logger.info('[bullmq] Registered repeatable booking sweeper (every 60s via repeat)');
    return true;
  } catch (err) {
    logger.warn('[bullmq] Failed to schedule booking sweeper: ' + (err as Error).message);
    return false;
  }
}

export async function enqueueJob(data: QueueJobData): Promise<void> {
  if (isQueueActive && mainQueue) {
    try {
      await mainQueue.add(data.type, data);
      return;
    } catch (err) {
      logger.warn('[bullmq] Failed to enqueue job, executing inline: ' + (err as Error).message);
    }
  }

  // Fallback: direct inline execution if Redis/BullMQ is inactive
  try {
    switch (data.type) {
      case 'email':
        await sendEmailDirect(data.to, data.subject, data.html);
        break;
      case 'booking_sweep':
        await BookingsSweeper.sweepExpiredPendingBookings();
        break;
      case 'webhook_event':
        break;
    }
  } catch (err) {
    logger.warn('[bullmq] Inline job execution error: ' + (err as Error).message);
  }
}

export async function closeBullQueue(): Promise<void> {
  isQueueActive = false;
  if (mainWorker) {
    await mainWorker.close().catch(() => { });
    mainWorker = null;
  }
  if (mainQueue) {
    await mainQueue.close().catch(() => { });
    mainQueue = null;
  }
}
