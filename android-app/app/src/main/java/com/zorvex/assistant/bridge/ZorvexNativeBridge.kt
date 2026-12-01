package com.zorvex.assistant.bridge

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.webkit.JavascriptInterface
import androidx.core.content.ContextCompat
import com.zorvex.assistant.ai.GeminiBackendClient
import com.zorvex.assistant.ai.GeminiLiveWebSocketClient
import com.zorvex.assistant.device.DeviceControlManager
import com.zorvex.assistant.security.SecureConfigStore
import com.zorvex.assistant.service.FloatingOrbService
import com.zorvex.assistant.service.ZorvexForegroundService
import com.zorvex.assistant.service.ZorvexNotificationListenerService
import com.zorvex.assistant.voice.LiveAudioEngine
import com.zorvex.assistant.voice.SensorInterruptManager
import com.zorvex.assistant.voice.SpeechEngineManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import android.content.Intent

class ZorvexNativeBridge(
    private val context: Context,
    private val device: DeviceControlManager,
    private val speech: SpeechEngineManager,
    private val liveAudioEngine: LiveAudioEngine,
    private val liveClient: GeminiLiveWebSocketClient,
    private val sensorInterrupt: SensorInterruptManager,
    private val geminiClient: GeminiBackendClient,
    private val configStore: SecureConfigStore,
    private val scope: CoroutineScope,
    private val requestPermissionsForFeature: (Array<String>, () -> Unit) -> Unit,
    private val dispatchToWeb: (String) -> Unit
) {

    @JavascriptInterface
    fun isNativeAndroid(): Boolean = true

    @JavascriptInterface
    fun getGeminiKeyStatus(): String {
        val raw = configStore.getGeminiApiKey()
        return JSONObject().apply {
            put("configured", raw.isNotEmpty())
            put("validated", configStore.isGeminiKeyValidated())
            put("maskedKey", configStore.getMaskedGeminiApiKey())
            put("storage", "Android Keystore (AES-256-GCM)")
        }.toString()
    }

    @JavascriptInterface
    fun validateAndSaveGeminiKey(requestId: String, apiKey: String, saveOnSuccess: Boolean) {
        scope.launch(Dispatchers.Main) {
            val result = geminiClient.validateApiKey(apiKey)
            if (result.ok && saveOnSuccess) {
                configStore.setGeminiApiKey(apiKey, true)
            }
            val payload = JSONObject().apply {
                put("requestId", requestId)
                put("ok", result.ok)
                put("message", result.message)
                put("errorCode", result.errorCode ?: "")
                put("maskedKey", result.maskedKey)
            }
            val escaped = JSONObject.quote(payload.toString())
            dispatchToWeb("window.onAndroidKeyValidationResult && window.onAndroidKeyValidationResult($escaped);")
            pushStatusToWeb()
        }
    }

    @JavascriptInterface
    fun validateStoredGeminiKey(requestId: String) {
        scope.launch(Dispatchers.Main) {
            val stored = configStore.getGeminiApiKey()
            val result = geminiClient.validateApiKey(stored)
            configStore.setGeminiKeyValidated(result.ok)
            val payload = JSONObject().apply {
                put("requestId", requestId)
                put("ok", result.ok)
                put("message", result.message)
                put("errorCode", result.errorCode ?: "")
                put("maskedKey", configStore.getMaskedGeminiApiKey())
            }
            val escaped = JSONObject.quote(payload.toString())
            dispatchToWeb("window.onAndroidKeyValidationResult && window.onAndroidKeyValidationResult($escaped);")
            pushStatusToWeb()
        }
    }

    @JavascriptInterface
    fun removeGeminiKey(): String {
        liveClient.endSession(silent = true)
        configStore.removeGeminiApiKey()
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("message", "Gemini API key removed from Android Keystore.")
        }.toString()
    }

    @JavascriptInterface
    fun startLiveSession(): String {
        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
            requestPermissionsForFeature(arrayOf(Manifest.permission.RECORD_AUDIO)) {
                liveClient.startSession()
                pushStatusToWeb()
            }
            return JSONObject().apply {
                put("ok", false)
                put("needsPermission", "microphone")
                put("message", "Microphone permission requested to start Gemini Live.")
            }.toString()
        }
        liveClient.startSession()
        return JSONObject().apply {
            put("ok", true)
            put("message", "Starting Gemini Live session…")
        }.toString()
    }

    @JavascriptInterface
    fun endLiveSession() {
        liveClient.endSession()
    }

    @JavascriptInterface
    fun isLiveSessionActive(): Boolean = liveClient.isActive()

    @JavascriptInterface
    fun toggleTorch(turnOn: Boolean): String {
        val res = device.toggleTorch(turnOn)
        if (res.optString("needsPermission") == "camera") {
            requestPermissionsForFeature(arrayOf(Manifest.permission.CAMERA)) {
                val retry = device.toggleTorch(turnOn)
                val msg = JSONObject.quote(retry.optString("message"))
                dispatchToWeb("window.onAndroidFeatureMessage && window.onAndroidFeatureMessage($msg);")
                pushStatusToWeb()
            }
        }
        return res.toString()
    }

    @JavascriptInterface
    fun getBatteryInfo(): String = device.getBatteryInfo().toString()

    @JavascriptInterface
    fun adjustVolume(direction: String): String = device.adjustVolume(direction).toString()

    @JavascriptInterface
    fun mediaControl(action: String): String = device.controlMedia(action).toString()

    @JavascriptInterface
    fun openApp(appQuery: String): String = device.openInstalledApp(appQuery).toString()

    @JavascriptInterface
    fun setTimer(seconds: Int, label: String): String = device.setTimer(seconds, label).toString()

    @JavascriptInterface
    fun setAlarm(hour: Int, minute: Int, label: String): String = device.setAlarm(hour, minute, label).toString()

    @JavascriptInterface
    fun openDialer(phoneNumber: String): String = device.openDialer(phoneNumber).toString()

    @JavascriptInterface
    fun sendWhatsAppDraft(recipient: String, message: String): String =
        device.openWhatsAppDraft(recipient, message).toString()

    @JavascriptInterface
    fun startListening(lang: String) {
        if (configStore.isPhoneSpeechEnabled()) {
            startPhoneSpeechRecognition(lang)
        } else {
            startLiveSession()
        }
    }

    @JavascriptInterface
    fun stopListening() {
        if (speech.isListeningNow) {
            speech.stopListening()
        }
        if (liveClient.isActive()) {
            liveClient.endSession()
        }
    }

    @JavascriptInterface
    fun speakText(text: String, lang: String) {
        speech.speak(text, if (lang.isBlank()) "en-IN" else lang)
    }

    @JavascriptInterface
    fun stopSpeaking() {
        speech.stopSpeaking()
    }

    @JavascriptInterface
    fun askGeminiAsync(requestId: String, prompt: String, mode: String, screenSummary: String) {
        if (configStore.isLearningEnabled() && prompt.isNotBlank()) {
            if (Regex("[\\u0900-\\u097F]").containsMatchIn(prompt) ||
                Regex("\\b(kya|hai|hain|karo|baje|kitni|kaun|kaise)\\b", RegexOption.IGNORE_CASE).containsMatchIn(prompt)
            ) {
                configStore.recordLearnedPreference("Understands English + Hinglish responses")
            }
            if (mode.isNotBlank() && mode != "assistant") {
                configStore.recordLearnedPreference("Uses Gemini $mode mode")
            }
        }

        scope.launch(Dispatchers.Main) {
            val bat = device.getBatteryInfo().optString("statusText", "")
            val reply = geminiClient.askGemini(
                prompt = prompt,
                mode = mode.ifBlank { "assistant" },
                batteryLevel = bat,
                screenSummary = screenSummary
            )
            val payload = JSONObject().apply {
                put("requestId", requestId)
                put("ok", reply.ok)
                put("reply", reply.reply)
                put("language", reply.language)
                put("actionType", reply.actionType)
                put("actionTitle", reply.actionTitle)
                put("actionPayload", reply.actionPayload)
                put("errorCode", reply.errorCode ?: "")
            }
            val escaped = JSONObject.quote(payload.toString())
            dispatchToWeb("window.onAndroidGeminiResult && window.onAndroidGeminiResult($escaped);")
            pushStatusToWeb()
        }
    }

    @JavascriptInterface
    fun setBackendUrl(url: String): String {
        configStore.setBackendUrl(url)
        return JSONObject().apply {
            put("ok", true)
            put("message", "Secure Gemini backend URL updated.")
        }.toString()
    }

    @JavascriptInterface
    fun getBackendUrl(): String = configStore.getBackendUrl()

    @JavascriptInterface
    fun setTalkOverEnabled(enabled: Boolean): String {
        configStore.setTalkOverEnabled(enabled)
        liveAudioEngine.talkOverEnabled = enabled
        speech.talkOverEnabled = enabled
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("enabled", enabled)
            put(
                "message",
                if (enabled) "Talk over ZORVEX enabled — voice barge-in active during replies."
                else "Talk over ZORVEX disabled — mic pauses while ZORVEX speaks."
            )
        }.toString()
    }

    @JavascriptInterface
    fun setWaveInterruptEnabled(enabled: Boolean): String {
        val (ok, msg) = sensorInterrupt.setEnabled(enabled)
        configStore.setWaveInterruptEnabled(ok && enabled)
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", ok)
            put("available", sensorInterrupt.isAvailable())
            put("enabled", sensorInterrupt.isEnabled())
            put("message", msg)
        }.toString()
    }

    @JavascriptInterface
    fun setFloatingOrbEnabled(enabled: Boolean): String {
        return if (enabled) {
            if (!Settings.canDrawOverlays(context)) {
                device.openOverlaySettings()
                pushStatusToWeb()
                JSONObject().apply {
                    put("ok", false)
                    put("running", false)
                    put("needsPermission", "overlay")
                    put("message", "Grant 'Display over other apps' permission in Android Settings, then return.")
                }.toString()
            } else {
                context.startService(Intent(context, FloatingOrbService::class.java))
                pushStatusToWeb()
                JSONObject().apply {
                    put("ok", true)
                    put("running", true)
                    put("message", "Floating Orb enabled over all apps.")
                }.toString()
            }
        } else {
            context.stopService(Intent(context, FloatingOrbService::class.java))
            pushStatusToWeb()
            JSONObject().apply {
                put("ok", true)
                put("running", false)
                put("message", "Floating Orb disabled.")
            }.toString()
        }
    }

    @JavascriptInterface
    fun setMissedNotificationsEnabled(enabled: Boolean): String {
        if (!enabled) {
            pushStatusToWeb()
            return JSONObject().apply {
                put("ok", true)
                put("permitted", device.isNotificationListenerPermitted())
                put("connected", ZorvexNotificationListenerService.instance != null)
                put("message", "Missed notifications summary disabled.")
            }.toString()
        }

        val permitted = device.isNotificationListenerPermitted()
        if (!permitted) {
            device.openNotificationListenerSettings()
            pushStatusToWeb()
            return JSONObject().apply {
                put("ok", false)
                put("permitted", false)
                put("connected", false)
                put("needsPermission", "notificationListener")
                put("message", "Enable ZORVEX in Android Notification Access settings. Status updates automatically on return.")
            }.toString()
        }

        if (ZorvexNotificationListenerService.instance == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            runCatching {
                NotificationListenerService.requestRebind(
                    ComponentName(context, ZorvexNotificationListenerService::class.java)
                )
            }
        }
        val connected = ZorvexNotificationListenerService.instance != null
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("permitted", true)
            put("connected", connected)
            put(
                "message",
                if (connected) "Notification Listener active and connected."
                else "Notification Access granted — waiting for Android system service bind."
            )
        }.toString()
    }

    @JavascriptInterface
    fun getMissedNotificationsSummary(): String {
        return ZorvexNotificationListenerService.instance?.getRecentSummaryJson() ?: "[]"
    }

    @JavascriptInterface
    fun setWakeWordEnabled(enabled: Boolean): String {
        if (!enabled) {
            configStore.setWakeWordEnabled(false)
            ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_STOP_WAKE_WORD)
            pushStatusToWeb()
            return JSONObject().apply {
                put("ok", true)
                put("active", false)
                put("message", "Wake word stopped.")
            }.toString()
        }

        if (!speech.isAvailable()) {
            configStore.setWakeWordEnabled(false)
            pushStatusToWeb()
            return JSONObject().apply {
                put("ok", false)
                put("active", false)
                put("message", "Android Speech Recognition service is unavailable on this device for wake-word verification.")
            }.toString()
        }

        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
            val perms = buildMicAndNotifPermissions()
            requestPermissionsForFeature(perms) {
                configStore.setWakeWordEnabled(true)
                ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_START_WAKE_WORD)
                pushStatusToWeb()
            }
            return JSONObject().apply {
                put("ok", false)
                put("active", false)
                put("needsPermission", "microphone")
                put("message", "Microphone permission requested for foreground wake-word detection.")
            }.toString()
        }

        configStore.setWakeWordEnabled(true)
        ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_START_WAKE_WORD)
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("active", true)
            put(
                "message",
                "Wake word enabled (foreground mic active while screen is on; Android OS restricts screen-off 3P hotword)."
            )
        }.toString()
    }

    @JavascriptInterface
    fun setBackgroundRunning(enabled: Boolean): String {
        if (!enabled) {
            configStore.setBackgroundEnabled(false)
            configStore.setWakeWordEnabled(false)
            ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_STOP_SERVICE)
            pushStatusToWeb()
            return JSONObject().apply {
                put("ok", true)
                put("running", false)
                put("message", "ZORVEX background service stopped.")
            }.toString()
        }

        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
            val perms = buildMicAndNotifPermissions()
            requestPermissionsForFeature(perms) {
                configStore.setBackgroundEnabled(true)
                ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_START_BACKGROUND)
                pushStatusToWeb()
            }
            return JSONObject().apply {
                put("ok", false)
                put("running", false)
                put("needsPermission", "microphone")
                put("message", "Microphone permission is required for Android 14+ background assistant service.")
            }.toString()
        }

        configStore.setBackgroundEnabled(true)
        ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_START_BACKGROUND)
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("running", true)
            put("message", "ZorvexForegroundService running.")
        }.toString()
    }

    @JavascriptInterface
    fun setLocalCommandsEnabled(enabled: Boolean): String {
        configStore.setLocalCommandsEnabled(enabled)
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("enabled", enabled)
            put("message", if (enabled) "Local phone commands enabled." else "Local phone commands disabled.")
        }.toString()
    }

    @JavascriptInterface
    fun setPhoneSpeechServiceEnabled(enabled: Boolean): String {
        if (enabled && !speech.isAvailable()) {
            configStore.setPhoneSpeechEnabled(false)
            pushStatusToWeb()
            return JSONObject().apply {
                put("ok", false)
                put("available", false)
                put("enabled", false)
                put("message", "Android SpeechRecognizer service is not available on this device.")
            }.toString()
        }
        if (enabled && !hasPermission(Manifest.permission.RECORD_AUDIO)) {
            requestPermissionsForFeature(arrayOf(Manifest.permission.RECORD_AUDIO)) {
                configStore.setPhoneSpeechEnabled(true)
                pushStatusToWeb()
            }
            return JSONObject().apply {
                put("ok", false)
                put("available", speech.isAvailable())
                put("enabled", false)
                put("needsPermission", "microphone")
                put("message", "Microphone permission requested for Phone Speech Service.")
            }.toString()
        }
        configStore.setPhoneSpeechEnabled(enabled)
        if (!enabled && speech.isListeningNow) {
            speech.stopListening()
        }
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("available", speech.isAvailable())
            put("enabled", enabled)
            put(
                "message",
                if (enabled) "Phone Speech Service (Android SpeechRecognizer) enabled."
                else "Phone Speech Service disabled (using Gemini Live PCM audio)."
            )
        }.toString()
    }

    @JavascriptInterface
    fun startPhoneSpeechRecognition(lang: String): String {
        if (!speech.isAvailable()) {
            return JSONObject().apply {
                put("ok", false)
                put("message", "Android Speech Recognition service is unavailable on this device.")
            }.toString()
        }
        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
            requestPermissionsForFeature(arrayOf(Manifest.permission.RECORD_AUDIO)) {
                ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_PAUSE_WAKE_WORD)
                speech.startListening(if (lang.isBlank()) "en-IN" else lang)
            }
            return JSONObject().apply {
                put("ok", false)
                put("needsPermission", "microphone")
                put("message", "Microphone permission requested for Speech Recognition.")
            }.toString()
        }
        ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_PAUSE_WAKE_WORD)
        val (ok, msg) = speech.startListening(if (lang.isBlank()) "en-IN" else lang)
        if (!ok) {
            ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_RESUME_WAKE_WORD)
        }
        return JSONObject().apply {
            put("ok", ok)
            put("message", msg)
        }.toString()
    }

    @JavascriptInterface
    fun stopPhoneSpeechRecognition() {
        speech.stopListening()
        ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_RESUME_WAKE_WORD)
    }

    @JavascriptInterface
    fun setLearningEnabled(enabled: Boolean): String {
        configStore.setLearningEnabled(enabled)
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("enabled", enabled)
            put("message", if (enabled) "On-device preference learning enabled." else "On-device learning paused.")
        }.toString()
    }

    @JavascriptInterface
    fun recordLearnedPreference(note: String): String {
        configStore.recordLearnedPreference(note)
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("count", configStore.getLearnedPreferences().size)
        }.toString()
    }

    @JavascriptInterface
    fun getLearnedPreferencesJson(): String {
        return JSONArray(configStore.getLearnedPreferences()).toString()
    }

    @JavascriptInterface
    fun clearLearnedPreferences(): String {
        configStore.clearLearnedPreferences()
        pushStatusToWeb()
        return JSONObject().apply {
            put("ok", true)
            put("message", "Learned preferences cleared from Keystore storage.")
        }.toString()
    }

    @JavascriptInterface
    fun getPermissionStatusJson(): String {
        val micGranted = hasPermission(Manifest.permission.RECORD_AUDIO)
        val hasFlash = device.hasFlashHardware()
        val camStatus = when {
            !hasFlash -> "NOT_APPLICABLE"
            hasPermission(Manifest.permission.CAMERA) -> "GRANTED"
            else -> "NOT_GRANTED"
        }
        val notifStatus = when {
            Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU -> "NOT_APPLICABLE"
            hasPermission(Manifest.permission.POST_NOTIFICATIONS) -> "GRANTED"
            else -> "NOT_GRANTED"
        }
        val overlayStatus = if (Settings.canDrawOverlays(context)) "GRANTED" else "NOT_GRANTED"
        val notifListenerStatus = if (device.isNotificationListenerPermitted()) "GRANTED" else "NOT_GRANTED"
        val batteryOptIgnored = device.isBatteryOptimizationIgnored()
        val batteryStatus = when (batteryOptIgnored) {
            null -> "NOT_APPLICABLE"
            true -> "GRANTED"
            false -> "NOT_GRANTED"
        }
        val defaultAssistantStatus = if (device.isDefaultAssistant()) "GRANTED" else "NOT_GRANTED"
        val proximityStatus = if (sensorInterrupt.isAvailable()) "GRANTED" else "NOT_APPLICABLE"
        val speechStatus = if (speech.isAvailable()) "GRANTED" else "NOT_APPLICABLE"

        val items = JSONArray().apply {
            put(permItem("microphone", "Microphone (Voice & Live)", micGranted.toStatus(), "runtime", "Required for Gemini Live, Wake Word, and Speech Recognition"))
            put(permItem("camera", "Camera (Flashlight)", camStatus, "runtime", if (hasFlash) "Needed for Torch toggle" else "No flashlight hardware on device"))
            put(permItem("notifications", "Post Notifications", notifStatus, "runtime", "Displays foreground mic indicator on Android 13+"))
            put(permItem("overlay", "Display Over Other Apps", overlayStatus, "settings", "Required for Floating Orb overlay"))
            put(permItem("notificationListener", "Notification Access", notifListenerStatus, "settings", "Required for 'What did I miss?' notification summary"))
            put(permItem("batteryOptimization", "Unrestricted Battery", batteryStatus, "settings", "Helps prevent OS killing background service"))
            put(permItem("defaultAssistant", "Default Digital Assistant", defaultAssistantStatus, "settings", "System assistant role / hardware assist button"))
            put(permItem("proximitySensor", "Proximity Sensor Hardware", proximityStatus, "hardware", if (sensorInterrupt.isAvailable()) "Sensor: ${sensorInterrupt.getSensorName()}" else "No proximity sensor on device"))
            put(permItem("speechRecognition", "Phone Speech Service", speechStatus, "system", if (speech.isAvailable()) "System SpeechRecognizer available" else "No RecognitionService installed"))
        }

        return JSONObject().apply {
            put("items", items)
            put("microphone", micGranted.toStatus())
            put("camera", camStatus)
            put("notifications", notifStatus)
            put("overlay", overlayStatus)
            put("notificationListener", notifListenerStatus)
            put("batteryOptimization", batteryStatus)
            put("defaultAssistant", defaultAssistantStatus)
            put("proximitySensor", proximityStatus)
            put("speechRecognition", speechStatus)
        }.toString()
    }

    @JavascriptInterface
    fun getFullStatusJson(): String {
        val permObj = JSONObject(getPermissionStatusJson())
        val rawKey = configStore.getGeminiApiKey()
        return JSONObject().apply {
            put("permissions", permObj)
            put("keyConfigured", rawKey.isNotEmpty())
            put("keyValidated", configStore.isGeminiKeyValidated())
            put("maskedKey", configStore.getMaskedGeminiApiKey())
            put("backgroundRunning", ZorvexForegroundService.isRunning)
            put("backgroundStatusText", ZorvexForegroundService.lastStatusText)
            put("wakeWordEnabled", configStore.isWakeWordEnabled() && ZorvexForegroundService.isWakeWordActive)
            put("wakeWordActive", ZorvexForegroundService.isWakeWordActive)
            put("floatingOrbRunning", FloatingOrbService.isRunning && Settings.canDrawOverlays(context))
            put("overlayPermitted", Settings.canDrawOverlays(context))
            put("notificationListenerPermitted", device.isNotificationListenerPermitted())
            put("notificationListenerConnected", ZorvexNotificationListenerService.instance != null)
            put("waveInterruptAvailable", sensorInterrupt.isAvailable())
            put("waveInterruptEnabled", sensorInterrupt.isEnabled())
            put("waveSensorName", sensorInterrupt.getSensorName())
            put("talkOverEnabled", configStore.isTalkOverEnabled())
            put("localCommandsEnabled", configStore.isLocalCommandsEnabled())
            put("phoneSpeechAvailable", speech.isAvailable())
            put("phoneSpeechEnabled", configStore.isPhoneSpeechEnabled() && speech.isAvailable())
            put("phoneSpeechListening", speech.isListeningNow)
            put("defaultAssistantActive", device.isDefaultAssistant())
            put("learningEnabled", configStore.isLearningEnabled())
            put("learnedNotes", JSONArray(configStore.getLearnedPreferences()))
        }.toString()
    }

    @JavascriptInterface
    fun requestPermission(permissionKey: String): String {
        return when (permissionKey) {
            "microphone" -> {
                if (hasPermission(Manifest.permission.RECORD_AUDIO)) {
                    pushStatusToWeb()
                    jsonOutcome(true, "Microphone permission is already granted.")
                } else {
                    requestPermissionsForFeature(arrayOf(Manifest.permission.RECORD_AUDIO)) { pushStatusToWeb() }
                    jsonOutcome(false, "Requesting Microphone permission…")
                }
            }
            "camera" -> {
                if (!device.hasFlashHardware()) {
                    jsonOutcome(false, "Camera flash hardware is not applicable on this device.")
                } else if (hasPermission(Manifest.permission.CAMERA)) {
                    pushStatusToWeb()
                    jsonOutcome(true, "Camera permission is already granted.")
                } else {
                    requestPermissionsForFeature(arrayOf(Manifest.permission.CAMERA)) { pushStatusToWeb() }
                    jsonOutcome(false, "Requesting Camera permission…")
                }
            }
            "notifications" -> {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                    jsonOutcome(true, "Runtime notification permission is not required on this Android version.")
                } else if (hasPermission(Manifest.permission.POST_NOTIFICATIONS)) {
                    pushStatusToWeb()
                    jsonOutcome(true, "Notification permission is already granted.")
                } else {
                    requestPermissionsForFeature(arrayOf(Manifest.permission.POST_NOTIFICATIONS)) { pushStatusToWeb() }
                    jsonOutcome(false, "Requesting Notification permission…")
                }
            }
            "overlay" -> {
                device.openOverlaySettings()
                jsonOutcome(false, "Opening Display Over Other Apps settings…")
            }
            "notificationListener" -> {
                device.openNotificationListenerSettings()
                jsonOutcome(false, "Opening Android Notification Access settings…")
            }
            "batteryOptimization" -> {
                device.openBackgroundSettings()
                jsonOutcome(false, "Opening Android Battery Optimization settings…")
            }
            "defaultAssistant" -> {
                device.openAssistantSettings()
                jsonOutcome(false, "Opening Android Default Assistant settings…")
            }
            else -> jsonOutcome(false, "Unknown permission key: $permissionKey")
        }
    }

    @JavascriptInterface
    fun openAssistantSettings(): Boolean = device.openAssistantSettings()

    @JavascriptInterface
    fun openAppPermissions() = device.openAppPermissions()

    @JavascriptInterface
    fun openBackgroundSettings() = device.openBackgroundSettings()

    fun pushStatusToWeb() {
        val escaped = JSONObject.quote(getFullStatusJson())
        dispatchToWeb("window.onAndroidStatusChanged && window.onAndroidStatusChanged($escaped);")
    }

    private fun hasPermission(permission: String): Boolean {
        return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
    }

    private fun buildMicAndNotifPermissions(): Array<String> {
        val list = mutableListOf(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasPermission(Manifest.permission.POST_NOTIFICATIONS)) {
            list.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        return list.toTypedArray()
    }

    private fun Boolean.toStatus(): String = if (this) "GRANTED" else "NOT_GRANTED"

    private fun permItem(key: String, label: String, status: String, source: String, detail: String): JSONObject {
        return JSONObject().apply {
            put("key", key)
            put("label", label)
            put("status", status)
            put("source", source)
            put("detail", detail)
        }
    }

    private fun jsonOutcome(ok: Boolean, message: String): String {
        return JSONObject().apply {
            put("ok", ok)
            put("message", message)
        }.toString()
    }
}
