# 👻 GhostNet
### Decentralized Offline Communication Network

**Communicate. Connect. Survive. — Even Without the Internet.**

GhostNet is an offline-first, decentralized communication system designed to enable devices to communicate without depending on traditional internet infrastructure, cellular networks, or centralized servers.

Using Bluetooth Low Energy (BLE) and mesh-networking principles, GhostNet aims to provide resilient communication between nearby devices, particularly in situations where conventional communication infrastructure is unavailable.

The project explores how smartphones can become independent communication nodes, enabling decentralized information exchange and creating a foundation for resilient, infrastructure-independent communication.

---

## 📥 Download GhostNet

### Android APK

**[⬇️ Download GhostNet APK](https://github.com/Ojaswin30/Ghostnet/releases/latest/download/app-debug.apk)**

Download the latest Android APK directly from GitHub Releases.

**Installation:**
1. Download the APK.
2. Open the downloaded APK on your Android device.
3. Allow installation from the relevant source if Android requests permission.
4. Install GhostNet.
5. Launch the application.
6. Grant the Bluetooth permissions requested by the application.

> Note: The APK distributed through this release is a demonstration/debug build. Its functionality may vary depending on Android version and device hardware.

---

## 🚀 Why GhostNet?

Modern communication systems heavily depend on centralized infrastructure.

When cellular networks become unavailable, internet connectivity is disrupted, or communication infrastructure fails, people can lose access to essential communication channels.

GhostNet explores an alternative approach.

Instead of depending entirely on centralized communication infrastructure, GhostNet uses nearby devices as communication nodes.

Potential applications include:

- Emergency communication during network outages.
- Communication in remote areas.
- Disaster-response coordination.
- Offline communication in crowded environments.
- Infrastructure-independent messaging.
- Decentralized device-to-device communication.

Our vision is to make communication more resilient, accessible, and independent of traditional network infrastructure.

---

## ✨ Key Features

### 1. Offline Communication

GhostNet is designed to enable communication between nearby Android devices without requiring an internet connection.

Bluetooth Low Energy provides the underlying wireless communication mechanism.

### 2. Bluetooth Low Energy Integration

The Android application integrates BLE functionality for:

- Bluetooth device discovery.
- Advertising.
- Device connections.
- Service discovery.
- Characteristic-based data exchange.
- Message transmission.

### 3. Decentralized Architecture

GhostNet explores a decentralized networking approach in which devices act as independent nodes rather than relying exclusively on a central server.

### 4. Mesh Networking Foundation

The project includes a mesh-networking architecture intended to support communication across multiple devices.

This provides a foundation for extending communication beyond direct device-to-device connections.

### 5. Secure Communication Architecture

GhostNet incorporates security-related components designed to improve communication reliability and message integrity.

These include:

- Device identity management.
- Secure message handling.
- Replay protection.
- Packet encoding and decoding.
- Message validation.

### 6. Android Application

GhostNet includes an Android application that serves as the mobile interface for experimenting with offline BLE communication.

---

## 🏗️ System Architecture

GhostNet follows a modular architecture consisting of communication, networking, security, and mobile application components.

```text
              ANDROID DEVICE A
                     |
              GhostNet App
                     |
              BLE Communication
                     |
              Device Discovery
                     |
              Message Exchange
                     |
              Security Layer
                     |
              Networking Layer
                     |
              BLE Communication
                     |
              ANDROID DEVICE B
                     |
              GhostNet App
```

### Architecture Components

| Component | Responsibility |
|---|---|
| Android Application | Mobile user interface and device interaction |
| BLE Layer | Wireless device communication |
| Device Discovery | Identifying nearby communication nodes |
| Packet Codec | Encoding and decoding communication packets |
| Security Layer | Identity, validation, and replay protection |
| Networking Layer | Message routing and mesh-networking foundations |

---

## 🔧 Technology Stack

GhostNet combines modern Android development technologies with networking and security concepts.

| Technology | Purpose |
|---|---|
| Kotlin | Android application development |
| Android SDK | Mobile application framework |
| Bluetooth Low Energy | Offline wireless communication |
| TypeScript | Networking and protocol components |
| Gradle | Android build automation |
| Git | Version control |
| GitHub | Source code management and releases |

---

## 📱 Getting Started

### Requirements

To run GhostNet, you need:

- An Android smartphone with Bluetooth Low Energy support.
- Android Studio or a compatible development environment.
- JDK compatible with the project's Gradle configuration.
- Android SDK.
- USB debugging enabled if installing through ADB.

For actual device-to-device communication, two compatible Android devices are recommended.

### Installation from APK

1. Visit the [GhostNet Releases](https://github.com/Ojaswin30/Ghostnet/releases) page.
2. Download `app-debug.apk`.
3. Install the APK on your Android device.
4. Grant the required Bluetooth permissions.
5. Enable Bluetooth.
6. Launch GhostNet.

### Build from Source

Clone the repository:

```bash
git clone https://github.com/Ojaswin30/Ghostnet.git
```

Navigate to the Android project:

```bash
cd Ghostnet/android-ble-tester
```

On Windows, build the debug APK using:

```powershell
.\gradlew.bat clean
.\gradlew.bat assembleDebug
```

On Linux or macOS:

```bash
./gradlew clean
./gradlew assembleDebug
```

After a successful build, the APK will be available at:

```text
app/build/outputs/apk/debug/app-debug.apk
```

---

## 🔄 How GhostNet Works

GhostNet uses Bluetooth Low Energy to establish communication between nearby Android devices.

The general communication workflow is:

**Step 1: Device Initialization**

The application initializes the device's communication components.

**Step 2: Device Discovery**

Nearby compatible devices can be discovered using Bluetooth Low Energy.

**Step 3: Connection Establishment**

Devices establish the required BLE communication relationship.

**Step 4: Message Exchange**

Data is exchanged using the BLE communication services and characteristics.

**Step 5: Message Validation**

Communication components process and validate received messages.

**Step 6: Decentralized Communication**

The networking architecture provides a foundation for extending communication across multiple nodes.

---

## 🔐 Security

Security is an important consideration in infrastructure-independent communication.

GhostNet incorporates security-oriented components, including:

- Device identity management.
- Replay protection.
- Secure message processing.
- Packet validation.
- Structured message encoding and decoding.

These components aim to improve the integrity and reliability of communication.

Security capabilities should be considered implementation-dependent and must be validated through dedicated testing before production deployment.

---

## 🧪 Testing

GhostNet includes testing and development components for evaluating its communication and networking functionality.

Areas of testing include:

- Packet encoding and decoding.
- Message validation.
- Device identity handling.
- Replay protection.
- BLE communication.
- Android application compilation.
- Communication between multiple devices.

### Recommended Device Testing

For practical evaluation:

1. Install GhostNet on two Android smartphones.
2. Enable Bluetooth on both devices.
3. Launch the application on both devices.
4. Check device discovery.
5. Establish the required communication connection.
6. Test message transmission.
7. Repeat testing with Wi-Fi and mobile data disabled.

Actual functionality depends on the Android devices, Bluetooth implementation, permissions, and supported features.

---

## ⚠️ Current Limitations

GhostNet is an experimental project and is still evolving.

Some limitations to consider:

- BLE communication range depends on device hardware and environmental conditions.
- Android devices may impose background execution restrictions.
- BLE advertising and connection behavior can differ between manufacturers.
- Simultaneous multi-device communication depends on implementation and hardware capabilities.
- Mesh forwarding and routing require further validation before being considered production-ready.
- Battery consumption and communication reliability require additional real-world testing.

GhostNet should currently be treated as an experimental communication platform rather than a replacement for established emergency communication systems.

---

## 🛣️ Future Roadmap

GhostNet has significant potential for further development.

Planned areas of improvement include:

- [ ] Improved multi-device communication.
- [ ] Reliable multi-hop mesh networking.
- [ ] Automatic message forwarding.
- [ ] Improved device discovery.
- [ ] Enhanced message encryption and authentication.
- [ ] Better connection recovery.
- [ ] Improved Android user interface.
- [ ] Battery-efficient communication.
- [ ] Expanded communication protocol support.
- [ ] Real-world emergency communication testing.

---

## 🌍 Potential Impact

GhostNet explores a communication model that reduces dependence on traditional network infrastructure.

Its potential applications include:

**Disaster Management**

Supporting communication when conventional networks become unavailable.

**Remote Connectivity**

Exploring communication possibilities in locations with limited network coverage.

**Community Communication**

Enabling nearby devices to exchange information without internet connectivity.

**Emergency Response**

Providing a foundation for decentralized communication tools.

---

## 🤝 Contributing

Contributions, suggestions, and improvements are welcome.

To contribute:

1. Fork this repository.
2. Create a new feature branch.
3. Implement your changes.
4. Test your implementation.
5. Submit a Pull Request.

Please include a clear description of your changes and relevant testing information.

---

## 📂 Repository Structure

```text
Ghostnet/
│
├── android-ble-tester/
│   ├── app/
│   │   └── src/
│   ├── build.gradle.kts
│   ├── settings.gradle.kts
│   └── gradlew
│
├── src/
│   └── ...
│
├── README.md
└── ...
```

The repository contains the Android application and supporting networking, protocol, and security components.

---

## 👨‍💻 Project Information

**Project Name:** GhostNet

**Category:** Decentralized Communication / Android / Networking

**Core Concept:** Offline device-to-device communication.

**Communication Technology:** Bluetooth Low Energy.

**Platform:** Android.

**Development:** Open Source.

**Repository:**  
https://github.com/Ojaswin30/Ghostnet

**APK Download:**  
https://github.com/Ojaswin30/Ghostnet/releases/latest/download/app-debug.apk

---

## 💡 Inspiration

GhostNet was inspired by a simple but important question:

**What if communication did not have to depend on the internet?**

We wanted to explore whether nearby smartphones could communicate independently, creating a decentralized network that remains useful even when conventional connectivity is unavailable.

Through GhostNet, we explored Bluetooth communication, networking protocols, security mechanisms, and Android development.

The project represents our effort to build a foundation for more resilient and accessible communication.

---

## 📜 License

Please refer to the repository's LICENSE file for licensing and usage permissions.

If no LICENSE file is present, the repository should be considered under its default copyright restrictions.

---

<p align="center">
  <b>👻 GhostNet</b>
  <br>
  Communication Beyond Connectivity.
  <br><br>
  <i>No Internet. No Central Server. A New Approach to Communication.</i>
</p>
