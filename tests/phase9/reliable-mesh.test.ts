/**
 * Phase 9 — ReliableMeshEngine Integration Tests
 *
 * Tests the full Phase 9 reliable mesh layer:
 *   - Messages are stored when destination is unreachable
 *   - Stored messages are forwarded on peer reconnect
 *   - Delivery metrics are updated correctly
 *   - ACK and retry remain operational
 *   - Multi-hop forwarding still works
 *   - Diagnostic snapshot is populated
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SimulatorAdapter } from "../../src/lib/network/adapters/simulator-adapter";
import { TransportRegistry } from "../../src/lib/network/registry";
import { ReliableMeshEngine } from "../../src/lib/network/mesh-engine-v9";
import { encodeTransportPayload } from "../../src/lib/network/codec";
import type { TransportMessage } from "../../src/lib/network/types";

const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function makeMsg(id: string, src: string, dst: string, ttlMs = 60_000): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: src,
    destinationNodeId: dst,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: encodeTransportPayload({ body: id }),
  };
}

function buildEngine(nodeId: string, adapterId: string): {
  engine: ReliableMeshEngine;
  adapter: SimulatorAdapter;
} {
  const reg = new TransportRegistry();
  const adapter = new SimulatorAdapter(adapterId);
  reg.register(adapter);
  const engine = new ReliableMeshEngine(reg, {
    identity: { nodeId },
    ackTimeoutMs: 300,
    retryIntervalMs: 100,
    maxRetryAttempts: 2,
  });
  return { engine, adapter };
}

// ---------------------------------------------------------------------------
// Store and Forward
// ---------------------------------------------------------------------------

test("reliable-mesh: message is stored when destination is unreachable", async () => {
  const { engine } = buildEngine("GN-ALPHA", "sim-alpha");
  await engine.start();

  try {
    const msg = makeMsg("rmesh-001", "GN-ALPHA", "GN-UNREACHABLE");
    const result = await engine.send(msg);

    // No route to GN-UNREACHABLE so it should be stored.
    assert.equal(result.stored, true, "Message must be stored when unreachable");

    const queueSize = await engine.getSAFEngine().queueSize();
    assert.ok(queueSize >= 1, "SAF queue must have at least one entry");
  } finally {
    await engine.stop();
  }
});

test("reliable-mesh: stored messages are forwarded when peer reconnects", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const simAB_A = new SimulatorAdapter("sim-ab-a");
  const simAB_B = new SimulatorAdapter("sim-ab-b");
  regA.register(simAB_A);
  regB.register(simAB_B);

  const engineA = new ReliableMeshEngine(regA, { identity: { nodeId: "GN-A" }, ackTimeoutMs: 300 });
  const engineB = new ReliableMeshEngine(regB, { identity: { nodeId: "GN-B" }, ackTimeoutMs: 300 });

  await engineA.start();
  await engineB.start();

  try {
    // Store a message for GN-B while it's not a neighbor.
    const msg = makeMsg("rmesh-002", "GN-A", "GN-B");
    const storeResult = await engineA.send(msg);
    assert.equal(storeResult.stored, true, "Message should be stored when no route");

    // Connect the two nodes.
    simAB_A.connectPeer(simAB_B);

    // Announce B as a neighbor of A — this triggers the SAF flush.
    engineA.announceNeighbor("GN-B", "sim-ab-a");

    const delivered: TransportMessage[] = [];
    engineB.onDelivery(m => delivered.push(m));

    // Allow time for the flush and delivery.
    await wait(200);

    assert.ok(delivered.some(m => m.messageId === "rmesh-002"), "Stored message should be delivered after peer connects");
  } finally {
    await engineA.stop();
    await engineB.stop();
  }
});

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

test("reliable-mesh: metrics track sent messages", async () => {
  const { engine, adapter } = buildEngine("GN-BETA", "sim-beta");
  const { engine: engineC, adapter: adapterC } = buildEngine("GN-GAMMA", "sim-gamma");

  adapter.connectPeer(adapterC);
  engineC; // suppress lint

  await engine.start();

  try {
    const msg = makeMsg("rmesh-003", "GN-BETA", "GN-UNREACHABLE");
    await engine.send(msg);

    const snap = engine.metrics.snapshot();
    assert.ok(snap.sent >= 1, "metrics.sent must be incremented");
  } finally {
    await engine.stop();
  }
});

test("reliable-mesh: expired message is rejected and recorded in metrics", async () => {
  const { engine } = buildEngine("GN-DELTA", "sim-delta");
  await engine.start();

  try {
    const msg = makeMsg("rmesh-004", "GN-DELTA", "GN-DEST", -100); // already expired
    const result = await engine.send(msg);

    assert.equal(result.accepted, false);
    assert.equal(result.stored, false);

    const snap = engine.metrics.snapshot();
    assert.ok(snap.expired >= 1);
  } finally {
    await engine.stop();
  }
});

// ---------------------------------------------------------------------------
// ACK still works
// ---------------------------------------------------------------------------

test("reliable-mesh: ACK delivery still works via inner mesh engine", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const simA = new SimulatorAdapter("sim-ack-a");
  const simB = new SimulatorAdapter("sim-ack-b");
  regA.register(simA);
  regB.register(simB);

  const engineA = new ReliableMeshEngine(regA, { identity: { nodeId: "GN-ACK-A" }, ackTimeoutMs: 500 });
  const engineB = new ReliableMeshEngine(regB, { identity: { nodeId: "GN-ACK-B" }, ackTimeoutMs: 500 });

  simA.connectPeer(simB);

  await engineA.start();
  await engineB.start();

  try {
    engineA.announceNeighbor("GN-ACK-B", "sim-ack-a");
    engineB.announceNeighbor("GN-ACK-A", "sim-ack-b");

    let ackReceived = false;
    engineA.onAck(() => { ackReceived = true; });

    const msg = makeMsg("rmesh-ack-001", "GN-ACK-A", "GN-ACK-B");
    await engineA.send(msg, true);

    await wait(400);
    assert.equal(ackReceived, true, "ACK must be received for direct message delivery");
  } finally {
    await engineA.stop();
    await engineB.stop();
  }
});

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

test("reliable-mesh: diagnostics snapshot is populated", async () => {
  const { engine } = buildEngine("GN-DIAG", "sim-diag");
  await engine.start();

  try {
    const diag = await engine.diagnostics();
    assert.equal(diag.nodeId, "GN-DIAG");
    assert.ok(typeof diag.safQueueSize === "number");
    assert.ok(typeof diag.retryQueueSize === "number");
    assert.ok(typeof diag.metrics === "object");
    assert.ok(typeof diag.timestamp === "string");
  } finally {
    await engine.stop();
  }
});

// ---------------------------------------------------------------------------
// Multi-hop forwarding still works
// ---------------------------------------------------------------------------

test("reliable-mesh: multi-hop forwarding works through reliable engine", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const regC = new TransportRegistry();

  const simAB_A = new SimulatorAdapter("sim-mh-ab-a");
  const simAB_B = new SimulatorAdapter("sim-mh-ab-b");
  const simBC_B = new SimulatorAdapter("sim-mh-bc-b");
  const simBC_C = new SimulatorAdapter("sim-mh-bc-c");

  regA.register(simAB_A);
  regB.register(simAB_B);
  regB.register(simBC_B);
  regC.register(simBC_C);

  simAB_A.connectPeer(simAB_B);
  simBC_B.connectPeer(simBC_C);

  const engineA = new ReliableMeshEngine(regA, { identity: { nodeId: "GN-MH-A" } });
  const engineB = new ReliableMeshEngine(regB, { identity: { nodeId: "GN-MH-B" } });
  const engineC = new ReliableMeshEngine(regC, { identity: { nodeId: "GN-MH-C" } });

  await engineA.start();
  await engineB.start();
  await engineC.start();

  try {
    const ts = new Date().toISOString();
    engineA.getRoutingTable().upsert("GN-MH-C", "GN-MH-B", "sim-mh-ab-a", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
    engineB.getRoutingTable().upsert("GN-MH-C", "GN-MH-C", "sim-mh-bc-b", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });

    const received: TransportMessage[] = [];
    engineC.onDelivery(m => received.push(m));

    const msg = makeMsg("rmesh-mhop-001", "GN-MH-A", "GN-MH-C");
    const result = await engineA.send(msg);
    assert.equal(result.accepted, true, "Multi-hop send must be accepted");

    await wait(200);
    assert.ok(received.some(m => m.messageId === "rmesh-mhop-001"), "C must receive the message via B");
  } finally {
    await engineA.stop();
    await engineB.stop();
    await engineC.stop();
  }
});
