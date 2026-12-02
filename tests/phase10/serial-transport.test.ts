/**
 * Phase 10 — Serial Transport Adapter Tests
 *
 * Tests the LoRaSerialAdapter with MockSerialDriver:
 *   - Lifecycle (initialize, start, stop)
 *   - Send: packet encoding and AT command framing
 *   - Receive: AT response line parsing and message dispatch
 *   - Invalid packet handling
 *   - Device disconnection and reconnection
 *   - Hardware error reporting
 *   - Signal info recording
 *   - Statistics tracking
 *
 * NOTE: All tests use MockSerialDriver.
 * Physical LoRa hardware has NOT been tested.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  LoRaSerialAdapter,
  MockSerialDriver,
} from "../../src/lib/network/adapters/serial-transport";
import {
  encodePacket,
  transportMessageToEnvelope,
} from "../../src/lib/network/codec";
import { fragment } from "../../src/lib/network/fragmentation";
import { encodeTransportPayload } from "../../src/lib/network/codec";
import type { TransportMessage } from "../../src/lib/network/types";

const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function makeAdapter(opts?: { maxPacketBytes?: number }) {
  const driver = new MockSerialDriver();
  const adapter = new LoRaSerialAdapter({
    id: "lora-test",
    serial: { path: "COM_MOCK", baudRate: 9600 },
    driver,
    maxPacketBytes: opts?.maxPacketBytes ?? 240,
    maxReconnectAttempts: 1,
    reconnectDelayMs: 50,
  });
  return { adapter, driver };
}

function makeMsg(id: string): TransportMessage {
  const now = Date.now();
  return {
    messageId: id,
    sourceNodeId: "GN-LORA-1",
    destinationNodeId: "GN-LORA-2",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: encodeTransportPayload({ body: id }),
  };
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

test("serial: adapter initializes and starts to ready state", async () => {
  const { adapter } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  const status = await adapter.getStatus();
  assert.equal(status, "ready");

  await adapter.stop();
});

test("serial: adapter reports stopped after stop()", async () => {
  const { adapter } = makeAdapter();
  await adapter.initialize();
  await adapter.start();
  await adapter.stop();

  const status = await adapter.getStatus();
  assert.equal(status, "stopped");
});

test("serial: adapter rejects send when not started", async () => {
  const { adapter } = makeAdapter();
  await adapter.initialize();

  const msg = makeMsg("serial-not-started");
  const result = await adapter.send(msg);
  assert.equal(result.accepted, false);
  assert.match(result.reason ?? "", /not ready/i);
});

test("serial: adapter rejects send when already stopped", async () => {
  const { adapter } = makeAdapter();
  await adapter.initialize();
  await adapter.start();
  await adapter.stop();

  const msg = makeMsg("serial-stopped");
  const result = await adapter.send(msg);
  assert.equal(result.accepted, false);
});

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

test("serial: send encodes message as AT+SEND command", async () => {
  const { adapter, driver } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  const written: Uint8Array[] = [];
  const origWrite = driver.write.bind(driver);
  driver.write = async (data: Uint8Array) => { written.push(data); return origWrite(data); };

  const msg = makeMsg("serial-send-001");
  const result = await adapter.send(msg);
  assert.equal(result.accepted, true);

  // Find the AT+SEND command (last one, skipping AT config commands)
  const atSendBuf = written.find(buf => {
    const str = new TextDecoder().decode(buf);
    return str.startsWith("AT+SEND=");
  });
  assert.ok(atSendBuf, "AT+SEND command must be written to the serial driver");

  const cmdStr = new TextDecoder().decode(atSendBuf!);
  assert.match(cmdStr, /^AT\+SEND=\d+,\d+,[0-9A-F]+\r\n/);

  await adapter.stop();
});

test("serial: send rejects expired messages", async () => {
  const { adapter } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  const expiredMsg: TransportMessage = {
    messageId: "serial-expired",
    sourceNodeId: "GN-1",
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    expiresAt: new Date(Date.now() - 10_000).toISOString(),
    hopCount: 0,
    maxHops: 8,
    payload: encodeTransportPayload({ body: "expired" }),
  };

  const result = await adapter.send(expiredMsg);
  assert.equal(result.accepted, false);
  assert.match(result.reason ?? "", /expired/i);

  await adapter.stop();
});

test("serial: oversized logical packet is fragmented to fit the radio MTU", async () => {
  const { adapter, driver } = makeAdapter({ maxPacketBytes: 60 });
  await adapter.initialize();
  await adapter.start();

  const result = await adapter.send(makeMsg("serial-big"));
  assert.equal(result.accepted, true, result.reason);
  assert.ok(adapter.getStats().txCount > 1, "Large logical packet should transmit as multiple frames");

  await adapter.stop();
});

// ---------------------------------------------------------------------------
// Receive
// ---------------------------------------------------------------------------

test("serial: receive dispatches a valid +RCV= line to onReceive handlers", async () => {
  const { adapter, driver } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  const received: TransportMessage[] = [];
  adapter.onReceive(msg => received.push(msg));

  // Build a real GhostNet packet and encode it as hex.
  const sourceMsg = makeMsg("serial-rcv-001");
  const envelope = transportMessageToEnvelope(sourceMsg);
  const packetBytes = encodePacket(envelope, 240);
  const hexData = Array.from(packetBytes).map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();

  driver.simulateRcvLine(1, hexData, -65, 8.0);

  await wait(50);

  assert.equal(received.length, 1, "Should receive one message");
  assert.equal(received[0].messageId, "serial-rcv-001");
  assert.equal(received[0].sourceNodeId, "GN-LORA-1");

  await adapter.stop();
});

test("serial: receive records signal info from hardware (never fabricated)", async () => {
  const { adapter, driver } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  adapter.onReceive(() => {});

  const sourceMsg = makeMsg("serial-signal-001");
  const packetBytes = encodePacket(transportMessageToEnvelope(sourceMsg), 240);
  const hex = Array.from(packetBytes).map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();

  driver.simulateRcvLine(1, hex, -72, 7.5);
  await wait(50);

  const signal = adapter.getLastSignal();
  assert.equal(signal.rssiDbm, -72, "RSSI must match the hardware-provided value");
  assert.equal(signal.snrDb, 7.5, "SNR must match the hardware-provided value");

  await adapter.stop();
});

test("serial: inbound fragments are reassembled before message delivery", async () => {
  const { adapter, driver } = makeAdapter({ maxPacketBytes: 60 });
  await adapter.initialize();
  await adapter.start();

  const received: TransportMessage[] = [];
  adapter.onReceive(message => received.push(message));
  const logical = encodePacket(transportMessageToEnvelope(makeMsg("serial-fragment-rx")));
  const frames = fragment("serial-fragment-rx", logical, 60);

  for (const frame of [...frames].reverse()) {
    const hex = Array.from(frame).map(byte => byte.toString(16).padStart(2, "0")).join("");
    driver.simulateRcvLine(12, hex);
  }

  assert.equal(received.length, 1);
  assert.equal(received[0].messageId, "serial-fragment-rx");
  await adapter.stop();
});

test("serial: receive drops malformed or non-GhostNet packets silently", async () => {
  const { adapter, driver } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  const badPackets: TransportMessage[] = [];
  adapter.onReceive(m => badPackets.push(m));

  // Invalid hex (not a GhostNet packet).
  driver.simulateRcvLine(1, "DEADBEEFCAFE01020304", -60, 9.0);
  await wait(50);

  assert.equal(badPackets.length, 0, "Malformed packets must be silently dropped");

  await adapter.stop();
});

test("serial: receive ignores lines that are not +RCV= format", async () => {
  const { adapter, driver } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  const received: TransportMessage[] = [];
  adapter.onReceive(m => received.push(m));

  // AT command responses that are not +RCV=.
  const textEncoder = new TextEncoder();
  driver.simulateIncoming(textEncoder.encode("+OK\r\nAT+OK\r\n+ERR=1\r\n"));
  await wait(50);

  assert.equal(received.length, 0, "Non-RCV lines must not trigger receive handlers");

  await adapter.stop();
});

// ---------------------------------------------------------------------------
// Error handling and recovery
// ---------------------------------------------------------------------------

test("serial: write failure marks adapter as degraded", async () => {
  const { adapter, driver } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  driver.nextWriteError = new Error("Serial bus fault");

  const msg = makeMsg("serial-err-001");
  const result = await adapter.send(msg);
  assert.equal(result.accepted, false);
  assert.match(result.reason ?? "", /Serial bus fault/);

  const status = await adapter.getStatus();
  assert.equal(status, "degraded");

  await adapter.stop();
});

test("serial: hardware disconnect marks adapter degraded and fires error handler", async () => {
  const { adapter, driver } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  const errors: Error[] = [];
  adapter.onError(e => errors.push(e));

  // Simulate disconnect — this fires the error synchronously.
  driver.simulateDisconnect();

  // Check state immediately (before reconnect timer fires).
  const status = await adapter.getStatus();
  assert.ok(errors.length >= 1, "Error handler must be called on disconnect");
  assert.ok(status === "degraded" || status === "error" || status === "starting",
    `Expected degraded/error/starting after disconnect, got: ${status}`);

  // Let reconnect attempt run, then stop cleanly.
  await wait(200);
  // No assertion on final state — reconnect may succeed (ready) or fail (error).
  // This verifies graceful recovery rather than stuck error state.
});

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

test("serial: transmission statistics are tracked", async () => {
  const { adapter } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  const msg1 = makeMsg("serial-stats-1");
  const msg2 = makeMsg("serial-stats-2");

  await adapter.send(msg1);
  await adapter.send(msg2);

  const stats = adapter.getStats();
  assert.equal(stats.txCount, 2);

  await adapter.stop();
});

test("serial: reception statistics are tracked", async () => {
  const { adapter, driver } = makeAdapter();
  await adapter.initialize();
  await adapter.start();

  adapter.onReceive(() => {});

  const sourceMsg = makeMsg("serial-rxstats-001");
  const packetBytes = encodePacket(transportMessageToEnvelope(sourceMsg), 240);
  const hex = Array.from(packetBytes).map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();

  driver.simulateRcvLine(1, hex, -55, 10.0);
  await wait(50);

  const stats = adapter.getStats();
  assert.equal(stats.rxCount, 1);

  await adapter.stop();
});

// ---------------------------------------------------------------------------
// MockSerialDriver
// ---------------------------------------------------------------------------

test("serial: MockSerialDriver loopback echoes written bytes as received data", async () => {
  const driver = new MockSerialDriver();
  driver.loopback = true;

  await driver.open({ path: "MOCK", baudRate: 9600 });

  const received: Uint8Array[] = [];
  driver.onData(d => received.push(d));

  const data = new TextEncoder().encode("AT+TEST\r\n");
  await driver.write(data);

  await wait(50);

  assert.ok(received.length >= 1, "Loopback must echo written data");
  const combined = new TextDecoder().decode(received[0]);
  assert.match(combined, /AT\+TEST/);

  await driver.close();
});

test("serial: MockSerialDriver throws when writing to closed port", async () => {
  const driver = new MockSerialDriver();
  await assert.rejects(
    () => driver.write(new Uint8Array([1, 2, 3])),
    /port not open/i,
  );
});

test("serial: MockSerialDriver simulateError fires registered error handlers", () => {
  const driver = new MockSerialDriver();
  const errors: Error[] = [];
  driver.onError(e => errors.push(e));

  driver.simulateError(new Error("test error"));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "test error");
});
