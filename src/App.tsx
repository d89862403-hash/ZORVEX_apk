import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePWAInstall } from "./hooks/usePWAInstall";
import { parseAndExecuteLocalCommand } from "./services/commandEngine";
import { GeminiLiveClient } from "./services/geminiLiveClient";
import {
  getBatteryStatus,
  isAndroidNative,
  speakResponse,
  stopSpeakingNow,
  toggleFlashlight,
} from "./services/nativeBridge";
import {
  loadEncryptedWebKey,
  maskApiKey,
  removeEncryptedWebKey,
  saveEncryptedWebKey,
} from "./services/webKeyVault";
import {
  ActionSource,
  ActiveTimer,
  ActivityEntry,
  AndroidFullStatus,
  AssistantState,
  CustomRoutine,
  GeminiKeyStatus,
  NavPage,
  PendingApproval,
  ReminderEntry,
  ZorvexSettings,
} from "./types/zorvex";

const DEFAULT_ROUTINES: CustomRoutine[] = [
  {
    id: "good-morning",
    name: "☀ Good morning",
    voiceTrigger: "good morning",
    steps: ["Check time & date", "Check battery level", "Summarize active reminders"],
    builtIn: true,
  },
];

const DEFAULT_SETTINGS: ZorvexSettings = {
  talkOverZorvex: true,
  waveToInterrupt: false,
  floatingOrb: false,
  missedNotifications: false,
  wakeWord: false,
  backgroundRunning: false,
  localCommands: true,
  phoneSpeechService: false,
  learningEnabled: false,
};

const STORAGE_KEYS = {
  activity: "zorvex_activity_v1",
  routines: "zorvex_routines_v1",
  settings: "zorvex_settings_v1",
  learned: "zorvex_learned_v1",
  reminders: "zorvex_reminders_v1",
};

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning.";
  if (hour < 17) return "Good afternoon.";
  return "Good evening.";
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

type ModalType =
  | null
  | { type: "prompt"; mode: "assistant" | "songs" | "screen" | "reminder"; title: string; placeholder: string }
  | { type: "routine" }
  | { type: "approval"; approval: PendingApproval }
  | { type: "info"; title: string; body: string[]; badge?: string }
  | { type: "android_build" }
  | { type: "gemini_setup"; initialEdit?: boolean };

