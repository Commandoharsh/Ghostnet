/**
 * Phase 10 — End-to-End Integration Tests
 *
 * Verifies the complete message lifecycle:
 *   1. User creates a message.
 *   2. Message is encoded (simulating encryption payload).
 *   3. Message is assigned sender and recipient identity.
 *   4. Message enters the transport layer.
 *   5. Packet is transmitted.
 *   6. Intermediate mesh nodes forward it when necessary.
 *   7. Destination receives the packet.
 *   8. Replay protection is checked (DeduplicationCache).
 *   9. Message is stored.
 *   10. ACK is generated.
 *   11. Sender receives the ACK.
 *   12. Delivery status is updated.
 *
 * Uses SimulatorAdapter + MockSerialDriver for all tests.
 * Physical hardware verification is NOT performed and NOT claimed.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SimulatorAdapter } from "../../src/lib/network/adapters/simulator-adapter";
import { TransportRegistry } from "../../src/lib/network/registry";
import { ReliableMeshEngine } from "../../src/lib/network/mesh-engine-v9";
import { LoRaSerialAdapter, MockSerialDriver } from "../../src/lib/network/adapters/serial-transport";
import { encodeTransportPayload, encodePacket, transportMessageToEnvelope } from "../../src/lib/network/codec";
import { DiagnosticsCollector } from "../../src/lib/network/diagnostics";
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
    payload: encodeTransportPayload({
      // Simulate an encrypted message payload (Phase 11 will use real AES-GCM).
      type: "encrypted_message",
      ciphertext: "SIMULATED_CIPHERTEXT_BASE64",
      iv: "SIMULATED_IV_12_BYTES",
      senderId: src,
      recipientId: dst,
    }),
  };
}

// ---------------------------------------------------------------------------
// E2E Test: Direct two-node communication via SimulatorAdapter
// ---------------------------------------------------------------------------

test("e2e: complete message lifecycle — two-node direct communication", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const simA = new SimulatorAdapter("sim-e2e-a");
  const simB = new SimulatorAdapter("sim-e2e-b");
  regA.register(simA);
  regB.register(simB);

  simA.connectPeer(simB);

  const engineA = new ReliableMeshEngine(regA, {
    identity: { nodeId: "GN-E2E-A" },
    ackTimeoutMs: 500,
    retryIntervalMs: 100,
  });
  const engineB = new ReliableMeshEngine(regB, {
    identity: { nodeId: "GN-E2E-B" },
    ackTimeoutMs: 500,
    retryIntervalMs: 100,
  });

  await engineA.start();
  await engineB.start();

  try {
    // Step 3: Assign identities (done via config above).
    // Step 4: Register route (simulating neighbor announcement).
    engineA.announceNeighbor("GN-E2E-B", "sim-e2e-a");
    engineB.announceNeighbor("GN-E2E-A", "sim-e2e-b");

    const deliveredAtB: TransportMessage[] = [];
    let ackReceivedAtA = false;

    // Step 7: Destination receives.
    engineB.onDelivery(msg => deliveredAtB.push(msg));

    // Step 11: Sender receives ACK.
    engineA.onAck(() => { ackReceivedAtA = true; });

    // Steps 1–5: Create, encode, and send message.
    const msg = makeMsg("e2e-001", "GN-E2E-A", "GN-E2E-B");
    const sendResult = await engineA.send(msg, true);

    // Step 5 verification.
    assert.equal(sendResult.accepted, true, "Message must be accepted by transport");

    await wait(400);

    // Step 7 verification.
    assert.ok(deliveredAtB.some(m => m.messageId === "e2e-001"), "Destination B must receive the message");

    // Step 8: Replay protection — sending the same message again should NOT deliver twice.
    const replayResult = await engineA.send(msg, false);
    await wait(100);
    const afterReplayCount = deliveredAtB.filter(m => m.messageId === "e2e-001").length;
    assert.equal(afterReplayCount, 1, "Replay attack must be suppressed: message delivered only once");
    // Note: replayResult.accepted may be true (transport accepts) but delivery is suppressed by DeduplicationCache.
    void replayResult; // suppress lint

    // Step 10/11: ACK received.
    assert.equal(ackReceivedAtA, true, "Sender A must receive ACK from destination B");

    // Step 12: Metrics reflect delivery.
    const snap = engineA.metrics.snapshot();
    assert.ok(snap.sent >= 1, "Sent metric must be incremented");
    assert.ok(snap.acked >= 1, "Acked metric must be incremented");
  } finally {
    await engineA.stop();
    await engineB.stop();
  }
});

// ---------------------------------------------------------------------------
// E2E Test: Three-node multi-hop forwarding
// ---------------------------------------------------------------------------

test("e2e: three-node multi-hop forwarding with ACK return path", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const regC = new TransportRegistry();

  const simAB_A = new SimulatorAdapter("sim-mhop-ab-a");
  const simAB_B = new SimulatorAdapter("sim-mhop-ab-b");
  const simBC_B = new SimulatorAdapter("sim-mhop-bc-b");
  const simBC_C = new SimulatorAdapter("sim-mhop-bc-c");

  regA.register(simAB_A);
  regB.register(simAB_B);
  regB.register(simBC_B);
  regC.register(simBC_C);

  simAB_A.connectPeer(simAB_B);
  simBC_B.connectPeer(simBC_C);

  const engineA = new ReliableMeshEngine(regA, { identity: { nodeId: "GN-MHOP-A" }, ackTimeoutMs: 800 });
  const engineB = new ReliableMeshEngine(regB, { identity: { nodeId: "GN-MHOP-B" }, ackTimeoutMs: 800 });
  const engineC = new ReliableMeshEngine(regC, { identity: { nodeId: "GN-MHOP-C" }, ackTimeoutMs: 800 });

  await engineA.start();
  await engineB.start();
  await engineC.start();

  try {
    const ts = new Date().toISOString();
    engineA.getRoutingTable().upsert("GN-MHOP-C", "GN-MHOP-B", "sim-mhop-ab-a", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });
    engineB.getRoutingTable().upsert("GN-MHOP-C", "GN-MHOP-C", "sim-mhop-bc-b", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });
    engineB.getRoutingTable().upsert("GN-MHOP-A", "GN-MHOP-A", "sim-mhop-ab-b", { hopCount: 1, signalQuality: 0.9, lastConfirmedAt: ts });
    engineC.getRoutingTable().upsert("GN-MHOP-A", "GN-MHOP-B", "sim-mhop-bc-c", { hopCount: 2, signalQuality: 0.9, lastConfirmedAt: ts });

    const deliveredAtC: TransportMessage[] = [];
    engineC.onDelivery(m => deliveredAtC.push(m));

    let ackAtA = false;
    engineA.onAck(() => { ackAtA = true; });

    const msg = makeMsg("e2e-mhop-001", "GN-MHOP-A", "GN-MHOP-C");
    const result = await engineA.send(msg, true);
    assert.equal(result.accepted, true, "Multi-hop send must be accepted");

    await wait(600);

    assert.ok(deliveredAtC.some(m => m.messageId === "e2e-mhop-001"), "C must receive multi-hop message");
    assert.equal(ackAtA, true, "A must receive ACK via reverse multi-hop path");
  } finally {
    await engineA.stop();
    await engineB.stop();
    await engineC.stop();
  }
});

// ---------------------------------------------------------------------------
// E2E Test: MockSerialDriver end-to-end round trip
// ---------------------------------------------------------------------------

test("e2e: LoRaSerialAdapter round-trip via MockSerialDriver (simulated hardware)", async () => {
  const driverA = new MockSerialDriver();
  const driverB = new MockSerialDriver();

  const adapterA = new LoRaSerialAdapter({
    id: "lora-e2e-a",
    serial: { path: "MOCK_A", baudRate: 9600 },
    driver: driverA,
    maxPacketBytes: 240,
  });
  const adapterB = new LoRaSerialAdapter({
    id: "lora-e2e-b",
    serial: { path: "MOCK_B", baudRate: 9600 },
    driver: driverB,
    maxPacketBytes: 240,
  });

  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  regA.register(adapterA);
  regB.register(adapterB);

  await adapterA.initialize();
  await adapterA.start();
  await adapterB.initialize();
  await adapterB.start();

  try {
    // Intercept what A writes and inject it into B's driver (simulating RF link).
    const textEncoder = new TextEncoder();
    driverA.write = async (data: Uint8Array) => {
      const str = new TextDecoder().decode(data);
      // Parse AT+SEND=<addr>,<len>,<hex> and inject as +RCV= into B.
      const match = /AT\+SEND=(\d+),(\d+),([0-9A-F]+)\r\n/.exec(str);
      if (match) {
        const hex = match[3];
        const rcvLine = `+RCV=0,${hex.length / 2},${hex},-60,9.0\r\n`;
        driverB.simulateIncoming(textEncoder.encode(rcvLine));
      }
    };

    const receivedAtB: TransportMessage[] = [];
    adapterB.onReceive(msg => receivedAtB.push(msg));

    const msg = makeMsg("lora-e2e-001", "GN-LORA-E2E-A", "GN-LORA-E2E-B");
    const sendResult = await adapterA.send(msg);
    assert.equal(sendResult.accepted, true, "Send must be accepted");

    await wait(100);

    assert.equal(receivedAtB.length, 1, "B must receive the encoded packet");
    assert.equal(receivedAtB[0].messageId, "lora-e2e-001");
    assert.equal(receivedAtB[0].sourceNodeId, "GN-LORA-E2E-A");
  } finally {
    await adapterA.stop();
    await adapterB.stop();
  }
});

// ---------------------------------------------------------------------------
// E2E Test: Store-and-forward across reconnect
// ---------------------------------------------------------------------------

test("e2e: store-and-forward delivers message after peer reconnects", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const simA = new SimulatorAdapter("sim-saf-a");
  const simB = new SimulatorAdapter("sim-saf-b");
  regA.register(simA);
  regB.register(simB);

  const engineA = new ReliableMeshEngine(regA, {
    identity: { nodeId: "GN-SAF-A" },
    ackTimeoutMs: 300,
    safMaxAttempts: 3,
  });
  const engineB = new ReliableMeshEngine(regB, {
    identity: { nodeId: "GN-SAF-B" },
    ackTimeoutMs: 300,
  });

  await engineA.start();
  await engineB.start();

  try {
    // B is not yet a neighbor of A — message should be stored.
    const msg = makeMsg("saf-reconnect-001", "GN-SAF-A", "GN-SAF-B");
    const storeResult = await engineA.send(msg);
    assert.equal(storeResult.stored, true, "Message must be stored when peer is unreachable");

    // Now connect and announce B as a neighbor.
    simA.connectPeer(simB);

    const delivered: TransportMessage[] = [];
    engineB.onDelivery(m => delivered.push(m));

    engineA.announceNeighbor("GN-SAF-B", "sim-saf-a");

    await wait(300);

    assert.ok(delivered.some(m => m.messageId === "saf-reconnect-001"), "Stored message must be delivered after reconnect");
  } finally {
    await engineA.stop();
    await engineB.stop();
  }
});

// ---------------------------------------------------------------------------
// E2E Test: Security — replay protection
// ---------------------------------------------------------------------------

test("e2e: replay protection prevents duplicate delivery", async () => {
  const regA = new TransportRegistry();
  const regB = new TransportRegistry();
  const simA = new SimulatorAdapter("sim-replay-a");
  const simB = new SimulatorAdapter("sim-replay-b");
  regA.register(simA);
  regB.register(simB);

  simA.connectPeer(simB);

  const engineA = new ReliableMeshEngine(regA, { identity: { nodeId: "GN-REPLAY-A" }, ackTimeoutMs: 300 });
  const engineB = new ReliableMeshEngine(regB, { identity: { nodeId: "GN-REPLAY-B" }, ackTimeoutMs: 300 });

  await engineA.start();
  await engineB.start();

  try {
    engineA.announceNeighbor("GN-REPLAY-B", "sim-replay-a");

    const deliveries: TransportMessage[] = [];
    engineB.onDelivery(m => deliveries.push(m));

    const msg = makeMsg("replay-001", "GN-REPLAY-A", "GN-REPLAY-B");
    await engineA.send(msg);
    await wait(100);

    const afterFirst = deliveries.length;
    assert.equal(afterFirst, 1, "Message must be delivered exactly once initially");

    // Replay the same message.
    await engineA.send(msg);
    await wait(100);

    assert.equal(deliveries.length, afterFirst, "Duplicate delivery must be suppressed by DeduplicationCache");
  } finally {
    await engineA.stop();
    await engineB.stop();
  }
});

// ---------------------------------------------------------------------------
// E2E Test: Diagnostics during active communication
// ---------------------------------------------------------------------------

test("e2e: diagnostics reflect active network state", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-diag-e2e");
  reg.register(sim);

  const engine = new ReliableMeshEngine(reg, { identity: { nodeId: "GN-DIAG-E2E" } });
  const collector = new DiagnosticsCollector(reg, "GN-DIAG-E2E");

  await engine.start();

  try {
    engine.announceNeighbor("GN-PEER-1", "sim-diag-e2e");
    engine.announceNeighbor("GN-PEER-2", "sim-diag-e2e");

    const diag = await engine.diagnostics();
    assert.equal(diag.nodeId, "GN-DIAG-E2E");
    assert.ok(diag.neighbors.length >= 2);

    const netSnap = collector.collect();
    assert.equal(netSnap.isFullySimulated, true);
    assert.ok(netSnap.hardwareDisclaimer && netSnap.hardwareDisclaimer.length > 0);
  } finally {
    await engine.stop();
  }
});
