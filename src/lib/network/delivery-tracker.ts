/**
 * Phase 5 — Delivery Tracker
 *
 * Tracks the delivery lifecycle of store-and-forward messages across all states:
 *   QUEUED -> PENDING -> FORWARDED -> DELIVERED / EXPIRED / FAILED
 *
 * Core invariant:
 *   An adapter accepting a packet does NOT mean the destination received it.
 *   Hop-level transmission merely marks a message PENDING (on originator) or
 *   FORWARDED (on intermediate relay). ONLY a verified end-to-end ACK can
 *   transition a message to DELIVERED status.
 *
 * State is synchronized with persistent storage to survive application restarts.
 */

import {
  type DeliveryRecord,
  type DeliveryStatus,
  type PersistedMessage,
  type StoreAndForwardRole,
} from "./store-and-forward-types";

export type DeliveryStatusListener = (record: DeliveryRecord) => void;

export class DeliveryTracker {
  private readonly records = new Map<string, DeliveryRecord>();
  private readonly listeners = new Set<DeliveryStatusListener>();

  /**
   * Register a new message for tracking or update an existing record.
   */
  track(message: PersistedMessage): DeliveryRecord {
    const existing = this.records.get(message.messageId);
    if (existing) {
      existing.status = message.status;
      existing.attemptCount = message.attemptCount;
      existing.lastAttemptAt = message.lastAttemptAt;
      existing.deliveredAt = message.deliveredAt;
      existing.failedReason = message.failedReason;
      existing.isEndToEndDelivered = message.status === "DELIVERED";
      return existing;
    }

    const record: DeliveryRecord = {
      messageId: message.messageId,
      sourceNodeId: message.sourceNodeId,
      destinationNodeId: message.destinationNodeId,
      status: message.status,
      priority: message.priority,
      createdAt: message.createdAt,
      lastAttemptAt: message.lastAttemptAt,
      deliveredAt: message.deliveredAt,
      attemptCount: message.attemptCount,
      failedReason: message.failedReason,
      isEndToEndDelivered: message.status === "DELIVERED",
    };

    this.records.set(message.messageId, record);
    this.notify(record);
    return record;
  }

  /**
   * Record a delivery attempt. Transitions status to PENDING and increments attempt count.
   */
  markAttempt(messageId: string, timestamp?: string): DeliveryRecord | undefined {
    const record = this.records.get(messageId);
    if (!record) return undefined;

    record.status = "PENDING";
    record.attemptCount++;
    record.lastAttemptAt = timestamp ?? new Date().toISOString();

    this.notify(record);
    return record;
  }

  /**
   * Record successful hop-level transmission.
   *
   * Crucial invariant:
   * Hop-level acceptance does NOT establish DELIVERED status!
   * For relay nodes, transitions to FORWARDED.
   * For originator nodes, remains PENDING awaiting end-to-end acknowledgement.
   */
  markHopTransmitted(
    messageId: string,
    role: StoreAndForwardRole = "originator",
  ): DeliveryRecord | undefined {
    const record = this.records.get(messageId);
    if (!record) return undefined;

    if (role === "relay") {
      record.status = "FORWARDED";
    } else {
      // Originator remains PENDING until end-to-end ACK arrives
      record.status = "PENDING";
    }

    this.notify(record);
    return record;
  }

  /**
   * Record verified end-to-end delivery acknowledgement.
   * Only this method transitions a message to DELIVERED status.
   */
  markDelivered(
    messageId: string,
    ackedBy: string,
    deliveredAt?: string,
  ): DeliveryRecord | undefined {
    const record = this.records.get(messageId);
    if (!record) return undefined;

    record.status = "DELIVERED";
    record.isEndToEndDelivered = true;
    record.ackedBy = ackedBy;
    record.deliveredAt = deliveredAt ?? new Date().toISOString();

    this.notify(record);
    return record;
  }

  /**
   * Mark message as EXPIRED due to TTL expiration.
   */
  markExpired(messageId: string, reason = "Message TTL expired"): DeliveryRecord | undefined {
    const record = this.records.get(messageId);
    if (!record) return undefined;

    record.status = "EXPIRED";
    record.failedReason = reason;

    this.notify(record);
    return record;
  }

  /**
   * Mark message as permanently FAILED (e.g. retries exhausted, fatal error).
   */
  markFailed(messageId: string, reason: string): DeliveryRecord | undefined {
    const record = this.records.get(messageId);
    if (!record) return undefined;

    record.status = "FAILED";
    record.failedReason = reason;

    this.notify(record);
    return record;
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  getRecord(messageId: string): DeliveryRecord | undefined {
    return this.records.get(messageId);
  }

  getStatus(messageId: string): DeliveryStatus | undefined {
    return this.records.get(messageId)?.status;
  }

  isDelivered(messageId: string): boolean {
    const rec = this.records.get(messageId);
    return rec?.status === "DELIVERED" && rec.isEndToEndDelivered;
  }

  isPending(messageId: string): boolean {
    const rec = this.records.get(messageId);
    return rec?.status === "PENDING" || rec?.status === "QUEUED" || rec?.status === "FORWARDED";
  }

  getByDestination(destinationId: string): DeliveryRecord[] {
    const results: DeliveryRecord[] = [];
    for (const r of this.records.values()) {
      if (r.destinationNodeId === destinationId) results.push(r);
    }
    return results;
  }

  getByStatus(status: DeliveryStatus): DeliveryRecord[] {
    const results: DeliveryRecord[] = [];
    for (const r of this.records.values()) {
      if (r.status === status) results.push(r);
    }
    return results;
  }

  getAll(): DeliveryRecord[] {
    return Array.from(this.records.values());
  }

  // ---------------------------------------------------------------------------
  // Restart Recovery & Synchronization
  // ---------------------------------------------------------------------------

  /**
   * Load existing persisted messages into the delivery tracker after application restart.
   */
  loadRecords(messages: PersistedMessage[]): void {
    for (const msg of messages) {
      this.track(msg);
    }
  }

  // ---------------------------------------------------------------------------
  // Subscriptions & Lifecycle
  // ---------------------------------------------------------------------------

  onStatusChange(handler: DeliveryStatusListener): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  private notify(record: DeliveryRecord): void {
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        // Isolate listener failures
      }
    }
  }

  clear(): void {
    this.records.clear();
    this.listeners.clear();
  }
}
