/**
 * Phase 5 — Message Queue
 *
 * Implements a prioritized, bounded, in-memory message queue supporting:
 *   - Strict FIFO ordering within priority levels (CRITICAL > HIGH > NORMAL > LOW).
 *   - Configurable maximum queue capacity and backpressure signaling.
 *   - Priority-based eviction under backpressure (CRITICAL/HIGH evicts oldest LOW/NORMAL).
 *   - Duplicate message suppression.
 *   - Per-destination queue visibility and inspection.
 *   - Message TTL checks and expired message pruning.
 */

import {
  type MessagePriority,
  type PersistedMessage,
  type QueueStats,
  PRIORITY_WEIGHTS,
} from "./store-and-forward-types";

export interface MessageQueueConfig {
  /** Maximum queue capacity (default 1000). */
  maxCapacity?: number;
  /** High watermark ratio (0.0 to 1.0) at which backpressure is flagged (default 0.9). */
  highWatermark?: number;
}

export interface EnqueueResult {
  accepted: boolean;
  backpressured: boolean;
  evictedMessageId?: string;
  reason?: string;
}

export class MessageQueue {
  private readonly maxCapacity: number;
  private readonly highWatermark: number;

  private readonly items = new Map<string, PersistedMessage>();
  private readonly priorityQueues: Record<MessagePriority, string[]> = {
    CRITICAL: [],
    HIGH: [],
    NORMAL: [],
    LOW: [],
  };

  constructor(config: MessageQueueConfig = {}) {
    this.maxCapacity = config.maxCapacity ?? 1000;
    this.highWatermark = config.highWatermark ?? 0.9;
  }

  // ---------------------------------------------------------------------------
  // Enqueue / Dequeue
  // ---------------------------------------------------------------------------

  /**
   * Enqueue a message according to its priority level.
   *
   * Rejects duplicate message IDs.
   * Rejects messages whose TTL has already expired.
   * Handles capacity limits with backpressure signaling and priority eviction.
   */
  enqueue(message: PersistedMessage): EnqueueResult {
    if (this.items.has(message.messageId)) {
      return {
        accepted: false,
        backpressured: this.isBackpressured(),
        reason: `Duplicate message: "${message.messageId}" is already queued`,
      };
    }

    if (Date.parse(message.expiresAt) <= Date.now()) {
      return {
        accepted: false,
        backpressured: this.isBackpressured(),
        reason: `Message "${message.messageId}" has already expired`,
      };
    }

    let evictedId: string | undefined;

    // Handle capacity overflow / backpressure
    if (this.items.size >= this.maxCapacity) {
      // Check if higher-priority message can evict a lower-priority message
      const priorityWeight = PRIORITY_WEIGHTS[message.priority];
      let evictTargetId: string | undefined;

      // Try evicting from LOW first, then NORMAL if incoming is CRITICAL
      if (this.priorityQueues.LOW.length > 0 && priorityWeight < PRIORITY_WEIGHTS.LOW) {
        evictTargetId = this.priorityQueues.LOW[0];
      } else if (
        this.priorityQueues.NORMAL.length > 0 &&
        priorityWeight < PRIORITY_WEIGHTS.NORMAL
      ) {
        evictTargetId = this.priorityQueues.NORMAL[0];
      }

      if (evictTargetId) {
        this.remove(evictTargetId);
        evictedId = evictTargetId;
      } else {
        return {
          accepted: false,
          backpressured: true,
          reason: `Queue capacity reached (${this.maxCapacity}) and no lower-priority message can be evicted`,
        };
      }
    }

    this.items.set(message.messageId, message);
    this.priorityQueues[message.priority].push(message.messageId);

    const backpressured = this.isBackpressured();
    return {
      accepted: true,
      backpressured,
      evictedMessageId: evictedId,
    };
  }

  /**
   * Retrieve and remove the next message ready for processing.
   * Evaluates priorities in order (CRITICAL -> HIGH -> NORMAL -> LOW).
   * Within each priority, follows FIFO ordering.
   * Automatically drops and skips expired messages.
   */
  dequeue(): PersistedMessage | undefined {
    this.pruneExpired();

    const priorities: MessagePriority[] = ["CRITICAL", "HIGH", "NORMAL", "LOW"];
    for (const priority of priorities) {
      const q = this.priorityQueues[priority];
      while (q.length > 0) {
        const id = q.shift()!;
        const msg = this.items.get(id);
        if (msg) {
          this.items.delete(id);
          return msg;
        }
      }
    }

    return undefined;
  }

