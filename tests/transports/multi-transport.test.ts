import test from "node:test";
import assert from "node:assert/strict";
import { TransportRegistry } from "../../src/lib/network/registry";
import { registerMultiTransports } from "../../src/lib/network/adapters/multi-transport";
import { MockBleGattDriver } from "../../src/lib/network/adapters/ble-transport";
import { TransportManager } from "../../src/lib/network/manager";
import type { TransportAdapter, TransportCapabilities, TransportMessage, TransportState } from "../../src/lib/network/types";
import { MultiTransportForwarder } from "../../src/lib/network/adapters/multi-transport";

test("multi-transport registration exposes BLE and Ethernet through the common manager", async () => {
  const registry = new TransportRegistry(); const driver = new MockBleGattDriver();
  const registered = registerMultiTransports(registry, {
    ble: { id: "ble-combined", driver },
    ethernet: { id: "eth-combined", nodeId: "node-combined", port: 0 },
  });
  assert.equal(registered.adapters.length, 2);
  const manager = new TransportManager(registry);
  const results = await manager.startAll();
  assert.equal(results.length, 2);
  assert.equal(results.every(result => result.ok), true);
  await manager.stopAll();
});


class TestAdapter implements TransportAdapter {
  readonly capabilities: TransportCapabilities = { maxPayloadBytes: 64 * 1024, estimatedBandwidthBps: 1_000_000, supportsBroadcast: true, supportsUnicast: true, supportsAcknowledgements: true, longRange: false };
  readonly kind = "simulator" as const;
  private state: TransportState = "stopped";
  private handlers = new Set<(message: TransportMessage) => void>();
  sent: TransportMessage[] = [];
  constructor(readonly id: string) {}
  async initialize() {}
  async start() { this.state = "ready"; }
  async stop() { this.state = "stopped"; }
  async getStatus() { return this.state; }
  async send(message: TransportMessage) { this.sent.push(message); return { accepted: true }; }
  onReceive(handler: (message: TransportMessage) => void) { this.handlers.add(handler); return () => this.handlers.delete(handler); }
  emit(message: TransportMessage) { for (const handler of this.handlers) handler(message); }
}

test("multi-transport forwarder relays across adapters and suppresses loops", async () => {
  const registry = new TransportRegistry(); const lora = new TestAdapter("gateway-lora"); const ethernet = new TestAdapter("gateway-ethernet");
  registry.register(lora); registry.register(ethernet);
  const manager = new TransportManager(registry); await manager.startAll();
  const forwarder = new MultiTransportForwarder(manager, "gateway-node"); forwarder.start();
  const inbound: TransportMessage = { messageId: "cross-transport-1", sourceNodeId: "remote-a", destinationNodeId: "remote-z", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), hopCount: 0, maxHops: 8, payload: new Uint8Array([1, 2]) };
  lora.emit(inbound);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(ethernet.sent.length, 1); assert.equal(ethernet.sent[0].hopCount, 1);
  ethernet.emit(inbound);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(lora.sent.length, 0); assert.equal(ethernet.sent.length, 1);
  forwarder.stop(); await manager.stopAll();
});
