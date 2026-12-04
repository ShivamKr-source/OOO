package com.fieldatlas.app

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Location
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.time.Instant

/** All calls, callbacks and durable mutations are serialized on the main thread. */
internal class LocationCapture private constructor(private val context: Context) {
    private val storage = CaptureStorage(context)
    private var loaded = false
    private var journal: CaptureJournal? = null
    private var leaseStartElapsedMs: Long? = null
    private var leaseEndElapsedMs: Long? = null
    private var lastFixElapsedMs: Long? = null
    private var service: WalkLocationService? = null
    private val handler = Handler(Looper.getMainLooper())
    private val expiry = Runnable { runCatching { checkDeadlines() } }

    private fun has(permission: String) =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun write(next: CaptureJournal) {
        try {
            storage.save(next)
            journal = next
        } catch (failure: Exception) {
            stopSensors()
            journal = journal?.copy(state = CaptureState.storageError)
            throw IllegalStateException("Capture journal unavailable", failure)
        }
    }

    private fun restore() {
        if (loaded) return
        journal = storage.load()
        val previous = journal
        if (previous != null && (previous.state.captures || previous.state == CaptureState.requestingPermission)) {
            // System relaunch, reboot and force-stop require a new explicit walk.
            val revoked = previous.state.captures && !has(Manifest.permission.ACCESS_FINE_LOCATION)
            if (revoked) {
                write(previous.copy(state = CaptureState.permissionRevoked, fixes = emptyList()))
            } else {
                write(previous.copy(state = CaptureState.interrupted))
            }
        }
        loaded = true
    }

    private fun status() = mapOf(
        "state" to (journal?.state?.name ?: "idle"),
        "pending" to (journal?.fixes?.size ?: 0),
        "lastSequence" to (journal?.lastSequence ?: 0),
        "screenOff" to (journal?.binding?.screenOff ?: false),
    )

    private fun stopSensors() {
        handler.removeCallbacks(expiry)
        val active = service
        service = null
        active?.stopCapture()
        context.stopService(Intent(context, WalkLocationService::class.java))
    }

    private fun stop(state: CaptureState, discardFixes: Boolean = false) {
        stopSensors()
        val previous = journal ?: return
        write(previous.copy(state = state, fixes = if (discardFixes) emptyList() else previous.fixes))
    }

    private fun checkDeadlines() {
        val entry = journal ?: return
        val now = Instant.now()
        val oldest = entry.fixes.firstOrNull()
        if (oldest != null && !now.isBefore(oldest.capturedAt.plusSeconds(RETENTION_SECONDS))) {
            // Dropping an unacknowledged fix terminates this queue. Never submit a gap.
            stop(CaptureState.expired, discardFixes = true)
            return
        }
        val monotonicExpiry = leaseEndElapsedMs
        if ((!now.isBefore(entry.binding.expiresAt)
                || (monotonicExpiry != null && SystemClock.elapsedRealtime() >= monotonicExpiry))
            && (entry.state.captures || entry.state == CaptureState.requestingPermission)) {
            stop(CaptureState.expired)
        }
    }

    fun activityResumed() {
        runCatching {
            restore()
            checkDeadlines()
            verifyPermission()
        }
    }

    fun activityStopped() {
        if (journal?.binding?.screenOff == false && journal?.state?.captures == true) {
            runCatching { stop(CaptureState.paused) }
        }
    }

    fun command(name: String, arguments: Map<*, *>, activity: MainActivity): Any? {
        if (name == "discard" && arguments["accountId"] == null && arguments["sessionId"] == null) {
            discard()
            return status()
        }
        restore()
        checkDeadlines()
        if (name == "start") return start(WalkBinding.from(arguments), activity)
        require(arguments["accountId"] is String && arguments["sessionId"] is String)

        if (journal?.binding?.matchesScope(arguments) != true) {
            return when (name) {
                "status", "discard" -> mapOf("state" to "idle", "pending" to 0, "lastSequence" to 0, "screenOff" to false)
                "peek" -> emptyList<Map<String, Any>>()
                else -> error("Walk scope unavailable")
            }
        }

        when (name) {
            "status" -> verifyPermission()
            "pause" -> stop(CaptureState.paused)
            "end" -> stop(CaptureState.ended)
            "peek" -> {
                verifyPermission()
                val limit = (arguments["limit"] as? Int ?: 100).coerceIn(1, 100)
                return journal?.fixes?.take(limit)?.map { it.payload() } ?: emptyList<Map<String, Any>>()
            }
            "ack" -> {
                val watermark = arguments["watermark"] as? Int ?: error("Missing watermark")
                val previous = checkNotNull(journal)
                require(watermark in 0..previous.lastSequence)
                write(previous.copy(fixes = previous.fixes.filter { it.seq > watermark }))
            }
            "discard" -> discard()
            else -> error("Unsupported capture command")
        }
        return status()
    }

