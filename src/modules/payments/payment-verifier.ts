import { RazorpayPaymentProvider } from './providers/razorpay.provider.js';

export class PaymentVerifier {
  private static provider = new RazorpayPaymentProvider();

  static verifySignature(orderId: string, paymentId: string, signature: string, secret?: string): boolean {
    return this.provider.verifyPaymentSignature(orderId, paymentId, signature, secret);
  }
}
