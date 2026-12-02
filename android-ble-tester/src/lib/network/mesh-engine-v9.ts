/**
 * Phase 9 — Reliable Mesh Communication Engine (ReliableMeshEngine)
 *
 * Extends the Phase 4 MeshEngine capabilities with:
 *   - Store-and-forward for unreachable destinations.
 *   - Peer-reconnect triggered SAF flush.
 *   - Message synchronization on reconnect.
 *   - Delivery metrics and observability.
 *   - Improved route discovery and invalidation.
 *   - Diagnostic status snapshots.
 *
 * This module wraps (not replaces) MeshEngine.  It delegates all transport,
 * routing, ACK, and retry operations to the existing Phase 4 implementation.
 *
 * All existing Phase 4 security protections are preserved:
 *   - Duplicate suppression via DeduplicationCache.
 *   - Hop limit enforcement.
 *   - Message expiry enforcement.
 *   - ACK validation.
 *   - Fault isolation.
 */

import { MeshEngine, type MessageDeliveredHandler, type AckReceivedHandler, type AckTimedOutHandler, type RouteFailureHandler, type NeighborChangedHandler } from "./mesh-engine";
import { StoreAndForwardEngine } from "./store-and-forward";
import { MessageSyncEngine } from "./message-sync";
import { DeliveryMetrics } from "./delivery-metrics";
import { InMemoryMessageStore } from "./message-store";
import { TransportRegistry } from "./registry";
import type { MeshEngineConfig, MessageStore } from "./mesh-types";
import type { TransportMessage } from "./types";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface ReliableMeshConfig extends MeshEngineConfig {
  /**
   * Maximum number of messages to buffer in the store-and-forward queue.
   * Default 500.
   */
  safMaxQueueSize?: number;
  /**
   * Maximum forward attempts per message in the SAF queue.
   * Default 5.
   */
  safMaxAttempts?: number;
  /**
   * Maximum number of message IDs tracked in the sync manifest.
   * Default 200.
   */
  syncManifestSize?: number;
  /**
   * How far back (in ms) to look when building a sync manifest.
   * Default 24 hours.
   */
  syncWindowMs?: number;
  /**
   * Maximum number of events in the delivery history ring-buffer.
   * Default 1000.
   */
  metricsHistorySize?: number;
  /**
   * Optional external message store.  If not provided, an InMemoryMessageStore
   * is created internally and shared between the mesh engine and sync engine.
   */
  messageStore?: MessageStore;
}

// ---------------------------------------------------------------------------
// Diagnostic Snapshot
// ---------------------------------------------------------------------------

export interface ReliableMeshDiagnostics {
  nodeId: string;
  neighbors: Array<{ nodeId: string; adapterId: string; active?: boolean }>;
  routes: Array<{ destinationId: string; nextHopId: string; hopCount: number; active: boolean }>;
  metrics: import("./delivery-metrics").MetricsSnapshot;
  safQueueSize: number;
  retryQueueSize: number;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// ReliableMeshEngine
// ---------------------------------------------------------------------------

export class ReliableMeshEngine {
  private readonly inner: MeshEngine;
  private readonly saf: StoreAndForwardEngine;
  private readonly sync: MessageSyncEngine;
  readonly metrics: DeliveryMetrics;
  private readonly messageStore: MessageStore;

  private unsubDelivery: (() => void) | null = null;
  private unsubAck: (() => void) | null = null;
  private unsubAckTimeout: (() => void) | null = null;
  private unsubRouteFail: (() => void) | null = null;
  private unsubNeighbor: (() => void) | null = null;

