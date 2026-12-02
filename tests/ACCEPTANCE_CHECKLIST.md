# Acceptance checklist

Mark each item only with evidence. Use `SIMULATED`, `BUILD-ONLY`, `PHYSICAL-PASS`, or `FAIL`.

- [ ] BLE frame encoding/decoding
- [ ] Discovery and stale-peer expiry
- [ ] Real GATT connection state
- [ ] Bidirectional direct messaging
- [ ] Broadcast and duplicate suppression
- [ ] Multi-hop forwarding with finite hop limit
- [ ] Expiration and stale-route handling
- [ ] Authentication, encryption, integrity, replay protection via existing core
- [ ] Fragmentation/reassembly with bounded memory and timeout
- [ ] Durable outbox, retry budget, and delivery status
- [ ] Connection recovery after peer disconnect
- [ ] App lifecycle and permission revocation handling
- [ ] Wi-Fi/mobile-data-disabled physical test
- [ ] Two-phone physical test
- [ ] Three-phone multi-hop physical test
- [ ] Five-phone concurrency test (if supported by devices)
- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run build`
- [ ] `gradlew.bat :app:assembleDebug`
