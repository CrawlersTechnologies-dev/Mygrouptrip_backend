export interface PlatformRules {
  free_event_publish_fee: number;
  paid_event_publish_fee: number;
  paid_event_commission_percentage: number;
  payment_enabled: boolean;
  razorpay_enabled: boolean;
}

export interface GstPricingRules {
  show_gst_to_user: boolean;
  gst_rate: number;
  gst_invoice_mode: 'INCLUSIVE' | 'EXCLUSIVE';
}

export interface ReviewHostInput {
  action: 'approve' | 'reject' | 'request_changes';
  rejection_reason?: string;
}

export interface UpdateSettingInput {
  key: string;
  value: string;
  description?: string;
}

export type Res<T> = [T | null, string | null];
