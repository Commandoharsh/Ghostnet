/**
 * Phase 9 — Message Synchronization Engine
 *
 * Detects and recovers missed messages when a peer reconnects after a
 * period of disconnection.  Uses a lightweight "sync manifest" approach:
 *
 *   1. Node A sends a SyncRequest listing message IDs it has seen.
 *   2. Node B compares against its own store and sends back a SyncOffer
 *      containing IDs it has but A doesn't.
 *   3. Node A acknowledges with a SyncAck and receives the missing messages
 *      through normal message forwarding.
 *
 * All sync messages travel as ordinary TransportMessages with JSON payloads
 * discriminated by `type`.  The sync engine does NOT bypass the transport or
 * security layer.
 *
 * Design constraints:
 *   - Sync exchanges are bounded: manifests are capped at maxManifestSize IDs.
 *   - Partial failures are tolerated: a missing SyncAck is not fatal.
 *   - Duplicate delivery is prevented by the existing DeduplicationCache.
 *   - Pure TypeScript; no browser or framework dependencies.
 */

import { encodeTransportPayload, decodeTransportPayload } from "./codec";
import type { MessageStore } from "./mesh-types";
import type { TransportMessage } from "./types";

// ---------------------------------------------------------------------------
// Sync Message Payload Types
// ---------------------------------------------------------------------------

/** Sent by a node that just reconnected to request missing messages. */
export interface SyncRequestPayload {
  type: "GN_SYNC_REQUEST_V1";
  /** Node sending the request. */
  fromNodeId: string;
  /** Node being asked for messages. */
  toNodeId: string;
  /** ISO 8601 UTC — only ask for messages after this point. */
  since: string;
  /** List of message IDs this node already has (bounded by maxManifestSize). */
  knownIds: string[];
  /** Correlation ID so the offer can be matched to this request. */
  requestId: string;
}

/** Sent in response — lists IDs the requester is missing. */
export interface SyncOfferPayload {
  type: "GN_SYNC_OFFER_V1";
  /** Correlation ID from the original request. */
  requestId: string;
  fromNodeId: string;
  toNodeId: string;
  /** IDs in the responder's store that the requester does NOT have. */
  missingIds: string[];
}

/** Sent by the requester to acknowledge the offer (triggers actual resend). */
export interface SyncAckPayload {
  type: "GN_SYNC_ACK_V1";
  requestId: string;
  fromNodeId: string;
  toNodeId: string;
  /** IDs the requester is actually requesting to be re-sent. */
  requestedIds: string[];
}

export type SyncPayload = SyncRequestPayload | SyncOfferPayload | SyncAckPayload;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isSyncPayload(obj: unknown): obj is SyncPayload {
  if (!obj || typeof obj !== "object") return false;
  const type = (obj as Record<string, unknown>)["type"];
  return (
    type === "GN_SYNC_REQUEST_V1" ||
    type === "GN_SYNC_OFFER_V1" ||
    type === "GN_SYNC_ACK_V1"
  );
}

