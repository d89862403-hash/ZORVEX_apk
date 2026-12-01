package com.zorvex.assistant.ai

import android.content.Context
import com.zorvex.assistant.commands.LocalCommandRouter
import com.zorvex.assistant.security.SecureConfigStore
import com.zorvex.assistant.service.ZorvexForegroundService
import com.zorvex.assistant.voice.LiveAudioEngine
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class GeminiLiveWebSocketClient(
    private val context: Context,
    private val configStore: SecureConfigStore,
    private val audioEngine: LiveAudioEngine,
    private val commandRouter: LocalCommandRouter,
    private val onStateChanged: (String) -> Unit,
    private val onTranscript: (String, String) -> Unit,
    private val onError: (String) -> Unit
) {

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    private var webSocket: WebSocket? = null
    private val active = AtomicBoolean(false)
    private val intentionalClose = AtomicBoolean(false)
    private var reconnectAttempts = 0

    fun isActive(): Boolean = active.get()

    fun startSession() {
        if (active.get()) return

        val userKey = configStore.getGeminiApiKey()
        if (userKey.isBlank() || !configStore.isGeminiKeyValidated()) {
            onStateChanged("ERROR")
            onError("Configure and validate your personal Gemini API key before starting Gemini Live.")
            return
        }

        val baseUrl = configStore.getBackendUrl()
        if (baseUrl.isBlank() || baseUrl.contains("your-zorvex-backend.example.com")) {
            onStateChanged("ERROR")
            onError("Secure backend URL is not configured. Configure your ZORVEX backend in Settings.")
            return
        }

        intentionalClose.set(false)
        reconnectAttempts = 0
        active.set(true)
        onStateChanged("CONNECTING")

        // Yield wake-word microphone before starting Live PCM capture
        ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_PAUSE_WAKE_WORD)

        if (!audioEngine.start()) {
            active.set(false)
            onStateChanged("ERROR")
            ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_RESUME_WAKE_WORD)
            return
        }

        openSocket(baseUrl, userKey)
    }

    private fun openSocket(baseUrl: String, userKey: String) {
        if (!active.get() || intentionalClose.get()) return

        val wsBase = when {
            baseUrl.startsWith("https://") -> "wss://" + baseUrl.removePrefix("https://")
            baseUrl.startsWith("http://") -> "ws://" + baseUrl.removePrefix("http://")
            else -> "wss://$baseUrl"
        }.trimEnd('/')

        val reqBuilder = Request.Builder()
            .url("$wsBase/live")
            .addHeader("x-gemini-api-key", userKey)

        val token = configStore.getAuthToken()
        if (token.isNotBlank()) {
            reqBuilder.addHeader("Authorization", "Bearer $token")
        }

        webSocket = client.newWebSocket(reqBuilder.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                reconnectAttempts = 0
                val learnedSummary = if (configStore.isLearningEnabled()) {
                    configStore.getLearnedPreferences().take(6).joinToString("; ")
                } else {
                    ""
                }
                val initPayload = JSONObject().apply {
                    put("type", "init")
                    put("apiKey", userKey)
                    put("localTime", java.util.Date().toString())
                    if (learnedSummary.isNotBlank()) {
                        put("learned", learnedSummary)
                    }
                }
                webSocket.send(initPayload.toString())
                onStateChanged("CONNECTING")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (!active.get()) return
                val msg = runCatching { JSONObject(text) }.getOrNull() ?: return
                when (msg.optString("type")) {
                    "connected" -> onStateChanged("THINKING")
                    "audio" -> {
                        val b64 = msg.optString("audio")
                        if (b64.isNotBlank()) {
                            onStateChanged("SPEAKING")
                            audioEngine.enqueueOutputPcm(b64)
                        }
                    }
                    "interrupted" -> {
                        audioEngine.flushPlayback()
                        onStateChanged("INTERRUPTED")
                        onStateChanged("LISTENING")
                    }
                    "turnComplete" -> onStateChanged("LISTENING")
                    "inputTranscript" -> {
                        val tr = msg.optString("text")
                        if (tr.isNotBlank()) {
                            onTranscript("user", tr)
                            onStateChanged("THINKING")
                        }
                    }
                    "outputTranscript" -> {
                        val tr = msg.optString("text")
                        if (tr.isNotBlank()) onTranscript("model", tr)
                    }
                    "toolCall" -> handleToolCall(webSocket, msg)
                    "error" -> {
                        val err = msg.optString("message", "Gemini Live backend error.")
                        val code = msg.optString("code")
                        if (code == "INVALID_API_KEY" || code == "MISSING_API_KEY" || code == "API_KEY_PERMISSION_DENIED") {
                            configStore.setGeminiKeyValidated(false)
                        }
                        onStateChanged("ERROR")
                        onError(err)
                        endSession(silent = true)
                    }
                    "closed" -> {
                        if (!intentionalClose.get()) {
                            attemptReconnect(baseUrl, userKey, "Live session closed unexpectedly.")
                        }
                    }
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (!active.get() || intentionalClose.get()) return
                attemptReconnect(baseUrl, userKey, t.localizedMessage ?: "Network connection failed.")
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (!active.get() || intentionalClose.get()) return
                if (code == 1008 || code == 1011) {
                    onStateChanged("ERROR")
                    onError(reason.ifBlank { "Live backend rejected your Gemini API key or session." })
                    endSession(silent = true)
                }
            }
        })
    }

    private fun handleToolCall(ws: WebSocket, msg: JSONObject) {
        val id = msg.optString("id")
        val name = msg.optString("name")
        val args = msg.optJSONObject("args") ?: JSONObject()
        if (id.isBlank() || name.isBlank()) return

        val resultJson = if (name == "execute_device_action") {
            val cmd = args.optString("command")
            if (!configStore.isLocalCommandsEnabled() && !cmd.lowercase().contains("stop")) {
                JSONObject().apply {
                    put("ok", false)
                    put("message", "Local phone commands are turned OFF in Settings.")
                }
            } else {
                commandRouter.tryExecute(cmd) ?: JSONObject().apply {
                    put("ok", false)
                    put("message", "Unsupported phone command: $cmd")
                }
            }
        } else {
            JSONObject().apply {
                put("ok", true)
                put("message", "Saved: ${args.optString("reminderText")}")
            }
        }

        val responsePayload = JSONObject().apply {
            put("type", "toolResponse")
            put("id", id)
            put("name", name)
            put("result", resultJson)
        }
        ws.send(responsePayload.toString())
    }

    fun sendAudioChunk(base64Pcm16k: String) {
        if (!active.get()) return
        val json = JSONObject().apply {
            put("audio", base64Pcm16k)
        }
        webSocket?.send(json.toString())
    }

    private fun attemptReconnect(baseUrl: String, userKey: String, reason: String) {
        if (reconnectAttempts >= 2) {
            onStateChanged("ERROR")
            onError("Could not reconnect to Gemini Live: $reason")
            endSession(silent = true)
            return
        }
        reconnectAttempts += 1
        audioEngine.flushPlayback()
        onStateChanged("CONNECTING")
        openSocket(baseUrl, userKey)
    }

    fun endSession(silent: Boolean = false) {
        intentionalClose.set(true)
        active.set(false)
        audioEngine.stop()
        runCatching { webSocket?.close(1000, "User ended conversation") }
        webSocket = null
        ZorvexForegroundService.sendAction(context, ZorvexForegroundService.ACTION_RESUME_WAKE_WORD)
        if (!silent) {
            onStateChanged("STANDBY")
        }
    }
}