    private fun discard() {
        stopSensors()
        storage.discard()
        journal = null
        loaded = true
    }

    private fun start(binding: WalkBinding, activity: MainActivity): Map<String, Any> {
        check(activity.captureCanStart) { "Open Field Atlas to start a walk" }
        val previous = journal
        if (previous?.binding == binding) {
            if (previous.state.captures || previous.state == CaptureState.requestingPermission) return status()
            check(previous.state == CaptureState.paused && leaseStartElapsedMs != null)
            write(previous.copy(state = CaptureState.requestingPermission, segment = previous.segment + 1))
        } else {
            check(previous == null || (!previous.state.captures
                && previous.state != CaptureState.requestingPermission && previous.fixes.isEmpty())) {
                "Finish syncing the previous walk before starting"
            }
            val wallMs = System.currentTimeMillis()
            val monotonicMs = SystemClock.elapsedRealtime()
            leaseStartElapsedMs = monotonicMs - (wallMs - binding.startedAt.toEpochMilli())
            leaseEndElapsedMs = monotonicMs + (binding.expiresAt.toEpochMilli() - wallMs)
            write(CaptureJournal(binding))
        }
        lastFixElapsedMs = null
        handler.removeCallbacks(expiry)
        val remainingMs = checkNotNull(leaseEndElapsedMs) - SystemClock.elapsedRealtime()
        handler.postDelayed(expiry, remainingMs.coerceAtLeast(0))
        if (!has(Manifest.permission.ACCESS_FINE_LOCATION)) {
            activity.requestPermissions(
                arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                MainActivity.LOCATION_REQUEST_CODE,
            )
        } else {
            afterLocationPermission(activity)
        }
        return status()
    }

    fun permissionResult(requestCode: Int, activity: MainActivity) {
        if (journal?.state != CaptureState.requestingPermission) return
        runCatching {
            when (requestCode) {
                MainActivity.LOCATION_REQUEST_CODE -> afterLocationPermission(activity)
                MainActivity.NOTIFICATION_REQUEST_CODE -> {
                    if (Build.VERSION.SDK_INT < 33 || has(Manifest.permission.POST_NOTIFICATIONS)) {
                        beginService(activity)
                    } else {
                        // A visible, user-stoppable foreground-only fallback remains available.
                        stop(CaptureState.permissionDenied)
                    }
                }
            }
        }
    }

    private fun afterLocationPermission(activity: MainActivity) {
        if (!has(Manifest.permission.ACCESS_FINE_LOCATION)) {
            stop(if (has(Manifest.permission.ACCESS_COARSE_LOCATION)) CaptureState.precisionRequired
                else CaptureState.permissionDenied)
            return
        }
        if (journal?.binding?.screenOff == true && Build.VERSION.SDK_INT >= 33
            && !has(Manifest.permission.POST_NOTIFICATIONS)) {
            activity.requestPermissions(
                arrayOf(Manifest.permission.POST_NOTIFICATIONS), MainActivity.NOTIFICATION_REQUEST_CODE,
            )
            return
        }
        beginService(activity)
    }

    private fun beginService(activity: MainActivity) {
        val entry = journal ?: return
        if (!activity.captureCanStart) {
            // Permission result may arrive just before onResume; start only in a visible activity.
            activity.runOnUiThreadAfterResume { beginService(activity) }
            return
        }
        checkDeadlines()
        if (journal?.state != CaptureState.requestingPermission) return
        try {
            write(entry.copy(state = CaptureState.findingFix))
            val start = Intent(context, WalkLocationService::class.java)
                .setAction(WalkLocationService.START)
                .putExtra(WalkLocationService.SESSION, entry.binding.sessionId)
            activity.startForegroundService(start)
        } catch (_: Exception) {
            runCatching { stop(CaptureState.interrupted) }
        }
    }

