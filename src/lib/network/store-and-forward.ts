/**
 * Phase 5 — Store-and-Forward Engine
 *
 * Central engine responsible for:
 *   - Accepting outbound messages and enforcing durability before transmission.
 *   - Destination reachability checking via MeshEngine routing and neighbor tables.
 *   - Storing messages when destination or intermediate hops are unreachable.
 *   - Scheduling queued messages according to priority (CRITICAL > HIGH > NORMAL > LOW) and FIFO.
 *   - Exponential backoff retry management with configurable limits and jitter.
 *   - Processing end-to-end ACKs to transition messages to DELIVERED.
 *   - Intermediate node store-and-forward when next hop routes are broken or unavailable.
 *   - Safe recovery of pending and expired messages after application restart or crash.
 *   - Automatic delivery retry immediately when connectivity to destination returns.
 *   - Retention policy enforcement and duplicate message suppression.
 */

import { MeshEngine } from "./mesh-engine";
import { DeliveryTracker } from "./delivery-tracker";
import { QueueManager } from "./queue-manager";
import { IndexedDBPersistentStore, MemoryPersistentStore } from "./persistent-message-store";
import {
  calculateCrc32,
  type DeliveryRecord,
  type DeliveryStatus,
  type IPersistentMessageStore,
  type MessagePriority,
  type PersistedMessage,
  type QueueStats,
  type StoreAndForwardConfig,
} from "./store-and-forward-types";
import type { AckRecord } from "./mesh-types";
import type { TransportMessage } from "./types";

export interface ScheduledRetry {
  messageId: string;
  destinationId: string;
  attemptCount: number;
  nextAttemptAtMs: number;
}

export class StoreAndForwardEngine {
  readonly meshEngine: MeshEngine;
  private readonly storage: IPersistentMessageStore;
  private readonly tracker: DeliveryTracker;
  private readonly queueManager: QueueManager;

  private readonly maxAttempts: number;
  private readonly initialRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly backoffMultiplier: number;
  private readonly jitter: number;
  private readonly tickIntervalMs: number;
  private readonly defaultTtlMs: number;

  private timerId: ReturnType<typeof setInterval> | null = null;
  private isStarted = false;

  private readonly scheduledRetries = new Map<string, ScheduledRetry>();

  // Cleanup handles for MeshEngine event subscriptions
  private unsubscribeAck: (() => void) | null = null;
  private unsubscribeNeighbor: (() => void) | null = null;
  private unsubscribeRouteFailure: (() => void) | null = null;

  constructor(meshEngine: MeshEngine, config: StoreAndForwardConfig = {}) {
    this.meshEngine = meshEngine;

    // Use injected storage if provided; in browser default to IndexedDB; in Node fallback to MemoryPersistentStore if indexedDB is absent
    if (config.storage) {
      this.storage = config.storage;
    } else if (typeof indexedDB !== "undefined") {
      this.storage = new IndexedDBPersistentStore();
    } else {
      this.storage = new MemoryPersistentStore();
    }

    this.maxAttempts = config.maxAttempts ?? 5;
    this.initialRetryDelayMs = config.initialRetryDelayMs ?? 1000;
    this.maxRetryDelayMs = config.maxRetryDelayMs ?? 60_000;
    this.backoffMultiplier = config.backoffMultiplier ?? 2.0;
    this.jitter = config.jitter ?? 0.1;
    this.tickIntervalMs = config.tickIntervalMs ?? 500;
    this.defaultTtlMs = config.defaultTtlMs ?? 24 * 60 * 60 * 1000; // 24 hours

    this.tracker = new DeliveryTracker();
    this.queueManager = new QueueManager({
      storage: this.storage,
      deliveryTracker: this.tracker,
      config,
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.isStarted) return;

    await this.storage.initialize();

    // Recover pending and expired messages from persistent storage
    await this.queueManager.recoverFromStorage();

    // Subscribe to end-to-end ACKs from MeshEngine
    this.unsubscribeAck = this.meshEngine.onAck((ackRecord: AckRecord) => {
      void this.handleAck(ackRecord);
    });

    // Subscribe to neighbor table changes to detect reconnected nodes
    this.unsubscribeNeighbor = this.meshEngine.onNeighborChanged((nodeId, event) => {
      if (event === "added" || event === "refreshed") {
        this.notifyConnectivity(nodeId);
      }
    });

    // Subscribe to route failure events
    this.unsubscribeRouteFailure = this.meshEngine.onRouteFailure((messageId) => {
      const msg = this.queueManager.getMessage(messageId);
      if (msg) {
        this.scheduleRetry(messageId, msg.attemptCount);
      }
    });

    // Attach to MeshEngine so it can route intermediate store-and-forward packets
    this.meshEngine.setStoreAndForward(this);

    // Start background timer for retries and TTL pruning
    this.timerId = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.timerId.unref?.();

    this.isStarted = true;

    // Immediately evaluate queue in case destinations are already reachable
    void this.tick();
  }

  async stop(): Promise<void> {
    if (!this.isStarted) return;

    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }

    this.unsubscribeAck?.();
    this.unsubscribeAck = null;

    this.unsubscribeNeighbor?.();
    this.unsubscribeNeighbor = null;

    this.unsubscribeRouteFailure?.();
    this.unsubscribeRouteFailure = null;

    this.meshEngine.setStoreAndForward(null);

    this.scheduledRetries.clear();

    await this.storage.close();
    this.isStarted = false;
  }

