package com.ghostnet.offline

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import java.nio.charset.StandardCharsets
import java.util.ArrayDeque
import java.util.LinkedHashMap
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * A dual-role BLE mesh node: every phone advertises a GATT server and scans/connects
 * to other GhostNet servers. Messages are flooded with message-ID deduplication and
 * bounded hop counts. BLE is a best-effort, short-range transport.
 */
@SuppressLint("MissingPermission")
class BleMeshController(
    context: Context,
    private val listener: Listener
) {
    interface Listener {
        fun onStatus(status: String)
        fun onLog(message: String)
        fun onPeersChanged(peers: List<String>)
        fun onMessage(source: String, text: String)
    }

    private val appContext = context.applicationContext
    private val handler = Handler(Looper.getMainLooper())
    private val manager = appContext.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager
    private val adapter: BluetoothAdapter? get() = manager.adapter
    private val serviceUuid = GhostNetBleContract.SERVICE_UUID
    private val characteristicUuid = GhostNetBleContract.CHARACTERISTIC_UUID
    private val cccdUuid = GhostNetBleContract.CLIENT_CONFIG_UUID
    private val nodeId = appContext.getSharedPreferences("ghostnet", Context.MODE_PRIVATE)
        .getString("node_id", null) ?: ("android-" + UUID.randomUUID().toString().take(12)).also {
            appContext.getSharedPreferences("ghostnet", Context.MODE_PRIVATE).edit().putString("node_id", it).apply()
        }

    private var gattServer: BluetoothGattServer? = null
    private var serverCharacteristic: BluetoothGattCharacteristic? = null
    private var advertiserStarted = false
    private var scanning = false
    private var started = false
    private val scanner: BluetoothLeScanner? get() = adapter?.bluetoothLeScanner

    private data class CentralPeer(
        val device: BluetoothDevice,
        val reassembler: GhostNetProtocol.Reassembler = GhostNetProtocol.Reassembler(),
        val notifyQueue: ArrayDeque<ByteArray> = ArrayDeque(),
        var notifying: Boolean = false,
        var subscribed: Boolean = false
    )
    private data class ClientPeer(
        val device: BluetoothDevice,
        var gatt: BluetoothGatt? = null,
        var characteristic: BluetoothGattCharacteristic? = null,
        var ready: Boolean = false,
        var writing: Boolean = false,
        val writeQueue: ArrayDeque<ByteArray> = ArrayDeque(),
        val reassembler: GhostNetProtocol.Reassembler = GhostNetProtocol.Reassembler()
    )

    private val centrals = ConcurrentHashMap<String, CentralPeer>()
    private val clients = ConcurrentHashMap<String, ClientPeer>()
    private val seenMessages = object : LinkedHashMap<String, Long>(256, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?): Boolean = size > 512
    }

    fun localNodeId(): String = nodeId

    fun start() {
        if (started) return
        if (!hasBlePermissions()) {
            listener.onStatus("Bluetooth permissions are missing")
            return
        }
        val bt = adapter
        if (bt == null || !bt.isEnabled) {
            listener.onStatus("Turn Bluetooth on first")
            return
        }
        if (bt.bluetoothLeAdvertiser == null || bt.bluetoothLeScanner == null) {
            listener.onStatus("This device does not support BLE advertising/scanning")
            return
        }
        started = true
        listener.onStatus("Starting BLE mesh…")
        startGattServer()
        startScanning()
        listener.onLog("GhostNet node ID: $nodeId")
    }

    fun stop() {
        started = false
        try { scanner?.stopScan(scanCallback) } catch (_: Exception) {}
        scanning = false
        try { if (advertiserStarted) adapter?.bluetoothLeAdvertiser?.stopAdvertising(advertiseCallback) } catch (_: Exception) {}
        advertiserStarted = false
        clients.values.toList().forEach { peer ->
            try { peer.gatt?.disconnect(); peer.gatt?.close() } catch (_: Exception) {}
        }
        clients.clear()
        centrals.clear()
        try { gattServer?.clearServices(); gattServer?.close() } catch (_: Exception) {}
        gattServer = null
        serverCharacteristic = null
        publishPeers()
        listener.onStatus("GhostNet stopped")
    }

    fun sendMessage(text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        val payload = trimmed.toByteArray(StandardCharsets.UTF_8)
        if (payload.size > 1800) {
            listener.onLog("Message too large for the current BLE fragmentation limit (1800 bytes)")
            return
        }
        val now = System.currentTimeMillis()
        val envelope = GhostNetProtocol.Envelope(
            messageId = "$nodeId-${UUID.randomUUID()}",
            sourceNodeId = nodeId,
            destinationNodeId = null,
            createdAtMs = now,
            expiresAtMs = now + 5 * 60_000L,
            hopCount = 0,
            maxHops = 5,
            payload = payload
        )
        val packet = GhostNetProtocol.encode(envelope)
        remember(envelope.messageId)
        listener.onMessage(nodeId, trimmed)
        listener.onLog("Sending message to nearby mesh peers…")
        deliver(packet, null)
    }

    private fun hasBlePermissions(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return appContext.checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        }
        return appContext.checkSelfPermission(android.Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED &&
            appContext.checkSelfPermission(android.Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED &&
            appContext.checkSelfPermission(android.Manifest.permission.BLUETOOTH_ADVERTISE) == PackageManager.PERMISSION_GRANTED
    }

    private fun startGattServer() {
        val service = BluetoothGattService(serviceUuid, BluetoothGattService.SERVICE_TYPE_PRIMARY)
        val characteristic = BluetoothGattCharacteristic(
            characteristicUuid,
            BluetoothGattCharacteristic.PROPERTY_WRITE or
                BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE or
                BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_WRITE
        )
        characteristic.addDescriptor(
            BluetoothGattDescriptor(
                cccdUuid,
                BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE
            )
        )
        service.addCharacteristic(characteristic)
        serverCharacteristic = characteristic
        gattServer = manager.openGattServer(appContext, serverCallback)
        if (gattServer?.addService(service) != true) {
            listener.onStatus("Could not register GhostNet GATT service")
        }
    }

    private fun startAdvertising() {
        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
            .setConnectable(true)
            .setTimeout(0)
            .build()
        // UUID-only primary packet avoids the 31-byte legacy advertising limit.
        val data = AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .addServiceUuid(ParcelUuid(serviceUuid))
            .build()
        try {
            adapter?.bluetoothLeAdvertiser?.startAdvertising(settings, data, advertiseCallback)
        } catch (e: Exception) {
            listener.onLog("Advertising error: ${e.message}")
            listener.onStatus("BLE advertising failed")
        }
    }

    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartSuccess(settingsInEffect: AdvertiseSettings) {
            advertiserStarted = true
            updateStatus()
            listener.onLog("Advertising GhostNet service ${serviceUuid}")
        }
        override fun onStartFailure(errorCode: Int) {
            advertiserStarted = false
            listener.onLog("Advertising failed: code $errorCode")
            listener.onStatus("Advertising failed ($errorCode)")
        }
    }

    private fun startScanning() {
        val filters = listOf(ScanFilter.Builder().setServiceUuid(ParcelUuid(serviceUuid)).build())
        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .setReportDelay(0)
            .build()
        try {
            scanner?.startScan(filters, settings, scanCallback)
            scanning = true
            updateStatus()
        } catch (e: Exception) {
            listener.onLog("Scan error: ${e.message}")
            listener.onStatus("BLE scanning failed")
        }
    }

    private val scanCallback = object : ScanCallback() {
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            val device = result.device ?: return
            val address = device.address ?: return
            if (!started || clients.containsKey(address) || clients.size >= GhostNetBleContract.MAX_PEERS) return
            if (centrals.containsKey(address)) return
            connectToPeer(device)
        }
        override fun onScanFailed(errorCode: Int) {
            listener.onLog("BLE scan failed: $errorCode")
            listener.onStatus("Scanning failed ($errorCode)")
        }
    }

    private fun connectToPeer(device: BluetoothDevice) {
        if (clients.containsKey(device.address) || clients.size >= GhostNetBleContract.MAX_PEERS) return
        val peer = ClientPeer(device)
        clients[device.address] = peer
        try {
            peer.gatt = if (Build.VERSION.SDK_INT >= 23) {
                device.connectGatt(appContext, false, clientCallback, BluetoothDevice.TRANSPORT_LE)
            } else {
                device.connectGatt(appContext, false, clientCallback)
            }
            listener.onLog("Connecting to nearby peer ${device.address}")
        } catch (e: Exception) {
            clients.remove(device.address)
            listener.onLog("Connection error ${device.address}: ${e.message}")
        }
    }

    private val serverCallback = object : BluetoothGattServerCallback() {
        override fun onServiceAdded(status: Int, service: BluetoothGattService) {
            if (service.uuid == serviceUuid && status == BluetoothGatt.GATT_SUCCESS) {
                listener.onLog("GATT server ready")
                startAdvertising()
            } else if (status != BluetoothGatt.GATT_SUCCESS) {
                listener.onLog("GATT service registration failed: $status")
            }
        }

        override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
            val address = device.address
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                centrals.putIfAbsent(address, CentralPeer(device))
                listener.onLog("Peer connected to this device: $address")
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                centrals.remove(address)
                listener.onLog("Peer disconnected from this device: $address")
            }
            publishPeers()
        }

        override fun onCharacteristicWriteRequest(
            device: BluetoothDevice,
            requestId: Int,
            characteristic: BluetoothGattCharacteristic,
            preparedWrite: Boolean,
            responseNeeded: Boolean,
            offset: Int,
            value: ByteArray
        ) {
            if (characteristic.uuid != characteristicUuid || offset != 0 || preparedWrite) {
                if (responseNeeded) gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_REQUEST_NOT_SUPPORTED, offset, null)
                return
            }
            if (responseNeeded) gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, value)
            val peer = centrals.getOrPut(device.address) { CentralPeer(device) }
            val packet = peer.reassembler.accept(value) ?: return
            processPacket(device.address, packet)
        }

        override fun onDescriptorWriteRequest(
            device: BluetoothDevice,
            requestId: Int,
            descriptor: BluetoothGattDescriptor,
            preparedWrite: Boolean,
            responseNeeded: Boolean,
            offset: Int,
            value: ByteArray
        ) {
            if (descriptor.uuid != cccdUuid || offset != 0 || preparedWrite) {
                if (responseNeeded) gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_REQUEST_NOT_SUPPORTED, offset, null)
                return
            }
            if (responseNeeded) gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, value)
            val peer = centrals.getOrPut(device.address) { CentralPeer(device) }
            peer.subscribed = value.contentEquals(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) ||
                value.contentEquals(BluetoothGattDescriptor.ENABLE_INDICATION_VALUE)
            publishPeers()
            if (peer.subscribed) pumpCentralQueue(peer)
        }

        override fun onNotificationSent(device: BluetoothDevice, status: Int) {
            val peer = centrals[device.address] ?: return
            peer.notifying = false
            if (status != BluetoothGatt.GATT_SUCCESS) listener.onLog("Notification to ${device.address} failed: $status")
            pumpCentralQueue(peer)
        }
    }

    private val clientCallback = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            val peer = clients[gatt.device.address] ?: run { gatt.close(); return }
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                listener.onLog("Connected to ${gatt.device.address}; discovering service")
                gatt.discoverServices()
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                listener.onLog("Connection to ${gatt.device.address} closed ($status)")
                clients.remove(gatt.device.address)
                try { gatt.close() } catch (_: Exception) {}
                publishPeers()
                if (started) handler.postDelayed({ if (!clients.containsKey(gatt.device.address)) connectToPeer(gatt.device) }, 3000)
            }
        }

        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            val peer = clients[gatt.device.address] ?: return
            if (status != BluetoothGatt.GATT_SUCCESS) {
                retryClient(gatt, "Service discovery failed: $status")
                return
            }
            val service = gatt.getService(serviceUuid)
            val characteristic = service?.getCharacteristic(characteristicUuid)
            if (characteristic == null) {
                retryClient(gatt, "GhostNet characteristic missing")
                return
            }
            peer.characteristic = characteristic
            val enabled = gatt.setCharacteristicNotification(characteristic, true)
            val cccd = characteristic.getDescriptor(cccdUuid)
            if (!enabled || cccd == null) {
                listener.onLog("Could not enable notifications on ${gatt.device.address}")
                return
            }
            val value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
            val accepted = if (Build.VERSION.SDK_INT >= 33) {
                gatt.writeDescriptor(cccd, value) == BluetoothStatusCodes.SUCCESS
            } else {
                @Suppress("DEPRECATION")
                cccd.value = value
                @Suppress("DEPRECATION")
                gatt.writeDescriptor(cccd)
            }
            if (!accepted) listener.onLog("CCCD write rejected by ${gatt.device.address}")
        }

        override fun onDescriptorWrite(gatt: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) {
            val peer = clients[gatt.device.address] ?: return
            if (descriptor.uuid == cccdUuid && status == BluetoothGatt.GATT_SUCCESS) {
                peer.ready = true
                listener.onLog("GhostNet link ready: ${gatt.device.address}")
                publishPeers()
                pumpClientQueue(peer)
            }
        }

        override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
            @Suppress("DEPRECATION")
            val value = characteristic.value ?: return
            handleClientFrame(gatt.device.address, value)
        }

        override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, value: ByteArray) {
            handleClientFrame(gatt.device.address, value)
        }

        override fun onCharacteristicWrite(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) {
            val peer = clients[gatt.device.address] ?: return
            peer.writing = false
            if (status != BluetoothGatt.GATT_SUCCESS) listener.onLog("Write to ${gatt.device.address} failed: $status")
            pumpClientQueue(peer)
        }
    }

    private fun retryClient(gatt: BluetoothGatt, reason: String) {
        val device = gatt.device
        listener.onLog("$reason on ${device.address}; retrying")
        clients.remove(device.address)
        try { gatt.disconnect(); gatt.close() } catch (_: Exception) {}
        if (started) handler.postDelayed({ if (!clients.containsKey(device.address)) connectToPeer(device) }, 3000)
        publishPeers()
    }

    private fun handleClientFrame(address: String, frame: ByteArray) {
        val peer = clients[address] ?: return
        val packet = peer.reassembler.accept(frame) ?: return
        processPacket(address, packet)
    }

    private fun processPacket(ingressAddress: String, packet: ByteArray) {
        try {
            val envelope = GhostNetProtocol.decode(packet)
            if (envelope.expiresAtMs <= System.currentTimeMillis()) return
            if (!remember(envelope.messageId)) return
            val text = String(envelope.payload, StandardCharsets.UTF_8)
            val isForThisNode = envelope.destinationNodeId == nodeId
            val isBroadcast = envelope.destinationNodeId == null
            if (isForThisNode || isBroadcast) listener.onMessage(envelope.sourceNodeId, text)
            listener.onLog("RX ${envelope.messageId} from ${envelope.sourceNodeId} via $ingressAddress")
            if (!isForThisNode && envelope.hopCount + 1 < envelope.maxHops) {
                val forwarded = envelope.copy(hopCount = envelope.hopCount + 1)
                deliver(GhostNetProtocol.encode(forwarded), ingressAddress)
            }
        } catch (e: Exception) {
            listener.onLog("Dropped invalid BLE packet from $ingressAddress: ${e.message}")
        }
    }

    @Synchronized
    private fun remember(messageId: String): Boolean {
        val now = System.currentTimeMillis()
        val iterator = seenMessages.entries.iterator()
        while (iterator.hasNext()) if (now - iterator.next().value > 10 * 60_000L) iterator.remove()
        if (seenMessages.containsKey(messageId)) return false
        seenMessages[messageId] = now
        return true
    }

    private fun deliver(packet: ByteArray, excludeAddress: String?) {
        val messageId = try { GhostNetProtocol.decode(packet).messageId } catch (_: Exception) { return }
        val frames = try { GhostNetProtocol.fragment(messageId, packet, GhostNetBleContract.DEFAULT_ATT_PAYLOAD_BYTES) }
        catch (e: Exception) { listener.onLog("Cannot fragment packet: ${e.message}"); return }

        clients.values.filter { it.ready && it.device.address != excludeAddress }.forEach { peer ->
            val queued = synchronized(peer.writeQueue) {
                if (peer.writeQueue.size + frames.size > MAX_PENDING_FRAMES) false
                else { frames.forEach { peer.writeQueue.add(it) }; true }
            }
            if (queued) pumpClientQueue(peer) else listener.onLog("Outgoing queue full for ${peer.device.address}; dropped message")
        }
        centrals.values.filter { it.subscribed && it.device.address != excludeAddress }.forEach { peer ->
            val queued = synchronized(peer.notifyQueue) {
                if (peer.notifyQueue.size + frames.size > MAX_PENDING_FRAMES) false
                else { frames.forEach { peer.notifyQueue.add(it) }; true }
            }
            if (queued) pumpCentralQueue(peer) else listener.onLog("Notification queue full for ${peer.device.address}; dropped message")
        }
        listener.onLog("Forwarded ${frames.size} BLE fragments to connected mesh links")
    }

    private fun pumpClientQueue(peer: ClientPeer) {
        if (!peer.ready || peer.writing) return
        val gatt = peer.gatt ?: return
        val characteristic = peer.characteristic ?: return
        val frame = synchronized(peer.writeQueue) { if (peer.writeQueue.isEmpty()) null else peer.writeQueue.removeFirst() } ?: return
        peer.writing = true
        val accepted = if (Build.VERSION.SDK_INT >= 33) {
            gatt.writeCharacteristic(characteristic, frame, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) == BluetoothStatusCodes.SUCCESS
        } else {
            @Suppress("DEPRECATION")
            characteristic.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
            @Suppress("DEPRECATION")
            characteristic.value = frame
            @Suppress("DEPRECATION")
            gatt.writeCharacteristic(characteristic)
        }
        if (!accepted) {
            peer.writing = false
            listener.onLog("GATT write rejected by ${peer.device.address}")
            handler.postDelayed({ pumpClientQueue(peer) }, 150)
        }
    }

    private fun pumpCentralQueue(peer: CentralPeer) {
        if (peer.notifying) return
        val frame = synchronized(peer.notifyQueue) { if (peer.notifyQueue.isEmpty()) null else peer.notifyQueue.removeFirst() } ?: return
        val server = gattServer ?: return
        val characteristic = serverCharacteristic ?: return
        peer.notifying = true
        val accepted = if (Build.VERSION.SDK_INT >= 33) {
            server.notifyCharacteristicChanged(peer.device, characteristic, false, frame) == BluetoothStatusCodes.SUCCESS
        } else {
            @Suppress("DEPRECATION")
            characteristic.value = frame
            @Suppress("DEPRECATION")
            server.notifyCharacteristicChanged(peer.device, characteristic, false)
        }
        if (!accepted) {
            peer.notifying = false
            listener.onLog("Notification rejected by ${peer.device.address}")
            handler.postDelayed({ pumpCentralQueue(peer) }, 150)
        }
    }

    private fun publishPeers() {
        val values = (clients.values.filter { it.ready }.map { "Central link: ${it.device.address}" } +
            centrals.values.map { "Peripheral link: ${it.device.address}" }).distinct()
        handler.post { listener.onPeersChanged(values) }
        updateStatus()
    }

    private fun updateStatus() {
        val clientCount = clients.values.count { it.ready }
        val centralCount = centrals.size
        val state = if (advertiserStarted && scanning) "ACTIVE" else "STARTING"
        handler.post { listener.onStatus("$state • $clientCount outgoing / $centralCount incoming BLE links") }
    }

    companion object {
        private const val MAX_PENDING_FRAMES = 2048
    }
}
