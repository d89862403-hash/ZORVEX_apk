export interface BridgeResult {
  ok: boolean;
  supported: boolean;
  message: string;
  spokenMessage?: string;
  isNative: boolean;
  webLaunchUrl?: string;
  webLaunchLabel?: string;
}

export function isAndroidNative(): boolean {
  try {
    return Boolean(window.ZorvexAndroid?.isNativeAndroid?.());
  } catch {
    return false;
  }
}

export async function getBatteryStatus(): Promise<BridgeResult> {
  if (isAndroidNative() && window.ZorvexAndroid?.getBatteryInfo) {
    try {
      const raw = window.ZorvexAndroid.getBatteryInfo();
      const parsed = JSON.parse(raw) as { level: number; charging: boolean; statusText: string };
      return {
        ok: true,
        supported: true,
        isNative: true,
        message: parsed.statusText,
        spokenMessage: `Battery ${parsed.level}% par hai${parsed.charging ? " aur abhi charge ho rahi hai" : ""}.`,
      };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        isNative: true,
        message: err instanceof Error ? err.message : "Could not read Android battery status.",
      };
    }
  }

  const nav = navigator as Navigator & {
    getBattery?: () => Promise<{ level: number; charging: boolean }>;
  };
  if (typeof nav.getBattery === "function") {
    try {
      const battery = await nav.getBattery();
      const pct = Math.round(battery.level * 100);
      const state = battery.charging ? "Charging" : "Discharging";
      return {
        ok: true,
        supported: true,
        isNative: false,
        message: `Battery: ${pct}% (${state})`,
        spokenMessage: `Battery ${pct} percent hai${battery.charging ? ", aur charging chal rahi hai" : ""}.`,
      };
    } catch {
      return {
        ok: false,
        supported: false,
        isNative: false,
        message: "Browser blocked Battery API access.",
      };
    }
  }

  return {
    ok: false,
    supported: false,
    isNative: false,
    message: "Battery Status API is not supported in this browser; works natively via BatteryManager on Android.",
  };
}

export function toggleFlashlight(turnOn: boolean): BridgeResult {
  if (isAndroidNative() && window.ZorvexAndroid?.toggleTorch) {
    try {
      const res = JSON.parse(window.ZorvexAndroid.toggleTorch(turnOn)) as {
        ok: boolean;
        message: string;
      };
      return {
        ok: res.ok,
        supported: true,
        isNative: true,
        message: res.message,
        spokenMessage: res.ok ? (turnOn ? "Torch on kar diya hai." : "Torch band kar diya hai.") : res.message,
      };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        isNative: true,
        message: err instanceof Error ? err.message : "Android CameraManager torch error.",
      };
    }
  }

  return {
    ok: false,
    supported: false,
    isNative: false,
    message:
      "Flashlight control requires Android CameraManager (CAMERA permission) and is not available in desktop/sandboxed browsers.",
  };
}

export function adjustDeviceVolume(direction: "up" | "down" | "mute" | "unmute"): BridgeResult {
  if (isAndroidNative() && window.ZorvexAndroid?.adjustVolume) {
    try {
      const res = JSON.parse(window.ZorvexAndroid.adjustVolume(direction)) as {
        ok: boolean;
        message: string;
      };
      return {
        ok: res.ok,
        supported: true,
        isNative: true,
        message: res.message,
        spokenMessage: res.message,
      };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        isNative: true,
        message: err instanceof Error ? err.message : "Volume adjustment failed.",
      };
    }
  }

  return {
    ok: false,
    supported: false,
    isNative: false,
    message:
      "System volume control requires Android AudioManager and is restricted by web browsers.",
  };
}

export function controlDeviceMedia(action: "play_pause" | "play" | "pause" | "next"): BridgeResult {
  if (isAndroidNative() && window.ZorvexAndroid?.mediaControl) {
    try {
      const res = JSON.parse(window.ZorvexAndroid.mediaControl(action)) as {
        ok: boolean;
        message: string;
      };
      return {
        ok: res.ok,
        supported: true,
        isNative: true,
        message: res.message,
        spokenMessage: res.message,
      };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        isNative: true,
        message: err instanceof Error ? err.message : "Media key dispatch failed.",
      };
    }
  }

  return {
    ok: false,
    supported: false,
    isNative: false,
    message:
      "Global music play/pause requires Android AudioManager media key dispatch; not permitted from a browser tab.",
  };
}

const WEB_APP_LINKS: Array<{ match: string; label: string; url: string }> = [
  { match: "youtube", label: "Open YouTube", url: "https://www.youtube.com" },
  { match: "maps", label: "Open Google Maps", url: "https://maps.google.com" },
  { match: "spotify", label: "Open Spotify", url: "https://open.spotify.com" },
  { match: "gmail", label: "Open Gmail", url: "https://mail.google.com" },
  { match: "whatsapp", label: "Open WhatsApp Web", url: "https://web.whatsapp.com" },
  { match: "instagram", label: "Open Instagram", url: "https://www.instagram.com" },
  { match: "chrome", label: "Open Google", url: "https://www.google.com" },
  { match: "google", label: "Open Google", url: "https://www.google.com" },
];

export function openInstalledApp(appQuery: string): BridgeResult {
  const normalized = appQuery
    .replace(/\b(app|please|zara|bhai|abhi)\b/gi, "")
    .trim();

  if (isAndroidNative() && window.ZorvexAndroid?.openApp) {
    try {
      const res = JSON.parse(window.ZorvexAndroid.openApp(normalized || appQuery)) as {
        ok: boolean;
        message: string;
      };
      return {
        ok: res.ok,
        supported: true,
        isNative: true,
        message: res.message,
        spokenMessage: res.ok ? `${normalized || appQuery} open kar raha hoon.` : res.message,
      };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        isNative: true,
        message: err instanceof Error ? err.message : "Unable to launch app.",
      };
    }
  }

  const lower = (normalized || appQuery).toLowerCase();
  const webApp = WEB_APP_LINKS.find((entry) => lower.includes(entry.match));
  if (webApp) {
    return {
      ok: true,
      supported: false,
      isNative: false,
      webLaunchUrl: webApp.url,
      webLaunchLabel: webApp.label,
      message: `${webApp.label} link is ready on screen (native Android PackageManager auto-launch works inside the Android APK).`,
      spokenMessage: `Browser preview mein direct auto-launch restricted hai, maine screen par ${webApp.label} ka button de diya hai.`,
    };
  }

  return {
    ok: false,
    supported: false,
    isNative: false,
    message: `Launching "${normalized || appQuery}" uses Android PackageManager intents in the Android APK (browsers cannot launch native installed apps directly).`,
  };
}

export function speakResponse(text: string, lang: string = "en-IN", onDone?: () => void) {
  if (!text.trim()) {
    onDone?.();
    return;
  }

  if (isAndroidNative() && window.ZorvexAndroid?.speakText) {
    window.ZorvexAndroid.speakText(text, lang);
    // Native bridge triggers onAndroidSpeechState('STANDBY') when finished
    return;
  }

  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = lang.startsWith("hi") ? "hi-IN" : "en-IN";
      utterance.rate = 1.02;
      utterance.onend = () => onDone?.();
      utterance.onerror = () => onDone?.();
      window.speechSynthesis.speak(utterance);
      return;
    } catch {
      onDone?.();
      return;
    }
  }
  onDone?.();
}

export function stopSpeakingNow() {
  if (isAndroidNative() && window.ZorvexAndroid?.stopSpeaking) {
    window.ZorvexAndroid.stopSpeaking();
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}
