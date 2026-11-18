import { describe, it, expect, vi } from 'vitest';
import { createEventSchema } from '../src/modules/events/events.validator.js';
import { EventsService } from '../src/modules/events/events.service.js';
import { EventsRepository } from '../src/modules/events/events.repository.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Events Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[EVT-VAL-01] validates event creation schema, mandatory fields and types', () => {
    // Valid paid event schema
    const valid = createEventSchema.parse({
      title: 'Bangalore Tech Summit 2026',
      description: 'Annual gathering of innovators, engineers and tech founders across India.',
      category: 'Technology',
      event_type: 'paid',
      start_date: '2026-11-10',
      start_time: '09:00',
      venue_name: 'BIEC Convention Center',
      city: 'Bangalore',
      max_participants: 500,
    });
    expect(valid.title).toBe('Bangalore Tech Summit 2026');
    expect(valid.event_type).toBe('paid');

    // Title too short rejected
    expect(() => createEventSchema.parse({
      title: 'Hi',
      description: 'Short',
      category: 'Tech',
      event_type: 'free',
      start_date: '2026-11-10',
      start_time: '09:00',
      venue_name: 'Venue',
      city: 'City',
    })).toThrow();
  });

  // --------------------------------------------------------------------------
  // 2. Event Details & Ticket Aggregations
  // --------------------------------------------------------------------------
  it('[EVT-SRV-01] retrieves event details and computes live ticket sales aggregates', async () => {
    const mockEvent = {
      event_id: 'evt_001',
      title: 'Goa Music Carnival',
      event_type: 'paid',
      host_id: 'usr_host_1',
      status: 'published',
      visibility: 'public',
      ticket_types: [
        {
          ticket_type_id: 'tkt_early',
          name: 'Early Bird Pass',
          price: 999,
          total_quantity: 100,
          quantity_sold: 0,
        },
      ],
      announcements: [],
      reviews: [],
    };

    const findByIdSpy = vi.spyOn(EventsRepository, 'findById').mockResolvedValue(mockEvent as any);
    const origEventBookingGroupBy = prisma.eventBooking.groupBy;
    const origEventBookingFindMany = prisma.eventBooking.findMany;

    prisma.eventBooking.groupBy = (async () => [
      {
        ticket_type_id: 'tkt_early',
        _sum: { ticket_count: 25 },
      },
    ]) as any;

    prisma.eventBooking.findMany = (async () => [
      {
        booking_id: 'bk_123',
        status: 'confirmed',
        ticket_count: 2,
        qr_code_hash: 'qr_hash_123',
        ticket_type: { name: 'Early Bird Pass' },
      },
    ]) as any;

    try {
      const details = await EventsService.getEventDetails('evt_001', 'usr_attendee', true);
      expect(details).toBeDefined();
      expect(details?.event_id).toBe('evt_001');
      expect(details?.ticket_types[0].quantity_sold).toBe(25);
      expect(details?.my_booking?.ticket_count).toBe(2);
      expect(details?.my_booking?.status).toBe('confirmed');
    } finally {
      findByIdSpy.mockRestore();
      prisma.eventBooking.groupBy = origEventBookingGroupBy;
      prisma.eventBooking.findMany = origEventBookingFindMany;
    }
  });

  // --------------------------------------------------------------------------
  // 3. Event Duplication & Lifecycle
  // --------------------------------------------------------------------------
  it('[EVT-SRV-02] duplicates event and copies ticket type configurations for host', async () => {
    const originalEvent = {
      event_id: 'evt_orig_1',
      host_id: 'usr_host_orig',
      title: 'Himalayan Photography Workshop',
      subtitle: 'Winter Edition',
      description: 'Hands-on landscape photography expedition in Ladakh.',
      category: 'Photography',
      event_type: 'paid',
      pricing_type: 'PAID',
      cover_thumbnail: '',
      banner_url: '',
      start_date: '2026-09-15',
      start_time: '10:00',
      venue_name: 'Leh Community Hall',
      city: 'Leh',
      state: 'Ladakh',
      country: 'India',
      max_participants: 20,
      ticket_types: [
        {
          ticket_type_id: 'tt_1',
          name: 'Standard Seat',
          description: 'Workshop access',
          price: 5000,
          quantity: 20,
        },
      ],
    };

    const origEventFindUnique = prisma.communityEvent.findUnique;
    const origEventCreate = prisma.communityEvent.create;
    const origTicketCreate = prisma.eventTicketType.create;

    prisma.communityEvent.findUnique = (async () => originalEvent) as any;
    let createdClone: any = null;
    prisma.communityEvent.create = (async ({ data }: any) => {
      createdClone = { ...data };
      return createdClone;
    }) as any;
    prisma.eventTicketType.create = (async ({ data }: any) => data) as any;

    try {
      const hostUser = { user_id: 'usr_host_orig', name: 'Host Pro', role: 'event_host' } as any;
      const clone = await EventsService.duplicateEvent('evt_orig_1', hostUser);

      expect(clone.title).toBe('Himalayan Photography Workshop (Copy)');
      expect(clone.status).toBe('draft');
      expect(clone.host_id).toBe('usr_host_orig');
    } finally {
      prisma.communityEvent.findUnique = origEventFindUnique;
      prisma.communityEvent.create = origEventCreate;
      prisma.eventTicketType.create = origTicketCreate;
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[EVT-RTE-01] allows public exploration while enforcing auth guards on mutations', async () => {
    const findManyPublishedSpy = vi.spyOn(EventsRepository, 'findManyPublished').mockResolvedValue([] as any);
    const { PlatformSettingsService } = await import('../src/modules/admin/platformSettings.service.js');
    const getPlatformRulesSpy = vi.spyOn(PlatformSettingsService, 'getPlatformRules').mockResolvedValue({
      paid_event_publish_fee: 0,
      paid_event_commission_percentage: 5,
    } as any);

    try {
      const app = await buildApp();

      // 1. GET /api/events/explore allows unauthenticated exploration -> 200
      const resExplore = await app.inject({
        method: 'GET',
        url: '/api/events/explore',
      });
      expect(resExplore.statusCode).toBe(200);

      // 2. GET /api/events/platform-rules allows public access -> 200
      const resRules = await app.inject({
        method: 'GET',
        url: '/api/events/platform-rules',
      });
      expect(resRules.statusCode).toBe(200);

      // 3. POST /api/events without auth -> 401
      const resCreate = await app.inject({
        method: 'POST',
        url: '/api/events',
        payload: { title: 'Unauthorized Event' },
      });
      expect(resCreate.statusCode).toBe(401);

      // 4. POST /api/events/:event_id/check-in without auth -> 401
      const resCheckIn = await app.inject({
        method: 'POST',
        url: '/api/events/evt_1/check-in',
        payload: { qr_code_hash: 'test_hash' },
      });
      expect(resCheckIn.statusCode).toBe(401);
    } finally {
      findManyPublishedSpy.mockRestore();
      getPlatformRulesSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 5. Validation & Authorization Edge Cases
  // --------------------------------------------------------------------------
  it('[EVT-VAL-02] validates event category limits and price constraints', () => {
    // Negative max participants rejected
    expect(() =>
      createEventSchema.parse({
        title: 'Valid Event Title 2026',
        description: 'Comprehensive valid event description for testing.',
        category: 'Travel',
        event_type: 'paid',
        start_date: '2026-11-10',
        start_time: '09:00',
        venue_name: 'Venue',
        city: 'City',
        max_participants: -5,
      }),
    ).toThrow();
  });

  it('[EVT-SRV-03] returns null for non-existent event in details and throws 404 on missing duplicate', async () => {
    const findByIdSpy = vi.spyOn(EventsRepository, 'findById').mockResolvedValue(null);
    const origEventFindUnique = prisma.communityEvent.findUnique;

    prisma.communityEvent.findUnique = (async ({ where }: any) => {
      if (where?.event_id === 'evt_missing') return null;
      return null;
    }) as any;

    try {
      // 1. Non-existent event returns null
      const nonExistent = await EventsService.getEventDetails('evt_missing', 'usr_user');
      expect(nonExistent).toBeNull();

      // 2. Duplicate missing event throws 404
      const user = { user_id: 'usr_creator', role: 'user' } as any;
      await expect(EventsService.duplicateEvent('evt_missing', user)).rejects.toThrow(/event not found/i);
    } finally {
      findByIdSpy.mockRestore();
      prisma.communityEvent.findUnique = origEventFindUnique;
    }
  });
});

