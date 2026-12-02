package com.ghostnet.offline

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Lifecycle shell for a user-visible BLE foreground service.
 * GATT advertising/scanning and connection management are intentionally delegated to
 * a project-specific controller, because the existing app's SDK level and BLE code
 * were not available to inspect in this session.
 */
class GhostNetBleService : Service() {
    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!hasRequiredBlePermissions()) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        startForeground(NOTIFICATION_ID, buildNotification())
        // TODO(merge): start the app's BLE GATT server, advertiser, scanner and peer controller.
        // Bind controller lifecycle to this service; stop scanning/advertising in onDestroy.
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        // TODO(merge): close GATT server, disconnect GATT clients, stop scanner and advertiser.
        super.onDestroy()
    }

    private fun hasRequiredBlePermissions(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        val scan = ContextCompat.checkSelfPermission(this, android.Manifest.permission.BLUETOOTH_SCAN)
        val connect = ContextCompat.checkSelfPermission(this, android.Manifest.permission.BLUETOOTH_CONNECT)
        val advertise = ContextCompat.checkSelfPermission(this, android.Manifest.permission.BLUETOOTH_ADVERTISE)
        return scan == PackageManager.PERMISSION_GRANTED &&
            connect == PackageManager.PERMISSION_GRANTED &&
            advertise == PackageManager.PERMISSION_GRANTED
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "GhostNet offline communication",
                NotificationManager.IMPORTANCE_LOW
            )
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("GhostNet is active")
            .setContentText("Nearby-device communication service")
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setOngoing(true)
            .build()

    companion object {
        const val CHANNEL_ID = "ghostnet_ble"
        const val NOTIFICATION_ID = 1101
    }
}
