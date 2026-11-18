import { describe, it, expect, vi } from 'vitest';
import {
  UserRoleUpdateIn,
  HostReviewIn,
  EventPriceUpdateIn,
  SettingsUpdateIn,
} from '../src/modules/admin/admin.schema.js';
import { PlatformSettingsService } from '../src/modules/admin/admin.service.js';
import { requireAdminUser } from '../src/modules/admin/admin.middleware.js';
import * as repo from '../src/modules/admin/admin.repository.js';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Admin & Analytics Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[ADM-VAL-01] validates admin user roles, host review actions, and platform setting schemas', () => {
    // 1. UserRoleUpdateIn
    const validRole = UserRoleUpdateIn.parse({ role: 'admin' });
    expect(validRole.role).toBe('admin');
    expect(() => UserRoleUpdateIn.parse({ role: 'super_admin' })).toThrow();

    // 2. HostReviewIn
    const validReview = HostReviewIn.parse({
      action: 'approve',
    });
    expect(validReview.action).toBe('approve');

    // 3. SettingsUpdateIn
    const validSettings = SettingsUpdateIn.parse({
      settings: [
        { key: 'platform_commission_rate', value: '3.5', description: 'Default commission' },
      ],
    });
    expect(validSettings.settings).toHaveLength(1);
    expect(validSettings.settings[0].value).toBe('3.5');
  });

  // --------------------------------------------------------------------------
  // 2. Platform Settings Rules & Aggregation
  // --------------------------------------------------------------------------
  it('[ADM-SRV-01] parses and extracts platform rules with fallback defaults', async () => {
    const mockSettings = [
      { key: 'free_event_publish_fee', value: '0' },
      { key: 'paid_event_publish_fee', value: '499.0' },
      { key: 'paid_event_commission_percentage', value: '4.5' },
      { key: 'payment_enabled', value: 'true' },
      { key: 'razorpay_enabled', value: 'true' },
    ];

    const getSettingsSpy = vi.spyOn(repo, 'getPlatformSettings').mockResolvedValue(mockSettings as any);

    try {
      const rules = await PlatformSettingsService.getPlatformRules();
      expect(rules.free_event_publish_fee).toBe(0.0);
      expect(rules.paid_event_publish_fee).toBe(499.0);
      expect(rules.paid_event_commission_percentage).toBe(4.5);
      expect(rules.payment_enabled).toBe(true);
      expect(rules.razorpay_enabled).toBe(true);
    } finally {
      getSettingsSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 3. Admin RBAC Guard Middleware
  // --------------------------------------------------------------------------
  it('[ADM-SRV-02] enforces admin role access control in requireAdminUser', () => {
    // 1. Non-admin request throws 403
    const regularUserReq = {
      user: { user_id: 'usr_reg', role: 'user', name: 'Regular User' },
    } as any;

    expect(() => requireAdminUser(regularUserReq)).toThrow(/administrative access required/i);

    // 2. Admin request passes
    const adminUserReq = {
      user: { user_id: 'usr_adm', role: 'admin', name: 'Admin Boss' },
    } as any;

    const admin = requireAdminUser(adminUserReq);
    expect(admin.user_id).toBe('usr_adm');
    expect(admin.role).toBe('admin');
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[ADM-RTE-01] blocks unauthenticated and non-admin requests from admin control routes', async () => {
    const origUserFindUnique = prisma.user.findUnique;
    prisma.user.findUnique = (async ({ where }: any) => {
      if (where.user_id === 'usr_regular_1') {
        return {
          user_id: 'usr_regular_1',
          email: 'reg@example.com',
          name: 'Regular',
          role: 'user',
          status: 'ACTIVE',
        };
      }
      return null;
    }) as any;

    try {
      const app = await buildApp();

      // 1. GET /api/admin/dashboard without token -> 401
      const resUnauth = await app.inject({
        method: 'GET',
        url: '/api/admin/dashboard',
      });
      expect(resUnauth.statusCode).toBe(401);

      // 2. GET /api/admin/dashboard with regular user token -> 403
      const userToken = signAccessToken('usr_regular_1', 'reg@example.com');
      const resForbidden = await app.inject({
        method: 'GET',
        url: '/api/admin/dashboard',
        headers: {
          authorization: `Bearer ${userToken}`,
        },
      });
      expect(resForbidden.statusCode).toBe(403);
    } finally {
      prisma.user.findUnique = origUserFindUnique;
    }
  });

  // --------------------------------------------------------------------------
  // 5. Additional Admin Validation & Logic
  // --------------------------------------------------------------------------
  it('[ADM-VAL-02] validates event pricing update schema constraints', () => {
    const valid = EventPriceUpdateIn.parse({
      ticket_price: 2500,
      is_free: false,
    });
    expect(valid.ticket_price).toBe(2500);

    // Negative price rejected
    expect(() => EventPriceUpdateIn.parse({ ticket_price: -100 })).toThrow();
  });

  it('[ADM-SRV-03] updates platform setting key-value pairs via admin repository', async () => {
    const origUpsert = prisma.platformSetting.upsert;
    let upserted: any = null;
    prisma.platformSetting.upsert = (async ({ create }: any) => {
      upserted = create;
      return create;
    }) as any;

    try {
      await repo.upsertPlatformSetting('paid_event_commission_percentage', '6.0', 'Updated commission');
      expect(upserted.key).toBe('paid_event_commission_percentage');
      expect(upserted.value).toBe('6.0');
    } finally {
      prisma.platformSetting.upsert = origUpsert;
    }
  });
});

