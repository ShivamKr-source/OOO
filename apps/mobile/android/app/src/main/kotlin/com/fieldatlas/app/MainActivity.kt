package com.fieldatlas.app

import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    private val capture by lazy { LocationCapture.get(this) }
    internal var captureCanStart = false
        private set
    private var afterResume: (() -> Unit)? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "field_atlas/capture")
            .setMethodCallHandler { call, result ->
                if (call.method !in captureMethods) {
                    result.notImplemented()
                    return@setMethodCallHandler
                }
                try {
                    result.success(capture.command(call.method, call.arguments as? Map<*, *> ?: emptyMap<String, Any>(), this))
                } catch (_: IllegalArgumentException) {
                    result.error("invalid_arguments", "The capture command or walk lease is invalid.", null)
                } catch (_: Exception) {
                    result.error("capture_unavailable", "Location capture is unavailable for this walk.", null)
                }
            }
    }

    internal fun runOnUiThreadAfterResume(action: () -> Unit) {
        if (captureCanStart) action() else afterResume = action
    }

    override fun onResume() {
        super.onResume()
        captureCanStart = true
        val action = afterResume
        afterResume = null
        action?.invoke()
        capture.activityResumed()
    }

    override fun onPause() {
        captureCanStart = false
        super.onPause()
    }

    override fun onStop() {
        capture.activityStopped()
        super.onStop()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        capture.permissionResult(requestCode, this)
    }

    companion object {
        internal const val LOCATION_REQUEST_CODE = 6101
        internal const val NOTIFICATION_REQUEST_CODE = 6102
        private val captureMethods = setOf("start", "status", "pause", "end", "peek", "ack", "discard")
    }
}
