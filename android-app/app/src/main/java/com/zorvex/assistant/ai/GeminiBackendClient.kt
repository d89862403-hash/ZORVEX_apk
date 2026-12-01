package com.zorvex.assistant.ai

import com.zorvex.assistant.security.SecureConfigStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class GeminiReply(
    val ok: Boolean,
    val reply: String,
    val language: String = "en-IN",
    val actionType: String = "NONE",
    val actionTitle: String = "Gemini query",
    val actionPayload: String = "",
    val errorCode: String? = null
)

data class KeyValidationResult(
    val ok: Boolean,
    val message: String,
    val errorCode: String? = null,
    val maskedKey: String = ""
)

class GeminiBackendClient(private val configStore: SecureConfigStore) {

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .build()

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    suspend fun validateApiKey(rawApiKey: String): KeyValidationResult = withContext(Dispatchers.IO) {
        val candidate = rawApiKey.trim()
        if (candidate.isEmpty()) {
            return@withContext KeyValidationResult(
                ok = false,
                message = "Please enter your personal Gemini API key.",
                errorCode = "MISSING_API_KEY"
            )
        }

        val baseUrl = configStore.getBackendUrl()
        if (baseUrl.isBlank() || baseUrl.contains("your-zorvex-backend.example.com")) {
            return@withContext KeyValidationResult(
                ok = false,
                message = "Backend URL is not configured.",
                errorCode = "BACKEND_URL_NOT_SET"
            )
        }

        val req = Request.Builder()
            .url("$baseUrl/api/gemini/validate-key")
            .addHeader("x-gemini-api-key", candidate)
            .post("{}".toRequestBody(jsonMedia))
            .build()

        try {
            client.newCall(req).execute().use { response ->
                val rawBody = response.body?.string().orEmpty()
                val json = runCatching { JSONObject(rawBody) }.getOrNull()
                val valid = response.isSuccessful && (json?.optBoolean("valid", false) == true)
                val message = json?.optString("message")?.takeIf { it.isNotBlank() }
                    ?: if (valid) "Gemini API key validated successfully." else "Key validation failed (${response.code})."
                val code = if (valid) null else (json?.optString("error")?.takeIf { it.isNotBlank() } ?: "HTTP_${response.code}")

                return@withContext KeyValidationResult(
                    ok = valid,
                    message = message,
                    errorCode = code,
                    maskedKey = if (valid) SecureConfigStore.maskKey(candidate) else ""
                )
            }
        } catch (e: Exception) {
            return@withContext KeyValidationResult(
                ok = false,
                message = "Network failure validating Gemini API key: ${e.localizedMessage ?: "Check internet connection"}",
                errorCode = "NETWORK_ERROR"
            )
        }
    }

    suspend fun askGemini(
        prompt: String,
        mode: String = "assistant",
        localTime: String = "",
        batteryLevel: String = "",
        screenSummary: String = "",
        learnedNotes: List<String> = emptyList()
    ): GeminiReply = withContext(Dispatchers.IO) {
        val userKey = configStore.getGeminiApiKey()
        if (userKey.isBlank() || !configStore.isGeminiKeyValidated()) {
            return@withContext GeminiReply(
                ok = false,
                reply = "Please configure and validate your personal Gemini API key in Settings before using Gemini AI.",
                errorCode = "BYOK_KEY_REQUIRED"
            )
        }

        val baseUrl = configStore.getBackendUrl()
        if (baseUrl.isBlank() || baseUrl.contains("your-zorvex-backend.example.com")) {
            return@withContext GeminiReply(
                ok = false,
                reply = "Secure backend URL is not configured. Set your ZORVEX backend endpoint in Settings or BuildConfig.",
                errorCode = "BACKEND_URL_NOT_SET"
            )
        }

        val effectiveLearnedNotes = if (configStore.isLearningEnabled()) {
            (learnedNotes + configStore.getLearnedPreferences()).distinct().take(10)
        } else {
            emptyList()
        }

        val payload = JSONObject().apply {
            put("prompt", prompt)
            put("mode", mode)
            put("context", JSONObject().apply {
                if (localTime.isNotBlank()) put("localTime", localTime)
                if (batteryLevel.isNotBlank()) put("batteryLevel", batteryLevel)
                if (screenSummary.isNotBlank()) put("screenSummary", screenSummary)
                if (effectiveLearnedNotes.isNotEmpty()) put("learnedNotes", JSONArray(effectiveLearnedNotes))
            })
        }

        val requestBuilder = Request.Builder()
            .url("$baseUrl/api/gemini/chat")
            .addHeader("x-gemini-api-key", userKey)
            .post(payload.toString().toRequestBody(jsonMedia))

        val token = configStore.getAuthToken()
        if (token.isNotBlank()) {
            requestBuilder.addHeader("Authorization", "Bearer $token")
        }

        try {
            client.newCall(requestBuilder.build()).execute().use { response ->
                val rawBody = response.body?.string().orEmpty()
                val json = runCatching { JSONObject(rawBody) }.getOrNull()

                if (!response.isSuccessful) {
                    val errCode = json?.optString("error")?.takeIf { it.isNotBlank() } ?: "HTTP_${response.code}"
                    if (response.code == 401 || errCode == "INVALID_API_KEY" || errCode == "API_KEY_PERMISSION_DENIED") {
                        configStore.setGeminiKeyValidated(false)
                    }
                    val errMsg = json?.optString("message")?.takeIf { it.isNotBlank() }
                        ?: "Gemini backend error (${response.code})"
                    return@withContext GeminiReply(
                        ok = false,
                        reply = errMsg,
                        errorCode = errCode
                    )
                }

                if (json == null) {
                    return@withContext GeminiReply(
                        ok = false,
                        reply = "Invalid response received from Gemini backend.",
                        errorCode = "INVALID_JSON"
                    )
                }

                return@withContext GeminiReply(
                    ok = true,
                    reply = json.optString("reply", ""),
                    language = json.optString("language", "en-IN"),
                    actionType = json.optString("actionType", "NONE"),
                    actionTitle = json.optString("actionTitle", "Gemini query"),
                    actionPayload = json.optString("actionPayload", "")
                )
            }
        } catch (e: Exception) {
            return@withContext GeminiReply(
                ok = false,
                reply = "Network failure connecting to Gemini: ${e.localizedMessage ?: "Check internet connection"}",
                errorCode = "NETWORK_ERROR"
            )
        }
    }
}
