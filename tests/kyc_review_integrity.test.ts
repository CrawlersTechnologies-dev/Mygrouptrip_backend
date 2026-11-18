import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { KycService } from '../src/modules/hosts/kyc.service.js';
import { AgencyProfileService } from '../src/modules/agency/agency-profile.service.js';
import { env } from '../src/config/env.js';
import { requiresOfficeAddress } from '../src/utils/kycValidation.js';

describe('KYC review integrity', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let admin = true;
  const original = { ...env };
  const profile = () => ({ host_id: 'kyc_host', user_id: 'kyc_owner', status: 'submitted', professional_type: 'TOUR_OPERATOR', user: { user_id: 'kyc_owner', name: 'Partner', email: 'partner@example.invalid' } });
  beforeEach(async () => {
    admin = true;
    Object.assign(env, { CASHFREE_CLIENT_ID: '', CASHFREE_CLIENT_SECRET: '' });
    vi.spyOn(prisma.user, 'findUnique').mockImplementation(async () => ({ user_id: 'kyc_actor', role: admin ? 'admin' : 'user', name: 'Reviewer', email: 'reviewer@example.invalid' }) as any);
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(profile() as any);
    vi.spyOn(prisma.hostProfile, 'update').mockImplementation(async ({ data }) => ({ ...profile(), ...data }) as any);
    vi.spyOn(prisma.hostDocument, 'updateMany').mockResolvedValue({ count: 1 });
    vi.spyOn(prisma.hostKyc, 'updateMany').mockResolvedValue({ count: 1 });
    vi.spyOn(prisma.hostBankAccount, 'updateMany').mockResolvedValue({ count: 1 });
    vi.spyOn(prisma.hostReviewHistory, 'create').mockResolvedValue({} as any);
    vi.spyOn(prisma.adminAuditLog, 'create').mockResolvedValue({} as any);
    vi.spyOn(prisma.businessMember, 'upsert').mockResolvedValue({} as any);
    app = await buildApp();
  });
  afterEach(async () => { await app.close(); vi.restoreAllMocks(); Object.assign(env, original); });
  const headers = () => ({ authorization: `Bearer ${signAccessToken('kyc_actor', 'reviewer@example.invalid')}` });
  const review = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: headers(), payload });

  it.each(['/api/admin/agencies/kyc_host/review', '/api/admin/hosts/kyc_host/review'])('approves an application without fabricating bank verification: %s', async url => {
    expect((await review(url, { action: 'approve' })).statusCode).toBe(200);
    expect(prisma.hostBankAccount.updateMany).not.toHaveBeenCalled();
    expect(prisma.hostReviewHistory.create).toHaveBeenCalledOnce();
  });
  it.each(['/api/admin/agencies/kyc_host/review', '/api/admin/hosts/kyc_host/review'])('rejects unknown actions and empty correction reasons: %s', async url => {
    expect((await review(url, { action: 'invented' })).statusCode).toBe(400);
    expect((await review(url, { action: 'request_changes', rejection_reason: ' ' })).statusCode).toBe(400);
    expect(prisma.hostProfile.update).not.toHaveBeenCalled();
  });
  it('rejects manual bank verification before any mutation', async () => {
    expect((await review('/api/admin/agencies/kyc_host/bank/review', { action: 'verify', account_id: 'bank1' })).statusCode).toBe(409);
    expect(prisma.hostBankAccount.updateMany).not.toHaveBeenCalled();
  });
  it('requires a reason to reject a bank', async () => {
    expect((await review('/api/admin/agencies/kyc_host/bank/review', { action: 'reject' })).statusCode).toBe(400);
    expect(prisma.hostBankAccount.updateMany).not.toHaveBeenCalled();
  });
  it('rejects non-admin review access', async () => {
    admin = false;
    expect((await review('/api/admin/agencies/kyc_host/review', { action: 'approve' })).statusCode).toBe(403);
    expect(prisma.hostProfile.update).not.toHaveBeenCalled();
  });
  it.each(['suspended', 'blocked'])('does not reopen %s accounts through draft or submission', async status => {
    vi.mocked(prisma.hostProfile.findFirst).mockResolvedValue({ ...profile(), status } as any);
    await expect(AgencyProfileService.saveAgencyDraft('kyc_owner', {})).rejects.toMatchObject({ statusCode: 403 });
    await expect(AgencyProfileService.submitAgencyApplication('kyc_owner', { display_name: 'Partner', legal_business_name: 'Partner Legal', city: 'Test', pan_number: 'ABCDE1234F', pan_card_url: 'kyc/kyc_owner/pan.jpg' })).rejects.toMatchObject({ statusCode: 403 });
    expect(prisma.hostProfile.update).not.toHaveBeenCalled();
  });
  it('cannot replace an approved PAN while preserving approval', async () => {
    vi.mocked(prisma.hostProfile.findFirst).mockResolvedValue({ ...profile(), status: 'APPROVED', draft_data: { pan_number: 'ABCDE1234F' } } as any);
    vi.spyOn(prisma.hostProfile, 'upsert');
    await expect(KycService.verifyPan('ABCPV1234D', 'kyc_owner')).rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.hostProfile.upsert).not.toHaveBeenCalled();
  });
  it('rejects a GSTIN belonging to another PAN before any persistence', async () => {
    await expect(AgencyProfileService.submitAgencyApplication('kyc_owner', { display_name: 'Partner', legal_business_name: 'Partner Legal', city: 'Test', pan_number: 'ABCDE1234F', pan_card_url: 'kyc/kyc_owner/pan.jpg', has_gstin: true, gst_number: '29AAICP2912R1ZR' })).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.hostProfile.findFirst).not.toHaveBeenCalled();
  });
  it.each(['LLP', 'Partnership', 'Private Limited', 'Public Limited', 'One Person Company', 'HUF', 'Other'])('requires office address for %s', async business_type => {
    await expect(AgencyProfileService.submitAgencyApplication('kyc_owner', { display_name: 'Partner', legal_business_name: 'Partner Legal', city: 'Test', pan_number: 'ABCDE1234F', pan_card_url: 'kyc/kyc_owner/pan.jpg', business_type, office_address: '  ' })).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.hostProfile.update).not.toHaveBeenCalled();
  });
  it.each(['Sole Proprietorship', 'sole_proprietorship', 'proprietorship', 'sole-proprietor'])('allows optional office address for %s', business_type => {
    expect(requiresOfficeAddress(business_type)).toBe(false);
  });
  it('cannot omit an existing LLP business type to bypass the address requirement', async () => {
    vi.mocked(prisma.hostProfile.findFirst).mockResolvedValue({ ...profile(), business_type: 'LLP' } as any);
    await expect(AgencyProfileService.submitAgencyApplication('kyc_owner', { display_name: 'Partner', legal_business_name: 'Partner Legal', city: 'Test', pan_number: 'ABCDE1234F', pan_card_url: 'kyc/kyc_owner/pan.jpg' })).rejects.toMatchObject({ statusCode: 400 });
  });
  it.each([false, true])('derives mobile verification from stored account proof: %s', async verified => {
    vi.mocked(prisma.hostProfile.findFirst).mockResolvedValue({ ...profile(), contact_phone: '+919999999999', bank_accounts: [], user: { ...profile().user, phone: '+919999999999', phone_verified_at: verified ? new Date() : null } } as any);
    expect((await AgencyProfileService.getMyAgencyProfile('kyc_owner')).mobile_verified).toBe(verified);
  });
  it('includes legacy hosts without a professional type and case-insensitive status in the review queue', async () => {
    vi.spyOn(prisma.hostProfile, 'findMany').mockResolvedValue([]);
    expect((await app.inject({ method: 'GET', url: '/api/admin/hosts?status=APPROVED', headers: headers() })).statusCode).toBe(200);
    expect(prisma.hostProfile.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ OR: expect.arrayContaining([{ professional_type: null }]), status: { equals: 'APPROVED', mode: 'insensitive' } }) }));
  });
});
