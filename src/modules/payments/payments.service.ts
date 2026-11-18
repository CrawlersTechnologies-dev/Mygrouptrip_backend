import { CashfreePaymentProvider } from './providers/cashfree.provider.js';
import { RazorpayPaymentProvider } from './providers/razorpay.provider.js';
import {
  IPaymentProvider,
  CreateOrderParams,
  ValidateBankAccountParams,
  CreateRefundParams,
  CreateRefundResult,
} from './providers/payment-provider.interface.js';
import { PaymentVerifier } from './payment-verifier.js';
import { PaymentLedger } from './payment-ledger.js';
import { WebhookService } from './webhook.service.js';
import { PaymentsRepository } from './payments.repository.js';
import { isTerminalUnpayableOrder } from './payment-order-status.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { assertUserCannotBookOwnBusinessInventory } from '../../shared/auth/rbac.service.js';
import { env } from '../../config/env.js';
import { BOOKING_STATUSES, PAYMENT_STATUSES, normalizeRole } from '../../utils/roles.js';
import { genBookingReference, genTicketCode, genTicketId, genId, genUniqueReference } from '../../utils/ids.js';

export class PaymentsService {
  private static cashfreeProvider = new CashfreePaymentProvider();
  private static razorpayProvider = new RazorpayPaymentProvider();

  /**
   * Returns active provider.
   * Active: Razorpay (Default) | Cashfree (Configured via env)
   */
  static getActiveProvider(): IPaymentProvider {
    if ((env.PAYMENT_GATEWAY_PROVIDER || 'cashfree').toLowerCase() !== 'cashfree') {
      throw httpError(503, 'New payments require Cashfree. Please contact support.');
    }
    return this.cashfreeProvider;
  }

  static async createGatewayOrder(params: CreateOrderParams) {
    const provider = this.getActiveProvider();
    return provider.createOrder(params);
  }

  static verifySignature(orderId: string, paymentId: string, signature: string): boolean {
    const provider = this.getActiveProvider();
    if (provider.name === 'cashfree') {
      return provider.verifyPaymentSignature(orderId, paymentId, signature);
    }
    return PaymentVerifier.verifySignature(orderId, paymentId, signature);
  }

  static async getCashfreeOrderPayment(gatewayOrderId: string) {
    return this.cashfreeProvider.getVerifiedOrderPayment(gatewayOrderId);
  }

  static getProvider(name?: string): IPaymentProvider {
    if (name?.toLowerCase() === 'cashfree') return this.cashfreeProvider;
    if (name?.toLowerCase() === 'razorpay') return this.razorpayProvider;
    return this.getActiveProvider();
  }

  static async validateBankAccount(params: ValidateBankAccountParams, providerName = 'cashfree') {
    const { CashfreeSecureIdClient } = await import('../../integrations/cashfree/secure-id/client.js');
    return new CashfreeSecureIdClient().validateBankAccount(params);
  }

  static async executeRefund(params: CreateRefundParams, providerName?: string): Promise<CreateRefundResult> {
    const provider = providerName ? this.getProvider(providerName) : this.getActiveProvider();
    if (provider.createRefund) {
      return provider.createRefund(params);
    }
    throw httpError(501, `Refunds not supported by payment provider: ${provider.name}`);
  }

  static async fetchRefund(orderId: string, refundId: string, providerName?: string): Promise<CreateRefundResult | null> {
    const provider = providerName ? this.getProvider(providerName) : this.getActiveProvider();
    if (provider.getRefund) {
      return provider.getRefund(orderId, refundId);
    }
    throw httpError(501, `Refund status checks are not supported by payment provider: ${provider.name}. Check the gateway dashboard.`);
  }

  static calculateBreakdown(totalPrice: number, platformRate = 0.05) {
    return PaymentLedger.calculateBreakdown(totalPrice, platformRate);
  }

