import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['tests/**/*.test.ts'],
    testTimeout: 15000,
    env: {
      NODE_ENV: 'test',
      // Tests must never send real email through the key in .env.
      RESEND_API_KEY: '',
      RAZORPAY_KEY_ID: 'rzp_test_dev_key',
      RAZORPAY_KEY_SECRET: 'rzp_test_dev_secret',
      RAZORPAY_WEBHOOK_SECRET: 'rzp_test_webhook_secret',
    },
  },
});
