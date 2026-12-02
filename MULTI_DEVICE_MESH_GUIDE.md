# Multi-device mesh integration guide

1. **Discovery:** advertise the GhostNet service UUID and scan for that UUID. Create/update a peer record using the authenticated GhostNet node ID learned after connection, not the Bluetooth MAC address as the permanent identity.
2. **Connect:** schedule GATT client connections through a bounded queue. Track connection state from actual GATT callbacks only.
3. **Subscribe:** discover the GhostNet service, enable notifications on TX, and write CCCD configuration before sending application frames.
4. **Frame:** encode the core's already-secured wire packet. Fragment to the negotiated safe payload size; include transfer ID, fragment index/count, and integrity protection in the protocol. Reassemble with strict size/count/time limits.
5. **Route:** hand complete frames to the existing core bridge. The existing router decides direct delivery, broadcast, or forwarding. Do not duplicate routing logic in Android transport.
6. **Retry:** queue frames durably in the core store. Retry only while within expiry and retry budget. Use bounded exponential backoff and remove queue entries only after the core's delivery/ack policy confirms success.
7. **Lifecycle:** stop scan/advertising when permissions are revoked or Bluetooth is disabled. Reconcile GATT state after service restart. A foreground service is required for sustained user-visible background operation on supported Android versions.

## UI data sources

- Nearby devices: scanner results plus last-seen timestamps.
- Connected peers: live GATT connection state.
- Remote nodes/routes: authenticated announcements and route table from core.
- Message counters: transport/core event counters, persisted if required.
- Pending/failed: durable outbox state.

Never label a discovered advertisement as a connected peer.
