import { env } from '../../config/env.js';
import { CashfreePaymentProvider } from './providers/cashfree.provider.js';
import { RazorpayPaymentProvider } from './providers/razorpay.provider.js';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../shared/errors/http-error.js';

export class WebhookService {
  private static cashfreeProvider = new CashfreePaymentProvider();
  private static razorpayProvider = new RazorpayPaymentProvider();

  static async handleCashfreeWebhook(rawBody: string, signature?: string, timestamp?: string, payload?: any) {
    const cashfreeSecret = (env.CASHFREE_CLIENT_SECRET || process.env.CASHFREE_CLIENT_SECRET || '').trim();
    const cashfreeClientId = (env.CASHFREE_CLIENT_ID || process.env.CASHFREE_CLIENT_ID || '').trim();
    const configuredProvider = (env.PAYMENT_GATEWAY_PROVIDER || process.env.PAYMENT_GATEWAY_PROVIDER || 'razorpay').toLowerCase();

    if (!cashfreeSecret || !cashfreeClientId || configuredProvider !== 'cashfree') {
      throw httpError(503, 'Cashfree webhook endpoint is disabled: Cashfree gateway is inactive or unconfigured. Active gateway is Razorpay.');
    }

    if (!signature) {
      throw httpError(401, 'Invalid or missing Cashfree webhook signature');
    }

    const isValid = this.cashfreeProvider.verifyWebhookSignature(rawBody, signature, cashfreeSecret, timestamp);
    if (!isValid) {
      throw httpError(401, 'Invalid Cashfree webhook signature');
    }

    // Refund deliveries must not share the payment-level idempotency marker:
    // several partial refunds can belong to one payment. Re-read the complete
    // provider refund list so retries and out-of-order deliveries are harmless.
    const signedPayload = JSON.parse(rawBody);
    if (String(signedPayload?.type || '').startsWith('REFUND_')) {
      const orderId = signedPayload?.data?.refund?.order_id || signedPayload?.data?.order?.order_id;
      if (typeof orderId !== 'string' || !orderId) throw httpError(400, 'Refund webhook is missing its order reference.');
      const { PayoutRefundsService } = await import('../agency/payout-refunds.service.js');
      const bookings = await prisma.booking.findMany({ where: { provider_order_id: orderId, settlement_route: 'CASHFREE_PAYOUTS' }, include: { items: true } });
      for (const departureId of new Set(bookings.flatMap(booking => booking.items.map(item => item.departure_id)))) if (departureId) await PayoutRefundsService.forDeparture(departureId);
      const { EventRefundService } = await import('../bookings/event-refund.service.js');
      await EventRefundService.syncOrder(orderId);
      return { status: 'ok', received: true };
    }

    const eventType = payload?.type || 'PAYMENT_SUCCESS_WEBHOOK';
    const orderData = payload?.data?.order;
    const paymentData = payload?.data?.payment;
    const orderId = orderData?.order_id || payload?.order_id;
    const paymentId = paymentData?.cf_payment_id ? String(paymentData.cf_payment_id) : (payload?.reference_id || undefined);
    const paymentStatus = paymentData?.payment_status || payload?.txStatus;

    // Idempotency Protection Check
    const webhookEventId = `cf_evt_${paymentId || orderId}_${eventType}`;
    if (webhookEventId) {
      const existingLog = await prisma.webhookIdempotencyLog.findUnique({
        where: { event_id: webhookEventId },
      });
      if (existingLog) {
        return { status: 'ok', received: true, idempotent_duplicate: true };
      }
      try {
        await prisma.webhookIdempotencyLog.create({
          data: {
            event_id: webhookEventId,
            event_type: eventType,
            provider: 'cashfree',
            payload: payload || {},
          },
        });
      } catch {
        return { status: 'ok', received: true, idempotent_duplicate: true };
      }
    }

    // A failed or dropped attempt is not final: Cashfree lets the traveller retry within the same order,
    // so the seat hold is left to expire on its own TTL instead of being cancelled here.
    if ((eventType === 'PAYMENT_SUCCESS_WEBHOOK' || paymentStatus === 'SUCCESS') && orderId) {
      try {
        // Both paths re-check the order with Cashfree before confirming it.
        const tourBooking = await prisma.booking.findUnique({ where: { provider_order_id: orderId } });
        if (tourBooking) {
          const { TourBookingService } = await import('../tours/tour-booking.service.js');
          await TourBookingService.fulfillFromWebhook(orderId, paymentId);
        } else {
          const { PaymentsService } = await import('./payments.service.js');
          await PaymentsService.fulfillOrder(orderId, paymentId, undefined, true);
        }
      } catch (err) {
        // Drop the idempotency marker so Cashfree's retry of this event is processed, not skipped.
        await prisma.webhookIdempotencyLog.delete({ where: { event_id: webhookEventId } }).catch(() => { });
        throw err;
      }
    }

    return { status: 'ok', received: true };
  }

