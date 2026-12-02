/**
 * Phase 9/10 Hardening — Retry Manager with Exponential Backoff
 *
 * Manages a bounded retry queue for messages that failed to reach their
 * destination.  On each retry it looks up an alternative route in the routing
 * table and attempts re-transmission through the mesh engine.
 *
 * Design constraints:
 *   - Bounded queue (maxQueueSize entries) to prevent unbounded memory growth.
 *   - Configurable per-message retry limit and exponential backoff.
 *   - Each retry attempt uses an alternative route when the primary failed.
 *   - Exhausted retries surface a "route failure" notification to the caller.
 *   - Jitter is added to spread load when many messages retry simultaneously.
 *   - Pure TypeScript; no browser or framework dependencies.
 *
 * Backoff formula:
 *   delay = min(initialDelayMs * 2^attempt, maxDelayMs) + jitter
 *   jitter = random value in [0, jitterMs) when jitterMs > 0
 */

import type { RetryRecord } from "./mesh-types";
import type { TransportMessage } from "./types";

export type RetryAttemptFn = (
  record: RetryRecord,
) => Promise<{ accepted: boolean; reason?: string }>;

export type RetryExhaustedFn = (record: RetryRecord) => void;

export interface RetryManagerConfig {
  /** Maximum retry attempts per message. Default 3. */
  maxAttempts?: number;
  /**
   * Initial delay between attempts in ms.
   * Used as base for exponential backoff.  Default 2 000.
   * @deprecated Use `initialDelayMs` for new code.  If only `retryIntervalMs`
   *   is set, it is used as `initialDelayMs` for backward compatibility.
   */
  retryIntervalMs?: number;
  /** Initial backoff delay in ms.  Default 2 000 (or `retryIntervalMs` if set). */
  initialDelayMs?: number;
  /** Maximum backoff delay in ms.  Default 30 000. */
  maxDelayMs?: number;
  /** Maximum random jitter added to each delay in ms.  Default 500. */
  jitterMs?: number;
  /** Maximum number of records in the retry queue. Default 200. */
  maxQueueSize?: number;
  /**
   * Optional clock function for deterministic testing.
   * Defaults to Date.now.
   */
  now?: () => number;
}

export class RetryManager {
  private readonly queue = new Map<string, RetryRecord>();
  private readonly maxAttempts: number;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterMs: number;
  private readonly maxQueueSize: number;
  private readonly nowFn: () => number;
  private timerId: ReturnType<typeof setInterval> | null = null;

  constructor(config: RetryManagerConfig = {}) {
    this.maxAttempts = config.maxAttempts ?? 3;
    // Backward-compatible: retryIntervalMs feeds initialDelayMs if the new
    // field isn't explicitly set.
    this.initialDelayMs = config.initialDelayMs ?? config.retryIntervalMs ?? 2_000;
    this.maxDelayMs = config.maxDelayMs ?? 30_000;
    this.jitterMs = config.jitterMs ?? 500;
    this.maxQueueSize = config.maxQueueSize ?? 200;
    this.nowFn = config.now ?? Date.now;
  }

  /**
   * Compute the exponential backoff delay for a given attempt number.
   *
   * @param attempt   Zero-based attempt index (0 = first retry).
   * @param withJitter Whether to add random jitter.  Pass false for deterministic tests.
   */
  computeDelay(attempt: number, withJitter = true): number {
    const base = Math.min(
      this.initialDelayMs * Math.pow(2, attempt),
      this.maxDelayMs,
    );
    const jitter = withJitter && this.jitterMs > 0
      ? Math.floor(Math.random() * this.jitterMs)
      : 0;
    return base + jitter;
  }

  /**
   * Enqueue a message for retry.
   *
   * @returns true if enqueued; false if the queue is full or the message
   *          is already tracked.
   */
  enqueue(
    message: TransportMessage,
    adapterId: string,
    maxAttempts = this.maxAttempts,
    retryIntervalMs = this.initialDelayMs,
  ): boolean {
    if (this.queue.has(message.messageId)) return false;
    if (this.queue.size >= this.maxQueueSize) return false;

    const delay = this.computeDelay(0);
    const record: RetryRecord = {
      messageId: message.messageId,
      message: { ...message, payload: new Uint8Array(message.payload) },
      adapterId,
      destinationId: message.destinationNodeId ?? "broadcast",
      attemptCount: 0,
      maxAttempts,
      retryIntervalMs,
      nextRetryAtMs: this.nowFn() + delay,
    };

    this.queue.set(message.messageId, record);
    return true;
  }

  /** Remove a message from the retry queue (e.g. after successful delivery). */
  remove(messageId: string): boolean {
    return this.queue.delete(messageId);
  }

  /** Whether a message is currently queued for retry. */
  has(messageId: string): boolean {
    return this.queue.has(messageId);
  }

  /** Number of messages currently queued. */
  size(): number {
    return this.queue.size;
  }

  /**
   * Process all retry records whose nextRetryAtMs has elapsed.
   *
   * For each due record:
   *   1. Increment attemptCount.
   *   2. Call attemptFn.  If accepted, remove from queue.
   *   3. If not accepted and attempts exhausted, call exhaustedFn and remove.
   *   4. Otherwise schedule the next retry with exponential backoff.
   *
   * This method is idempotent and safe to call on a timer tick.
   */
  async tick(
    attemptFn: RetryAttemptFn,
    exhaustedFn: RetryExhaustedFn,
  ): Promise<void> {
    const now = this.nowFn();

    // Collect due records first to avoid mutating the map during iteration.
    const due: RetryRecord[] = [];
    for (const record of this.queue.values()) {
      if (now >= record.nextRetryAtMs) {
        due.push(record);
      }
    }

    for (const record of due) {
      // Message may have expired since it was queued.
      if (Date.parse(record.message.expiresAt) <= now) {
        this.queue.delete(record.messageId);
        continue;
      }

      record.attemptCount++;

      const result = await attemptFn(record);

      if (result.accepted) {
        this.queue.delete(record.messageId);
        continue;
      }

      if (record.attemptCount >= record.maxAttempts) {
        this.queue.delete(record.messageId);
        exhaustedFn(record);
        continue;
      }

      // Schedule next attempt with exponential backoff.
      const delay = this.computeDelay(record.attemptCount);
      record.nextRetryAtMs = this.nowFn() + delay;
    }
  }

  /**
   * Start an internal timer that calls tick() automatically.
   *
   * @param attemptFn    Called for each due retry record.
   * @param exhaustedFn  Called when a record exhausts all attempts.
   * @param intervalMs   Timer interval.  Defaults to initialDelayMs / 2 so
   *                     retries fire approximately on schedule.
   */
  start(
    attemptFn: RetryAttemptFn,
    exhaustedFn: RetryExhaustedFn,
    intervalMs?: number,
  ): void {
    if (this.timerId !== null) return;
    const interval = intervalMs ?? Math.max(100, this.initialDelayMs / 2);
    this.timerId = setInterval(() => {
      void this.tick(attemptFn, exhaustedFn);
    }, interval);
    this.timerId.unref?.();
  }

  /** Stop the internal retry timer. */
  stop(): void {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  /** Stop the timer and drain the queue. */
  clear(): void {
    this.stop();
    this.queue.clear();
  }
}
