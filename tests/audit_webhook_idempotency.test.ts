import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../src/shared/database/prisma.client.js';
import { WebhookService } from '../src/modules/payments/webhook.service.js';

describe('Webhook Signature, Idempotency & Failure Handling (Step 7)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();

    vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.webhookIdempotencyLog, 'create').mockResolvedValue({} as any);

    vi.spyOn(prisma.eventBooking, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.eventBooking, 'update').mockResolvedValue({} as any);

    vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.booking, 'update').mockResolvedValue({} as any);
    vi.spyOn(prisma.seatHold, 'delete').mockResolvedValue({} as any);

    vi.spyOn(prisma.paymentOrder, 'updateMany').mockResolvedValue({ count: 1 } as any);
  });

  it('rejects invalid signature with 401', async () => {
    vi.spyOn((WebhookService as any).razorpayProvider, 'verifyWebhookSignature').mockReturnValue(false);

    await expect(
      WebhookService.handleRazorpayWebhook('{}', 'invalid_sig', {})
    ).rejects.toThrowError(/Invalid.*webhook signature/i);
  });

  it('rejects duplicate webhook deliveries using idempotency log', async () => {
    vi.spyOn((WebhookService as any).razorpayProvider, 'verifyWebhookSignature').mockReturnValue(true);
    vi.spyOn(prisma.webhookIdempotencyLog, 'findUnique').mockResolvedValue({
      event_id: 'evt_dup_123',
      provider: 'razorpay',
      created_at: new Date(),
    } as any);

    const payload = {
      event_id: 'evt_dup_123',
      event: 'order.paid',
      payload: {
        payment: { entity: { id: 'pay_123', order_id: 'order_123' } },
      },
    };

    const result = await WebhookService.handleRazorpayWebhook(JSON.stringify(payload), 'mock_sig', payload);
    expect(result.idempotent_duplicate).toBe(true);
    expect(prisma.booking.update).not.toHaveBeenCalled();
  });

  it('cancels Tour Booking and releases seat hold on payment.failed webhook event', async () => {
    vi.spyOn((WebhookService as any).razorpayProvider, 'verifyWebhookSignature').mockReturnValue(true);
    const mockTourBooking = {
      booking_id: 'bk_tour_failed_1',
      provider_order_id: 'order_failed_123',
      status: 'PENDING_PAYMENT',
      seat_hold_id: 'hold_tour_failed_1',
    };

    vi.spyOn(prisma.booking, 'findFirst').mockResolvedValue(mockTourBooking as any);
    vi.spyOn(prisma.booking, 'update').mockResolvedValue({
      ...mockTourBooking,
      status: 'CANCELLED',
    } as any);
    vi.spyOn(prisma.seatHold, 'delete').mockResolvedValue({} as any);

    const payload = {
      event_id: 'evt_failed_123',
      event: 'payment.failed',
      payload: {
        payment: { entity: { id: 'pay_failed_1', order_id: 'order_failed_123' } },
      },
    };

    const result = await WebhookService.handleRazorpayWebhook(JSON.stringify(payload), 'mock_sig', payload);
    expect(result.status).toBe('ok');
    expect(prisma.booking.update).toHaveBeenCalledWith({
      where: { booking_id: mockTourBooking.booking_id },
      data: { status: 'CANCELLED' },
    });
    expect(prisma.seatHold.delete).toHaveBeenCalledWith({
      where: { hold_id: mockTourBooking.seat_hold_id },
    });
  });
});
