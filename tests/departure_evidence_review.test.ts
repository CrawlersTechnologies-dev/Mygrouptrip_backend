import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { DepartureEvidenceService } from '../src/modules/agency/departure-evidence.service.js';
import { BusinessTeamService } from '../src/modules/business/business-team.service.js';

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.restoreAllMocks());

it('checks the departure business permission before exposing partner evidence', async () => {
  vi.spyOn(prisma.departure, 'findUnique').mockResolvedValue({ tour: { host_id: 'host1' } } as any);
  const access = vi.spyOn(BusinessTeamService, 'assertPermission').mockRejectedValue(new Error('Forbidden'));
  await expect(DepartureEvidenceService.access('dep1', 'foreign-user')).rejects.toThrow(/Forbidden/);
  expect(access).toHaveBeenCalledWith('host1', 'foreign-user', 'DEPARTURE_OPERATE');
});

function reviewFixture(dispatched = false) {
  const evidence = { evidence_id: 'e1', departure_id: 'dep1', host_id: 'host1', revision: 1, photos: ['owned1'], manifest_url: 'private-manifest', status: 'PENDING' };
  const tx = { $queryRaw: vi.fn(), departureEvidence: { findUnique: vi.fn(async () => evidence), update: vi.fn(async ({ data }: any) => ({ ...evidence, ...data })) },
    departure: { findUniqueOrThrow: vi.fn(async () => ({ status: 'COMPLETED', completed_at: new Date('2020-01-02'), end_date: new Date('2020-01-01') })) },
    departureEvidenceAsset: { count: vi.fn(async () => 1) }, departurePayoutPlan: { findUnique: vi.fn(async () => ({ stages: dispatched ? [{ stage: 'STAGE_2_POST_DEPARTURE', dispatched_at: new Date() }] : [] })) }, adminAuditLog: { create: vi.fn() } };
  vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(tx)) as any); return tx;
}
it('approves only the reviewed revision and writes the decision audit', async () => {
  const tx = reviewFixture();
  const result = await DepartureEvidenceService.review('dep1', { revision: 1, approved: true, reason: 'Photos and manifest checked' }, 'admin1');
  expect(result.status).toBe('APPROVED'); expect(result.revision).toBe(2);
  expect(tx.adminAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ admin_id: 'admin1', action: 'REVIEW_DEPARTURE_EVIDENCE' }) }));
});
it('rejects a stale evidence review without changing approval', async () => {
  const tx = reviewFixture();
  await expect(DepartureEvidenceService.review('dep1', { revision: 0, approved: true, reason: 'Outdated review' }, 'admin1')).rejects.toThrow(/changed/);
  expect(tx.departureEvidence.update).not.toHaveBeenCalled();
});
it('locks evidence after the final payout has been submitted', async () => {
  const tx = reviewFixture(true);
  await expect(DepartureEvidenceService.review('dep1', { revision: 1, approved: false, reason: 'Late rejection' }, 'admin1')).rejects.toThrow(/already submitted/);
  expect(tx.departureEvidence.update).not.toHaveBeenCalled();
});
