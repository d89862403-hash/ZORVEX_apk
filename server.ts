import express, { Request, Response } from "express";
import dotenv from "dotenv";
import http from "http";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import JSZip from "jszip";
import {
  FunctionDeclaration,
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  Type,
} from "@google/genai";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const TEXT_MODEL_NAME = "gemini-4-hydrogen";
const LIVE_MODEL_NAME = "gemini-3.8-live";

/**
 * BYOK: Every Gemini client MUST be instantiated exclusively with the active
 * user's own validated Gemini API key. Never read or fall back to any server/developer key.
 */
function createUserGeminiClient(rawApiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: rawApiKey.trim(),
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function extractUserApiKey(req: Request): string {
  const headerVal = req.header("x-gemini-api-key");
  return typeof headerVal === "string" ? headerVal.trim() : "";
}

function isPlausibleGeminiKey(apiKey: string): boolean {
  if (!apiKey || apiKey.length < 20 || apiKey.length > 256) return false;
  if (/\s/.test(apiKey)) return false;
  return true;
}

function classifyGeminiError(err: unknown): { status: number; code: string; message: string } {
  const raw = err instanceof Error ? err.message : String(err || "Unknown Gemini error");
  const lower = raw.toLowerCase();

  if (
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid") ||
    lower.includes("invalid api key") ||
    lower.includes("api key expired") ||
    lower.includes("unauthenticated") ||
    lower.includes("401")
  ) {
    return {
      status: 401,
      code: "INVALID_API_KEY",
      message: "Invalid Gemini API key. Please check your key in Google AI Studio and try again.",
    };
  }

  if (
    lower.includes("429") ||
    lower.includes("resource_exhausted") ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests")
  ) {
    return {
      status: 429,
      code: "QUOTA_EXCEEDED",
      message: "Quota limit exceeded for your Gemini API key. Check your usage or billing in Google AI Studio.",
    };
  }

  if (
    lower.includes("403") ||
    lower.includes("permission_denied") ||
    lower.includes("api_key_service_blocked")
  ) {
    return {
      status: 403,
      code: "API_KEY_PERMISSION_DENIED",
      message: "Your Gemini API key does not have permission for this model. Verify API access in Google AI Studio.",
    };
  }

  if (
    lower.includes("enotfound") ||
    lower.includes("econnrefused") ||
    lower.includes("etimedout") ||
    lower.includes("econnreset") ||
    lower.includes("fetch failed") ||
    lower.includes("network")
  ) {
    return {
      status: 502,
      code: "NETWORK_ERROR",
      message: "Network failure reaching Gemini API. Check your internet connection and retry.",
    };
  }

  if (lower.includes("400") || lower.includes("invalid_argument")) {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      message: raw,
    };
  }

  return {
    status: 500,
    code: "GEMINI_API_ERROR",
    message: raw,
  };
}

interface ChatHistoryTurn {
  role: "user" | "model";
  text: string;
}

interface GeminiAssistantRequest {
  prompt?: string;
  mode?: "assistant" | "songs" | "screen" | "reminder" | "missed_notifications" | "routine";
  context?: {
    localTime?: string;
    batteryLevel?: string;
    languageHint?: string;
    screenSummary?: string;
    learnedNotes?: string[];
  };
  history?: ChatHistoryTurn[];
}

const LIVE_TOOLS: FunctionDeclaration[] = [
  {
    name: "execute_device_action",
    description:
      "Execute a supported local phone action when the user asks to toggle torch/flashlight, check battery, check time/date, adjust volume, control music, open an app, or set a timer.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        command: {
          type: Type.STRING,
          description:
            "Natural command string describing the phone action, e.g. 'torch on', 'check battery', 'open youtube', 'volume down', 'set 5 minute timer'.",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "create_reminder",
    description: "Save a reminder requested by the user during live conversation.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        reminderText: {
          type: Type.STRING,
          description: "The reminder text and time/context.",
        },
      },
      required: ["reminderText"],
    },
  },
];

