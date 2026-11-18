import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

describe('Cashfree staging environment selection', () => {
  function read(stagingEnvironment: string) {
    const cacheDir = join(process.cwd(), 'node_modules/.cache');
    const dir = mkdtempSync(join(cacheDir, 'mgt-staging-env-'));
    try {
      writeFileSync(join(dir, '.env'), 'JWT_SECRET=isolated-audit-secret-at-least-16\nADMIN_EMAIL=audit@example.invalid\nADMIN_PASSWORD=isolated-audit-password\nDATABASE_URL=postgresql://audit:audit@127.0.0.1:1/audit\nCASHFREE_ENVIRONMENT=PRODUCTION\n');
      writeFileSync(join(dir, '.env.production'), 'CASHFREE_CLIENT_ID=production-marker\nCASHFREE_ENVIRONMENT=PRODUCTION\n');
      writeFileSync(join(dir, '.env.staging'), `CASHFREE_CLIENT_ID=staging-marker\nCASHFREE_ENVIRONMENT=${stagingEnvironment}\nCASHFREE_TEST_MODE_ONLY=false\n`);
      const script = join(dir, 'read.mjs');
      writeFileSync(script, `import { env } from ${JSON.stringify(new URL('../src/config/env.ts', import.meta.url).href)};
        import { assertCashfreeEnvironment } from ${JSON.stringify(new URL('../src/integrations/cashfree/environment.ts', import.meta.url).href)};
        let blocked=false;try{assertCashfreeEnvironment(env.CASHFREE_ENVIRONMENT)}catch{blocked=true}
        console.log(JSON.stringify({stagingSelected:env.CASHFREE_CLIENT_ID==='staging-marker',sandboxOnly:env.CASHFREE_TEST_MODE_ONLY,blocked}));`);
      const result = spawnSync(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), script], {
        cwd: dir, env: { PATH: process.env.PATH, TSX_DISABLE_CACHE: '1', TMPDIR: cacheDir, NODE_ENV: 'production', DEPLOY_ENV: 'staging', R2_PRIVATE_BUCKET_NAME: 'audit-private', PAYMENT_GATEWAY_PROVIDER: 'cashfree', CASHFREE_CLIENT_SECRET: 'audit-only', FRONTEND_URL: 'https://example.invalid', PUBLIC_API_URL: 'https://api.example.invalid' }, encoding: 'utf8', timeout: 10000,
      });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout.trim().split('\n').at(-1)!);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  it('loads staging instead of production credentials even with NODE_ENV=production', () => {
    expect(read('SANDBOX')).toEqual({ stagingSelected: true, sandboxOnly: 'true', blocked: false });
  });
  it('cannot disable sandbox-only enforcement from the staging file', () => {
    expect(read('PRODUCTION')).toEqual({ stagingSelected: true, sandboxOnly: 'true', blocked: true });
  });
});