  static async recordOrder(data: {
    event_id: string;
    user_id: string;
    ticket_type_id: string;
    ticket_count: number;
    amount: number;
    razorpay_order_id: string;
  }) {
    return PaymentsRepository.createPaymentOrder(data);
  }

  static async recordTransaction(data: {
    order_id: string;
    payment_id: string;
    razorpay_signature: string;
    amount: number;
    currency?: string;
  }) {
    return PaymentsRepository.recordTransaction(data);
  }

  static async handleWebhook(rawBody: string, signature?: string, payload?: any) {
    return WebhookService.handleRazorpayWebhook(rawBody, signature, payload);
  }

  static async fulfillOrder(
    rzpOrderId: string,
    razorpayPaymentId?: string,
    razorpaySignature?: string,
    isWebhookVerified = false
  ) {
    const startTime = Date.now();

    const initialOrder = await prisma.paymentOrder.findUnique({
      where: { razorpay_order_id: rzpOrderId },
    });

    if (!initialOrder) {
      throw httpError(404, 'Payment order not found');
    }

    // 1. Authoritative check: new Tour Operator orders have trip_id != null
    const isNewTourOperatorOrder = initialOrder.trip_id != null;

    // 2. Narrow historical fallback: trip_id is null AND event_id matches an existing Trip in prisma.trip
    let isLegacyTourOperatorOrder = false;
    if (!isNewTourOperatorOrder && initialOrder.event_id) {
      const tripMatch = await prisma.trip.findUnique({
        where: { trip_id: initialOrder.event_id },
        select: { trip_id: true },
      }).catch(() => null);
      isLegacyTourOperatorOrder = Boolean(tripMatch);
    }

    if (isNewTourOperatorOrder || isLegacyTourOperatorOrder) {
      const { AgencyBookingService } = await import('../agency/agency-booking.service.js');
      return AgencyBookingService.verifyAgencyTripPayment({
        trip_id: initialOrder.trip_id || initialOrder.event_id,
        order_id: initialOrder.order_id,
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: razorpayPaymentId,
        razorpay_signature: razorpaySignature,
        payment_id: razorpayPaymentId,
        signature: razorpaySignature,
        user_id: initialOrder.user_id,
        is_webhook_verified: isWebhookVerified,
      });
    }

    // Provider I/O stays outside the inventory transaction. Re-bind the proof to the locked row below.
    let cashfreeProof: Awaited<ReturnType<typeof PaymentsService.getCashfreeOrderPayment>> | undefined;
    if (initialOrder.payment_provider === 'cashfree' && initialOrder.amount > 0 && normalizeRole(initialOrder.status) !== PAYMENT_STATUSES.PAID) {
      cashfreeProof = await this.getCashfreeOrderPayment(rzpOrderId);
      if (cashfreeProof.orderStatus !== PAYMENT_STATUSES.PAID || !cashfreeProof.paymentId ||
        cashfreeProof.amountInPaise !== Math.round(initialOrder.amount * 100) || cashfreeProof.currency !== 'INR') {
        throw httpError(409, 'Payment confirmation is pending or does not match this booking. Please check My Tickets.');
      }
    }

    const result = await prisma.$transaction(async (tx) => {
      // 1. Acquire pessimistic row-level lock on paymentOrder to serialize concurrent requests
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT order_id FROM payment_orders WHERE razorpay_order_id = ${rzpOrderId} FOR UPDATE`;
      }

      const order = await tx.paymentOrder.findUnique({
        where: { razorpay_order_id: rzpOrderId },
      });

      if (!order) {
        throw httpError(404, 'Payment order not found');
      }

      // Idempotency check: if order is ALREADY paid, return existing result without double-incrementing!
      if (order.status === 'paid') {
        return {
          verified: true,
          status: BOOKING_STATUSES.CONFIRMED,
          payment_status: PAYMENT_STATUSES.PAID,
          idempotent: true,
          booking_id: order.booking_id,
          message: 'Payment already processed and verified.',
        };
      }

      // Fail-closed state machine check: Do not fulfill an already cancelled or failed order.
      // A paid order whose hold lapsed is still honoured; payment proof and the stock check below decide.
      if (isTerminalUnpayableOrder(order)) {
        throw httpError(409, `Payment order is in terminal state: ${order.status}`);
      }

      if (order.amount > 0) {
        const provider = order.payment_provider || 'razorpay';
        if (provider === 'cashfree') {
          const payment = cashfreeProof;
          if (!payment || order.order_id !== initialOrder.order_id || order.razorpay_order_id !== rzpOrderId ||
            payment.orderStatus !== PAYMENT_STATUSES.PAID || !payment.paymentId ||
            payment.amountInPaise !== Math.round(order.amount * 100) || payment.currency !== 'INR') {
            throw httpError(409, 'Payment confirmation is pending or does not match this booking. Please check My Tickets.');
          }
          razorpayPaymentId = payment.paymentId;
        } else {
          if (!razorpayPaymentId || (!isWebhookVerified && (!razorpaySignature ||
            !this.getProvider('razorpay').verifyPaymentSignature(rzpOrderId, razorpayPaymentId, razorpaySignature)))) {
            throw httpError(400, 'Payment verification failed: a valid payment signature is required.');
          }
          const { TourPaymentService } = await import('../tours/tour-payment.service.js');
          await TourPaymentService.requireCapturedPayment(razorpayPaymentId, rzpOrderId, BigInt(Math.round(order.amount * 100)), 'INR');
        }
      }

      // Atomic Capacity Check with row lock (Oversell Protection)
      if (order.ticket_type_id) {
        if (typeof tx.$queryRaw === 'function') {
          await tx.$queryRaw`SELECT ticket_type_id FROM event_ticket_types WHERE ticket_type_id = ${order.ticket_type_id} FOR UPDATE`;
        }
        const ticketType = await tx.eventTicketType.findUnique({ where: { ticket_type_id: order.ticket_type_id } });
        if (ticketType && (ticketType.quantity_sold + order.ticket_count > ticketType.quantity)) {
          throw httpError(400, 'Ticket capacity sold out');
        }
      }

      // Step A: Mark PaymentOrder as Paid
      await tx.paymentOrder.update({
        where: { razorpay_order_id: rzpOrderId },
        data: {
          status: PAYMENT_STATUSES.PAID.toLowerCase(),
          provider_payment_id: razorpayPaymentId || null,
          paid_at: new Date(),
        },
      });

      const user = await tx.user.findUnique({ where: { user_id: order.user_id } });
      const event = await tx.communityEvent.findUnique({ where: { event_id: order.event_id } });

      if (event) {
        // Authorization: Prevent payment fulfillment bypass for own inventory
        await assertUserCannotBookOwnBusinessInventory(order.user_id, {
          ownerUserId: event.host_id,
          resourceType: 'event',
        });
      }

      const ticketType = await tx.eventTicketType.findUnique({ where: { ticket_type_id: order.ticket_type_id } });

      const unitPrice = ticketType ? Number(ticketType.price) : 0;
      const commissionRate = event?.commission_rate || 5.0;
      const commissionAmount = Number(((order.amount * commissionRate) / 100).toFixed(2));
      const settlementAmount = Number((order.amount - commissionAmount).toFixed(2));
      const qr_code_hash = `pass_${Date.now()}_${order.user_id.slice(-6)}`;

      // Step B: Upsert EventBooking Ownership Pass
      const booking = await tx.eventBooking.upsert({
        where: {
          booking_id: `bk_${order.event_id}_${order.user_id}_${order.ticket_type_id}`,
        },
        create: {
          booking_id: `bk_${order.event_id}_${order.user_id}_${order.ticket_type_id}`,
          order_reference: order.order_reference,
          booking_reference: await genUniqueReference('B', async (candidate) => {
            const existing = await tx.eventBooking.findUnique({
              where: { booking_reference: candidate },
              select: { booking_id: true },
            });
            return !!existing;
          }),
          event_id: order.event_id,
          user_id: order.user_id,
          ticket_type_id: order.ticket_type_id,
          ticket_count: order.ticket_count,
          unit_price_snapshot: unitPrice,
          total_price: order.amount,
          commission_amount: commissionAmount,
          settlement_amount: settlementAmount,
          status: 'confirmed',
          payment_status: 'completed',
          payment_provider: order.payment_provider || undefined,
          razorpay_order_id: rzpOrderId,
          payment_id: razorpayPaymentId || null,
          qr_code_hash,
          snapshot_title: event?.title || 'Community Event',
          snapshot_venue: event?.venue_name || '',
          snapshot_start_date: event?.start_date || '',
          snapshot_start_time: event?.start_time || '09:00',
          participant_name: (user?.name || '').trim(),
          participant_email: (user?.email || '').trim(),
          participant_phone: user?.phone || '',
        },
        update: {
          ticket_count: { increment: order.ticket_count },
          total_price: { increment: order.amount },
          commission_amount: { increment: commissionAmount },
          settlement_amount: { increment: settlementAmount },
          payment_id: razorpayPaymentId || undefined,
          payment_provider: order.payment_provider || undefined,
          status: BOOKING_STATUSES.CONFIRMED.toLowerCase(),
          payment_status: PAYMENT_STATUSES.COMPLETED.toLowerCase(),
        },
      });

      // Step C: Link PaymentOrder to EventBooking Pass
      await tx.paymentOrder.update({
        where: { razorpay_order_id: rzpOrderId },
        data: { booking_id: booking.booking_id },
      });

      // Step D: Create TicketBatch (1:1 with PaymentOrder)
      const batch = await tx.ticketBatch.create({
        data: {
          batch_id: genId('batch', 12),
          booking_id: booking.booking_id,
          payment_order_id: order.order_id,
          quantity: order.ticket_count,
        },
      });

      // Step E: Generate Individual Per-Seat Attendee Tickets with unique QR codes
      const attendeeTicketsData = Array.from({ length: order.ticket_count }).map((_, idx) => {
        const tktCode = genTicketCode();
        return {
          ticket_id: genTicketId(),
          ticket_code: tktCode,
          batch_id: batch.batch_id,
          booking_id: booking.booking_id,
          event_id: order.event_id,
          ticket_type_id: order.ticket_type_id,
          user_id: order.user_id,
          qr_code_hash: `qr_${tktCode}_${order.user_id.slice(-4)}_${idx}`,
          attendee_name: idx === 0 ? (user?.name || '').trim() : null,
          attendee_email: idx === 0 ? (user?.email || '').trim() : null,
          ticket_status: 'active',
        };
      });

      await tx.attendeeTicket.createMany({
        data: attendeeTicketsData,
      });

      // Step F: Increment Ticket Inventory Count and decrement Reserved Quantity
      if (order.ticket_type_id) {
        const tt = await tx.eventTicketType.findUnique({ where: { ticket_type_id: order.ticket_type_id } });
        const curReserved = tt?.reserved_quantity || 0;
        const newReserved = Math.max(0, curReserved - order.ticket_count);
        await tx.eventTicketType.update({
          where: { ticket_type_id: order.ticket_type_id },
          data: {
            quantity_sold: { increment: order.ticket_count },
            reserved_quantity: newReserved,
          },
        });
      }

      await tx.paymentOrder.update({
        where: { razorpay_order_id: rzpOrderId },
        data: {
          status: 'paid',
          reservation_status: 'confirmed',
        },
      });

      return {
        verified: true,
        status: BOOKING_STATUSES.CONFIRMED,
        payment_status: PAYMENT_STATUSES.PAID,
        booking_id: booking.booking_id,
        batch_id: batch.batch_id,
        total_tickets: booking.ticket_count,
      };
    });

    const durationMs = Date.now() - startTime;
    const { metricsTracker } = await import('../../shared/metrics/metricsTracker.js');
    metricsTracker.recordPaymentLatency(durationMs);

    try {
      const order = await prisma.paymentOrder.findUnique({
        where: { razorpay_order_id: rzpOrderId },
        select: { event_id: true },
      });
      const { EventsService } = await import('../events/events.service.js');
      if (order?.event_id) {
        await EventsService.evictEventCache(order.event_id).catch(() => { });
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
          available: Math.max(0, t.quantity - t.quantity_sold),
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
      } else {
        await EventsService.evictEventCache().catch(() => { });
      }
    } catch {
      /* ignore */
    }

    return result;
  }

  /**
   * Automated server-side payment order reconciliation.
   * Checks payment gateway directly to resolve pending/dropped payments and fulfills or marks failed.
   */
  static async reconcilePaymentOrder(orderId: string, userId?: string) {
    const order = await prisma.paymentOrder.findFirst({
      where: {
        OR: [
          { order_id: orderId },
          { razorpay_order_id: orderId },
        ],
        ...(userId ? { user_id: userId } : {}),
      },
    });

    if (!order) {
      throw httpError(404, 'Payment order not found');
    }

    if (order.status === 'paid') {
      return {
        reconciled: true,
        status: 'PAID',
        booking_id: order.booking_id || order.order_id,
        message: 'Order is already fulfilled and confirmed.',
      };
    }

    if (order.status === 'failed' || order.status === 'cancelled') {
      return {
        reconciled: false,
        status: order.status.toUpperCase(),
        booking_id: order.order_id,
        message: `Order is in terminal status: ${order.status}`,
      };
    }

    // Cashfree: fulfillOrder confirms only if Cashfree reports the order PAID for the exact amount.
    if (order.payment_provider === 'cashfree' && order.razorpay_order_id) {
      try {
        const fulfillment = await this.fulfillOrder(order.razorpay_order_id, undefined, undefined, true);
        return {
          reconciled: true,
          status: 'PAID',
          fulfillment,
          message: 'Payment verified and recovered directly from gateway.',
        };
      } catch {
        /* not paid (yet) or gateway unreachable: proceed to expiration check */
      }
    } else if (order.razorpay_order_id && !order.razorpay_order_id.startsWith('free_')) {
      try {
        const provider = this.getProvider('razorpay') as any;
        if (typeof provider.fetchOrderPayments === 'function') {
          const paymentsResponse = await provider.fetchOrderPayments(order.razorpay_order_id);
          const items = paymentsResponse?.items || [];
          const capturedPayment = items.find((p: any) => p.status === 'captured');

          if (capturedPayment) {
            const fulfillment = await this.fulfillOrder(order.razorpay_order_id, capturedPayment.id, undefined, true);
            return {
              reconciled: true,
              status: 'PAID',
              payment_id: capturedPayment.id,
              fulfillment,
              message: 'Payment verified and recovered directly from gateway.',
            };
          }

          const failedPayment = items.find((p: any) => p.status === 'failed');
          if (failedPayment && items.length === 1) {
            await prisma.paymentOrder.update({
              where: { order_id: order.order_id },
              data: { status: 'failed', reservation_status: 'cancelled' },
            }).catch(() => { });
            return {
              reconciled: false,
              status: 'FAILED',
              message: 'Payment attempt was marked failed by gateway.',
            };
          }
        }
      } catch {
        /* proceed to expiration check */
      }
    }

    // Check expiration
    if (order.expires_at && new Date(order.expires_at) < new Date()) {
      await prisma.paymentOrder.update({
        where: { order_id: order.order_id },
        data: { status: 'expired', reservation_status: 'expired' },
      }).catch(() => { });
      return {
        reconciled: false,
        status: 'EXPIRED',
        message: 'Payment session has expired.',
      };
    }

    return {
      reconciled: false,
      status: 'PENDING',
      message: 'Payment is still pending on gateway.',
    };
  }
}
