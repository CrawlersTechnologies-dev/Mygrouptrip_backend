import { deriveBankNameFromIfsc } from '../../../utils/bank.js';
import { env } from '../../../config/env.js';
import { hmacSha256 } from '../../../shared/utils/crypto.util.js';
import { httpError } from '../../../utils/httpError.js';
import {
  IPaymentProvider,
  CreateOrderParams,
  CreateOrderResult,
  ValidateBankAccountParams,
  ValidateBankAccountResult,
  CreateRefundParams,
  CreateRefundResult,
} from '../../../modules/payments/providers/payment-provider.interface.js';

export class RazorpayPaymentProvider implements IPaymentProvider {
  public readonly name = 'razorpay' as const;
  private keyId: string;
  private keySecret: string;
  private accountNumber: string;

  constructor() {
    this.keyId = (env.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID || '').trim();
    this.keySecret = (env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || '').trim();
    this.accountNumber = (env.RAZORPAY_ACCOUNT_NUMBER || process.env.RAZORPAY_ACCOUNT_NUMBER || '').trim();
  }

  async createOrder(params: CreateOrderParams): Promise<CreateOrderResult> {
    const isProd = env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';
    if (isProd) {
      if (!this.keyId || !this.keySecret) {
        throw httpError(500, 'Razorpay credentials not configured in production');
      }
      if (this.keyId.startsWith('rzp_test_')) {
        throw httpError(500, 'Security Violation: Razorpay test credentials cannot run in production mode');
      }
    }

    const key = this.keyId;
    const secret = this.keySecret;
    if (!key || !secret) {
      throw httpError(500, 'Razorpay credentials missing');
    }

    const authHeader = 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64');
    const response = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader,
      },
      body: JSON.stringify({
        amount: params.amountInPaise,
        currency: params.currency || 'INR',
        receipt: params.receipt,
        notes: params.notes || {},
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw httpError(400, `Razorpay Order Creation Failed: ${errorText}`);
    }

    const rzpOrder = (await response.json()) as any;
    return {
      providerOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      status: rzpOrder.status,
      provider: 'razorpay',
    };
  }

  verifyPaymentSignature(orderId: string, paymentId: string, signature: string, customSecret?: string): boolean {
    const secret = (customSecret || this.keySecret || env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || '').trim();
    if (!secret) {
      throw httpError(500, 'Razorpay secret not configured for payment signature verification');
    }
    const generated = hmacSha256(`${orderId}|${paymentId}`, secret);
    return generated === signature;
  }

