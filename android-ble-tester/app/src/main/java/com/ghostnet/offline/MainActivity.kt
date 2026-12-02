package com.ghostnet.offline

import android.Manifest
import android.app.Activity
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.content.ContextCompat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class MainActivity : Activity(), GhostNetBleService.UiListener {
    private lateinit var statusView: TextView
    private lateinit var peersView: TextView
    private lateinit var logView: TextView
    private lateinit var messageInput: EditText
    private var service: GhostNetBleService? = null
    private var bound = false
    private var pendingStart = false

    private val permissions: Array<String>
        get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            arrayOf(
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.BLUETOOTH_ADVERTISE
            )
        } else {
            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)
        }

    private val serviceConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val local = binder as? GhostNetBleService.LocalBinder ?: return
            service = local.service()
            bound = true
            service?.setUiListener(this@MainActivity)
            appendLog("Connected to GhostNet BLE service")
        }
        override fun onServiceDisconnected(name: ComponentName?) {
            service?.setUiListener(null)
            service = null
            bound = false
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        buildUi()
        appendLog("GhostNet Android node ready")
        appendLog("Node ID is generated and persisted on this device when mesh starts")
        if (hasPermissions()) updateStatus("Ready — tap Start offline mesh")
        else updateStatus("Bluetooth permissions required")
    }

    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 28, 24, 20)
        }
        statusView = TextView(this).apply { textSize = 17f; text = "Checking Bluetooth…"; setPadding(0, 0, 0, 12) }
        val start = Button(this).apply {
            text = "Start offline mesh"
            setOnClickListener { startMesh() }
        }
        val stop = Button(this).apply {
            text = "Stop mesh"
            setOnClickListener { service?.stopMesh() ?: stopService(Intent(this@MainActivity, GhostNetBleService::class.java)) }
        }
        messageInput = EditText(this).apply {
            hint = "Write an offline message"
            minLines = 2
            setText("Hello from GhostNet")
        }
        val send = Button(this).apply {
            text = "Broadcast message to mesh"
            setOnClickListener {
                val value = messageInput.text?.toString().orEmpty()
                if (service == null) appendLog("Start the mesh before sending")
                else service?.sendMessage(value)
            }
        }
        peersView = TextView(this).apply { text = "Peers: none"; textSize = 14f; setPadding(0, 12, 0, 8) }
        logView = TextView(this).apply { textSize = 13f; setTextIsSelectable(true) }
        val scroll = ScrollView(this).apply { addView(logView) }
        root.addView(statusView)
        root.addView(start)
        root.addView(stop)
        root.addView(messageInput)
        root.addView(send)
        root.addView(peersView)
        root.addView(TextView(this).apply { text = "Activity log"; textSize = 16f; setPadding(0, 12, 0, 8) })
        root.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)
    }

    private fun hasPermissions(): Boolean = permissions.all {
        ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED
    }

    private fun startMesh() {
        if (!hasPermissions()) {
            if (Build.VERSION.SDK_INT >= 23) requestPermissions(permissions, REQUEST_BLE_PERMISSIONS)
            else updateStatus("Bluetooth permissions unavailable")
            return
        }
        val adapter = (getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager).adapter
        if (adapter == null || !adapter.isEnabled) {
            updateStatus("Turn Bluetooth on first")
            return
        }
        pendingStart = true
        val intent = Intent(this, GhostNetBleService::class.java).apply { action = GhostNetBleService.ACTION_START }
        try {
            ContextCompat.startForegroundService(this, intent)
            if (!bound) bindService(Intent(this, GhostNetBleService::class.java), serviceConnection, Context.BIND_AUTO_CREATE)
            updateStatus("Starting BLE mesh…")
        } catch (e: Exception) {
            pendingStart = false
            appendLog("Could not start BLE service: ${e.message}")
            updateStatus("Could not start BLE service")
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_BLE_PERMISSIONS && hasPermissions()) {
            appendLog("Bluetooth permissions granted")
            startMesh()
        } else if (requestCode == REQUEST_BLE_PERMISSIONS) {
            updateStatus("Bluetooth permissions denied")
            appendLog("Grant nearby-device permissions to use offline BLE")
        }
    }

    override fun onStart() {
        super.onStart()
        // Reattach to an already-running service after returning to the activity.
        if (!bound) {
            try {
                bound = bindService(Intent(this, GhostNetBleService::class.java), serviceConnection, Context.BIND_AUTO_CREATE)
            } catch (_: Exception) { bound = false }
        }
    }

    override fun onStop() {
        if (bound) {
            service?.setUiListener(null)
            unbindService(serviceConnection)
            bound = false
            service = null
        }
        super.onStop()
    }

    override fun onStatus(value: String) { runOnUiThread { statusView.text = value } }
    override fun onLog(value: String) { runOnUiThread { appendLog(value) } }
    override fun onPeers(peers: List<String>) {
        runOnUiThread { peersView.text = if (peers.isEmpty()) "Peers: none discovered/connected" else "Peers (${peers.size}):\n" + peers.joinToString("\n") }
    }
    override fun onMessage(source: String, text: String) {
        runOnUiThread { appendLog("MESSAGE from $source: $text") }
    }

    private fun updateStatus(value: String) { statusView.text = value }
    private fun appendLog(value: String) {
        val time = SimpleDateFormat("HH:mm:ss", Locale.US).format(Date())
        logView.append("$time  $value\n")
    }

    companion object { private const val REQUEST_BLE_PERMISSIONS = 40 }
}
