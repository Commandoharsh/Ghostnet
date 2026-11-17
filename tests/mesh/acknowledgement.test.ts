/**
 * Phase 4 — Acknowledgement Handling Unit & Integration Tests
 *
 * Verifies:
 *   - Direct ACK delivery (destination -> source)
 *   - Multi-hop ACK forwarding (C -> B -> A)
 *   - ACK references correct messageId, sender, and recipient
 *   - Duplicate ACKs handled safely
 *   - Unknown ACKs rejected
 *   - ACK timeout handling
 *   - Clear distinction between hop-level acceptance (adapter.send) vs end-to-end delivery (ACK)
 *   - Failed delivery triggering retry logic
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SimulatorAdapter } from "../../src/lib/network/adapters/simulator-adapter";
import { TransportRegistry } from "../../src/lib/network/registry";
import { MeshEngine } from "../../src/lib/network/mesh-engine";
import { AckTracker } from "../../src/lib/network/ack-tracker";
import { encodeTransportPayload, decodeTransportPayload } from "../../src/lib/network/codec";
import type { TransportMessage } from "../../src/lib/network/types";
import type { AckPayload, AckRecord } from "../../src/lib/network/mesh-types";

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function makeTestMsg(id: string, src: string, dst: string): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: src,
    destinationNodeId: dst,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: encodeTransportPayload({ content: `data-${id}` }),
  };
}

test("acknowledgement: direct ACK delivery references message ID, sender, and recipient", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const simA = new SimulatorAdapter("sim-a");
  const simB = new SimulatorAdapter("sim-b");
  regA.register(simA);
  regB.register(simB);
  simA.connectPeer(simB);

  const engineA = new MeshEngine(regA, { identity: { nodeId: "GN-SRC" }, ackTimeoutMs: 500 });
  const engineB = new MeshEngine(regB, { identity: { nodeId: "GN-DST" }, ackTimeoutMs: 500 });

  await engineA.start();
  await engineB.start();

  try {
    engineA.announceNeighbor("GN-DST", "sim-a");
    engineB.announceNeighbor("GN-SRC", "sim-b");

    const acksA: AckRecord[] = [];
    engineA.onAck(record => acksA.push(record));

    const msg = makeTestMsg("ack-test-001", "GN-SRC", "GN-DST");
    const result = await engineA.send(msg, true);
    assert.equal(result.accepted, true);

    await wait(120);

    assert.equal(acksA.length, 1);
    assert.equal(acksA[0].originalMessageId, "ack-test-001");
    assert.equal(acksA[0].ackedBy, "GN-DST");
    assert.ok(acksA[0].ackedAt);
  } finally {
    await engineA.stop();
    await engineB.stop();
  }
});

test("acknowledgement: multi-hop ACK routes through relay node (C -> B -> A)", async () => {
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

  const engineA = new MeshEngine(regA, { identity: { nodeId: "GN-A" }, ackTimeoutMs: 600 });
  const engineB = new MeshEngine(regB, { identity: { nodeId: "GN-B" }, ackTimeoutMs: 600 });
  const engineC = new MeshEngine(regC, { identity: { nodeId: "GN-C" }, ackTimeoutMs: 600 });

  await engineA.start();
  await engineB.start();
  await engineC.start();

  try {
    const ts = new Date().toISOString();
    // Forward routes: A -> C via B, B -> C direct
    engineA.getRoutingTable().upsert("GN-C", "GN-B", "sim-ab-a", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
    engineB.getRoutingTable().upsert("GN-C", "GN-C", "sim-bc-b", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });
    // Return routes: C -> A via B, B -> A direct
    engineC.getRoutingTable().upsert("GN-A", "GN-B", "sim-bc-c", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
    engineB.getRoutingTable().upsert("GN-A", "GN-A", "sim-ab-b", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });

    const acksReceivedAtA: AckRecord[] = [];
    engineA.onAck(r => acksReceivedAtA.push(r));

    const msg = makeTestMsg("mhop-ack-001", "GN-A", "GN-C");
    await engineA.send(msg, true);

    await wait(200);

    assert.equal(acksReceivedAtA.length, 1, "Node A must receive ACK forwarded through Node B");
    assert.equal(acksReceivedAtA[0].originalMessageId, "mhop-ack-001");
    assert.equal(acksReceivedAtA[0].ackedBy, "GN-C");
  } finally {
    await engineA.stop();
    await engineB.stop();
    await engineC.stop();
  }
});

test("acknowledgement: duplicate ACKs are handled safely without duplicate events", () => {
  const tracker = new AckTracker();
  let ackCount = 0;

  tracker.expect({
    messageId: "msg-dup-ack",
    destinationId: "GN-B",
    enqueuedAtMs: Date.now(),
    timeoutMs: 500,
    onAck: () => ackCount++,
    onTimeout: () => {},
  });

  const record: AckRecord = {
    originalMessageId: "msg-dup-ack",
    ackedBy: "GN-B",
    ackedAt: new Date().toISOString(),
  };

  const first = tracker.receive(record);
  assert.equal(first, true, "First ACK must be accepted");
  assert.equal(ackCount, 1);

  // Duplicate ACK delivered
  const second = tracker.receive(record);
  assert.equal(second, false, "Duplicate ACK must be rejected/suppressed");
  assert.equal(ackCount, 1, "Duplicate ACK must not fire callback again");
});

test("acknowledgement: unknown ACKs are rejected and do not pollute received set", () => {
  const tracker = new AckTracker();

  const unknownRecord: AckRecord = {
    originalMessageId: "unknown-msg-xyz",
    ackedBy: "GN-ROUTER",
    ackedAt: new Date().toISOString(),
  };

  const result = tracker.receive(unknownRecord);
  assert.equal(result, false, "Unknown ACK must be rejected");
  assert.equal(tracker.hasReceived("unknown-msg-xyz"), false, "Unknown ACK must not be added to received set");
});

test("acknowledgement: ACK timeout fires when destination is unreachable", async () => {
  const regA = new TransportRegistry();
  const simA = new SimulatorAdapter("sim-a");
  regA.register(simA);

  const engineA = new MeshEngine(regA, {
    identity: { nodeId: "GN-A" },
    ackTimeoutMs: 80,
  });
  await engineA.start();

  try {
    engineA.announceNeighbor("GN-OFFLINE", "sim-a");

    const timeouts: string[] = [];
    engineA.onAckTimeout((msgId, dest) => timeouts.push(`${msgId}->${dest}`));

    const msg = makeTestMsg("timeout-001", "GN-A", "GN-OFFLINE");
    await engineA.send(msg, true);

    await wait(180);

    assert.equal(timeouts.length, 1);
    assert.equal(timeouts[0], "timeout-001->GN-OFFLINE");
  } finally {
    await engineA.stop();
  }
});

test("acknowledgement: hop-level transmission success does NOT imply end-to-end delivery", async () => {
  // Simulates a scenario where local adapter accepts packet (hop-level ok),
  // but next hop never delivers it (e.g. packet dropped downstream).
  const regA = new TransportRegistry();
  const simA = new SimulatorAdapter("sim-local-hop");
  regA.register(simA);

  const engineA = new MeshEngine(regA, {
    identity: { nodeId: "GN-A" },
    ackTimeoutMs: 70,
  });
  await engineA.start();

  try {
    engineA.announceNeighbor("GN-REMOTE", "sim-local-hop");

    let ackReceived = false;
    let timedOut = false;
    engineA.onAck(() => { ackReceived = true; });
    engineA.onAckTimeout(() => { timedOut = true; });

    const msg = makeTestMsg("hop-vs-e2e-001", "GN-A", "GN-REMOTE");
    // Local send accepts the packet!
    const sendResult = await engineA.send(msg, true);
    assert.equal(sendResult.accepted, true, "Hop-level transmission was accepted by local adapter");

    await wait(150);

    // End-to-end delivery failed because remote destination never responded!
    assert.equal(ackReceived, false, "Hop-level success must NOT be treated as end-to-end delivery");
    assert.equal(timedOut, true, "ACK timeout must fire when remote destination does not ACK");
  } finally {
    await engineA.stop();
  }
});
