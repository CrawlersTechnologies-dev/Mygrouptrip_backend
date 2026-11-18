import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { isValidBookingReference, isValidOrderReference, legacyOrderBookingReference } from '../src/utils/ids.js';

describe('Agency booking references are stable across reads', () => {
  const travelerId = 'user_traveler0001';
  const trip = {
    trip_id: 'trip_0000000000000042',
    name: 'Spiti Circuit',
    leader_id: 'user_leader000001',
    host_profile_id: 'host_alpha',
    host_profile: { display_name: 'Alpha Treks', logo_url: null },
    price_per_person: 9000,
    travel_date: null,
    travel_time: null,
    start_location: null,
    destination: null,
    cover_url: null,
  };
  const baseOrder = {
    order_id: 'ord_3f9a1c2b7e4d',
    event_id: trip.trip_id,
    trip_id: trip.trip_id,
    user_id: travelerId,
    status: 'paid',
    ticket_count: 2,
    amount: 18000,
    created_at: new Date('2026-10-01T00:00:00Z'),
    expires_at: null,
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.tripMember, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.trip, 'findMany').mockResolvedValue([trip] as any);
  });

  it('derives the same MGT booking reference on every read', async () => {
    vi.spyOn(prisma.paymentOrder, 'findMany').mockResolvedValue([
      { ...baseOrder, order_reference: '4000000000000001' },
    ] as any);
    const updateMany = vi.spyOn(prisma.paymentOrder, 'updateMany');

    const first = await AgencyBookingService.getTravelerAgencyBookings(travelerId);
    const second = await AgencyBookingService.getTravelerAgencyBookings(travelerId);

    expect(first[0].booking_reference).toBe(legacyOrderBookingReference(baseOrder.order_id));
    expect(second[0].booking_reference).toBe(first[0].booking_reference);
    expect(isValidBookingReference(first[0].booking_reference)).toBe(true);
    expect(first[0].order_reference).toBe('4000000000000001');
    expect(second[0].qr_code_hash).toBe(first[0].qr_code_hash);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('persists a missing order reference once instead of generating one per read', async () => {
    let stored: string | null = null;
    vi.spyOn(prisma.paymentOrder, 'findMany').mockImplementation(
      async () => [{ ...baseOrder, order_reference: stored }] as any,
    );
    const updateMany = vi.spyOn(prisma.paymentOrder, 'updateMany').mockImplementation(async (args: any) => {
      expect(args.where).toEqual({ order_id: baseOrder.order_id, order_reference: null });
      if (stored) return { count: 0 } as any;
      stored = args.data.order_reference;
      return { count: 1 } as any;
    });

    const first = await AgencyBookingService.getTravelerAgencyBookings(travelerId);
    const second = await AgencyBookingService.getTravelerAgencyBookings(travelerId);

    expect(isValidOrderReference(first[0].order_reference)).toBe(true);
    expect(second[0].order_reference).toBe(first[0].order_reference);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('adopts the reference written by a concurrent reader', async () => {
    vi.spyOn(prisma.paymentOrder, 'findMany').mockResolvedValue([
      { ...baseOrder, order_reference: null },
    ] as any);
    vi.spyOn(prisma.paymentOrder, 'updateMany').mockResolvedValue({ count: 0 } as any);
    vi.spyOn(prisma.paymentOrder, 'findUnique').mockResolvedValue({
      order_reference: '4000000000000099',
    } as any);

    const result = await AgencyBookingService.getTravelerAgencyBookings(travelerId);
    expect(result[0].order_reference).toBe('4000000000000099');
  });
});
