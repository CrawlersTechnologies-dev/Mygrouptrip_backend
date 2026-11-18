import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
vi.mock('../src/shared/auth/rbac.service.js', () => ({ assertUserCannotBookOwnBusinessInventory: vi.fn() }));
import { prisma } from '../src/shared/database/prisma.client.js';
import { PaymentsController } from '../src/modules/payments/payments.controller.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { EventsService } from '../src/modules/events/events.service.js';
import { EventsRepository } from '../src/modules/events/events.repository.js';
import { adminTripsRoutes } from '../src/modules/admin/routes/admin-trips.routes.js';

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.restoreAllMocks());
const request = (body: Record<string, unknown> = {}) => ({ params: { event_id: 'event-a' }, body: { participant_phone: '9000000001', ...body }, user: { user_id: 'traveler', name: 'Traveler' } }) as any;

describe('R1 payment integrity', () => {
  it.each([undefined, 'missing', 'foreign'])('rejects absent/invalid/foreign ticket %s before creating payment', async ticket => {
    vi.spyOn(prisma.eventTicketType, 'findUnique').mockResolvedValue(ticket === 'foreign' ? { ticket_type_id: ticket, event_id: 'other-event', price: 0 } as any : null);
    vi.spyOn(prisma.communityEvent, 'findUnique').mockResolvedValue({ event_id: 'event-a', host_id: 'other-user', status: 'published' } as any);
    const create = vi.spyOn(prisma.paymentOrder, 'create').mockResolvedValue({} as any);
    await expect(PaymentsController.createPaymentOrder(request({ ticket_type_id: ticket }))).rejects.toMatchObject({ statusCode: 400 });
    expect(create).not.toHaveBeenCalled();
  });
  it.each([0, -1, 1.5, '2oops', 101])('rejects invalid ticket quantity %s', async quantity => {
    vi.spyOn(prisma.eventTicketType, 'findUnique').mockResolvedValue({ ticket_type_id: 'ticket-a', event_id: 'event-a', price: 100, quantity: 1000, quantity_sold: 0 } as any);
    vi.spyOn(prisma.communityEvent, 'findUnique').mockResolvedValue({ event_id: 'event-a', host_id: 'other-user', status: 'published' } as any);
    vi.spyOn(PaymentsService, 'createGatewayOrder').mockResolvedValue({ providerOrderId: 'order-a' } as any);
    vi.spyOn(prisma.paymentOrder, 'create').mockResolvedValue({} as any);
    await expect(PaymentsController.createPaymentOrder(request({ ticket_type_id: 'ticket-a', ticket_count: quantity }))).rejects.toMatchObject({ statusCode: 400 });
  });
  it.each(['pending', 'created'])('does not expose %s event reservation as booked', async status => {
    vi.spyOn(EventsRepository, 'findById').mockResolvedValue({ event_id: 'event-a', host_id: 'other-user', status: 'published', visibility: 'public', ticket_types: [] } as any);
    vi.spyOn(prisma.eventBooking, 'findMany').mockResolvedValue([{ booking_id: 'pending-a', status, ticket_count: 1 }] as any);
    vi.spyOn(prisma.paymentOrder, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.eventBooking, 'groupBy').mockResolvedValue([]);
    const result = await EventsService.getEventDetails('event-a', 'traveler', true);
    expect(result?.is_booked).toBe(false);
    expect(result?.my_booking).toBeNull();
  });
  it.each(['CONFIRMED', 'REFUNDED'])('rejects admin online status override %s without mutating', async status => {
    const app = Fastify();
    app.addHook('preHandler', async req => { (req as any).user = { user_id: 'admin-a', role: 'ADMIN' }; });
    await app.register(adminTripsRoutes);
    vi.spyOn(prisma.booking, 'findUnique').mockResolvedValue({ booking_id: 'booking-a', provider_order_id: 'cf-a', status: 'PENDING_PAYMENT', items: [] } as any);
    const update = vi.spyOn(prisma.booking, 'update').mockResolvedValue({} as any);
    vi.spyOn(prisma.adminAuditLog, 'create').mockResolvedValue({} as any);
    const result = await app.inject({ method: 'PUT', url: '/tour-bookings/booking-a/status', payload: { status } });
    await app.close();
    expect(result.statusCode).toBe(409);
    expect(update).not.toHaveBeenCalled();
  });
});
