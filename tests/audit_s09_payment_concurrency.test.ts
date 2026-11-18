import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { WebhookService } from '../src/modules/payments/webhook.service.js';
import { TourPaymentService } from '../src/modules/tours/tour-payment.service.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { AgencyBookingService } from '../src/modules/agency/agency-booking.service.js';
import { BookingsSweeper } from '../src/modules/bookings/bookings.sweeper.js';

describe('Audit S09 — Payment Recovery, Webhook Concurrency & Idempotency', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.trip, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.booking, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.eventTicketType, 'findMany').mockResolvedValue([]);
  });

  // --------------------------------------------------------------------------
  // 1. Concurrent Duplicate Razorpay Webhook Deliveries
  // --------------------------------------------------------------------------
  it('[S09-01] handles concurrent duplicate Razorpay webhooks atomically via idempotency log', async () => {
    vi.spyOn((WebhookService as any).razorpayProvider, 'verifyWebhookSignature').mockReturnValue(true);
    const fulfillSpy = vi.spyOn(PaymentsService, 'fulfillOrder').mockResolvedValue({} as any);

    let createdCount = 0;
    vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.webhookIdempotencyLog, 'create').mockImplementation(async () => {
      createdCount++;
      if (createdCount > 1) {
        // Simulate Postgres P2002 unique constraint error on concurrent second insert
        const err = new Error('Unique constraint failed on the fields: (`event_id`)');
        (err as any).code = 'P2002';
        throw err;
      }
      return {} as any;
    });

    const payload = {
      event_id: 'evt_concurrent_123',
      event: 'order.paid',
      payload: {
        payment: { entity: { id: 'pay_concurrent_1', order_id: 'order_concurrent_1' } },
      },
    };

    // Dispatch two concurrent webhook deliveries
    const [res1, res2] = await Promise.all([
      WebhookService.handleRazorpayWebhook(JSON.stringify(payload), 'mock_sig', payload),
      WebhookService.handleRazorpayWebhook(JSON.stringify(payload), 'mock_sig', payload),
    ]);

    const successful = [res1, res2].filter((r) => !r.idempotent_duplicate);
    const duplicates = [res1, res2].filter((r) => r.idempotent_duplicate);

    expect(successful).toHaveLength(1);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0].idempotent_duplicate).toBe(true);
    // Order fulfillment was only called once!
    expect(fulfillSpy).toHaveBeenCalledTimes(1);
  });

  // --------------------------------------------------------------------------
  // 2. Fail-Closed Inventory Release on payment.failed Webhook
  // --------------------------------------------------------------------------
  it('[S09-02] payment.failed webhook marks order failed, cancels bookings and frees reserved inventory', async () => {
    vi.spyOn((WebhookService as any).razorpayProvider, 'verifyWebhookSignature').mockReturnValue(true);

    const mockEventBooking = {
      booking_id: 'bk_event_fail_1',
      status: 'pending',
    };
    const mockTourBooking = {
      booking_id: 'bk_tour_fail_1',
      status: 'PENDING_PAYMENT',
      seat_hold_id: 'hold_tour_fail_1',
    };

    vi.spyOn(prisma.eventBooking, 'findFirst').mockResolvedValue(mockEventBooking as any);
    const eventBookingUpdateSpy = vi.spyOn(prisma.eventBooking, 'update').mockResolvedValue({} as any);

    vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(mockTourBooking as any);
    const tourBookingUpdateSpy = vi.spyOn(prisma.booking, 'update').mockResolvedValue({} as any);
    const seatHoldDeleteSpy = vi.spyOn(prisma.seatHold, 'delete').mockResolvedValue({} as any);

    const paymentOrderUpdateManySpy = vi.spyOn(prisma.paymentOrder, 'updateMany').mockResolvedValue({ count: 1 } as any);
    vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.webhookIdempotencyLog, 'create').mockResolvedValue({} as any);

    const payload = {
      event_id: 'evt_fail_999',
      event: 'payment.failed',
      payload: {
        payment: { entity: { id: 'pay_fail_999', order_id: 'order_fail_999' } },
      },
    };

    const res = await WebhookService.handleRazorpayWebhook(JSON.stringify(payload), 'mock_sig', payload);
    expect(res.status).toBe('ok');

    expect(eventBookingUpdateSpy).toHaveBeenCalledWith({
      where: { booking_id: 'bk_event_fail_1' },
      data: { status: 'cancelled', payment_status: 'failed' },
    });

    expect(tourBookingUpdateSpy).toHaveBeenCalledWith({
      where: { booking_id: 'bk_tour_fail_1' },
      data: { status: 'CANCELLED' },
    });

    expect(seatHoldDeleteSpy).toHaveBeenCalledWith({
      where: { hold_id: 'hold_tour_fail_1' },
    });

    // Both status and reservation_status are updated to release held seats immediately
    expect(paymentOrderUpdateManySpy).toHaveBeenCalledWith({
      where: { razorpay_order_id: 'order_fail_999', status: 'created' },
      data: { status: 'failed', reservation_status: 'cancelled' },
    });
  });

  // --------------------------------------------------------------------------
  // 3. Row-Level Locking & Idempotent fulfillOrder (Event Orders)
  // --------------------------------------------------------------------------
  it('[S09-03] fulfillOrder acquires row-level lock and returns idempotent receipt if already paid', async () => {
    const rawQueryCalls: string[] = [];
    const mockTx = {
      $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
        rawQueryCalls.push(strings.join(''));
        return [];
      }),
      paymentOrder: {
        findUnique: vi.fn().mockResolvedValue({
          order_id: 'order_evt_1',
          razorpay_order_id: 'rzp_evt_1',
          status: 'paid',
          booking_id: 'bk_evt_1',
          amount: 500,
        }),
        update: vi.fn(),
      },
      eventTicketType: {
        findUnique: vi.fn(),
        update: vi.fn(),
      },
    };

    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
    vi.spyOn(prisma.paymentOrder, 'findUnique').mockResolvedValue({
      order_id: 'order_evt_1',
      razorpay_order_id: 'rzp_evt_1',
      status: 'created',
      trip_id: null,
      event_id: 'event_123',
    } as any);

    // Initial check passes, but inside tx (under row lock) the order is already 'paid'
    const result = await PaymentsService.fulfillOrder('rzp_evt_1', 'pay_123', 'sig_123', true);

    expect(result.verified).toBe(true);
    expect(result.idempotent).toBe(true);
    expect(result.booking_id).toBe('bk_evt_1');
    expect(mockTx.paymentOrder.update).not.toHaveBeenCalled();
    // Verify row-level lock was acquired
    expect(rawQueryCalls.some((q) => q.includes('FOR UPDATE'))).toBe(true);
  });

  // --------------------------------------------------------------------------
  // 4. Fail-Closed State Machine Guard in fulfillOrder
  // --------------------------------------------------------------------------
  it('[S09-04] fulfillOrder rejects orders in terminal failed, cancelled or expired states', async () => {
    const mockTx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      paymentOrder: {
        findUnique: vi.fn().mockResolvedValue({
          order_id: 'order_evt_failed',
          razorpay_order_id: 'rzp_evt_failed',
          status: 'failed',
          amount: 500,
        }),
      },
    };

    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
    vi.spyOn(prisma.paymentOrder, 'findUnique').mockResolvedValue({
      order_id: 'order_evt_failed',
      razorpay_order_id: 'rzp_evt_failed',
      status: 'failed',
      trip_id: null,
      event_id: 'event_123',
    } as any);

    await expect(
      PaymentsService.fulfillOrder('rzp_evt_failed', 'pay_123', 'sig_123', true)
    ).rejects.toThrow(/Payment order is in terminal state: failed/);
  });

  // --------------------------------------------------------------------------
  // 5. Oversell Capacity Check Under Concurrency in fulfillOrder
  // --------------------------------------------------------------------------
  it('[S09-05] fulfillOrder aborts and prevents overselling if ticket capacity exceeded', async () => {
    vi.spyOn(TourPaymentService, 'requireCapturedPayment').mockResolvedValue(undefined);
    const mockTx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      paymentOrder: {
        findUnique: vi.fn().mockResolvedValue({
          order_id: 'order_oversell',
          razorpay_order_id: 'rzp_oversell',
          status: 'created',
          amount: 500,
          ticket_type_id: 'tt_limited',
          ticket_count: 5,
        }),
        update: vi.fn(),
      },
      eventTicketType: {
        findUnique: vi.fn().mockResolvedValue({
          ticket_type_id: 'tt_limited',
          quantity: 10,
          quantity_sold: 8, // 8 + 5 = 13 > 10!
        }),
      },
    };

    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
    vi.spyOn(prisma.paymentOrder, 'findUnique').mockResolvedValue({
      order_id: 'order_oversell',
      razorpay_order_id: 'rzp_oversell',
      status: 'created',
      trip_id: null,
      event_id: 'event_123',
    } as any);

    await expect(
      PaymentsService.fulfillOrder('rzp_oversell', 'pay_123', 'sig_123', true)
    ).rejects.toThrow(/Ticket capacity sold out/);

    expect(mockTx.paymentOrder.update).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // 6. Row-Level Locking & Idempotent verifyAgencyTripPayment
  // --------------------------------------------------------------------------
  it('[S09-06] verifyAgencyTripPayment acquires row lock and idempotently returns existing confirmation', async () => {
    const rawQueryCalls: string[] = [];
    const mockTx = {
      $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
        rawQueryCalls.push(strings.join(''));
        return [];
      }),
      paymentOrder: {
        findFirst: vi.fn().mockResolvedValue({
          order_id: 'agency_order_1',
          razorpay_order_id: 'rzp_agency_1',
          status: 'paid',
          reservation_status: 'confirmed',
          amount: 15000,
          ticket_count: 2,
          event_id: 'trip_100',
        }),
        update: vi.fn(),
      },
      trip: {
        findUnique: vi.fn().mockResolvedValue({
          trip_id: 'trip_100',
          name: 'Himalayan Expedition',
        }),
      },
    };

    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValue({
      order_id: 'agency_order_1',
      razorpay_order_id: 'rzp_agency_1',
      status: 'paid',
      reservation_status: 'confirmed',
      amount: 15000,
      ticket_count: 2,
      event_id: 'trip_100',
    } as any);

    const result = await AgencyBookingService.verifyAgencyTripPayment({
      trip_id: 'trip_100',
      razorpay_order_id: 'rzp_agency_1',
      user_id: 'usr_traveler_1',
      is_webhook_verified: true,
    });

    expect(result.verified).toBe(true);
    expect(result.idempotent).toBe(true);
    expect(result.status).toBe('CONFIRMED');
    expect(mockTx.paymentOrder.update).not.toHaveBeenCalled();
    expect(rawQueryCalls.some((q) => q.includes('FOR UPDATE'))).toBe(true);
  });

  // --------------------------------------------------------------------------
  // 7. Comprehensive Sweeping across eventBooking, paymentOrder, seatHold, booking
  // --------------------------------------------------------------------------
  it('[S09-07] BookingsSweeper sweeps expired event bookings, payment holds, seat holds, and tour bookings', async () => {
    const eventBookingUpdateSpy = vi.spyOn(prisma.eventBooking, 'updateMany').mockResolvedValue({ count: 4 } as any);
    const paymentOrderUpdateSpy = vi.spyOn(prisma.paymentOrder, 'updateMany').mockResolvedValue({ count: 2 } as any);
    const seatHoldDeleteSpy = vi.spyOn(prisma.seatHold, 'deleteMany').mockResolvedValue({ count: 3 } as any);
    const bookingUpdateSpy = vi.spyOn(prisma.booking, 'updateMany').mockResolvedValue({ count: 1 } as any);

    const sweptCount = await BookingsSweeper.sweepExpiredPendingBookings();

    expect(sweptCount).toBe(4);
    expect(eventBookingUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ['PENDING_PAYMENT', 'pending_payment'] },
        }),
        data: { status: 'EXPIRED', payment_status: 'failed' },
      })
    );

    expect(paymentOrderUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'created',
          reservation_status: 'reserved',
        }),
        data: { status: 'expired', reservation_status: 'expired' },
      })
    );

    expect(seatHoldDeleteSpy).toHaveBeenCalled();
    expect(bookingUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PENDING_PAYMENT' }),
        data: { status: 'EXPIRED' },
      })
    );
  });

  // --------------------------------------------------------------------------
  // 8. Automated Server-Side Payment Order Reconciliation
  // --------------------------------------------------------------------------
  it('[S09-08] reconcilePaymentOrder recovers captured payment from gateway or marks expired', async () => {
    // A. Order is already paid -> returns reconciled true immediately
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValueOnce({
      order_id: 'ord_paid_1',
      razorpay_order_id: 'rzp_paid_1',
      status: 'paid',
      booking_id: 'bk_paid_1',
    } as any);

    const resPaid = await PaymentsService.reconcilePaymentOrder('ord_paid_1', 'usr_1');
    expect(resPaid.reconciled).toBe(true);
    expect(resPaid.status).toBe('PAID');

    // B. Order is pending, gateway confirms captured -> auto fulfills order
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValueOnce({
      order_id: 'ord_pending_1',
      razorpay_order_id: 'rzp_pending_1',
      status: 'created',
      expires_at: new Date(Date.now() + 60000),
    } as any);

    const mockProvider = {
      fetchOrderPayments: vi.fn().mockResolvedValue({
        items: [{ id: 'pay_captured_1', status: 'captured', amount: 50000 }],
      }),
    };
    vi.spyOn(PaymentsService, 'getProvider').mockReturnValue(mockProvider as any);
    const fulfillSpy = vi.spyOn(PaymentsService, 'fulfillOrder').mockResolvedValue({ verified: true } as any);

    const resRecovered = await PaymentsService.reconcilePaymentOrder('ord_pending_1', 'usr_1');
    expect(resRecovered.reconciled).toBe(true);
    expect(resRecovered.status).toBe('PAID');
    expect(fulfillSpy).toHaveBeenCalledWith('rzp_pending_1', 'pay_captured_1', undefined, true);

    // C. Order expired with no payment -> marks expired and releases hold
    vi.spyOn(prisma.paymentOrder, 'findFirst').mockResolvedValueOnce({
      order_id: 'ord_expired_1',
      razorpay_order_id: 'rzp_expired_1',
      status: 'created',
      expires_at: new Date(Date.now() - 60000), // in the past
    } as any);
    mockProvider.fetchOrderPayments.mockResolvedValueOnce({ items: [] });
    const updateSpy = vi.spyOn(prisma.paymentOrder, 'update').mockResolvedValue({} as any);

    const resExpired = await PaymentsService.reconcilePaymentOrder('ord_expired_1', 'usr_1');
    expect(resExpired.reconciled).toBe(false);
    expect(resExpired.status).toBe('EXPIRED');
    expect(updateSpy).toHaveBeenCalledWith({
      where: { order_id: 'ord_expired_1' },
      data: { status: 'expired', reservation_status: 'expired' },
    });
  });
});
