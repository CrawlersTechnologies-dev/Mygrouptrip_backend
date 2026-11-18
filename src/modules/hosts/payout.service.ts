import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../shared/errors/http-error.js';
import { hasFullAdminAccess } from '../../utils/roles.js';
import { maskDraftBankDetails } from '../../utils/bank.js';
import { sanitizeBankAccount } from './bank.service.js';

export class PayoutService {
  static async getDashboardAnalytics(userId: string) {
    const events = await prisma.communityEvent.findMany({
      where: { host_id: userId },
      include: {
        ticket_types: true,
        _count: { select: { bookings: true } },
      },
      orderBy: { created_at: 'desc' },
    });

    const bookings = await prisma.eventBooking.findMany({
      where: { event: { host_id: userId } },
      include: { event: { select: { title: true } }, ticket_type: true, user: { select: { name: true, email: true } } },
      orderBy: { created_at: 'desc' },
    });

    const totalGross = bookings.reduce((sum, b) => sum + b.total_price, 0);
    const totalCommission = bookings.reduce((sum, b) => sum + b.commission_amount, 0);
    const totalNet = bookings.reduce((sum, b) => sum + b.settlement_amount, 0);
    const totalCheckIns = bookings.filter((b) => b.checked_in).length;

    const hostProfile = await prisma.hostProfile.findFirst({
      where: { user_id: userId },
      include: { bank_accounts: true },
    });

    const hostBankAccounts = hostProfile
      ? await prisma.hostBankAccount.findMany({
        where: { user_id: userId },
      })
      : [];

    const draftData = (hostProfile?.draft_data as any) || {};

    const primaryBank =
      hostBankAccounts.find((b) => b.is_primary) ||
      hostBankAccounts[0] ||
      (draftData.bank_account_number
        ? {
          bank_name: draftData.bank_name || 'State Bank of India',
          bank_account_number: draftData.bank_account_number || '',
          ifsc_code: draftData.ifsc_code || '',
          account_holder_name: draftData.account_holder_name || draftData.full_name || 'Host Account',
          upi_id: draftData.upi_id || null,
          is_primary: true,
        }
        : null);

    const finalBankList = hostBankAccounts.length > 0 ? hostBankAccounts : primaryBank ? [primaryBank] : [];

    const roundMoney = (val: number) => Number((Math.round((val || 0) * 100) / 100).toFixed(2));

    const confirmedBookings = await prisma.eventBooking.groupBy({
      by: ['event_id'],
      where: {
        event: { host_id: userId },
        status: { in: ['confirmed', 'checked_in'] },
      },
      _sum: {
        ticket_count: true,
      },
    });

    const bookedTicketsMap = new Map<string, number>();
    for (const b of confirmedBookings) {
      bookedTicketsMap.set(b.event_id, b._sum.ticket_count || 0);
    }

    const formattedEvents = events.map((e) => {
      const ticketCapacitySum = e.ticket_types && e.ticket_types.length > 0
        ? e.ticket_types.reduce((acc, t) => acc + (t.quantity || 0), 0)
        : e.max_participants;
      const totalCapacity = ticketCapacitySum || e.max_participants || 10;

      const ticketsSoldSum = bookedTicketsMap.get(e.event_id) ?? (e.ticket_types && e.ticket_types.length > 0
        ? e.ticket_types.reduce((acc, t) => acc + (t.quantity_sold || 0), 0)
        : e._count.bookings);

      return {
        ...e,
        max_participants: totalCapacity,
        total_tickets: totalCapacity,
        booking_count: ticketsSoldSum,
        tickets_sold_count: ticketsSoldSum,
        seats_remaining: Math.max(0, totalCapacity - ticketsSoldSum),
      };
    });

    return {
      total_events: formattedEvents.length,
      total_bookings: bookings.length,
      total_checkins: totalCheckIns,
      gross_revenue: roundMoney(totalGross),
      platform_commission: roundMoney(totalCommission),
      net_revenue: roundMoney(totalNet),
      total_sales_revenue: roundMoney(totalGross),
      net_payouts: roundMoney(totalNet),
      kyc_status: hostProfile ? hostProfile.status : 'not_submitted',
      host_profile: hostProfile
        ? {
          ...hostProfile,
          draft_data: maskDraftBankDetails(hostProfile.draft_data),
          bank_accounts: hostProfile.bank_accounts.map(sanitizeBankAccount),
        }
        : null,
      bank_account: primaryBank ? sanitizeBankAccount(primaryBank) : null,
      bank_accounts: finalBankList.map(sanitizeBankAccount),
      events: formattedEvents,
      recent_bookings: bookings.map((b) => ({
        booking_id: b.booking_id,
        event_id: b.event_id,
        event_title: b.event?.title || b.snapshot_title || 'Community Event',
        participant_name: b.participant_name || b.user?.name || 'Guest',
        participant_email: b.participant_email || b.user?.email || '',
        ticket_type_id: b.ticket_type_id,
        ticket_count: b.ticket_count || 1,
        ticket_name: b.ticket_type?.name || 'Pass',
        ticket_type: b.ticket_type,
        total_price: b.total_price,
        checked_in: b.checked_in,
        created_at: b.created_at,
      })),
    };
  }

  static async getSettlementDetails(eventId: string, userId: string) {
    const event = await prisma.communityEvent.findUnique({
      where: { event_id: eventId },
      select: { host_id: true },
    });
    if (!event) throw httpError(404, 'Event not found');

    // Settlement figures are sensitive financial data — only the event host or
    // an admin may read them.
    const actor = await prisma.user.findUnique({
      where: { user_id: userId },
      select: { role: true, admin_role: true, admin_role_id: true },
    });
    if (event.host_id !== userId && !hasFullAdminAccess(actor)) {
      throw httpError(403, 'Unauthorized to view this event settlement');
    }

    const bookings = await prisma.eventBooking.findMany({ where: { event_id: eventId } });
    return {
      event_id: eventId,
      total_bookings: bookings.length,
      settlement_amount: bookings.reduce((sum, b) => sum + b.settlement_amount, 0),
    };
  }
}
