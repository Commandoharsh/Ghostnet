# GhostNet real BLE hardware test

This test uses native BLE GATT APIs; it is not a mock and does not use Web Bluetooth. One machine runs a GhostNet GATT peripheral (`host`); another runs a GATT central (`client`). The shared service and characteristic UUIDs are exported from `native-ble-driver.ts`.

## Requirements
- Two physical computers/devices with Bluetooth Low Energy support. Windows 10/11 machines with BLE adapters are the intended test pair.
- Node.js 22 LTS recommended; install the repository dependencies on both machines.
- Bluetooth enabled. Windows may prompt for Bluetooth permissions or device access.
- Native package installation may require Python and Visual Studio Build Tools with Desktop development with C++ and a Windows SDK.

## Install

```powershell
npm install
```

## Run

On machine A (peripheral/server):

```powershell
npm run ble:host
```

On machine B (central/client):

```powershell
npm run ble:client
```

The client scans for a device advertising the GhostNet service, connects, writes a PING packet, and listens for a PONG notification. The host logs the received PING and responds over the same GATT characteristic. Success requires seeing `[REAL BLE RX]` on both machines and a `PONG_FROM_GHOSTNET_HOST` on the client.

## Important limitations
- This is a real BLE GATT link, not Bluetooth SIG Mesh. The host is a peripheral and the client is a central for this smoke test.
- Do not run both roles on one Bluetooth adapter as a substitute for two-device testing.
- A successful GATT transfer validates the transport path only. It does not prove application-level identity verification, end-to-end encryption, mesh routing, or multi-hop forwarding unless those layers are separately wired and tested.
- Windows BLE role support depends on the adapter and its driver. If the peripheral role is unsupported, use a BLE-capable Android device or a dedicated BLE peripheral as the host, or use a supported USB BLE adapter.
- The current app dashboard is not yet wired to launch these native processes. This test runs as a Node.js hardware harness.
