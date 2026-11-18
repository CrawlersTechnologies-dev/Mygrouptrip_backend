import { enqueueJob } from '../../shared/queue/bullQueue.js';

export class NotificationQueueService {
  static enqueueTask(task: () => Promise<void>): void {
    setImmediate(async () => {
      try {
        await task();
      } catch (err) {
        // Silently swallow queue execution failures to keep main flow unblocked
      }
    });
  }

  static async enqueueEmail(to: string, subject: string, html: string): Promise<void> {
    await enqueueJob({
      type: 'email',
      to,
      subject,
      html,
    });
  }
}