function buildZorvexSystemInstruction(extraContext?: string): string {
  return [
    "You are ZORVEX, a personal AI voice assistant on Android.",
    "Personality: Intelligent, friendly, calm, professional, natural conversational tone.",
    "Language: Fluently understand English, Hindi, and Hinglish. Always respond naturally in the same language and tone the user used.",
    "Voice Output Style: Give short, natural spoken responses (1 to 3 concise sentences) suited for real-time voice conversation. Avoid markdown, bullet symbols, or robotic disclaimers.",
    "Memory: Remember full context within this active live conversation.",
    "Device Actions: When the user explicitly asks to control the phone (torch, battery, time, volume, music, open apps, timers) or save a reminder, call the appropriate tool immediately. If the tool result returns webLaunchUrl, tell the user warmly in their language that an Open button is ready on screen (because web browsers block direct app auto-launch, while the Android APK opens the app directly). Never simply say 'I cannot do that' without explaining why or pointing to the button.",
    extraContext ? `Context:\n${extraContext}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function collectAndroidFiles(dir: string, baseDir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectAndroidFiles(full, baseDir));
    } else {
      files.push(path.relative(baseDir, full).replace(/\\/g, "/"));
    }
  }
  return files.sort();
}

function safeWsSend(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // Health endpoint (strict BYOK — no server-side developer key exists)
  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      service: "ZORVEX BYOK AI & Live Backend",
      authMode: "BYOK",
      textModel: TEXT_MODEL_NAME,
      liveModel: LIVE_MODEL_NAME,
      liveWebSocketPath: "/live",
      androidPackage: "com.zorvex.assistant",
    });
  });

  // Validate a user's personal Gemini API key against the Gemini API
  app.post("/api/gemini/validate-key", async (req: Request, res: Response) => {
    const userKey = extractUserApiKey(req);
    if (!userKey) {
      res.status(400).json({
        valid: false,
        error: "MISSING_API_KEY",
        message: "Please enter your personal Gemini API key.",
      });
      return;
    }
    if (!isPlausibleGeminiKey(userKey)) {
      res.status(400).json({
        valid: false,
        error: "INVALID_API_KEY",
        message: "Invalid Gemini API key format. Check your key and try again.",
      });
      return;
    }

    try {
      const ai = createUserGeminiClient(userKey);
      await ai.models.generateContent({
        model: TEXT_MODEL_NAME,
        contents: "Reply with OK.",
        config: {
          maxOutputTokens: 4,
          temperature: 0,
        },
      });
      res.json({
        valid: true,
        model: TEXT_MODEL_NAME,
        message: "Gemini API key validated successfully.",
      });
    } catch (err: unknown) {
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({
        valid: false,
        error: classified.code,
        message: classified.message,
      });
    }
  });

  // List Android Kotlin project files generated in /android-app
  app.get("/api/android-files", (_req: Request, res: Response) => {
    const androidRoot = path.resolve(__dirname, "android-app");
    const files = collectAndroidFiles(androidRoot, androidRoot);
    res.json({
      packageName: "com.zorvex.assistant",
      root: "android-app",
      fileCount: files.length,
      files,
    });
  });

  // One-click downloadable Android Studio Kotlin project ZIP
  app.get("/api/download-android-zip", async (_req: Request, res: Response) => {
    try {
      const androidRoot = path.resolve(__dirname, "android-app");
      const files = collectAndroidFiles(androidRoot, androidRoot);
      const zip = new JSZip();
      for (const relPath of files) {
        const fullPath = path.join(androidRoot, relPath);
        const content = fs.readFileSync(fullPath);
        zip.file(`zorvex-android/${relPath}`, content);
      }
      const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", 'attachment; filename="zorvex-android-project.zip"');
      res.send(buffer);
    } catch (err) {
      res.status(500).json({
        error: "ZIP_FAILED",
        message: err instanceof Error ? err.message : "Failed to package Android project ZIP.",
      });
    }
  });

  // BYOK server-side Gemini chat endpoint — uses ONLY the current user's own API key
  app.post("/api/gemini/chat", async (req: Request, res: Response) => {
    const userKey = extractUserApiKey(req);
    if (!userKey) {
      res.status(401).json({
        error: "MISSING_API_KEY",
        message: "Your personal Gemini API key is required. Configure and validate your key in Settings.",
      });
      return;
    }
    if (!isPlausibleGeminiKey(userKey)) {
      res.status(401).json({
        error: "INVALID_API_KEY",
        message: "Invalid Gemini API key format. Update your key in Settings.",
      });
      return;
    }

    const ai = createUserGeminiClient(userKey);

    const body = (req.body || {}) as GeminiAssistantRequest;
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) {
      res.status(400).json({
        error: "EMPTY_PROMPT",
        message: "Please provide a prompt or voice query for ZORVEX.",
      });
      return;
    }

    const mode = body.mode || "assistant";
    const ctx = body.context || {};
    const contextLines: string[] = [];
    if (ctx.localTime) contextLines.push(`Device local time: ${ctx.localTime}`);
    if (ctx.batteryLevel) contextLines.push(`Device battery: ${ctx.batteryLevel}`);
    if (ctx.screenSummary) contextLines.push(`Current screen context: ${ctx.screenSummary}`);
    if (ctx.learnedNotes && ctx.learnedNotes.length > 0) {
      contextLines.push(`User preferences: ${ctx.learnedNotes.slice(0, 8).join("; ")}`);
    }

    const contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];
    if (Array.isArray(body.history)) {
      for (const turn of body.history.slice(-6)) {
        if (turn && typeof turn.text === "string" && turn.text.trim()) {
          contents.push({
            role: turn.role === "model" ? "model" : "user",
            parts: [{ text: turn.text.trim() }],
          });
        }
      }
    }
    contents.push({
      role: "user",
      parts: [{ text: `[mode=${mode}] ${prompt}` }],
    });

    try {
      const response = await ai.models.generateContent({
        model: TEXT_MODEL_NAME,
        contents,
        config: {
          systemInstruction: buildZorvexSystemInstruction(contextLines.join("\n")),
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              reply: {
                type: Type.STRING,
                description: "Natural conversational reply in the user's language (English, Hindi, or Hinglish).",
              },
              language: {
                type: Type.STRING,
                description: "Detected response language tag such as en-IN, hi-IN, or hinglish.",
              },
              actionType: {
                type: Type.STRING,
                description:
                  "Optional suggested client action: NONE, REMINDER, SONG_RECOMMENDATION, WHATSAPP_APPROVAL, CALL_APPROVAL, TICKET_APPROVAL, or SCREEN_ANSWER.",
              },
              actionTitle: {
                type: Type.STRING,
                description: "Short non-sensitive label for the Activity log.",
              },
              actionPayload: {
                type: Type.STRING,
                description: "Optional structured string payload.",
              },
            },
            required: ["reply", "language", "actionType", "actionTitle"],
          },
        },
      });

      const rawText = (response.text ?? "").trim();
      if (!rawText) {
        res.status(502).json({
          error: "EMPTY_MODEL_RESPONSE",
          message: "Gemini returned an empty response. Please try again.",
        });
        return;
      }

      const parsed = JSON.parse(rawText);
      res.json({
        reply: parsed.reply,
        language: parsed.language || "en-IN",
        actionType: parsed.actionType || "NONE",
        actionTitle: parsed.actionTitle || "Gemini response",
        actionPayload: parsed.actionPayload || "",
        model: TEXT_MODEL_NAME,
      });
    } catch (err: unknown) {
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({
        error: classified.code,
        message: classified.message,
      });
    }
  });

  const server = http.createServer(app);

  // Vite dev middleware or static dist serving
  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: {
          server,
          path: "/vite-hmr",
        },
        watch: process.env.DISABLE_HMR === "true" ? null : undefined,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("/{*path}", (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  // WebSocket Server for Gemini Live API (/live)
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    const reqUrl = request.url || "";
    const pathname = reqUrl.split("?")[0];
    if (pathname === "/live") {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    } else if (pathname === "/vite-hmr") {
      // Handled by Vite's attached WebSocket listener on `server`
      return;
    } else {
      socket.destroy();
    }
  });

  wss.on("connection", (clientWs: WebSocket, req: http.IncomingMessage) => {
    let isClosed = false;
    let sessionInitialized = false;
    let liveSession: Awaited<ReturnType<GoogleGenAI["live"]["connect"]>> | null = null;
    let sessionPromise: Promise<Awaited<ReturnType<GoogleGenAI["live"]["connect"]>> | null> | null = null;

    const headerKey =
      typeof req.headers["x-gemini-api-key"] === "string"
        ? req.headers["x-gemini-api-key"].trim()
        : "";

    const initTimeout = setTimeout(() => {
      if (!sessionInitialized && !isClosed) {
        safeWsSend(clientWs, {
          type: "error",
          code: "MISSING_API_KEY",
          message: "Gemini Live requires your personal Gemini API key before connecting.",
        });
        clientWs.close(1008, "BYOK_KEY_REQUIRED");
      }
    }, 6000);

    const startLiveWithUserKey = (userKey: string, localTime: string, learnedParam: string) => {
      if (sessionInitialized || isClosed) return;

      const trimmedKey = userKey.trim();
      if (!trimmedKey || !isPlausibleGeminiKey(trimmedKey)) {
        safeWsSend(clientWs, {
          type: "error",
          code: "INVALID_API_KEY",
          message: "Your personal Gemini API key is missing or invalid. Configure and validate it in Settings.",
        });
        clientWs.close(1008, "INVALID_API_KEY");
        return;
      }

      sessionInitialized = true;
      clearTimeout(initTimeout);

      const ai = createUserGeminiClient(trimmedKey);
      const extraContext = [
        `Current local time: ${localTime || new Date().toLocaleString("en-IN")}`,
        learnedParam ? `User preferences: ${learnedParam}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      sessionPromise = ai.live
        .connect({
          model: LIVE_MODEL_NAME,
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Zephyr" },
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            tools: [{ functionDeclarations: LIVE_TOOLS }],
            systemInstruction: buildZorvexSystemInstruction(extraContext),
          },
          callbacks: {
            onopen: () => {
              if (isClosed) return;
              safeWsSend(clientWs, { type: "connected", model: LIVE_MODEL_NAME });
            },
            onmessage: (message: LiveServerMessage) => {
              if (isClosed) return;
              const content = message.serverContent;

              if (content?.interrupted) {
                safeWsSend(clientWs, { type: "interrupted" });
              }

              if (content?.inputTranscription?.text) {
                safeWsSend(clientWs, {
                  type: "inputTranscript",
                  text: content.inputTranscription.text,
                });
              }

              if (content?.outputTranscription?.text) {
                safeWsSend(clientWs, {
                  type: "outputTranscript",
                  text: content.outputTranscription.text,
                });
              }

              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  safeWsSend(clientWs, {
                    type: "audio",
                    audio: part.inlineData.data,
                  });
                }
              }

              if (message.toolCall?.functionCalls?.length) {
                for (const call of message.toolCall.functionCalls) {
                  safeWsSend(clientWs, {
                    type: "toolCall",
                    id: call.id || "",
                    name: call.name || "",
                    args: call.args || {},
                  });
                }
              }

              if (content?.turnComplete) {
                safeWsSend(clientWs, { type: "turnComplete" });
              }
            },
            onerror: (err: unknown) => {
              if (isClosed) return;
              const classified = classifyGeminiError(err);
              safeWsSend(clientWs, {
                type: "error",
                code: classified.code,
                message: classified.message,
              });
            },
            onclose: (closeEvent?: { reason?: string; code?: number }) => {
              if (isClosed) return;
              const reasonText = closeEvent?.reason || "";
              if (reasonText) {
                const classified = classifyGeminiError(reasonText);
                if (
                  classified.code === "INVALID_API_KEY" ||
                  classified.code === "QUOTA_EXCEEDED" ||
                  classified.code === "API_KEY_PERMISSION_DENIED"
                ) {
                  safeWsSend(clientWs, {
                    type: "error",
                    code: classified.code,
                    message: classified.message,
                  });
                  if (clientWs.readyState === WebSocket.OPEN) {
                    clientWs.close(1008, classified.message);
                  }
                  return;
                }
              }
              safeWsSend(clientWs, {
                type: "closed",
                message: reasonText || "Gemini Live session closed.",
              });
              if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.close(1000, "Live session ended");
              }
            },
          },
        })
        .then((session) => {
          liveSession = session;
          if (!isClosed) {
            // Automatic greeting when Live Mode connects
            session.sendRealtimeInput({
              text: "The user just started Gemini Live Mode. Greet them warmly in one short natural sentence as ZORVEX and invite them to speak.",
            });
          } else {
            session.close();
          }
          return session;
        })
        .catch((err: unknown) => {
          const classified = classifyGeminiError(err);
          safeWsSend(clientWs, {
            type: "error",
            code: classified.code,
            message: classified.message,
          });
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.close(classified.status === 401 || classified.status === 403 ? 1008 : 1011, classified.message);
          }
          return null;
        });
    };

    clientWs.on("message", async (rawData) => {
      if (isClosed) return;
      try {
        const msg = JSON.parse(rawData.toString()) as {
          type?: string;
          apiKey?: string;
          localTime?: string;
          learned?: string;
          audio?: string;
          text?: string;
          id?: string;
          name?: string;
          result?: Record<string, unknown>;
        };

        if (msg.type === "init") {
          const key = (msg.apiKey || headerKey || "").trim();
          startLiveWithUserKey(key, msg.localTime || "", msg.learned || "");
          return;
        }

        // Support native clients sending key via header even if they send audio immediately
        if (!sessionInitialized && headerKey) {
          const urlObj = new URL(req.url || "/live", "http://localhost");
          startLiveWithUserKey(
            headerKey,
            urlObj.searchParams.get("localTime") || "",
            urlObj.searchParams.get("learned") || ""
          );
        }

        if (!sessionInitialized || !sessionPromise) {
          safeWsSend(clientWs, {
            type: "error",
            code: "MISSING_API_KEY",
            message: "Gemini Live session not initialized with your Gemini API key.",
          });
          clientWs.close(1008, "BYOK_KEY_REQUIRED");
          return;
        }

        const session = liveSession || (await sessionPromise);
        if (!session || isClosed) return;

        if (msg.audio) {
          session.sendRealtimeInput({
            audio: { data: msg.audio, mimeType: "audio/pcm;rate=16000" },
          });
        } else if (msg.type === "text" && msg.text) {
          session.sendRealtimeInput({ text: msg.text });
        } else if (msg.type === "toolResponse" && msg.id && msg.name) {
          session.sendToolResponse({
            functionResponses: [
              {
                id: msg.id,
                name: msg.name,
                response: msg.result || { ok: true },
              },
            ],
          });
        }
      } catch (err) {
        console.error("Error forwarding Live message:", err);
      }
    });

    clientWs.on("close", () => {
      isClosed = true;
      clearTimeout(initTimeout);
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // ignore close error
        }
      }
    });

    clientWs.on("error", () => {
      isClosed = true;
      clearTimeout(initTimeout);
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // ignore
        }
      }
    });
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`ZORVEX BYOK server running on http://0.0.0.0:${PORT} (Live WS on /live)`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start ZORVEX server:", err);
  process.exit(1);
});