  static async handleRazorpayWebhook(rawBody: string, signature?: string, payload?: any) {
    const webhookSecret = (
      process.env.RAZORPAY_WEBHOOK_SECRET ||
      env.RAZORPAY_WEBHOOK_SECRET ||
      ''
    ).trim();

    if (!webhookSecret) {
      throw httpError(500, 'Razorpay webhook secret is missing from deployment environment');
    }
    if (!signature) {
      throw httpError(401, 'Missing Razorpay webhook signature');
    }
    const isValid = this.razorpayProvider.verifyWebhookSignature(rawBody, signature, webhookSecret);
    if (!isValid) {
      throw httpError(401, 'Invalid Razorpay webhook signature');
    }

    // Idempotency Protection Check
    const webhookEventId = payload?.event_id || payload?.id || (payload?.payload?.payment?.entity?.id ? `evt_${payload.payload.payment.entity.id}` : null);
    if (webhookEventId) {
      const existingLog = await prisma.webhookIdempotencyLog.findUnique({
        where: { event_id: webhookEventId },
      });
      if (existingLog) {
        return { status: 'ok', received: true, idempotent_duplicate: true };
      }
      try {
        await prisma.webhookIdempotencyLog.create({
          data: {
            event_id: webhookEventId,
            event_type: payload?.event || 'unknown',
            provider: 'razorpay',
            payload: payload || {},
          },
        });
      } catch {
        return { status: 'ok', received: true, idempotent_duplicate: true };
      }
    }

    const event = payload?.event;
    if (event === 'payment.captured' || event === 'order.paid') {
      const paymentEntity = payload?.payload?.payment?.entity;
      const razorpayOrderId = paymentEntity?.order_id || payload?.payload?.order?.entity?.id;
      const razorpayPaymentId = paymentEntity?.id;

      if (razorpayOrderId) {
        const { PaymentsService } = await import('./payments.service.js');
        await PaymentsService.fulfillOrder(razorpayOrderId, razorpayPaymentId, undefined, true).catch(() => { });
        const { TourBookingService } = await import('../tours/tour-booking.service.js');
        await TourBookingService.fulfillFromWebhook(razorpayOrderId, razorpayPaymentId).catch(() => { });
      }
    } else if (event === 'payment.failed') {
      const paymentEntity = payload?.payload?.payment?.entity;
      const razorpayOrderId = paymentEntity?.order_id;

      if (razorpayOrderId) {
        const booking = await prisma.eventBooking.findFirst({
          where: { razorpay_order_id: razorpayOrderId },
        }).catch(() => null);

        if (booking && (booking.status === 'pending' || booking.status === 'PENDING_PAYMENT')) {
          await prisma.eventBooking.update({
            where: { booking_id: booking.booking_id },
            data: {
              status: 'cancelled',
              payment_status: 'failed',
            },
          }).catch(() => null);
        }

        // Handle Tour Booking failure & release seat holds
        const tourBooking = await prisma.booking.findFirst({
          where: { provider_order_id: razorpayOrderId },
        }).catch(() => null);

        if (tourBooking && tourBooking.status === 'PENDING_PAYMENT') {
          await prisma.booking.update({
            where: { booking_id: tourBooking.booking_id },
            data: { status: 'CANCELLED' },
          }).catch(() => null);

          if (tourBooking.seat_hold_id) {
            await prisma.seatHold.delete({
              where: { hold_id: tourBooking.seat_hold_id },
            }).catch(() => null);
          }
        }

        // Fail-closed state machine: mark order failed and cancel reserved inventory hold
        await prisma.paymentOrder.updateMany({
          where: { razorpay_order_id: razorpayOrderId, status: 'created' },
          data: { status: 'failed', reservation_status: 'cancelled' },
        }).catch(() => null);
      }
    }

    return { status: 'ok', received: true };
  }
}
