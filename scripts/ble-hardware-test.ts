/** Real-device BLE smoke test. Run as `npm run ble:host` on one PC and `npm run ble:client` on another. */
import { BleTransportAdapter, type BleGattDriver } from "../src/lib/network/adapters/ble-transport";
import { NativeBleCentralDriver, NativeBlePeripheralDriver } from "../src/lib/network/adapters/native-ble-driver";
import type { TransportMessage } from "../src/lib/network/types";

const role = process.argv[2];
if (role !== "host" && role !== "client") throw new Error("Usage: tsx scripts/ble-hardware-test.ts <host|client>");
const nodeId = `${role}-${process.env.GHOSTNET_NODE_ID ?? process.pid}`;
const driver: BleGattDriver = role === "host"
  ? new NativeBlePeripheralDriver({ localName: "GhostNet" })
  : new NativeBleCentralDriver({ deviceNamePrefix: "GhostNet", scanTimeoutMs: 30000 });
const transport = new BleTransportAdapter({ id: `ble-${role}`, driver, mtu: Number(process.env.GHOSTNET_BLE_MTU ?? 20), writeDelayMs: 8 });
const makeMessage = (destinationNodeId: string, text: string): TransportMessage => ({
  messageId: `${nodeId}-${Date.now()}`, sourceNodeId: nodeId, destinationNodeId,
  payload: new TextEncoder().encode(text), createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(), hopCount: 0, maxHops: 4,
});

await transport.initialize();
transport.onReceive(async message => {
  const text = new TextDecoder().decode(message.payload);
  console.log(`\n[REAL BLE RX] from=${message.sourceNodeId} to=${message.destinationNodeId ?? "broadcast"} message=${text}`);
  if (role === "host" && text === "PING_FROM_GHOSTNET_CLIENT") {
    const result = await transport.send(makeMessage(message.sourceNodeId, "PONG_FROM_GHOSTNET_HOST"));
    console.log("[REAL BLE TX] PONG", result);
  }
});
console.log(`[BLE] Starting ${role}; node=${nodeId}. Bluetooth must be enabled and discoverable/advertising.`);
await transport.start();
console.log(`[BLE] Transport state: ${await transport.getStatus()}`);
if (role === "client") {
  const result = await transport.send(makeMessage("ghostnet-host", "PING_FROM_GHOSTNET_CLIENT"));
  console.log("[REAL BLE TX] PING", result);
  console.log("[BLE] Waiting up to 30 seconds for host notification...");
  await new Promise(resolve => setTimeout(resolve, 30_000));
}
process.on("SIGINT", async () => { await transport.stop(); process.exit(0); });
if (role === "host") await new Promise(() => undefined);
await transport.stop();
