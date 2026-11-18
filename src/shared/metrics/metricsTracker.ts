export class MetricsTracker {
  private static instance: MetricsTracker;

  public activeWsConnections = 0;
  public activeReservations = 0;
  public totalBookingsProcessed = 0;
  public oversellRejections = 0;
  public reservationTimeouts = 0;
  public averagePaymentLatencyMs = 0;
  private totalPaymentTimeMs = 0;

  public static getInstance(): MetricsTracker {
    if (!MetricsTracker.instance) {
      MetricsTracker.instance = new MetricsTracker();
    }
    return MetricsTracker.instance;
  }

  public recordPaymentLatency(durationMs: number): void {
    this.totalBookingsProcessed += 1;
    this.totalPaymentTimeMs += durationMs;
    this.averagePaymentLatencyMs = Math.round(this.totalPaymentTimeMs / this.totalBookingsProcessed);
  }

  public recordOversellRejection(): void {
    this.oversellRejections += 1;
  }

  public recordReservationTimeout(): void {
    this.reservationTimeouts += 1;
  }

  public getSnapshot(): Record<string, unknown> {
    return {
      activeWsConnections: this.activeWsConnections,
      activeReservations: this.activeReservations,
      totalBookingsProcessed: this.totalBookingsProcessed,
      oversellRejections: this.oversellRejections,
      reservationTimeouts: this.reservationTimeouts,
      averagePaymentLatencyMs: this.averagePaymentLatencyMs,
      timestamp: new Date().toISOString(),
    };
  }
}

export const metricsTracker = MetricsTracker.getInstance();
