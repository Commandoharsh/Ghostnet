# GhostNet Android BLE Tester

Standalone Android app source for Android 8.0+ (target API 36 / Android 16). It implements the GhostNet BLE GATT Peripheral role.

## Matched protocol

- Service UUID: `7f510001-1b15-4f0a-9c3d-7a5b8e2d0001`
- Characteristic UUID: `7f510002-1b15-4f0a-9c3d-7a5b8e2d0001`
- Characteristic: Write, Write Without Response, Notify
- GhostNet packet magic: `GN`, protocol version 1
- BLE fragment magic: `GB`, fragment version 1, 10-byte header, CRC-8 polynomial `0x07`
- Default characteristic write value: 20 bytes

The app automatically replies to payload `PING_FROM_GHOSTNET_CLIENT` with `PONG_FROM_GHOSTNET_ANDROID`.

## Build the APK

1. Install Android Studio (latest stable) and Android SDK Platform 36.
2. Open this folder in Android Studio.
3. Allow Gradle sync to finish. Use JDK 17 or the JDK bundled with Android Studio.
4. Select **Build > Build Bundle(s) / APK(s) > Build APK(s)**.
5. APK output: `app/build/outputs/apk/debug/app-debug.apk`.
6. Transfer `app-debug.apk` to your Android phone and install it. Allow installation from the file manager if Android asks.

## Test with GhostNet on Windows

1. Install the APK and open GhostNet BLE Tester.
2. Enable Bluetooth and grant Nearby devices permissions.
3. Tap **Start BLE Advertising**. Keep the app in the foreground.
4. On the Windows laptop, run the GhostNet BLE central/client test script. It must scan for the GhostNet service UUID and use the same characteristic UUID.
5. Expected phone log: `RX from client-...: PING_FROM_GHOSTNET_CLIENT`.
6. Expected laptop log: a received `PONG_FROM_GHOSTNET_ANDROID` message.

## Notes

- This is a source project; an APK binary must be built with Android SDK/Gradle.
- The app uses the GhostNet packet layout and BLE fragmentation shown in the supplied TypeScript sources. Keep the phone app foreground during this initial hardware test.
- The manual Send button is a basic diagnostic sender. The automatic PING reply uses the exact source node ID received from the laptop.
