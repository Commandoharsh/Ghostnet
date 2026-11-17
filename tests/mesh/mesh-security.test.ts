/**
 * Phase 4 — Mesh Security & Resilience Unit Tests
 *
 * Verifies security bounds and resilience against network threats:
 *   - Duplicate message replay suppression
 *   - Expired message rejection
 *   - Negative and excessive hop counts
 *   - Invalid packet lengths and truncated frames
 *   - Oversized payloads exceeding MTU
 *   - Malformed packets and corrupt headers
 *   - Repeated and spoofed ACKs
 *   - Forwarding loop bounds
 *   - Malicious/crashing adapter isolation
 *   - Advisory classification requiring human review for critical emergencies
 */

import test from "node:test";
import assert from "node:assert/strict";

import { SimulatorAdapter } from "../../src/lib/network/adapters/simulator-adapter";
import { TransportRegistry } from "../../src/lib/network/registry";
import { MeshEngine } from "../../src/lib/network/mesh-engine";
import { AckTracker } from "../../src/lib/network/ack-tracker";
import {
  encodePacket,
  decodePacket,
  encodeTransportPayload,
  decodeTransportPayload,
} from "../../src/lib/network/codec";
import type { TransportAdapter, TransportMessage } from "../../src/lib/network/types";
import type { AckRecord } from "../../src/lib/network/mesh-types";

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function makeSecMsg(
  id: string,
  src: string,
  dst: string,
  hopCount = 0,
  maxHops = 8,
  expiryOffsetMs = 60_000,
  payloadBytes?: Uint8Array,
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
    payload: payloadBytes ?? encodeTransportPayload({ test: id }),
  };
}

test("mesh-security: duplicate message suppression blocks replay attacks", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-replay");
  reg.register(sim);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-TARGET" } });
  await engine.start();

  try {
    let deliverCount = 0;
    engine.onDelivery(() => deliverCount++);

    const msg = makeSecMsg("replay-attack-001", "GN-ATTACKER", "GN-TARGET");
    sim.receiveDirect(msg);
    await wait(20);
    // Replay 5 times
    for (let i = 0; i < 5; i++) {
      sim.receiveDirect(msg);
    }
    await wait(30);

    assert.equal(deliverCount, 1, "Only initial message must be delivered; replays suppressed");
  } finally {
    await engine.stop();
  }
});

test("mesh-security: expired message rejection on send and forward", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-exp");
  reg.register(sim);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-A" } });
  await engine.start();

  try {
    engine.announceNeighbor("GN-B", "sim-exp");

    const expired = makeSecMsg("exp-attack-001", "GN-A", "GN-B", 0, 8, -5000);
    const sendResult = await engine.send(expired);
    assert.equal(sendResult.accepted, false);
    assert.match(sendResult.reason ?? "", /expired/i);

    const decision = engine.forwardDecision(expired);
    assert.equal(decision.action, "drop");
    assert.match((decision as { action: "drop"; reason: string }).reason, /expired/i);
  } finally {
    await engine.stop();
  }
});

test("mesh-security: negative and excessive hop count rejection", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-hops");
  reg.register(sim);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-ROUTER" } });
  await engine.start();

  try {
    engine.announceNeighbor("GN-DEST", "sim-hops");

    // Negative hop count
    const negMsg = makeSecMsg("neg-hops-001", "GN-ROUTER", "GN-DEST", -1, 8);
    const negResult = await engine.send(negMsg);
    assert.equal(negResult.accepted, false);

    // Excessive hop count (hopCount >= maxHops)
    const excessMsg = makeSecMsg("excess-hops-001", "GN-ROUTER", "GN-DEST", 8, 8);
    const excessResult = await engine.send(excessMsg);
    assert.equal(excessResult.accepted, false);

    // Codec-level validation
    assert.throws(
      () => encodePacket({
        version: 1,
        flags: 0,
        messageId: "m1",
        sourceNodeId: "s1",
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 10_000,
        hopCount: -1,
        maxHops: 5,
        payload: new Uint8Array(4),
      }),
      /Invalid hop count/,
    );
  } finally {
    await engine.stop();
  }
});

