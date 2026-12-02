import test from "node:test";
import assert from "node:assert/strict";
import { EthernetTransportAdapter } from "../../src/lib/network/adapters/ethernet-transport";
import type { TransportMessage } from "../../src/lib/network/types";

function message(): TransportMessage {
  return { messageId: "eth-msg-1", sourceNodeId: "node-b", destinationNodeId: "node-a", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), hopCount: 0, maxHops: 8, payload: new Uint8Array([9, 8, 7, 6]) };
}

test("Ethernet adapters exchange framed GhostNet packets over TCP", async () => {
  const a = new EthernetTransportAdapter({ id: "eth-a", nodeId: "node-a", host: "127.0.0.1", port: 0 });
  await a.initialize(); await a.start();
  const b = new EthernetTransportAdapter({ id: "eth-b", nodeId: "node-b", host: "127.0.0.1", port: 0, peers: [{ nodeId: "node-a", host: "127.0.0.1", port: a.getBoundPort() }] });
  await b.initialize(); await b.start();
  const received: TransportMessage[] = []; a.onReceive(item => received.push(item));
  const result = await b.send(message());
  assert.equal(result.accepted, true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(received.length, 1); assert.deepEqual([...received[0].payload], [9, 8, 7, 6]);
  const reverse: TransportMessage[] = []; b.onReceive(item => reverse.push(item));
  const reply = await a.send({ ...message(), messageId: "eth-reply-1", sourceNodeId: "node-a", destinationNodeId: "node-b" });
  assert.equal(reply.accepted, true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reverse.length, 1);
  await b.stop(); await a.stop();
});

test("Ethernet rejects invalid configuration and unconnected unicast", async () => {
  assert.throws(() => new EthernetTransportAdapter({ id: "", nodeId: "n", port: 1 }));
  const adapter = new EthernetTransportAdapter({ id: "eth-offline", nodeId: "n", port: 0 });
  await adapter.initialize(); await adapter.start();
  const result = await adapter.send(message());
  assert.equal(result.accepted, false); assert.match(result.reason ?? "", /No Ethernet connection/);
  await adapter.stop();
});
