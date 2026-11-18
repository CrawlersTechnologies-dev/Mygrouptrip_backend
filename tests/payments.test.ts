import { describe, it, expect, vi } from 'vitest';
import { PaymentVerifier } from '../src/modules/payments/payment-verifier.js';
import { PaymentLedger } from '../src/modules/payments/payment-ledger.js';
import { TourPaymentService } from '../src/modules/tours/tour-payment.service.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { TicketValidator } from '../src/modules/tickets/ticket-validator.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';
import crypto from 'crypto';

describe('Payments & Tickets Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Signature Verification & Ledger Calculations
  // --------------------------------------------------------------------------
  it('[PAY-VAL-01] verifies cryptographic HMAC-SHA256 signature and calculates ledger breakdown', () => {
    // 1. Ledger breakdown (5% platform fee)
    const breakdown = PaymentLedger.calculateBreakdown(1000, 0.05);
    expect(breakdown.totalPrice).toBe(1000);
    expect(breakdown.commissionAmount).toBe(50);
    expect(breakdown.settlementAmount).toBe(950);

    // 2. Signature verification
    const orderId = 'order_test_123';
    const paymentId = 'pay_test_456';
    const secret = process.env.RAZORPAY_KEY_SECRET || 'test_secret_for_razorpay';
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    expect(PaymentVerifier.verifySignature(orderId, paymentId, expectedSignature, secret)).toBe(true);
    expect(PaymentVerifier.verifySignature(orderId, paymentId, 'invalid_sig', secret)).toBe(false);
  });

  // --------------------------------------------------------------------------
  // 2. Order Fulfillment & Idempotency
  // --------------------------------------------------------------------------
  it('[PAY-SRV-01] fulfills payment orders idempotently and guards ticket capacity limits', async () => {
    let mockPaymentOrder: any = {
      order_id: 'ord_01',
      razorpay_order_id: 'rzp_ord_id_1',
      user_id: 'usr_buyer',
      event_id: 'evt_concert',
      ticket_type_id: 'tt_vip',
      ticket_count: 2,
      amount: 4000,
      status: 'created',
      booking_id: null,
    };

    const mockTicketType: any = {
      ticket_type_id: 'tt_vip',
      name: 'VIP Pass',
      price: 2000,
      quantity: 50,
      quantity_sold: 10,
    };

    const origTransaction = prisma.$transaction;
    const origFindUnique = prisma.paymentOrder.findUnique;
    const origTripFindUnique = prisma.trip.findUnique;
    const origTicketTypeFindMany = prisma.eventTicketType.findMany;

    prisma.paymentOrder.findUnique = (async ({ where }: any) => {
      if (where?.razorpay_order_id === mockPaymentOrder.razorpay_order_id) {
        return mockPaymentOrder;
      }
      return null;
    }) as any;
    prisma.trip.findUnique = (async () => null) as any;
    prisma.eventTicketType.findMany = (async () => [mockTicketType]) as any;

    prisma.$transaction = (async (callback: any) => {
      const txMock = {
        paymentOrder: {
          findUnique: async () => mockPaymentOrder,
          update: async ({ data }: any) => {
            mockPaymentOrder = { ...mockPaymentOrder, ...data };
            return mockPaymentOrder;
          },
        },
        eventTicketType: {
          findUnique: async () => mockTicketType,
          update: async ({ data }: any) => {
            if (data.quantity_sold?.increment) {
              mockTicketType.quantity_sold += data.quantity_sold.increment;
            }
            return mockTicketType;
          },
        },
        user: {
          findUnique: async () => ({ user_id: 'usr_buyer', name: 'Buyer', email: 'buyer@example.com' }),
        },
        communityEvent: {
          findUnique: async () => ({ event_id: 'evt_concert', title: 'Live Concert', commission_rate: 5 }),
        },
        eventBooking: {
          upsert: async ({ create }: any) => {
            mockPaymentOrder.booking_id = create.booking_id || 'bk_fulfilled_1';
            return { ...create, booking_id: mockPaymentOrder.booking_id };
          },
        },
        ticketBatch: {
          create: async ({ data }: any) => ({ ...data, batch_id: 'batch_01' }),
        },
        attendeeTicket: {
          createMany: async () => ({ count: 2 }),
        },
        paymentTransaction: {
          create: async ({ data }: any) => data,
        },
        payoutLedger: {
          create: async ({ data }: any) => data,
        },
      };
      return callback(txMock);
    }) as any;

    try {
      const secret = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_dev_secret';
      const validSig = crypto.createHmac('sha256', secret).update('rzp_ord_id_1|pay_123').digest('hex');

      // 1. Fulfill fresh order with valid signature
      const captured = vi.spyOn(TourPaymentService, 'requireCapturedPayment').mockResolvedValue(undefined);
      const result1 = await PaymentsService.fulfillOrder('rzp_ord_id_1', 'pay_123', validSig);
      expect(result1.verified).toBe(true);
      expect(mockPaymentOrder.status).toBe('paid');
      expect(mockTicketType.quantity_sold).toBe(12);

      // 2. Idempotent re-run
      const result2 = await PaymentsService.fulfillOrder('rzp_ord_id_1', 'pay_123', validSig);
      expect(result2.idempotent).toBe(true);
      expect(mockTicketType.quantity_sold).toBe(12); // No double increment
      expect(captured).toHaveBeenCalledWith('pay_123', 'rzp_ord_id_1', BigInt(Math.round(mockPaymentOrder.amount * 100)), 'INR');
      captured.mockRestore();
    } finally {
      prisma.$transaction = origTransaction;
      prisma.paymentOrder.findUnique = origFindUnique;
      prisma.trip.findUnique = origTripFindUnique;
      prisma.eventTicketType.findMany = origTicketTypeFindMany;
    }
  });

  // --------------------------------------------------------------------------
  // 3. Ticket Validator & Host Check-in
  // --------------------------------------------------------------------------
  it('[TCK-SRV-01] validates attendee QR pass and records check-in status', async () => {
    let mockBooking: any = {
      booking_id: 'bk_tck_1',
      event_id: 'evt_checkin',
      qr_code_hash: 'pass_hash_valid_123',
      checked_in: false,
      checked_in_at: null,
      status: 'confirmed',
      user: { name: 'Attendee One' },
      ticket_type: { name: 'VIP Pass' },
    };

    const origEventFindUnique = prisma.communityEvent.findUnique;
    const origBookingFindFirst = prisma.eventBooking.findFirst;
    const origBookingUpdate = prisma.eventBooking.update;

    prisma.communityEvent.findUnique = (async ({ where }: any) => {
      if (where.event_id === 'evt_checkin') {
        return { event_id: 'evt_checkin', host_id: 'usr_event_host' };
      }
      return null;
    }) as any;

    prisma.eventBooking.findFirst = (async ({ where }: any) => {
      if (where.event_id === 'evt_checkin' && where.qr_code_hash === 'pass_hash_valid_123') {
        return mockBooking;
      }
      return null;
    }) as any;

    prisma.eventBooking.update = (async ({ data }: any) => {
      mockBooking = { ...mockBooking, ...data };
      return mockBooking;
    }) as any;

    try {
      // 1. Non-host rejected
      await expect(
        TicketValidator.checkInAttendee('evt_checkin', 'pass_hash_valid_123', 'usr_imposter'),
      ).rejects.toThrow(/only event hosts can check-in attendees/i);

      // 2. Successful host check-in
      const checkInRes1 = await TicketValidator.checkInAttendee('evt_checkin', 'pass_hash_valid_123', 'usr_event_host');
      expect(checkInRes1.already_checked_in).toBe(false);
      expect(checkInRes1.booking.status).toBe('checked_in');

      // 3. Duplicate check-in detection
      const checkInRes2 = await TicketValidator.checkInAttendee('evt_checkin', 'pass_hash_valid_123', 'usr_event_host');
      expect(checkInRes2.already_checked_in).toBe(true);
      expect(checkInRes2.message).toMatch(/already checked-in/i);
    } finally {
      prisma.communityEvent.findUnique = origEventFindUnique;
      prisma.eventBooking.findFirst = origBookingFindFirst;
      prisma.eventBooking.update = origBookingUpdate;
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[PAY-RTE-01] enforces authentication guards across all payment endpoints', async () => {
    const app = await buildApp();

    // 1. POST /api/events/:event_id/book without auth -> 401
    const resBook = await app.inject({
      method: 'POST',
      url: '/api/events/evt_1/book',
      payload: { ticket_type_id: 'tt_1', ticket_count: 1 },
    });
    expect(resBook.statusCode).toBe(401);

    // 2. GET /api/user/payment-history without auth -> 401
    const resHist = await app.inject({
      method: 'GET',
      url: '/api/user/payment-history',
    });
    expect(resHist.statusCode).toBe(401);
  });

  // --------------------------------------------------------------------------
  // 5. Mock Provider & Ticket Error Edge Cases
  // --------------------------------------------------------------------------
  it('[PAY-MOK-01] verifies MockPaymentProvider contract and bank validation error', async () => {
    const { MockPaymentProvider } = await import('../src/modules/payments/providers/mock.provider.js');
    const provider = new MockPaymentProvider();

    const order = await provider.createOrder({
      amountInPaise: 50000,
      currency: 'INR',
      receipt: 'rec_123',
    });
    expect(order.amount).toBe(50000);
    expect(order.currency).toBe('INR');
    expect(order.status).toBe('created');
    expect(provider.verifyPaymentSignature('ord', 'pay', 'sig')).toBe(true);

    await expect(
      provider.validateBankAccount({
        accountNumber: '1234567890',
        ifsc: 'HDFC0001234',
        name: 'Host User',
      }),
    ).rejects.toThrow(/Bank verification provider is not configured/);
  });

  it('[TCK-ERR-01] rejects invalid or non-existent ticket passes during check-in', async () => {
    const origEventFindUnique = prisma.communityEvent.findUnique;
    const origBookingFindFirst = prisma.eventBooking.findFirst;

    prisma.communityEvent.findUnique = (async () => ({ event_id: 'evt_1', host_id: 'usr_host' })) as any;
    prisma.eventBooking.findFirst = (async () => null) as any;

    try {
      await expect(
        TicketValidator.checkInAttendee('evt_1', 'pass_invalid_fake', 'usr_host'),
      ).rejects.toThrow(/invalid, unpaid, or unconfirmed ticket/i);
    } finally {
      prisma.communityEvent.findUnique = origEventFindUnique;
      prisma.eventBooking.findFirst = origBookingFindFirst;
    }
  });
});