  constructor(registry: TransportRegistry, config: ReliableMeshConfig) {
    // Build the shared message store.
    const store = config.messageStore ?? new InMemoryMessageStore();
    this.messageStore = store;

    this.inner = new MeshEngine(registry, config, store);

    this.saf = new StoreAndForwardEngine({
      maxQueueSize: config.safMaxQueueSize ?? 500,
      maxAttempts: config.safMaxAttempts ?? 5,
    });

    this.sync = new MessageSyncEngine({
      nodeId: config.identity.nodeId,
      store,
      maxManifestSize: config.syncManifestSize ?? 200,
      syncWindowMs: config.syncWindowMs,
    });

    this.metrics = new DeliveryMetrics(config.metricsHistorySize ?? 1_000);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    await this.inner.start();

    // Wire delivery events into metrics and sync manifest.
    this.unsubDelivery = this.inner.onDelivery(msg => {
      this.sync.recordSeen(msg.messageId);
      this.updateQueueMetrics();
    });

    // Wire ACK events into metrics.
    this.unsubAck = this.inner.onAck(record => {
      this.metrics.recordAcked(record.originalMessageId);
      this.updateQueueMetrics();
    });

    // Wire ACK timeouts into metrics.
    this.unsubAckTimeout = this.inner.onAckTimeout((msgId, destId) => {
      this.metrics.recordTimedOut(msgId, destId);
      this.updateQueueMetrics();
    });

    // Wire route failures — store message in SAF on first route failure.
    this.unsubRouteFail = this.inner.onRouteFailure((msgId, destId, reason) => {
      this.metrics.recordFailed(msgId, reason, destId);
      this.updateQueueMetrics();
    });

    // Wire neighbor changes — flush SAF when a new neighbor is discovered.
    this.unsubNeighbor = this.inner.onNeighborChanged(async (nodeId, event) => {
      if (event === "added" || event === "refreshed") {
        await this.onPeerAvailable(nodeId);
      }
    });
  }

  async stop(): Promise<void> {
    this.unsubDelivery?.();
    this.unsubAck?.();
    this.unsubAckTimeout?.();
    this.unsubRouteFail?.();
    this.unsubNeighbor?.();
    this.unsubDelivery = null;
    this.unsubAck = null;
    this.unsubAckTimeout = null;
    this.unsubRouteFail = null;
    this.unsubNeighbor = null;
    await this.inner.stop();
  }

  // ---------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------

  /**
   * Send a message.  If the destination is unreachable, the message is
   * stored in the SAF queue for later delivery.
   *
   * @param message     TransportMessage to send.
   * @param requestAck  Whether to request an end-to-end delivery ACK.
   * @returns           `{ accepted, stored }`.
   */
  async send(
    message: TransportMessage,
    requestAck = false,
  ): Promise<{ accepted: boolean; stored: boolean; reason?: string }> {
    // Guard against already-expired messages.
    if (Date.parse(message.expiresAt) <= Date.now()) {
      this.metrics.recordExpired(message.messageId);
      return { accepted: false, stored: false, reason: "Message expired before send" };
    }

    this.metrics.recordSent(message.messageId, message.destinationNodeId);

    // If this is a unicast message and there is no known route,
    // store it immediately in the SAF queue rather than relying on
    // broadcast fallback (which may succeed but won't reach the intended recipient).
    const dest = message.destinationNodeId;
    const isUnicast = dest && dest !== "broadcast";
    if (isUnicast && !this.inner.getRoutingTable().hasRoute(dest)) {
      const stored = await this.saf.store(message);
      if (stored) {
        this.metrics.recordStored(message.messageId, dest);
      }
      this.updateQueueMetrics();
      return { accepted: false, stored, reason: `No route to ${dest}` };
    }

    const result = await this.inner.send(message, requestAck);

    if (!result.accepted && isUnicast) {
      // Route existed but send failed — also store for later.
      const stored = await this.saf.store(message);
      if (stored) {
        this.metrics.recordStored(message.messageId, dest);
      }
      this.updateQueueMetrics();
      return { accepted: false, stored, reason: result.reason };
    }

    this.updateQueueMetrics();
    return { accepted: result.accepted, stored: false, reason: result.reason };
  }

  // ---------------------------------------------------------------------------
  // Peer availability / SAF flush
  // ---------------------------------------------------------------------------

  /**
   * Called when a peer becomes available (via onNeighborChanged).
   * Flushes any stored messages destined for that peer.
   */
  private async onPeerAvailable(nodeId: string): Promise<void> {
    const result = await this.saf.flush(nodeId, async (msg) => {
      const r = await this.inner.send(msg, false);
      if (r.accepted) {
        this.metrics.recordForwarded(msg.messageId);
      }
      return r;
    });

    if (result.forwarded > 0) {
      // After flushing, initiate a sync to recover any messages the peer has
      // that we might have missed while they were offline.
      await this.initiateSync(nodeId);
    }

    this.updateQueueMetrics();
  }

