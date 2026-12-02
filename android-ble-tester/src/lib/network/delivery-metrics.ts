/**
 * Phase 9 — Delivery Metrics and Observability
 *
 * Lightweight, in-memory counter store for tracking delivery outcomes,
 * retry behaviour, and transport-level statistics.
 *
 * Design constraints:
 *   - Zero external dependencies.
 *   - Bounded history windows to prevent unbounded memory growth.
 *   - No message content or key material is ever recorded.
 *   - Snapshot() returns a plain-object snapshot for the diagnostics API.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DeliveryOutcome = "sent" | "acked" | "timedOut" | "retried" | "failed" | "stored" | "forwarded" | "expired";

export interface DeliveryEvent {
  messageId: string;
  outcome: DeliveryOutcome;
  timestampMs: number;
  destinationId?: string;
  reason?: string;
  hopCount?: number;
}

export interface MetricsSnapshot {
  sent: number;
  acked: number;
  timedOut: number;
  retried: number;
  failed: number;
  storedForForward: number;
  forwarded: number;
  expired: number;
  /** Current retry queue depth (set externally). */
  retryQueueDepth: number;
  /** Current SAF queue depth (set externally). */
  safQueueDepth: number;
  /** Fraction of messages that were acknowledged (0–1). */
  deliverySuccessRate: number;
  /** ISO timestamp of the most recently recorded event. */
  lastEventAt: string | null;
}

// ---------------------------------------------------------------------------
// DeliveryMetrics
// ---------------------------------------------------------------------------

export class DeliveryMetrics {
  private sent = 0;
  private acked = 0;
  private timedOut = 0;
  private retried = 0;
  private failed = 0;
  private storedForForward = 0;
  private forwarded = 0;
  private expired = 0;

  /** Current queue depths — updated externally via setQueueDepths(). */
  private retryQueueDepth = 0;
  private safQueueDepth = 0;

  /** Rolling history of events (bounded). */
  private readonly history: DeliveryEvent[] = [];
  private readonly maxHistorySize: number;

  private lastEventAt: string | null = null;

  constructor(maxHistorySize = 1_000) {
    this.maxHistorySize = maxHistorySize;
  }

  // ---------------------------------------------------------------------------
  // Recording
  // ---------------------------------------------------------------------------

  record(event: DeliveryEvent): void {
    switch (event.outcome) {
      case "sent":          this.sent++;            break;
      case "acked":         this.acked++;           break;
      case "timedOut":      this.timedOut++;        break;
      case "retried":       this.retried++;         break;
      case "failed":        this.failed++;          break;
      case "stored":        this.storedForForward++; break;
      case "forwarded":     this.forwarded++;       break;
      case "expired":       this.expired++;         break;
    }

    this.lastEventAt = new Date(event.timestampMs).toISOString();

    if (this.history.length >= this.maxHistorySize) {
      this.history.shift();
    }
    this.history.push({ ...event });
  }

  /** Convenience wrappers. */
  recordSent(messageId: string, destinationId?: string): void {
    this.record({ messageId, outcome: "sent", timestampMs: Date.now(), destinationId });
  }

  recordAcked(messageId: string): void {
    this.record({ messageId, outcome: "acked", timestampMs: Date.now() });
  }

  recordTimedOut(messageId: string, destinationId?: string): void {
    this.record({ messageId, outcome: "timedOut", timestampMs: Date.now(), destinationId });
  }

  recordRetried(messageId: string, attemptCount: number): void {
    this.record({ messageId, outcome: "retried", timestampMs: Date.now(), reason: `attempt ${attemptCount}` });
  }

  recordFailed(messageId: string, reason: string, destinationId?: string): void {
    this.record({ messageId, outcome: "failed", timestampMs: Date.now(), reason, destinationId });
  }

  recordStored(messageId: string, destinationId?: string): void {
    this.record({ messageId, outcome: "stored", timestampMs: Date.now(), destinationId });
  }

  recordForwarded(messageId: string): void {
    this.record({ messageId, outcome: "forwarded", timestampMs: Date.now() });
  }

  recordExpired(messageId: string): void {
    this.record({ messageId, outcome: "expired", timestampMs: Date.now() });
  }

  // ---------------------------------------------------------------------------
  // Queue depth
  // ---------------------------------------------------------------------------

  setQueueDepths(retryDepth: number, safDepth: number): void {
    this.retryQueueDepth = retryDepth;
    this.safQueueDepth = safDepth;
  }

  // ---------------------------------------------------------------------------
  // Snapshot
  // ---------------------------------------------------------------------------

  snapshot(): MetricsSnapshot {
    const total = this.sent;
    const rate = total > 0 ? Math.min(1, this.acked / total) : 0;
    return {
      sent: this.sent,
      acked: this.acked,
      timedOut: this.timedOut,
      retried: this.retried,
      failed: this.failed,
      storedForForward: this.storedForForward,
      forwarded: this.forwarded,
      expired: this.expired,
      retryQueueDepth: this.retryQueueDepth,
      safQueueDepth: this.safQueueDepth,
      deliverySuccessRate: parseFloat(rate.toFixed(4)),
      lastEventAt: this.lastEventAt,
    };
  }

  /** Most recent N events from the rolling history. */
  recentEvents(n = 50): DeliveryEvent[] {
    return this.history.slice(-n).map(e => ({ ...e }));
  }

  /** Reset all counters (use in tests). */
  reset(): void {
    this.sent = 0;
    this.acked = 0;
    this.timedOut = 0;
    this.retried = 0;
    this.failed = 0;
    this.storedForForward = 0;
    this.forwarded = 0;
    this.expired = 0;
    this.retryQueueDepth = 0;
    this.safQueueDepth = 0;
    this.history.length = 0;
    this.lastEventAt = null;
  }
}
