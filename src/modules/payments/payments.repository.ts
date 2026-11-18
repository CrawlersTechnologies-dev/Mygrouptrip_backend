import { prisma } from '../../shared/database/prisma.client.js';
import { gen16DigitOrderReference, genOrderId, genUniqueReference } from '../../utils/ids.js';

export class PaymentsRepository {
  static async createPaymentOrder(data: {
    event_id: string;
    user_id: string;
    ticket_type_id: string;
    ticket_count: number;
    amount: number;
    razorpay_order_id: string;
  }) {
    // Release any expired reservations first
    await PaymentsRepository.releaseExpiredReservations().catch(() => { });

    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minute reservation TTL

    return prisma.$transaction(async (tx) => {
      const ticketType = await tx.eventTicketType.findUnique({
        where: { ticket_type_id: data.ticket_type_id },
      });

      if (!ticketType) {
        throw new Error('Selected ticket pass not found');
      }

      const currentAvailable = Math.max(
        0,
        ticketType.quantity - (ticketType.quantity_sold + ticketType.reserved_quantity)
      );

      if (data.ticket_count > currentAvailable) {
        const { metricsTracker } = await import('../../shared/metrics/metricsTracker.js');
        metricsTracker.recordOversellRejection();
        throw new Error(`Only ${currentAvailable} ${currentAvailable === 1 ? 'ticket' : 'tickets'} available right now. Please adjust quantity.`);
      }

      // Reserve quantity for 10 minutes
      await tx.eventTicketType.update({
        where: { ticket_type_id: data.ticket_type_id },
        data: {
          reserved_quantity: { increment: data.ticket_count },
        },
      });

      const order = await tx.paymentOrder.create({
        data: {
          order_id: genOrderId(),
          order_reference: await genUniqueReference('P', async (candidate) => {
            const existing = await tx.paymentOrder.findUnique({
              where: { order_reference: candidate },
              select: { order_id: true },
            });
            return !!existing;
          }),
          event_id: data.event_id,
          user_id: data.user_id,
          ticket_type_id: data.ticket_type_id,
          ticket_count: data.ticket_count,
          amount: data.amount,
          razorpay_order_id: data.razorpay_order_id,
          status: 'created',
          reservation_status: 'reserved',
          expires_at: expiresAt,
        },
      });

      return order;
    });
  }

  static async releaseExpiredReservations(): Promise<number> {
    const now = new Date();
    const expiredOrders = await prisma.paymentOrder.findMany({
      where: {
        reservation_status: 'reserved',
        expires_at: { lt: now },
      },
    });

    if (expiredOrders.length === 0) return 0;

    let releasedCount = 0;
    for (const order of expiredOrders) {
      try {
        await prisma.$transaction(async (tx) => {
          await tx.paymentOrder.update({
            where: { order_id: order.order_id },
            data: {
              reservation_status: 'expired',
              status: 'failed',
            },
          });

          if (order.ticket_type_id) {
            const tt = await tx.eventTicketType.findUnique({ where: { ticket_type_id: order.ticket_type_id } });
            if (tt) {
              const newReserved = Math.max(0, tt.reserved_quantity - order.ticket_count);
              await tx.eventTicketType.update({
                where: { ticket_type_id: order.ticket_type_id },
                data: { reserved_quantity: newReserved },
              });
            }
          }
        });
        releasedCount += 1;

        const { metricsTracker } = await import('../../shared/metrics/metricsTracker.js');
        metricsTracker.recordReservationTimeout();

        // Broadcast inventory update after release
        const latestTicketTypes = await prisma.eventTicketType.findMany({
          where: { event_id: order.event_id },
        });
        const ticketTypesList = latestTicketTypes.map((t) => ({
          ticket_type_id: t.ticket_type_id,
          name: t.name,
          description: t.description || '',
          price: Number(t.price),
          quantity: t.quantity,
          quantity_sold: t.quantity_sold,
          reserved_quantity: t.reserved_quantity,
          available: Math.max(0, t.quantity - (t.quantity_sold + t.reserved_quantity)),
        }));
        const { publishWsEvent } = await import('../../websocket/redisPubSub.js');
        await publishWsEvent('event', order.event_id, {
          type: 'TICKET_AVAILABILITY_UPDATED',
          payload: {
            event_id: order.event_id,
            ticket_types: ticketTypesList,
            total_available: ticketTypesList.reduce((acc, t) => acc + t.available, 0),
          },
        }).catch(() => { });
      } catch {
        /* ignore */
      }
    }

    return releasedCount;
  }

  static async recordTransaction(data: {
    order_id: string;
    payment_id: string;
    razorpay_signature: string;
    amount: number;
    currency?: string;
  }) {
    return prisma.paymentTransaction.create({
      data: {
        order_id: data.order_id,
        payment_id: data.payment_id,
        razorpay_signature: data.razorpay_signature,
        amount: data.amount,
        currency: data.currency || 'INR',
        status: 'success',
      },
    });
  }
}
