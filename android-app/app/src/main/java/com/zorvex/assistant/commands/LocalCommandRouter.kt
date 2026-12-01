package com.zorvex.assistant.commands

import com.zorvex.assistant.device.DeviceControlManager
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class LocalCommandRouter(private val device: DeviceControlManager) {

    fun tryExecute(rawInput: String): JSONObject? {
        val cleaned = rawInput
            .replace(Regex("^(hey\\s+|ok\\s+|hi\\s+)?zorvex[\\s,.:!?-]*", RegexOption.IGNORE_CASE), "")
            .trim()
        val lower = cleaned.lowercase(Locale.ROOT)
        if (cleaned.isBlank()) return null

        if (lower == "stop" || lower == "cancel" || lower == "ruko" || lower.contains("stop zorvex")) {
            return response(true, "Stopped.", "Stopped active assistant action")
        }

        if (Regex("\\b(torch|flashlight|flash light)\\b").containsMatchIn(lower)) {
            val turnOff = Regex("\\b(off|band|close|disable)\\b").containsMatchIn(lower)
            val res = device.toggleTorch(!turnOff)
            return response(res.optBoolean("ok"), res.optString("message"), "Flashlight control")
        }

        if (Regex("\\b(battery|charge|charging)\\b").containsMatchIn(lower)) {
            val res = device.getBatteryInfo()
            return response(res.optBoolean("ok"), res.optString("statusText", res.optString("message")), "Checked battery")
        }

        if (Regex("\\b(time|baje|samay|waqt|date|tarikh)\\b").containsMatchIn(lower)) {
            val now = Date()
            val timeStr = SimpleDateFormat("hh:mm a", Locale("en", "IN")).format(now)
            val dateStr = SimpleDateFormat("EEE, dd MMM yyyy", Locale("en", "IN")).format(now)
            return response(true, "Abhi $timeStr baje hain ($dateStr).", "Checked time & date")
        }

        if (Regex("\\b(volume|awaaz|awaz|mute|unmute)\\b").containsMatchIn(lower)) {
            val dir = when {
                lower.contains("unmute") -> "unmute"
                lower.contains("mute") || lower.contains("silent") -> "mute"
                Regex("\\b(down|kam|low|decrease|ghatao)\\b").containsMatchIn(lower) -> "down"
                else -> "up"
            }
            val res = device.adjustVolume(dir)
            return response(res.optBoolean("ok"), res.optString("message"), "Volume ($dir)")
        }

        val timerRegex = Regex("(\\d+)\\s*(second|sec|minute|min|hour|hr|ghanta|minat)")
        val timerMatch = timerRegex.find(lower)
        if (lower.contains("timer") && timerMatch != null) {
            val value = timerMatch.groupValues[1].toIntOrNull()?.coerceAtLeast(1) ?: 1
            val unit = timerMatch.groupValues[2]
            val seconds = when {
                unit.startsWith("hour") || unit.startsWith("hr") || unit.startsWith("ghant") -> value * 3600
                unit.startsWith("min") -> value * 60
                else -> value
            }
            val res = device.setTimer(seconds, "$value $unit timer")
            return response(res.optBoolean("ok"), res.optString("message"), "Timer set")
        }

        val openHindi = Regex("^(?:please\\s+|zara\\s+)?(.+?)\\s+(?:kholo|khol\\s+do|chalao|chala\\s+do|open\\s+karo|open\\s+kar\\s+do)$", RegexOption.IGNORE_CASE).find(cleaned)
        val openEnglish = Regex("^(?:please\\s+)?(?:open|launch|start)\\s+(.+)$", RegexOption.IGNORE_CASE).find(cleaned)
        val appTarget = (openHindi?.groupValues?.get(1) ?: openEnglish?.groupValues?.get(1))
            ?.replace(Regex("\\b(app|application)\\b", RegexOption.IGNORE_CASE), "")
            ?.trim()
        if (!appTarget.isNullOrBlank() && !appTarget.equals("gemini", ignoreCase = true)) {
            val res = device.openInstalledApp(appTarget)
            return response(res.optBoolean("ok"), res.optString("message"), "Open app: $appTarget")
        }

        return null
    }

    private fun response(ok: Boolean, message: String, actionName: String): JSONObject {
        return JSONObject().apply {
            put("ok", ok)
            put("message", message)
            put("actionName", actionName)
        }
    }
}
