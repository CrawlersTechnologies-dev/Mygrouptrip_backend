export interface LedgerBreakdown {
  totalPrice: number;
  commissionAmount: number;
  settlementAmount: number;
  platformRate: number;
}

export class PaymentLedger {
  static calculateBreakdown(totalPrice: number, platformRate = 0.05): LedgerBreakdown {
    const commissionAmount = Number((Math.round(totalPrice * platformRate * 100) / 100).toFixed(2));
    const settlementAmount = Number((Math.round((totalPrice - commissionAmount) * 100) / 100).toFixed(2));
    return {
      totalPrice: Number((totalPrice || 0).toFixed(2)),
      commissionAmount,
      settlementAmount,
      platformRate,
    };
  }
}