  // ---------------------------------------------------------------------------
  // Outbound Message Sending
  // ---------------------------------------------------------------------------

  /**
   * Send an outbound message with offline persistence and guaranteed store-and-forward.
   *
   * 1. Validates payload integrity, timestamps, destination IDs.
   * 2. Commits message to persistent storage before attempting any network I/O.
   * 3. Checks destination reachability:
   *    - If destination is reachable, attempts immediate dispatch.
   *    - If destination is offline/unreachable, queues message safely for automatic delivery upon reconnection.
   */
  async send(
    message: TransportMessage,
    priority: MessagePriority = "NORMAL",
  ): Promise<{
    accepted: boolean;
    messageId: string;
    status: DeliveryStatus;
    reason?: string;
  }> {
    const now = Date.now();
    const createdAt = message.createdAt || new Date(now).toISOString();
    const expiresAt =
      message.expiresAt || new Date(now + this.defaultTtlMs).toISOString();

    const destinationId = message.destinationNodeId ?? "broadcast";

    const persisted: PersistedMessage = {
      messageId: message.messageId,
      sourceNodeId: message.sourceNodeId,
      destinationNodeId: destinationId,
      payload: new Uint8Array(message.payload),
      priority,
      createdAt,
      expiresAt,
      hopCount: message.hopCount,
      maxHops: message.maxHops,
      status: "QUEUED",
      attemptCount: 0,
      role: "originator",
      checksum: calculateCrc32(message.payload),
      enqueuedAtMs: now,
    };

    // Durability First: Persist and enqueue before any transmission
    const enqueueResult = await this.queueManager.enqueue(persisted);
    if (!enqueueResult.accepted) {
      return {
        accepted: false,
        messageId: message.messageId,
        status: "FAILED",
        reason: enqueueResult.reason ?? "Message rejected by queue manager",
      };
    }

    // Check destination reachability
    const reachable = this.isDestinationReachable(destinationId);

    if (reachable) {
      // Attempt immediate transmission
      await this.dispatchMessage(persisted);
    } else {
      // Destination is offline. Keep message in QUEUED state and schedule retry
      this.scheduleRetry(persisted.messageId, 0);
    }

    const currentStatus = this.tracker.getStatus(message.messageId) ?? "QUEUED";

    return {
      accepted: true,
      messageId: message.messageId,
      status: currentStatus,
    };
  }

  // ---------------------------------------------------------------------------
  // Intermediate Relay Store-and-Forward
  // ---------------------------------------------------------------------------

