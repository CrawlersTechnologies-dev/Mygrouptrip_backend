import dotenv from 'dotenv';
import path from 'path';

// Staging is selected explicitly; never load production secrets for a staging run.
dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(process.cwd(), '.env.local'), override: true });
if (process.env.DEPLOY_ENV === 'staging') {
  dotenv.config({ path: path.resolve(process.cwd(), '.env.staging'), override: true });
  process.env.CASHFREE_TEST_MODE_ONLY = 'true';
} else if (process.env.NODE_ENV === 'production') {
  dotenv.config({ path: path.resolve(process.cwd(), '.env.production'), override: true });
}
import { z } from 'zod';

/**
 * Environment configuration with runtime validation.
 * All URLs, secrets and credentials come exclusively from environment variables —
 * no default values baked into code, so a missing config fails fast at boot.
 */
const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DEPLOY_ENV: z.string().optional(),
  HOST: z.string().default('0.0.0.0'),
  PORT: z
    .string()
    .default('8001')
    .transform((v) => parseInt(v, 10)),
  LOG_LEVEL: z.string().default('info'),

  CORS_ORIGINS: z.string().default(''),

  // SameSite policy for the auth cookie. 'lax' blocks cross-site cookie sends
  // (CSRF) while still working across mygrouptrip.in subdomains. Set 'none' only
  // if the frontend is served on a genuinely different site.
  AUTH_COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).default('lax'),

  // Comma-separated IPs/CIDRs (or 'loopback') allowed to set X-Forwarded-*.
  // Empty = trust nothing (X-Forwarded-For is ignored for request.ip).
  // Set this to your ingress/load-balancer CIDRs in production.
  TRUSTED_PROXIES: z.string().optional(),

  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN_DAYS: z
    .string()
    .default('7')
    .transform((v) => parseInt(v, 10)),

  TEST_TRAVELER_EMAIL: z.string().trim().email().default('test.traveler@mygrouptrip.in'),
  ADMIN_EMAIL: z.string().email().describe('Required — admin account email (no default baked into code)'),
  ADMIN_PASSWORD: z.string().min(8).describe('Required — admin account password, min 8 chars (no default baked into code)'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DIRECT_URL: z.string().optional(),

  SUPABASE_URL: z.string().optional(),
  SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),

  REDIS_URL: z.string().optional(),

  GOOGLE_CLIENT_ID: z.string().optional(),
  // Comma-separated OAuth client IDs (web, partner, Android, iOS) whose Google access tokens may sign in.
  GOOGLE_ALLOWED_CLIENT_IDS: z.string().default(
    '829112900624-tua5v7fs30tun88chokibekaq9803rpc.apps.googleusercontent.com,' +
    '829112900624-o1akge62ahkbmu9dh20mpk1p48ekvtqr.apps.googleusercontent.com,' +
    '829112900624-jksk34d1cu0rj2l1pbvul6p8uve8behn.apps.googleusercontent.com,' +
    '829112900624-lol7qssu77vo34h4c3vvs6m45ti2koq1.apps.googleusercontent.com',
  ),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  APPLE_BUNDLE_ID: z.string().default('com.mygrouptrip.app'),
  APPLE_CLIENT_ID: z.string().default('com.mygrouptrip.app.service'),

  GOOGLE_MAPS_API_KEY: z.string().optional(),
  OVERPASS_URL: z.string().default('https://overpass-api.de/api/interpreter'),

  R2_ENDPOINT: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET_NAME: z.string().optional(),
  R2_PUBLIC_URL: z.string().optional(),
  // Dedicated private bucket for sensitive data (KYC documents, verification
  // photos, chat/voice payloads, agency business docs). Reuses the same R2
  // account credentials as the public media bucket.
  R2_PRIVATE_BUCKET_NAME: z.string().optional(),

  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().optional(),
  APP_LOGO_URL: z.string().optional(),

  // Public consumer website base URL (e.g. https://www.mygrouptrip.in) used for
  // email deep-links, payment return URLs, and cross-environment navigation.
  FRONTEND_URL: z.string().optional(),
  // Public API base URL (e.g. https://api.mygrouptrip.in) used for
  // server-initiated callbacks such as payment webhook notifications.
  PUBLIC_API_URL: z.string().optional(),
  PAYMENT_GATEWAY_PROVIDER: z.enum(['cashfree', 'razorpay']).default('cashfree'),
  CASHFREE_CLIENT_ID: z.string().optional(),
  CASHFREE_CLIENT_SECRET: z.string().optional(),
  CASHFREE_ENVIRONMENT: z.string().default('SANDBOX'),
  CASHFREE_TEST_MODE_ONLY: z.enum(['true', 'false']).default('false'),
  CASHFREE_VERIFICATION_CLIENT_ID: z.string().optional(),
  CASHFREE_VERIFICATION_CLIENT_SECRET: z.string().optional(),
  CASHFREE_VERIFICATION_ENVIRONMENT: z.string().optional(),
  CASHFREE_DEV_ALLOW_SIMULATION: z.string().optional(),
  CASHFREE_PAYOUT_CLIENT_ID: z.string().optional(),
  CASHFREE_PAYOUT_CLIENT_SECRET: z.string().optional(),
  CASHFREE_PAYOUT_WEBHOOK_SECRET: z.string().optional(),
  CASHFREE_PAYOUT_ENVIRONMENT: z.enum(['SANDBOX', 'PRODUCTION']).default('SANDBOX'),
  CASHFREE_PAYOUTS_ENABLED: z.string().default('false'),
  CASHFREE_PAYOUTS_ROUTE_CONFIRMED: z.string().default('false'),
  CASHFREE_PAYOUTS_SCHEMA_READY: z.string().default('false'),

  BANK_VERIFICATION_PROVIDER: z.enum(['cashfree', 'razorpay']).default('cashfree'),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAYX_KEY_ID: z.string().optional(),
  RAZORPAYX_KEY_SECRET: z.string().optional(),
  RAZORPAY_ACCOUNT_NUMBER: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  RAZORPAY_DEV_ALLOW_SIMULATION: z.string().optional(),

  ALLOW_DEV_MOCK_OTP: z
    .string()
    .default(process.env.NODE_ENV === 'production' ? 'false' : 'true')
    .transform((v) => v === 'true' || v === '1'),
  MOCK_OTP_CODE: z.string().default('000000'),

  // Tour packages show online checkout only when enabled; otherwise users book via agency chat.
  PACKAGE_ONLINE_BOOKING_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v === 'true' || v === '1'),
  MOCK_OTP_PHONES: z.string().default('+919876543210,+919999999999,+919876500000,+919876512345'),

  // MSG91 OTP Widget Configuration (loaded securely from environment)
  MSG91_AUTH_KEY: z.string().optional(),
  MSG91_WIDGET_ID: z.string().optional(),

  // Mobile app update policy. Unset LATEST = no prompt; installs below MIN must update.
  APP_ANDROID_LATEST_VERSION: z.string().optional(),
  APP_ANDROID_MIN_VERSION: z.string().optional(),
  APP_ANDROID_STORE_URL: z.string().url().default('https://play.google.com/store/apps/details?id=com.mygrouptripapp'),
  APP_IOS_LATEST_VERSION: z.string().optional(),
  APP_IOS_MIN_VERSION: z.string().optional(),
  APP_IOS_STORE_URL: z.string().url().optional(),
  APP_UPDATE_MESSAGE: z.string().optional(),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('❌ Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

if (parsed.data.NODE_ENV === 'production') {
  if (parsed.data.ALLOW_DEV_MOCK_OTP) {
    // eslint-disable-next-line no-console
    console.error('❌ Security Violation: ALLOW_DEV_MOCK_OTP is strictly forbidden in production mode!');
    process.exit(1);
  }
  if (!parsed.data.R2_PRIVATE_BUCKET_NAME) {
    // eslint-disable-next-line no-console
    console.error('❌ Production configuration error: R2_PRIVATE_BUCKET_NAME must be configured in production mode for private KYC/personal-data storage.');
    process.exit(1);
  }
  if (!parsed.data.MSG91_AUTH_KEY || !parsed.data.MSG91_WIDGET_ID) {
    // eslint-disable-next-line no-console
    console.warn('⚠️ Warning: MSG91_AUTH_KEY and/or MSG91_WIDGET_ID are not configured. SMS OTP features will be unavailable.');
  }
  const gatewayProvider = parsed.data.PAYMENT_GATEWAY_PROVIDER;
  if (gatewayProvider === 'razorpay') {
    if (!parsed.data.RAZORPAY_KEY_ID || !parsed.data.RAZORPAY_KEY_SECRET) {
      // eslint-disable-next-line no-console
      console.error('❌ Production configuration error: RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be configured in production mode.');
      process.exit(1);
    }
    if (parsed.data.RAZORPAY_KEY_ID.startsWith('rzp_test_')) {
      const isStaging = process.env.DEPLOY_ENV === 'staging' || process.env.APP_ENV === 'staging';
      if (!isStaging) {
        // eslint-disable-next-line no-console
        console.error('❌ Security Violation: Razorpay test credentials (rzp_test_*) cannot be used in production mode!');
        process.exit(1);
      }
    }
    if (!parsed.data.RAZORPAY_WEBHOOK_SECRET) {
      // eslint-disable-next-line no-console
      console.error('❌ Production configuration error: RAZORPAY_WEBHOOK_SECRET must be configured in production mode.');
      process.exit(1);
    }
  } else if (gatewayProvider === 'cashfree') {
    if (!parsed.data.CASHFREE_CLIENT_ID || !parsed.data.CASHFREE_CLIENT_SECRET) {
      // eslint-disable-next-line no-console
      console.error('❌ Production configuration error: CASHFREE_CLIENT_ID and CASHFREE_CLIENT_SECRET must be configured in production mode.');
      process.exit(1);
    }
    if ((parsed.data.CASHFREE_ENVIRONMENT || '').toUpperCase() !== 'PRODUCTION') {
      const isStaging =
        parsed.data.DEPLOY_ENV === 'staging' ||
        process.env.DEPLOY_ENV === 'staging' ||
        process.env.APP_ENV === 'staging' ||
        parsed.data.CASHFREE_CLIENT_ID?.startsWith('TEST');
      if (!isStaging) {
        // eslint-disable-next-line no-console
        console.error('❌ Security Violation: Cashfree sandbox environment cannot be used in production mode (set DEPLOY_ENV=staging for staging deployments)!');
        process.exit(1);
      }
    }
    if (!parsed.data.FRONTEND_URL || !parsed.data.PUBLIC_API_URL) {
      // eslint-disable-next-line no-console
      console.error('❌ Production configuration error: FRONTEND_URL and PUBLIC_API_URL must be configured in production mode for Cashfree order creation.');
      process.exit(1);
    }
  }
} else {
  if (parsed.data.RAZORPAY_KEY_ID?.startsWith('rzp_live_')) {
    // eslint-disable-next-line no-console
    console.warn('⚠️ Warning: Live Razorpay credentials (rzp_live_*) detected in non-production environment!');
  }
  if ((parsed.data.CASHFREE_ENVIRONMENT || '').toUpperCase() === 'PRODUCTION') {
    // eslint-disable-next-line no-console
    console.warn('⚠️ Warning: Production Cashfree environment detected in non-production environment!');
  }
}

export const env = parsed.data;

const defaultOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'https://mygrouptrip.in',
  'https://www.mygrouptrip.in',
  'https://partner.mygrouptrip.in',
  'https://api.mygrouptrip.in'
];
export const CORS_ORIGINS_LIST = env.CORS_ORIGINS
  ? Array.from(new Set([...env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean), ...defaultOrigins]))
  : defaultOrigins;

/**
 * Determines whether an Origin header belongs to a trusted frontend. Shared by
 * the CORS plugin and the CSRF origin check so both use exactly the same list.
 */
export function isAllowedOrigin(origin: string): boolean {
  const cleanOrigin = origin.trim().replace(/\/$/, '');
  return (
    CORS_ORIGINS_LIST.includes('*') ||
    CORS_ORIGINS_LIST.includes(cleanOrigin) ||
    cleanOrigin === 'https://mygrouptrip.in' ||
    cleanOrigin === 'https://www.mygrouptrip.in' ||
    cleanOrigin === 'https://partner.mygrouptrip.in' ||
    cleanOrigin === 'https://api.mygrouptrip.in' ||
    cleanOrigin.endsWith('.mygrouptrip.in') ||
    cleanOrigin.startsWith('http://localhost:') ||
    cleanOrigin.startsWith('http://127.0.0.1:') ||
    cleanOrigin.startsWith('http://192.168.') ||
    cleanOrigin.startsWith('http://10.') ||
    /^https?:\/\/172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+(?::\d+)?$/.test(cleanOrigin)
  );
}

export const JWT_ALGORITHM = 'HS256' as const;
