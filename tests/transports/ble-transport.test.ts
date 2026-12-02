import test from "node:test";
import assert from "node:assert/strict";
import { BleTransportAdapter, MockBleGattDriver } from "../../src/lib/network/adapters/ble-transport";
import type { TransportMessage } from "../../src/lib/network/types";

function message(payload: Uint8Array): TransportMessage {
  return { messageId: `ble-${payload.byteLength}`, sourceNodeId: "ble-a", destinationNodeId: "ble-b", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), hopCount: 0, maxHops: 8, payload };
}

test("BLE adapters exchange a GhostNet packet over a mock GATT link", async () => {
  const aDriver = new MockBleGattDriver(); const bDriver = new MockBleGattDriver(); aDriver.pairWith(bDriver);
  const a = new BleTransportAdapter({ id: "ble-a", driver: aDriver });
  const b = new BleTransportAdapter({ id: "ble-b", driver: bDriver });
  await a.initialize(); await b.initialize(); await a.start(); await b.start();
  const received: TransportMessage[] = []; b.onReceive(item => received.push(item));
  const result = await a.send(message(new Uint8Array([1, 2, 3, 4])));
  assert.equal(result.accepted, true); assert.equal(received.length, 1);
  assert.deepEqual([...received[0].payload], [1, 2, 3, 4]);
  await a.stop(); await b.stop();
});

test("BLE adapter fragments and reassembles messages larger than the GATT MTU", async () => {
  const aDriver = new MockBleGattDriver(); const bDriver = new MockBleGattDriver(); aDriver.pairWith(bDriver);
  const a = new BleTransportAdapter({ id: "ble-frag-a", driver: aDriver });
  const b = new BleTransportAdapter({ id: "ble-frag-b", driver: bDriver });
  await a.initialize(); await b.initialize(); await a.start(); await b.start();
  const payload = Uint8Array.from({ length: 1500 }, (_, index) => index % 251);
  let received: TransportMessage | undefined; b.onReceive(item => { received = item; });
  const result = await a.send(message(payload));
  assert.equal(result.accepted, true); assert.ok(received); assert.deepEqual(received!.payload, payload);
  await a.stop(); await b.stop();
});

test("BLE rejects broadcast and disconnected sends", async () => {
  const driver = new MockBleGattDriver(); const adapter = new BleTransportAdapter({ id: "ble-reject", driver });
  await adapter.initialize(); await adapter.start();
  const broadcast = await adapter.send({ ...message(new Uint8Array([1])), destinationNodeId: "broadcast" });
  assert.equal(broadcast.accepted, false);
  await adapter.stop(); const offline = await adapter.send(message(new Uint8Array([1])));
  assert.equal(offline.accepted, false);
});
