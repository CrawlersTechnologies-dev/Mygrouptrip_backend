import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AgencyAvailabilityService } from '../src/modules/agency/agency-availability.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('AgencyAvailabilityService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Username validation and availability', () => {
    it('normalizes username by stripping leading @, trimming, and lowercasing', () => {
      expect(AgencyAvailabilityService.normalizeUsername('  @KuppamHolidays  ')).toBe('kuppamholidays');
      expect(AgencyAvailabilityService.normalizeUsername('@@@Wanderlust_123')).toBe('wanderlust_123');
    });

    it('rejects empty username', async () => {
      const res = await AgencyAvailabilityService.checkUsername('');
      expect(res.available).toBe(false);
      expect(res.reason).toBe('USERNAME_EMPTY');
    });

    it('rejects username that is too short (< 3 characters)', async () => {
      const res = await AgencyAvailabilityService.checkUsername('ab');
      expect(res.available).toBe(false);
      expect(res.reason).toBe('USERNAME_INVALID');
    });

    it('rejects username that is too long (> 30 characters)', async () => {
      const res = await AgencyAvailabilityService.checkUsername('a'.repeat(31));
      expect(res.available).toBe(false);
      expect(res.reason).toBe('USERNAME_INVALID');
    });

    it('rejects invalid characters (spaces, special punctuation)', async () => {
      const res1 = await AgencyAvailabilityService.checkUsername('kuppam holidays');
      expect(res1.available).toBe(false);
      expect(res1.reason).toBe('USERNAME_INVALID');

      const res2 = await AgencyAvailabilityService.checkUsername('kuppam$holidays!');
      expect(res2.available).toBe(false);
      expect(res2.reason).toBe('USERNAME_INVALID');
    });

    it('rejects reserved system handles', async () => {
      const res = await AgencyAvailabilityService.checkUsername('@admin');
      expect(res.available).toBe(false);
      expect(res.reason).toBe('USERNAME_RESERVED');
      expect(res.message).toBe("This username isn't available. Try another username.");

      const resSupport = await AgencyAvailabilityService.checkUsername('support');
      expect(resSupport.available).toBe(false);
      expect(resSupport.reason).toBe('USERNAME_RESERVED');
    });

    it('rejects existing username (database collision)', async () => {
      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValueOnce({
        host_id: 'host-123',
      } as any);

      const res = await AgencyAvailabilityService.checkUsername('existing_operator');
      expect(res.available).toBe(false);
      expect(res.reason).toBe('USERNAME_TAKEN');
      expect(res.message).toBe("This username isn't available. Try another username.");
    });

    it('allows available username', async () => {
      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValueOnce(null);

      const res = await AgencyAvailabilityService.checkUsername('@kuppamholidays');
      expect(res.available).toBe(true);
      expect(res.username).toBe('kuppamholidays');
      expect(res.message).toBe('@kuppamholidays is available!');
    });

    it('allows the same user to keep their current username (excludeHostId)', async () => {
      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValueOnce(null);

      const res = await AgencyAvailabilityService.checkUsername('kuppamholidays', 'my-host-id');
      expect(res.available).toBe(true);
    });
  });

  describe('Brand name duplicate detection', () => {
    it('normalizes brand name by trimming and collapsing repeated spaces', () => {
      expect(AgencyAvailabilityService.normalizeBrandName('  Kuppam    Holidays  ')).toBe('kuppam holidays');
    });

    it('allows new brand name when no duplicates exist', async () => {
      vi.spyOn(prisma.hostProfile, 'findMany').mockResolvedValueOnce([
        { host_id: 'h1', display_name: 'WanderOn Expeditions' },
      ] as any);

      const res = await AgencyAvailabilityService.checkBrandName('Kuppam Holidays');
      expect(res.available).toBe(true);
      expect(res.isDuplicate).toBe(false);
    });

    it('detects exact duplicate brand name', async () => {
      vi.spyOn(prisma.hostProfile, 'findMany').mockResolvedValueOnce([
        { host_id: 'h1', display_name: 'Kuppam Holidays' },
      ] as any);

      const res = await AgencyAvailabilityService.checkBrandName('Kuppam Holidays');
      expect(res.available).toBe(false);
      expect(res.isDuplicate).toBe(true);
      expect(res.reason).toBe('BRAND_DUPLICATE');
      expect(res.message).toBe(
        'This brand name is already registered on MyGroupTrip. If this is your business, sign in to the existing partner account or contact MyGroupTrip support for access.'
      );
    });

    it('detects case-only duplicate brand name', async () => {
      vi.spyOn(prisma.hostProfile, 'findMany').mockResolvedValueOnce([
        { host_id: 'h1', display_name: 'kuppam holidays' },
      ] as any);

      const res = await AgencyAvailabilityService.checkBrandName('KUPPAM HOLIDAYS');
      expect(res.available).toBe(false);
      expect(res.isDuplicate).toBe(true);
      expect(res.reason).toBe('BRAND_DUPLICATE');
    });

    it('detects duplicate with leading/trailing or repeated spaces', async () => {
      vi.spyOn(prisma.hostProfile, 'findMany').mockResolvedValueOnce([
        { host_id: 'h1', display_name: 'Kuppam Holidays' },
      ] as any);

      const res = await AgencyAvailabilityService.checkBrandName('   Kuppam     Holidays   ');
      expect(res.available).toBe(false);
      expect(res.isDuplicate).toBe(true);
    });

    it('detects duplicate against pending onboarding partners as well', async () => {
      // Prisma query matches all records with non-empty display_name regardless of status
      vi.spyOn(prisma.hostProfile, 'findMany').mockResolvedValueOnce([
        { host_id: 'pending-host', display_name: 'Himalayan Trekkers' },
      ] as any);

      const res = await AgencyAvailabilityService.checkBrandName('Himalayan Trekkers');
      expect(res.available).toBe(false);
      expect(res.isDuplicate).toBe(true);
    });

    it('allows similar but non-identical brand names in V1', async () => {
      vi.spyOn(prisma.hostProfile, 'findMany').mockResolvedValueOnce([
        { host_id: 'h1', display_name: 'Kuppam Holidays' },
      ] as any);

      // "Kuppam Holiday" or "Kuppam Holidays Club" is non-identical and permitted in V1
      const res = await AgencyAvailabilityService.checkBrandName('Kuppam Holidays Club');
      expect(res.available).toBe(true);
      expect(res.isDuplicate).toBe(false);
    });
  });

  describe('Independence of Username and Brand Name', () => {
    it('allows completely different username and brand name', async () => {
      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValueOnce(null);
      vi.spyOn(prisma.hostProfile, 'findMany').mockResolvedValueOnce([]);

      const userRes = await AgencyAvailabilityService.checkUsername('@khtravels');
      const brandRes = await AgencyAvailabilityService.checkBrandName('Kuppam Holidays');

      expect(userRes.available).toBe(true);
      expect(userRes.username).toBe('khtravels');

      expect(brandRes.available).toBe(true);
      expect(brandRes.brandName).toBe('Kuppam Holidays');
      expect(brandRes.brandName).not.toBe(userRes.username);
    });
  });
});
