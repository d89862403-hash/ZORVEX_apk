export type AssistantState =
  | "STANDBY"
  | "CONNECTING"
  | "LISTENING"
  | "THINKING"
  | "SPEAKING"
  | "INTERRUPTED"
  | "ERROR";

export type NavPage = "home" | "automations" | "activity" | "settings";

export type ActionSource = "LOCAL" | "GEMINI" | "LIVE" | "ROUTINE" | "APPROVAL";

export interface ActivityEntry {
  id: string;
  actionName: string;
  timestamp: string;
  status: "Done" | "Pending OK" | "Restricted" | "Error";
  source: ActionSource;
}

export interface CustomRoutine {
  id: string;
  name: string;
  voiceTrigger: string;
  steps: string[];
  builtIn?: boolean;
}

export interface ActiveTimer {
  id: string;
  label: string;
  remainingSeconds: number;
  totalSeconds: number;
}

export interface ReminderEntry {
  id: string;
  text: string;
  createdAt: string;
}

export interface ZorvexSettings {
  talkOverZorvex: boolean;
  waveToInterrupt: boolean;
  floatingOrb: boolean;
  missedNotifications: boolean;
  wakeWord: boolean;
  backgroundRunning: boolean;
  localCommands: boolean;
  phoneSpeechService: boolean;
  learningEnabled: boolean;
}

export type PermissionBadgeStatus = "GRANTED" | "NOT_GRANTED" | "NOT_APPLICABLE";

export interface PermissionDashboardItem {
  key: string;
  label: string;
  status: PermissionBadgeStatus;
  source: "runtime" | "settings" | "hardware" | "system";
  detail: string;
}

export interface AndroidFullStatus {
  permissions?: {
    items?: PermissionDashboardItem[];
    microphone?: PermissionBadgeStatus;
    camera?: PermissionBadgeStatus;
    notifications?: PermissionBadgeStatus;
    overlay?: PermissionBadgeStatus;
    notificationListener?: PermissionBadgeStatus;
    batteryOptimization?: PermissionBadgeStatus;
    defaultAssistant?: PermissionBadgeStatus;
    proximitySensor?: PermissionBadgeStatus;
    speechRecognition?: PermissionBadgeStatus;
  };
  keyConfigured?: boolean;
  keyValidated?: boolean;
  maskedKey?: string;
  backgroundRunning?: boolean;
  backgroundStatusText?: string;
  wakeWordEnabled?: boolean;
  wakeWordActive?: boolean;
  floatingOrbRunning?: boolean;
  overlayPermitted?: boolean;
  notificationListenerPermitted?: boolean;
  notificationListenerConnected?: boolean;
  waveInterruptAvailable?: boolean;
  waveInterruptEnabled?: boolean;
  waveSensorName?: string;
  talkOverEnabled?: boolean;
  localCommandsEnabled?: boolean;
  phoneSpeechAvailable?: boolean;
  phoneSpeechEnabled?: boolean;
  phoneSpeechListening?: boolean;
  defaultAssistantActive?: boolean;
  learningEnabled?: boolean;
  learnedNotes?: string[];
}

export interface GeminiKeyStatus {
  checked: boolean;
  configured: boolean;
  validated: boolean;
  maskedKey: string;
  storageLabel: string;
  validatedAt?: string | null;
}

export interface PendingApproval {
  id: string;
  type: "WHATSAPP" | "CALL" | "TICKET";
  title: string;
  summary: string;
  recipient?: string;
  message?: string;
  phoneNumber?: string;
  query?: string;
}

export interface ZorvexNativeBridge {
  isNativeAndroid?: () => boolean;
  getGeminiKeyStatus?: () => string;
  validateAndSaveGeminiKey?: (requestId: string, apiKey: string, saveOnSuccess: boolean) => void;
  validateStoredGeminiKey?: (requestId: string) => void;
  removeGeminiKey?: () => string;
  startLiveSession?: () => string | void;
  endLiveSession?: () => void;
  isLiveSessionActive?: () => boolean;
  sendLiveToolResult?: (callId: string, toolName: string, resultJson: string) => void;
  toggleTorch?: (turnOn: boolean) => string;
  getBatteryInfo?: () => string;
  adjustVolume?: (direction: "up" | "down" | "mute" | "unmute") => string;
  mediaControl?: (action: "play_pause" | "play" | "pause" | "next") => string;
  openApp?: (appQuery: string) => string;
  setTimer?: (seconds: number, label: string) => string;
  setAlarm?: (hour: number, minute: number, label: string) => string;
  openDialer?: (phoneNumber: string) => string;
  sendWhatsAppDraft?: (recipient: string, message: string) => string;
  startListening?: (lang: string) => void;
  stopListening?: () => void;
  speakText?: (text: string, lang: string) => void;
  stopSpeaking?: () => void;
  setTalkOverEnabled?: (enabled: boolean) => string;
  setWaveInterruptEnabled?: (enabled: boolean) => string;
  setFloatingOrbEnabled?: (enabled: boolean) => string;
  setMissedNotificationsEnabled?: (enabled: boolean) => string;
  setWakeWordEnabled?: (enabled: boolean) => string;
  setBackgroundRunning?: (enabled: boolean) => string;
  setLocalCommandsEnabled?: (enabled: boolean) => string;
  setPhoneSpeechServiceEnabled?: (enabled: boolean) => string;
  startPhoneSpeechRecognition?: (lang: string) => string;
  stopPhoneSpeechRecognition?: () => void;
  setLearningEnabled?: (enabled: boolean) => string;
  recordLearnedPreference?: (note: string) => string;
  getLearnedPreferencesJson?: () => string;
  clearLearnedPreferences?: () => string;
  openAssistantSettings?: () => boolean | void;
  openAppPermissions?: () => void;
  openBackgroundSettings?: () => void;
  getPermissionStatusJson?: () => string;
  getFullStatusJson?: () => string;
  requestPermission?: (permissionKey: string) => string;
  getMissedNotificationsSummary?: () => string;
}

declare global {
  interface Window {
    ZorvexAndroid?: ZorvexNativeBridge;
    onAndroidSpeechResult?: (transcript: string) => void;
    onAndroidSpeechState?: (state: AssistantState) => void;
    onAndroidSpeechError?: (error: string) => void;
    onAndroidWaveInterrupt?: () => void;
    onAndroidLiveState?: (state: AssistantState) => void;
    onAndroidLiveAudioLevel?: (level: number) => void;
    onAndroidLiveTranscript?: (role: "user" | "model", text: string) => void;
    onAndroidLiveError?: (error: string) => void;
    onAndroidLiveToolCall?: (callJson: string) => void;
    onAndroidKeyValidationResult?: (resultJson: string) => void;
    onAndroidShowApiKeySetup?: () => void;
    onAndroidStatusChanged?: (fullStatusJson: string) => void;
    onAndroidFeatureMessage?: (message: string) => void;
  }
}
