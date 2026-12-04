package com.fieldatlas.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.time.Instant
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class WalkBinding(
    val accountId: String,
    val sessionId: String,
    val deviceId: String,
    val consentEpoch: Int,
    val startedAt: Instant,
    val expiresAt: Instant,
    val screenOff: Boolean,
) {
    fun matchesScope(arguments: Map<*, *>): Boolean =
        accountId == arguments["accountId"] && sessionId == arguments["sessionId"]

    fun json() = JSONObject()
        .put("accountId", accountId)
        .put("sessionId", sessionId)
        .put("deviceId", deviceId)
        .put("consentEpoch", consentEpoch)
        .put("serverStartedAt", startedAt.toString())
        .put("captureExpiresAt", expiresAt.toString())
        .put("screenOff", screenOff)

    companion object {
        private const val MAX_LEASE_SECONDS = 7_260L

        fun from(arguments: Map<*, *>): WalkBinding {
            val accountId = arguments["accountId"] as? String
            val sessionId = arguments["sessionId"] as? String
            val deviceId = arguments["deviceId"] as? String
            val epoch = arguments["consentEpoch"] as? Int
            val screenOff = arguments["screenOff"] as? Boolean
            require(!accountId.isNullOrEmpty() && !sessionId.isNullOrEmpty()
                && !deviceId.isNullOrEmpty() && epoch != null && epoch >= 0 && screenOff != null)
            val startedAt = Instant.parse(arguments["serverStartedAt"] as? String ?: error("Missing lease start"))
            val expiresAt = Instant.parse(arguments["captureExpiresAt"] as? String ?: error("Missing lease expiry"))
            require(expiresAt.isAfter(Instant.now()) && expiresAt.isAfter(startedAt)
                && !expiresAt.isAfter(startedAt.plusSeconds(MAX_LEASE_SECONDS)))
            return WalkBinding(accountId, sessionId, deviceId, epoch, startedAt, expiresAt, screenOff)
        }

        fun from(json: JSONObject) = WalkBinding(
            json.getString("accountId"), json.getString("sessionId"), json.getString("deviceId"),
            json.getInt("consentEpoch"), Instant.parse(json.getString("serverStartedAt")),
            Instant.parse(json.getString("captureExpiresAt")), json.getBoolean("screenOff"),
        )
    }
}

internal enum class CaptureState {
    requestingPermission, findingFix, recording, weakSignal, paused, ended,
    permissionDenied, precisionRequired, permissionRevoked, interrupted, expired, queueFull, storageError;

    val captures: Boolean
        get() = this == findingFix || this == recording || this == weakSignal
}

internal data class CapturedFix(
    val seq: Int,
    val capturedAt: Instant,
    val elapsedMs: Long,
    val lat: Double,
    val lng: Double,
    val horizontalAccuracyM: Double,
    val segment: Int,
    val mocked: Boolean,
) {
    fun payload(): Map<String, Any> = mapOf(
        "seq" to seq, "capturedAt" to capturedAt.toString(), "elapsedMs" to elapsedMs,
        "lat" to lat, "lng" to lng, "horizontalAccuracyM" to horizontalAccuracyM,
        "source" to "native", "segment" to segment, "mocked" to mocked,
    )

    companion object {
        fun from(json: JSONObject) = CapturedFix(
            json.getInt("seq"), Instant.parse(json.getString("capturedAt")), json.getLong("elapsedMs"),
            json.getDouble("lat"), json.getDouble("lng"), json.getDouble("horizontalAccuracyM"),
            json.getInt("segment"), json.getBoolean("mocked"),
        )
    }
}

internal data class CaptureJournal(
    val binding: WalkBinding,
    val state: CaptureState = CaptureState.requestingPermission,
    val segment: Int = 0,
    val lastSequence: Int = 0,
    val fixes: List<CapturedFix> = emptyList(),
) {
    fun json() = JSONObject()
        .put("binding", binding.json())
        .put("state", state.name)
        .put("segment", segment)
        .put("lastSequence", lastSequence)
        .put("fixes", JSONArray(fixes.map { JSONObject(it.payload()) }))

    companion object {
        fun from(json: JSONObject): CaptureJournal {
            val fixes = json.getJSONArray("fixes")
            return CaptureJournal(
                WalkBinding.from(json.getJSONObject("binding")),
                CaptureState.valueOf(json.getString("state")),
                json.getInt("segment"), json.getInt("lastSequence"),
                List(fixes.length()) { CapturedFix.from(fixes.getJSONObject(it)) },
            )
        }
    }
}

internal class CaptureStorage(context: Context) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "field-atlas-location-v1"))
    private val alias = "field-atlas-location-v1"
    private val transform = "AES/GCM/NoPadding"
    private val ivSize = 12

    private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun key(create: Boolean): SecretKey {
        val store = keyStore()
        val saved = store.getKey(alias, null) as? SecretKey
        if (saved != null) return saved
        check(create)
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    fun load(): CaptureJournal? {
        val data = try {
            file.readFully()
        } catch (_: java.io.FileNotFoundException) {
            return null
        }
        check(data.size > ivSize)
        val cipher = Cipher.getInstance(transform)
        cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, data, 0, ivSize))
        val plaintext = cipher.doFinal(data, ivSize, data.size - ivSize)
        return CaptureJournal.from(JSONObject(plaintext.toString(Charsets.UTF_8)))
    }

    fun save(journal: CaptureJournal) {
        val cipher = Cipher.getInstance(transform)
        cipher.init(Cipher.ENCRYPT_MODE, key(true))
        val iv = cipher.iv
        check(iv.size == ivSize)
        val encrypted = cipher.doFinal(journal.json().toString().toByteArray(Charsets.UTF_8))
        val stream = file.startWrite()
        try {
            stream.write(iv)
            stream.write(encrypted)
            file.finishWrite(stream)
        } catch (exception: Exception) {
            file.failWrite(stream)
            throw exception
        }
    }

    fun discard() {
        // Erase the key first so a residual backup or interrupted file is unusable.
        keyStore().deleteEntry(alias)
        file.delete()
    }
}
