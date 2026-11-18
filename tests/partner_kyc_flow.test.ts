import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Partner Onboarding Two-Step KYC & Admin Review Integration Flow', () => {
  let app: any;

  beforeEach(async () => {
    app = await buildApp();
  });

  const partnerUserId = 'usr_partner_kyc_test';
  const adminUserId = 'usr_admin_kyc_test';
  const partnerToken = signAccessToken(partnerUserId, 'partner@wanderlust.in');
  const adminToken = signAccessToken(adminUserId, 'admin@mygrouptrip.in');

  // Exact payload submitted by PartnerOnboarding.tsx
  const exactPartnerUiPayload = {
    display_name: 'WanderLust Expeditions',
    legal_business_name: 'WanderLust Travel Pvt Ltd',
    business_type: 'Sole Proprietorship',
    office_address: 'Suite 4, Test Road, Bengaluru 560001',
    city: 'Bangalore',
    state: 'Karnataka',
    country: 'India',
    pan_number: 'ABCDE1234F',
    pan_card_url: `https://storage.mygrouptrip.in/kyc/${partnerUserId}/pancard_test.jpg`,
    has_gstin: false,
    has_business_doc: false,
  };

  // --------------------------------------------------------------------------
  // 1. SUBMISSION OF EXACT PARTNER UI PAYLOAD
  // --------------------------------------------------------------------------
  it.each(['draft', 'rejected'])('[KYC-SUBMIT-01] submits the partner payload from %s and returns it to SUBMITTED review', async initialStatus => {
    const mockHostId = 'host_wanderlust_1';
    let hostProfileRecord: any = {
      host_id: mockHostId,
      user_id: partnerUserId,
      display_name: exactPartnerUiPayload.display_name,
      legal_business_name: exactPartnerUiPayload.legal_business_name,
      city: exactPartnerUiPayload.city,
      state: exactPartnerUiPayload.state,
      country: exactPartnerUiPayload.country,
      professional_type: 'TOUR_OPERATOR',
      status: initialStatus,
      user: {
        user_id: partnerUserId,
        name: 'Partner Founder',
        email: 'partner@wanderlust.in',
        phone: '+919876543210',
        phone_verified_at: new Date(),
      },
    };

    const origUserFindUnique = prisma.user.findUnique;
    const origUserUpdate = prisma.user.update;
    const origHostFindFirst = prisma.hostProfile.findFirst;
    const origHostUpdate = prisma.hostProfile.update;
    const origHostCreate = prisma.hostProfile.create;
    const origKycUpsert = prisma.hostKyc.upsert;
    const origKycUpdateMany = prisma.hostKyc.updateMany;
    const origKycFindUnique = prisma.hostKyc.findUnique;
    const origDocFindFirst = prisma.hostDocument.findFirst;
    const origDocUpdate = prisma.hostDocument.update;
    const origDocCreate = prisma.hostDocument.create;
    const origReviewCreate = prisma.hostReviewHistory.create;

    prisma.user.findUnique = (async ({ where }: any) => {
      if (where.user_id === partnerUserId) {
        return {
          user_id: partnerUserId,
          email: 'partner@wanderlust.in',
          name: 'Partner Founder',
          role: 'user',
          status: 'ACTIVE',
          phone: '+919876543210',
          phone_verified_at: new Date(),
        };
      }
      return null;
    }) as any;

    prisma.user.update = (async () => ({ role: 'host' })) as any;

    prisma.hostProfile.findFirst = (async ({ where }: any) => {
      if (where?.user_id === partnerUserId) {
        return hostProfileRecord;
      }
      return null;
    }) as any;

    prisma.hostProfile.update = (async ({ data }: any) => {
      hostProfileRecord = { ...hostProfileRecord, ...data };
      return hostProfileRecord;
    }) as any;

    prisma.hostProfile.create = (async ({ data }: any) => {
      hostProfileRecord = { host_id: mockHostId, ...data };
      return hostProfileRecord;
    }) as any;

    prisma.hostKyc.upsert = (async () => ({})) as any;
    prisma.hostKyc.updateMany = (async () => ({})) as any;
    prisma.hostKyc.findUnique = (async () => ({
      host_id: mockHostId,
      pan_status: 'submitted',
    })) as any;
    prisma.hostDocument.findFirst = (async () => null) as any;
    prisma.hostDocument.update = (async () => ({})) as any;
    prisma.hostDocument.create = (async ({ data }: any) => ({ id: 'doc_1', ...data })) as any;
    prisma.hostReviewHistory.create = (async () => ({})) as any;

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/agency/submit',
        headers: {
          authorization: `Bearer ${partnerToken}`,
        },
        payload: exactPartnerUiPayload,
      });

      expect(response.statusCode).toBe(200);
      const data = JSON.parse(response.body);

      // Must transition to SUBMITTED
      expect(data.status).toBe('SUBMITTED');
      expect(data.display_name).toBe('WanderLust Expeditions');
      expect(data.legal_business_name).toBe('WanderLust Travel Pvt Ltd');
      expect(data.city).toBe('Bangalore');
      expect(data.country).toBe('India');
      expect(hostProfileRecord.status).toBe('submitted');
      expect(hostProfileRecord.draft_data.office_address).toBe(exactPartnerUiPayload.office_address);
    } finally {
      prisma.user.findUnique = origUserFindUnique;
      prisma.user.update = origUserUpdate;
      prisma.hostProfile.findFirst = origHostFindFirst;
      prisma.hostProfile.update = origHostUpdate;
      prisma.hostProfile.create = origHostCreate;
      prisma.hostKyc.upsert = origKycUpsert;
      prisma.hostKyc.updateMany = origKycUpdateMany;
      prisma.hostKyc.findUnique = origKycFindUnique;
      prisma.hostDocument.findFirst = origDocFindFirst;
      prisma.hostDocument.update = origDocUpdate;
      prisma.hostDocument.create = origDocCreate;
      prisma.hostReviewHistory.create = origReviewCreate;
    }
  });

  // --------------------------------------------------------------------------
  // 2. ADMIN REVIEW & APPROVAL
  // --------------------------------------------------------------------------
  it('[KYC-ADMIN-02] Admin successfully approves submitted partner application and updates status to approved', async () => {
    const mockHostId = 'host_wanderlust_approve';
    let hostProfileRecord: any = {
      host_id: mockHostId,
      user_id: partnerUserId,
      display_name: exactPartnerUiPayload.display_name,
      legal_business_name: exactPartnerUiPayload.legal_business_name,
      professional_type: 'TOUR_OPERATOR',
      status: 'submitted',
      user: {
        user_id: partnerUserId,
        name: 'Partner Founder',
        email: 'partner@wanderlust.in',
      },
    };

    const origUserFindUnique = prisma.user.findUnique;
    const origHostFindFirst = prisma.hostProfile.findFirst;
    const origHostUpdate = prisma.hostProfile.update;
    const origDocUpdateMany = prisma.hostDocument.updateMany;
    const origKycUpdateMany = prisma.hostKyc.updateMany;
    const origBankUpdateMany = prisma.hostBankAccount.updateMany;
    const origReviewCreate = prisma.hostReviewHistory.create;
    const origAuditCreate = prisma.adminAuditLog.create;

    prisma.user.findUnique = (async ({ where }: any) => {
      if (where.user_id === adminUserId) {
        return {
          user_id: adminUserId,
          email: 'admin@mygrouptrip.in',
          name: 'Chief Compliance Admin',
          role: 'admin',
          status: 'ACTIVE',
        };
      }
      return null;
    }) as any;

    prisma.hostProfile.findFirst = (async () => hostProfileRecord) as any;
    prisma.hostProfile.update = (async ({ data }: any) => {
      hostProfileRecord = { ...hostProfileRecord, ...data };
      return hostProfileRecord;
    }) as any;

    prisma.hostDocument.updateMany = (async () => ({})) as any;
    prisma.hostBankAccount.updateMany = (async () => ({})) as any;
    prisma.hostKyc.updateMany = (async () => ({})) as any;
    prisma.hostReviewHistory.create = (async () => ({})) as any;
    prisma.adminAuditLog.create = (async () => ({})) as any;

    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/admin/agencies/${mockHostId}/review`,
        headers: {
          authorization: `Bearer ${adminToken}`,
        },
        payload: {
          action: 'approve',
        },
      });

      expect(response.statusCode).toBe(200);
      const data = JSON.parse(response.body);
      expect(data.ok).toBe(true);
      expect(data.status).toBe('approved');
      expect(hostProfileRecord.status).toBe('approved');
      expect(hostProfileRecord.approved_at).toBeDefined();
    } finally {
      prisma.user.findUnique = origUserFindUnique;
      prisma.hostProfile.findFirst = origHostFindFirst;
      prisma.hostProfile.update = origHostUpdate;
      prisma.hostDocument.updateMany = origDocUpdateMany;
      prisma.hostKyc.updateMany = origKycUpdateMany;
      prisma.hostBankAccount.updateMany = origBankUpdateMany;
      prisma.hostReviewHistory.create = origReviewCreate;
      prisma.adminAuditLog.create = origAuditCreate;
    }
  });

  // --------------------------------------------------------------------------
  // 3. ADMIN REVIEW & REJECTION WITH REASON
  // --------------------------------------------------------------------------
  it('[KYC-ADMIN-03] Admin rejects application with reason and updates status to rejected', async () => {
    const mockHostId = 'host_wanderlust_reject';
    let hostProfileRecord: any = {
      host_id: mockHostId,
      user_id: partnerUserId,
      display_name: exactPartnerUiPayload.display_name,
      legal_business_name: exactPartnerUiPayload.legal_business_name,
      professional_type: 'TOUR_OPERATOR',
      status: 'submitted',
      user: {
        user_id: partnerUserId,
        name: 'Partner Founder',
        email: 'partner@wanderlust.in',
      },
    };

    const origUserFindUnique = prisma.user.findUnique;
    const origHostFindFirst = prisma.hostProfile.findFirst;
    const origHostUpdate = prisma.hostProfile.update;
    const origDocUpdateMany = prisma.hostDocument.updateMany;
    const origKycUpdateMany = prisma.hostKyc.updateMany;
    const origReviewCreate = prisma.hostReviewHistory.create;
    const origAuditCreate = prisma.adminAuditLog.create;

    prisma.user.findUnique = (async ({ where }: any) => {
      if (where.user_id === adminUserId) {
        return {
          user_id: adminUserId,
          email: 'admin@mygrouptrip.in',
          name: 'Chief Compliance Admin',
          role: 'admin',
          status: 'ACTIVE',
        };
      }
      return null;
    }) as any;

    prisma.hostProfile.findFirst = (async () => hostProfileRecord) as any;
    prisma.hostProfile.update = (async ({ data }: any) => {
      hostProfileRecord = { ...hostProfileRecord, ...data };
      return hostProfileRecord;
    }) as any;

    prisma.hostDocument.updateMany = (async () => ({})) as any;
    prisma.hostKyc.updateMany = (async () => ({})) as any;
    prisma.hostReviewHistory.create = (async () => ({})) as any;
    prisma.adminAuditLog.create = (async () => ({})) as any;

    try {
      // 1. Rejection without reason is blocked
      const failedRes = await app.inject({
        method: 'POST',
        url: `/api/admin/agencies/${mockHostId}/review`,
        headers: {
          authorization: `Bearer ${adminToken}`,
        },
        payload: {
          action: 'reject',
          rejection_reason: '',
        },
      });
      expect(failedRes.statusCode).toBe(400);

      // 2. Rejection with reason succeeds
      const successRes = await app.inject({
        method: 'POST',
        url: `/api/admin/agencies/${mockHostId}/review`,
        headers: {
          authorization: `Bearer ${adminToken}`,
        },
        payload: {
          action: 'reject',
          rejection_reason: 'PAN card document is blurry and unreadable. Please upload a clear photo.',
        },
      });

      expect(successRes.statusCode).toBe(200);
      const data = JSON.parse(successRes.body);
      expect(data.ok).toBe(true);
      expect(data.status).toBe('rejected');
      expect(hostProfileRecord.status).toBe('rejected');
      expect(hostProfileRecord.rejection_reason).toContain('blurry and unreadable');
    } finally {
      prisma.user.findUnique = origUserFindUnique;
      prisma.hostProfile.findFirst = origHostFindFirst;
      prisma.hostProfile.update = origHostUpdate;
      prisma.hostDocument.updateMany = origDocUpdateMany;
      prisma.hostKyc.updateMany = origKycUpdateMany;
      prisma.hostReviewHistory.create = origReviewCreate;
      prisma.adminAuditLog.create = origAuditCreate;
    }
  });

  // --------------------------------------------------------------------------
  // 4. KYC STRICTNESS: MISSING MANDATORY FIELDS ARE BLOCKED
  // --------------------------------------------------------------------------
  it('[KYC-VAL-04] preserves strict KYC validation: rejects missing legal name, city, PAN, or PAN card', async () => {
    const origUserFindUnique = prisma.user.findUnique;
    prisma.user.findUnique = (async () => ({
      user_id: partnerUserId,
      role: 'user',
      status: 'ACTIVE',
    })) as any;

    try {
      // 1. Missing display_name
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/agency/submit',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { ...exactPartnerUiPayload, display_name: '' },
      });
      expect(res1.statusCode).toBe(400);

      // 2. Missing legal_business_name
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/agency/submit',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { ...exactPartnerUiPayload, legal_business_name: '' },
      });
      expect(res2.statusCode).toBe(400);

      // 3. Missing city
      const res3 = await app.inject({
        method: 'POST',
        url: '/api/agency/submit',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { ...exactPartnerUiPayload, city: '' },
      });
      expect(res3.statusCode).toBe(400);

      // 4. Missing PAN number
      const res4 = await app.inject({
        method: 'POST',
        url: '/api/agency/submit',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { ...exactPartnerUiPayload, pan_number: '' },
      });
      expect(res4.statusCode).toBe(400);

      // 5. Invalid PAN number length
      const res5 = await app.inject({
        method: 'POST',
        url: '/api/agency/submit',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { ...exactPartnerUiPayload, pan_number: 'SHORT1' },
      });
      expect(res5.statusCode).toBe(400);

      // 6. Missing PAN card document upload
      const res6 = await app.inject({
        method: 'POST',
        url: '/api/agency/submit',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { ...exactPartnerUiPayload, pan_card_url: '' },
      });
      expect(res6.statusCode).toBe(400);

      // 7. GSTIN checked but empty gst_number
      const res7 = await app.inject({
        method: 'POST',
        url: '/api/agency/submit',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: { ...exactPartnerUiPayload, has_gstin: true, gst_number: '' },
      });
      expect(res7.statusCode).toBe(400);
    } finally {
      prisma.user.findUnique = origUserFindUnique;
    }
  });
});
