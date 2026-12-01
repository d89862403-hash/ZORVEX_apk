package com.zorvex.assistant.voice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.core.content.ContextCompat
import java.util.Locale

class SpeechEngineManager(
    private val context: Context,
    private val onStateChanged: (String) -> Unit,
    private val onTranscript: (String) -> Unit,
    private val onError: (String) -> Unit
) : TextToSpeech.OnInitListener {

    @Volatile
    var talkOverEnabled: Boolean = true

    @Volatile
    var isListeningNow: Boolean = false
        private set

    @Volatile
    var isSpeakingNow: Boolean = false
        private set

    private val mainHandler = Handler(Looper.getMainLooper())
    private var speechRecognizer: SpeechRecognizer? = null
    private var tts: TextToSpeech? = TextToSpeech(context, this)
    private var ttsReady = false

    fun isAvailable(): Boolean = SpeechRecognizer.isRecognitionAvailable(context)

    override fun onInit(status: Int) {
        ttsReady = status == TextToSpeech.SUCCESS
        if (ttsReady) {
            tts?.language = Locale("en", "IN")
            tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                    isSpeakingNow = true
                    onStateChanged("SPEAKING")
                }

                override fun onDone(utteranceId: String?) {
                    isSpeakingNow = false
                    onStateChanged("STANDBY")
                }

                @Deprecated("Deprecated in Java")
                override fun onError(utteranceId: String?) {
                    isSpeakingNow = false
                    onStateChanged("STANDBY")
                }
            })
        }
    }

    fun startListening(languageTag: String = "en-IN"): Pair<Boolean, String> {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            onError("Microphone permission is required for Phone Speech Service.")
            return false to "Microphone permission is required."
        }
        if (!isAvailable()) {
            onError("Android Speech Recognition service is not available on this device.")
            return false to "Android Speech Recognition is unavailable on this device."
        }
        if (!talkOverEnabled && isSpeakingNow) {
            onError("Talk Over ZORVEX is OFF — wait for speech playback to finish.")
            return false to "Talk Over ZORVEX is disabled during playback."
        }

        mainHandler.post {
            stopSpeaking()
            runCatching { speechRecognizer?.destroy() }
            isListeningNow = true
            speechRecognizer = SpeechRecognizer.createSpeechRecognizer(context).apply {
                setRecognitionListener(object : RecognitionListener {
                    override fun onReadyForSpeech(params: Bundle?) {
                        isListeningNow = true
                        onStateChanged("LISTENING")
                    }

                    override fun onBeginningOfSpeech() {}
                    override fun onRmsChanged(rmsdB: Float) {}
                    override fun onBufferReceived(buffer: ByteArray?) {}

                    override fun onEndOfSpeech() {
                        isListeningNow = false
                        onStateChanged("THINKING")
                    }

                    override fun onError(error: Int) {
                        isListeningNow = false
                        onStateChanged("STANDBY")
                        onError(describeRecognizerError(error))
                    }

                    override fun onResults(results: Bundle?) {
                        isListeningNow = false
                        val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        val best = matches?.firstOrNull().orEmpty()
                        if (best.isNotBlank()) {
                            onTranscript(best)
                        } else {
                            onStateChanged("STANDBY")
                            onError("No speech detected. Try speaking clearly.")
                        }
                    }

                    override fun onPartialResults(partialResults: Bundle?) {}
                    override fun onEvent(eventType: Int, params: Bundle?) {}
                })
            }

            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, languageTag)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            }
            runCatching { speechRecognizer?.startListening(intent) }.onFailure { err ->
                isListeningNow = false
                onStateChanged("STANDBY")
                onError("Could not start Android SpeechRecognizer: ${err.localizedMessage}")
            }
        }
        return true to "Android Speech Recognition listening…"
    }

    fun stopListening() {
        mainHandler.post {
            isListeningNow = false
            runCatching { speechRecognizer?.stopListening() }
            onStateChanged("STANDBY")
        }
    }

    fun speak(text: String, languageTag: String = "en-IN") {
        mainHandler.post {
            if (!ttsReady || text.isBlank()) {
                isSpeakingNow = false
                onStateChanged("STANDBY")
                return@post
            }
            val locale = if (languageTag.startsWith("hi", ignoreCase = true)) {
                Locale("hi", "IN")
            } else {
                Locale("en", "IN")
            }
            tts?.language = locale
            tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "zorvex_${System.currentTimeMillis()}")
        }
    }

    fun stopSpeaking() {
        mainHandler.post {
            isSpeakingNow = false
            tts?.stop()
        }
    }

    fun destroy() {
        mainHandler.post {
            isListeningNow = false
            isSpeakingNow = false
            runCatching { speechRecognizer?.destroy() }
            speechRecognizer = null
            tts?.stop()
            tts?.shutdown()
            tts = null
        }
    }

    private fun describeRecognizerError(code: Int): String = when (code) {
        SpeechRecognizer.ERROR_AUDIO -> "Audio recording error in SpeechRecognizer."
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone permission is required for Phone Speech Service."
        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Network error in Android Speech Recognition."
        SpeechRecognizer.ERROR_NO_MATCH -> "Could not recognize speech. Please try again."
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "Speech recognizer is busy; wait a moment."
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "No speech input heard."
        else -> "Phone Speech Service error (code $code)."
    }
}
