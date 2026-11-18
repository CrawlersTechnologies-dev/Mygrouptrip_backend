import { describe, it, expect } from 'vitest';
import { departurePriceInr, tourDepartureFields } from '../src/modules/trips/utils/tourDeparture.js';

const approvedTour = { total_seats: 18, base_price: 4999, host: { status: 'approved' } };

describe('tourDepartureFields', () => {
  it('reports live seat inventory from the next departure', () => {
    const fields = tourDepartureFields(approvedTour, { total_seats: 12, booked_seats: 9, status: 'OPEN' }, {
      isCompleted: false,
      onlineBookingFlag: false,
    });
    expect(fields).toMatchObject({
      total_seats: 12,
      available_seats: 3,
      member_count: 9,
      is_full: false,
      agency_verified: true,
      online_booking_enabled: false,
    });
  });

  it('marks sold-out departures as full and not bookable online', () => {
    const fields = tourDepartureFields(approvedTour, { total_seats: 12, booked_seats: 4, status: 'SOLD_OUT' }, {
      isCompleted: false,
      onlineBookingFlag: true,
    });
    expect(fields.is_full).toBe(true);
    expect(fields.online_booking_enabled).toBe(false);
  });

  it('does not invent a capacity when the tour has none', () => {
    const fields = tourDepartureFields({ total_seats: 0, host: null }, null, { isCompleted: false, onlineBookingFlag: true });
    expect(fields.total_seats).toBeNull();
    expect(fields.available_seats).toBeNull();
    expect(fields.agency_verified).toBe(false);
    expect(fields.online_booking_enabled).toBe(false);
  });

  it('enables online booking only for verified agencies when the flag is on', () => {
    const dep = { total_seats: 10, booked_seats: 2, status: 'OPEN' };
    expect(tourDepartureFields(approvedTour, dep, { isCompleted: false, onlineBookingFlag: true }).online_booking_enabled).toBe(true);
    const pendingTour = { ...approvedTour, host: { status: 'pending' } };
    expect(tourDepartureFields(pendingTour, dep, { isCompleted: false, onlineBookingFlag: true }).online_booking_enabled).toBe(false);
  });
});

describe('departurePriceInr', () => {
  it('uses the departure price, falling back to the base price', () => {
    expect(departurePriceInr(approvedTour, { price_paise: BigInt(349900) })).toBe(3499);
    expect(departurePriceInr(approvedTour, null)).toBe(4999);
  });
});