  /**
   * Called when an intermediate mesh node cannot forward a packet because the next hop
   * is currently unreachable. Persists and queues the packet as a relay message.
   */
  async storeRelayMessage(
    message: TransportMessage,
    priority: MessagePriority = "NORMAL",
  ): Promise<boolean> {
    const destinationId = message.destinationNodeId;
    if (!destinationId || destinationId === this.meshEngine.identity.nodeId) {
      return false;
    }

    const now = Date.now();
    const persisted: PersistedMessage = {
      messageId: message.messageId,
      sourceNodeId: message.sourceNodeId,
      destinationNodeId: destinationId,
      payload: new Uint8Array(message.payload),
      priority,
      createdAt: message.createdAt,
      expiresAt: message.expiresAt,
      hopCount: message.hopCount,
      maxHops: message.maxHops,
      status: "QUEUED",
      attemptCount: 0,
      role: "relay",
      checksum: calculateCrc32(message.payload),
      enqueuedAtMs: now,
    };

    const result = await this.queueManager.enqueue(persisted);
    if (result.accepted) {
      this.scheduleRetry(message.messageId, 0);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Message Dispatch & Transmission
  // ---------------------------------------------------------------------------

  private async dispatchMessage(persisted: PersistedMessage): Promise<void> {
    // 1. Expiry check before send attempt
    if (Date.parse(persisted.expiresAt) <= Date.now()) {
      await this.queueManager.expireMessage(persisted.messageId, "Message expired prior to delivery attempt");
      this.scheduledRetries.delete(persisted.messageId);
      return;
    }

    // 2. Record delivery attempt in tracker and storage
    await this.queueManager.recordAttempt(persisted.messageId);

    const transportMsg: TransportMessage = {
      messageId: persisted.messageId,
      sourceNodeId: persisted.sourceNodeId,
      destinationNodeId: persisted.destinationNodeId,
      payload: new Uint8Array(persisted.payload),
      createdAt: persisted.createdAt,
      expiresAt: persisted.expiresAt,
      hopCount: persisted.hopCount,
      maxHops: persisted.maxHops,
    };

    if (persisted.role === "originator") {
      // Send via MeshEngine with requestAck = true
      const result = await this.meshEngine.send(transportMsg, true);

      if (result.accepted) {
        // Hop-level transmission succeeded
        // NOTE: This does NOT mean DELIVERED. It marks status PENDING awaiting end-to-end ACK!
        await this.queueManager.recordHopTransmitted(persisted.messageId, "originator");
        // Schedule next retry check in case ACK is delayed or lost
        this.scheduleRetry(persisted.messageId, persisted.attemptCount + 1);
      } else {
        // Initial hop failed
        await this.handleSendFailure(persisted, result.reason ?? "Hop transmission rejected");
      }
    } else {
      // Relay message: attempt forward to next hop
      const route = this.meshEngine.getRoutingTable().bestRoute(persisted.destinationNodeId);
      if (route && route.active) {
        const forwarded: TransportMessage = {
          ...transportMsg,
          hopCount: transportMsg.hopCount + 1,
        };

        const result = await this.meshEngine.transportManager.send(route.adapterId, forwarded);
        if (result.accepted) {
          await this.queueManager.recordHopTransmitted(persisted.messageId, "relay");
          // Intermediate node completed its forward responsibility
          this.scheduledRetries.delete(persisted.messageId);
        } else {
          this.meshEngine.getRoutingTable().markFailed(persisted.destinationNodeId, route.nextHopId);
          await this.handleSendFailure(persisted, result.reason ?? "Relay forward failed");
        }
      } else {
        this.scheduleRetry(persisted.messageId, persisted.attemptCount + 1);
      }
    }
  }

  private async handleSendFailure(persisted: PersistedMessage, reason: string): Promise<void> {
    const attempts = persisted.attemptCount + 1;
    if (attempts >= this.maxAttempts) {
      await this.queueManager.failDelivery(persisted.messageId, `Max retry attempts reached (${this.maxAttempts}): ${reason}`);
      this.scheduledRetries.delete(persisted.messageId);
    } else {
      this.scheduleRetry(persisted.messageId, attempts);
    }
  }

  // ---------------------------------------------------------------------------
  // Retry Scheduling with Exponential Backoff
  // ---------------------------------------------------------------------------

  private scheduleRetry(messageId: string, attemptCount: number): void {
    const msg = this.queueManager.getMessage(messageId);
    if (!msg) return;

    if (attemptCount >= this.maxAttempts) {
      void this.queueManager.failDelivery(
        messageId,
        `Retry attempts exhausted (${this.maxAttempts})`,
      );
      this.scheduledRetries.delete(messageId);
      return;
    }

    const backoffMs = this.computeBackoffDelay(attemptCount);
    const nextAttemptAtMs = Date.now() + backoffMs;

    this.scheduledRetries.set(messageId, {
      messageId,
      destinationId: msg.destinationNodeId,
      attemptCount,
      nextAttemptAtMs,
    });
  }

  /**
   * Compute exponential backoff delay with jitter.
   */
  computeBackoffDelay(attemptCount: number): number {
    const base = this.initialRetryDelayMs * Math.pow(this.backoffMultiplier, attemptCount);
    const capped = Math.min(this.maxRetryDelayMs, base);
    const jitterAmount = capped * this.jitter * (Math.random() * 2 - 1);
    return Math.max(100, Math.floor(capped + jitterAmount));
  }

  // ---------------------------------------------------------------------------
  // End-to-End ACK Processing
  // ---------------------------------------------------------------------------

  private async handleAck(record: AckRecord): Promise<void> {
    const messageId = record.originalMessageId;
    this.scheduledRetries.delete(messageId);

    const tracked = this.tracker.getRecord(messageId);
    if (tracked && tracked.status !== "DELIVERED") {
      await this.queueManager.acknowledgeDelivery(
        messageId,
        record.ackedBy,
        record.ackedAt,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Reconnection & Connectivity Trigger
  // ---------------------------------------------------------------------------

  /**
   * Notify the engine that connectivity to a destination node or next hop has returned.
   * Immediately attempts delivery for all queued messages targeting this destination.
   */
  notifyConnectivity(nodeId?: string): void {
    if (!this.isStarted) return;

    const queuedMessages = this.queueManager.getQueueStats().total > 0
      ? this.getQueuedMessagesForTarget(nodeId)
      : [];

    for (const msg of queuedMessages) {
      if (this.isDestinationReachable(msg.destinationNodeId)) {
        void this.dispatchMessage(msg);
      }
    }
  }

  private getQueuedMessagesForTarget(nodeId?: string): PersistedMessage[] {
    if (nodeId) {
      return this.queueManager.getMessagesForDestination(nodeId);
    }
    // Return all queued messages across destinations
    return this.queueManager.getMessagesForDestination("");
  }

  private isDestinationReachable(destinationId: string): boolean {
    if (!destinationId || destinationId === "broadcast") return true;

    // Direct neighbor check
    const neighbor = this.meshEngine.getNeighborTable().get(destinationId);
    if (neighbor && neighbor.active !== false) return true;

    // Active route check
    const route = this.meshEngine.getRoutingTable().bestRoute(destinationId);
    return route !== undefined && route.active;
  }

  // ---------------------------------------------------------------------------
  // Background Tick (Retries & TTL)
  // ---------------------------------------------------------------------------

  async tick(): Promise<void> {
    // 1. Prune expired messages
    await this.queueManager.pruneExpired();

    const now = Date.now();

    // 2. Evaluate scheduled retries whose due time has arrived
    for (const [id, retry] of Array.from(this.scheduledRetries.entries())) {
      if (now >= retry.nextAttemptAtMs) {
        const msg = this.queueManager.getMessage(id);
        if (!msg) {
          this.scheduledRetries.delete(id);
          continue;
        }

        if (Date.parse(msg.expiresAt) <= now) {
          await this.queueManager.expireMessage(id, "Message expired during retry interval");
          this.scheduledRetries.delete(id);
          continue;
        }

        if (this.isDestinationReachable(msg.destinationNodeId)) {
          this.scheduledRetries.delete(id);
          await this.dispatchMessage(msg);
        } else {
          // Destination still unreachable, reschedule next retry with incremented count
          this.scheduleRetry(id, retry.attemptCount + 1);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Inspection & Subscriptions
  // ---------------------------------------------------------------------------

  getDeliveryRecord(messageId: string): DeliveryRecord | undefined {
    return this.tracker.getRecord(messageId);
  }

  getDeliveryStatus(messageId: string): DeliveryStatus | undefined {
    return this.tracker.getStatus(messageId);
  }

  getStats(): QueueStats {
    return this.queueManager.getQueueStats();
  }

  getStorage(): IPersistentMessageStore {
    return this.storage;
  }

  getDeliveryTracker(): DeliveryTracker {
    return this.tracker;
  }

  getQueueManager(): QueueManager {
    return this.queueManager;
  }

  onDeliveryStatusChange(handler: (record: DeliveryRecord) => void): () => void {
    return this.tracker.onStatusChange(handler);
  }
}
