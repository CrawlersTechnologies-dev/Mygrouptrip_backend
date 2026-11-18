import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { redisManager } from '../src/utils/redisManager.js';
import { BusinessTeamService } from '../src/modules/business/business-team.service.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { httpError } from '../src/utils/httpError.js';

afterEach(() => vi.restoreAllMocks());
describe('passenger manifest authorization before cache', () => {
 beforeEach(() => {
  vi.spyOn(BusinessTeamService, 'resolveUserBusiness').mockImplementation(async user => {
   if(user === 'traveler') throw httpError(404, 'No business profile');
   return { host_id: user === 'foreign' ? 'agency-b' : 'agency-a' } as any;
  });
  vi.spyOn(BusinessTeamService, 'verifyBusinessOperator').mockImplementation(async (id,user) => {
   if(user === 'revoked') throw httpError(403, 'Access revoked');
   return { host_id: id, user_id: user } as any;
  });
  vi.spyOn(prisma.paymentOrder, 'findMany').mockResolvedValue([]);
  vi.spyOn(prisma.user, 'findMany').mockResolvedValue([]);
  vi.spyOn(prisma.trip, 'findMany').mockResolvedValue([]);
  vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(null);
  vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue(null);
  vi.spyOn(prisma.tour, 'findUnique').mockResolvedValue({ tour_id: 'tour-a' } as any);
  vi.spyOn(prisma.tour, 'findMany').mockImplementation(async args => {
   // Deliberately model the vulnerable query too: replacing OR without host_id would leak.
   return (args?.where as any)?.host_id === 'agency-b' ? [] : [{ tour_id: 'tour-a', title: 'Private tour', departures: [] }] as any;
  });
  vi.spyOn(redisManager, 'get').mockResolvedValue(JSON.stringify({ manifest: [{ passenger_email: 'private@example.invalid' }] }));
 });
 it.each(['tour-a', 'departure-a'])('blocks another agency requesting %s even with a warm cache', async id => {
  await expect(AgencyBookingService.getPassengerManifest('foreign', id)).rejects.toMatchObject({ statusCode: 403 });
  expect(redisManager.get).not.toHaveBeenCalled();
 });
 it.each(['traveler', 'revoked'])('blocks %s before accessing cached passenger data', async user => {
  await expect(AgencyBookingService.getPassengerManifest(user, 'departure-a')).rejects.toThrow();
  expect(redisManager.get).not.toHaveBeenCalled();
 });
 it('blocks anonymous access before resolving a business', async () => {
  await expect(AgencyBookingService.getPassengerManifest('', 'departure-a')).rejects.toMatchObject({ statusCode: 401 });
  expect(BusinessTeamService.resolveUserBusiness).not.toHaveBeenCalled();
 });
 it('requires booking-view permission and scopes tour and departure selectors for an authorized owner', async () => {
  const result = await AgencyBookingService.getPassengerManifest('owner', 'tour-a');
  expect(result.manifest).toHaveLength(0);
  expect(BusinessTeamService.verifyBusinessOperator).toHaveBeenCalledWith('agency-a', 'owner', 'BOOKING_VIEW');
  expect(prisma.tour.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ host_id: 'agency-a', OR: [{ tour_id: 'tour-a' }, { departures: { some: { departure_id: 'tour-a' } } }] }), select: expect.objectContaining({ departures: expect.objectContaining({ where: { OR: [{ departure_id: 'tour-a' }, { tour_id: 'tour-a' }] } }) }) }));
  expect(redisManager.get).toHaveBeenCalledWith('cache:agency:manifest:v4:agency-a:tour-a');
 });
 it('does not let a stale cache bypass a trip moved to another agency', async () => {
  vi.mocked(prisma.tour.findMany).mockResolvedValue([]);
  await expect(AgencyBookingService.getPassengerManifest('owner', 'tour-a')).rejects.toMatchObject({ statusCode: 403 });
  expect(redisManager.get).not.toHaveBeenCalled();
 });
});
