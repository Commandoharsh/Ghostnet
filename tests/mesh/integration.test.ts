/**
 * Phase 4 — Mesh Integration End-to-End Tests
 *
 * Verifies complex multi-node mesh topologies:
 *   - Diamond topology multi-path forwarding (A -> B/C -> D)
 *   - Primary path dynamic failure and automatic failover to alternate route
 *   - Multiple adapters coexisting on a single node
 *   - Concurrent message transmission across the mesh
 *   - TransportManager lifecycle integration and clean resource teardown
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SimulatorAdapter } from "../../src/lib/network/adapters/simulator-adapter";
import { TransportRegistry } from "../../src/lib/network/registry";
import { MeshEngine } from "../../src/lib/network/mesh-engine";
import { encodeTransportPayload } from "../../src/lib/network/codec";
import type { TransportMessage } from "../../src/lib/network/types";

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function createMsg(id: string, src: string, dst: string, hopCount = 0): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: src,
    destinationNodeId: dst,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    hopCount,
    maxHops: 8,
    payload: encodeTransportPayload({ content: `body-${id}` }),
  };
}

test("integration: diamond topology multi-path forwarding and failover (A -> B/C -> D)", async () => {
  // Topology:
  //      -> Node B ->
  // Node A           Node D
  //      -> Node C ->
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const regC = new TransportRegistry();
  const regD = new TransportRegistry();

  const simAB_A = new SimulatorAdapter("sim-ab-a");
  const simAB_B = new SimulatorAdapter("sim-ab-b");
  const simBD_B = new SimulatorAdapter("sim-bd-b");
  const simBD_D = new SimulatorAdapter("sim-bd-d");

  const simAC_A = new SimulatorAdapter("sim-ac-a");
  const simAC_C = new SimulatorAdapter("sim-ac-c");
  const simCD_C = new SimulatorAdapter("sim-cd-c");
  const simCD_D = new SimulatorAdapter("sim-cd-d");

  regA.register(simAB_A);
  regA.register(simAC_A);

  regB.register(simAB_B);
  regB.register(simBD_B);

  regC.register(simAC_C);
  regC.register(simCD_C);

  regD.register(simBD_D);
  regD.register(simCD_D);

  // Connect links
  simAB_A.connectPeer(simAB_B);
  simBD_B.connectPeer(simBD_D);
  simAC_A.connectPeer(simAC_C);
  simCD_C.connectPeer(simCD_D);

  const engineA = new MeshEngine(regA, { identity: { nodeId: "GN-A" } });
  const engineB = new MeshEngine(regB, { identity: { nodeId: "GN-B" } });
  const engineC = new MeshEngine(regC, { identity: { nodeId: "GN-C" } });
  const engineD = new MeshEngine(regD, { identity: { nodeId: "GN-D" } });

  await engineA.start();
  await engineB.start();
  await engineC.start();
  await engineD.start();

  try {
    const ts = new Date().toISOString();
    // Path via B: 2 hops, quality 0.9 (primary)
    engineA.getRoutingTable().upsert("GN-D", "GN-B", "sim-ab-a", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
    // Path via C: 2 hops, quality 0.7 (secondary)
    engineA.getRoutingTable().upsert("GN-D", "GN-C", "sim-ac-a", { hopCount: 2, signalQuality: 0.7, lastConfirmedAt: ts });

    // Node B and C direct routes to D
    engineB.getRoutingTable().upsert("GN-D", "GN-D", "sim-bd-b", { hopCount: 1, signalQuality: 0.95, lastConfirmedAt: ts });
    engineC.getRoutingTable().upsert("GN-D", "GN-D", "sim-cd-c", { hopCount: 1, signalQuality: 0.95, lastConfirmedAt: ts });

    const deliveredAtD: TransportMessage[] = [];
    engineD.onDelivery(m => deliveredAtD.push(m));

    // Phase 1: Send via primary path (B)
    const msg1 = createMsg("diamond-001", "GN-A", "GN-D");
    await engineA.send(msg1);

    await wait(100);
    assert.equal(deliveredAtD.length, 1);
    assert.equal(deliveredAtD[0].messageId, "diamond-001");

    // Phase 2: Break primary path B by stopping simAB_A
    await simAB_A.stop();

    // Send msg2 — primary path fails, engine marks failed and falls back to alternate route via C!
    const msg2 = createMsg("diamond-002", "GN-A", "GN-D");
    const result2 = await engineA.send(msg2);
    // Since simAB_A was stopped, send via primary failed and alternative was selected
    assert.ok(result2);

    await wait(120);
    assert.equal(deliveredAtD.length, 2);
    assert.equal(deliveredAtD[1].messageId, "diamond-002", "D must receive second message via alternate path C");
  } finally {
    await engineA.stop();
    await engineB.stop();
    await engineC.stop();
    await engineD.stop();
  }
});

test("integration: multi-adapter coexistence on a single node", async () => {
  const reg = new TransportRegistry();
  const sim1 = new SimulatorAdapter("sim-adapter-1");
  const sim2 = new SimulatorAdapter("sim-adapter-2");
  reg.register(sim1);
  reg.register(sim2);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-MULTI-IF" } });
  await engine.start();

  try {
    const readyAdapters = await engine.transportManager.getReadyAdapters();
    assert.equal(readyAdapters.length, 2, "Both adapters must start and report ready");

    // Broadcast across both
    const msg = createMsg("bcast-multi-001", "GN-MULTI-IF", "broadcast");
    const result = await engine.send(msg);
    assert.equal(result.accepted, true);
  } finally {
    await engine.stop();
  }
});

test("integration: concurrent message forwarding across the mesh", async () => {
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

  const engineA = new MeshEngine(regA, { identity: { nodeId: "GN-A" } });
  const engineB = new MeshEngine(regB, { identity: { nodeId: "GN-B" } });
  const engineC = new MeshEngine(regC, { identity: { nodeId: "GN-C" } });

  await engineA.start();
  await engineB.start();
  await engineC.start();

  try {
    const ts = new Date().toISOString();
    engineA.getRoutingTable().upsert("GN-C", "GN-B", "sim-ab-a", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
    engineB.getRoutingTable().upsert("GN-C", "GN-C", "sim-bc-b", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });

    const delivered: TransportMessage[] = [];
    engineC.onDelivery(m => delivered.push(m));

    // Send 10 messages concurrently
    const promises = Array.from({ length: 10 }, (_, i) => {
      const msg = createMsg(`concurrent-${i}`, "GN-A", "GN-C");
      return engineA.send(msg);
    });

    const results = await Promise.all(promises);
    assert.ok(results.every(r => r.accepted));

    await wait(200);

    assert.equal(delivered.length, 10, "All 10 concurrent messages must be delivered");
    const ids = new Set(delivered.map(d => d.messageId));
    assert.equal(ids.size, 10, "No duplicate deliveries or dropped IDs");
  } finally {
    await engineA.stop();
    await engineB.stop();
    await engineC.stop();
  }
});

test("integration: clean teardown leaves no hanging timers or open listeners", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-teardown");
  reg.register(sim);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-TEMP" }, ackTimeoutMs: 100, retryIntervalMs: 50 });
  await engine.start();

  // Enqueue retries and ACKs
  const msg = createMsg("teardown-001", "GN-TEMP", "GN-OTHER");
  engine.announceNeighbor("GN-OTHER", "sim-teardown");
  await engine.send(msg, true);

  // Stop should cleanly clear all timers and stop transports
  await engine.stop();

  assert.equal(engine.getAckTracker().pendingCount(), 0);
  assert.equal(await sim.getStatus(), "stopped");
});
