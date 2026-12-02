package com.ghostnet.offline

import java.util.UUID

/** Shared GATT identifiers. Keep these identical on every GhostNet Android node. */
object GhostNetBleContract {
    val SERVICE_UUID: UUID = UUID.fromString("7d2ea28a-f7bd-485a-bd9d-92ad6ecfe93e")
    val RX_CHARACTERISTIC_UUID: UUID = UUID.fromString("7d2ea28b-f7bd-485a-bd9d-92ad6ecfe93e")
    val TX_CHARACTERISTIC_UUID: UUID = UUID.fromString("7d2ea28c-f7bd-485a-bd9d-92ad6ecfe93e")
    val CLIENT_CONFIG_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

    const val MANUFACTURER_ID = 0x05A7
    const val PROTOCOL_VERSION: Int = 1
    const val DEFAULT_MAX_FRAME_BYTES: Int = 180
}

data class BlePeer(
    val address: String,
    val displayName: String?,
    val rssi: Int,
    val firstSeenEpochMs: Long,
    val lastSeenEpochMs: Long,
    val connected: Boolean
)

enum class BleLinkState { STOPPED, STARTING, ADVERTISING, SCANNING, CONNECTED, ERROR }

data class BleTransportSnapshot(
    val state: BleLinkState,
    val peers: List<BlePeer>,
    val sentFrames: Long,
    val receivedFrames: Long,
    val failedFrames: Long,
    val lastError: String? = null
)

/**
 * Adapter boundary to the existing GhostNet core.
 * Implement this by delegating to the existing identity/security/router/storage modules.
 * Never implement new cryptography here.
 */
interface GhostNetCoreBridge {
    /** Returns an authenticated, encrypted, versioned wire frame for the BLE transport. */
    suspend fun createOutboundFrames(destinationNodeId: String?, plaintext: ByteArray): List<ByteArray>

    /** Validates framing, authentication, integrity, replay protection, then routes/persists. */
    suspend fun onFrameReceived(peerAddress: String, frame: ByteArray)

    /** Stable locally provisioned GhostNet node identifier. */
    fun localNodeId(): String
}

interface GhostNetBleObserver {
    fun onSnapshot(snapshot: BleTransportSnapshot)
    fun onFrameReceived(peerAddress: String, frame: ByteArray)
}
