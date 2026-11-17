/**
 * Phase 5 — Multi-Node Store-and-Forward Integration Tests
 *
 * Verifies end-to-end multi-hop store-and-forward scenarios across realistic
 * network topologies:
 *   1. Acceptance scenario: A sends to C while C is offline -> A persists message ->
 *      C reconnects -> A retries delivery -> B forwards to C -> C receives ->
 *      C sends ACK -> A receives end-to-end ACK -> message marked DELIVERED ->
 *      duplicate delivery prevented.
 *   2. Intermediate node disconnection and route recovery.
 *   3. Application restart during pending delivery with full persistent recovery.
 *   4. Expired message recovery after unexpected restart during downtime.
 *   5. Network reconnection dispatching multiple pending messages in strict priority order.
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

function setupMeshNode(
  nodeId: string,
  adapterId: string,
  storage?: MemoryPersistentStore,
): {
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
    ackTimeoutMs: 250,
    neighborTtlMs: 20_000,
  });

  const store = storage ?? new MemoryPersistentStore();
  const saf = new StoreAndForwardEngine(engine, {
    storage: store,
    initialRetryDelayMs: 40,
    maxRetryDelayMs: 200,
    backoffMultiplier: 2.0,
    tickIntervalMs: 20,
    maxAttempts: 5,
  });

  return { engine, adapter, registry, saf, storage: store };
}

test("multi-node: full 10-step store-and-forward acceptance scenario (A -> B -> C while C is offline)", async () => {
  // Topology: Node A <-> Node B ... (Node C initially disconnected)
  const nodeA = setupMeshNode("GN-A", "sim-a");
  const nodeB = setupMeshNode("GN-B", "sim-b");
  const nodeC = setupMeshNode("GN-C", "sim-c");

  // Step 1: Link A and B only
  nodeA.adapter.connectPeer(nodeB.adapter);

  await nodeA.engine.start();
  await nodeB.engine.start();
  await nodeA.saf.start();
  await nodeB.saf.start();

  nodeA.engine.announceNeighbor("GN-B", "sim-a");
  nodeB.engine.announceNeighbor("GN-A", "sim-b");

  try {
    // Step 1: A sends to C while C is offline
    const msg = createMsg("10step-msg-001", "GN-A", "GN-C");
    const sendResult = await nodeA.saf.send(msg, "CRITICAL");

    assert.equal(sendResult.accepted, true);

    // Step 2: A persists the message in storage (status: QUEUED)
    assert.equal(sendResult.status, "QUEUED");
    const stored = await nodeA.storage.get("10step-msg-001");
    assert.ok(stored);
    assert.equal(stored.status, "QUEUED");

    let cDeliveredCount = 0;
    nodeC.engine.onDelivery((m) => {
      if (m.messageId === "10step-msg-001") {
        cDeliveredCount++;
      }
    });

    // Step 3: C reconnects to B
    nodeB.adapter.connectPeer(nodeC.adapter);
    await nodeC.engine.start();
    await nodeC.saf.start();

    nodeB.engine.announceNeighbor("GN-C", "sim-b");
    nodeC.engine.announceNeighbor("GN-B", "sim-c");

    // Install route from A to C via B (multi-hop path A -> B -> C)
    const nowIso = new Date().toISOString();
    nodeA.engine.getRoutingTable().upsert("GN-C", "GN-B", "sim-a", {
      hopCount: 2,
      signalQuality: 0.9,
      lastConfirmedAt: nowIso,
    });
    nodeC.engine.getRoutingTable().upsert("GN-A", "GN-B", "sim-c", {
      hopCount: 2,
      signalQuality: 0.9,
      lastConfirmedAt: nowIso,
    });

    // Step 4: A retries delivery
    nodeA.saf.notifyConnectivity("GN-C");

    // Step 5, 6, 7, 8: B forwards to C, C receives, C sends ACK, B forwards ACK to A
    await wait(180);

    // Step 6: C receives the message
    assert.equal(cDeliveredCount, 1, "C must receive the message once reconnected");

    // Step 8 & 9: A receives end-to-end ACK and marks message DELIVERED
    const aRecord = nodeA.saf.getDeliveryRecord("10step-msg-001");
    assert.ok(aRecord);
    assert.equal(aRecord.status, "DELIVERED");
    assert.equal(aRecord.isEndToEndDelivered, true);
    assert.equal(aRecord.ackedBy, "GN-C");

    // Step 10: Duplicate delivery is prevented
    // If an extraneous retry or delayed duplicate packet arrives, C's dedup suppresses it
    await nodeB.adapter.send({
      ...msg,
      hopCount: 1,
      payload: new Uint8Array(msg.payload),
    });
    await wait(50);
    assert.equal(cDeliveredCount, 1, "Duplicate delivery must be prevented");
  } finally {
    await nodeA.saf.stop();
    await nodeB.saf.stop();
    await nodeC.saf.stop();
    await nodeA.engine.stop();
    await nodeB.engine.stop();
    await nodeC.engine.stop();
  }
});

test("multi-node: intermediate node disconnection queues messages until relay recovers", async () => {
  // A <-> B <-> C. Then B is stopped/disconnected. A tries to send to C.
  const nodeA = setupMeshNode("GN-A", "sim-a");
  const nodeB = setupMeshNode("GN-B", "sim-b");
  const nodeC = setupMeshNode("GN-C", "sim-c");

  nodeA.adapter.connectPeer(nodeB.adapter);
  nodeB.adapter.connectPeer(nodeC.adapter);

  await nodeA.engine.start();
  await nodeA.saf.start();
  await nodeC.engine.start();
  await nodeC.saf.start();

  try {
    let cReceived = false;
    nodeC.engine.onDelivery((m) => {
      if (m.messageId === "inter-drop-001") cReceived = true;
    });

    // Intermediate Node B is not yet started or temporarily offline
    const msg = createMsg("inter-drop-001", "GN-A", "GN-C");
    await nodeA.saf.send(msg, "HIGH");

    // Should be queued at A
    assert.equal(nodeA.saf.getDeliveryStatus("inter-drop-001"), "QUEUED");
    assert.equal(cReceived, false);

    // Now intermediate Node B starts and routes are established
    await nodeB.engine.start();
    await nodeB.saf.start();

    nodeA.engine.announceNeighbor("GN-B", "sim-a");
    nodeB.engine.announceNeighbor("GN-A", "sim-b");
    nodeB.engine.announceNeighbor("GN-C", "sim-b");
    nodeC.engine.announceNeighbor("GN-B", "sim-c");

    const nowIso = new Date().toISOString();
    nodeA.engine.getRoutingTable().upsert("GN-C", "GN-B", "sim-a", {
      hopCount: 2,
      signalQuality: 0.9,
      lastConfirmedAt: nowIso,
    });
    nodeC.engine.getRoutingTable().upsert("GN-A", "GN-B", "sim-c", {
      hopCount: 2,
      signalQuality: 0.9,
      lastConfirmedAt: nowIso,
    });

    nodeA.saf.notifyConnectivity("GN-C");
    await wait(150);

    assert.equal(cReceived, true, "Message delivered once intermediate relay recovers");
    assert.equal(nodeA.saf.getDeliveryStatus("inter-drop-001"), "DELIVERED");
  } finally {
    await nodeA.saf.stop();
    await nodeB.saf.stop();
    await nodeC.saf.stop();
    await nodeA.engine.stop();
    await nodeB.engine.stop();
    await nodeC.engine.stop();
  }
});

test("multi-node: application restart during pending delivery restores messages and delivers upon reconnection", async () => {
  const sharedStorageA = new MemoryPersistentStore();
  const nodeA = setupMeshNode("GN-A", "sim-a", sharedStorageA);
  const nodeB = setupMeshNode("GN-B", "sim-b");

  await nodeA.engine.start();
  await nodeA.saf.start();

  try {
    // 1. Send message while destination Node B is offline
    const msg = createMsg("restart-del-01", "GN-A", "GN-B");
    await nodeA.saf.send(msg, "HIGH");
    assert.equal(nodeA.saf.getDeliveryStatus("restart-del-01"), "QUEUED");

    // 2. Simulate application restart / shutdown of Node A
    await nodeA.saf.stop();
    await nodeA.engine.stop();

    // 3. Restart Node A with a new engine instance sharing the same persistent storage
    const nodeARestarted = setupMeshNode("GN-A", "sim-a-2", sharedStorageA);

    // Node B comes online
    nodeARestarted.adapter.connectPeer(nodeB.adapter);
    await nodeB.engine.start();
    await nodeB.saf.start();

    let bReceived = false;
    nodeB.engine.onDelivery((m) => {
      if (m.messageId === "restart-del-01") bReceived = true;
    });

    // Start restarted Node A
    await nodeARestarted.engine.start();
    await nodeARestarted.saf.start();

    // Verify message recovered from persistent storage into restarted queue
    assert.equal(nodeARestarted.saf.getStats().total, 1);
    assert.equal(nodeARestarted.saf.getDeliveryStatus("restart-del-01"), "QUEUED");

    // Announce neighbor connectivity
    nodeARestarted.engine.announceNeighbor("GN-B", "sim-a-2");
    nodeB.engine.announceNeighbor("GN-A", "sim-b");

    await wait(120);

    // Must be successfully delivered after restart
    assert.equal(bReceived, true, "Message must be delivered after application restart");
    assert.equal(nodeARestarted.saf.getDeliveryStatus("restart-del-01"), "DELIVERED");

    await nodeARestarted.saf.stop();
    await nodeARestarted.engine.stop();
  } finally {
    await nodeB.saf.stop();
    await nodeB.engine.stop();
  }
});

test("multi-node: expired message recovery marks expired messages on restart without sending", async () => {
  const sharedStorage = new MemoryPersistentStore();
  const nodeA = setupMeshNode("GN-A", "sim-a", sharedStorage);

  await nodeA.engine.start();
  await nodeA.saf.start();

  try {
    // Send message with 30ms TTL
    const msg = createMsg("downtime-exp-01", "GN-A", "GN-B", 30);
    await nodeA.saf.send(msg);

    // Shutdown Node A immediately
    await nodeA.saf.stop();
    await nodeA.engine.stop();

    // Simulate downtime exceeding TTL
    await wait(60);

    // Restart Node A
    const nodeARestarted = setupMeshNode("GN-A", "sim-a-restart", sharedStorage);
    await nodeARestarted.engine.start();
    await nodeARestarted.saf.start();

    // Verify recovery marked message as EXPIRED and did not keep it in active queue
    assert.equal(nodeARestarted.saf.getDeliveryStatus("downtime-exp-01"), "EXPIRED");
    assert.equal(nodeARestarted.saf.getStats().total, 0);

    await nodeARestarted.saf.stop();
    await nodeARestarted.engine.stop();
  } finally {
    // Cleaned up
  }
});

test("multi-node: reconnection with multiple queued messages dispatches in strict priority order", async () => {
  const nodeA = setupMeshNode("GN-A", "sim-a");
  const nodeB = setupMeshNode("GN-B", "sim-b");

  await nodeA.engine.start();
  await nodeA.saf.start();

  try {
    // Enqueue messages for B across different priorities while B is offline
    await nodeA.saf.send(createMsg("batch-low", "GN-A", "GN-B"), "LOW");
    await nodeA.saf.send(createMsg("batch-norm", "GN-A", "GN-B"), "NORMAL");
    await nodeA.saf.send(createMsg("batch-crit", "GN-A", "GN-B"), "CRITICAL");
    await nodeA.saf.send(createMsg("batch-high", "GN-A", "GN-B"), "HIGH");

    const receivedOrder: string[] = [];
    nodeB.engine.onDelivery((m) => {
      receivedOrder.push(m.messageId);
    });

    // Node B connects
    nodeA.adapter.connectPeer(nodeB.adapter);
    await nodeB.engine.start();
    await nodeB.saf.start();

    nodeA.engine.announceNeighbor("GN-B", "sim-a");
    nodeB.engine.announceNeighbor("GN-A", "sim-b");

    await wait(180);

    // All 4 messages delivered
    assert.equal(receivedOrder.length, 4);
    // CRITICAL must arrive before HIGH, HIGH before NORMAL, NORMAL before LOW
    assert.equal(receivedOrder[0], "batch-crit");
    assert.equal(receivedOrder[1], "batch-high");
    assert.equal(receivedOrder[2], "batch-norm");
    assert.equal(receivedOrder[3], "batch-low");
  } finally {
    await nodeA.saf.stop();
    await nodeB.saf.stop();
    await nodeA.engine.stop();
    await nodeB.engine.stop();
  }
});
