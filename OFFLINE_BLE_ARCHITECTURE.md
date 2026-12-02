# Offline BLE architecture

## Transport model

Each Android phone acts as a BLE peripheral (GATT server + advertiser) and central (scanner + GATT client). The app-level mesh is built above these point-to-point BLE links; BLE itself does not provide mesh routing.

- GhostNet service UUID: `7d2ea28a-f7bd-485a-bd9d-92ad6ecfe93e`
- RX characteristic: `7d2ea28b-f7bd-485a-bd9d-92ad6ecfe93e` (central writes frames)
- TX characteristic: `7d2ea28c-f7bd-485a-bd9d-92ad6ecfe93e` (peripheral notifies frames)

Use a single wire protocol shared by every app version. The transport must treat each frame as opaque bytes and pass it to the existing GhostNet core. The core remains responsible for node IDs, message IDs, authenticated encryption, replay checks, deduplication, routing, expiry, and durable storage.

## Multi-peer caveats

Android BLE concurrency is device- and vendor-dependent. Do not assume an arbitrary number of simultaneous GATT client connections. Use a bounded peer limit, connection queue, backoff with jitter, and explicit disconnect handling. A phone that is connected as a client to several peers may still advertise as a peripheral, but this must be tested on target devices.

## Multi-hop behavior

A node forwards a validated packet only through the existing router. Enforce message ID deduplication, expiry, and a finite hop limit. Never forward an unvalidated frame. Distinguish directly connected peers from remote nodes learned through signed/authenticated announcements.

## Security boundary

BLE link encryption is not a substitute for GhostNet end-to-end security. Reuse the existing project identity, key agreement, encryption, integrity, and replay-protection modules. Do not invent algorithms or trust a claimed source-node ID before authentication.

## Offline requirement

No IP networking is used by the BLE transport. Disable Wi-Fi and mobile data during hardware tests. Android system permission and Bluetooth settings remain necessary; neither implies Internet access.
