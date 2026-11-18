import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';
import {
  verifyKeyOwnership,
  getSecureDocumentUrl,
} from '../src/utils/storage.js';
import { uploadMediaIfDataUrl } from '../src/modules/agency/agency-profile.service.js';

describe('[AUDIT-S07] Critical Documents / KYC Storage IDOR & Pre-signing Authorization', () => {
  const tenantA = {
    user_id: 'usr_tenant_a',
    email: 'tenant_a@example.com',
    host_id: 'host_tenant_a',
  };

  const tenantB = {
    user_id: 'usr_tenant_b',
    email: 'tenant_b@example.com',
    host_id: 'host_tenant_b',
  };

  const mockTenantAProfile = {
    host_id: tenantA.host_id,
    user_id: tenantA.user_id,
    status: 'draft',
    professional_type: 'TOUR_OPERATOR',
    legal_business_name: 'Tenant A Adventures',
    display_name: 'Tenant A Adventures',
    slug: 'tenant-a-adventures',
    draft_data: {},
    kyc: {
      kyc_id: 'kyc_tenant_a',
      host_id: tenantA.host_id,
      user_id: tenantA.user_id,
      pan_number: 'ABCDE1234F',
      pan_status: 'pending',
      pan_card_url: `https://cdn.mygrouptrip.in/kyc/${tenantA.user_id}/a1b2c3d4.jpg`,
      has_gstin: true,
      gst_number: '29ABCDE1234F1Z5',
      gst_doc_url: `https://cdn.mygrouptrip.in/kyc/${tenantA.user_id}/gst_cert.pdf`,
      has_business_doc: true,
      business_doc_url: `https://cdn.mygrouptrip.in/kyc/${tenantA.user_id}/biz_license.pdf`,
      verification_photo_url: `https://cdn.mygrouptrip.in/kyc/${tenantA.user_id}/office_photo.jpg`,
      verification_photos: [`https://cdn.mygrouptrip.in/kyc/${tenantA.user_id}/office_photo.jpg`],
    },
    user: {
      user_id: tenantA.user_id,
      name: 'Tenant A Owner',
      email: tenantA.email,
      picture: '',
      phone: '+919876543210',
      phone_verified_at: new Date(),
    },
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // --------------------------------------------------------------------------
  // 1. Unit: verifyKeyOwnership
  // --------------------------------------------------------------------------
  it('[S07-01] verifyKeyOwnership correctly distinguishes owned vs foreign keys', () => {
    // Direct matches with user_id
    expect(
      verifyKeyOwnership(`kyc/${tenantA.user_id}/photo.jpg`, [tenantA.user_id, tenantA.host_id])
    ).toBe(true);

    // Direct matches with host_id
    expect(
      verifyKeyOwnership(`agency-media/${tenantA.host_id}/banner.webp`, [tenantA.user_id, tenantA.host_id])
    ).toBe(true);

    // Foreign user_id key must be rejected
    expect(
      verifyKeyOwnership(`kyc/${tenantB.user_id}/secret.pdf`, [tenantA.user_id, tenantA.host_id])
    ).toBe(false);

    // Foreign host_id key must be rejected
    expect(
      verifyKeyOwnership(`agency-media/${tenantB.host_id}/confidential.jpg`, [tenantA.user_id, tenantA.host_id])
    ).toBe(false);

    // Edge cases: null, undefined, empty
    expect(verifyKeyOwnership(null, [tenantA.user_id])).toBe(false);
    expect(verifyKeyOwnership('', [tenantA.user_id])).toBe(false);
    expect(verifyKeyOwnership(`kyc/${tenantA.user_id}/photo.jpg`, [])).toBe(false);
    expect(verifyKeyOwnership(`kyc/${tenantA.user_id}/photo.jpg`, [null, undefined])).toBe(false);
  });

  // --------------------------------------------------------------------------
  // 2. Unit: getSecureDocumentUrl
  // --------------------------------------------------------------------------
  it('[S07-02] getSecureDocumentUrl throws Unauthorized error for foreign keys', async () => {
    const foreignKey = `kyc/${tenantB.user_id}/secret_pan.jpg`;

    await expect(
      getSecureDocumentUrl(foreignKey, [tenantA.user_id, tenantA.host_id])
    ).rejects.toThrow(/Unauthorized: You do not have permission to access this document/);
  });

  // --------------------------------------------------------------------------
  // 3. Service: uploadMediaIfDataUrl Blocks Foreign Storage Keys
  // --------------------------------------------------------------------------
  it('[S07-03] uploadMediaIfDataUrl rejects attempts to bind foreign private keys with 403', async () => {
    const foreignKey = `https://cdn.mygrouptrip.in/kyc/${tenantB.user_id}/victim_pan.jpg`;

    await expect(
      uploadMediaIfDataUrl('pancard', tenantA.user_id, foreignKey, tenantA.host_id)
    ).rejects.toThrow(/Cannot bind documents belonging to another account/);

    // Caller's own key is accepted without throwing and normalized to its plain
    // object key (permanent DB fields store keys, never signed/CDN URLs)
    const ownKey = `https://cdn.mygrouptrip.in/kyc/${tenantA.user_id}/my_pan.jpg`;
    const result = await uploadMediaIfDataUrl('pancard', tenantA.user_id, ownKey, tenantA.host_id);
    expect(result).toBe(`kyc/${tenantA.user_id}/my_pan.jpg`);
  });

  // --------------------------------------------------------------------------
  // 4. HTTP: PUT /api/agency/draft Blocks Foreign Document Key Injection
  // --------------------------------------------------------------------------
  it('[S07-04] PUT /api/agency/draft blocks injection of victim document URLs with 403', async () => {
    const app = await buildApp();
    const tokenA = signAccessToken(tenantA.user_id, tenantA.email);

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: tenantA.user_id,
      name: 'Tenant A',
      email: tenantA.email,
      role: 'host',
      account_status: 'ACTIVE',
      created_at: new Date(),
    } as any);

    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(mockTenantAProfile as any);

    // Attacker attempts to bind victim B's private KYC PAN document into their own draft
    const res = await app.inject({
      method: 'PUT',
      url: '/api/agency/draft',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        pan_card_url: `https://cdn.mygrouptrip.in/kyc/${tenantB.user_id}/secret_victim_pan.jpg`,
      },
    });

    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    const msg = body.detail || body.message || '';
    expect(msg).toMatch(/Cannot bind documents belonging to another account/);
  });

  // --------------------------------------------------------------------------
  // 5. Service: getMyAgencyProfile Suppresses Foreign Documents
  // --------------------------------------------------------------------------
  it('[S07-05] getMyAgencyProfile refuses to sign foreign keys maliciously stored in DB', async () => {
    const maliciousProfile = {
      ...mockTenantAProfile,
      kyc: {
        ...mockTenantAProfile.kyc,
        // Injected foreign key pointing to Victim B
        pan_card_url: `https://cdn.mygrouptrip.in/kyc/${tenantB.user_id}/victim_confidential.jpg`,
      },
    };

    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(maliciousProfile as any);

    const { AgencyProfileService } = await import('../src/modules/agency/agency-profile.service.js');
    const profile = await AgencyProfileService.getMyAgencyProfile(tenantA.user_id);

    // The foreign document was suppressed and cleared, NOT signed!
    expect((profile as any).kyc?.pan_card_url).toBeFalsy();
  });

  // --------------------------------------------------------------------------
  // 6. HTTP: GET /api/agency/documents/:docType Resolves Strictly from DB
  // --------------------------------------------------------------------------
  it('[S07-06] GET /api/agency/documents/pan resolves canonical document exclusively from DB', async () => {
    const app = await buildApp();
    const tokenA = signAccessToken(tenantA.user_id, tenantA.email);

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: tenantA.user_id,
      name: 'Tenant A',
      email: tenantA.email,
      role: 'host',
      account_status: 'ACTIVE',
      created_at: new Date(),
    } as any);

    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(mockTenantAProfile as any);

    const res = await app.inject({
      method: 'GET',
      url: '/api/agency/documents/pan',
      headers: { authorization: `Bearer ${tokenA}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.document_id).toBe('pan');
    // The raw object key must NOT be exposed to the client; the signed URL
    // must resolve from the DB-resolved canonical key (verifies DB-only
    // resolution while keeping the key server-side).
    expect(body.key).toBeUndefined();
    expect(body.url).toContain(`kyc/${tenantA.user_id}/a1b2c3d4.jpg`);
    expect(body.expires_in).toBe(900);
  });

  // --------------------------------------------------------------------------
  // 7. HTTP: Cross-Tenant Document ID Access Blocked
  // --------------------------------------------------------------------------
  it('[S07-07] GET /api/agency/documents/:docType returns 404 for non-existent or foreign document IDs', async () => {
    const app = await buildApp();
    const tokenA = signAccessToken(tenantA.user_id, tenantA.email);

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: tenantA.user_id,
      name: 'Tenant A',
      email: tenantA.email,
      role: 'host',
      account_status: 'ACTIVE',
      created_at: new Date(),
    } as any);

    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(mockTenantAProfile as any);
    vi.spyOn(prisma.hostDocument, 'findFirst').mockResolvedValue(null);

    // Tenant A attempts to access a document ID that does not belong to their agency
    const res = await app.inject({
      method: 'GET',
      url: '/api/agency/documents/doc_victim_foreign_999',
      headers: { authorization: `Bearer ${tokenA}` },
    });

    expect(res.statusCode).toBe(404);
  });

  // --------------------------------------------------------------------------
  // 8. HTTP: POST /api/agency/documents/presign Blocks Arbitrary Foreign Keys
  // --------------------------------------------------------------------------
  it('[S07-08] POST /api/agency/documents/presign rejects foreign R2 keys with 403', async () => {
    const app = await buildApp();
    const tokenA = signAccessToken(tenantA.user_id, tenantA.email);

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: tenantA.user_id,
      name: 'Tenant A',
      email: tenantA.email,
      role: 'host',
      account_status: 'ACTIVE',
      created_at: new Date(),
    } as any);

    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue({
      host_id: tenantA.host_id,
      user_id: tenantA.user_id,
    } as any);

    // Attempt to presign Victim B's private object directly
    const res = await app.inject({
      method: 'POST',
      url: '/api/agency/documents/presign',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        key: `kyc/${tenantB.user_id}/secret_passport.pdf`,
      },
    });

    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    const msg = body.detail || body.message || '';
    expect(msg).toMatch(/foreign document keys is forbidden/i);
  });

  // --------------------------------------------------------------------------
  // 9. HTTP: GET /api/agency/kyc Returns Only Tenant's Own Verified Docs
  // --------------------------------------------------------------------------
  it('[S07-09] GET /api/agency/kyc returns KYC information strictly for caller', async () => {
    const app = await buildApp();
    const tokenA = signAccessToken(tenantA.user_id, tenantA.email);

    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      user_id: tenantA.user_id,
      name: 'Tenant A',
      email: tenantA.email,
      role: 'host',
      account_status: 'ACTIVE',
      created_at: new Date(),
    } as any);

    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(mockTenantAProfile as any);

    const res = await app.inject({
      method: 'GET',
      url: '/api/agency/kyc',
      headers: { authorization: `Bearer ${tokenA}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.host_id).toBe(tenantA.host_id);
    expect(body.pan_number).toBe('ABCDE1234F');
    expect(body.pan_card_url).toBeDefined();
    expect(body.gst_number).toBe('29ABCDE1234F1Z5');
  });
});
