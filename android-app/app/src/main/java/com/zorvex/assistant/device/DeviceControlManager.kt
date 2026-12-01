package com.zorvex.assistant.device

import android.Manifest
import android.app.role.RoleManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.provider.AlarmClock
import android.provider.MediaStore
import android.provider.Settings
import android.view.KeyEvent
import androidx.core.content.ContextCompat
import com.zorvex.assistant.service.ZorvexNotificationListenerService
import org.json.JSONObject
import java.util.Locale

class DeviceControlManager(private val context: Context) {

    fun hasFlashHardware(): Boolean {
        val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager ?: return false
        return runCatching {
            cameraManager.cameraIdList.any { id ->
                cameraManager.getCameraCharacteristics(id)
                    .get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            }
        }.getOrDefault(false)
    }

    fun isDefaultAssistant(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val roleManager = context.getSystemService(RoleManager::class.java)
            if (roleManager != null && roleManager.isRoleAvailable(RoleManager.ROLE_ASSISTANT)) {
                if (roleManager.isRoleHeld(RoleManager.ROLE_ASSISTANT)) return true
            }
        }
        val assistantSetting = runCatching {
            Settings.Secure.getString(context.contentResolver, "assistant")
        }.getOrNull().orEmpty()
        val voiceSetting = runCatching {
            Settings.Secure.getString(context.contentResolver, "voice_interaction_service")
        }.getOrNull().orEmpty()
        return assistantSetting.contains(context.packageName) || voiceSetting.contains(context.packageName)
    }

    fun isNotificationListenerPermitted(): Boolean {
        val enabled = runCatching {
            Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")
        }.getOrNull().orEmpty()
        if (enabled.isBlank()) return false
        val expected = ComponentName(context, ZorvexNotificationListenerService::class.java)
        return enabled.split(":").any { token ->
            val cn = ComponentName.unflattenFromString(token)
            cn == expected || token.contains(context.packageName)
        }
    }

    fun isBatteryOptimizationIgnored(): Boolean? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return null
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return null
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    fun toggleTorch(turnOn: Boolean): JSONObject {
        if (!hasFlashHardware()) {
            return result(false, "No flashlight hardware found on this device.")
        }
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            return JSONObject().apply {
                put("ok", false)
                put("needsPermission", "camera")
                put("message", "Camera permission is required to control the flashlight.")
            }
        }

        val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
            ?: return result(false, "Camera service unavailable on this device.")

        return try {
            val cameraId = cameraManager.cameraIdList.firstOrNull { id ->
                val chars = cameraManager.getCameraCharacteristics(id)
                chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            } ?: return result(false, "No flashlight hardware found on this device.")

            cameraManager.setTorchMode(cameraId, turnOn)
            result(true, if (turnOn) "Flashlight turned ON." else "Flashlight turned OFF.")
        } catch (e: Exception) {
            result(false, "Unable to toggle flashlight: ${e.localizedMessage ?: "Hardware error"}")
        }
    }

    fun getBatteryInfo(): JSONObject {
        val intentFilter = IntentFilter(Intent.ACTION_BATTERY_CHANGED)
        val batteryIntent = context.registerReceiver(null, intentFilter)
        val level = batteryIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = batteryIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val status = batteryIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL

        val pct = if (level >= 0 && scale > 0) (level * 100) / scale else {
            val bm = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
            bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
        }

        return if (pct >= 0) {
            val stateLabel = if (isCharging) "Charging" else "Discharging"
            JSONObject().apply {
                put("ok", true)
                put("level", pct)
                put("charging", isCharging)
                put("statusText", "Battery: $pct% ($stateLabel)")
            }
        } else {
            result(false, "Battery status could not be read.")
        }
    }

    fun adjustVolume(direction: String): JSONObject {
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            ?: return result(false, "Audio service unavailable.")

        return try {
            when (direction.lowercase(Locale.ROOT)) {
                "up" -> {
                    audio.adjustStreamVolume(
                        AudioManager.STREAM_MUSIC,
                        AudioManager.ADJUST_RAISE,
                        AudioManager.FLAG_SHOW_UI
                    )
                    result(true, "Volume badha diya hai.")
                }
                "down" -> {
                    audio.adjustStreamVolume(
                        AudioManager.STREAM_MUSIC,
                        AudioManager.ADJUST_LOWER,
                        AudioManager.FLAG_SHOW_UI
                    )
                    result(true, "Volume kam kar diya hai.")
                }
                "mute" -> {
                    audio.adjustStreamVolume(
                        AudioManager.STREAM_MUSIC,
                        AudioManager.ADJUST_MUTE,
                        AudioManager.FLAG_SHOW_UI
                    )
                    result(true, "Media audio mute kar diya hai.")
                }
                "unmute" -> {
                    audio.adjustStreamVolume(
                        AudioManager.STREAM_MUSIC,
                        AudioManager.ADJUST_UNMUTE,
                        AudioManager.FLAG_SHOW_UI
                    )
                    result(true, "Audio unmute kar diya hai.")
                }
                else -> result(false, "Unsupported volume action: $direction")
            }
        } catch (e: SecurityException) {
            result(false, "Do Not Disturb permission blocks volume change: ${e.localizedMessage}")
        }
    }

    fun controlMedia(action: String): JSONObject {
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            ?: return result(false, "Audio service unavailable.")

        val keyCode = when (action.lowercase(Locale.ROOT)) {
            "play" -> KeyEvent.KEYCODE_MEDIA_PLAY
            "pause" -> KeyEvent.KEYCODE_MEDIA_PAUSE
            "next" -> KeyEvent.KEYCODE_MEDIA_NEXT
            else -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
        }

        val eventTime = SystemClock.uptimeMillis()
        audio.dispatchMediaKeyEvent(KeyEvent(eventTime, eventTime, KeyEvent.ACTION_DOWN, keyCode, 0))
        audio.dispatchMediaKeyEvent(KeyEvent(eventTime, eventTime, KeyEvent.ACTION_UP, keyCode, 0))
        return result(true, "Media command sent ($action).")
    }

    fun openInstalledApp(appQuery: String): JSONObject {
        val cleaned = appQuery.trim().lowercase(Locale.ROOT)
        if (cleaned.isBlank()) return result(false, "Which app should I open?")

        if (cleaned.contains("camera")) {
            val camIntent = Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (camIntent.resolveActivity(context.packageManager) != null) {
                context.startActivity(camIntent)
                return result(true, "Opening Camera.")
            }
        }

        val knownPackages = mapOf(
            "youtube" to "com.google.android.youtube",
            "whatsapp" to "com.whatsapp",
            "chrome" to "com.android.chrome",
            "maps" to "com.google.android.apps.maps",
            "google maps" to "com.google.android.apps.maps",
            "spotify" to "com.spotify.music",
            "gmail" to "com.google.android.gm",
            "instagram" to "com.instagram.android",
            "settings" to "com.android.settings"
        )

        knownPackages.entries.firstOrNull { cleaned.contains(it.key) }?.let { (_, pkg) ->
            val launch = context.packageManager.getLaunchIntentForPackage(pkg)
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(launch)
                return result(true, "Opening $appQuery.")
            }
        }

        val mainIntent = Intent(Intent.ACTION_MAIN, null).apply {
            addCategory(Intent.CATEGORY_LAUNCHER)
        }
        val apps = context.packageManager.queryIntentActivities(mainIntent, 0)
        val matched = apps.firstOrNull { info ->
            val label = info.loadLabel(context.packageManager).toString().lowercase(Locale.ROOT)
            label == cleaned || label.contains(cleaned)
        } ?: return result(false, "App '$appQuery' is not installed on this device.")

        val launch = context.packageManager.getLaunchIntentForPackage(matched.activityInfo.packageName)
            ?: return result(false, "Could not launch '$appQuery'.")

        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(launch)
        return result(true, "Opening ${matched.loadLabel(context.packageManager)}.")
    }

    fun setTimer(seconds: Int, label: String): JSONObject {
        val intent = Intent(AlarmClock.ACTION_SET_TIMER).apply {
            putExtra(AlarmClock.EXTRA_LENGTH, seconds)
            putExtra(AlarmClock.EXTRA_MESSAGE, label)
            putExtra(AlarmClock.EXTRA_SKIP_UI, true)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return if (intent.resolveActivity(context.packageManager) != null) {
            context.startActivity(intent)
            result(true, "Timer set for $label.")
        } else {
            result(false, "No Clock app found to handle system timers.")
        }
    }

    fun setAlarm(hour: Int, minute: Int, label: String): JSONObject {
        val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
            putExtra(AlarmClock.EXTRA_HOUR, hour.coerceIn(0, 23))
            putExtra(AlarmClock.EXTRA_MINUTES, minute.coerceIn(0, 59))
            putExtra(AlarmClock.EXTRA_MESSAGE, label)
            putExtra(AlarmClock.EXTRA_SKIP_UI, false)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return if (intent.resolveActivity(context.packageManager) != null) {
            context.startActivity(intent)
            result(true, "Alarm screen opened for %02d:%02d.".format(hour, minute))
        } else {
            result(false, "No Clock app available to set an alarm.")
        }
    }

    fun openDialer(phoneNumberOrName: String): JSONObject {
        val digits = phoneNumberOrName.filter { it.isDigit() || it == '+' }
        val uri = if (digits.isNotBlank()) Uri.parse("tel:$digits") else Uri.parse("tel:")
        val intent = Intent(Intent.ACTION_DIAL, uri).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            context.startActivity(intent)
            result(true, "Opened phone dialer for $phoneNumberOrName.")
        } catch (e: Exception) {
            result(false, "Could not open phone dialer: ${e.localizedMessage}")
        }
    }

    fun openWhatsAppDraft(recipient: String, message: String): JSONObject {
        val fullText = if (recipient.isNotBlank() && recipient != "Contact") {
            "Hi $recipient, $message".trim()
        } else {
            message
        }
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            `package` = "com.whatsapp"
            putExtra(Intent.EXTRA_TEXT, fullText)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            context.startActivity(intent)
            result(true, "Opened WhatsApp with your prepared message draft.")
        } catch (_: Exception) {
            result(false, "WhatsApp is not installed on this device.")
        }
    }

    fun openAssistantSettings(): Boolean {
        val primary = Intent(Settings.ACTION_VOICE_INPUT_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (primary.resolveActivity(context.packageManager) != null) {
            context.startActivity(primary)
            return true
        }
        val fallback = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)
        } else {
            Intent(Settings.ACTION_SETTINGS)
        }.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return runCatching {
            context.startActivity(fallback)
            true
        }.getOrDefault(false)
    }

    fun openAppPermissions() {
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", context.packageName, null)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    fun openBackgroundSettings() {
        val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
        } else {
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.fromParts("package", context.packageName, null)
            }
        }.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    fun openOverlaySettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:${context.packageName}")
            ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
            context.startActivity(intent)
        } else {
            openAppPermissions()
        }
    }

    fun openNotificationListenerSettings() {
        val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    private fun result(ok: Boolean, message: String): JSONObject {
        return JSONObject().apply {
            put("ok", ok)
            put("message", message)
        }
    }
}
