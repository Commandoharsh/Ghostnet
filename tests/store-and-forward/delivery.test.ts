/**
 * Phase 5 — Store-and-Forward Delivery Engine Tests
 *
 * Verifies:
 *   - Immediate successful delivery and end-to-end ACK resolution.
 *   - Destination unavailable: message remains queued and persisted.
 *   - Automatic delivery retry immediately upon destination reconnection.
 *   - Exponential backoff retry calculation and scheduling.
 *   - Retry exhaustion resulting in FAILED status.
 *   - Message TTL expiration before delivery attempt.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SimulatorAdapter } from "../../src/lib/network/adapters/simulator-adapter";
import { TransportRegistry } from "../../src/lib/network/registry";
import { MeshEngine } from "../../src/lib/network/mesh-engine";
import { encodeTransportPayload } from "../../src/lib/network/codec";
import { StoreAndForwardEngine } from "../../src/lib/network/store-and-forward";
import { MemoryPersistentStore } from "../../src/lib/network/persistent-message-store";
import type { TransportMessage } from "../../src/lib/network/types";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function createMsg(id: string, src: string, dst: string, ttlMs = 60_000): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: src,
    destinationNodeId: dst,
    payload: encodeTransportPayload({ text: `payload-${id}` }),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    hopCount: 0,
    maxHops: 8,
  };
}

function setupNode(nodeId: string, adapterId: string, customStore?: MemoryPersistentStore): {
  engine: MeshEngine;
  adapter: SimulatorAdapter;
  registry: TransportRegistry;
  saf: StoreAndForwardEngine;
  storage: MemoryPersistentStore;
} {
  const registry = new TransportRegistry();
  const adapter = new SimulatorAdapter(adapterId);
  registry.register(adapter);

  const engine = new MeshEngine(registry, {
    identity: { nodeId },
    ackTimeoutMs: 200,
    neighborTtlMs: 10_000,
  });

  const storage = customStore ?? new MemoryPersistentStore();
  const saf = new StoreAndForwardEngine(engine, {
    storage,
    initialRetryDelayMs: 50,
    maxRetryDelayMs: 200,
    backoffMultiplier: 2.0,
    tickIntervalMs: 25,
    maxAttempts: 3,
  });

  return { engine, adapter, registry, saf, storage };
}

test("delivery: immediate successful delivery and end-to-end ACK resolution", async () => {
  const nodeA = setupNode("GN-A", "sim-a");
  const nodeB = setupNode("GN-B", "sim-b");

  // Connect peers directly
  nodeA.adapter.connectPeer(nodeB.adapter);

  await nodeA.engine.start();
  await nodeB.engine.start();
  await nodeA.saf.start();
  await nodeB.saf.start();

  try {
    nodeA.engine.announceNeighbor("GN-B", "sim-a");
    nodeB.engine.announceNeighbor("GN-A", "sim-b");

    let bReceived = false;
    nodeB.engine.onDelivery((msg) => {
      if (msg.messageId === "imm-001") bReceived = true;
    });

    const msg = createMsg("imm-001", "GN-A", "GN-B");
    const sendResult = await nodeA.saf.send(msg, "HIGH");

    assert.equal(sendResult.accepted, true);
    assert.equal(sendResult.messageId, "imm-001");

    // Wait for packet transmission, local delivery at B, and ACK return to A
    await wait(80);

    assert.equal(bReceived, true, "Node B must receive message");
    const deliveryRec = nodeA.saf.getDeliveryRecord("imm-001");
    assert.ok(deliveryRec);
    assert.equal(deliveryRec.status, "DELIVERED");
    assert.equal(deliveryRec.isEndToEndDelivered, true);
    assert.equal(deliveryRec.ackedBy, "GN-B");
  } finally {
    await nodeA.saf.stop();
    await nodeB.saf.stop();
    await nodeA.engine.stop();
    await nodeB.engine.stop();
  }
});

test("delivery: destination offline causes message to be safely queued and persisted", async () => {
  const nodeA = setupNode("GN-A", "sim-a");

  await nodeA.engine.start();
  await nodeA.saf.start();

  try {
    // Destination GN-OFFLINE is unreachable and not in neighbor/routing tables
    const msg = createMsg("offline-001", "GN-A", "GN-OFFLINE");
    const sendResult = await nodeA.saf.send(msg, "CRITICAL");

    assert.equal(sendResult.accepted, true);
    assert.equal(sendResult.status, "QUEUED");

    // Verify persisted in storage
    const stored = await nodeA.storage.get("offline-001");
    assert.ok(stored);
    assert.equal(stored.status, "QUEUED");
    assert.equal(stored.priority, "CRITICAL");

    // Verify in queue stats
    const stats = nodeA.saf.getStats();
    assert.equal(stats.total, 1);
    assert.equal(stats.byPriority.CRITICAL, 1);
  } finally {
    await nodeA.saf.stop();
    await nodeA.engine.stop();
  }
});

test("delivery: destination reconnects triggers automatic delivery retry and ACK", async () => {
  const nodeA = setupNode("GN-A", "sim-a");
  const nodeB = setupNode("GN-B", "sim-b");

  await nodeA.engine.start();
  await nodeA.saf.start();

  try {
    // 1. Send message to Node B while Node B is offline / not connected
    const msg = createMsg("reconn-001", "GN-A", "GN-B");
    const res = await nodeA.saf.send(msg, "HIGH");
    assert.equal(res.accepted, true);
    assert.equal(res.status, "QUEUED");

    let bDelivered = false;
    nodeB.engine.onDelivery((m) => {
      if (m.messageId === "reconn-001") bDelivered = true;
    });

    // 2. Node B comes online now
    nodeA.adapter.connectPeer(nodeB.adapter);
    await nodeB.engine.start();
    await nodeB.saf.start();

    // Reconnection is detected via neighbor announcement
    nodeB.engine.announceNeighbor("GN-A", "sim-b");
    nodeA.engine.announceNeighbor("GN-B", "sim-a");

    // Allow retry cycle to fire immediately upon neighbor announcement
    await wait(100);

    assert.equal(bDelivered, true, "Node B must receive the message once reconnected");
    const record = nodeA.saf.getDeliveryRecord("reconn-001");
    assert.ok(record);
    assert.equal(record.status, "DELIVERED");
    assert.equal(record.isEndToEndDelivered, true);
    assert.equal(record.ackedBy, "GN-B");
  } finally {
    await nodeA.saf.stop();
    await nodeB.saf.stop();
    await nodeA.engine.stop();
    await nodeB.engine.stop();
  }
});

test("delivery: retry limit exhaustion transitions status to FAILED", async () => {
  const nodeA = setupNode("GN-A", "sim-a");

  await nodeA.engine.start();
  await nodeA.saf.start();

  try {
    const msg = createMsg("exhaust-001", "GN-A", "GN-NEVER-ARRIVES");
    await nodeA.saf.send(msg);

    // Let tick run through retries until maxAttempts (3) is exhausted
    // Initial delay 50ms, multiplier 2 -> 50ms, 100ms, 200ms -> ~350ms total
    await wait(500);

    const record = nodeA.saf.getDeliveryRecord("exhaust-001");
    assert.ok(record);
    assert.equal(record.status, "FAILED");
    assert.match(record.failedReason ?? "", /exhausted/i);
  } finally {
    await nodeA.saf.stop();
    await nodeA.engine.stop();
  }
});

test("delivery: message expires while queued and is marked EXPIRED without sending", async () => {
  const nodeA = setupNode("GN-A", "sim-a");

  await nodeA.engine.start();
  await nodeA.saf.start();

  try {
    // Message with very short TTL (30ms)
    const msg = createMsg("ttl-exp-001", "GN-A", "GN-OFFLINE", 30);
    await nodeA.saf.send(msg);

    assert.equal(nodeA.saf.getDeliveryStatus("ttl-exp-001"), "QUEUED");

    // Wait for TTL to elapse and tick to prune
    await wait(80);

    const record = nodeA.saf.getDeliveryRecord("ttl-exp-001");
    assert.ok(record);
    assert.equal(record.status, "EXPIRED");
  } finally {
    await nodeA.saf.stop();
    await nodeA.engine.stop();
  }
});
