import { IPaymentProvider, CreateOrderParams, CreateOrderResult, ValidateBankAccountParams, ValidateBankAccountResult } from './payment-provider.interface.js';

export class MockPaymentProvider implements IPaymentProvider {
  public readonly name = 'cashfree' as const;

  async createOrder(params: CreateOrderParams): Promise<CreateOrderResult> {
    return {
      providerOrderId: `order_mock_${Date.now()}`,
      amount: params.amountInPaise,
      currency: params.currency || 'INR',
      status: 'created',
      provider: 'cashfree',
    };
  }

  verifyPaymentSignature(_orderId: string, _paymentId: string, _signature: string): boolean {
    return true;
  }

  verifyWebhookSignature(_rawBody: string, _signature: string, _secret: string): boolean {
    return true;
  }

  async validateBankAccount(_params: ValidateBankAccountParams): Promise<ValidateBankAccountResult> {
    const error: any = new Error(
      'Bank verification provider is not configured. Real-time bank account verification requires configured Razorpay API credentials.'
    );
    error.statusCode = 503;
    error.code = 'VERIFICATION_PROVIDER_NOT_CONFIGURED';
    throw error;
  }
}
