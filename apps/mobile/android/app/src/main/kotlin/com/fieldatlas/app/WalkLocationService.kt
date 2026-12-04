package com.fieldatlas.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.Looper
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationAvailability
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority

internal class WalkLocationService : Service() {
    private val capture by lazy { LocationCapture.get(this) }
    private var client: FusedLocationProviderClient? = null
    private var recordingSession: String? = null
    private var updates: LocationCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val session = intent?.getStringExtra(SESSION)
        if (intent?.action == END) {
            capture.notificationEnd(session)
            if (recordingSession == null) stopSelf(startId)
            return START_NOT_STICKY
        }

        if (intent?.action != START || session == null || !capture.attach(this, session)) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (recordingSession == session) return START_NOT_STICKY

        try {
            val notice = notification(session)
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else {
                startForeground(NOTIFICATION_ID, notice)
            }
            if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                capture.permissionLost()
                return START_NOT_STICKY
            }
            val provider = LocationServices.getFusedLocationProviderClient(this)
            val request = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 5_000)
                .setMinUpdateIntervalMillis(5_000)
                .setMaxUpdateAgeMillis(0)
                .setDurationMillis(capture.remainingLeaseMs())
                .build()
            val callback = object : LocationCallback() {
                override fun onLocationResult(result: LocationResult) {
                    if (updates === this) result.locations.forEach(capture::append)
                }

                override fun onLocationAvailability(availability: LocationAvailability) {
                    if (updates === this && !availability.isLocationAvailable) capture.signalUnavailable()
                }
            }
            recordingSession = session
            client = provider
            updates = callback
            provider.requestLocationUpdates(request, callback, Looper.getMainLooper())
                .addOnFailureListener {
                    if (updates !== callback) return@addOnFailureListener
                    if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                        capture.permissionLost()
                    } else {
                        capture.interrupted(this)
                    }
                }
        } catch (_: SecurityException) {
            if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                capture.permissionLost()
            } else {
                capture.interrupted(this)
            }
        } catch (_: IllegalStateException) {
            capture.interrupted(this)
        }
        return START_NOT_STICKY
    }

    private fun notification(session: String): Notification {
        val channel = NotificationChannel(CHANNEL, "Active walks", NotificationManager.IMPORTANCE_LOW)
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val end = PendingIntent.getService(
            this, 0,
            Intent(this, WalkLocationService::class.java).setAction(END).putExtra(SESSION, session),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_CANCEL_CURRENT,
        )
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("Field Atlas walk in progress")
            .setContentText("Location recording is active.")
            .setCategory(Notification.CATEGORY_SERVICE)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "End walk", end).build())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
    }

    fun stopCapture() {
        removeUpdates()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun removeUpdates() {
        updates?.let { client?.removeLocationUpdates(it) }
        updates = null
        client = null
        recordingSession = null
    }

    override fun onDestroy() {
        removeUpdates()
        capture.interrupted(this)
        super.onDestroy()
    }

    companion object {
        const val START = "com.fieldatlas.app.capture.START"
        const val SESSION = "sessionId"
        private const val END = "com.fieldatlas.app.capture.END"
        private const val CHANNEL = "active_walks"
        private const val NOTIFICATION_ID = 6101
    }
}
