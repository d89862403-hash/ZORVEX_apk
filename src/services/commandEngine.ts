import {
  adjustDeviceVolume,
  controlDeviceMedia,
  getBatteryStatus,
  isAndroidNative,
  openInstalledApp,
  stopSpeakingNow,
  toggleFlashlight,
} from "./nativeBridge";
import { ActionSource, CustomRoutine, PendingApproval } from "../types/zorvex";

export interface CommandOutcome {
  handledLocally: boolean;
  reply: string;
  spokenReply?: string;
  language: string;
  actionName: string;
  status: "Done" | "Pending OK" | "Restricted" | "Error";
  source: ActionSource;
  timerSeconds?: number;
  timerLabel?: string;
  alarmTime?: { hour: number; minute: number; label: string };
  pendingApproval?: PendingApproval;
  runRoutine?: CustomRoutine;
  openGeminiPrompt?: boolean;
  stopCommand?: boolean;
  geminiForwardPrompt?: string;
  actionUrl?: string;
  actionLabel?: string;
}

function stripWakePrefix(input: string): string {
  return input
    .replace(/^(hey\s+|ok\s+|hi\s+)?zorvex[\s,.:!?-]*/i, "")
    .trim();
}

export async function parseAndExecuteLocalCommand(
  rawInput: string,
  options: {
    localCommandsEnabled: boolean;
    routines: CustomRoutine[];
    torchCurrentlyOn: boolean;
  }
): Promise<CommandOutcome | null> {
  const cleaned = stripWakePrefix(rawInput);
  const lower = cleaned.toLowerCase();

  if (!cleaned) {
    return null;
  }

  // 1. Stop / Cancel commands (always active)
  if (
    /^(stop|cancel|ruko|band karo|chup|quiet|shut up|stop zorvex)$/i.test(lower) ||
    lower.includes("stop zorvex")
  ) {
    stopSpeakingNow();
    return {
      handledLocally: true,
      reply: "Stopped.",
      spokenReply: "",
      language: "en-IN",
      actionName: "Stopped active assistant action",
      status: "Done",
      source: "LOCAL",
      stopCommand: true,
    };
  }

  // 2. Match custom or built-in routine voice trigger
  const matchedRoutine = options.routines.find((r) => {
    const trig = r.voiceTrigger.toLowerCase().trim();
    return trig.length > 0 && (lower === trig || lower.includes(trig));
  });
  if (matchedRoutine) {
    return {
      handledLocally: true,
      reply: `Running routine: ${matchedRoutine.name}`,
      spokenReply: `${matchedRoutine.name} routine chalu kar raha hoon.`,
      language: "en-IN",
      actionName: `Routine: ${matchedRoutine.name}`,
      status: "Done",
      source: "ROUTINE",
      runRoutine: matchedRoutine,
    };
  }

  // 3. Explicit "ask gemini" phrase without actual question yet
  if (/^(gemini se (ek )?(question|sawal) puch(o|na)|open gemini|ask gemini)$/i.test(lower)) {
    return {
      handledLocally: true,
      reply: "Gemini ready hai. Apna sawal puchiye.",
      spokenReply: "Gemini ready hai. Apna sawal puchiye.",
      language: "hi-IN",
      actionName: "Opened Gemini prompt",
      status: "Done",
      source: "GEMINI",
      openGeminiPrompt: true,
    };
  }

  // If the user says "Gemini se pucho <actual question>", forward directly to Gemini
  const geminiAskMatch = cleaned.match(/^(?:gemini\s+se\s+(?:ek\s+)?(?:question|sawal)\s+puch(?:o|na)\s+|ask\s+gemini\s+)(.+)$/i);
  if (geminiAskMatch && geminiAskMatch[1]?.trim()) {
    return {
      handledLocally: false,
      reply: "",
      language: "en-IN",
      actionName: "Asked Gemini",
      status: "Done",
      source: "GEMINI",
      geminiForwardPrompt: geminiAskMatch[1].trim(),
    };
  }

  // 4. Sensitive approval-gated actions (WhatsApp, Phone Call, Movie Tickets)
  if (lower.includes("whatsapp") && (lower.includes("send") || lower.includes("bhej") || lower.includes("message") || lower.includes("likh"))) {
    const toMatch = cleaned.match(/(?:to|ko)\s+([a-zA-Z0-9\s]+?)(?:\s+(?:that|ki|saying|:)\s+(.+))?$/i);
    const recipient = toMatch?.[1]?.trim() || "Contact";
    const msg = toMatch?.[2]?.trim() || cleaned;
    return {
      handledLocally: true,
      reply: `WhatsApp message prepared for ${recipient}. Please confirm before sending.`,
      spokenReply: `${recipient} ke liye WhatsApp message tayyar hai. Bhejne se pehle confirm karein.`,
      language: "en-IN",
      actionName: `Prepared WhatsApp message (${recipient})`,
      status: "Pending OK",
      source: "APPROVAL",
      pendingApproval: {
        id: crypto.randomUUID(),
        type: "WHATSAPP",
        title: "Approve WhatsApp Message",
        summary: `Prepare WhatsApp message to ${recipient}. ZORVEX never sends messages without your OK.`,
        recipient,
        message: msg,
      },
    };
  }

  if (/\b(call|phone|dial|baat karao)\b/i.test(lower) && !lower.includes("callback")) {
    const target = cleaned.replace(/^(call|phone|dial)\s+/i, "").trim() || "Contact";
    return {
      handledLocally: true,
      reply: `Ready to open dialer for ${target}. Confirm to proceed.`,
      spokenReply: `${target} ko call karne ke liye dialer open karoon? Confirm karein.`,
      language: "en-IN",
      actionName: `Prepared phone call (${target})`,
      status: "Pending OK",
      source: "APPROVAL",
      pendingApproval: {
        id: crypto.randomUUID(),
        type: "CALL",
        title: "Approve Phone Call Assistance",
        summary: `ZORVEX will open the Android phone dialer for "${target}" so you can place the call.`,
        phoneNumber: target,
      },
    };
  }

  if (lower.includes("movie") || lower.includes("ticket")) {
    return {
      handledLocally: true,
      reply: "Movie ticket options require your approval before booking or payment.",
      spokenReply: "Movie ticket options check kar raha hoon. Payment ke liye aapki approval zaroori hogi.",
      language: "en-IN",
      actionName: "Movie ticket assistance prepared",
      status: "Pending OK",
      source: "APPROVAL",
      pendingApproval: {
        id: crypto.randomUUID(),
        type: "TICKET",
        title: "Approve Movie Ticket Search",
        summary: "Review movie ticket options. Any booking or payment requires your explicit confirmation.",
        query: cleaned,
      },
    };
  }

  if (!options.localCommandsEnabled) {
    return null;
  }

  // 5. Flashlight / Torch
  if (/\b(torch|flashlight|flash light|light)\b/i.test(lower)) {
    const turnOff = /\b(off|band|close|disable)\b/i.test(lower);
    const turnOn = /\b(on|chalu|jalao|enable|open)\b/i.test(lower) ? true : !turnOff && !options.torchCurrentlyOn;
    const res = toggleFlashlight(turnOn);
    return {
      handledLocally: true,
      reply: res.message,
      spokenReply: res.spokenMessage || res.message,
      language: "en-IN",
      actionName: turnOn ? "Flashlight ON requested" : "Flashlight OFF requested",
      status: res.ok ? "Done" : "Restricted",
      source: "LOCAL",
    };
  }

  // 6. Battery
  if (/\b(battery|charge|charging)\b/i.test(lower)) {
    const res = await getBatteryStatus();
    return {
      handledLocally: true,
      reply: res.message,
      spokenReply: res.spokenMessage || res.message,
      language: "en-IN",
      actionName: "Checked battery status",
      status: res.ok ? "Done" : "Restricted",
      source: "LOCAL",
    };
  }

  // 7. Time & Date
  if (
    /\b(time|baje|samay|waqt|clock)\b/i.test(lower) ||
    /\b(date|tarikh|tareekh|aaj kya din|today)\b/i.test(lower)
  ) {
    const now = new Date();
    const timeStr = now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
    const dateStr = now.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const asksDate = /\b(date|tarikh|tareekh|din|today)\b/i.test(lower);
    const reply = asksDate ? `Today is ${dateStr}, ${timeStr}.` : `Abhi ${timeStr} baje hain (${dateStr}).`;
    return {
      handledLocally: true,
      reply,
      spokenReply: reply,
      language: "en-IN",
      actionName: asksDate ? "Checked current date & time" : "Checked current time",
      status: "Done",
      source: "LOCAL",
    };
  }

  // 8. Volume control
  if (/\b(volume|awaaz|awaz|sound|mute|unmute)\b/i.test(lower)) {
    let dir: "up" | "down" | "mute" | "unmute" = "up";
    if (/\bunmute\b/i.test(lower)) dir = "unmute";
    else if (/\bmute|silent|chup\b/i.test(lower)) dir = "mute";
    else if (/\b(down|kam|low|decrease|reduce|ghatao)\b/i.test(lower)) dir = "down";
    else if (/\b(up|badhao|zyada|high|increase|full)\b/i.test(lower)) dir = "up";

    const res = adjustDeviceVolume(dir);
    return {
      handledLocally: true,
      reply: res.message,
      spokenReply: res.spokenMessage || res.message,
      language: "en-IN",
      actionName: `Volume control (${dir})`,
      status: res.ok ? "Done" : "Restricted",
      source: "LOCAL",
    };
  }

  // 9. Music Play/Pause/Next
  if (/\b(music|song|gaana|gana|playback)\b/i.test(lower) && /\b(play|pause|resume|next|stop|chalao|roko)\b/i.test(lower)) {
    const act = /\b(pause|stop|roko)\b/i.test(lower)
      ? "pause"
      : /\bnext\b/i.test(lower)
        ? "next"
        : "play_pause";
    const res = controlDeviceMedia(act);
    return {
      handledLocally: true,
      reply: res.message,
      spokenReply: res.spokenMessage || res.message,
      language: "en-IN",
      actionName: `Music control (${act})`,
      status: res.ok ? "Done" : "Restricted",
      source: "LOCAL",
    };
  }

  // 10. Timers (English + Hindi/Hinglish: "5 minute ka timer lagao", "set timer for 30 seconds")
  const timerMatch = lower.match(/(\d+)\s*(second|sec|minute|min|hour|hr|ghanta|ghante|minat)/i);
  if (lower.includes("timer") && timerMatch) {
    const value = Math.max(1, parseInt(timerMatch[1], 10));
    const unit = timerMatch[2].toLowerCase();
    const seconds =
      unit.startsWith("hour") || unit.startsWith("hr") || unit.startsWith("ghant")
        ? value * 3600
        : unit.startsWith("min")
          ? value * 60
          : value;
    const label = `${value} ${unit} timer`;

    if (isAndroidNative() && window.ZorvexAndroid?.setTimer) {
      try {
        window.ZorvexAndroid.setTimer(seconds, label);
      } catch {
        // Fallback to in-app countdown timer as well
      }
    }

    return {
      handledLocally: true,
      reply: `${label} set kar diya hai.`,
      spokenReply: `${value} ${unit} ka timer set kar diya hai.`,
      language: "hi-IN",
      actionName: `Set timer (${label})`,
      status: "Done",
      source: "LOCAL",
      timerSeconds: seconds,
      timerLabel: label,
    };
  }

  // 11. Alarms
  const alarmMatch = lower.match(/alarm.*?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (lower.includes("alarm") && alarmMatch) {
    let hour = parseInt(alarmMatch[1], 10);
    const minute = alarmMatch[2] ? parseInt(alarmMatch[2], 10) : 0;
    const meridiem = alarmMatch[3]?.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;

    if (isAndroidNative() && window.ZorvexAndroid?.setAlarm) {
      const res = JSON.parse(window.ZorvexAndroid.setAlarm(hour, minute, "ZORVEX Alarm")) as {
        ok: boolean;
        message: string;
      };
      return {
        handledLocally: true,
        reply: res.message,
        spokenReply: res.message,
        language: "en-IN",
        actionName: `Set alarm (${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")})`,
        status: res.ok ? "Done" : "Restricted",
        source: "LOCAL",
        alarmTime: { hour, minute, label: "ZORVEX Alarm" },
      };
    }

    const formatted = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    return {
      handledLocally: true,
      reply: `System alarm creation (${formatted}) uses Android AlarmClock intent in the Android APK.`,
      spokenReply: `Android app mein ${formatted} ka system alarm set ho jayega.`,
      language: "en-IN",
      actionName: `Alarm requested (${formatted})`,
      status: "Restricted",
      source: "LOCAL",
    };
  }

  // 12. Open installed apps ("YouTube kholo", "YouTube open karo", "Please open YouTube app")
  const openHindi = cleaned.match(/^(?:please\s+|zara\s+)?(.+?)\s+(?:kholo|khol\s+do|chalao|chala\s+do|open\s+karo|open\s+kar\s+do)$/i);
  const openEnglish = cleaned.match(/^(?:please\s+)?(?:open|launch|start)\s+(.+)$/i);
  const appTarget = (openHindi?.[1] || openEnglish?.[1] || "")
    .replace(/\b(app|application)\b/gi, "")
    .trim();
  if (appTarget && !/\b(gemini|settings|activity|automations)\b/i.test(appTarget)) {
    const res = openInstalledApp(appTarget);
    return {
      handledLocally: true,
      reply: res.message,
      spokenReply: res.spokenMessage || res.message,
      language: "en-IN",
      actionName: `Open app: ${appTarget}`,
      status: res.ok ? "Done" : "Restricted",
      source: "LOCAL",
      actionUrl: res.webLaunchUrl,
      actionLabel: res.webLaunchLabel,
    };
  }

  return null;
}
