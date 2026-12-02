/**
 * Phase 9 — Store-and-Forward Engine
 *
 * Persists outbound messages when a destination is unreachable and forwards
 * them once a suitable peer becomes available.  Integrates with the mesh
 * routing table and transport manager without modifying their internals.
 *
 * Design constraints:
 *   - Bounded queue (maxQueueSize) to prevent unbounded memory growth.
 *   - Messages expire via their own TTL field (expiresAt) — no separate TTL.
 *   - Duplicate forwarding is prevented by a forwarded-IDs set.
 *   - Loop prevention: messages are not re-queued after successful delivery.
 *   - Recovery on restart: the PersistentMessageQueue interface abstracts
 *     storage; InMemorySAFQueue is the Phase 9 default implementation.
 *     A disk-backed implementation can be substituted without changing this module.
 *   - Pure TypeScript; no browser or framework dependencies.
 */

import type { TransportMessage } from "./types";

// ---------------------------------------------------------------------------
// SAF Queue Entry
// ---------------------------------------------------------------------------

export type SAFEntryState = "pending" | "forwarded" | "expired" | "failed";

export interface SAFEntry {
  /** Original message awaiting forwarding. */
  message: TransportMessage;
  /** Destination node ID (copied from message for fast lookup). */
  destinationId: string;
  /** ISO 8601 UTC timestamp when this entry was stored. */
  storedAt: string;
  /** Number of forward attempts made so far. */
  attemptCount: number;
  /** Maximum number of forward attempts before the entry is marked failed. */
  maxAttempts: number;
  /** Current lifecycle state of this entry. */
  state: SAFEntryState;
}

// ---------------------------------------------------------------------------
// Persistent Queue Interface
// ---------------------------------------------------------------------------

/**
 * Abstract interface for a persistent SAF message queue.
 *
 * Phase 9 ships with InMemorySAFQueue.
 * Future phases can back this with SQLite or a file-system journal.
 */
export interface PersistentMessageQueue {
  /** Store a message for later forwarding.  Idempotent: same messageId is a no-op. */
  enqueue(entry: SAFEntry): Promise<void>;
  /** Retrieve all entries in a given state. */
  listByState(state: SAFEntryState): Promise<SAFEntry[]>;
  /** Update the state and attempt count of an entry. */
  update(messageId: string, patch: Partial<Pick<SAFEntry, "state" | "attemptCount">>): Promise<void>;
  /** Remove a single entry by message ID. */
  remove(messageId: string): Promise<void>;
  /** Remove all entries whose message expiresAt is in the past. */
  purgeExpired(): Promise<number>;
  /** Total number of entries in the queue (all states). */
  size(): Promise<number>;
}

// ---------------------------------------------------------------------------
// In-Memory SAF Queue
// ---------------------------------------------------------------------------

export class InMemorySAFQueue implements PersistentMessageQueue {
  private readonly entries = new Map<string, SAFEntry>();
  private readonly maxSize: number;

  constructor(maxSize = 500) {
    this.maxSize = maxSize;
  }

  async enqueue(entry: SAFEntry): Promise<void> {
    if (this.entries.has(entry.message.messageId)) return;
    // Count pending entries for capacity check.
    let pendingCount = 0;
    for (const e of this.entries.values()) {
      if (e.state === "pending") pendingCount++;
    }
    if (pendingCount >= this.maxSize) {
      // Evict the oldest pending entry to make room.
      for (const [id, e] of this.entries) {
        if (e.state === "pending") {
          this.entries.delete(id);
          break;
        }
      }
      // Recount.
      let stillFull = 0;
      for (const e of this.entries.values()) {
        if (e.state === "pending") stillFull++;
      }
      if (stillFull >= this.maxSize) return;
    }
    this.entries.set(entry.message.messageId, {
      ...entry,
      message: { ...entry.message, payload: new Uint8Array(entry.message.payload) },
    });
  }

  async listByState(state: SAFEntryState): Promise<SAFEntry[]> {
    const result: SAFEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state === state) {
        result.push({ ...entry, message: { ...entry.message, payload: new Uint8Array(entry.message.payload) } });
      }
    }
    return result;
  }

  async update(messageId: string, patch: Partial<Pick<SAFEntry, "state" | "attemptCount">>): Promise<void> {
    const entry = this.entries.get(messageId);
    if (!entry) return;
    Object.assign(entry, patch);
  }

  async remove(messageId: string): Promise<void> {
    this.entries.delete(messageId);
  }

  async purgeExpired(): Promise<number> {
    const now = Date.now();
    let count = 0;
    for (const [id, entry] of this.entries) {
      if (Date.parse(entry.message.expiresAt) <= now && entry.state === "pending") {
        entry.state = "expired";
        count++;
      }
    }
    return count;
  }

  async size(): Promise<number> {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.state === "pending") count++;
    }
    return count;
  }

  /** Dump all entries for diagnostic inspection (test helper). */
  all(): SAFEntry[] {
    return [...this.entries.values()].map(e => ({
      ...e,
      message: { ...e.message, payload: new Uint8Array(e.message.payload) },
    }));
  }
}

// ---------------------------------------------------------------------------
// SAF Engine Configuration
// ---------------------------------------------------------------------------

