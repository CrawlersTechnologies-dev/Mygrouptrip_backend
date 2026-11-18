import { prisma } from '../../shared/database/prisma.client.js';
import type { PlatformRules, GstPricingRules } from './admin.types.js';
export type { PlatformRules, GstPricingRules };
import * as repo from './admin.repository.js';

export class PlatformSettingsService {
  static async getPlatformRules(): Promise<PlatformRules> {
    const settings = await repo.getPlatformSettings();
    const map = new Map<string, string>();
    for (const s of settings) {
      map.set(s.key, s.value);
    }

    const freeFee = parseFloat(map.get('free_event_publish_fee') || '0.0');
    const paidFee = parseFloat(map.get('paid_event_publish_fee') || '0.0');
    const commission = parseFloat(map.get('paid_event_commission_percentage') || map.get('platform_commission_rate') || '1.0');
    const paymentEnabled = map.has('payment_enabled') ? map.get('payment_enabled') === 'true' : true;
    const razorpayEnabled = map.has('razorpay_enabled') ? map.get('razorpay_enabled') === 'true' : true;

    return {
      free_event_publish_fee: isNaN(freeFee) ? 0.0 : freeFee,
      paid_event_publish_fee: isNaN(paidFee) ? 0.0 : paidFee,
      paid_event_commission_percentage: isNaN(commission) ? 1.0 : commission,
      payment_enabled: paymentEnabled,
      razorpay_enabled: razorpayEnabled,
    };
  }

  static async getGstSettings(): Promise<GstPricingRules> {
    const settings = await repo.getPlatformSettings().catch(() => []);
    const map = new Map<string, string>();
    if (Array.isArray(settings)) {
      for (const s of settings) {
        map.set(s.key, s.value);
      }
    }

    const gstRate = parseFloat(map.get('platform_gst_percentage') || '0.0');
    const invoiceMode = map.get('gst_invoice_mode') === 'EXCLUSIVE' ? 'EXCLUSIVE' : 'INCLUSIVE';
    const showGst = map.get('show_gst_to_user') === 'true';

    return {
      show_gst_to_user: showGst && gstRate > 0,
      gst_rate: isNaN(gstRate) ? 0.0 : gstRate,
      gst_invoice_mode: invoiceMode,
    };
  }
}
