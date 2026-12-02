package com.ghostnet.bletester

import android.Manifest
import android.app.Activity
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothServerSocket
import android.bluetooth.BluetoothGattService
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.ParcelUuid
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.EditText
import android.widget.Toast
import java.nio.charset.StandardCharsets
import java.util.UUID

class MainActivity : Activity() {
    private val serviceUuid = UUID.fromString(GhostNetProtocol.SERVICE_UUID)
    private val characteristicUuid = UUID.fromString(GhostNetProtocol.CHARACTERISTIC_UUID)
    private val cccdUuid = UUID.fromString(GhostNetProtocol.CCCD_UUID)
    private lateinit var status: TextView
    private lateinit var logView: TextView
    private lateinit var input: EditText
    private var gattServer: BluetoothGattServer? = null
    private var characteristic: BluetoothGattCharacteristic? = null
    private var advertiser = false
    private var subscribedDevice: BluetoothDevice? = null
    private val reassembler = GhostNetProtocol.Reassembler()
    private var nodeId = "android-${System.currentTimeMillis().toString(16)}"
    private val pendingPermissions = arrayOf(Manifest.permission.BLUETOOTH_ADVERTISE, Manifest.permission.BLUETOOTH_CONNECT)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        buildUi()
        log("GhostNet BLE Tester started. Node ID: $nodeId")
        if (Build.VERSION.SDK_INT >= 31 && !hasPermissions()) requestPermissions(pendingPermissions, 40)
        else updateStatus("Ready — tap Start advertising")
    }

    private fun buildUi() {
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(28, 32, 28, 24) }
        status = TextView(this).apply { textSize = 18f; text = "Checking Bluetooth…"; setPadding(0, 0, 0, 18) }
        val start = Button(this).apply { text = "Start BLE Advertising"; setOnClickListener { startBle() } }
        val stop = Button(this).apply { text = "Stop BLE"; setOnClickListener { stopBle() } }
        input = EditText(this).apply { hint = "Message to send"; setText("PONG_FROM_GHOSTNET_ANDROID") }
        val send = Button(this).apply { text = "Send GhostNet message"; setOnClickListener { sendMessage(input.text.toString()) } }
        val scroll = ScrollView(this)
        logView = TextView(this).apply { textSize = 13f; text = ""; setTextIsSelectable(true) }
        scroll.addView(logView)
        root.addView(status)
        root.addView(start)
        root.addView(stop)
        root.addView(input)
        root.addView(send)
        root.addView(TextView(this).apply { text = "Activity log"; textSize = 16f; setPadding(0, 18, 0, 8) })
        root.addView(scroll, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(root)
    }

    private fun hasPermissions(): Boolean = Build.VERSION.SDK_INT < 31 || pendingPermissions.all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 40 && grantResults.all { it == PackageManager.PERMISSION_GRANTED }) updateStatus("Permissions granted — tap Start advertising")
        else updateStatus("Bluetooth permissions required")
    }

    private fun startBle() {
        if (Build.VERSION.SDK_INT >= 31 && !hasPermissions()) {
            requestPermissions(pendingPermissions, 40); return
        }
        try {
            val manager = getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager
            val adapter = manager.adapter
            if (adapter == null || !adapter.isEnabled) { updateStatus("Turn Bluetooth on first"); return }
            if (!adapter.isMultipleAdvertisementSupported) { updateStatus("This phone does not support BLE advertising"); return }
            stopBle()
            val service = BluetoothGattService(serviceUuid, BluetoothGattService.SERVICE_TYPE_PRIMARY)
            val ch = BluetoothGattCharacteristic(
                characteristicUuid,
                BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE or BluetoothGattCharacteristic.PROPERTY_NOTIFY,
                BluetoothGattCharacteristic.PERMISSION_WRITE
            )
            val cccd = BluetoothGattDescriptor(cccdUuid, BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE)
            ch.addDescriptor(cccd)
            service.addCharacteristic(ch)
            characteristic = ch
            gattServer = manager.openGattServer(this, callback)
            if (gattServer?.addService(service) != true) { updateStatus("Could not register GATT service"); return }
            updateStatus("Registering GhostNet GATT service…")
        } catch (e: SecurityException) { log("Permission error: ${e.message}"); updateStatus("Bluetooth permission denied") }
        catch (e: Exception) { log("Start error: ${e.message}"); updateStatus("BLE start failed") }
    }

    private fun beginAdvertising() {
        try {
            val adapter = (getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager).adapter
            val settings = AdvertiseSettings.Builder()
                .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
                .setConnectable(true).setTimeout(0).build()
            // Include the local name because the Windows Noble driver filters for the "GhostNet" prefix.
            val data = AdvertiseData.Builder().setIncludeDeviceName(true).addServiceUuid(ParcelUuid(serviceUuid)).build()
            adapter.bluetoothLeAdvertiser?.startAdvertising(settings, data, advertiseCallback)
                ?: run { updateStatus("BLE advertiser unavailable"); return }
            advertiser = true
            updateStatus("Starting GhostNet advertising…")
        } catch (e: Exception) {
            log("Advertising setup error: ${e.message}")
            updateStatus("Advertising setup failed")
        }
    }

    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartSuccess(settingsInEffect: AdvertiseSettings) {
            runOnUiThread { updateStatus("ADVERTISING — GhostNet service active") ; log("Advertising service UUID ${GhostNetProtocol.SERVICE_UUID}") }
        }
        override fun onStartFailure(errorCode: Int) {
            runOnUiThread { updateStatus("Advertising failed: code $errorCode"); log("Advertising failure code $errorCode") }
        }
    }

    private val callback = object : BluetoothGattServerCallback() {
        override fun onServiceAdded(statusCode: Int, service: BluetoothGattService) {
            if (service.uuid == serviceUuid) {
                if (statusCode == BluetoothGatt.GATT_SUCCESS) runOnUiThread { beginAdvertising() }
                else runOnUiThread { updateStatus("GATT service registration failed: $statusCode"); log("GATT service registration failed") }
            }
        }

        override fun onConnectionStateChange(device: BluetoothDevice, statusCode: Int, newState: Int) {
            runOnUiThread {
                if (newState == BluetoothProfile.STATE_CONNECTED) { subscribedDevice = device; updateStatus("CONNECTED — ${device.address}"); log("Laptop connected") }
                else if (newState == BluetoothProfile.STATE_DISCONNECTED) { if (subscribedDevice == device) subscribedDevice = null; updateStatus(if (advertiser) "ADVERTISING — waiting for laptop" else "Disconnected"); log("Central disconnected") }
            }
        }

        override fun onCharacteristicWriteRequest(device: BluetoothDevice, requestId: Int, ch: BluetoothGattCharacteristic, preparedWrite: Boolean, responseNeeded: Boolean, offset: Int, value: ByteArray) {
            if (offset != 0) {
                if (responseNeeded) gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_INVALID_OFFSET, offset, null)
                return
            }
            if (responseNeeded) gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, value)
            val packet = reassembler.accept(value) ?: return
            try {
                val envelope = GhostNetProtocol.decode(packet)
                val text = String(envelope.payload, StandardCharsets.UTF_8)
                runOnUiThread { log("RX from ${envelope.sourceNodeId}: $text") }
                if (text == "PING_FROM_GHOSTNET_CLIENT") {
                    sendEnvelope(envelope.sourceNodeId, "PONG_FROM_GHOSTNET_ANDROID")
                }
            } catch (e: Exception) { runOnUiThread { log("Dropped invalid/incomplete packet: ${e.message}") } }
        }

        override fun onDescriptorWriteRequest(device: BluetoothDevice, requestId: Int, desc: BluetoothGattDescriptor, preparedWrite: Boolean, responseNeeded: Boolean, offset: Int, value: ByteArray) {
            if (desc.uuid == cccdUuid) {
                val enabled = value.contentEquals(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) ||
                    value.contentEquals(BluetoothGattDescriptor.ENABLE_INDICATION_VALUE)
                subscribedDevice = if (enabled) device else null
                if (responseNeeded) gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, value)
                runOnUiThread { log(if (enabled) "Central subscribed to notifications" else "Central unsubscribed from notifications") }
            } else if (responseNeeded) gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_REQUEST_NOT_SUPPORTED, 0, null)
        }
    }

    private fun sendMessage(text: String) {
        val peer = subscribedDevice
        if (peer == null) { log("Cannot send: laptop is not connected/subscribed"); return }
        sendEnvelope("laptop-node", text)
    }

    private fun sendEnvelope(destination: String, text: String) {
        val now = System.currentTimeMillis()
        val id = "android-${now}"
        val envelope = GhostNetProtocol.Envelope(
            messageId = id, sourceNodeId = nodeId, destinationNodeId = destination,
            createdAtMs = now, expiresAtMs = now + 60_000, hopCount = 0, maxHops = 4,
            payload = text.toByteArray(StandardCharsets.UTF_8)
        )
        try {
            val packet = GhostNetProtocol.encode(envelope)
            val frames = GhostNetProtocol.fragment(id, packet, 20)
            frames.forEachIndexed { index, frame ->
                val ch = characteristic ?: throw IllegalStateException("GATT characteristic unavailable")
                if (Build.VERSION.SDK_INT >= 33) {
                    val result = gattServer?.notifyCharacteristicChanged(subscribedDevice, ch, false, frame)
                    if (result != BluetoothGatt.GATT_SUCCESS) throw IllegalStateException("BLE notify failed: $result")
                } else {
                    @Suppress("DEPRECATION")
                    ch.value = frame
                    @Suppress("DEPRECATION")
                    val accepted = gattServer?.notifyCharacteristicChanged(subscribedDevice, ch, false) ?: false
                    if (!accepted) throw IllegalStateException("BLE notify rejected")
                }
                if (index < frames.lastIndex) Thread.sleep(8)
            }
            log("TX to $destination: $text (${frames.size} fragments)")
        } catch (e: Exception) { log("TX error: ${e.message}") }
    }

    private fun stopBle() {
        try {
            val adapter = (getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager).adapter
            if (advertiser) adapter.bluetoothLeAdvertiser?.stopAdvertising(advertiseCallback)
            advertiser = false
            gattServer?.close()
            gattServer = null
            characteristic = null
            subscribedDevice = null
            updateStatus("Stopped")
        } catch (e: Exception) { log("Stop error: ${e.message}") }
    }

    private fun updateStatus(value: String) { runOnUiThread { status.text = value } }
    private fun log(value: String) {
        runOnUiThread {
            logView.append("${java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.US).format(java.util.Date())}  $value\n")
        }
    }

    override fun onDestroy() { stopBle(); super.onDestroy() }
}
