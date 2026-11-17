/**
 * Phase 4 — Node Identity & Neighbor Discovery Unit Tests
 *
 * Verifies:
 *   - Node identity uniqueness and validation
 *   - Rejection of invalid node IDs (empty, whitespace, missing)
 *   - Handling of identity collisions
 *   - Preservation of source/destination identities across relays
 *   - Neighbor announcement via announceNeighbor()
 *   - Direct 1-hop route installation upon neighbor announcement
 *   - Last-seen refresh upon inbound message receipt
 *   - Verification that discovery is NOT automatic without explicit trigger/receipt
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SimulatorAdapter } from "../../src/lib/network/adapters/simulator-adapter";
import { TransportRegistry } from "../../src/lib/network/registry";
import { MeshEngine } from "../../src/lib/network/mesh-engine";
import { encodeTransportPayload } from "../../src/lib/network/codec";
import type { TransportMessage } from "../../src/lib/network/types";

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function makeMsg(id: string, src: string, dst?: string): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: src,
    destinationNodeId: dst,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: encodeTransportPayload({ body: `msg-${id}` }),
  };
}

test("discovery: MeshEngine validates node identity and rejects invalid IDs", () => {
  const registry = new TransportRegistry();

  // Empty string
  assert.throws(
    () => new MeshEngine(registry, { identity: { nodeId: "" } }),
    /valid, non-blank nodeId/,
  );

  // Whitespace only
  assert.throws(
    () => new MeshEngine(registry, { identity: { nodeId: "   " } }),
    /valid, non-blank nodeId/,
  );

  // Valid node ID succeeds
  const engine = new MeshEngine(registry, { identity: { nodeId: "GN-VALID-1", label: "Alpha" } });
  assert.equal(engine.identity.nodeId, "GN-VALID-1");
  assert.equal(engine.identity.label, "Alpha");
});

test("discovery: source and destination identities are preserved across forwarding hops", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const regC = new TransportRegistry();

  const simAB_A = new SimulatorAdapter("sim-ab-a");
  const simAB_B = new SimulatorAdapter("sim-ab-b");
  const simBC_B = new SimulatorAdapter("sim-bc-b");
  const simBC_C = new SimulatorAdapter("sim-bc-c");

  regA.register(simAB_A);
  regB.register(simAB_B);
  regB.register(simBC_B);
  regC.register(simBC_C);

  simAB_A.connectPeer(simAB_B);
  simBC_B.connectPeer(simBC_C);

  const engineA = new MeshEngine(regA, { identity: { nodeId: "GN-SRC-ALPHA" } });
  const engineB = new MeshEngine(regB, { identity: { nodeId: "GN-RELAY-BETA" } });
  const engineC = new MeshEngine(regC, { identity: { nodeId: "GN-DEST-GAMMA" } });

  await engineA.start();
  await engineB.start();
  await engineC.start();

  try {
    const ts = new Date().toISOString();
    engineA.getRoutingTable().upsert("GN-DEST-GAMMA", "GN-RELAY-BETA", "sim-ab-a", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
    engineB.getRoutingTable().upsert("GN-DEST-GAMMA", "GN-DEST-GAMMA", "sim-bc-b", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });

    let receivedMsg: TransportMessage | null = null;
    engineC.onDelivery(m => { receivedMsg = m; });

    const msg = makeMsg("id-preserve-001", "GN-SRC-ALPHA", "GN-DEST-GAMMA");
    await engineA.send(msg);

    await wait(80);

    assert.ok(receivedMsg);
    assert.equal((receivedMsg as TransportMessage).sourceNodeId, "GN-SRC-ALPHA", "Original sourceNodeId must be preserved");
    assert.equal((receivedMsg as TransportMessage).destinationNodeId, "GN-DEST-GAMMA", "Original destinationNodeId must be preserved");
  } finally {
    await engineA.stop();
    await engineB.stop();
    await engineC.stop();
  }
});

test("discovery: identity collision handling — node ignores message claiming to originate from itself", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-col");
  reg.register(sim);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-NODE-X" } });
  await engine.start();

  try {
    // A message arrives with sourceNodeId = GN-NODE-X (spoofed or collision)
    const spoofed = makeMsg("col-001", "GN-NODE-X", "GN-OTHER");
    sim.receiveDirect(spoofed);

    await wait(20);
    // Node should NOT add itself to its neighbor table
    assert.equal(engine.getNeighborTable().has("GN-NODE-X"), false);
  } finally {
    await engine.stop();
  }
});

test("discovery: announceNeighbor registers peer and installs direct 1-hop route", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-1");
  reg.register(sim);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-SELF" } });
  await engine.start();

  try {
    const events: Array<{ id: string; event: string }> = [];
    engine.onNeighborChanged((id, event) => events.push({ id, event }));

    // Announce GN-PEER-1
    engine.announceNeighbor("GN-PEER-1", "sim-1", 0.92);

    assert.equal(engine.getNeighborTable().has("GN-PEER-1"), true);
    const neighbor = engine.getNeighborTable().get("GN-PEER-1");
    assert.ok(neighbor);
    assert.equal(neighbor.nodeId, "GN-PEER-1");
    assert.equal(neighbor.adapterId, "sim-1");
    assert.equal(neighbor.signalQuality, 0.92);

    // Verify direct route was installed automatically
    const route = engine.getRoutingTable().bestRoute("GN-PEER-1");
    assert.ok(route);
    assert.equal(route.destinationId, "GN-PEER-1");
    assert.equal(route.nextHopId, "GN-PEER-1");
    assert.equal(route.metric.hopCount, 1);
    assert.equal(route.metric.signalQuality, 0.92);

    assert.equal(events.length, 1);
    assert.equal(events[0].id, "GN-PEER-1");
    assert.equal(events[0].event, "added");

    // Announce self must be rejected
    engine.announceNeighbor("GN-SELF", "sim-1");
    assert.equal(engine.getNeighborTable().has("GN-SELF"), false);
  } finally {
    await engine.stop();
  }
});

test("discovery: message received from direct neighbor updates last-seen info", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-rx");
  reg.register(sim);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-NODE-LOCAL" } });
  await engine.start();

  try {
    // Initial announcement
    engine.announceNeighbor("GN-PEER-REMOTE", "sim-rx", 0.8);
    const initialSeen = engine.getNeighborTable().get("GN-PEER-REMOTE")?.lastSeenAt;

    await wait(20);

    // Receive inbound direct message from GN-PEER-REMOTE
    const inboundMsg = makeMsg("inbound-001", "GN-PEER-REMOTE", "GN-NODE-LOCAL");
    sim.receiveDirect(inboundMsg);

    await wait(30);

    const refreshedSeen = engine.getNeighborTable().get("GN-PEER-REMOTE")?.lastSeenAt;
    assert.ok(refreshedSeen);
    assert.notEqual(refreshedSeen, initialSeen, "Last seen timestamp must be updated upon receiving message from neighbor");
  } finally {
    await engine.stop();
  }
});

test("discovery: verification that discovery is NOT automatic (no background beaconing)", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const simA = new SimulatorAdapter("sim-a");
  const simB = new SimulatorAdapter("sim-b");
  regA.register(simA);
  regB.register(simB);
  simA.connectPeer(simB);

  const engineA = new MeshEngine(regA, { identity: { nodeId: "GN-A" } });
  const engineB = new MeshEngine(regB, { identity: { nodeId: "GN-B" } });

  await engineA.start();
  await engineB.start();

  try {
    // Simply starting engines without calling announceNeighbor or transmitting
    await wait(80);

    // Neither node knows the other — no beaconing exists in Phase 4
    assert.equal(engineA.listNeighbors().length, 0, "No automatic discovery without manual announcement or message receipt");
    assert.equal(engineB.listNeighbors().length, 0, "No automatic discovery without manual announcement or message receipt");
  } finally {
    await engineA.stop();
    await engineB.stop();
  }
});
