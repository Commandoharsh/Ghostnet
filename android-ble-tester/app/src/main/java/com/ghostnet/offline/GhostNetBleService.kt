package com.ghostnet.offline

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Binder
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

class GhostNetBleService : Service(), BleMeshController.Listener {
    inner class LocalBinder : Binder() {
        fun service(): GhostNetBleService = this@GhostNetBleService
    }

    interface UiListener {
        fun onStatus(value: String)
        fun onLog(value: String)
        fun onPeers(peers: List<String>)
        fun onMessage(source: String, text: String)
    }

    private val binder = LocalBinder()
    private var controller: BleMeshController? = null
    private var uiListener: UiListener? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (!hasRequiredPermissions()) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        startForeground(NOTIFICATION_ID, buildNotification())
        if (controller == null) {
            controller = BleMeshController(this, this)
            controller?.start()
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder = binder

    fun setUiListener(listener: UiListener?) {
        uiListener = listener
    }

    fun sendMessage(text: String) {
        controller?.sendMessage(text) ?: onLog("BLE mesh is not running")
    }

    fun stopMesh() {
        controller?.stop()
        controller = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onStatus(status: String) { uiListener?.onStatus(status) }
    override fun onLog(message: String) { uiListener?.onLog(message) }
    override fun onPeersChanged(peers: List<String>) { uiListener?.onPeers(peers) }
    override fun onMessage(source: String, text: String) { uiListener?.onMessage(source, text) }

    override fun onDestroy() {
        controller?.stop()
        controller = null
        uiListener = null
        super.onDestroy()
    }

    private fun hasRequiredPermissions(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ContextCompat.checkSelfPermission(this, android.Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED &&
                ContextCompat.checkSelfPermission(this, android.Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED &&
                ContextCompat.checkSelfPermission(this, android.Manifest.permission.BLUETOOTH_ADVERTISE) == PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(CHANNEL_ID, "GhostNet offline communication", NotificationManager.IMPORTANCE_LOW)
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("GhostNet is active")
            .setContentText("Discovering nearby devices and relaying offline messages")
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setOngoing(true)
            .build()

    companion object {
        const val ACTION_START = "com.ghostnet.offline.START_BLE_MESH"
        const val ACTION_STOP = "com.ghostnet.offline.STOP_BLE_MESH"
        const val CHANNEL_ID = "ghostnet_ble"
        const val NOTIFICATION_ID = 1101
    }
}
