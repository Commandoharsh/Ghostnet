/**
 * Phase 5 — Queue Manager
 *
 * Coordinates between in-memory prioritized MessageQueue, persistent storage
 * (IPersistentMessageStore), and the DeliveryTracker.
 *
 * Guarantees:
 *   - Durability First: Outbound messages are committed to persistent storage
 *     BEFORE being queued in memory or handed to transport adapters.
 *   - Consistency: Status transitions in DeliveryTracker are mirrored to
 *     persistent storage.
 *   - Safe Recovery: Survives application crashes and reloads, restoring
 *     pending messages and expiring out-of-date packets.
 */

import { MessageQueue } from "./message-queue";
import { DeliveryTracker } from "./delivery-tracker";
import {
  type DeliveryStatus,
  type IPersistentMessageStore,
  type PersistedMessage,
  type QueueStats,
  type StoreAndForwardConfig,
  type StoreAndForwardRole,
  validateStoreAndForwardMessage,
} from "./store-and-forward-types";

export interface QueueManagerOptions {
  storage: IPersistentMessageStore;
  deliveryTracker: DeliveryTracker;
  config?: StoreAndForwardConfig;
}

export class QueueManager {
  private readonly storage: IPersistentMessageStore;
  private readonly tracker: DeliveryTracker;
  private readonly queue: MessageQueue;
  private readonly deliveredRetentionMs: number;
  private readonly maxPayloadBytes: number;
  private readonly maxTtlMs: number;

  constructor(options: QueueManagerOptions) {
    this.storage = options.storage;
    this.tracker = options.deliveryTracker;
    this.deliveredRetentionMs = options.config?.deliveredRetentionMs ?? 3_600_000; // 1 hour default
    this.maxPayloadBytes = options.config?.maxPayloadBytes ?? 65_536;
    this.maxTtlMs = options.config?.maxTtlMs ?? 7 * 24 * 60 * 60 * 1000;

    this.queue = new MessageQueue({
      maxCapacity: options.config?.maxQueueSize ?? 1000,
    });
  }

  // ---------------------------------------------------------------------------
  // Enqueue
  // ---------------------------------------------------------------------------

