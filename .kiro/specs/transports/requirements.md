# Transport Abstraction Requirements

- Define a common adapter contract for initialize/start/stop/send/receive/status.
- Expose capabilities and transport identity.
- Registry rejects duplicate IDs and supports lookup/list/removal.
- Manager isolates adapter failures and can send through selected available adapters.
- Simulator supports testable send/receive behavior and explicit simulated status.
- Message payloads use Uint8Array at the transport boundary.
- Implement versioned packet codec (GHOSTNET_V1) with bounds validation before decoding.
- Simulator supports multi-node peer links, configurable drop rates, latency, and loop prevention.
- TransportManager dispatches incoming messages across adapters and supports broadcast with failure isolation.
- Registry tracks adapter health (state, transmission counts, timestamps, and last errors).
- Tests cover registration, lifecycle, send/receive, loop prevention, and failure isolation.
- No physical radio implementation is claimed in this milestone.

## BLE and Ethernet adapters

- BLE transport MUST use the shared `TransportAdapter` contract and a platform-injected GATT driver.
- BLE transport MUST frame GhostNet codec packets over a configurable GATT characteristic, fragment packets to the configured characteristic write size, and bound fragment reassembly memory/session lifetime.
- Browser BLE support MUST use Web Bluetooth permission/secure-context rules and MUST NOT assume browser GATT peripheral/server support.
- Ethernet transport MUST use length-prefixed GhostNet codec packets over TCP, validate frame lengths before allocation/decoding, and support configured peers plus optional LAN discovery.
- LAN discovery MUST use bounded, parse-validated beacons; discovered node IDs are routing hints and MUST NOT be treated as authenticated identities.
- Multi-transport forwarding MUST exclude the ingress adapter, suppress duplicate message IDs, enforce expiry and hop limits, and remain separate from cryptographic authentication.
- Tests MUST cover BLE mock GATT delivery, BLE fragmentation/reassembly, TCP loopback delivery, peer addressing, and cross-transport loop suppression.