  /**
   * Inspect the next message without removing it from the queue.
   */
  peek(): PersistedMessage | undefined {
    this.pruneExpired();

    const priorities: MessagePriority[] = ["CRITICAL", "HIGH", "NORMAL", "LOW"];
    for (const priority of priorities) {
      const q = this.priorityQueues[priority];
      for (const id of q) {
        const msg = this.items.get(id);
        if (msg) return msg;
      }
    }

    return undefined;
  }

  /**
   * Remove a specific message by ID.
   */
  remove(messageId: string): boolean {
    const msg = this.items.get(messageId);
    if (!msg) return false;

    this.items.delete(messageId);
    const q = this.priorityQueues[msg.priority];
    const idx = q.indexOf(messageId);
    if (idx >= 0) {
      q.splice(idx, 1);
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // TTL Pruning & Expiration
  // ---------------------------------------------------------------------------

  /**
   * Prune all expired messages from the queue.
   * Returns array of expired messages that were removed.
   */
  pruneExpired(): PersistedMessage[] {
    const now = Date.now();
    const expired: PersistedMessage[] = [];

    for (const [id, msg] of Array.from(this.items.entries())) {
      if (Date.parse(msg.expiresAt) <= now) {
        this.items.delete(id);
        const q = this.priorityQueues[msg.priority];
        const idx = q.indexOf(id);
        if (idx >= 0) q.splice(idx, 1);
        expired.push(msg);
      }
    }

    return expired;
  }

  // ---------------------------------------------------------------------------
  // Inspection & Queries
  // ---------------------------------------------------------------------------

  has(messageId: string): boolean {
    return this.items.has(messageId);
  }

  get(messageId: string): PersistedMessage | undefined {
    return this.items.get(messageId);
  }

  size(): number {
    return this.items.size;
  }

  isEmpty(): boolean {
    return this.items.size === 0;
  }

  isBackpressured(): boolean {
    return this.items.size >= Math.floor(this.maxCapacity * this.highWatermark);
  }

  /**
   * Retrieve all messages addressed to a specific destination node,
   * sorted by priority (CRITICAL -> HIGH -> NORMAL -> LOW) and FIFO within priority.
   */
  getByDestination(destinationId: string): PersistedMessage[] {
    this.pruneExpired();
    const results: PersistedMessage[] = [];
    const priorities: MessagePriority[] = ["CRITICAL", "HIGH", "NORMAL", "LOW"];

    for (const priority of priorities) {
      for (const id of this.priorityQueues[priority]) {
        const msg = this.items.get(id);
        if (msg && msg.destinationNodeId === destinationId) {
          results.push(msg);
        }
      }
    }

    return results;
  }

  /**
   * Retrieve all queued messages sorted by priority and FIFO.
   */
  getAll(): PersistedMessage[] {
    this.pruneExpired();
    const results: PersistedMessage[] = [];
    const priorities: MessagePriority[] = ["CRITICAL", "HIGH", "NORMAL", "LOW"];

    for (const priority of priorities) {
      for (const id of this.priorityQueues[priority]) {
        const msg = this.items.get(id);
        if (msg) results.push(msg);
      }
    }

    return results;
  }

  /**
   * Get aggregated queue metrics and statistics.
   */
  getStats(): QueueStats {
    const byPriority: Record<MessagePriority, number> = {
      CRITICAL: this.priorityQueues.CRITICAL.length,
      HIGH: this.priorityQueues.HIGH.length,
      NORMAL: this.priorityQueues.NORMAL.length,
      LOW: this.priorityQueues.LOW.length,
    };

    const byStatus: Record<string, number> = {
      QUEUED: 0,
      PENDING: 0,
      FORWARDED: 0,
      DELIVERED: 0,
      EXPIRED: 0,
      FAILED: 0,
    };

    const byDestination: Record<string, number> = {};
    let oldestCreatedAt: string | undefined;
    let newestCreatedAt: string | undefined;

    for (const msg of this.items.values()) {
      byStatus[msg.status] = (byStatus[msg.status] ?? 0) + 1;
      byDestination[msg.destinationNodeId] = (byDestination[msg.destinationNodeId] ?? 0) + 1;

      if (!oldestCreatedAt || msg.createdAt < oldestCreatedAt) {
        oldestCreatedAt = msg.createdAt;
      }
      if (!newestCreatedAt || msg.createdAt > newestCreatedAt) {
        newestCreatedAt = msg.createdAt;
      }
    }

    return {
      total: this.items.size,
      byPriority,
      byStatus: byStatus as QueueStats["byStatus"],
      byDestination,
      isBackpressured: this.isBackpressured(),
      oldestCreatedAt,
      newestCreatedAt,
    };
  }

  clear(): void {
    this.items.clear();
    this.priorityQueues.CRITICAL = [];
    this.priorityQueues.HIGH = [];
    this.priorityQueues.NORMAL = [];
    this.priorityQueues.LOW = [];
  }
}
