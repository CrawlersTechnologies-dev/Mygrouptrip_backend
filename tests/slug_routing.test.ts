import { describe, it, expect, vi, beforeEach } from 'vitest';
import { normalizeSlug } from '../src/utils/slug.js';
import { ToursService } from '../src/modules/tours/tours.service.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('P1 — External/Shared Slug Normalization & Parity (Regression)', () => {
  describe('normalizeSlug unit helper tests', () => {
    it('1. handles normal slug correctly', () => {
      expect(normalizeSlug('bangalore-to-kerala')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('manali-leh-roadtrip')).toBe('manali-leh-roadtrip');
    });

    it('2. handles spaces, tabs, pluses, and whitespace padding', () => {
      expect(normalizeSlug('bangalore to kerala')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('   bangalore   to   kerala   ')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('bangalore+to+kerala')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('manali\tleh\nroadtrip')).toBe('manali-leh-roadtrip');
    });

    it('3. handles hyphens and collapses multiple hyphens', () => {
      expect(normalizeSlug('--bangalore---to---kerala--')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('bangalore--to--kerala')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('-goa-beach-trek-')).toBe('goa-beach-trek');
    });

    it('4. handles URL-encoded characters and punctuation', () => {
      expect(normalizeSlug('bangalore%20to%20kerala')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('bangalore-to-kerala%21')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('bangalore%2C-to-kerala%3F')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('kerala-monsoon%26adventure')).toBe('kerala-monsoonadventure');
    });

    it('5. handles shared / external URLs, trailing slashes, queries, and fragments', () => {
      expect(normalizeSlug('https://mygrouptrip.in/tours/bangalore-to-kerala/')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('https://www.mygrouptrip.in/trips/bangalore-to-kerala?utm_source=whatsapp')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('/tours/bangalore-to-kerala#overview')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('bangalore-to-kerala.')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('bangalore-to-kerala/')).toBe('bangalore-to-kerala');
      expect(normalizeSlug('Check out https://mygrouptrip.in/tours/bangalore-to-kerala!')).toBe('bangalore-to-kerala');
    });

    it('6. handles malformed slugs gracefully without throwing', () => {
      expect(normalizeSlug('')).toBe('');
      expect(normalizeSlug('   ')).toBe('');
      expect(normalizeSlug('---')).toBe('');
      expect(normalizeSlug('!@#$%^&*()_+')).toBe('');
      expect(normalizeSlug('%%%$$$###')).toBe('');
      expect(normalizeSlug(null as any)).toBe('');
      expect(normalizeSlug(undefined as any)).toBe('');
    });
  });

  describe('ToursService.getTourBySlug tolerance integration', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
    });

    it('finds tour when given exact tour_id or clean slug', async () => {
      const mockTour = {
        tour_id: 'tour_123',
        slug: 'bangalore-to-kerala',
        title: 'Bangalore to Kerala',
        status: 'PUBLISHED',
        host: { host_id: 'host_1', display_name: 'Operator' },
        departures: [],
      };

      vi.spyOn(prisma.tour, 'findFirst').mockResolvedValueOnce(mockTour as any);

      const res = await ToursService.getTourBySlug('bangalore-to-kerala');
      expect(res).toBeDefined();
      expect(res.tour_id).toBe('tour_123');
    });

    it('reproduces and resolves shared URL with punctuation, trailing slashes, and spaces', async () => {
      let capturedWhere: any = null;
      vi.spyOn(prisma.tour, 'findFirst').mockImplementation(async (args: any) => {
        capturedWhere = args?.where;
        return {
          tour_id: 'tour_999',
          slug: 'bangalore-to-kerala-2026-xyz',
          title: 'Bangalore to Kerala',
          status: 'PUBLISHED',
          host: { host_id: 'host_1', display_name: 'Backpackers' },
          departures: [],
        } as any;
      });

      // Test with trailing slash from external share
      const res1 = await ToursService.getTourBySlug('https://mygrouptrip.in/tours/bangalore-to-kerala/');
      expect(res1.tour_id).toBe('tour_999');

      // Verify that OR query included prefix matching for normalized slug
      expect(capturedWhere?.OR).toEqual(
        expect.arrayContaining([
          { slug: { startsWith: 'bangalore-to-kerala-' } },
        ])
      );

      // Test with encoded space
      const res2 = await ToursService.getTourBySlug('bangalore%20to%20kerala');
      expect(res2.tour_id).toBe('tour_999');

      // Test with sentence trailing punctuation
      const res3 = await ToursService.getTourBySlug('bangalore-to-kerala.');
      expect(res3.tour_id).toBe('tour_999');
    });

    it('finds tour with 16-digit numeric public Trip ID (trip_0000000000000001)', async () => {
      const mockTour = {
        tour_id: 'trip_0000000000000001',
        slug: 'trip_0000000000000001',
        title: 'Chennai Heritage Tour',
        status: 'PUBLISHED',
        host: { host_id: 'host_mgt', display_name: 'MGT Agency' },
        departures: [],
      };

      vi.spyOn(prisma.tour, 'findFirst').mockResolvedValueOnce(mockTour as any);

      const res = await ToursService.getTourBySlug('trip_0000000000000001');
      expect(res).toBeDefined();
      expect(res.tour_id).toBe('trip_0000000000000001');
      expect(res.public_trip_id).toBe('trip_0000000000000001');
    });

    it('gracefully throws 404 for empty or malformed slug without throwing unhandled error', async () => {
      await expect(ToursService.getTourBySlug('')).rejects.toThrow('Tour not found');
      await expect(ToursService.getTourBySlug('   ')).rejects.toThrow('Tour not found');
      await expect(ToursService.getTourBySlug(null as any)).rejects.toThrow('Tour not found');
    });
  });

  describe('getPublicTripBySlug with unique agency slug and 16-digit numeric public Trip ID', () => {
    it('resolves trip with operator slug and trip_0000000000000001', async () => {
      const { getPublicTripBySlug } = await import('../src/modules/trips/services/tripDiscovery.service.js');

      vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValueOnce({
        host_id: 'host_mgtagency',
        status: 'VERIFIED',
        slug: 'mgtagency',
      } as any);

      const mockTour = {
        tour_id: 'trip_0000000000000001',
        title: 'Chennai Coastal Trail',
        slug: 'trip_0000000000000001',
        summary: 'Explore Chennai',
        description: 'Guided tour',
        duration_days: 2,
        duration_nights: 1,
        start_city: 'Chennai',
        destination_city: 'Mahabalipuram',
        total_seats: 18,
        status: 'PUBLISHED',
        host_id: 'host_mgtagency',
        host: {
          host_id: 'host_mgtagency',
          display_name: 'MGT Agency',
          slug: 'mgtagency',
        },
        departures: [
          {
            departure_id: 'dep_1',
            start_date: new Date(Date.now() + 86400000),
            end_date: new Date(Date.now() + 2 * 86400000),
            price_paise: 250000n,
            total_seats: 18,
            status: 'OPEN',
          },
        ],
      };

      vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue(null as any);
      vi.spyOn(prisma.tour, 'findFirst')
        .mockResolvedValueOnce({ tour_id: 'trip_0000000000000001' } as any)
        .mockResolvedValueOnce(mockTour as any);

      vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(prisma));
      vi.spyOn(prisma.departure, 'findMany').mockResolvedValue(mockTour.departures.map(d => ({ ...d, booked_seats: 0 })) as any);
      vi.spyOn(prisma.booking, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.seatHold, 'groupBy').mockResolvedValue([]);
      const res = await getPublicTripBySlug('mgtagency', 'trip_0000000000000001');
      expect(res).toBeDefined();
      expect(res?.trip_id).toBe('trip_0000000000000001');
      expect(res?.operator_slug).toBe('mgtagency');
      expect(res?.public_trip_id).toBe('trip_0000000000000001');
    });

    it('resolves tour inside internal app routes maintaining trip_0000000000000010 format', async () => {
      const { getTrip } = await import('../src/modules/trips/services/tripCrud.service.js');
      const mockTour = {
        tour_id: 'cmuqzcm1200mony0828vhtr6x',
        title: 'chennai',
        slug: 'trip_0000000000000010',
        status: 'PUBLISHED',
        host: {
          host_id: 'host_mgt',
          slug: 'mgtagency',
          display_name: 'MGT Agency',
          user: { name: 'MGT Admin' },
        },
        departures: [],
      };

      vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(null as any);
      vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue(null as any);
      vi.spyOn(prisma.tour, 'findFirst').mockResolvedValue(mockTour as any);

      const trip = await getTrip('trip_0000000000000010');
      expect(trip).toBeDefined();
      expect(trip?.trip_id).toBe('trip_0000000000000010');
      expect(trip?.public_trip_id).toBe('trip_0000000000000010');
      expect(trip?.slug).toBe('trip_0000000000000010');
    });
  });
});

