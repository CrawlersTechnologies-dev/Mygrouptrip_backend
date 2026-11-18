import { FastifyInstance } from 'fastify';
import { PaymentsController } from './payments.controller.js';
import { authGuard } from '../../middleware/auth.js';
import { departureEvidenceRoutes } from '../agency/two-stage-payout.routes.js';

export async function paymentsRoutes(app: FastifyInstance) {
  await app.register(departureEvidenceRoutes);
  app.post('/events/:event_id/book', { preHandler: authGuard }, PaymentsController.createPaymentOrder);
  app.post('/events/:event_id/create-payment-order', { preHandler: authGuard }, PaymentsController.createPaymentOrder);
  app.post('/events/:event_id/verify-payment', { preHandler: authGuard }, PaymentsController.verifyPayment);
  app.post('/events/razorpay-webhook', PaymentsController.handleWebhook);
  app.post('/events/cashfree-webhook', PaymentsController.handleCashfreeWebhook);
  app.post('/payments/cashfree-webhook', PaymentsController.handleCashfreeWebhook);
  app.get('/user/payment-history', { preHandler: authGuard }, PaymentsController.getPaymentHistory);
  app.post('/payments/reconcile/:order_id', { preHandler: authGuard }, PaymentsController.reconcilePayment);
  app.post('/api/payments/reconcile/:order_id', { preHandler: authGuard }, PaymentsController.reconcilePayment);
}