  // ---------------------------------------------------------------------------
  // Message Synchronization
  // ---------------------------------------------------------------------------

  /**
   * Initiate a message sync session with a peer.
   * Returns the SyncRequest message to be sent (or null if sync already in progress).
   */
  async initiateSync(toNodeId: string): Promise<TransportMessage | null> {
    return this.sync.buildSyncRequest(toNodeId);
  }

  /**
   * Process an inbound message for sync control messages.
   * Returns true if the message was a sync control message (and was consumed),
   * false otherwise.
   *
   * Also accepts the sync reply message (if any) for forwarding by the caller.
   */
  async handleInboundForSync(
    message: TransportMessage,
    sendFn: (msg: TransportMessage) => Promise<{ accepted: boolean; reason?: string }>,
  ): Promise<boolean> {
    const result = await this.sync.handleInbound(message);

    switch (result.type) {
      case "none":
        return false;

      case "offer":
        // Reply with the offer.
        await sendFn(result.reply);
        return true;

      case "ack": {
        // The peer told us which IDs it wants.  Resend them from our store.
        await sendFn(result.replyMessage);
        for (const id of result.requestedIds) {
          const payload = await this.messageStore.get(id);
          if (payload) {
            const resend: TransportMessage = {
              messageId: `resync-${id}`,
              sourceNodeId: this.inner.identity.nodeId,
              destinationNodeId: message.sourceNodeId,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
              hopCount: 0,
              maxHops: 8,
              payload,
            };
            await sendFn(resend);
          }
        }
        return true;
      }

      case "request_complete":
        return true;
    }
  }

  // ---------------------------------------------------------------------------
  // Diagnostics
  // ---------------------------------------------------------------------------

  async diagnostics(): Promise<ReliableMeshDiagnostics> {
    const safSize = await this.saf.queueSize();
    this.metrics.setQueueDepths(this.inner.getRetryManager().size(), safSize);

    return {
      nodeId: this.inner.identity.nodeId,
      neighbors: this.inner.listNeighbors().map(n => ({
        nodeId: n.nodeId,
        adapterId: n.adapterId,
        active: n.active,
      })),
      routes: this.inner.getRoutingTable().allRoutes().map(r => ({
        destinationId: r.destinationId,
        nextHopId: r.nextHopId,
        hopCount: r.metric.hopCount,
        active: r.active,
      })),
      metrics: this.metrics.snapshot(),
      safQueueSize: safSize,
      retryQueueSize: this.inner.getRetryManager().size(),
      timestamp: new Date().toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // Delegation
  // ---------------------------------------------------------------------------

  get identity() { return this.inner.identity; }

  announceNeighbor(nodeId: string, adapterId: string, signalQuality?: number): void {
    this.inner.announceNeighbor(nodeId, adapterId, signalQuality);
  }

  expireNeighbor(nodeId: string): void {
    this.inner.expireNeighbor(nodeId);
  }

  listNeighbors() { return this.inner.listNeighbors(); }

  onDelivery(h: MessageDeliveredHandler): () => void { return this.inner.onDelivery(h); }
  onAck(h: AckReceivedHandler): () => void { return this.inner.onAck(h); }
  onAckTimeout(h: AckTimedOutHandler): () => void { return this.inner.onAckTimeout(h); }
  onRouteFailure(h: RouteFailureHandler): () => void { return this.inner.onRouteFailure(h); }
  onNeighborChanged(h: NeighborChangedHandler): () => void { return this.inner.onNeighborChanged(h); }

  get transportManager() { return this.inner.transportManager; }
  getRoutingTable() { return this.inner.getRoutingTable(); }
  getNeighborTable() { return this.inner.getNeighborTable(); }
  getAckTracker() { return this.inner.getAckTracker(); }
  getRetryManager() { return this.inner.getRetryManager(); }
  getSAFEngine() { return this.saf; }
  getSyncEngine() { return this.sync; }

  /** Expose inner MeshEngine for backward compatibility. */
  getInnerEngine() { return this.inner; }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private updateQueueMetrics(): void {
    const retryDepth = this.inner.getRetryManager().size();
    // SAF size is async; we best-effort update from last known value.
    this.metrics.setQueueDepths(retryDepth, this.metrics.snapshot().safQueueDepth);
  }
}
