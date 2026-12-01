import { AssistantState } from "../types/zorvex";

export interface GeminiLiveCallbacks {
  onStateChange: (state: AssistantState) => void;
  onAudioLevel: (level: number) => void;
  onTranscript?: (role: "user" | "model", text: string) => void;
  onToolCall?: (call: { id: string; name: string; args: Record<string, unknown> }) => Promise<Record<string, unknown>>;
  onError: (message: string, code?: string) => void;
  onEnded: (reason?: string) => void;
}

function downsampleTo16kHz(input: Float32Array, inputSampleRate: number): Float32Array {
  if (inputSampleRate === 16000) return input;
  const ratio = inputSampleRate / 16000;
  const newLength = Math.max(1, Math.round(input.length / ratio));
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const srcIndex = i * ratio;
    const idx0 = Math.floor(srcIndex);
    const idx1 = Math.min(idx0 + 1, input.length - 1);
    const frac = srcIndex - idx0;
    result[i] = input[idx0] * (1 - frac) + input[idx1] * frac;
  }
  return result;
}

function float32ToPcm16Base64(float32: Float32Array): string {
  const bytes = new Uint8Array(float32.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function pcm16Base64ToFloat32(base64: string): { samples: Float32Array; rms: number } {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const sampleCount = Math.floor(len / 2);
  const samples = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const int16 = view.getInt16(i * 2, true);
    const f = int16 / 32768;
    samples[i] = f;
    sumSq += f * f;
  }
  const rms = sampleCount > 0 ? Math.sqrt(sumSq / sampleCount) : 0;
  return { samples, rms };
}

export class GeminiLiveClient {
  private callbacks: GeminiLiveCallbacks;
  private ws: WebSocket | null = null;
  private mediaStream: MediaStream | null = null;
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private muteGainNode: GainNode | null = null;

  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private active = false;
  private wsInitialized = false;
  private intentionalClose = false;
  private currentState: AssistantState = "STANDBY";
  private reconnectAttempts = 0;
  private learnedSummary = "";
  private userApiKey = "";
  private micPermissionGranted = false;
  private talkOverEnabled = true;

  constructor(callbacks: GeminiLiveCallbacks, talkOverEnabled = true) {
    this.callbacks = callbacks;
    this.talkOverEnabled = talkOverEnabled;
  }

  public setTalkOverEnabled(enabled: boolean) {
    this.talkOverEnabled = enabled;
  }

  public isActive(): boolean {
    return this.active;
  }

  private setState(state: AssistantState) {
    this.currentState = state;
    this.callbacks.onStateChange(state);
  }

  public async startSession(apiKey: string, learnedNotes: string[] = []): Promise<void> {
    if (this.active) return;

    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      this.setState("ERROR");
      this.callbacks.onError(
        "Your personal Gemini API key is required before starting Gemini Live.",
        "MISSING_API_KEY"
      );
      return;
    }

    this.userApiKey = trimmedKey;
    this.intentionalClose = false;
    this.wsInitialized = false;
    this.reconnectAttempts = 0;
    this.learnedSummary = learnedNotes.slice(0, 6).join("; ");
    this.active = true;
    this.setState("CONNECTING");

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Microphone capture (getUserMedia) is unavailable in this browser.");
      }

      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      this.micPermissionGranted = true;

      const InputCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.inputCtx = new InputCtx({ sampleRate: 16000 });
      this.outputCtx = new InputCtx({ sampleRate: 24000 });
      if (this.inputCtx.state === "suspended") await this.inputCtx.resume();
      if (this.outputCtx.state === "suspended") await this.outputCtx.resume();

      this.setupAudioCapture();
      this.openWebSocket();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to initialize audio or microphone.";
      this.cleanupResources();
      this.active = false;
      this.setState("ERROR");
      this.callbacks.onError(msg);
    }
  }

  private setupAudioCapture() {
    if (!this.inputCtx || !this.mediaStream) return;

    this.sourceNode = this.inputCtx.createMediaStreamSource(this.mediaStream);
    this.processorNode = this.inputCtx.createScriptProcessor(2048, 1, 1);
    this.muteGainNode = this.inputCtx.createGain();
    this.muteGainNode.gain.value = 0;

    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.muteGainNode);
    this.muteGainNode.connect(this.inputCtx.destination);

    this.processorNode.onaudioprocess = (event) => {
      if (
        !this.active ||
        !this.wsInitialized ||
        !this.ws ||
        this.ws.readyState !== WebSocket.OPEN ||
        !this.inputCtx
      ) {
        return;
      }

      if (!this.talkOverEnabled && this.activeSources.size > 0) {
        return;
      }

      const raw = event.inputBuffer.getChannelData(0);
      const downsampled = downsampleTo16kHz(raw, this.inputCtx.sampleRate);

      let sumSq = 0;
      for (let i = 0; i < downsampled.length; i++) {
        sumSq += downsampled[i] * downsampled[i];
      }
      const rms = Math.sqrt(sumSq / downsampled.length);
      if (this.currentState === "LISTENING") {
        this.callbacks.onAudioLevel(Math.min(1, rms * 6));
      }

      const base64Pcm = float32ToPcm16Base64(downsampled);
      this.ws.send(JSON.stringify({ audio: base64Pcm }));
    };
  }

  private openWebSocket() {
    if (!this.active || this.intentionalClose) return;

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/live`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    this.wsInitialized = false;

    ws.onopen = () => {
      if (!this.active) return;
      this.reconnectAttempts = 0;
      // Send user's personal BYOK key in the initial WS frame (never in URL query parameters)
      ws.send(
        JSON.stringify({
          type: "init",
          apiKey: this.userApiKey,
          localTime: new Date().toLocaleString("en-IN"),
          learned: this.learnedSummary,
        })
      );
      this.wsInitialized = true;
      this.setState("CONNECTING");
    };

    ws.onmessage = async (event) => {
      if (!this.active) return;
      try {
        const msg = JSON.parse(event.data as string) as {
          type?: string;
          code?: string;
          audio?: string;
          text?: string;
          message?: string;
          id?: string;
          name?: string;
          args?: Record<string, unknown>;
        };

        switch (msg.type) {
          case "connected":
            this.setState("THINKING");
            break;

          case "audio":
            if (msg.audio) {
              this.enqueuePcmPlayback(msg.audio);
            }
            break;

          case "interrupted":
            this.clearPlaybackQueue();
            this.setState("INTERRUPTED");
            window.setTimeout(() => {
              if (this.active && this.currentState === "INTERRUPTED") {
                this.setState("LISTENING");
              }
            }, 220);
            break;

          case "turnComplete":
            if (this.activeSources.size === 0 && this.active) {
              this.setState("LISTENING");
              this.callbacks.onAudioLevel(0);
            }
            break;

          case "inputTranscript":
            if (msg.text) {
              this.callbacks.onTranscript?.("user", msg.text);
              if (this.activeSources.size === 0) {
                this.setState("THINKING");
              }
            }
            break;

          case "outputTranscript":
            if (msg.text) {
              this.callbacks.onTranscript?.("model", msg.text);
            }
            break;

          case "toolCall":
            if (msg.id && msg.name && this.callbacks.onToolCall) {
              const result = await this.callbacks.onToolCall({
                id: msg.id,
                name: msg.name,
                args: msg.args || {},
              });
              if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(
                  JSON.stringify({
                    type: "toolResponse",
                    id: msg.id,
                    name: msg.name,
                    result,
                  })
                );
              }
            }
            break;

          case "error":
            this.clearPlaybackQueue();
            this.setState("ERROR");
            this.callbacks.onError(msg.message || "Gemini Live API error.", msg.code);
            this.endSessionInternal(false);
            break;

          case "closed":
            if (!this.intentionalClose && this.active) {
              this.tryReconnect("Live session closed unexpectedly.");
            }
            break;
        }
      } catch {
        // ignore malformed frame
      }
    };

    ws.onerror = () => {
      if (!this.active || this.intentionalClose) return;
      this.tryReconnect("Network error connecting to Gemini Live.");
    };

    ws.onclose = (ev) => {
      this.wsInitialized = false;
      if (!this.active || this.intentionalClose) return;
      if (ev.code === 1008 || ev.code === 1011) {
        this.setState("ERROR");
        this.callbacks.onError(ev.reason || "Gemini Live rejected your API key or session.");
        this.endSessionInternal(false);
        return;
      }
      this.tryReconnect("Connection dropped.");
    };
  }

  private tryReconnect(reason: string) {
    if (!this.active || this.intentionalClose) return;
    if (this.reconnectAttempts >= 2) {
      this.setState("ERROR");
      this.callbacks.onError(`${reason} Could not reconnect to Gemini Live.`, "NETWORK_ERROR");
      this.endSessionInternal(false);
      return;
    }
    this.reconnectAttempts += 1;
    this.setState("CONNECTING");
    this.clearPlaybackQueue();
    const delay = this.reconnectAttempts * 1000;
    window.setTimeout(() => {
      if (this.active && !this.intentionalClose) {
        this.openWebSocket();
      }
    }, delay);
  }

  private enqueuePcmPlayback(base64Pcm: string) {
    if (!this.outputCtx || !this.active) return;

    const { samples, rms } = pcm16Base64ToFloat32(base64Pcm);
    if (samples.length === 0) return;

    const buffer = this.outputCtx.createBuffer(1, samples.length, 24000);
    buffer.getChannelData(0).set(samples);

    const source = this.outputCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.outputCtx.destination);

    const now = this.outputCtx.currentTime;
    if (this.nextStartTime < now) {
      this.nextStartTime = now + 0.015;
    }

    const scheduledStart = this.nextStartTime;
    this.nextStartTime = scheduledStart + buffer.duration;

    this.activeSources.add(source);
    this.setState("SPEAKING");
    this.callbacks.onAudioLevel(Math.min(1, rms * 4.5));

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0 && this.active && this.currentState === "SPEAKING") {
        this.setState("LISTENING");
        this.callbacks.onAudioLevel(0);
      }
    };

    source.start(scheduledStart);
  }

  public clearPlaybackQueue() {
    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // already stopped
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
    this.callbacks.onAudioLevel(0);
  }

  public sendTextTurn(text: string) {
    if (this.ws && this.wsInitialized && this.ws.readyState === WebSocket.OPEN && text.trim()) {
      this.setState("THINKING");
      this.ws.send(JSON.stringify({ type: "text", text: text.trim() }));
    }
  }

  public hasGrantedMicPermission(): boolean {
    return this.micPermissionGranted;
  }

  public endSession(reason = "Conversation ended") {
    this.intentionalClose = true;
    this.userApiKey = "";
    this.endSessionInternal(true, reason);
  }

  private endSessionInternal(resetToStandby: boolean, reason?: string) {
    this.active = false;
    this.wsInitialized = false;
    this.cleanupResources();
    if (resetToStandby) {
      this.setState("STANDBY");
      this.callbacks.onEnded(reason);
    }
  }

  private cleanupResources() {
    this.clearPlaybackQueue();

    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close(1000, "User ended session");
        }
      } catch {
        // ignore
      }
      this.ws = null;
    }

    if (this.processorNode) {
      try {
        this.processorNode.onaudioprocess = null;
        this.processorNode.disconnect();
      } catch {
        // ignore
      }
      this.processorNode = null;
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }

    if (this.muteGainNode) {
      try {
        this.muteGainNode.disconnect();
      } catch {
        // ignore
      }
      this.muteGainNode = null;
    }

    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.mediaStream = null;
    }

    if (this.inputCtx) {
      void this.inputCtx.close().catch(() => {});
      this.inputCtx = null;
    }

    if (this.outputCtx) {
      void this.outputCtx.close().catch(() => {});
      this.outputCtx = null;
    }
  }
}
