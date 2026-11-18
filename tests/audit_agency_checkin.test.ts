import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { redisManager } from '../src/utils/redisManager.js';

describe('Agency Check-In Scope & Authorization Regression (Step 4)', () => {
  const hostUserA = 'usr_agency_leader_a';
  const staffUserA = 'usr_agency_staff_a';
  const attackerUserB = 'usr_attacker_b';
  const adminUser = 'usr_platform_admin';
  const agencyHostA = 'host_agency_profile_a';

  const sampleAgencyA = {
    host_id: agencyHostA,
    user_id: hostUserA,
    display_name: 'Apex Himalayas',
    professional_type: 'TOUR_OPERATOR',
    status: 'approved',
    members: [{ user_id: staffUserA, role: 'STAFF', status: 'ACTIVE' }],
  };

  const sampleTripA = {
    trip_id: 'trip_agency_alpha',
    leader_id: hostUserA,
    host_profile_id: agencyHostA,
    name: 'Everest Base Camp Trek',
  };

  const sampleOrderA = {
    order_id: 'ord_valid_order_123456',
    order_reference: 'REF-ORDER-123456',
    event_id: 'trip_agency_alpha',
    trip_id: 'trip_agency_alpha',
    user_id: 'traveler_usr_1',
    reservation_status: 'confirmed',
    status: 'paid',
    trip: sampleTripA,
  };

  const sampleTourTicketA = {
    ticket_id: 'tkt_tour_ticket_9999',
    qr_code_hash: 'qr_hash_tour_ticket_9999',
    booking_id: 'bk_tour_999',
    attendee_name: 'John Doe',
    checked_in: false,
    checked_in_at: null,
    booking: {
      items: [
        {
          departure: {
            tour: {
              host_id: agencyHostA,
              host: {
                host_id: agencyHostA,
                user_id: hostUserA,
              },
            },
          },
        },
      ],
    },
  };

  const sampleMemberA = {
    trip_id: 'trip_agency_alpha',
    user_id: 'traveler_usr_1',
    status: 'active',
    trip: sampleTripA,
  };

  beforeEach(() => {
    vi.restoreAllMocks();

    vi.spyOn(redisManager, 'del').mockResolvedValue(1 as any);

    // Business & HostProfile lookup: genuine ownership and membership data
    vi.spyOn(prisma.hostProfile, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.hostProfile, 'findUnique').mockImplementation(async (args: any) => {
      const { where, include } = args;
      if (where?.host_id === agencyHostA) {
        let members = sampleAgencyA.members;
        if (include?.members?.where) {
          const mWhere = include.members.where;
          members = members.filter((m: any) => {
            if (mWhere.user_id && m.user_id !== mWhere.user_id) return false;
            if (mWhere.status && m.status !== mWhere.status) return false;
            return true;
          });
        }
        return {
          ...sampleAgencyA,
          members,
        } as any;
      }
      return null;
    });

    vi.spyOn(prisma.user, 'findUnique').mockImplementation(async (args: any) => {
      if (args.where?.user_id === adminUser) {
        return { user_id: adminUser, role: 'admin' } as any;
      }
      return { user_id: args.where?.user_id, role: 'user' } as any;
    });

    // Default entity mocks
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.paymentOrder, 'update').mockResolvedValue({} as any);

    vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.tourTicket, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.tourTicket, 'update').mockResolvedValue({} as any);

    vi.spyOn(prisma.attendeeTicket, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.attendeeTicket, 'update').mockResolvedValue({} as any);

    vi.spyOn(prisma.tripMember, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.tripMember, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.tripMember, 'update').mockResolvedValue({} as any);

    // Owner resolution for PaymentOrders whose event_id is not a loaded trip
    vi.spyOn(prisma.trip, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.communityEvent, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.tour, 'findUnique').mockResolvedValue(null);
  });

  // 1. PaymentOrder Check-In Tests
  it('allows trip leader / owner to check in passenger payment order', async () => {
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue(sampleOrderA as any);
    vi.spyOn(prisma.paymentOrder, 'update').mockResolvedValue({
      ...sampleOrderA,
      reservation_status: 'checked_in',
    } as any);

    const result = await AgencyBookingService.toggleTicketCheckIn(
      hostUserA,
      sampleOrderA.order_id,
      true
    );

    expect(result.success).toBe(true);
    expect(result.checked_in).toBe(true);
    expect(result.message).toContain('Passenger checked-in successfully');
    expect(prisma.paymentOrder.update).toHaveBeenCalledWith({
      where: { order_id: sampleOrderA.order_id },
      data: { reservation_status: 'checked_in' },
    });
  });

  it('allows trip leader to revert check-in (checked_in: false)', async () => {
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue({
      ...sampleOrderA,
      reservation_status: 'checked_in',
    } as any);
    vi.spyOn(prisma.paymentOrder, 'update').mockResolvedValue({
      ...sampleOrderA,
      reservation_status: 'confirmed',
    } as any);

    const result = await AgencyBookingService.toggleTicketCheckIn(
      hostUserA,
      sampleOrderA.order_id,
      false
    );

    expect(result.success).toBe(true);
    expect(result.checked_in).toBe(false);
    expect(result.message).toContain('Check-in reverted');
    expect(prisma.paymentOrder.update).toHaveBeenCalledWith({
      where: { order_id: sampleOrderA.order_id },
      data: { reservation_status: 'confirmed' },
    });
  });

  it('allows authorized staff of host agency to check in payment order', async () => {
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue(sampleOrderA as any);
    vi.spyOn(prisma.paymentOrder, 'update').mockResolvedValue({
      ...sampleOrderA,
      reservation_status: 'checked_in',
    } as any);

    const result = await AgencyBookingService.toggleTicketCheckIn(
      staffUserA,
      sampleOrderA.order_id,
      true
    );

    expect(result.success).toBe(true);
    expect(result.checked_in).toBe(true);
    expect(prisma.paymentOrder.update).toHaveBeenCalled();
  });

  it('allows platform admin to check in payment order', async () => {
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue(sampleOrderA as any);
    vi.spyOn(prisma.paymentOrder, 'update').mockResolvedValue({
      ...sampleOrderA,
      reservation_status: 'checked_in',
    } as any);

    const result = await AgencyBookingService.toggleTicketCheckIn(
      adminUser,
      sampleOrderA.order_id,
      true
    );

    expect(result.success).toBe(true);
    expect(result.checked_in).toBe(true);
    expect(prisma.paymentOrder.update).toHaveBeenCalled();
  });

  it('rejects cross-tenant attacker user B from checking in payment order with 403', async () => {
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue(sampleOrderA as any);

    await expect(
      AgencyBookingService.toggleTicketCheckIn(attackerUserB, sampleOrderA.order_id, true)
    ).rejects.toThrowError(/Unauthorized/);

    expect(prisma.paymentOrder.update).not.toHaveBeenCalled();
  });

  // 2. TourTicket Check-In Tests
  it('allows tour host operator to check in TourTicket', async () => {
    vi.spyOn(prisma.tourTicket, 'findFirst').mockResolvedValue(sampleTourTicketA as any);
    vi.spyOn(prisma.tourTicket, 'update').mockResolvedValue({
      ...sampleTourTicketA,
      checked_in: true,
      checked_in_at: new Date(),
    } as any);

    const result = await AgencyBookingService.toggleTicketCheckIn(
      hostUserA,
      sampleTourTicketA.ticket_id,
      true
    );

    expect(result.success).toBe(true);
    expect(result.checked_in).toBe(true);
    expect(prisma.tourTicket.update).toHaveBeenCalledWith({
      where: { ticket_id: sampleTourTicketA.ticket_id },
      data: expect.objectContaining({ checked_in: true }),
    });
  });

  it('allows agency staff to check in TourTicket belonging to agency', async () => {
    vi.spyOn(prisma.tourTicket, 'findFirst').mockResolvedValue(sampleTourTicketA as any);
    vi.spyOn(prisma.tourTicket, 'update').mockResolvedValue({
      ...sampleTourTicketA,
      checked_in: true,
      checked_in_at: new Date(),
    } as any);

    const result = await AgencyBookingService.toggleTicketCheckIn(
      staffUserA,
      sampleTourTicketA.ticket_id,
      true
    );

    expect(result.success).toBe(true);
    expect(result.checked_in).toBe(true);
    expect(prisma.tourTicket.update).toHaveBeenCalled();
  });

  it('rejects cross-tenant attacker from checking in TourTicket with 403', async () => {
    vi.spyOn(prisma.tourTicket, 'findFirst').mockResolvedValue(sampleTourTicketA as any);

    await expect(
      AgencyBookingService.toggleTicketCheckIn(attackerUserB, sampleTourTicketA.ticket_id, true)
    ).rejects.toThrowError(/Unauthorized/);

    expect(prisma.tourTicket.update).not.toHaveBeenCalled();
  });

  // 3. TripMember Check-In Tests
  const memberTicketA = `tkt_mbr_${sampleTripA.trip_id}.${sampleMemberA.user_id}`;

  it('allows trip leader to check in TripMember via member ticket ref', async () => {
    vi.spyOn(prisma.tripMember, 'findUnique').mockResolvedValue(sampleMemberA as any);
    vi.spyOn(prisma.tripMember, 'update').mockResolvedValue({
      ...sampleMemberA,
      status: 'checked_in',
    } as any);

    const result = await AgencyBookingService.toggleTicketCheckIn(hostUserA, memberTicketA, true);

    expect(result.success).toBe(true);
    expect(result.checked_in).toBe(true);
    expect(prisma.tripMember.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { trip_id_user_id: { trip_id: sampleTripA.trip_id, user_id: sampleMemberA.user_id } },
    }));
    expect(prisma.tripMember.update).toHaveBeenCalled();
  });

  it('rejects cross-tenant attacker from checking in TripMember with 403', async () => {
    vi.spyOn(prisma.tripMember, 'findUnique').mockResolvedValue(sampleMemberA as any);

    await expect(
      AgencyBookingService.toggleTicketCheckIn(attackerUserB, memberTicketA, true)
    ).rejects.toThrowError(/Unauthorized/);

    expect(prisma.tripMember.update).not.toHaveBeenCalled();
  });

  it('does not resolve TripMembers from partial or legacy suffix-style member ids', async () => {
    vi.spyOn(prisma.tripMember, 'findFirst').mockResolvedValue(sampleMemberA as any);

    for (const id of [
      `tkt_mbr_${sampleTripA.trip_id}_${sampleMemberA.user_id}`,
      `tkt_mbr_${sampleTripA.trip_id.slice(-4)}${sampleMemberA.user_id.slice(-4)}`,
      `tkt_mbr_${sampleTripA.trip_id}.`,
    ]) {
      await expect(
        AgencyBookingService.toggleTicketCheckIn(hostUserA, id, true)
      ).rejects.toThrowError(/Ticket or booking not found/);
    }

    expect(prisma.tripMember.findFirst).not.toHaveBeenCalled();
    expect(prisma.tripMember.update).not.toHaveBeenCalled();
  });

  // 3b. PaymentOrder lookups are exact; suffixes never match
  it('looks up payment orders by exact identifiers only', async () => {
    await expect(
      AgencyBookingService.toggleTicketCheckIn(hostUserA, sampleOrderA.order_id.slice(-8), true)
    ).rejects.toThrowError(/Ticket or booking not found/);

    const where = (prisma.paymentOrder.findFirst as any).mock.calls[0][0].where;
    expect(JSON.stringify(where)).not.toContain('endsWith');
    expect(prisma.paymentOrder.update).not.toHaveBeenCalled();
  });

  // 3c. Manual tour bookings: PaymentOrder.event_id holds a tour_id and trip_id is null
  const manualTourOrder = {
    order_id: 'ord_manual_tour_0001',
    order_reference: '1234567890123456',
    event_id: 'tour_alpha',
    trip_id: null,
    user_id: 'traveler_usr_2',
    reservation_status: 'confirmed',
    status: 'paid',
    trip: null,
  };

  it('allows the tour operator to check in a manual tour order', async () => {
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue(manualTourOrder as any);
    vi.spyOn(prisma.tour, 'findUnique').mockResolvedValue({
      host_id: agencyHostA,
      host: { user_id: hostUserA },
    } as any);

    const result = await AgencyBookingService.toggleTicketCheckIn(staffUserA, manualTourOrder.order_id, true);

    expect(result.success).toBe(true);
    expect(prisma.paymentOrder.update).toHaveBeenCalledWith({
      where: { order_id: manualTourOrder.order_id },
      data: { reservation_status: 'checked_in' },
    });
  });

  it('rejects an unrelated host checking in a manual tour order', async () => {
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue(manualTourOrder as any);
    vi.spyOn(prisma.tour, 'findUnique').mockResolvedValue({
      host_id: agencyHostA,
      host: { user_id: hostUserA },
    } as any);

    await expect(
      AgencyBookingService.toggleTicketCheckIn(attackerUserB, manualTourOrder.order_id, true)
    ).rejects.toThrowError(/Unauthorized/);

    expect(prisma.paymentOrder.update).not.toHaveBeenCalled();
  });

  it('denies non-admins when a payment order has no resolvable owner', async () => {
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue({
      ...manualTourOrder,
      event_id: 'orphaned_owner_id',
    } as any);

    await expect(
      AgencyBookingService.toggleTicketCheckIn(hostUserA, manualTourOrder.order_id, true)
    ).rejects.toThrowError(/Unauthorized/);
    expect(prisma.paymentOrder.update).not.toHaveBeenCalled();

    const adminResult = await AgencyBookingService.toggleTicketCheckIn(adminUser, manualTourOrder.order_id, true);
    expect(adminResult.success).toBe(true);
  });

  const groupBooking = {
    ...sampleTourTicketA.booking, booking_id: 'booking_group', booking_reference: 'B111553423237',
    status: 'CONFIRMED', total_price_paise: 0n, provider_order_id: null,
    tickets: [{ ticket_id: 'traveler_one' }, { ticket_id: 'traveler_two' }], user: { name: 'Traveler' },
  };

  it('one booking reference checks in every traveler instead of resolving the first ticket', async () => {
    vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(groupBooking as any);
    const update = vi.spyOn(prisma.tourTicket, 'updateMany').mockResolvedValue({ count: 2 });
    const result = await AgencyBookingService.toggleTicketCheckIn(hostUserA, groupBooking.booking_reference, true);
    expect(result.success).toBe(true);
    expect(update).toHaveBeenCalledWith({ where: { booking_id: groupBooking.booking_id }, data: expect.objectContaining({ checked_in: true }) });
    expect(prisma.tourTicket.update).not.toHaveBeenCalled();
    const where = vi.mocked(prisma.tourTicket.findFirst).mock.calls[0][0]?.where;
    expect(where?.OR).not.toEqual(expect.arrayContaining([expect.objectContaining({ booking_id: expect.anything() })]));
  });

  it('refuses a booking QR from another operator', async () => {
    vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(groupBooking as any);
    const update = vi.spyOn(prisma.tourTicket, 'updateMany');
    await expect(AgencyBookingService.toggleTicketCheckIn(attackerUserB, groupBooking.booking_reference, true))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses a pending booking QR without boarding any travelers', async () => {
    vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue({ ...groupBooking, status: 'PENDING_PAYMENT' } as any);
    const update = vi.spyOn(prisma.tourTicket, 'updateMany');
    await expect(AgencyBookingService.toggleTicketCheckIn(hostUserA, groupBooking.booking_reference, true))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(update).not.toHaveBeenCalled();
  });

  // 4. Validation, Missing Tickets & Authentication
  it('throws 404 when ticket is not found in any entity (no fake success)', async () => {
    await expect(
      AgencyBookingService.toggleTicketCheckIn(hostUserA, 'tkt_nonexistent_9999', true)
    ).rejects.toThrowError(/Ticket or booking not found/);
  });

  it('throws 401 when hostUserId is missing', async () => {
    await expect(
      AgencyBookingService.toggleTicketCheckIn('', sampleOrderA.order_id, true)
    ).rejects.toThrowError(/Authentication required/);
  });
});
