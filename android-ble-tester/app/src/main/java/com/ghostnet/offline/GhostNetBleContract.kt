package com.ghostnet.offline

import java.util.UUID

/** GATT identifiers shared by all GhostNet Android nodes. */
object GhostNetBleContract {
    val SERVICE_UUID: UUID = UUID.fromString(GhostNetProtocol.SERVICE_UUID)
    val CHARACTERISTIC_UUID: UUID = UUID.fromString(GhostNetProtocol.CHARACTERISTIC_UUID)
    val CLIENT_CONFIG_UUID: UUID = UUID.fromString(GhostNetProtocol.CCCD_UUID)
    const val DEFAULT_ATT_PAYLOAD_BYTES = 20
    const val MAX_PEERS = 12
}