  /**
   * Enqueue a message with durability-first guarantees.
   */
  async enqueue(
    message: PersistedMessage,
  ): Promise<{ accepted: boolean; reason?: string; backpressured?: boolean }> {
    // 1. Strict validation
    const validation = validateStoreAndForwardMessage(
      message,
      this.maxPayloadBytes,
      this.maxTtlMs,
    );
    if (!validation.valid) {
      const errMsgs = validation.errors.map((e) => `${e.field}: ${e.message}`).join("; ");
      return { accepted: false, reason: `Validation failed: ${errMsgs}` };
    }

    // 2. Duplicate check against in-memory queue & persistent store
    if (this.queue.has(message.messageId)) {
      return { accepted: false, reason: `Message "${message.messageId}" is already queued` };
    }

    const existingInStore = await this.storage.get(message.messageId);
    if (existingInStore) {
      return {
        accepted: false,
        reason: `Message "${message.messageId}" already exists in persistent store with status "${existingInStore.status}"`,
      };
    }

    // 3. Persist to storage FIRST (durability-first before memory or transport)
    try {
      await this.storage.insert(message);
    } catch (err) {
      return {
        accepted: false,
        reason: `Failed to persist message to store: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // 4. Enqueue in prioritized in-memory queue
    const queueResult = this.queue.enqueue(message);
    if (!queueResult.accepted) {
      // Revert from storage if in-memory queue rejected (e.g. backpressure capacity exceeded)
      await this.storage.delete(message.messageId);
      return {
        accepted: false,
        backpressured: queueResult.backpressured,
        reason: queueResult.reason ?? "Queue rejected message",
      };
    }

    // If an older lower-priority message was evicted under backpressure, mark it in storage and tracker
    if (queueResult.evictedMessageId) {
      await this.failDelivery(
        queueResult.evictedMessageId,
        "Evicted from queue due to backpressure overflow",
      );
    }

    // 5. Register in delivery tracker
    this.tracker.track(message);

    return {
      accepted: true,
      backpressured: queueResult.backpressured,
    };
  }

  // ---------------------------------------------------------------------------
  // Dequeue / Peek
  // ---------------------------------------------------------------------------

  dequeueNext(): PersistedMessage | undefined {
    return this.queue.dequeue();
  }

  peekNext(): PersistedMessage | undefined {
    return this.queue.peek();
  }

  peekNextForDestination(destinationId: string): PersistedMessage | undefined {
    const list = this.queue.getByDestination(destinationId);
    return list.length > 0 ? list[0] : undefined;
  }

  getMessagesForDestination(destinationId: string): PersistedMessage[] {
    return this.queue.getByDestination(destinationId);
  }

  // ---------------------------------------------------------------------------
  // Delivery State Transitions
  // ---------------------------------------------------------------------------

  /**
   * Record a delivery attempt. Updates in-memory tracker and persistent store.
   */
  async recordAttempt(messageId: string, timestamp?: string): Promise<void> {
    const record = this.tracker.markAttempt(messageId, timestamp);
    if (!record) return;

    const stored = await this.storage.get(messageId);
    if (stored) {
      stored.status = "PENDING";
      stored.attemptCount = record.attemptCount;
      stored.lastAttemptAt = record.lastAttemptAt;
      await this.storage.update(stored);
    }
  }

  /**
   * Record successful hop-level transmission.
   * If role is relay, status transitions to FORWARDED.
   * If role is originator, status remains PENDING awaiting end-to-end ACK.
   */
  async recordHopTransmitted(
    messageId: string,
    role: StoreAndForwardRole = "originator",
  ): Promise<void> {
    const record = this.tracker.markHopTransmitted(messageId, role);
    if (!record) return;

    const stored = await this.storage.get(messageId);
    if (stored) {
      stored.status = record.status;
      await this.storage.update(stored);
    }
  }

  /**
   * Record end-to-end delivery confirmation.
   * Removes message from active queue, updates status in tracker & storage,
   * or purges immediately if delivered retention is 0.
   */
  async acknowledgeDelivery(
    messageId: string,
    ackedBy: string,
    deliveredAt?: string,
  ): Promise<void> {
    this.queue.remove(messageId);
    const record = this.tracker.markDelivered(messageId, ackedBy, deliveredAt);

    if (this.deliveredRetentionMs === 0) {
      await this.storage.delete(messageId);
      return;
    }

    const stored = await this.storage.get(messageId);
    if (stored) {
      stored.status = "DELIVERED";
      stored.deliveredAt = record?.deliveredAt ?? deliveredAt ?? new Date().toISOString();
      await this.storage.update(stored);
    }
  }

  /**
   * Mark message as permanently FAILED (e.g. retries exhausted, rejected).
   */
  async failDelivery(messageId: string, reason: string): Promise<void> {
    this.queue.remove(messageId);
    this.tracker.markFailed(messageId, reason);

    const stored = await this.storage.get(messageId);
    if (stored) {
      stored.status = "FAILED";
      stored.failedReason = reason;
      await this.storage.update(stored);
    }
  }

  /**
   * Mark message as EXPIRED due to TTL expiration.
   */
  async expireMessage(messageId: string, reason = "Message TTL expired"): Promise<void> {
    this.queue.remove(messageId);
    this.tracker.markExpired(messageId, reason);

    const stored = await this.storage.get(messageId);
    if (stored) {
      stored.status = "EXPIRED";
      stored.failedReason = reason;
      await this.storage.update(stored);
    }
  }

  /**
   * Prune all expired messages from the queue and synchronize them to storage.
   */
  async pruneExpired(): Promise<PersistedMessage[]> {
    const expiredList = this.queue.pruneExpired();
    for (const msg of expiredList) {
      await this.expireMessage(msg.messageId);
    }
    return expiredList;
  }

  // ---------------------------------------------------------------------------
  // Application Restart Recovery
  // ---------------------------------------------------------------------------

  /**
   * Recover pending messages from persistent storage on application startup.
   */
  async recoverFromStorage(): Promise<{
    recoveredCount: number;
    expiredCount: number;
  }> {
    const all = await this.storage.getAll();
    this.tracker.loadRecords(all);

    const now = Date.now();
    let recoveredCount = 0;
    let expiredCount = 0;

    const pending = all.filter(
      (m) => m.status === "QUEUED" || m.status === "PENDING" || m.status === "FORWARDED",
    );

    // Sort by priority and original enqueued timestamp to restore deterministic queue ordering
    pending.sort((a, b) => {
      const pDiff =
        (a.priority === "CRITICAL" ? 0 : a.priority === "HIGH" ? 1 : a.priority === "NORMAL" ? 2 : 3) -
        (b.priority === "CRITICAL" ? 0 : b.priority === "HIGH" ? 1 : b.priority === "NORMAL" ? 2 : 3);
      if (pDiff !== 0) return pDiff;
      return a.enqueuedAtMs - b.enqueuedAtMs;
    });

    for (const msg of pending) {
      if (Date.parse(msg.expiresAt) <= now) {
        await this.expireMessage(msg.messageId, "Message expired during application downtime");
        expiredCount++;
      } else {
        // Enqueue into in-memory queue
        this.queue.enqueue(msg);
        recoveredCount++;
      }
    }

    return { recoveredCount, expiredCount };
  }

  // ---------------------------------------------------------------------------
  // Inspection & Queries
  // ---------------------------------------------------------------------------

  getQueueStats(): QueueStats {
    return this.queue.getStats();
  }

  getQueueSize(): number {
    return this.queue.size();
  }

  has(messageId: string): boolean {
    return this.queue.has(messageId);
  }

  getMessage(messageId: string): PersistedMessage | undefined {
    return this.queue.get(messageId);
  }

  async remove(messageId: string): Promise<boolean> {
    this.queue.remove(messageId);
    return this.storage.delete(messageId);
  }

  async clear(): Promise<void> {
    this.queue.clear();
    await this.storage.clear();
    this.tracker.clear();
  }
}
