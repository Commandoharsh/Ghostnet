package com.ghostnet.bletester

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.util.UUID

object GhostNetProtocol {
    const val SERVICE_UUID = "7f510001-1b15-4f0a-9c3d-7a5b8e2d0001"
    const val CHARACTERISTIC_UUID = "7f510002-1b15-4f0a-9c3d-7a5b8e2d0001"
    const val CCCD_UUID = "00002902-0000-1000-8000-00805f9b34fb"
    private const val FRAG_HEADER = 10
    private const val FRAG_MAGIC_1 = 0x47
    private const val FRAG_MAGIC_2 = 0x42
    private const val FRAG_VERSION = 1

    data class Envelope(
        val messageId: String,
        val sourceNodeId: String,
        val destinationNodeId: String?,
        val createdAtMs: Long,
        val expiresAtMs: Long,
        val hopCount: Int,
        val maxHops: Int,
        val payload: ByteArray,
        val flags: Int = 0,
        val version: Int = 1
    )

    fun encode(e: Envelope): ByteArray {
        require(e.hopCount >= 0 && e.maxHops >= 1 && e.hopCount < e.maxHops) { "Invalid hop count" }
        require(e.expiresAtMs > e.createdAtMs) { "Expiry must follow creation" }
        val src = e.sourceNodeId.toByteArray(StandardCharsets.UTF_8)
        val dst = (e.destinationNodeId ?: "").toByteArray(StandardCharsets.UTF_8)
        val id = e.messageId.toByteArray(StandardCharsets.UTF_8)
        require(src.size <= 65535 && dst.size <= 65535 && id.size <= 65535)
        val out = ByteBuffer.allocate(32 + src.size + dst.size + id.size + e.payload.size).order(ByteOrder.BIG_ENDIAN)
        out.put(0x47.toByte()).put(0x4e.toByte()).put(e.version.toByte()).put(e.flags.toByte())
        out.put(e.hopCount.toByte()).put(e.maxHops.toByte())
        out.putLong(e.createdAtMs).putLong(e.expiresAtMs)
        out.putShort(src.size.toShort()).put(src)
        out.putShort(dst.size.toShort()).put(dst)
        out.putShort(id.size.toShort()).put(id)
        out.putInt(e.payload.size).put(e.payload)
        return out.array()
    }

    fun decode(bytes: ByteArray): Envelope {
        require(bytes.size >= 32) { "Packet too short" }
        val b = ByteBuffer.wrap(bytes).order(ByteOrder.BIG_ENDIAN)
        require(b.get().toInt() and 0xff == 0x47 && b.get().toInt() and 0xff == 0x4e) { "Invalid GhostNet magic" }
        val version = b.get().toInt() and 0xff
        require(version == 1) { "Unsupported protocol version $version" }
        val flags = b.get().toInt() and 0xff
        val hop = b.get().toInt() and 0xff
        val maxHops = b.get().toInt() and 0xff
        val created = b.long
        val expires = b.long
        fun readString(): String {
            require(b.remaining() >= 2) { "Truncated string length" }
            val len = b.short.toInt() and 0xffff
            require(b.remaining() >= len) { "Truncated string" }
            val data = ByteArray(len); b.get(data)
            return String(data, StandardCharsets.UTF_8)
        }
        val src = readString()
        val dstRaw = readString()
        val id = readString()
        require(b.remaining() >= 4) { "Missing payload length" }
        val len = b.int
        require(len >= 0 && len <= 48 * 1024 && b.remaining() >= len) { "Invalid/truncated payload" }
        val payload = ByteArray(len); b.get(payload)
        require(expires > created && hop < maxHops) { "Invalid envelope timing/hops" }
        return Envelope(id, src, dstRaw.ifEmpty { null }, created, expires, hop, maxHops, payload, flags, version)
    }

    fun fragment(messageId: String, packet: ByteArray, mtu: Int = 20): List<ByteArray> {
        require(mtu > FRAG_HEADER)
        val chunkSize = mtu - FRAG_HEADER
        val total = (packet.size + chunkSize - 1) / chunkSize
        require(total in 1..255) { "Message needs too many BLE fragments ($total)" }
        var transfer = 0x811c9dc5.toInt()
        messageId.toByteArray(StandardCharsets.UTF_8).forEach { transfer = (transfer xor (it.toInt() and 0xff)) * 0x01000193 }
        return (0 until total).map { index ->
            val start = index * chunkSize
            val chunk = packet.copyOfRange(start, minOf(start + chunkSize, packet.size))
            ByteBuffer.allocate(FRAG_HEADER + chunk.size).order(ByteOrder.BIG_ENDIAN).apply {
                put(FRAG_MAGIC_1.toByte()); put(FRAG_MAGIC_2.toByte()); put(FRAG_VERSION.toByte())
                put(index.toByte()); put(total.toByte()); putInt(transfer); put(crc8(chunk).toByte()); put(chunk)
            }.array()
        }
    }

    class Reassembler {
        private data class Session(val total: Int, val parts: Array<ByteArray?>, var count: Int = 0, var bytes: Int = 0, val started: Long = System.currentTimeMillis())
        private val sessions = mutableMapOf<Long, Session>()
        @Synchronized fun accept(frame: ByteArray): ByteArray? {
            if (frame.size < FRAG_HEADER || frame[0].toInt() and 0xff != FRAG_MAGIC_1 || frame[1].toInt() and 0xff != FRAG_MAGIC_2) return frame
            if (frame[2].toInt() and 0xff != FRAG_VERSION) return null
            val b = ByteBuffer.wrap(frame).order(ByteOrder.BIG_ENDIAN)
            b.position(3)
            val index = b.get().toInt() and 0xff
            val total = b.get().toInt() and 0xff
            val transfer = b.int.toLong() and 0xffffffffL
            val crc = b.get().toInt() and 0xff
            val payload = frame.copyOfRange(FRAG_HEADER, frame.size)
            if (total < 2 || index >= total || crc8(payload) != crc) return null
            val now = System.currentTimeMillis()
            sessions.entries.removeAll { now - it.value.started > 30_000 }
            val s = sessions.getOrPut(transfer) { Session(total, arrayOfNulls(total)) }
            if (s.total != total || s.parts[index] != null || sessions.size > 32) return null
            s.parts[index] = payload; s.count++; s.bytes += payload.size
            if (s.count != total) return null
            val out = ByteArrayOutputStream(s.bytes)
            s.parts.forEach { out.write(it ?: return null) }
            sessions.remove(transfer)
            return out.toByteArray()
        }
    }

    private fun crc8(data: ByteArray): Int {
        var crc = 0
        data.forEach { value ->
            crc = crc xor (value.toInt() and 0xff)
            repeat(8) { crc = if (crc and 0x80 != 0) ((crc shl 1) xor 0x07) and 0xff else (crc shl 1) and 0xff }
        }
        return crc
    }
}