export default function App() {
  const [page, setPage] = useState<NavPage>("home");
  const [assistantState, setAssistantState] = useState<AssistantState>("STANDBY");
  const [toastMsg, setToastMsg] = useState<string>("");
  const [toastVisible, setToastVisible] = useState<boolean>(false);
  const [torchOn, setTorchOn] = useState<boolean>(false);
  const [lastReply, setLastReply] = useState<{
    text: string;
    source: ActionSource;
    error?: boolean;
    actionUrl?: string;
    actionLabel?: string;
  } | null>(null);

  const [activity, setActivity] = useState<ActivityEntry[]>(() => loadJson(STORAGE_KEYS.activity, []));
  const [routines, setRoutines] = useState<CustomRoutine[]>(() => loadJson(STORAGE_KEYS.routines, DEFAULT_ROUTINES));
  const [settings, setSettings] = useState<ZorvexSettings>(() => loadJson(STORAGE_KEYS.settings, DEFAULT_SETTINGS));
  const [learnedNotes, setLearnedNotes] = useState<string[]>(() => loadJson(STORAGE_KEYS.learned, []));
  const [reminders, setReminders] = useState<ReminderEntry[]>(() => loadJson(STORAGE_KEYS.reminders, []));
  const [timers, setTimers] = useState<ActiveTimer[]>([]);

  const [modal, setModal] = useState<ModalType>(null);
  const [promptInput, setPromptInput] = useState<string>("");
  const [screenContextInput, setScreenContextInput] = useState<string>("");

  const [routineName, setRoutineName] = useState<string>("");
  const [routineTrigger, setRoutineTrigger] = useState<string>("");
  const [routineStepsText, setRoutineStepsText] = useState<string>("Check time & date\nCheck battery level");

  const [approvalRecipient, setApprovalRecipient] = useState<string>("");
  const [approvalMessage, setApprovalMessage] = useState<string>("");
  const [approvalPhone, setApprovalPhone] = useState<string>("");
  const [approvalQuery, setApprovalQuery] = useState<string>("");

  const [backendStatus, setBackendStatus] = useState<{ checked: boolean; authMode: string; model: string }>({
    checked: false,
    authMode: "BYOK",
    model: "gemini-4-hydrogen",
  });
  const [keyStatus, setKeyStatus] = useState<GeminiKeyStatus>({
    checked: false,
    configured: false,
    validated: false,
    maskedKey: "",
    storageLabel: "Encrypted Browser Vault (AES-GCM 256)",
    validatedAt: null,
  });
  const [setupDismissed, setSetupDismissed] = useState<boolean>(false);
  const [apiKeyInput, setApiKeyInput] = useState<string>("");
  const [showApiKey, setShowApiKey] = useState<boolean>(false);
  const [editingKey, setEditingKey] = useState<boolean>(false);
  const [validatingKey, setValidatingKey] = useState<boolean>(false);
  const [savingKey, setSavingKey] = useState<boolean>(false);
  const [keyFeedback, setKeyFeedback] = useState<{ ok: boolean; message: string; errorCode?: string } | null>(null);
  const [androidManifestFiles, setAndroidManifestFiles] = useState<string[]>([]);

  const [audioLevel, setAudioLevel] = useState<number>(0);
  const [liveSessionActive, setLiveSessionActive] = useState<boolean>(false);
  const [liveTranscript, setLiveTranscript] = useState<string>("");
  const [downloadingZip, setDownloadingZip] = useState<boolean>(false);
  const [androidStatus, setAndroidStatus] = useState<AndroidFullStatus | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const liveClientRef = useRef<GeminiLiveClient | null>(null);
  const historyRef = useRef<Array<{ role: "user" | "model"; text: string }>>([]);
  const userApiKeyRef = useRef<string>("");
  const pendingKeyValidationRef = useRef<
    Map<string, (result: { ok: boolean; message: string; errorCode?: string; maskedKey?: string }) => void>
  >(new Map());

  const nativeAndroid = useMemo(() => isAndroidNative(), []);
  const pwa = usePWAInstall();

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    setToastVisible(true);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastVisible(false), 2600);
  }, []);

  const copyText = useCallback(
    async (text: string, label = "Link") => {
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          showToast(`${label} copied`);
          return;
        }
      } catch {
        // Fallback below if iframe permissions block Clipboard API
      }
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        showToast(ok ? `${label} copied` : `Could not copy automatically: ${text}`);
      } catch {
        showToast(`Open in browser: ${text}`);
      }
    },
    [showToast]
  );

  const handleDownloadAndroidZip = useCallback(async () => {
    if (downloadingZip) return;
    setDownloadingZip(true);
    try {
      const res = await fetch("/api/download-android-zip");
      if (!res.ok) {
        throw new Error(`Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "zorvex-android-project.zip";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      showToast("Downloaded zorvex-android-project.zip");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Download blocked by preview iframe";
      showToast(`${msg} — use Copy ZIP Link and open in Chrome`);
    } finally {
      setDownloadingZip(false);
    }
  }, [downloadingZip, showToast]);

  // Persist local non-sensitive state
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.activity, JSON.stringify(activity.slice(0, 40)));
    } catch {
      // ignore storage quota errors
    }
  }, [activity]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.routines, JSON.stringify(routines));
    } catch {
      // ignore
    }
  }, [routines]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify(settings));
    } catch {
      // ignore
    }
  }, [settings]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.learned, JSON.stringify(learnedNotes));
    } catch {
      // ignore
    }
  }, [learnedNotes]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.reminders, JSON.stringify(reminders));
    } catch {
      // ignore
    }
  }, [reminders]);

  // Check backend health & load user's encrypted BYOK key status
  const checkBackendHealth = useCallback(async () => {
    try {
      const res = await fetch("/api/health");
      if (!res.ok) throw new Error("Backend health check failed");
      const data = (await res.json()) as { authMode?: string; textModel?: string };
      setBackendStatus({
        checked: true,
        authMode: data.authMode || "BYOK",
        model: data.textModel || "gemini-4-hydrogen",
      });
      return data;
    } catch {
      setBackendStatus({ checked: true, authMode: "BYOK", model: "gemini-4-hydrogen" });
      return null;
    }
  }, []);

  const refreshKeyStatus = useCallback(async () => {
    if (nativeAndroid && window.ZorvexAndroid?.getGeminiKeyStatus) {
      try {
        const raw = JSON.parse(window.ZorvexAndroid.getGeminiKeyStatus()) as {
          configured?: boolean;
          validated?: boolean;
          maskedKey?: string;
          storage?: string;
        };
        setKeyStatus({
          checked: true,
          configured: Boolean(raw.configured),
          validated: Boolean(raw.validated),
          maskedKey: raw.maskedKey || "",
          storageLabel: raw.storage || "Android Keystore (AES-256-GCM)",
          validatedAt: null,
        });
        return;
      } catch {
        // fall through
      }
    }

    const record = await loadEncryptedWebKey();
    if (record && record.apiKey) {
      userApiKeyRef.current = record.apiKey;
      setKeyStatus({
        checked: true,
        configured: true,
        validated: record.validated,
        maskedKey: record.maskedKey,
        storageLabel: record.storageLabel,
        validatedAt: record.validatedAt,
      });
    } else {
      userApiKeyRef.current = "";
      setKeyStatus({
        checked: true,
        configured: false,
        validated: false,
        maskedKey: "",
        storageLabel: nativeAndroid ? "Android Keystore (AES-256-GCM)" : "Encrypted Browser Vault (AES-GCM 256)",
        validatedAt: null,
      });
    }
  }, [nativeAndroid]);

  const applyAndroidStatus = useCallback((st: AndroidFullStatus) => {
    setAndroidStatus(st);
    setSettings((prev) => ({
      ...prev,
      talkOverZorvex: st.talkOverEnabled ?? prev.talkOverZorvex,
      waveToInterrupt: Boolean(st.waveInterruptAvailable && st.waveInterruptEnabled),
      floatingOrb: Boolean(st.floatingOrbRunning),
      missedNotifications: Boolean(st.notificationListenerPermitted && st.notificationListenerConnected),
      wakeWord: Boolean(st.wakeWordEnabled),
      backgroundRunning: Boolean(st.backgroundRunning),
      localCommands: st.localCommandsEnabled ?? prev.localCommands,
      phoneSpeechService: Boolean(st.phoneSpeechAvailable && st.phoneSpeechEnabled),
      learningEnabled: st.learningEnabled ?? prev.learningEnabled,
    }));
    if (Array.isArray(st.learnedNotes)) {
      setLearnedNotes(st.learnedNotes);
    }
  }, []);

  const refreshAndroidStatus = useCallback(
    (notify = false) => {
      if (!nativeAndroid || !window.ZorvexAndroid?.getFullStatusJson) return;
      try {
        const parsed = JSON.parse(window.ZorvexAndroid.getFullStatusJson()) as AndroidFullStatus;
        applyAndroidStatus(parsed);
        if (notify) showToast("Android permissions & services refreshed");
      } catch {
        // ignore malformed JSON
      }
    },
    [applyAndroidStatus, nativeAndroid, showToast]
  );

  useEffect(() => {
    void checkBackendHealth();
    void refreshKeyStatus();
    refreshAndroidStatus(false);
  }, [checkBackendHealth, refreshAndroidStatus, refreshKeyStatus]);

  useEffect(() => {
    window.onAndroidKeyValidationResult = (resultJson: string) => {
      try {
        const parsed = JSON.parse(resultJson) as {
          requestId?: string;
          ok?: boolean;
          message?: string;
          errorCode?: string;
          maskedKey?: string;
        };
        const resolver = parsed.requestId ? pendingKeyValidationRef.current.get(parsed.requestId) : undefined;
        if (resolver && parsed.requestId) {
          pendingKeyValidationRef.current.delete(parsed.requestId);
          resolver({
            ok: Boolean(parsed.ok),
            message: parsed.message || "Validation completed.",
            errorCode: parsed.errorCode,
            maskedKey: parsed.maskedKey,
          });
        }
      } catch {
        // ignore malformed bridge JSON
      }
    };
    window.onAndroidShowApiKeySetup = () => {
      setSetupDismissed(false);
      setModal({ type: "gemini_setup", initialEdit: true });
    };
    window.onAndroidStatusChanged = (fullStatusJson: string) => {
      try {
        const parsed = JSON.parse(fullStatusJson) as AndroidFullStatus;
        applyAndroidStatus(parsed);
      } catch {
        // ignore malformed bridge JSON
      }
    };
    window.onAndroidFeatureMessage = (message: string) => {
      if (message) showToast(message);
    };
    return () => {
      delete window.onAndroidKeyValidationResult;
      delete window.onAndroidShowApiKeySetup;
      delete window.onAndroidStatusChanged;
      delete window.onAndroidFeatureMessage;
    };
  }, [applyAndroidStatus, showToast]);

  // Active timers countdown
  useEffect(() => {
    if (timers.length === 0) return;
    const id = window.setInterval(() => {
      setTimers((prev) => {
        const next: ActiveTimer[] = [];
        for (const t of prev) {
          if (t.remainingSeconds <= 1) {
            showToast(`Timer complete: ${t.label}`);
            speakResponse(`${t.label} complete ho gaya hai.`, "hi-IN");
          } else {
            next.push({ ...t, remainingSeconds: t.remainingSeconds - 1 });
          }
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [timers.length, showToast]);

  const logActivity = useCallback(
    (actionName: string, status: ActivityEntry["status"], source: ActionSource) => {
      const entry: ActivityEntry = {
        id: crypto.randomUUID(),
        actionName,
        timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        status,
        source,
      };
      setActivity((prev) => [entry, ...prev].slice(0, 40));
    },
    []
  );

  const recordLearnedPreference = useCallback(
    (note: string) => {
      if (!settings.learningEnabled) return;
      setLearnedNotes((prev) => (prev.includes(note) ? prev : [note, ...prev].slice(0, 15)));
      if (nativeAndroid && window.ZorvexAndroid?.recordLearnedPreference) {
        window.ZorvexAndroid.recordLearnedPreference(note);
      }
    },
    [nativeAndroid, settings.learningEnabled]
  );

  const speakAndFinish = useCallback(
    (text: string, lang: string) => {
      if (!text.trim()) {
        setAssistantState("STANDBY");
        return;
      }
      setAssistantState("SPEAKING");
      speakResponse(text, lang, () => {
        setAssistantState((curr) => (curr === "SPEAKING" ? "STANDBY" : curr));
      });
    },
    []
  );

  const executeRoutine = useCallback(
    async (routine: CustomRoutine) => {
      setAssistantState("THINKING");
      const summaryParts: string[] = [];
      for (const step of routine.steps) {
        const lower = step.toLowerCase();
        if (lower.includes("time") || lower.includes("date")) {
          const now = new Date();
          summaryParts.push(
            `Time is ${now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })} on ${now.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" })}`
          );
        } else if (lower.includes("battery")) {
          const bat = await getBatteryStatus();
          summaryParts.push(bat.message);
        } else if (lower.includes("reminder")) {
          summaryParts.push(
            reminders.length > 0 ? `${reminders.length} active reminder(s)` : "No pending reminders"
          );
        } else {
          summaryParts.push(step);
        }
      }

      const reply = `${routine.name}: ${summaryParts.join(" · ")}`;
      setLastReply({ text: reply, source: "ROUTINE" });
      logActivity(`Executed routine: ${routine.name}`, "Done", "ROUTINE");
      recordLearnedPreference(`Runs routine "${routine.name}"`);
      showToast(`Routine done: ${routine.name}`);
      speakAndFinish(reply, "en-IN");
    },
    [logActivity, recordLearnedPreference, reminders.length, showToast, speakAndFinish]
  );

  const isKeyReady =
    keyStatus.checked &&
    keyStatus.configured &&
    keyStatus.validated &&
    (nativeAndroid || Boolean(userApiKeyRef.current));

  const validateKeyWithBackend = useCallback(
    async (
      candidateKey: string,
      saveOnSuccess: boolean,
      useStoredOnAndroid = false
    ): Promise<{ ok: boolean; message: string; errorCode?: string; maskedKey?: string }> => {
      if (nativeAndroid && window.ZorvexAndroid) {
        const reqId = crypto.randomUUID();
        return new Promise((resolve) => {
          const timeoutId = window.setTimeout(() => {
            pendingKeyValidationRef.current.delete(reqId);
            resolve({
              ok: false,
              message: "Network timeout while validating your Gemini API key.",
              errorCode: "NETWORK_ERROR",
            });
          }, 22000);

          pendingKeyValidationRef.current.set(reqId, (res) => {
            window.clearTimeout(timeoutId);
            resolve(res);
          });

          if (useStoredOnAndroid && window.ZorvexAndroid?.validateStoredGeminiKey) {
            window.ZorvexAndroid.validateStoredGeminiKey(reqId);
          } else if (window.ZorvexAndroid?.validateAndSaveGeminiKey) {
            window.ZorvexAndroid.validateAndSaveGeminiKey(reqId, candidateKey, saveOnSuccess);
          } else {
            window.clearTimeout(timeoutId);
            pendingKeyValidationRef.current.delete(reqId);
            resolve({ ok: false, message: "Android Keystore bridge unavailable.", errorCode: "BRIDGE_ERROR" });
          }
        });
      }

      try {
        const res = await fetch("/api/gemini/validate-key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-gemini-api-key": candidateKey.trim(),
          },
        });
        const data = (await res.json()) as {
          valid?: boolean;
          error?: string;
          message?: string;
        };
        if (!res.ok || !data.valid) {
          return {
            ok: false,
            errorCode: data.error || `HTTP_${res.status}`,
            message: data.message || `Key validation failed (${res.status}).`,
          };
        }
        return {
          ok: true,
          message: data.message || "Gemini API key validated successfully.",
          maskedKey: maskApiKey(candidateKey),
        };
      } catch (err) {
        return {
          ok: false,
          errorCode: "NETWORK_ERROR",
          message:
            err instanceof Error
              ? `Network failure validating key: ${err.message}`
              : "Network failure validating Gemini API key.",
        };
      }
    },
    [nativeAndroid]
  );

  const handleValidateKey = useCallback(
    async (validateExistingStored = false) => {
      if (validatingKey || savingKey) return;
      const candidate = validateExistingStored ? userApiKeyRef.current : apiKeyInput.trim();
      if (!validateExistingStored && !candidate) {
        setKeyFeedback({ ok: false, errorCode: "MISSING_API_KEY", message: "Please enter your personal Gemini API key first." });
        return;
      }
      if (validateExistingStored && !nativeAndroid && !candidate) {
        setKeyFeedback({ ok: false, errorCode: "MISSING_API_KEY", message: "No saved Gemini API key found." });
        return;
      }

      setValidatingKey(true);
      setKeyFeedback(null);
      const result = await validateKeyWithBackend(candidate, false, validateExistingStored && nativeAndroid);
      setValidatingKey(false);

      setKeyFeedback(result);
      if (validateExistingStored) {
        if (!nativeAndroid && candidate) {
          await saveEncryptedWebKey(candidate, result.ok);
        }
        await refreshKeyStatus();
      }
      showToast(result.message);
    },
    [apiKeyInput, nativeAndroid, refreshKeyStatus, savingKey, showToast, validateKeyWithBackend, validatingKey]
  );

  const handleSaveKey = useCallback(async () => {
    if (savingKey || validatingKey) return;
    const candidate = apiKeyInput.trim();
    if (!candidate) {
      setKeyFeedback({
        ok: false,
        errorCode: "MISSING_API_KEY",
        message: "Please enter your personal Gemini API key before saving.",
      });
      return;
    }

    setSavingKey(true);
    setKeyFeedback(null);
    const result = await validateKeyWithBackend(candidate, true, false);
    if (!result.ok) {
      setSavingKey(false);
      setKeyFeedback(result);
      showToast(result.message);
      return;
    }

    if (!nativeAndroid) {
      await saveEncryptedWebKey(candidate, true);
      userApiKeyRef.current = candidate;
    }

    await refreshKeyStatus();
    setSavingKey(false);
    setApiKeyInput("");
    setEditingKey(false);
    setShowApiKey(false);
    setSetupDismissed(true);
    setKeyFeedback({ ok: true, message: "Your Gemini API key is validated and saved securely." });
    logActivity("Configured personal Gemini API key", "Done", "GEMINI");
    showToast("Gemini API key saved & validated");
    if (modal?.type === "gemini_setup") {
      setModal(null);
    }
  }, [
    apiKeyInput,
    logActivity,
    modal?.type,
    nativeAndroid,
    refreshKeyStatus,
    savingKey,
    showToast,
    validateKeyWithBackend,
    validatingKey,
  ]);

  const handleRemoveKey = useCallback(async () => {
    if (liveClientRef.current) {
      liveClientRef.current.endSession("API key removed");
      liveClientRef.current = null;
    }
    if (nativeAndroid && window.ZorvexAndroid?.endLiveSession) {
      window.ZorvexAndroid.endLiveSession();
    }
    setLiveSessionActive(false);
    setAudioLevel(0);
    setAssistantState("STANDBY");
    userApiKeyRef.current = "";
    historyRef.current = [];
    setApiKeyInput("");
    setEditingKey(true);
    setShowApiKey(false);

    if (nativeAndroid && window.ZorvexAndroid?.removeGeminiKey) {
      window.ZorvexAndroid.removeGeminiKey();
    } else {
      await removeEncryptedWebKey();
    }

    await refreshKeyStatus();
    setKeyFeedback({ ok: false, message: "Gemini API key removed. Enter a personal key to re-enable Gemini AI." });
    logActivity("Removed personal Gemini API key", "Done", "GEMINI");
    showToast("Gemini API key removed");
  }, [logActivity, nativeAndroid, refreshKeyStatus, showToast]);

  const openGeminiKeyManager = useCallback((startEditing = false) => {
    setKeyFeedback(null);
    setApiKeyInput("");
    setShowApiKey(false);
    setEditingKey(startEditing);
    setModal({ type: "gemini_setup", initialEdit: startEditing });
  }, []);

  const requireValidatedKey = useCallback(
    (featureLabel = "Gemini AI"): boolean => {
      if (isKeyReady) return true;
      const msg = keyStatus.configured
        ? `Validate your personal Gemini API key before using ${featureLabel}.`
        : `Enter and validate your own Gemini API key to unlock ${featureLabel}.`;
      setKeyFeedback({ ok: false, message: msg, errorCode: "BYOK_KEY_REQUIRED" });
      showToast(msg);
      openGeminiKeyManager(!keyStatus.configured);
      return false;
    },
    [isKeyReady, keyStatus.configured, openGeminiKeyManager, showToast]
  );

  const queryGemini = useCallback(
    async (
      prompt: string,
      mode: "assistant" | "songs" | "screen" | "reminder" | "missed_notifications" = "assistant",
      extraScreenSummary?: string
    ) => {
      if (!requireValidatedKey("Gemini AI")) return;

      setAssistantState("THINKING");
      try {
        const bat = await getBatteryStatus();
        const res = await fetch("/api/gemini/chat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-gemini-api-key": userApiKeyRef.current,
          },
          body: JSON.stringify({
            prompt,
            mode,
            context: {
              localTime: new Date().toLocaleString("en-IN"),
              batteryLevel: bat.ok ? bat.message : "Unavailable in browser",
              screenSummary: extraScreenSummary || undefined,
              learnedNotes: settings.learningEnabled ? learnedNotes : [],
            },
            history: historyRef.current,
          }),
        });

        const data = (await res.json()) as {
          error?: string;
          message?: string;
          reply?: string;
          language?: string;
          actionType?: string;
          actionTitle?: string;
          actionPayload?: string;
        };

        if (!res.ok || !data.reply) {
          const errMsg = data.message || `Gemini request failed (${res.status})`;
          if (
            res.status === 401 ||
            data.error === "INVALID_API_KEY" ||
            data.error === "MISSING_API_KEY" ||
            data.error === "API_KEY_PERMISSION_DENIED"
          ) {
            if (!nativeAndroid && userApiKeyRef.current) {
              await saveEncryptedWebKey(userApiKeyRef.current, false);
              await refreshKeyStatus();
            }
          }
          setLastReply({ text: errMsg, source: "GEMINI", error: true });
          logActivity(`Gemini error (${data.error || res.status})`, "Error", "GEMINI");
          showToast(errMsg);
          setAssistantState("STANDBY");
          return;
        }

        historyRef.current = [
          ...historyRef.current.slice(-4),
          { role: "user", text: prompt },
          { role: "model", text: data.reply },
        ];

        if (data.actionType === "REMINDER" || mode === "reminder") {
          const remText = data.actionPayload?.trim() || prompt;
          setReminders((prev) => [
            { id: crypto.randomUUID(), text: remText, createdAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) },
            ...prev,
          ]);
        }

        if (/[\u0900-\u097F]/.test(prompt) || /\b(kya|hai|hain|karo|baje|kitni|kaun|kaise)\b/i.test(prompt)) {
          recordLearnedPreference("Understands English + Hinglish responses");
        }

        setLastReply({ text: data.reply, source: "GEMINI" });
        logActivity(data.actionTitle || "Gemini AI query completed", "Done", "GEMINI");
        speakAndFinish(data.reply, data.language || "en-IN");
      } catch (err) {
        const msg =
          err instanceof Error
            ? `Network failure reaching Gemini: ${err.message}`
            : "Network error connecting to Gemini backend";
        setLastReply({ text: msg, source: "GEMINI", error: true });
        logActivity("Gemini network failure", "Error", "GEMINI");
        showToast(msg);
        setAssistantState("STANDBY");
      }
    },
    [
      learnedNotes,
      logActivity,
      nativeAndroid,
      recordLearnedPreference,
      refreshKeyStatus,
      requireValidatedKey,
      settings.learningEnabled,
      showToast,
      speakAndFinish,
    ]
  );

  const handleUserCommand = useCallback(
    async (rawText: string) => {
      const trimmed = rawText.trim();
      if (!trimmed) return;

      const localOutcome = await parseAndExecuteLocalCommand(trimmed, {
        localCommandsEnabled: settings.localCommands,
        routines,
        torchCurrentlyOn: torchOn,
      });

      if (localOutcome) {
        if (localOutcome.stopCommand) {
          setAssistantState("STANDBY");
          setLastReply({ text: localOutcome.reply, source: "LOCAL" });
          logActivity(localOutcome.actionName, "Done", "LOCAL");
          showToast("Stopped");
          return;
        }

        if (localOutcome.openGeminiPrompt) {
          if (!requireValidatedKey("Gemini AI")) return;
          setAssistantState("STANDBY");
          setPromptInput("");
          setModal({
            type: "prompt",
            mode: "assistant",
            title: "Ask Gemini",
            placeholder: "Ask in English, Hindi or Hinglish…",
          });
          speakAndFinish(localOutcome.spokenReply || localOutcome.reply, localOutcome.language);
          return;
        }

        if (localOutcome.geminiForwardPrompt) {
          await queryGemini(localOutcome.geminiForwardPrompt, "assistant");
          return;
        }

        if (localOutcome.runRoutine) {
          await executeRoutine(localOutcome.runRoutine);
          return;
        }

        if (localOutcome.pendingApproval) {
          const ap = localOutcome.pendingApproval;
          setApprovalRecipient(ap.recipient || "");
          setApprovalMessage(ap.message || "");
          setApprovalPhone(ap.phoneNumber || "");
          setApprovalQuery(ap.query || "");
          setModal({ type: "approval", approval: ap });
          setLastReply({ text: localOutcome.reply, source: "APPROVAL" });
          logActivity(localOutcome.actionName, "Pending OK", "APPROVAL");
          speakAndFinish(localOutcome.spokenReply || localOutcome.reply, localOutcome.language);
          return;
        }

        if (localOutcome.timerSeconds && localOutcome.timerLabel) {
          setTimers((prev) => [
            ...prev,
            {
              id: crypto.randomUUID(),
              label: localOutcome.timerLabel!,
              remainingSeconds: localOutcome.timerSeconds!,
              totalSeconds: localOutcome.timerSeconds!,
            },
          ]);
        }

        if (localOutcome.actionName.includes("Flashlight ON") && localOutcome.status === "Done") setTorchOn(true);
        if (localOutcome.actionName.includes("Flashlight OFF") && localOutcome.status === "Done") setTorchOn(false);

        setLastReply({
          text: localOutcome.reply,
          source: localOutcome.source,
          error: localOutcome.status === "Restricted",
          actionUrl: localOutcome.actionUrl,
          actionLabel: localOutcome.actionLabel,
        });
        logActivity(localOutcome.actionName, localOutcome.status, localOutcome.source);
        showToast(localOutcome.reply);
        if (localOutcome.spokenReply) {
          speakAndFinish(localOutcome.spokenReply, localOutcome.language);
        } else {
          setAssistantState("STANDBY");
        }
        return;
      }

      // Otherwise route natural language to Gemini securely
      await queryGemini(trimmed, "assistant");
    },
    [
      executeRoutine,
      logActivity,
      queryGemini,
      requireValidatedKey,
      routines,
      settings.localCommands,
      showToast,
      speakAndFinish,
      torchOn,
    ]
  );

  const endLiveConversation = useCallback(
    (silent = false) => {
      if (nativeAndroid && window.ZorvexAndroid?.endLiveSession) {
        window.ZorvexAndroid.endLiveSession();
      }
      if (liveClientRef.current) {
        liveClientRef.current.endSession("Conversation ended");
        liveClientRef.current = null;
      }
      setLiveSessionActive(false);
      setAudioLevel(0);
      setAssistantState("STANDBY");
      if (!silent) {
        logActivity("Ended Gemini Live conversation", "Done", "LIVE");
        showToast("Conversation ended · Microphone stopped");
      }
    },
    [logActivity, nativeAndroid, showToast]
  );

  useEffect(() => {
    return () => {
      liveClientRef.current?.endSession("Unmounted");
    };
  }, []);

  // Wire native Android Live & sensor callbacks when running inside Android APK WebView
  useEffect(() => {
    window.onAndroidLiveState = (state: AssistantState) => {
      setAssistantState(state);
      if (state === "STANDBY" || state === "ERROR") {
        setLiveSessionActive(false);
        setAudioLevel(0);
      } else {
        setLiveSessionActive(true);
      }
    };
    window.onAndroidLiveAudioLevel = (level: number) => {
      setAudioLevel(Math.max(0, Math.min(1, level)));
    };
    window.onAndroidLiveTranscript = (_role: "user" | "model", text: string) => {
      setLiveTranscript(text);
    };
    window.onAndroidLiveError = (error: string) => {
      setAssistantState("ERROR");
      setLiveSessionActive(false);
      setAudioLevel(0);
      setLastReply({ text: error, source: "LIVE", error: true });
      showToast(error);
    };
    window.onAndroidWaveInterrupt = () => {
      if (liveClientRef.current?.isActive()) {
        liveClientRef.current.clearPlaybackQueue();
        setAssistantState("INTERRUPTED");
        window.setTimeout(() => setAssistantState("LISTENING"), 220);
      } else {
        stopSpeakingNow();
        setAssistantState("STANDBY");
      }
      showToast("Wave detected — interrupted");
    };
    return () => {
      delete window.onAndroidLiveState;
      delete window.onAndroidLiveAudioLevel;
      delete window.onAndroidLiveTranscript;
      delete window.onAndroidLiveError;
      delete window.onAndroidWaveInterrupt;
    };
  }, [showToast]);

  const startLiveConversation = useCallback(async () => {
    if (!requireValidatedKey("Gemini Live")) return;

    // If already in a Live session, tapping the orb interrupts if speaking or stays listening
    if (liveSessionActive) {
      if (assistantState === "SPEAKING" && liveClientRef.current) {
        liveClientRef.current.clearPlaybackQueue();
        setAssistantState("INTERRUPTED");
        window.setTimeout(() => setAssistantState("LISTENING"), 200);
        return;
      }
      showToast("Live conversation is active — tap End Conversation to close");
      return;
    }

    if (nativeAndroid && settings.phoneSpeechService && window.ZorvexAndroid?.startPhoneSpeechRecognition) {
      const raw = window.ZorvexAndroid.startPhoneSpeechRecognition("en-IN");
      try {
        const res = JSON.parse(raw) as { ok?: boolean; message?: string };
        if (res.message) showToast(res.message);
        if (res.ok) {
          setAssistantState("LISTENING");
          logActivity("Started Phone Speech Recognition", "Done", "LOCAL");
        }
      } catch {
        // ignore
      }
      return;
    }

    if (nativeAndroid && window.ZorvexAndroid?.startLiveSession) {
      const raw = window.ZorvexAndroid.startLiveSession();
      if (typeof raw === "string" && raw.trim().startsWith("{")) {
        try {
          const res = JSON.parse(raw) as { ok?: boolean; message?: string };
          if (!res.ok) {
            if (res.message) showToast(res.message);
            return;
          }
        } catch {
          // fall through
        }
      }
      setLiveSessionActive(true);
      setAssistantState("CONNECTING");
      setLastReply(null);
      logActivity("Started Gemini Live session", "Done", "LIVE");
      return;
    }

    const client = new GeminiLiveClient({
      onStateChange: (state) => {
        setAssistantState(state);
        if (state === "STANDBY" || state === "ERROR") {
          setLiveSessionActive(false);
          setAudioLevel(0);
        } else {
          setLiveSessionActive(true);
        }
      },
      onAudioLevel: (lvl) => setAudioLevel(lvl),
      onTranscript: (role, text) => {
        setLiveTranscript(text);
        if (role === "model" && text.trim()) {
          setLastReply((prev) => ({
            text,
            source: "LIVE",
            actionUrl: prev?.actionUrl,
            actionLabel: prev?.actionLabel,
          }));
        }
      },
      onToolCall: async ({ name, args }) => {
        if (name === "create_reminder") {
          const reminderText = String(args.reminderText || "").trim();
          if (reminderText) {
            setReminders((prev) => [
              {
                id: crypto.randomUUID(),
                text: reminderText,
                createdAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
              },
              ...prev,
            ]);
            logActivity(`Reminder saved: ${reminderText}`, "Done", "LIVE");
            return { ok: true, message: `Reminder saved: ${reminderText}` };
          }
        }
        if (name === "execute_device_action") {
          const cmd = String(args.command || "").trim();
          const outcome = await parseAndExecuteLocalCommand(cmd, {
            localCommandsEnabled: settings.localCommands,
            routines,
            torchCurrentlyOn: torchOn,
          });
          if (outcome) {
            if (outcome.timerSeconds && outcome.timerLabel) {
              setTimers((prev) => [
                ...prev,
                {
                  id: crypto.randomUUID(),
                  label: outcome.timerLabel!,
                  remainingSeconds: outcome.timerSeconds!,
                  totalSeconds: outcome.timerSeconds!,
                },
              ]);
            }
            if (outcome.actionName.includes("Flashlight ON") && outcome.status === "Done") setTorchOn(true);
            if (outcome.actionName.includes("Flashlight OFF") && outcome.status === "Done") setTorchOn(false);
            if (outcome.actionUrl && outcome.actionLabel) {
              setLastReply({
                text: outcome.reply,
                source: outcome.source,
                actionUrl: outcome.actionUrl,
                actionLabel: outcome.actionLabel,
              });
            }
            logActivity(outcome.actionName, outcome.status, outcome.source);
            return {
              ok: outcome.status === "Done",
              message: outcome.reply,
              webLaunchUrl: outcome.actionUrl || "",
              webLaunchLabel: outcome.actionLabel || "",
            };
          }
        }
        return { ok: false, message: "Unsupported action" };
      },
      onError: (errMsg, errCode) => {
        if (
          errCode === "INVALID_API_KEY" ||
          errCode === "MISSING_API_KEY" ||
          errCode === "API_KEY_PERMISSION_DENIED"
        ) {
          if (!nativeAndroid && userApiKeyRef.current) {
            void saveEncryptedWebKey(userApiKeyRef.current, false).then(() => refreshKeyStatus());
          }
        }
        setLastReply({ text: errMsg, source: "LIVE", error: true });
        logActivity("Gemini Live connection error", "Error", "LIVE");
        showToast(errMsg);
      },
      onEnded: () => {
        setLiveSessionActive(false);
        setAudioLevel(0);
      },
    }, settings.talkOverZorvex);

    liveClientRef.current = client;
    setLastReply(null);
    setLiveTranscript("");
    logActivity("Started Gemini Live session", "Done", "LIVE");
    await client.startSession(userApiKeyRef.current, settings.learningEnabled ? learnedNotes : []);
  }, [
    assistantState,
    learnedNotes,
    liveSessionActive,
    logActivity,
    nativeAndroid,
    refreshKeyStatus,
    requireValidatedKey,
    routines,
    settings.learningEnabled,
    settings.localCommands,
    settings.phoneSpeechService,
    settings.talkOverZorvex,
    showToast,
    torchOn,
  ]);

  const handleQuickTorch = () => {
    const next = !torchOn;
    const res = toggleFlashlight(next);
    if (res.ok) setTorchOn(next);
    logActivity(next ? "Flashlight ON" : "Flashlight OFF", res.ok ? "Done" : "Restricted", "LOCAL");
    showToast(res.message);
  };

  const handleQuickBattery = async () => {
    const res = await getBatteryStatus();
    logActivity("Checked battery status", res.ok ? "Done" : "Restricted", "LOCAL");
    showToast(res.message);
    if (res.ok) setLastReply({ text: res.message, source: "LOCAL" });
  };

  const handleQuickTime = () => {
    const now = new Date();
    const formatted = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const date = now.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
    const msg = `${formatted} · ${date}`;
    logActivity("Checked current time", "Done", "LOCAL");
    showToast(msg);
    setLastReply({ text: msg, source: "LOCAL" });
  };

  const handleCreateRoutine = (e: React.FormEvent) => {
    e.preventDefault();
    const name = routineName.trim();
    const trigger = routineTrigger.trim() || name.toLowerCase();
    const steps = routineStepsText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!name || steps.length === 0) {
      showToast("Enter a routine name and at least one step");
      return;
    }
    const created: CustomRoutine = {
      id: crypto.randomUUID(),
      name,
      voiceTrigger: trigger,
      steps,
    };
    setRoutines((prev) => [...prev, created]);
    logActivity(`Created routine: ${name}`, "Done", "ROUTINE");
    setRoutineName("");
    setRoutineTrigger("");
    setModal(null);
    showToast(`Routine "${name}" saved`);
  };

  const handleApproveSensitiveTask = () => {
    if (!modal || modal.type !== "approval") return;
    const ap = modal.approval;

    if (ap.type === "WHATSAPP") {
      const rec = approvalRecipient.trim() || "Contact";
      const msg = approvalMessage.trim();
      if (nativeAndroid && window.ZorvexAndroid?.sendWhatsAppDraft) {
        const res = JSON.parse(window.ZorvexAndroid.sendWhatsAppDraft(rec, msg)) as { ok: boolean; message: string };
        logActivity(`WhatsApp draft opened (${rec})`, res.ok ? "Done" : "Restricted", "APPROVAL");
        showToast(res.message);
      } else {
        const waUrl = `https://wa.me/?text=${encodeURIComponent(msg ? `${rec}: ${msg}` : "Hello")}`;
        logActivity(`WhatsApp draft prepared (${rec})`, "Done", "APPROVAL");
        showToast("WhatsApp draft approved — ready on Android WhatsApp intent");
        setLastReply({
          text: `Approved WhatsApp draft for ${rec}: "${msg}". On Android, this launches WhatsApp directly (${waUrl}).`,
          source: "APPROVAL",
        });
      }
    } else if (ap.type === "CALL") {
      const target = approvalPhone.trim() || "Contact";
      if (nativeAndroid && window.ZorvexAndroid?.openDialer) {
        const res = JSON.parse(window.ZorvexAndroid.openDialer(target)) as { ok: boolean; message: string };
        logActivity(`Opened phone dialer (${target})`, res.ok ? "Done" : "Restricted", "APPROVAL");
        showToast(res.message);
      } else {
        logActivity(`Phone dialer prepared (${target})`, "Done", "APPROVAL");
        showToast(`Dialer approved for ${target} (opens Android Dialer in APK)`);
      }
    } else if (ap.type === "TICKET") {
      const q = approvalQuery.trim() || "Movie tickets tonight";
      setModal(null);
      void queryGemini(
        `Help compare movie ticket options for: ${q}. Remind user that payment needs manual confirmation.`,
        "assistant"
      );
      return;
    }

    setModal(null);
  };

  const openAndroidBuildModal = async () => {
    setModal({ type: "android_build" });
    try {
      const res = await fetch("/api/android-files");
      if (res.ok) {
        const data = (await res.json()) as { files: string[] };
        setAndroidManifestFiles(data.files);
      }
    } catch {
      // ignore
    }
  };

  const statusBadgeText =
    assistantState === "CONNECTING"
      ? "● CONNECTING LIVE"
      : assistantState === "LISTENING"
        ? "● LIVE LISTENING"
        : assistantState === "THINKING"
          ? "● THINKING"
          : assistantState === "SPEAKING"
            ? "● SPEAKING"
            : assistantState === "INTERRUPTED"
              ? "● INTERRUPTED"
              : assistantState === "ERROR"
                ? "● LIVE ERROR"
                : "● SYSTEM STANDBY";

  const statusBadgeClass = `status ${
    assistantState === "STANDBY" ? "" : assistantState.toLowerCase()
  }`;

  return (
    <>
      <div className="app">
        <header>
          <div className="brand">
            ZORVEX<span>.</span>
          </div>
          <div className={statusBadgeClass}>{statusBadgeText}</div>
        </header>

        <main>
          {/* HOME */}
          {page === "home" && (
            <section className="page active" id="home">
              <div className="eyebrow">Personal AI assistant</div>
              <h1>{getGreeting()}</h1>
              <p className="sub">Your assistant is ready when you are.</p>

              <div className="orb-wrap">
                <div
                  className={`orb ${assistantState.toLowerCase()}`}
                  style={{ "--orb-energy": audioLevel } as React.CSSProperties}
                  role="button"
                  tabIndex={0}
                  aria-label="ZORVEX AI Orb"
                  onClick={() => void startLiveConversation()}
                  onDoubleClick={() => {
                    setPromptInput("");
                    setModal({
                      type: "prompt",
                      mode: "assistant",
                      title: "Type to ZORVEX",
                      placeholder: "Ask Gemini or type a command (English / Hindi / Hinglish)…",
                    });
                  }}
                />
              </div>

              <div className="standby" id="state" style={assistantState === "ERROR" ? { color: "#ff8794" } : undefined}>
                {assistantState}
              </div>
              <div className="hint">
                {assistantState === "CONNECTING"
                  ? "Connecting to Gemini Live…"
                  : assistantState === "LISTENING"
                    ? "Live mic active · Speak naturally in English, Hindi or Hinglish"
                    : assistantState === "THINKING"
                      ? "Processing live audio…"
                      : assistantState === "SPEAKING"
                        ? "Speaking · Speak anytime to interrupt"
                        : assistantState === "INTERRUPTED"
                          ? "Interrupted · Listening…"
                          : assistantState === "ERROR"
                            ? "Live connection error · Tap orb to retry"
                            : "Tap the orb once to start Gemini Live"}
              </div>
              {liveSessionActive && (
                <div style={{ display: "flex", justifyContent: "center", marginTop: 12 }}>
                  <button className="action danger" onClick={() => endLiveConversation(false)}>
                    End Conversation
                  </button>
                </div>
              )}
              {liveSessionActive && liveTranscript && (
                <div className="hint" style={{ marginTop: 8, color: "#b6c5e0" }}>
                  {liveTranscript}
                </div>
              )}

              {timers.map((t) => (
                <div key={t.id} className="timer-banner">
                  <span>◷ {t.label}</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <strong style={{ color: "var(--cyan)" }}>{formatDuration(t.remainingSeconds)}</strong>
                    <button
                      className="action danger"
                      style={{ padding: "5px 9px", fontSize: 11 }}
                      onClick={() => setTimers((prev) => prev.filter((item) => item.id !== t.id))}
                    >
                      Stop
                    </button>
                  </div>
                </div>
              ))}

              {lastReply && (
                <div className="response-card">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span className="pill">{lastReply.source}</span>
                    <button
                      className="action"
                      style={{ padding: "4px 9px", fontSize: 10 }}
                      onClick={() => {
                        stopSpeakingNow();
                        setLastReply(null);
                        setAssistantState("STANDBY");
                      }}
                    >
                      Dismiss
                    </button>
                  </div>
                  <p
                    className="response-text"
                    style={lastReply.error ? { color: "#ff9da8" } : undefined}
                  >
                    {lastReply.text}
                  </p>
                  {lastReply.actionUrl && lastReply.actionLabel && (
                    <div style={{ marginTop: 10, display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <a
                        href={lastReply.actionUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="action"
                        style={{ display: "inline-block", textDecoration: "none" }}
                      >
                        {lastReply.actionLabel} ↗
                      </a>
                      <button
                        type="button"
                        className="action"
                        onClick={() => void copyText(lastReply.actionUrl!, "Link")}
                      >
                        Copy Link
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div className="grid">
                <button
                  className="quick"
                  onClick={() => {
                    if (!requireValidatedKey("Open Gemini")) return;
                    setPromptInput("");
                    setModal({
                      type: "prompt",
                      mode: "assistant",
                      title: "Open Gemini",
                      placeholder: "Ask anything in English, Hindi or Hinglish…",
                    });
                  }}
                >
                  <span className="ico">✧</span>Open Gemini
                </button>
                <button className="quick" onClick={handleQuickTorch}>
                  <span className="ico">☼</span>Torch
                </button>
                <button className="quick" onClick={() => void handleQuickBattery()}>
                  <span className="ico">▰</span>Battery
                </button>
                <button className="quick" onClick={handleQuickTime}>
                  <span className="ico">◷</span>Time
                </button>
              </div>

              <div className="card">
                <div className="card-head">
                  Recent activity
                  <button className="action" onClick={() => setPage("activity")}>
                    See all
                  </button>
                </div>
                {activity.length === 0 ? (
                  <div className="muted">Your recent completed actions will appear here.</div>
                ) : (
                  activity.slice(0, 3).map((item) => (
                    <div key={item.id} className="activity-row">
                      <span>{item.actionName}</span>
                      <span className="done">
                        {item.status} · {item.timestamp}
                      </span>
                    </div>
                  ))
                )}
              </div>

              <div className="mic-row">
                <button
                  className="mic-secondary"
                  title="Type command"
                  aria-label="Type command to ZORVEX"
                  onClick={() => {
                    setPromptInput("");
                    setModal({
                      type: "prompt",
                      mode: "assistant",
                      title: "Type Command or Question",
                      placeholder: "e.g. 5 minute ka timer lagao · Battery kitni hai?",
                    });
                  }}
                >
                  ⌨
                </button>
                <button
                  className={`mic ${liveSessionActive ? "active" : ""}`}
                  aria-label={liveSessionActive ? "End Gemini Live conversation" : "Start Gemini Live conversation"}
                  onClick={() => {
                    if (liveSessionActive) {
                      endLiveConversation(false);
                    } else {
                      void startLiveConversation();
                    }
                  }}
                >
                  {liveSessionActive ? "■" : "🎙"}
                </button>
                <button
                  className="mic-secondary"
                  title="Stop ZORVEX"
                  aria-label="Stop ZORVEX"
                  onClick={() => {
                    if (liveSessionActive) {
                      endLiveConversation(false);
                    } else {
                      stopSpeakingNow();
                      setAssistantState("STANDBY");
                      showToast("ZORVEX stopped");
                    }
                  }}
                >
                  ■
                </button>
              </div>
            </section>
          )}

          {/* AUTOMATIONS */}
          {page === "automations" && (
            <section className="page active" id="automations">
              <div className="eyebrow">Make things happen</div>
              <h1>Automations</h1>
              <p className="sub">Commands, routines and smart actions.</p>

              <div className="section-title">Routines</div>
              <div className="card">
                {routines.map((r) => (
                  <div key={r.id} className="item">
                    <div>
                      <strong>{r.name}</strong>
                      <small>
                        Voice: &ldquo;{r.voiceTrigger}&rdquo; · {r.steps.length} steps
                      </small>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {!r.builtIn && (
                        <button
                          className="action danger"
                          onClick={() => setRoutines((prev) => prev.filter((item) => item.id !== r.id))}
                        >
                          Del
                        </button>
                      )}
                      <button className="action" onClick={() => void executeRoutine(r)}>
                        Run
                      </button>
                    </div>
                  </div>
                ))}
                <div className="item">
                  <div>
                    <strong>＋ Create a routine</strong>
                    <small>Build a sequence of actions triggered by voice</small>
                  </div>
                  <button className="action" onClick={() => setModal({ type: "routine" })}>
                    Create
                  </button>
                </div>
              </div>

              <div className="section-title">On this phone · Local commands</div>
              <div className="card">
                <div className="item" style={{ cursor: "pointer" }} onClick={() => void handleUserCommand("Volume kam karo")}>
                  <div>
                    <strong>Volume &amp; sound</strong>
                    <small>Change volume, mute or unmute</small>
                  </div>
                  <span className="pill">LOCAL</span>
                </div>
                <div className="item" style={{ cursor: "pointer" }} onClick={() => void handleUserCommand("Music play karo")}>
                  <div>
                    <strong>Music controls</strong>
                    <small>Play, pause and resume music</small>
                  </div>
                  <span className="pill">LOCAL</span>
                </div>
                <div className="item" style={{ cursor: "pointer" }} onClick={handleQuickTorch}>
                  <div>
                    <strong>Flashlight</strong>
                    <small>Turn phone flashlight on or off</small>
                  </div>
                  <span className="pill">LOCAL</span>
                </div>
                <div className="item" style={{ cursor: "pointer" }} onClick={() => void handleUserCommand("YouTube kholo")}>
                  <div>
                    <strong>Open apps</strong>
                    <small>Open YouTube, Camera and other apps</small>
                  </div>
                  <span className="pill">LOCAL</span>
                </div>
                <div className="item" style={{ cursor: "pointer" }} onClick={() => void handleQuickBattery()}>
                  <div>
                    <strong>Time, date &amp; battery</strong>
                    <small>Ask for phone information</small>
                  </div>
                  <span className="pill">LOCAL</span>
                </div>
                <div className="item" style={{ cursor: "pointer" }} onClick={() => void handleUserCommand("5 minute ka timer lagao")}>
                  <div>
                    <strong>Timers &amp; alarms</strong>
                    <small>Create timers and alarms</small>
                  </div>
                  <span className="pill">LOCAL</span>
                </div>
                <div className="item" style={{ cursor: "pointer" }} onClick={() => void handleUserCommand("Stop ZORVEX")}>
                  <div>
                    <strong>Stop / cancel</strong>
                    <small>Stop the current action</small>
                  </div>
                  <span className="pill">LOCAL</span>
                </div>
              </div>

              <div className="section-title">Tasks with your OK</div>
              <div className="card">
                <div
                  className="item"
                  style={{ cursor: "pointer" }}
                  onClick={() => {
                    setApprovalRecipient("");
                    setApprovalMessage("");
                    setModal({
                      type: "approval",
                      approval: {
                        id: crypto.randomUUID(),
                        type: "WHATSAPP",
                        title: "WhatsApp Message Preparation",
                        summary: "Prepare a WhatsApp message. ZORVEX will ask for your confirmation before opening WhatsApp.",
                      },
                    });
                  }}
                >
                  <div>
                    <strong>WhatsApp messages</strong>
                    <small>Prepare a message; you approve sending</small>
                  </div>
                  <span className="pill">APPROVAL</span>
                </div>
                <div
                  className="item"
                  style={{ cursor: "pointer" }}
                  onClick={() => {
                    setApprovalQuery("");
                    setModal({
                      type: "approval",
                      approval: {
                        id: crypto.randomUUID(),
                        type: "TICKET",
                        title: "Movie Ticket Assistance",
                        summary: "Review movie options with Gemini. You always approve booking or payment.",
                      },
                    });
                  }}
                >
                  <div>
                    <strong>Movie tickets</strong>
                    <small>Choose options; you approve payment</small>
                  </div>
                  <span className="pill">APPROVAL</span>
                </div>
                <div
                  className="item"
                  style={{ cursor: "pointer" }}
                  onClick={() => {
                    setApprovalPhone("");
                    setModal({
                      type: "approval",
                      approval: {
                        id: crypto.randomUUID(),
                        type: "CALL",
                        title: "Phone Call Assistance",
                        summary: "Open the Android dialer with a number or contact; you place the call.",
                      },
                    });
                  }}
                >
                  <div>
                    <strong>Phone calls</strong>
                    <small>Open the dialer; you place the call</small>
                  </div>
                  <span className="pill">APPROVAL</span>
                </div>
              </div>

              <div className="section-title">With Gemini · Internet required</div>
              <div className="card">
                <div
                  className="item"
                  style={{ cursor: "pointer" }}
                  onClick={() => {
                    if (!requireValidatedKey("Gemini Songs")) return;
                    setPromptInput("");
                    setModal({
                      type: "prompt",
                      mode: "songs",
                      title: "Songs with Gemini",
                      placeholder: "e.g. Suggest calming Hindi lo-fi songs for coding",
                    });
                  }}
                >
                  <div>
                    <strong>♫ Songs</strong>
                    <small>Ask for music recommendations or playback</small>
                  </div>
                  <span className="pill">{isKeyReady ? "GEMINI" : "LOCKED"}</span>
                </div>
                <div
                  className="item"
                  style={{ cursor: "pointer" }}
                  onClick={() => {
                    if (!requireValidatedKey("Screen Questions")) return;
                    setPromptInput("");
                    setScreenContextInput("");
                    setModal({
                      type: "prompt",
                      mode: "screen",
                      title: "Ask About Your Screen",
                      placeholder: "What would you like to ask about what's on screen?",
                    });
                  }}
                >
                  <div>
                    <strong>▣ Your screen</strong>
                    <small>Ask questions about what is on screen</small>
                  </div>
                  <span className="pill">{isKeyReady ? "GEMINI" : "LOCKED"}</span>
                </div>
                <div
                  className="item"
                  style={{ cursor: "pointer" }}
                  onClick={() => {
                    if (!requireValidatedKey("Gemini Questions")) return;
                    setPromptInput("");
                    setModal({
                      type: "prompt",
                      mode: "assistant",
                      title: "Ask Gemini",
                      placeholder: "Ask any question in English, Hindi or Hinglish…",
                    });
                  }}
                >
                  <div>
                    <strong>✧ Questions</strong>
                    <small>Ask general questions</small>
                  </div>
                  <span className="pill">{isKeyReady ? "GEMINI" : "LOCKED"}</span>
                </div>
                <div
                  className="item"
                  style={{ cursor: "pointer" }}
                  onClick={() => {
                    if (!requireValidatedKey("Gemini Reminders")) return;
                    setPromptInput("");
                    setModal({
                      type: "prompt",
                      mode: "reminder",
                      title: "Create Reminder",
                      placeholder: "e.g. Kal subah 8 baje medicine lene ka reminder lagao",
                    });
                  }}
                >
                  <div>
                    <strong>◷ Reminders</strong>
                    <small>Create reminders with your voice</small>
                  </div>
                  <span className="pill">{isKeyReady ? "GEMINI" : "LOCKED"}</span>
                </div>
              </div>
            </section>
          )}

          {/* ACTIVITY */}
          {page === "activity" && (
            <section className="page active" id="activity">
              <div className="eyebrow">Your assistant history</div>
              <h1>Activity</h1>
              <p className="sub">What was done, not what was said.</p>

              <div className="card">
                <div className="card-head">
                  Completed actions
                  <button
                    className="action danger"
                    onClick={() => {
                      setActivity([]);
                      showToast("Activity cleared");
                    }}
                  >
                    Clear
                  </button>
                </div>
                {activity.length === 0 ? (
                  <div id="history" className="muted">
                    No completed actions yet.
                  </div>
                ) : (
                  <div id="history">
                    {activity.map((item) => (
                      <div key={item.id} className="activity-row">
                        <div>
                          <div>{item.actionName}</div>
                          <small className="muted">Source: {item.source}</small>
                        </div>
                        <span
                          className="done"
                          style={
                            item.status === "Error" || item.status === "Restricted"
                              ? { color: "#ff9da8" }
                              : item.status === "Pending OK"
                                ? { color: "#f6c86e" }
                                : undefined
                          }
                        >
                          {item.status} · {item.timestamp}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <p className="muted">
                ZORVEX records completed action names and timestamps without storing unnecessary private conversations.
              </p>
            </section>
          )}

          {/* SETTINGS */}
          {page === "settings" && (
            <section className="page active" id="settings">
              <div className="eyebrow">Personalize your assistant</div>
              <h1>Settings</h1>
              <p className="sub">Configure how ZORVEX works on your phone.</p>

              <div className="section-title">AI Provider / Gemini API Key</div>
              <div className="card">
                <div className="item">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>Google Gemini (BYOK)</strong>
                      <span
                        className="pill"
                        style={
                          isKeyReady
                            ? { color: "#62e5ad", borderColor: "#2f8b67", background: "#0d241e" }
                            : keyStatus.configured
                              ? { color: "#f6c86e", borderColor: "#a87b2b", background: "#281e0e" }
                              : { color: "#ff8794", borderColor: "#7d333d", background: "#281217" }
                        }
                      >
                        {isKeyReady ? "VALIDATED" : keyStatus.configured ? "NOT VALIDATED" : "NOT CONFIGURED"}
                      </span>
                    </div>
                    <small id="keylabel">
                      {!keyStatus.checked
                        ? "Checking encrypted key vault…"
                        : keyStatus.configured
                          ? `${keyStatus.maskedKey} · ${keyStatus.storageLabel}`
                          : "Each user uses their own Gemini API key & quota"}
                    </small>
                  </div>
                  <button
                    className="action"
                    onClick={() => openGeminiKeyManager(!keyStatus.configured)}
                  >
                    {keyStatus.configured ? "Manage" : "Setup Key"}
                  </button>
                </div>

                {keyStatus.configured && (
                  <div className="item" style={{ flexWrap: "wrap" }}>
                    <div>
                      <strong>Key actions</strong>
                      <small>Validate, replace, or remove your personal key</small>
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        className="action"
                        disabled={validatingKey}
                        onClick={() => void handleValidateKey(true)}
                      >
                        {validatingKey ? "Validating…" : "Validate Key"}
                      </button>
                      <button
                        className="action"
                        onClick={() => openGeminiKeyManager(true)}
                      >
                        Change Key
                      </button>
                      <button
                        className="action danger"
                        onClick={() => void handleRemoveKey()}
                      >
                        Remove Key
                      </button>
                    </div>
                  </div>
                )}

                <div className="item">
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>Default assistant</strong>
                      {nativeAndroid && (
                        <span
                          className="pill"
                          style={
                            androidStatus?.defaultAssistantActive
                              ? { color: "#62e5ad", borderColor: "#2f8b67", background: "#0d241e" }
                              : { color: "#f6c86e", borderColor: "#a87b2b", background: "#281e0e" }
                          }
                        >
                          {androidStatus?.defaultAssistantActive ? "ACTIVE" : "NOT SET"}
                        </span>
                      )}
                    </div>
                    <small>
                      {nativeAndroid && androidStatus?.defaultAssistantActive
                        ? "ZORVEX is selected as your Android Digital Assistant"
                        : "Choose your phone's default assistant"}
                    </small>
                  </div>
                  <button
                    className="action"
                    onClick={() => {
                      if (nativeAndroid && window.ZorvexAndroid?.openAssistantSettings) {
                        window.ZorvexAndroid.openAssistantSettings();
                      } else {
                        setModal({
                          type: "info",
                          title: "Default Assistant Role",
                          badge: "ANDROID",
                          body: [
                            "On Android, tapping Open launches Settings > Apps > Default apps > Digital assistant app via Settings.ACTION_VOICE_INPUT_SETTINGS.",
                            "ZORVEX verifies selection via RoleManager.ROLE_ASSISTANT and Settings.Secure when you return.",
                          ],
                        });
                      }
                    }}
                  >
                    Open
                  </button>
                </div>
              </div>

              <div className="section-title">Conversation</div>
              <div className="card">
                <div className="item">
                  <div>
                    <strong>Talk over ZORVEX</strong>
                    <small>Allow speaking while ZORVEX responds (barge-in)</small>
                  </div>
                  <input
                    className="toggle"
                    type="checkbox"
                    checked={settings.talkOverZorvex}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      liveClientRef.current?.setTalkOverEnabled(checked);
                      if (nativeAndroid && window.ZorvexAndroid?.setTalkOverEnabled) {
                        const res = JSON.parse(window.ZorvexAndroid.setTalkOverEnabled(checked)) as {
                          ok: boolean;
                          message: string;
                        };
                        showToast(res.message);
                        refreshAndroidStatus(false);
                      } else {
                        setSettings((s) => ({ ...s, talkOverZorvex: checked }));
                        showToast(
                          checked
                            ? "Talk over ZORVEX enabled — voice barge-in active"
                            : "Talk over ZORVEX disabled — mic pauses while speaking"
                        );
                      }
                    }}
                  />
                </div>
                <div className="item">
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>Wave to interrupt</strong>
                      {nativeAndroid && (
                        <span
                          className="pill"
                          style={
                            !androidStatus?.waveInterruptAvailable
                              ? { color: "#9ca8bd", borderColor: "#2d394e", background: "#121927" }
                              : androidStatus?.waveInterruptEnabled
                                ? { color: "#62e5ad", borderColor: "#2f8b67", background: "#0d241e" }
                                : { color: "#f6c86e", borderColor: "#a87b2b", background: "#281e0e" }
                          }
                        >
                          {!androidStatus?.waveInterruptAvailable
                            ? "UNAVAILABLE"
                            : androidStatus?.waveInterruptEnabled
                              ? "ACTIVE"
                              : "OFF"}
                        </span>
                      )}
                    </div>
                    <small>
                      {nativeAndroid && androidStatus && !androidStatus.waveInterruptAvailable
                        ? "No proximity sensor hardware available on this device"
                        : "Use hardware proximity sensor to interrupt replies"}
                    </small>
                  </div>
                  <input
                    className="toggle"
                    type="checkbox"
                    disabled={nativeAndroid && androidStatus ? !androidStatus.waveInterruptAvailable : false}
                    checked={settings.waveToInterrupt}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      if (nativeAndroid && window.ZorvexAndroid?.setWaveInterruptEnabled) {
                        const res = JSON.parse(window.ZorvexAndroid.setWaveInterruptEnabled(checked)) as {
                          ok: boolean;
                          enabled?: boolean;
                          message: string;
                        };
                        setSettings((s) => ({ ...s, waveToInterrupt: Boolean(res.ok && res.enabled) }));
                        showToast(res.message);
                        refreshAndroidStatus(false);
                      } else {
                        setSettings((s) => ({ ...s, waveToInterrupt: checked }));
                        showToast(
                          checked
                            ? "Wave to interrupt uses Android TYPE_PROXIMITY sensor in APK"
                            : "Wave to interrupt disabled"
                        );
                      }
                    }}
                  />
                </div>
              </div>

              <div className="section-title">Floating orb</div>
              <div className="card">
                <div className="item">
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>Use ZORVEX over any app</strong>
                      {nativeAndroid && (
                        <span
                          className="pill"
                          style={
                            androidStatus?.floatingOrbRunning
                              ? { color: "#62e5ad", borderColor: "#2f8b67", background: "#0d241e" }
                              : { color: "#9ca8bd", borderColor: "#2d394e", background: "#121927" }
                          }
                        >
                          {androidStatus?.floatingOrbRunning ? "RUNNING" : "STOPPED"}
                        </span>
                      )}
                    </div>
                    <small>Tap to talk · Double tap to type · Drag to move</small>
                  </div>
                  <input
                    className="toggle"
                    type="checkbox"
                    checked={settings.floatingOrb}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      if (nativeAndroid && window.ZorvexAndroid?.setFloatingOrbEnabled) {
                        const res = JSON.parse(window.ZorvexAndroid.setFloatingOrbEnabled(checked)) as {
                          ok: boolean;
                          running?: boolean;
                          message: string;
                        };
                        setSettings((s) => ({ ...s, floatingOrb: Boolean(res.running) }));
                        showToast(res.message);
                        refreshAndroidStatus(false);
                      } else {
                        setSettings((s) => ({ ...s, floatingOrb: checked }));
                        showToast("Floating Orb overlay requires Android SYSTEM_ALERT_WINDOW permission in APK");
                      }
                    }}
                  />
                </div>
              </div>

              <div className="section-title">Notifications</div>
              <div className="card">
                <div className="item">
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>What did I miss?</strong>
                      {nativeAndroid && (
                        <span
                          className="pill"
                          style={
                            androidStatus?.notificationListenerConnected
                              ? { color: "#62e5ad", borderColor: "#2f8b67", background: "#0d241e" }
                              : androidStatus?.notificationListenerPermitted
                                ? { color: "#f6c86e", borderColor: "#a87b2b", background: "#281e0e" }
                                : { color: "#ff8794", borderColor: "#7d333d", background: "#281217" }
                          }
                        >
                          {androidStatus?.notificationListenerConnected
                            ? "CONNECTED"
                            : androidStatus?.notificationListenerPermitted
                              ? "REBINDING"
                              : "NOT GRANTED"}
                        </span>
                      )}
                    </div>
                    <small>Summarize missed notifications via NotificationListenerService</small>
                  </div>
                  <input
                    className="toggle"
                    type="checkbox"
                    checked={settings.missedNotifications}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      if (nativeAndroid && window.ZorvexAndroid?.setMissedNotificationsEnabled) {
                        const res = JSON.parse(window.ZorvexAndroid.setMissedNotificationsEnabled(checked)) as {
                          ok: boolean;
                          connected?: boolean;
                          message: string;
                        };
                        setSettings((s) => ({ ...s, missedNotifications: Boolean(res.ok && res.connected) }));
                        showToast(res.message);
                        refreshAndroidStatus(false);
                      } else {
                        setSettings((s) => ({ ...s, missedNotifications: checked }));
                        showToast("Notification summary requires Android NotificationListenerService permission");
                      }
                    }}
                  />
                </div>
              </div>

              <div className="section-title">Wake word</div>
              <div className="card">
                <div className="item">
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>Foreground Wake Word (&ldquo;Hey ZORVEX&rdquo;)</strong>
                      <span
                        className="pill"
                        style={
                          androidStatus?.wakeWordActive
                            ? { color: "#62e5ad", borderColor: "#2f8b67", background: "#0d241e" }
                            : undefined
                        }
                      >
                        {nativeAndroid ? (androidStatus?.wakeWordActive ? "ACTIVE · MIC" : "STOPPED") : "OS LIMIT"}
                      </span>
                    </div>
                    <small className="muted">
                      Listen for &ldquo;Hey ZORVEX&rdquo; while screen is on with a clear foreground mic indicator.
                      Android OS restricts screen-off 3rd-party hotword detection.
                    </small>
                  </div>
                  <input
                    className="toggle"
                    type="checkbox"
                    checked={settings.wakeWord}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      if (nativeAndroid && window.ZorvexAndroid?.setWakeWordEnabled) {
                        const res = JSON.parse(window.ZorvexAndroid.setWakeWordEnabled(checked)) as {
                          ok: boolean;
                          active?: boolean;
                          message: string;
                        };
                        setSettings((s) => ({ ...s, wakeWord: Boolean(res.ok && res.active) }));
                        showToast(res.message);
                        refreshAndroidStatus(false);
                      } else {
                        setSettings((s) => ({ ...s, wakeWord: checked }));
                        showToast("Foreground WakeWordEngine runs inside the Android APK");
                      }
                    }}
                  />
                </div>
              </div>

              <div className="section-title">Local commands &amp; Speech</div>
              <div className="card">
                <div className="item">
                  <div>
                    <strong>Handle simple commands on this phone</strong>
                    <small>Process supported commands locally</small>
                  </div>
                  <input
                    className="toggle"
                    type="checkbox"
                    checked={settings.localCommands}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setSettings((s) => ({ ...s, localCommands: checked }));
                      if (nativeAndroid && window.ZorvexAndroid?.setLocalCommandsEnabled) {
                        const res = JSON.parse(window.ZorvexAndroid.setLocalCommandsEnabled(checked)) as {
                          message: string;
                        };
                        showToast(res.message);
                        refreshAndroidStatus(false);
                      }
                    }}
                  />
                </div>
                <div className="item">
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>Use the phone&apos;s speech service</strong>
                      {nativeAndroid && (
                        <span className="pill">
                          {!androidStatus?.phoneSpeechAvailable
                            ? "UNAVAILABLE"
                            : androidStatus?.phoneSpeechEnabled
                              ? "ACTIVE"
                              : "OFF"}
                        </span>
                      )}
                    </div>
                    <small>Use Android SpeechRecognizer instead of Gemini Live PCM audio</small>
                  </div>
                  <input
                    className="toggle"
                    type="checkbox"
                    disabled={nativeAndroid && androidStatus ? !androidStatus.phoneSpeechAvailable : false}
                    checked={settings.phoneSpeechService}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      if (nativeAndroid && window.ZorvexAndroid?.setPhoneSpeechServiceEnabled) {
                        const res = JSON.parse(window.ZorvexAndroid.setPhoneSpeechServiceEnabled(checked)) as {
                          ok: boolean;
                          enabled?: boolean;
                          message: string;
                        };
                        setSettings((s) => ({ ...s, phoneSpeechService: Boolean(res.ok && res.enabled) }));
                        showToast(res.message);
                        refreshAndroidStatus(false);
                      } else {
                        setSettings((s) => ({ ...s, phoneSpeechService: checked }));
                      }
                    }}
                  />
                </div>
              </div>

              <div className="section-title">Learning</div>
              <div className="card">
                <div className="item">
                  <div>
                    <strong>Learn from how I use ZORVEX</strong>
                    <small>Learn preferences from usage and pass them to Gemini</small>
                  </div>
                  <input
                    className="toggle"
                    type="checkbox"
                    checked={settings.learningEnabled}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setSettings((s) => ({ ...s, learningEnabled: checked }));
                      if (nativeAndroid && window.ZorvexAndroid?.setLearningEnabled) {
                        const res = JSON.parse(window.ZorvexAndroid.setLearningEnabled(checked)) as {
                          message: string;
                        };
                        showToast(res.message);
                        refreshAndroidStatus(false);
                      }
                    }}
                  />
                </div>
                <div className="item">
                  <div>
                    <strong>What it knows</strong>
                    <small>Review learned preferences and notes ({learnedNotes.length})</small>
                  </div>
                  <button
                    className="action"
                    onClick={() => {
                      const currentNotes =
                        nativeAndroid && window.ZorvexAndroid?.getLearnedPreferencesJson
                          ? (JSON.parse(window.ZorvexAndroid.getLearnedPreferencesJson()) as string[])
                          : learnedNotes;
                      setModal({
                        type: "info",
                        title: "What ZORVEX Knows",
                        badge: "ON-DEVICE",
                        body:
                          currentNotes.length > 0
                            ? currentNotes
                            : ["No learned preferences saved yet. Enable learning above to adapt to your language and routines."],
                      });
                    }}
                  >
                    View
                  </button>
                </div>
                <div className="item">
                  <div>
                    <strong>Forget learned preferences</strong>
                    <small>Clear saved learning notes</small>
                  </div>
                  <button
                    className="action danger"
                    onClick={() => {
                      setLearnedNotes([]);
                      if (nativeAndroid && window.ZorvexAndroid?.clearLearnedPreferences) {
                        const res = JSON.parse(window.ZorvexAndroid.clearLearnedPreferences()) as { message: string };
                        showToast(res.message);
                        refreshAndroidStatus(false);
                      } else {
                        showToast("Learned preferences cleared");
                      }
                    }}
                  >
                    Forget
                  </button>
                </div>
              </div>

              <div className="section-title">Background &amp; Permissions</div>
              <div className="card">
                <div className="item">
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>Background running</strong>
                      <span
                        className="pill"
                        style={
                          androidStatus?.backgroundRunning
                            ? { color: "#62e5ad", borderColor: "#2f8b67", background: "#0d241e" }
                            : undefined
                        }
                      >
                        {nativeAndroid ? (androidStatus?.backgroundRunning ? "RUNNING" : "STOPPED") : "APK SERVICE"}
                      </span>
                    </div>
                    <small>Run ZorvexForegroundService with persistent notification</small>
                  </div>
                  {nativeAndroid ? (
                    <input
                      className="toggle"
                      type="checkbox"
                      checked={settings.backgroundRunning}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        if (window.ZorvexAndroid?.setBackgroundRunning) {
                          const res = JSON.parse(window.ZorvexAndroid.setBackgroundRunning(checked)) as {
                            ok: boolean;
                            running?: boolean;
                            message: string;
                          };
                          setSettings((s) => ({ ...s, backgroundRunning: Boolean(res.ok && res.running) }));
                          showToast(res.message);
                          refreshAndroidStatus(false);
                        }
                      }}
                    />
                  ) : (
                    <button
                      className="action"
                      onClick={() =>
                        setModal({
                          type: "info",
                          title: "Background Running",
                          badge: "SERVICE",
                          body: [
                            "Android uses ZorvexForegroundService (foregroundServiceType='microphone') with an interactive ON/OFF toggle and live service status.",
                            "When enabled on Android, ZORVEX requests Microphone permission on demand and displays a clear foreground indicator.",
                          ],
                        })
                      }
                    >
                      Info
                    </button>
                  )}
                </div>

                <div className="item">
                  <div>
                    <strong>Battery optimization</strong>
                    <small>Allow ZORVEX to stay active without aggressive OS kill</small>
                  </div>
                  <button
                    className="action"
                    onClick={() => {
                      if (nativeAndroid && window.ZorvexAndroid?.openBackgroundSettings) {
                        window.ZorvexAndroid.openBackgroundSettings();
                      } else {
                        setModal({
                          type: "info",
                          title: "Battery Optimization",
                          badge: "ANDROID",
                          body: [
                            "In the Android APK, Settings opens Android Battery Optimization settings and auto-refreshes when you return.",
                          ],
                        });
                      }
                    }}
                  >
                    Manage
                  </button>
                </div>

                <div className="item">
                  <div>
                    <strong>Permission Dashboard</strong>
                    <small>Live Granted, Not Granted &amp; Not Applicable statuses</small>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    {nativeAndroid && (
                      <button className="action" onClick={() => refreshAndroidStatus(true)}>
                        Refresh
                      </button>
                    )}
                    <button
                      className="action"
                      onClick={() => {
                        if (nativeAndroid && window.ZorvexAndroid?.openAppPermissions) {
                          window.ZorvexAndroid.openAppPermissions();
                        } else {
                          setModal({
                            type: "info",
                            title: "Android Permission Dashboard",
                            badge: "ON-DEMAND",
                            body: [
                              "In the Android APK, dangerous and special permissions (Microphone, Camera, Post Notifications, Display Over Other Apps, Notification Access, Battery Optimization, Default Assistant) are requested only when you enable their corresponding feature.",
                              "Hardware checks (Proximity Sensor for Wave to Interrupt, Camera Flash for Torch) report NOT APPLICABLE if absent.",
                            ],
                          });
                        }
                      }}
                    >
                      Manage
                    </button>
                  </div>
                </div>

                {nativeAndroid &&
                  androidStatus?.permissions?.items?.map((perm) => {
                    const badgeStyle =
                      perm.status === "GRANTED"
                        ? { color: "#62e5ad", borderColor: "#2f8b67", background: "#0d241e" }
                        : perm.status === "NOT_APPLICABLE"
                          ? { color: "#9ca8bd", borderColor: "#2d394e", background: "#121927" }
                          : { color: "#ff8794", borderColor: "#7d333d", background: "#281217" };
                    const canRequest =
                      perm.status === "NOT_GRANTED" && (perm.source === "runtime" || perm.source === "settings");
                    return (
                      <div key={perm.key} className="item">
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <strong>{perm.label}</strong>
                            <span className="pill" style={badgeStyle}>
                              {perm.status === "NOT_GRANTED"
                                ? "NOT GRANTED"
                                : perm.status === "NOT_APPLICABLE"
                                  ? "NOT APPLICABLE"
                                  : "GRANTED"}
                            </span>
                          </div>
                          <small>{perm.detail}</small>
                        </div>
                        {canRequest && (
                          <button
                            className="action"
                            onClick={() => {
                              if (window.ZorvexAndroid?.requestPermission) {
                                const res = JSON.parse(window.ZorvexAndroid.requestPermission(perm.key)) as {
                                  message?: string;
                                };
                                if (res.message) showToast(res.message);
                                refreshAndroidStatus(false);
                              }
                            }}
                          >
                            {perm.source === "settings" ? "Settings" : "Request"}
                          </button>
                        )}
                      </div>
                    );
                  })}
              </div>

              <div className="section-title">Privacy &amp; about</div>
              <div className="card">
                <div className="item">
                  <div>
                    <strong>What leaves the phone</strong>
                    <small>Review data and privacy information</small>
                  </div>
                  <button
                    className="action"
                    onClick={() =>
                      setModal({
                        type: "info",
                        title: "Privacy Information",
                        badge: "TRANSPARENCY",
                        body: [
                          "Local commands (flashlight, battery, time, volume, timers, opening apps) are processed on-device and never sent to Gemini.",
                          "Questions sent to Gemini pass securely over HTTPS to your ZORVEX backend (/api/gemini/chat) without embedding any API key in the app.",
                          "Activity history only stores action names and timestamps — not full private conversation transcripts.",
                        ],
                      })
                    }
                  >
                    View
                  </button>
                </div>
                <div className="item">
                  <div>
                    <strong>What ZORVEX remembers</strong>
                    <small>Review stored notes</small>
                  </div>
                  <button
                    className="action"
                    onClick={() =>
                      setModal({
                        type: "info",
                        title: "What ZORVEX Remembers",
                        badge: "MEMORY",
                        body:
                          reminders.length > 0
                            ? reminders.map((r) => `• ${r.text} (${r.createdAt})`)
                            : ["No stored reminders or notes yet."],
                      })
                    }
                  >
                    View
                  </button>
                </div>
                <div className="item">
                  <div>
                    <strong>ZORVEX version</strong>
                    <small>0.1.0 · Install on phone or download Android APK project</small>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    {!pwa.isInstalled && pwa.isInstallable && (
                      <button className="action" onClick={() => void pwa.install()}>
                        Install
                      </button>
                    )}
                    <button className="action" onClick={() => void openAndroidBuildModal()}>
                      Download
                    </button>
                  </div>
                </div>
              </div>
            </section>
          )}
        </main>
      </div>

      {/* BOTTOM NAVIGATION */}
      <nav className="bottom">
        <button className={`nav ${page === "home" ? "active" : ""}`} onClick={() => setPage("home")}>
          <b>⌂</b>Home
        </button>
        <button className={`nav ${page === "automations" ? "active" : ""}`} onClick={() => setPage("automations")}>
          <b>✧</b>Automations
        </button>
        <button className={`nav ${page === "activity" ? "active" : ""}`} onClick={() => setPage("activity")}>
          <b>☷</b>Activity
        </button>
        <button className={`nav ${page === "settings" ? "active" : ""}`} onClick={() => setPage("settings")}>
          <b>⚙</b>Settings
        </button>
      </nav>

      {/* TOAST */}
      <div className={`toast ${toastVisible ? "show" : ""}`}>{toastMsg}</div>

      {/* MODALS */}
      {modal?.type === "prompt" && (
        <div className="modal" onClick={() => setModal(null)}>
          <div className="modalbox" onClick={(e) => e.stopPropagation()}>
            <h3>{modal.title}</h3>
            <p className="muted">English, Hindi, or Hinglish supported.</p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const q = promptInput.trim();
                if (!q) {
                  showToast("Enter a question or command first");
                  return;
                }
                const mode = modal.mode;
                const sc = screenContextInput.trim();
                setModal(null);
                if (mode === "assistant") {
                  void handleUserCommand(q);
                } else {
                  void queryGemini(q, mode, sc || undefined);
                }
              }}
            >
              {modal.mode === "screen" && (
                <textarea
                  rows={2}
                  value={screenContextInput}
                  onChange={(e) => setScreenContextInput(e.target.value)}
                  placeholder="Describe or paste text currently on your screen (Android AssistContent passes this automatically)…"
                />
              )}
              <input
                autoFocus
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                placeholder={modal.placeholder}
              />
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="action" onClick={() => setModal(null)}>
                  Cancel
                </button>
                <button type="submit" className="action">
                  Send
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {modal?.type === "routine" && (
        <div className="modal" onClick={() => setModal(null)}>
          <div className="modalbox" onClick={(e) => e.stopPropagation()}>
            <h3>Create Custom Routine</h3>
            <p className="muted">Run by button or by saying the voice trigger.</p>
            <form onSubmit={handleCreateRoutine}>
              <input
                autoFocus
                value={routineName}
                onChange={(e) => setRoutineName(e.target.value)}
                placeholder="Routine name (e.g. Night Mode)"
              />
              <input
                value={routineTrigger}
                onChange={(e) => setRoutineTrigger(e.target.value)}
                placeholder="Voice trigger (e.g. good night)"
              />
              <textarea
                rows={3}
                value={routineStepsText}
                onChange={(e) => setRoutineStepsText(e.target.value)}
                placeholder="One step per line"
              />
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="action" onClick={() => setModal(null)}>
                  Cancel
                </button>
                <button type="submit" className="action">
                  Save Routine
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {modal?.type === "approval" && (
        <div className="modal" onClick={() => setModal(null)}>
          <div className="modalbox" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <h3 style={{ margin: 0 }}>{modal.approval.title}</h3>
              <span className="pill">APPROVAL</span>
            </div>
            <p className="muted" style={{ marginBottom: 10 }}>
              {modal.approval.summary}
            </p>
            {modal.approval.type === "WHATSAPP" && (
              <>
                <input
                  value={approvalRecipient}
                  onChange={(e) => setApprovalRecipient(e.target.value)}
                  placeholder="Recipient name"
                />
                <textarea
                  rows={3}
                  value={approvalMessage}
                  onChange={(e) => setApprovalMessage(e.target.value)}
                  placeholder="Message draft…"
                />
              </>
            )}
            {modal.approval.type === "CALL" && (
              <input
                value={approvalPhone}
                onChange={(e) => setApprovalPhone(e.target.value)}
                placeholder="Phone number or contact"
              />
            )}
            {modal.approval.type === "TICKET" && (
              <input
                value={approvalQuery}
                onChange={(e) => setApprovalQuery(e.target.value)}
                placeholder="Movie name, city, or time…"
              />
            )}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 6 }}>
              <button className="action danger" onClick={() => setModal(null)}>
                Cancel
              </button>
              <button className="action" onClick={handleApproveSensitiveTask}>
                Approve &amp; Continue
              </button>
            </div>
          </div>
        </div>
      )}

      {modal?.type === "info" && (
        <div className="modal" onClick={() => setModal(null)}>
          <div className="modalbox" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{modal.title}</h3>
              {modal.badge && <span className="pill">{modal.badge}</span>}
            </div>
            <div style={{ display: "grid", gap: 8, marginBottom: 14 }}>
              {modal.body.map((line, i) => (
                <p key={i} className="muted" style={{ margin: 0, lineHeight: 1.5, color: "#cfd8eb" }}>
                  {line}
                </p>
              ))}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button className="action" onClick={() => setModal(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {modal?.type === "android_build" && (
        <div className="modal" onClick={() => setModal(null)}>
          <div className="modalbox" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>Install &amp; Download ZORVEX</h3>
              <span className="pill">v0.1.0</span>
            </div>

            <div className="card" style={{ margin: "10px 0", padding: 12 }}>
              <strong style={{ fontSize: 13, display: "block", marginBottom: 4 }}>
                1. Install on Phone Now (Instant App)
              </strong>
              <p className="muted" style={{ margin: "0 0 10px", lineHeight: 1.45 }}>
                {pwa.isInstalled
                  ? "ZORVEX is already installed in standalone app mode."
                  : pwa.isIOS
                    ? "In Safari, tap Share then 'Add to Home Screen' to install ZORVEX as an app."
                    : "Open this app in a full Chrome tab (use AI Studio's Open in new tab button or Share App link), then tap Chrome ⋮ menu → Add to Home screen / Install app."}
              </p>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {!pwa.isInstalled && pwa.isInstallable && (
                  <button
                    className="action"
                    onClick={async () => {
                      const ok = await pwa.install();
                      if (ok) showToast("ZORVEX installed!");
                    }}
                  >
                    Install App Now
                  </button>
                )}
                <button
                  type="button"
                  className="action"
                  onClick={() => void copyText(window.location.origin, "App URL")}
                >
                  Copy App URL
                </button>
              </div>
            </div>

            <div className="card" style={{ margin: "10px 0", padding: 12 }}>
              <strong style={{ fontSize: 13, display: "block", marginBottom: 4 }}>
                2. Native Android APK Source (Kotlin)
              </strong>
              <p className="muted" style={{ margin: "0 0 10px", lineHeight: 1.45 }}>
                Package: <strong style={{ color: "var(--cyan)" }}>com.zorvex.assistant</strong>. Download the complete
                Android Studio ZIP (includes GitHub Actions cloud APK builder{" "}
                <code style={{ color: "var(--cyan)" }}>.github/workflows/build-apk.yml</code>).
              </p>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="action"
                  disabled={downloadingZip}
                  onClick={() => void handleDownloadAndroidZip()}
                >
                  {downloadingZip ? "Downloading…" : "Download Android Project (.zip)"}
                </button>
                <button
                  type="button"
                  className="action"
                  onClick={() =>
                    void copyText(`${window.location.origin}/api/download-android-zip`, "ZIP Download Link")
                  }
                >
                  Copy ZIP Link
                </button>
              </div>
            </div>

            <div
              style={{
                maxHeight: 130,
                overflowY: "auto",
                background: "#080e19",
                border: "1px solid var(--line)",
                borderRadius: 12,
                padding: 10,
                margin: "10px 0 14px",
                fontSize: 11,
                color: "#9fb3d9",
              }}
            >
              {androidManifestFiles.length === 0 ? (
                <div>Loading Android project manifest…</div>
              ) : (
                androidManifestFiles.map((f) => <div key={f}>{f}</div>)
              )}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button className="action" onClick={() => setModal(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* FIRST-LAUNCH SETUP SCREEN OR KEY MANAGEMENT MODAL */}
      {((keyStatus.checked && !isKeyReady && !setupDismissed) || modal?.type === "gemini_setup") && (
        <div
          className="modal"
          style={
            modal?.type === "gemini_setup"
              ? undefined
              : { background: "radial-gradient(ellipse at 50% 10%, #17213b 0, #070a12 65%)", zIndex: 25 }
          }
          onClick={() => {
            if (modal?.type === "gemini_setup") setModal(null);
          }}
        >
          <div className="modalbox" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <div>
                <div className="eyebrow" style={{ marginBottom: 2 }}>
                  AI Provider · Bring Your Own Key
                </div>
                <h3 style={{ margin: 0 }}>Gemini API Setup</h3>
              </div>
              <span
                className="pill"
                style={
                  isKeyReady
                    ? { color: "#62e5ad", borderColor: "#2f8b67", background: "#0d241e" }
                    : { color: "#f6c86e", borderColor: "#a87b2b", background: "#281e0e" }
                }
              >
                {isKeyReady ? "VALIDATED" : keyStatus.configured ? "NEEDS VALIDATION" : "REQUIRED"}
              </span>
            </div>

            <p className="muted" style={{ margin: "6px 0 12px", lineHeight: 1.5 }}>
              Enter your own personal Google Gemini API key. Every request uses your key and quota exclusively—stored in{" "}
              <strong style={{ color: "var(--cyan)" }}>{keyStatus.storageLabel}</strong>.
            </p>

            {keyStatus.configured && !editingKey ? (
              <div className="card" style={{ margin: "10px 0", padding: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <div>
                    <strong style={{ fontSize: 13, display: "block" }}>Saved Personal Key</strong>
                    <small className="muted">{keyStatus.maskedKey}</small>
                  </div>
                  <span className="pill">{isKeyReady ? "ACTIVE" : "UNVERIFIED"}</span>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
                  <button
                    type="button"
                    className="action"
                    disabled={validatingKey}
                    onClick={() => void handleValidateKey(true)}
                  >
                    {validatingKey ? "Validating…" : "Validate Key"}
                  </button>
                  <button
                    type="button"
                    className="action"
                    onClick={() => {
                      setEditingKey(true);
                      setApiKeyInput("");
                      setKeyFeedback(null);
                    }}
                  >
                    Change Key
                  </button>
                  <button
                    type="button"
                    className="action danger"
                    onClick={() => void handleRemoveKey()}
                  >
                    Remove Key
                  </button>
                </div>
              </div>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSaveKey();
                }}
              >
                <div style={{ position: "relative" }}>
                  <input
                    autoFocus
                    type={showApiKey ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    value={apiKeyInput}
                    onChange={(e) => {
                      setApiKeyInput(e.target.value);
                      setKeyFeedback(null);
                    }}
                    placeholder="Paste your Gemini API key (AIza...)"
                    style={{ paddingRight: 68 }}
                  />
                  <button
                    type="button"
                    className="action"
                    style={{
                      position: "absolute",
                      right: 6,
                      top: "50%",
                      transform: "translateY(-50%)",
                      padding: "6px 9px",
                      fontSize: 11,
                    }}
                    onClick={() => setShowApiKey((v) => !v)}
                  >
                    {showApiKey ? "Hide" : "Show"}
                  </button>
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
                  <button
                    type="button"
                    className="action"
                    disabled={validatingKey || savingKey}
                    onClick={() => void handleValidateKey(false)}
                  >
                    {validatingKey ? "Validating…" : "Validate Key"}
                  </button>
                  <button
                    type="submit"
                    className="action"
                    disabled={savingKey || validatingKey}
                    style={{ borderColor: "var(--cyan)", background: "#143544" }}
                  >
                    {savingKey ? "Validating & Saving…" : "Save Key"}
                  </button>
                  {keyStatus.configured && (
                    <>
                      <button
                        type="button"
                        className="action"
                        onClick={() => {
                          setEditingKey(false);
                          setApiKeyInput("");
                        }}
                      >
                        Cancel Edit
                      </button>
                      <button
                        type="button"
                        className="action danger"
                        onClick={() => void handleRemoveKey()}
                      >
                        Remove Key
                      </button>
                    </>
                  )}
                </div>
              </form>
            )}

            {keyFeedback && (
              <div
                className="card"
                style={{
                  margin: "12px 0 6px",
                  padding: "10px 12px",
                  borderColor: keyFeedback.ok ? "#2f8b67" : "#7d333d",
                  background: keyFeedback.ok ? "#0d241e" : "#281217",
                  color: keyFeedback.ok ? "#9ff2cd" : "#ffb0b8",
                  fontSize: 12,
                  lineHeight: 1.45,
                }}
              >
                {keyFeedback.message}
              </div>
            )}

            <div className="card" style={{ margin: "12px 0", padding: 11 }}>
              <strong style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
                Need a personal Gemini API key?
              </strong>
              <small className="muted" style={{ display: "block", marginBottom: 8, lineHeight: 1.4 }}>
                Create your free key in Google AI Studio and paste it above. Gemini AI stays locked until your key is validated.
              </small>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <a
                  href="https://aistudio.google.com/app/apikey"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="action"
                  style={{ display: "inline-block", textDecoration: "none", padding: "7px 10px", fontSize: 11 }}
                >
                  Get Gemini API Key ↗
                </a>
                <button
                  type="button"
                  className="action"
                  style={{ padding: "7px 10px", fontSize: 11 }}
                  onClick={() => void copyText("https://aistudio.google.com/app/apikey", "AI Studio URL")}
                >
                  Copy URL
                </button>
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginTop: 10 }}>
              {!isKeyReady && modal?.type !== "gemini_setup" ? (
                <button
                  type="button"
                  className="action"
                  onClick={() => {
                    setSetupDismissed(true);
                    showToast("Local phone controls enabled · Gemini AI locked until key is validated");
                  }}
                >
                  Use Local Controls Only
                </button>
              ) : (
                <span className="muted" style={{ fontSize: 11 }}>
                  Model: {backendStatus.model}
                </span>
              )}
              {modal?.type === "gemini_setup" && (
                <button type="button" className="action" onClick={() => setModal(null)}>
                  Close
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
