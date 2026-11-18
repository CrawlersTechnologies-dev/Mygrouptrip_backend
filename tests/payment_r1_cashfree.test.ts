import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/shared/database/prisma.client.js', () => {
  const model = () => Object.fromEntries(['findUnique','findFirst','findMany','create','createMany','upsert','update','aggregate'].map(k=>[k,vi.fn()]));
  const db = Object.fromEntries(['paymentOrder','trip','eventTicketType','user','communityEvent','eventBooking','ticketBatch','attendeeTicket'].map(k=>[k,model()])) as any;
  db.$queryRaw=vi.fn().mockResolvedValue([]); db.$transaction=vi.fn(async cb=>cb(db));
  return {prisma:db};
});
vi.mock('../src/shared/auth/rbac.service.js',()=>({assertUserCannotBookOwnBusinessInventory:vi.fn()}));
import { prisma } from '../src/shared/database/prisma.client.js';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { CashfreePaymentProvider } from '../src/modules/payments/providers/cashfree.provider.js';
import { bookingPaymentSummary } from '../src/modules/bookings/booking-payment.js';
const db=prisma as any;
beforeEach(()=>{
 vi.clearAllMocks();
 const order={order_id:'order-a',razorpay_order_id:'cf-a',payment_provider:'cashfree',event_id:'event-a',ticket_type_id:'ticket-a',user_id:'traveler',status:'created',amount:100,ticket_count:1};
 db.paymentOrder.findUnique.mockResolvedValue(order);db.trip.findUnique.mockResolvedValue(null);
 db.eventTicketType.findUnique.mockResolvedValue({price:100,quantity:10,quantity_sold:0});
 db.eventTicketType.findMany.mockResolvedValue([]);db.eventTicketType.update.mockResolvedValue({});
 db.communityEvent.findUnique.mockResolvedValue(null);db.user.findUnique.mockResolvedValue({name:'Traveler',email:'test@example.test'});
 db.eventBooking.upsert.mockResolvedValue({booking_id:'booking-a',ticket_count:1});db.ticketBatch.create.mockResolvedValue({batch_id:'batch-a'});
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
describe('Cashfree event payment authority',()=>{
 it.each([{orderStatus:'ACTIVE'}, {orderStatus:'PAID',paymentId:'cf-pay',amountInPaise:1,currency:'INR'}, {orderStatus:'PAID',paymentId:'cf-pay',amountInPaise:10000,currency:'USD'}])('refuses unverified or mismatched payment %j',async payment=>{
  vi.spyOn(PaymentsService,'getCashfreeOrderPayment').mockResolvedValue(payment as any);
  await expect(PaymentsService.fulfillOrder('cf-a', 'untrusted-webhook-id', undefined, true)).rejects.toMatchObject({statusCode:409});
  expect(db.paymentOrder.update).not.toHaveBeenCalled();expect(db.eventBooking.upsert).not.toHaveBeenCalled();
 });
 it('records only the successful server payment ID',async()=>{
  vi.spyOn(PaymentsService,'getCashfreeOrderPayment').mockResolvedValue({orderStatus:'PAID',paymentId:'cf-paid',amountInPaise:10000,currency:'INR'});
  const result=await PaymentsService.fulfillOrder('cf-a','untrusted-webhook-id',undefined,true);
  expect(result.verified).toBe(true);
  expect(db.paymentOrder.update).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({provider_payment_id:'cf-paid'})}));
 });
 it('never labels a manual reservation or historical unproven confirmation gateway-paid',()=>{
  expect(bookingPaymentSummary({status:'CONFIRMED',total_price_paise:10000n})).toMatchObject({payment_source:'MANUAL',payment_status:'UNKNOWN',amount_received:null});
  expect(bookingPaymentSummary({status:'CONFIRMED',total_price_paise:10000n,provider_order_id:'cf-a'})).toMatchObject({payment_status:'PENDING',can_view_ticket:false});
 });
 it('requires matching payment amount and currency from Cashfree attempts',async()=>{
  process.env.CASHFREE_CLIENT_ID='audit-id';process.env.CASHFREE_CLIENT_SECRET='audit-secret';
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce({ok:true,json:async()=>({order_id:'cf-a',order_status:'PAID',order_amount:100,order_currency:'INR'})}).mockResolvedValueOnce({ok:true,json:async()=>[{payment_status:'SUCCESS',cf_payment_id:'wrong-amount',payment_amount:1,payment_currency:'INR'}]}));
  expect((await new CashfreePaymentProvider().getVerifiedOrderPayment('cf-a')).paymentId).toBeUndefined();
 });
});