function generateId(): string {
  return `sync-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// MessageSyncEngine Configuration
// ---------------------------------------------------------------------------

export interface MessageSyncConfig {
  /** This node's ID. */
  nodeId: string;
  /** Backing message store (read-only during sync). */
  store: MessageStore;
  /**
   * Optional function to list all stored message IDs.
   * When provided, the sync engine uses this for the local manifest
   * in addition to IDs recorded via recordSeen().
   * Pass `() => store.listIds()` for InMemoryMessageStore.
   */
  listStoredIds?: () => string[];
  /**
   * Maximum number of message IDs to include in a single manifest.
   * Prevents unbounded packet sizes.  Default 200.
   */
  maxManifestSize?: number;
  /**
   * How far back (in ms) to look for messages when building a manifest.
   * Default 24 hours.
   */
  syncWindowMs?: number;
}

// ---------------------------------------------------------------------------
// MessageSyncEngine
// ---------------------------------------------------------------------------

/**
 * MessageSyncEngine orchestrates the sync handshake between two nodes.
 *
 * The calling layer (e.g. MeshEngine) is responsible for:
 *   - Routing the produced TransportMessages through the network.
 *   - Calling `handleInbound(message)` for every received message so the
 *     engine can intercept sync control messages.
 *
 * The engine emits resend requests via the `onResendRequest` callback —
 * the caller retrieves the full message from the store and forwards it.
 */
export class MessageSyncEngine {
  private readonly nodeId: string;
  private readonly store: MessageStore;
  private readonly maxManifestSize: number;
  private readonly syncWindowMs: number;
  private readonly listStoredIdsFn: (() => string[]) | undefined;

  /** In-flight sync requests keyed by requestId. */
  private readonly pendingRequests = new Map<string, {
    toNodeId: string;
    requestedAt: number;
    resolve: (ids: string[]) => void;
  }>();

  /** Prevents duplicate sync sessions with the same peer. */
  private readonly activeSyncPeers = new Set<string>();

  /** Local manifest: IDs of messages this node has stored, refreshed on demand. */
  private localManifest: string[] = [];
  private manifestBuiltAt = 0;

  constructor(config: MessageSyncConfig) {
    if (!config.nodeId?.trim()) throw new Error("MessageSyncEngine requires a valid nodeId");
    this.nodeId = config.nodeId;
    this.store = config.store;
    this.maxManifestSize = config.maxManifestSize ?? 200;
    this.syncWindowMs = config.syncWindowMs ?? 24 * 60 * 60 * 1000;
    this.listStoredIdsFn = config.listStoredIds;
  }

  // ---------------------------------------------------------------------------
  // Outbound: Initiate a sync request
  // ---------------------------------------------------------------------------

  /**
   * Build a SyncRequest message to send to `toNodeId`.
   * Returns the TransportMessage to be forwarded through the mesh.
   */
  async buildSyncRequest(toNodeId: string): Promise<TransportMessage | null> {
    if (toNodeId === this.nodeId) return null;
    if (this.activeSyncPeers.has(toNodeId)) return null; // already syncing

    this.activeSyncPeers.add(toNodeId);
    const knownIds = await this.buildLocalManifest();
    const requestId = generateId();

    const payload: SyncRequestPayload = {
      type: "GN_SYNC_REQUEST_V1",
      fromNodeId: this.nodeId,
      toNodeId,
      since: new Date(Date.now() - this.syncWindowMs).toISOString(),
      knownIds,
      requestId,
    };

    const now = Date.now();
    return {
      messageId: `syncrq-${requestId}`,
      sourceNodeId: this.nodeId,
      destinationNodeId: toNodeId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 300_000).toISOString(), // 5-minute TTL for sync messages
      hopCount: 0,
      maxHops: 8,
      payload: encodeTransportPayload(payload),
    };
  }

  // ---------------------------------------------------------------------------
  // Inbound: Handle sync control messages
  // ---------------------------------------------------------------------------

  /**
   * Inspect an inbound message.  Returns:
   *   - `{ type: "none" }`                              — not a sync message
   *   - `{ type: "offer", reply: TransportMessage }`    — this engine built a SyncOffer response
   *   - `{ type: "ack", requestedIds: string[] }`       — this engine needs those messages resent
   *   - `{ type: "request_complete" }`                  — a sync request was fully resolved
   */
  async handleInbound(
    message: TransportMessage,
  ): Promise<
    | { type: "none" }
    | { type: "offer"; reply: TransportMessage }
    | { type: "ack"; requestedIds: string[]; replyMessage: TransportMessage }
    | { type: "request_complete" }
  > {
    let payload: unknown;
    try {
      payload = decodeTransportPayload(message.payload);
    } catch {
      return { type: "none" };
    }

    if (!isSyncPayload(payload)) return { type: "none" };

    switch (payload.type) {
      case "GN_SYNC_REQUEST_V1":
        return this.handleSyncRequest(payload, message);
      case "GN_SYNC_OFFER_V1":
        return this.handleSyncOffer(payload, message);
      case "GN_SYNC_ACK_V1":
        return this.handleSyncAck(payload);
      default:
        return { type: "none" };
    }
  }

  // ---------------------------------------------------------------------------
  // Internal handlers
  // ---------------------------------------------------------------------------

  private async handleSyncRequest(
    payload: SyncRequestPayload,
    _original: TransportMessage,
  ): Promise<{ type: "offer"; reply: TransportMessage }> {
    const knownHere = await this.buildLocalManifest();
    const knownByRequester = new Set(payload.knownIds);
    const missing = knownHere.filter(id => !knownByRequester.has(id));

    const offerPayload: SyncOfferPayload = {
      type: "GN_SYNC_OFFER_V1",
      requestId: payload.requestId,
      fromNodeId: this.nodeId,
      toNodeId: payload.fromNodeId,
      missingIds: missing.slice(0, this.maxManifestSize),
    };

    const now = Date.now();
    const reply: TransportMessage = {
      messageId: `syncoffer-${payload.requestId}`,
      sourceNodeId: this.nodeId,
      destinationNodeId: payload.fromNodeId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 300_000).toISOString(),
      hopCount: 0,
      maxHops: 8,
      payload: encodeTransportPayload(offerPayload),
    };

    return { type: "offer", reply };
  }

  private async handleSyncOffer(
    payload: SyncOfferPayload,
    _original: TransportMessage,
  ): Promise<{ type: "ack"; requestedIds: string[]; replyMessage: TransportMessage }> {
    // Cross-reference what the peer claims to have against what we actually need.
    const toFetch: string[] = [];
    for (const id of payload.missingIds) {
      const have = await this.store.has(id);
      if (!have) toFetch.push(id);
    }

    const ackPayload: SyncAckPayload = {
      type: "GN_SYNC_ACK_V1",
      requestId: payload.requestId,
      fromNodeId: this.nodeId,
      toNodeId: payload.fromNodeId,
      requestedIds: toFetch,
    };

    this.activeSyncPeers.delete(payload.fromNodeId);

    const now = Date.now();
    const replyMessage: TransportMessage = {
      messageId: `syncack-${payload.requestId}`,
      sourceNodeId: this.nodeId,
      destinationNodeId: payload.fromNodeId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 300_000).toISOString(),
      hopCount: 0,
      maxHops: 8,
      payload: encodeTransportPayload(ackPayload),
    };

    return { type: "ack", requestedIds: toFetch, replyMessage };
  }

  private handleSyncAck(
    payload: SyncAckPayload,
  ): { type: "request_complete" } {
    this.activeSyncPeers.delete(payload.fromNodeId);
    // The calling layer will use requestedIds to replay stored messages.
    // We surface request_complete here; the actual resend is orchestrated above.
    return { type: "request_complete" };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * Build the local manifest of known message IDs (up to maxManifestSize).
   * Re-reads the store every 30 seconds to avoid stale snapshots.
   * Merges IDs from both the in-memory tracking set and the listStoredIds function.
   */
  private async buildLocalManifest(): Promise<string[]> {
    const now = Date.now();
    if (now - this.manifestBuiltAt < 30_000 && this.listStoredIdsFn === undefined) {
      return this.localManifest;
    }

    // Merge recorded IDs with store IDs if available.
    let combined: string[];
    if (this.listStoredIdsFn) {
      const storeIds = this.listStoredIdsFn();
      const merged = new Set([...this.localManifest, ...storeIds]);
      combined = [...merged];
    } else {
      combined = [...this.localManifest];
    }

    // Bound to maxManifestSize (most recent first).
    if (combined.length > this.maxManifestSize) {
      combined = combined.slice(-this.maxManifestSize);
    }

    this.localManifest = combined;
    this.manifestBuiltAt = now;
    return this.localManifest;
  }

  /**
   * Register a message ID as known to this node.
   * Must be called by the mesh layer whenever a message is delivered locally.
   */
  recordSeen(messageId: string): void {
    if (this.localManifest.length >= this.maxManifestSize) {
      // Evict the oldest entry (index 0) to maintain a bounded sliding window.
      this.localManifest.shift();
    }
    if (!this.localManifest.includes(messageId)) {
      this.localManifest.push(messageId);
    }
  }

  /** Whether a sync is currently in progress with a given peer. */
  isSyncingWith(nodeId: string): boolean {
    return this.activeSyncPeers.has(nodeId);
  }

  /** Cancel a pending sync session (e.g. if the peer disconnects again). */
  cancelSync(nodeId: string): void {
    this.activeSyncPeers.delete(nodeId);
  }

  /** Clears all sync state (useful in tests). */
  reset(): void {
    this.pendingRequests.clear();
    this.activeSyncPeers.clear();
    this.localManifest = [];
    this.manifestBuiltAt = 0;
  }
}
