export interface CreateOrderParams {
  expiresAt?: string;
  amountInPaise: number;
  currency: string;
  receipt: string;
  notes?: Record<string, string>;
  customer?: {
    id?: string;
    name?: string;
    email?: string;
    phone?: string;
  };
  returnUrl?: string;
}

export interface CreateOrderResult {
  providerOrderId: string;
  amount: number;
  currency: string;
  status: string;
  paymentSessionId?: string;
  provider: 'cashfree' | 'razorpay';
}

export interface ValidateBankAccountParams {
  accountNumber: string;
  ifsc: string;
  name?: string;
  userId?: string;
  accountId?: string;
  phone?: string;
}

export interface ValidateBankAccountResult {
  status: 'verified' | 'rejected';
  registeredName?: string;
  bankName?: string;
  nameMatchResult?: string;
  nameMatchScore?: number;
  utr?: string;
  rejectionReason?: string;
  providerRef?: string;
  rawResponse?: unknown;
}

export interface CreateRefundParams {
  paymentId?: string;
  orderId?: string;
  amountInPaise: number;
  reason?: string;
  idempotencyKey?: string;
}

export interface CreateRefundResult {
  refundId: string;
  status: 'processed' | 'pending' | 'failed';
  amount: number;
  rawResponse?: unknown;
}

export interface IPaymentProvider {
  name: 'cashfree' | 'razorpay';
  createOrder(params: CreateOrderParams): Promise<CreateOrderResult>;
  verifyPaymentSignature(orderId: string, paymentId: string, signature: string, secret?: string): boolean;
  verifyWebhookSignature(rawBody: string, signature: string, secret?: string, timestamp?: string): boolean;
  validateBankAccount(params: ValidateBankAccountParams): Promise<ValidateBankAccountResult>;
  createRefund?(params: CreateRefundParams): Promise<CreateRefundResult>;
  getRefund?(orderId: string, refundId: string): Promise<CreateRefundResult | null>;
  fetchPayment?(paymentId: string): Promise<any>;
  fetchOrderPayments?(orderId: string): Promise<any>;
}

