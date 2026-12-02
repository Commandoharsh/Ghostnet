# GhostNet Android BLE mesh integration

This patch replaces the one-way BLE tester with a native Android dual-role BLE node.

## Included

- GATT peripheral/server: advertises the GhostNet service and accepts writes.
- GATT central/client: scans for the same service, connects, discovers the characteristic and subscribes to notifications.
- Bidirectional packet exchange using the existing GhostNet V1 packet layout and BLE fragment format.
- Multiple concurrent outgoing GATT links (bounded to 12) plus incoming central links.
- Broadcast forwarding with message-ID duplicate suppression, expiry checks and a five-hop limit.
- Stable per-install Android node ID, foreground service, runtime permission handling and a basic message/peer UI.
- The Android GATT UUIDs match `src/lib/network/adapters/native-ble-driver.ts`.

## Build

Copy the updated `app/` directory into the existing `android-ble-tester/` project, replacing the old `app/` directory. Keep the existing root Gradle files and wrapper from your working checkout.

From `android-ble-tester/` run:

```powershell
.\gradlew.bat clean
.\gradlew.bat :app:assembleDebug
```

APK output:

```text
app\build\outputs\apk\debug\app-debug.apk
```

## Physical-device test

1. Install the APK on at least two Android phones.
2. Enable Bluetooth on both and grant the requested Nearby devices permissions (and Location on Android 11 or older).
3. Open GhostNet on both phones and tap **Start offline mesh**.
4. Keep both apps active for the first test. Wait for `GATT link ready` / connected peer log entries.
5. Type a short message on phone A and tap **Broadcast message to mesh**.
6. Confirm phone B logs `MESSAGE from ...`.
7. For a three-phone test, start all three nodes and send a broadcast from A. B and C should receive it directly or through a connected relay.

BLE scanning, advertising and simultaneous central/peripheral operation vary by phone manufacturer and hardware. Android may limit concurrent connections, background scans or notification throughput. The controller therefore uses best-effort flooding rather than promising a fully connected topology. Test with the actual target phones.

## Important security/integration limitation

The Android project in the supplied archive does not contain an Android implementation of GhostNet's TypeScript identity, encryption, authentication or replay-protection modules. This patch reuses the GhostNet V1 packet and fragment wire formats, but the Android message payload is currently plaintext and node IDs are not cryptographically authenticated. Do not use it for sensitive messages. A later security integration must port or expose the existing core security pipeline and authenticate peers before treating a node ID as trusted.

This is a native Android BLE mesh implementation; it does not automatically invoke the TypeScript `TransportManager` inside the Next.js app. The app and TypeScript core share the packet format and service UUID, but a bridge between the Android service and the TypeScript routing/security services remains a separate integration task.
