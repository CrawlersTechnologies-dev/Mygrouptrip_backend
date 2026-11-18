import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';

vi.mock('../src/config/env.js', () => ({
  env: {
    CASHFREE_ENVIRONMENT: 'SANDBOX',
    CASHFREE_CLIENT_ID: 'test-client-id',
    CASHFREE_CLIENT_SECRET: 'test-client-secret',
  },
}));

vi.mock('../src/shared/database/prisma.client.js', () => ({
  prisma: {
    hostProfile: {
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    adminAuditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

import { env } from '../src/config/env.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import {
  CashfreeEasySplitVendor,
  formatCashfreeVendorId,
  buildCashfreeVendorPayload,
} from '../src/integrations/cashfree/easy-split/vendor.js';

const mockProfile = {
  host_id: 'host_test_123',
  user_id: 'usr_test_123',
  status: 'approved',
  display_name: 'Wander Adventures',
  legal_business_name: 'Wander Adventures Private Limited',
  business_type: 'registered_company',
  contact_email: 'contact@wanderadventures.com',
  contact_phone: '+91 9876543210',
  draft_data: {},
  user: {
    user_id: 'usr_test_123',
    name: 'John Partner',
    email: 'john@wanderadventures.com',
    phone: '9876543210',
  },
  kyc: {
    pan_number: 'ABCDE1234F',
    gst_number: '27ABCDE1234F1Z5',
    business_type: 'registered_company',
  },
  bank_accounts: [
    {
      account_id: 'bank_1',
      bank_name: 'HDFC Bank',
      bank_account_number: '50100234567890',
      ifsc_code: 'HDFC0000123',
      account_holder_name: 'Wander Adventures Private Limited',
      is_primary: true,
      verification_status: 'verified',
      is_deleted: false,
    },
  ],
};

const mockCashfreeVendorResponse = {
  vendor_id: formatCashfreeVendorId(mockProfile.host_id),
  name: 'Wander Adventures Private Limited',
  status: 'ACTIVE',
  phone: '9876543210',
  email: 'contact@wanderadventures.com',
  account_type: 'BUSINESS',
  business_type: 'PRIVATE_LIMITED',
  bank: {
    account_number: '50100234567890',
    account_holder: 'Wander Adventures Private Limited',
    ifsc: 'HDFC0000123',
  },
  schedule_option: {
    schedule_id: 1,
    settlement_schedule_message: 'Next Day Settlement',
  },
  kyc_details: {
    pan: 'ABCDE1234F',
    gst: '27ABCDE1234F1Z5',
  },
};

describe('Cashfree Dynamic Vendor Integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.CASHFREE_ENVIRONMENT = 'SANDBOX';
    env.CASHFREE_CLIENT_ID = 'test-client-id';
    env.CASHFREE_CLIENT_SECRET = 'test-client-secret';

    vi.mocked(prisma.hostProfile.findFirst).mockResolvedValue(mockProfile as any);
    vi.mocked(prisma.hostProfile.update).mockResolvedValue(mockProfile as any);

    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: any) => {
      return {
        ok: true,
        status: 200,
        json: async () => mockCashfreeVendorResponse,
      } as Response;
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('formats deterministic vendor ID from host ID', () => {
    const id = formatCashfreeVendorId('host_123-abc.xyz');
    expect(id).toMatch(/^V[0-9]{12}$/);
    expect(formatCashfreeVendorId('host_123-abc.xyz')).toBe(id);
  });

  it('builds valid Cashfree vendor payload from host profile and verified bank account', () => {
    const payload = buildCashfreeVendorPayload(mockProfile);
    expect(payload.vendor_id).toBe(formatCashfreeVendorId(mockProfile.host_id));
    expect(payload.status).toBe('ACTIVE');
    expect(payload.name).toBe('Wander Adventures Private Limited');
    expect(payload.email).toBe('contact@wanderadventures.com');
    expect(payload.phone).toBe('9876543210');
    expect(payload.bank).toEqual({
      account_number: '50100234567890',
      account_holder: 'Wander Adventures Private Limited',
      ifsc: 'HDFC0000123',
    });
    expect(payload.kyc_details).toEqual({
      account_type: 'BUSINESS',
      business_type: 'B2B',
      pan: 'ABCDE1234F',
      gst: '27ABCDE1234F1Z5',
    });
  });

  it('validates missing bank account and throws 400', () => {
    const noBankProfile = { ...mockProfile, bank_accounts: [] };
    expect(() => buildCashfreeVendorPayload(noBankProfile)).toThrow(/bank account/i);
  });

  it('validates invalid phone number and throws 400', () => {
    const invalidPhoneProfile = { ...mockProfile, contact_phone: '123' };
    expect(() => buildCashfreeVendorPayload(invalidPhoneProfile)).toThrow(/10-digit contact phone/i);
  });

  it('syncs vendor dynamically to Cashfree via POST and updates host profile draft_data', async () => {
    const result = await CashfreeEasySplitVendor.syncVendorForHost('host_test_123');

    expect(result.success).toBe(true);
    expect(result.action).toBe('created');
    expect(result.vendor_id).toBe(formatCashfreeVendorId(mockProfile.host_id));
    expect(result.vendor.status).toBe('ACTIVE');
    expect(result.vendor.bank?.account_number).toBe('••••7890'); // masked safely

    expect(fetch).toHaveBeenCalledWith(
      'https://sandbox.cashfree.com/pg/easy-split/vendors',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-client-id': 'test-client-id',
          'x-client-secret': 'test-client-secret',
        }),
      })
    );

    expect(prisma.hostProfile.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { host_id: 'host_test_123' },
        data: expect.objectContaining({
          draft_data: expect.objectContaining({
            cashfree_vendor_id: formatCashfreeVendorId('host_test_123'),
            cashfree_vendor_status: 'ACTIVE',
          }),
        }),
      })
    );
  });

  it('handles 409 duplicate vendor by calling PATCH /easy-split/vendors/{vendor_id}', async () => {
    let callCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: any) => {
      callCount++;
      if (callCount === 1) {
        // First call: POST returns 409 Conflict
        return {
          ok: false,
          status: 409,
          json: async () => ({ message: 'Vendor already exists with this vendor_id' }),
        } as Response;
      }
      // Second call: PATCH succeeds
      return {
        ok: true,
        status: 200,
        json: async () => mockCashfreeVendorResponse,
      } as Response;
    }));

    const result = await CashfreeEasySplitVendor.syncVendorForHost('host_test_123');
    expect(result.success).toBe(true);
    expect(result.action).toBe('updated');
    expect(fetch).toHaveBeenCalledTimes(2);

    const secondCall = vi.mocked(fetch).mock.calls[1];
    expect(secondCall[0]).toBe(`https://sandbox.cashfree.com/pg/easy-split/vendors/${formatCashfreeVendorId('host_test_123')}`);
    expect(secondCall[1]?.method).toBe('PATCH');
  });

  it('queries existing vendor details via getVendorForHost', async () => {
    const result = await CashfreeEasySplitVendor.getVendorForHost('host_test_123');
    expect(result.synced).toBe(true);
    expect(result.vendor_id).toBe(formatCashfreeVendorId('host_test_123'));
    expect(result.vendor?.name).toBe('Wander Adventures Private Limited');
    expect(result.vendor?.bank?.ifsc).toBe('HDFC0000123');
  });

  it('returns clean not-synced response if vendor does not exist in Cashfree (404)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ message: 'Vendor not found' }),
    } as any)));

    const result = await CashfreeEasySplitVendor.getVendorForHost('host_test_123');
    expect(result.synced).toBe(false);
    expect(result.vendor).toBeNull();
    expect(result.suggested_vendor_id).toBe(formatCashfreeVendorId('host_test_123'));
  });
});