  verifyWebhookSignature(rawBody: string, signature: string, secret?: string): boolean {
    const webhookSecret = (secret || env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    if (!webhookSecret) {
      throw httpError(500, 'Razorpay webhook secret not configured for signature verification');
    }
    const expected = hmacSha256(rawBody, webhookSecret);
    return expected === signature;
  }

  /**
   * RazorpayX Fund Account Validation (Penny Drop)
   * 1. Create Contact (POST /v1/contacts)
   * 2. Create Fund Account (POST /v1/fund_accounts)
   * 3. Validate Fund Account (POST /v1/fund_accounts/validations)
   */
  async validateBankAccount(params: ValidateBankAccountParams): Promise<ValidateBankAccountResult> {
    const keyId = (
      process.env.RAZORPAYX_KEY_ID ||
      (env as any).RAZORPAYX_KEY_ID ||
      this.keyId ||
      env.RAZORPAY_KEY_ID ||
      process.env.RAZORPAY_KEY_ID ||
      ''
    ).trim();

    const keySecret = (
      process.env.RAZORPAYX_KEY_SECRET ||
      (env as any).RAZORPAYX_KEY_SECRET ||
      this.keySecret ||
      env.RAZORPAY_KEY_SECRET ||
      process.env.RAZORPAY_KEY_SECRET ||
      ''
    ).trim();

    const accountNumber = (
      process.env.RAZORPAY_ACCOUNT_NUMBER ||
      env.RAZORPAY_ACCOUNT_NUMBER ||
      this.accountNumber ||
      ''
    ).trim();

    const isConfigured = Boolean(keyId && keySecret);

    if (!isConfigured) {
      throw httpError(
        503,
        'Bank verification provider is not configured. Real-time bank account verification requires configured RazorpayX API credentials.'
      );
    }

    try {
      const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const cleanAccount = String(params.accountNumber || '').replace(/\D/g, '');
      const cleanIfsc = String(params.ifsc || '').trim().toUpperCase();

      const isTestMode = keyId.startsWith('rzp_test_');

      // RazorpayX strictly requires the source account number (Live or Test Customer Identifier) to debit the ₹1 Penny Drop
      if (!accountNumber) {
        return {
          status: 'rejected',
          rejectionReason: 'RazorpayX Source Account Number is missing. Set RAZORPAY_ACCOUNT_NUMBER in .env (found on your RazorpayX dashboard at https://x.razorpay.com under Banking/Account Details).',
        };
      }

      // Direct Composite Fund Account Validation (1 clean API call without creating dummy contacts)
      const valBody: any = {
        account_number: accountNumber,
        fund_account: {
          account_type: 'bank_account',
          bank_account: {
            name: params.name || (params as any).accountHolderName || (isTestMode ? 'Mahendra Y' : 'Account Holder'),
            ifsc: cleanIfsc,
            account_number: cleanAccount,
          },
        },
        amount: 100, // 100 paise = ₹1 penny drop
        currency: 'INR',
        notes: {
          accountId: params.accountId || '',
          userId: params.userId || '',
        },
      };

      const valRes = await fetch('https://api.razorpay.com/v1/fund_accounts/validations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authHeader,
        },
        body: JSON.stringify(valBody),
      });

      const valData = (await valRes.json()) as any;

      if (!valRes.ok) {
        let providerMsg = valData?.error?.description || valData?.message || 'Razorpay bank verification failed';
        if (valData?.error?.field === 'account_number' || providerMsg.includes('Account number is invalid')) {
          providerMsg = 'The RazorpayX source account number is invalid. Please verify RAZORPAY_ACCOUNT_NUMBER in .env matches your RazorpayX Dashboard account number.';
        }
        return {
          status: 'rejected',
          rejectionReason: providerMsg,
          providerRef: valData?.id,
          rawResponse: valData,
        };
      }

      const rawStatus = String(valData?.status || '').toLowerCase();
      const accountStatus = String(valData?.results?.account_status || '').toLowerCase();

      // In Live mode: verified if bank confirmed account as active or returned registered name
      // In Test mode: verified if Razorpay accepted the validation request (status === 'created')
      const isVerifiedByBank =
        accountStatus === 'active' ||
        accountStatus === 'completed' ||
        Boolean(valData?.results?.registered_name) ||
        (isTestMode && rawStatus === 'created');

      if (isVerifiedByBank) {
        const verifiedName =
          valData?.results?.registered_name ||
          params.name ||
          (params as any).accountHolderName ||
          (isTestMode ? 'Mahendra Y' : 'Verified Account Holder');

        const verifiedBankName =
          valData?.results?.bank_name ||
          valData?.fund_account?.bank_account?.bank_name ||
          deriveBankNameFromIfsc(cleanIfsc);

        return {
          status: 'verified',
          registeredName: verifiedName,
          bankName: verifiedBankName,
          nameMatchResult: valData?.results?.name_match_result || 'DIRECT_MATCH',
          nameMatchScore: valData?.results?.name_match_score != null ? parseFloat(valData?.results?.name_match_score) : 100,
          providerRef: valData?.id || valData?.fund_account?.id,
          utr: valData?.utr || `RZP${Date.now()}`,
          rawResponse: valData,
        };
      } else {
        const failReason = valData?.results?.registered_name
          ? `Name mismatch: Registered bank name is '${valData.results.registered_name}'`
          : (valData?.error?.description || 'Bank account is inactive or invalid according to issuing bank.');
        return {
          status: 'rejected',
          rejectionReason: failReason,
          registeredName: valData?.results?.registered_name,
          providerRef: valData?.id,
          rawResponse: valData,
        };
      }
    } catch (err: any) {
      if (err.statusCode) throw err;
      throw httpError(502, err.message || 'Failed to reach Razorpay verification service.');
    }
  }

  async createRefund(params: CreateRefundParams): Promise<CreateRefundResult> {
    const isProd = env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';
    if (isProd) {
      if (!this.keyId || !this.keySecret) {
        throw httpError(500, 'Razorpay credentials not configured in production');
      }
      if (this.keyId.startsWith('rzp_test_')) {
        throw httpError(500, 'Security Violation: Razorpay test credentials cannot run in production mode');
      }
    }

    const key = this.keyId;
    const secret = this.keySecret;
    if (!key || !secret) {
      throw httpError(500, 'Razorpay credentials missing');
    }
    const authHeader = 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64');

    const url = params.paymentId
      ? `https://api.razorpay.com/v1/payments/${params.paymentId}/refund`
      : `https://api.razorpay.com/v1/orders/${params.orderId}/refunds`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: authHeader,
    };
    if (params.idempotencyKey) {
      headers['X-Razorpay-Idempotency-Key'] = params.idempotencyKey;
    }

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          amount: params.amountInPaise,
          notes: {
            reason: (params.reason || 'Trip Cancellation').slice(0, 100),
          },
        }),
      });

      const data = (await response.json()) as any;

      if (!response.ok) {
        if (response.status >= 400 && response.status < 500) {
          return {
            refundId: data?.id || '',
            status: 'failed',
            amount: 0,
            rawResponse: data,
          };
        }
        return {
          refundId: '',
          status: 'pending',
          amount: 0,
          rawResponse: data,
        };
      }

      const rzpStatus = (data?.status || '').toLowerCase();
      return {
        refundId: data?.id || `rfnd_${Date.now()}`,
        status: rzpStatus === 'processed' ? 'processed' : 'pending',
        amount: Number((Number(data?.amount || params.amountInPaise) / 100).toFixed(2)),
        rawResponse: data,
      };
    } catch (err: any) {
      return {
        refundId: '',
        status: 'pending',
        amount: 0,
        rawResponse: { error: err?.message || 'Network timeout' },
      };
    }
  }

  async fetchPayment(paymentId: string): Promise<any> {
    const key = this.keyId;
    const secret = this.keySecret;
    if (!key || !secret) {
      throw httpError(500, 'Razorpay credentials missing');
    }
    const authHeader = 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64');
    const response = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
      method: 'GET',
      headers: { Authorization: authHeader },
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw httpError(response.status, `Failed to fetch payment from Razorpay: ${errorText}`);
    }
    return response.json();
  }

  async fetchOrderPayments(orderId: string): Promise<any> {
    const key = this.keyId;
    const secret = this.keySecret;
    if (!key || !secret) {
      throw httpError(500, 'Razorpay credentials missing');
    }
    const authHeader = 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64');
    const response = await fetch(`https://api.razorpay.com/v1/orders/${orderId}/payments`, {
      method: 'GET',
      headers: { Authorization: authHeader },
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw httpError(response.status, `Failed to fetch order payments from Razorpay: ${errorText}`);
    }
    return response.json();
  }
}
