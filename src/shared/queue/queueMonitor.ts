import { getMainQueue } from './bullQueue.js';

export interface QueueMetrics {
  name: string;
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
}

export async function getNotificationQueueStatus(): Promise<QueueMetrics> {
  const q = getMainQueue();
  if (!q) {
    return {
      name: 'mygrouptrip-jobs',
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
    };
  }

  const counts = await q.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed');
  return {
    name: 'mygrouptrip-jobs',
    waiting: counts.waiting || 0,
    active: counts.active || 0,
    completed: counts.completed || 0,
    failed: counts.failed || 0,
    delayed: counts.delayed || 0,
  };
}
