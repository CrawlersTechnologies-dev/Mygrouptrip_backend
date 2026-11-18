import { env } from '../../config/env.js';
import { httpError } from '../../utils/httpError.js';

export function assertCashfreeEnvironment(environment: string) {
  if (!['SANDBOX', 'PRODUCTION'].includes(environment) || (env.CASHFREE_TEST_MODE_ONLY === 'true' && environment !== 'SANDBOX')) {
    throw httpError(503, 'Cashfree is restricted to sandbox for testing. Contact an administrator to review the environment.');
  }
}

/** Payment Gateway environment. The browser checkout must open in this same mode or the session is rejected. */
export function cashfreePgEnvironment(): 'SANDBOX' | 'PRODUCTION' {
  return (env.CASHFREE_ENVIRONMENT || process.env.CASHFREE_ENVIRONMENT || 'SANDBOX').trim().toUpperCase() === 'PRODUCTION' ? 'PRODUCTION' : 'SANDBOX';
}