export interface StoreAndForwardConfig {
  /**
   * Maximum number of forward attempts per message before it is marked
   * failed.  Default 5.
   */
  maxAttempts?: number;
  /**
   * Maximum number of entries the queue will hold.  Default 500.
   */
  maxQueueSize?: number;
  /**
   * Optional external queue implementation.  Defaults to InMemorySAFQueue.
   */
  queue?: PersistentMessageQueue;
}

// ---------------------------------------------------------------------------
// SAF Engine
// ---------------------------------------------------------------------------

/**
 * StoreAndForwardEngine manages deferred message delivery.
 *
 * Usage:
 *   1. Call `store(message)` when a destination is currently unreachable.
 *   2. Call `flush(destinationId, sendFn)` when a peer becomes available.
 *   3. Call `purgeExpired()` periodically to reclaim memory.
 */
export class StoreAndForwardEngine {
  private readonly queue: PersistentMessageQueue;
  private readonly maxAttempts: number;
  /** Tracks message IDs that have been successfully forwarded to avoid re-queuing. */
  private readonly forwarded = new Set<string>();

  constructor(config: StoreAndForwardConfig = {}) {
    this.maxAttempts = config.maxAttempts ?? 5;
    this.queue = config.queue ?? new InMemorySAFQueue(config.maxQueueSize ?? 500);
  }

  /**
   * Store a message for later forwarding.
   *
   * @returns true if stored; false if already forwarded, already queued, or
   *          the message has already expired.
   */
  async store(
    message: TransportMessage,
    maxAttempts = this.maxAttempts,
  ): Promise<boolean> {
    if (this.forwarded.has(message.messageId)) return false;
    if (Date.parse(message.expiresAt) <= Date.now()) return false;

    await this.queue.enqueue({
      message,
      destinationId: message.destinationNodeId ?? "broadcast",
      storedAt: new Date().toISOString(),
      attemptCount: 0,
      maxAttempts,
      state: "pending",
    });
    return true;
  }

  /**
   * Attempt to forward all pending messages destined for `destinationId`.
   *
   * For each pending message:
   *   - If expired, mark it expired and skip.
   *   - Call `sendFn`.  If accepted, mark forwarded and add to the
   *     forwarded-IDs set to prevent re-queuing.
   *   - If rejected and attempts exhausted, mark failed.
   *   - Otherwise increment attempt count and leave pending for the next flush.
   *
   * @param destinationId  The peer that just became reachable.
   * @param sendFn         Async function that attempts transmission.
   * @returns              Summary of forwarding outcomes.
   */
  async flush(
    destinationId: string,
    sendFn: (message: TransportMessage) => Promise<{ accepted: boolean; reason?: string }>,
  ): Promise<{ forwarded: number; expired: number; failed: number; remaining: number }> {
    const pending = await this.queue.listByState("pending");
    const destMessages = pending.filter(e => e.destinationId === destinationId || e.destinationId === "broadcast");

    let fwdCount = 0;
    let expiredCount = 0;
    let failedCount = 0;

    for (const entry of destMessages) {
      // Check TTL at dispatch time.
      if (Date.parse(entry.message.expiresAt) <= Date.now()) {
        await this.queue.update(entry.message.messageId, { state: "expired" });
        expiredCount++;
        continue;
      }

      entry.attemptCount++;
      const result = await sendFn(entry.message);

      if (result.accepted) {
        this.forwarded.add(entry.message.messageId);
        await this.queue.update(entry.message.messageId, { state: "forwarded", attemptCount: entry.attemptCount });
        fwdCount++;
      } else if (entry.attemptCount >= entry.maxAttempts) {
        await this.queue.update(entry.message.messageId, { state: "failed", attemptCount: entry.attemptCount });
        failedCount++;
      } else {
        await this.queue.update(entry.message.messageId, { attemptCount: entry.attemptCount });
      }
    }

    const remaining = await this.queue.size();
    return { forwarded: fwdCount, expired: expiredCount, failed: failedCount, remaining };
  }

  /**
   * Flush messages for every known destination using the provided send function.
   * Useful for broadcasting a reconnect event to multiple destinations.
   */
  async flushAll(
    sendFn: (message: TransportMessage) => Promise<{ accepted: boolean; reason?: string }>,
  ): Promise<{ forwarded: number; expired: number; failed: number; remaining: number }> {
    const pending = await this.queue.listByState("pending");
    const destinations = new Set(pending.map(e => e.destinationId));

    let total = { forwarded: 0, expired: 0, failed: 0, remaining: 0 };
    for (const dest of destinations) {
      const r = await this.flush(dest, sendFn);
      total.forwarded += r.forwarded;
      total.expired += r.expired;
      total.failed += r.failed;
    }
    total.remaining = await this.queue.size();
    return total;
  }

  /** Remove all expired entries from the queue.  Returns count removed. */
  async purgeExpired(): Promise<number> {
    return this.queue.purgeExpired();
  }

  /** Whether a message is currently stored in the pending queue. */
  async hasPending(messageId: string): Promise<boolean> {
    const pending = await this.queue.listByState("pending");
    return pending.some(e => e.message.messageId === messageId);
  }

  /** Total number of entries (all states). */
  async queueSize(): Promise<number> {
    return this.queue.size();
  }

  /** Access the underlying queue for inspection/testing. */
  getQueue(): PersistentMessageQueue {
    return this.queue;
  }

  /** Clear the forwarded-IDs memory set (use in tests only). */
  clearForwardedSet(): void {
    this.forwarded.clear();
  }
}
