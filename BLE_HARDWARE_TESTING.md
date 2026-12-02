# BLE hardware testing procedure

Record phone model, Android version, app build hash, Bluetooth state, and test result for every run.

## Two phones

- Install the same compatible debug build on both phones.
- Grant Nearby devices/Bluetooth permissions and enable Bluetooth.
- Keep Wi-Fi and mobile data disabled.
- Confirm each phone discovers the other GhostNet service.
- Confirm a real GATT connection is shown only after connection callbacks succeed.
- Send text in both directions; verify message IDs and acknowledgements.
- Force-close/reopen one app and verify reconnection and durable queued messages.

## Three phones

- Connect A↔B and B↔C; keep A and C out of direct range if practical.
- Send A→C and verify forwarding through B, including hop count and duplicate suppression.
- Disconnect B and verify route invalidation and bounded retry behavior.

## Five phones

- Increase peer count gradually; record successful concurrent connections per handset.
- Broadcast one message and verify each reachable node processes it once.
- Check battery, thermal behavior, scan/advertising stability, and queue growth for at least 15 minutes.

## Evidence to capture

For every test: timestamped logs, phone model/OS, sender/receiver node IDs (non-sensitive test IDs), message ID, route/hop path, delivery status, and whether Wi-Fi/mobile data were off.

## Result classification

- **Automated simulation:** unit/integration tests using fake transports. Does not prove radio behavior.
- **Android build:** APK compiles. Does not prove BLE communication.
- **Physical validation:** observed on real phones with logs and repeatable steps.
