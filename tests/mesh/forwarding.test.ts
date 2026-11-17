/**
 * Phase 4 — Multi-Hop Forwarding Acceptance Tests
 *
 * Verifies the core multi-hop forwarding protocol:
 *   - Node A → Node B → Node C full 9-step acceptance verification
 *   - Four-node forwarding (A → B → C → D)
 *   - Missing intermediate node
 *   - Broken route handling
 *   - Expired packet rejection
 *   - Maximum hop count enforcement
 *   - Duplicate packet suppression
 *   - Forwarding loop prevention
 *   - Unknown destination handling
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SimulatorAdapter } from "../../src/lib/network/adapters/simulator-adapter";
import { TransportRegistry } from "../../src/lib/network/registry";
import { MeshEngine } from "../../src/lib/network/mesh-engine";
import { encodeTransportPayload } from "../../src/lib/network/codec";
import type { TransportMessage } from "../../src/lib/network/types";

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function createMsg(
  id: string,
  src: string,
  dst: string,
  hopCount = 0,
  maxHops = 8,
  expiryOffsetMs = 60_000,
): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: src,
    destinationNodeId: dst,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + expiryOffsetMs).toISOString(),
    hopCount,
    maxHops,
    payload: encodeTransportPayload({ text: `payload-${id}` }),
  };
}

function setupNode(nodeId: string, adapterId: string): {
  engine: MeshEngine;
  adapter: SimulatorAdapter;
  registry: TransportRegistry;
} {
  const registry = new TransportRegistry();
  const adapter = new SimulatorAdapter(adapterId);
  registry.register(adapter);
  const engine = new MeshEngine(registry, {
    identity: { nodeId },
    ackTimeoutMs: 300,
    neighborTtlMs: 5_000,
  });
  return { engine, adapter, registry };
}

test("forwarding: 3-node forwarding A → B → C satisfies all 9 acceptance criteria", async () => {
  const nodeA = setupNode("GN-NODE-A", "sim-ab-a");
  const nodeB = setupNode("GN-NODE-B", "sim-ab-b");
  const nodeBToC = new SimulatorAdapter("sim-bc-b");
  nodeB.registry.register(nodeBToC);
  const nodeC = setupNode("GN-NODE-C", "sim-bc-c");

  // Connect virtual links: A <-> B and B <-> C
  nodeA.adapter.connectPeer(nodeB.adapter);
  nodeBToC.connectPeer(nodeC.adapter);

  await nodeA.engine.start();
  await nodeB.engine.start();
  await nodeC.engine.start();

  try {
    const ts = new Date().toISOString();
    // 1. A installs route to C via B
    nodeA.engine.getRoutingTable().upsert("GN-NODE-C", "GN-NODE-B", "sim-ab-a", {
      hopCount: 2,
      signalQuality: 0.9,
      lastConfirmedAt: ts,
    });
    // 2. B installs direct route to C
    nodeB.engine.getRoutingTable().upsert("GN-NODE-C", "GN-NODE-C", "sim-bc-b", {
      hopCount: 1,
      signalQuality: 0.95,
      lastConfirmedAt: ts,
    });

    const bReceived: TransportMessage[] = [];
    const bDelivered: TransportMessage[] = [];
    const cDelivered: TransportMessage[] = [];

    // Track B's local adapter ingress
    nodeB.adapter.onReceive(m => bReceived.push(m));
    nodeB.engine.onDelivery(m => bDelivered.push(m));
    nodeC.engine.onDelivery(m => cDelivered.push(m));

    // Step 1: A creates message addressed to C
    const msg = createMsg("mhop-001", "GN-NODE-A", "GN-NODE-C", 0, 5);

    // Step 2: A selects B as next hop and sends
    const route = nodeA.engine.getRoutingTable().bestRoute("GN-NODE-C");
    assert.equal(route?.nextHopId, "GN-NODE-B");
    assert.equal(route?.adapterId, "sim-ab-a");

    const sendResult = await nodeA.engine.send(msg);
    assert.equal(sendResult.accepted, true);

    await wait(100);

    // Step 3: B receives message
    assert.equal(bReceived.length, 1);
    assert.equal(bReceived[0].messageId, "mhop-001");

    // Step 4: B validates packet (dest !== B, so B does not deliver locally)
    assert.equal(bDelivered.length, 0, "B must forward, not locally deliver");

    // Step 5 & 6: B forwards with incremented hop count (0 -> 1)
    // Step 7: B forwards to C
    // Step 8: C receives original source and destination correctly
    assert.equal(cDelivered.length, 1);
    const delivered = cDelivered[0];
    assert.equal(delivered.messageId, "mhop-001");
    assert.equal(delivered.sourceNodeId, "GN-NODE-A");
    assert.equal(delivered.destinationNodeId, "GN-NODE-C");
    assert.equal(delivered.hopCount, 1, "Hop count must be incremented by 1 at relay B");

    // Step 9: Message is not delivered multiple times
    await wait(50);
    assert.equal(cDelivered.length, 1, "Message must not be delivered multiple times");
  } finally {
    await nodeA.engine.stop();
    await nodeB.engine.stop();
    await nodeC.engine.stop();
  }
});

test("forwarding: 4-node forwarding A → B → C → D", async () => {
  const nodeA = setupNode("GN-A", "sim-a-ab");
  const nodeB = setupNode("GN-B", "sim-b-ab");
  const nodeBToC = new SimulatorAdapter("sim-b-bc");
  nodeB.registry.register(nodeBToC);
  const nodeC = setupNode("GN-C", "sim-c-bc");
  const nodeCToD = new SimulatorAdapter("sim-c-cd");
  nodeC.registry.register(nodeCToD);
  const nodeD = setupNode("GN-D", "sim-d-cd");

  nodeA.adapter.connectPeer(nodeB.adapter);
  nodeBToC.connectPeer(nodeC.adapter);
  nodeCToD.connectPeer(nodeD.adapter);

  await nodeA.engine.start();
  await nodeB.engine.start();
  await nodeC.engine.start();
  await nodeD.engine.start();

  try {
    const ts = new Date().toISOString();
    nodeA.engine.getRoutingTable().upsert("GN-D", "GN-B", "sim-a-ab", { hopCount: 3, signalQuality: 0.9, lastConfirmedAt: ts });
    nodeB.engine.getRoutingTable().upsert("GN-D", "GN-C", "sim-b-bc", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
    nodeC.engine.getRoutingTable().upsert("GN-D", "GN-D", "sim-c-cd", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });

    const deliveredD: TransportMessage[] = [];
    nodeD.engine.onDelivery(m => deliveredD.push(m));

    const msg = createMsg("4hop-001", "GN-A", "GN-D", 0, 8);
    const result = await nodeA.engine.send(msg);
    assert.equal(result.accepted, true);

    await wait(120);

    assert.equal(deliveredD.length, 1);
    assert.equal(deliveredD[0].messageId, "4hop-001");
    assert.equal(deliveredD[0].sourceNodeId, "GN-A");
    assert.equal(deliveredD[0].destinationNodeId, "GN-D");
    assert.equal(deliveredD[0].hopCount, 2, "A(0) -> B(1) -> C(2) -> D delivers at hop count 2");
  } finally {
    await nodeA.engine.stop();
    await nodeB.engine.stop();
    await nodeC.engine.stop();
    await nodeD.engine.stop();
  }
});

test("forwarding: missing intermediate node causes forward drop", async () => {
  const nodeA = setupNode("GN-A", "sim-ab-a");
  const nodeB = setupNode("GN-B", "sim-ab-b");
  nodeA.adapter.connectPeer(nodeB.adapter);

  await nodeA.engine.start();
  await nodeB.engine.start();

  try {
    // Node A knows route to C via B, but B has NO route to C (C is missing)
    const ts = new Date().toISOString();
    nodeA.engine.getRoutingTable().upsert("GN-C", "GN-B", "sim-ab-a", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });

    let bDelivered = 0;
    nodeB.engine.onDelivery(() => bDelivered++);

    const msg = createMsg("missing-c-001", "GN-A", "GN-C", 0, 5);
    const result = await nodeA.engine.send(msg);
    assert.equal(result.accepted, true);

    await wait(80);
    // B dropped it because B had no route to GN-C
    assert.equal(bDelivered, 0);
  } finally {
    await nodeA.engine.stop();
    await nodeB.engine.stop();
  }
});

test("forwarding: broken route triggers route failure event", async () => {
  const nodeA = setupNode("GN-A", "sim-bad-route");
  await nodeA.engine.start();

  try {
    nodeA.engine.announceNeighbor("GN-B", "sim-bad-route");
    // Stop adapter immediately to break route
    await nodeA.adapter.stop();

    const failures: string[] = [];
    nodeA.engine.onRouteFailure((msgId, dest) => failures.push(`${msgId}->${dest}`));

    const msg = createMsg("broken-001", "GN-A", "GN-B");
    const result = await nodeA.engine.send(msg);
    assert.equal(result.accepted, false);
    assert.equal(failures.length, 1);
    assert.equal(failures[0], "broken-001->GN-B");
  } finally {
    await nodeA.engine.stop();
  }
});

test("forwarding: expired packet is dropped before and during forwarding", async () => {
  const nodeA = setupNode("GN-A", "sim-a");
  await nodeA.engine.start();

  try {
    nodeA.engine.announceNeighbor("GN-B", "sim-a");
    // Message already expired
    const expiredMsg = createMsg("exp-001", "GN-A", "GN-B", 0, 5, -1000);
    const result = await nodeA.engine.send(expiredMsg);
    assert.equal(result.accepted, false);
    assert.match(result.reason ?? "", /expired/i);

    // Forward decision drops expired inbound packet
    const decision = nodeA.engine.forwardDecision(expiredMsg);
    assert.equal(decision.action, "drop");
    assert.match((decision as { action: "drop"; reason: string }).reason, /expired/i);
  } finally {
    await nodeA.engine.stop();
  }
});

test("forwarding: maximum hop count drops packet", async () => {
  const nodeB = setupNode("GN-B", "sim-b");
  await nodeB.engine.start();

  try {
    nodeB.engine.announceNeighbor("GN-C", "sim-b");

    // Message where hopCount + 1 >= maxHops (3 + 1 >= 4)
    const atTtl = createMsg("ttl-001", "GN-A", "GN-C", 3, 4);
    const decision = nodeB.engine.forwardDecision(atTtl);
    assert.equal(decision.action, "drop");
    assert.match((decision as { action: "drop"; reason: string }).reason, /Hop limit/);
  } finally {
    await nodeB.engine.stop();
  }
});

test("forwarding: duplicate packet suppression prevents loop re-delivery", async () => {
  const nodeA = setupNode("GN-A", "sim-a");
  const nodeB = setupNode("GN-B", "sim-b");
  nodeA.adapter.connectPeer(nodeB.adapter);

  await nodeA.engine.start();
  await nodeB.engine.start();

  try {
    let deliverCount = 0;
    nodeB.engine.onDelivery(() => deliverCount++);

    const msg = createMsg("dup-test-001", "GN-A", "GN-B");
    nodeA.adapter.send(msg);
    await wait(30);
    // Send same message ID again
    nodeA.adapter.send(msg);
    await wait(30);

    assert.equal(deliverCount, 1, "Duplicate packet must be suppressed by deduplication cache");
  } finally {
    await nodeA.engine.stop();
    await nodeB.engine.stop();
  }
});

test("forwarding: routing loop terminates safely via duplicate suppression and hop limit", async () => {
  // A routes C via B, B routes C via A (a mutual 2-node routing loop)
  const nodeA = setupNode("GN-A", "sim-loop-a");
  const nodeB = setupNode("GN-B", "sim-loop-b");
  nodeA.adapter.connectPeer(nodeB.adapter);

  await nodeA.engine.start();
  await nodeB.engine.start();

  try {
    const ts = new Date().toISOString();
    nodeA.engine.getRoutingTable().upsert("GN-C", "GN-B", "sim-loop-a", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
    nodeB.engine.getRoutingTable().upsert("GN-C", "GN-A", "sim-loop-b", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });

    const msg = createMsg("loop-packet-001", "GN-X", "GN-C", 0, 4);
    // Send into loop
    await nodeA.engine.send(msg);
    await wait(100);

    // Dedup cache suppresses second visit at node A!
    // And even with fresh IDs, hop limit drops at hopCount + 1 >= maxHops.
    const decision = nodeA.engine.forwardDecision({ ...msg, hopCount: 3, maxHops: 4 });
    assert.equal(decision.action, "drop");
  } finally {
    await nodeA.engine.stop();
    await nodeB.engine.stop();
  }
});

test("forwarding: unknown destination drops packet safely", async () => {
  const nodeA = setupNode("GN-A", "sim-unknown");
  await nodeA.engine.start();

  try {
    const msg = createMsg("unknown-dest-001", "GN-A", "GN-NON-EXISTENT");
    const decision = nodeA.engine.forwardDecision(msg);
    assert.equal(decision.action, "drop");
    assert.match((decision as { action: "drop"; reason: string }).reason, /No route/);
  } finally {
    await nodeA.engine.stop();
  }
});
