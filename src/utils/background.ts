import { logger } from './logger.js';

/**
 * Fire-and-forget helper — keeps a strong reference to the running promise so
 * it isn't GC'd mid-flight, and logs (never throws) if it rejects.
 *
 *   runBackground(sendWelcomeEmail(email, name), `Welcome email failed for ${email}`);
 */
const _running = new Set<Promise<unknown>>();

export function runBackground<T>(promise: Promise<T>, onErrorMsg: string): void {
  _running.add(promise);
  promise
    .catch((err) => {
      logger.error({ err }, onErrorMsg);
    })
    .finally(() => {
      _running.delete(promise);
    });
}