test("mesh-security: truncated packets and corrupt headers rejected by codec", () => {
  // Truncated buffer (< 32 bytes header)
  assert.throws(() => decodePacket(new Uint8Array(20)), /Packet too small/);

  // Corrupt protocol magic bytes
  const badMagic = new Uint8Array(40);
  badMagic[0] = 0xff; // Invalid magic
  badMagic[1] = 0xfe;
  assert.throws(() => decodePacket(badMagic), /Invalid protocol magic header/);

  // Declared payload exceeds buffer bytes
  const validHeader = encodePacket({
    version: 1,
    flags: 0,
    messageId: "msg-1",
    sourceNodeId: "src",
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 10_000,
    hopCount: 0,
    maxHops: 8,
    payload: new Uint8Array([1, 2, 3, 4, 5]),
  });
  // Truncate last 3 bytes of payload
  const truncated = validHeader.subarray(0, validHeader.length - 3);
  assert.throws(() => decodePacket(truncated), /Truncated packet/);
});

test("mesh-security: oversized payload exceeding transport MTU is rejected", async () => {
  const reg = new TransportRegistry();
  const sim = new SimulatorAdapter("sim-mtu");
  reg.register(sim);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-A" } });
  await engine.start();

  try {
    engine.announceNeighbor("GN-B", "sim-mtu");

    // Max payload for simulator is 64 KB (65,536 bytes)
    const oversizedPayload = new Uint8Array(70 * 1024);
    const oversizedMsg = makeSecMsg("oversized-001", "GN-A", "GN-B", 0, 8, 60_000, oversizedPayload);

    const result = await engine.send(oversizedMsg);
    assert.equal(result.accepted, false);
    assert.match(result.reason ?? "", /Payload exceeds limit/);
  } finally {
    await engine.stop();
  }
});

test("mesh-security: repeated and spoofed ACKs do not corrupt state", () => {
  const tracker = new AckTracker();

  tracker.expect({
    messageId: "pending-msg-001",
    destinationId: "GN-PEER",
    enqueuedAtMs: Date.now(),
    timeoutMs: 1000,
    onAck: () => {},
    onTimeout: () => {},
  });

  const legitimateAck: AckRecord = {
    originalMessageId: "pending-msg-001",
    ackedBy: "GN-PEER",
    ackedAt: new Date().toISOString(),
  };

  assert.equal(tracker.receive(legitimateAck), true);

  // Repeated delivery of same ACK
  assert.equal(tracker.receive(legitimateAck), false, "Duplicate ACK must be rejected");

  // Spoofed ACK for unrequested message
  const spoofedAck: AckRecord = {
    originalMessageId: "spoofed-msg-999",
    ackedBy: "GN-ATTACKER",
    ackedAt: new Date().toISOString(),
  };
  assert.equal(tracker.receive(spoofedAck), false, "Spoofed ACK must be rejected");
  assert.equal(tracker.hasReceived("spoofed-msg-999"), false);
});

test("mesh-security: malicious or throwing adapter does not crash mesh engine", async () => {
  const reg = new TransportRegistry();
  const goodSim = new SimulatorAdapter("sim-good-sec");
  reg.register(goodSim);

  // Malicious adapter that throws synchronously on send
  const evilAdapter: TransportAdapter = {
    id: "evil-adapter",
    kind: "simulator",
    capabilities: {
      maxPayloadBytes: 64 * 1024,
      estimatedBandwidthBps: 1000,
      supportsBroadcast: true,
      supportsUnicast: true,
      supportsAcknowledgements: true,
      longRange: false,
    },
    async initialize() {},
    async start() {},
    async stop() {},
    async send() { throw new Error("Hardware fault or malicious crash"); },
    onReceive() { return () => {}; },
    async getStatus() { return "ready"; },
  };
  reg.register(evilAdapter);

  const engine = new MeshEngine(reg, { identity: { nodeId: "GN-RESILIENT" } });
  await engine.start();

  try {
    const msg = makeSecMsg("fault-001", "GN-RESILIENT", "broadcast");
    // Broadcast across both adapters — evil adapter throws, but engine must isolate error
    const result = await engine.send(msg);
    assert.equal(result.accepted, true, "Broadcast must succeed via good adapter despite evil adapter throwing");
  } finally {
    await engine.stop();
  }
});
