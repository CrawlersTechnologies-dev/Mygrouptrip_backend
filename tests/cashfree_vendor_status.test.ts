import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
vi.mock('../src/config/env.js', () => ({ env: { CASHFREE_ENVIRONMENT: 'SANDBOX', CASHFREE_CLIENT_ID: 'test-only-id', CASHFREE_CLIENT_SECRET: 'test-only-secret' } }));
import { env } from '../src/config/env.js';
import { CashfreeEasySplitStatus, safeVendor } from '../src/integrations/cashfree/easy-split/status.js';
const vendor = { vendor_id: 'test_vendor', name: 'Sandbox Vendor', status: 'ACTIVE', phone: '9999999999', email: 'vendor@example.invalid',
  bank: { account_number: '123456789012', account_holder: 'Test Holder', ifsc: 'YESB0000262' },
  account_type: 'INDIVIDUAL', business_type: 'INDIVIDUAL', dashboard_access: false,
  schedule_option: { schedule_id: 2, settlement_schedule_message: 'Provider returned schedule' },
  related_docs: [{ doc_type: 'PAN_NUMBER', doc_value: 'ABCDE1234F', status: 'IN_REVIEW' }], kyc_details: { uidai: '123412341234' } };
beforeEach(() => {
  env.CASHFREE_ENVIRONMENT = 'SANDBOX'; env.CASHFREE_CLIENT_ID = 'test-only-id'; env.CASHFREE_CLIENT_SECRET = 'test-only-secret';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => url.includes('/simulate/') ? { status: 'ACTIVE', on_demand_enabled: false, static_split_enabled: false } : vendor })));
});
afterEach(() => vi.unstubAllGlobals());
describe('read-only Cashfree status', () => {
  it('returns sandbox capabilities separately from application release availability', async () => {
    const result = await CashfreeEasySplitStatus.read('test_vendor');
    expect(result.environment).toBe('SANDBOX');
    expect(result.merchant).toMatchObject({ status: 'ACTIVE', on_demand_enabled: false });
    expect(result.vendor).toMatchObject({ status: 'ACTIVE', settlement_cycle: { id: '2' }, dashboard_access: false });
    expect(result.automatic_releases_enabled).toBe(false);
    expect(result.provider_automation_confirmed).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, options] of vi.mocked(fetch).mock.calls) expect(options).toMatchObject({ method: 'GET', redirect: 'error' });
  });
  it('supports production vendor lookup without any simulation endpoint or environment switch', async () => {
    env.CASHFREE_ENVIRONMENT = 'PRODUCTION';
    const result = await CashfreeEasySplitStatus.read('test_vendor');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe('https://api.cashfree.com/pg/easy-split/vendors/test_vendor');
    expect(result.merchant.status).toBeNull();
    expect(result.vendor?.status).toBe('ACTIVE');
    expect(result.automatic_releases_enabled).toBe(false);
  });
  it('does not send any production request merely to invent merchant activation status', async () => {
    env.CASHFREE_ENVIRONMENT = 'PRODUCTION';
    const result = await CashfreeEasySplitStatus.read();
    expect(fetch).not.toHaveBeenCalled(); expect(result.merchant.status).toBeNull();
  });
  it('masks account, contact and identity values and discards unexpected provider fields', () => {
    const result = safeVendor({ ...vendor, secret_field: 'do-not-return', kyc_details: vendor.kyc_details }, 'test_vendor');
    const output = JSON.stringify(result);
    for (const raw of ['123456789012', '9999999999', 'vendor@example.invalid', 'ABCDE1234F', '123412341234', 'do-not-return']) expect(output).not.toContain(raw);
    expect(result.documents[0]).toMatchObject({ masked_value: '••••234F', status: 'IN_REVIEW' });
  });
  it.each([{ vendor_id: 'other' }, { status: null }])('rejects incomplete or mismatched evidence %j', change => {
    expect(() => safeVendor({ ...vendor, ...change }, 'test_vendor')).toThrow(/incomplete|mismatched/);
  });
  it.each(['../other', 'vendor?environment=PRODUCTION', ''])('rejects invalid vendor identifiers %s', async id => {
    await expect(CashfreeEasySplitStatus.read(id)).rejects.toThrow(/valid Cashfree vendor/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('does not call Cashfree without PG credentials', async () => {
    env.CASHFREE_CLIENT_SECRET = '';
    const result = await CashfreeEasySplitStatus.read('test_vendor');
    expect(result.credentials_configured).toBe(false); expect(fetch).not.toHaveBeenCalled();
  });
  it('reports a missing vendor without fabricating activation', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: false, status: 404 } as Response);
    expect((await CashfreeEasySplitStatus.read('test_vendor')).vendor).toMatchObject({ status: null, error: expect.stringContaining('not found in SANDBOX') });
  });
  it('does not return provider error bodies, request secrets or stale successful details', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: false, status: 403, json: async () => ({ secret: 'test-only-secret' }) } as Response);
    const result = await CashfreeEasySplitStatus.read('test_vendor');
    expect(result.vendor?.status).toBeNull(); expect(JSON.stringify(result)).not.toContain('test-only-secret');
  });
});