    private fun verifyPermission() {
        val entry = journal ?: return
        if (entry.state.captures || entry.fixes.isNotEmpty()) {
            if (!has(Manifest.permission.ACCESS_FINE_LOCATION)) {
                stop(CaptureState.permissionRevoked, discardFixes = true)
            } else if (entry.state.captures && entry.binding.screenOff && Build.VERSION.SDK_INT >= 33
                && !has(Manifest.permission.POST_NOTIFICATIONS)) {
                stop(CaptureState.interrupted)
            }
        }
    }

    fun attach(newService: WalkLocationService, session: String?): Boolean {
        restore()
        checkDeadlines()
        verifyPermission()
        val current = journal ?: return false
        if (!current.state.captures || current.binding.sessionId != session) return false
        service = newService
        return true
    }

    fun remainingLeaseMs(): Long =
        ((leaseEndElapsedMs ?: 0) - SystemClock.elapsedRealtime()).coerceAtLeast(1)

    fun interrupted(previousService: WalkLocationService) {
        if (service != previousService || journal?.state?.captures != true) return
        service = null
        runCatching { stop(CaptureState.interrupted) }
    }

    fun notificationEnd(session: String?) {
        if (journal?.binding?.sessionId == session && journal?.state?.captures == true) {
            runCatching { stop(CaptureState.ended) }
        }
    }

    fun permissionLost() {
        runCatching { stop(CaptureState.permissionRevoked, discardFixes = true) }
    }

    fun append(location: Location) {
        runCatching {
            checkDeadlines()
            verifyPermission()
            val entry = journal ?: return
            val start = leaseStartElapsedMs ?: return
            if (!entry.state.captures) return
            if (entry.fixes.size >= CAPACITY) {
                stop(CaptureState.queueFull)
                return
            }

            val now = SystemClock.elapsedRealtime()
            val fixElapsed = location.elapsedRealtimeNanos / 1_000_000
            val captureTime = Instant.ofEpochMilli(location.time)
            if (now - fixElapsed !in 0L..30_000L || fixElapsed < start
                || captureTime.isBefore(entry.binding.startedAt) || captureTime.isAfter(entry.binding.expiresAt)
                || !location.hasAccuracy() || !location.accuracy.isFinite() || location.accuracy < 0
                || location.latitude !in -90.0..90.0 || location.longitude !in -180.0..180.0) return

            val cadence = if (location.hasSpeed() && location.speed < 0.35f) 15_000 else 5_000
            val lastFix = lastFixElapsedMs
            if (lastFix != null && fixElapsed - lastFix < cadence) return
            @Suppress("DEPRECATION")
            val mocked = if (Build.VERSION.SDK_INT >= 31) location.isMock else location.isFromMockProvider
            val fix = CapturedFix(
                entry.lastSequence + 1, captureTime, fixElapsed - start, location.latitude,
                location.longitude, location.accuracy.toDouble(), entry.segment, mocked,
            )
            val fixes = entry.fixes + fix
            val state = when {
                fixes.size == CAPACITY -> CaptureState.queueFull
                location.accuracy <= 25 -> CaptureState.recording
                else -> CaptureState.weakSignal
            }
            if (state == CaptureState.queueFull) stopSensors()
            write(entry.copy(state = state, lastSequence = fix.seq, fixes = fixes))
            lastFixElapsedMs = fixElapsed
        }
    }

    fun signalUnavailable() {
        val entry = journal ?: return
        if (entry.state.captures && entry.state != CaptureState.weakSignal) {
            runCatching { write(entry.copy(state = CaptureState.weakSignal)) }
        }
    }

    companion object {
        private const val CAPACITY = 1_200
        private const val RETENTION_SECONDS = 24 * 60 * 60L

        private var shared: LocationCapture? = null

        fun get(context: Context): LocationCapture =
            shared ?: LocationCapture(context.applicationContext).also { shared = it }
    }
}
