# GhostNet BLE + Ethernet Transport Adapters

This change adds two transports behind the existing `TransportAdapter` contract. They can be registered with the same `TransportRegistry` and used through the existing `TransportManager`; existing LoRa and simulator adapters are unchanged.

## Added files

- `src/lib/network/adapters/ble-transport.ts`
  - `BleTransportAdapter`: GhostNet packet transport over a GATT characteristic.
  - `BleGattDriver`: platform boundary for BLE connection and characteristic I/O.
  - `WebBluetoothGattDriver`: browser Web Bluetooth central/client implementation.
  - `MockBleGattDriver`: paired in-process driver for deterministic tests.
  - BLE-specific bounded fragmentation/reassembly. The default GATT write size is 20 bytes (the common default ATT characteristic value size); configure a larger value only when the platform and peripheral have negotiated/support it.
- `src/lib/network/adapters/ethernet-transport.ts`
  - `EthernetTransportAdapter`: TCP listener/client with length-prefixed GhostNet codec packets, peer hello exchange, unicast and broadcast-to-connected-peers.
  - `EthernetPeerDiscovery`: UDP broadcast beacons on port `41234` by default.
- `src/lib/network/adapters/multi-transport.ts`
  - `registerMultiTransports`: optional convenience registration helper.
- Tests under `tests/transports/ble-transport.test.ts`, `ethernet-transport.test.ts`, and `multi-transport.test.ts`.

## Register adapters

```ts
import { TransportRegistry } from "./src/lib/network/registry";
import { TransportManager } from "./src/lib/network/manager";
import { registerMultiTransports } from "./src/lib/network/adapters/multi-transport";
import { WebBluetoothGattDriver } from "./src/lib/network/adapters/ble-transport";

const registry = new TransportRegistry();
const { ble, ethernet } = registerMultiTransports(registry, {
  ble: {
    id: "ble-nearby",
    driver: new WebBluetoothGattDriver({
      serviceUuid: "YOUR-GATT-SERVICE-UUID",
      characteristicUuid: "YOUR-GATT-CHARACTERISTIC-UUID",
    }),
  },
  ethernet: {
    id: "ethernet-lan",
    nodeId: "YOUR-GHOSTNET-NODE-ID",
    host: "0.0.0.0",
    port: 43120,
    peers: [],
  },
});
const manager = new TransportManager(registry);

// Call from a user click/gesture in browsers: Web Bluetooth requires permission.
await manager.startAdapter(ble!.id);
// Ethernet is Node.js-only; instantiate/start it in a server/runtime process.
await manager.startAdapter(ethernet!.id);
```

Do not import `ethernet-transport.ts` into a browser client component: it uses Node's `net` and `dgram` modules. Instantiate it in a Node.js process (for example, a server-side service or desktop runtime).

## BLE platform and firmware contract

`WebBluetoothGattDriver` is a GATT central/client. The selected peripheral must expose the configured service and a characteristic that supports writes and notifications. Device discovery/selection is the browser's chooser and requires a secure context (HTTPS or localhost) plus a user gesture. The browser Web Bluetooth API does not provide a general-purpose GATT peripheral/server role. For Android/iOS native apps, Node desktop, or a device acting as both relay/peripheral and central, implement `BleGattDriver` with the platform's native BLE stack and inject it into `BleTransportAdapter`.

The BLE fragmentation header is transport-specific and includes a transfer ID, fragment index/count and CRC-8. Reassembly is bounded (32 sessions, 512 KiB aggregate, 30-second timeout). It is corruption detection, not authentication; GhostNet's message security remains responsible for authenticity/integrity.

## Ethernet peer discovery and connection

```ts
import { EthernetPeerDiscovery } from "./src/lib/network/adapters/ethernet-transport";

const discovery = new EthernetPeerDiscovery({ nodeId: "node-a", tcpPort: 43120 });
const detach = ethernet!.attachDiscovery(discovery);
await discovery.start();
// On shutdown:
detach();
await discovery.stop();
```

Discovery uses UDP IPv4 broadcast. It may require allowing UDP port `41234` and the configured TCP port through the host firewall. Broadcast discovery is limited to the local broadcast domain and may not work across VLANs, routed networks, guest Wi-Fi isolation, or enterprise firewall policies. Static `peers` can be configured where discovery is unavailable.

TCP connections exchange a `GNH1` node-ID hello frame. Peer IDs from the LAN are routing hints, not authenticated identities. Continue to authenticate and authorize every GhostNet message at the existing security layer; never trust a peer hello as cryptographic identity proof.

## Operational boundaries

- BLE adapter is unicast-only; GATT broadcast is not assumed. Mesh broadcast can be implemented by the mesh layer forwarding over connected BLE peers.
- Ethernet broadcast sends to currently connected TCP peers. It is not an IP subnet broadcast packet.
- These adapters provide transport, framing and peer connectivity; they do not independently implement routing, cryptographic identity, or end-to-end ACK policy. Those remain in the existing mesh/security layers.
- The mock BLE tests and local TCP loopback tests validate software behavior. They do not prove interoperability with a particular phone, BLE module, Ethernet device, firewall, or real deployment.
- Physical BLE interoperability still requires a peripheral exposing the agreed GATT UUIDs and characteristic semantics. Real LAN testing requires two GhostNet processes on reachable hosts.

## Cross-transport gateway forwarding

A node that is physically connected to more than one transport can run `MultiTransportForwarder` to relay inbound traffic across its other ready adapters:

```ts
import { MultiTransportForwarder } from "./src/lib/network/adapters/multi-transport";
const forwarder = new MultiTransportForwarder(manager, "THIS-NODE-ID");
forwarder.start();
// Shutdown: forwarder.stop();
```

This first implementation uses bounded flooding across all ready adapters except the ingress adapter, with message-ID duplicate suppression, expiry checks, and hop-limit enforcement. It is a gateway/bridge primitive, not a replacement for route-aware next-hop selection. A later routing integration should select only the best egress adapter(s) to reduce duplicate traffic.
