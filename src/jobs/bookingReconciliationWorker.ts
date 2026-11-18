import { BookingsSweeper } from '../modules/bookings/bookings.sweeper.js';
import { logger } from '../utils/logger.js';
/** Gateway uncertainty keeps seats reserved. Reuses the sweeper outside booking-list requests. */
export function startBookingReconciliationWorker() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await BookingsSweeper.reconcileTourCheckouts(); }
    catch (err) { logger.error({ err }, 'Booking payment reconciliation could not finish; unresolved holds remain protected.'); }
    finally { running = false; }
  };
  const timer = setInterval(() => void run(), 30000);
  timer.unref();
  return () => clearInterval(timer);
}
