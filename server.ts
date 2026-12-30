import express from 'express';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { createServer as createViteServer } from 'vite';

dotenv.config();

interface FirebaseAppletConfig {
  projectId?: string;
}

function loadFirebaseProjectId(): string | null {
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (!fs.existsSync(configPath)) return null;
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as FirebaseAppletConfig;
    const pid = raw?.projectId?.trim();
    if (!pid || pid === 'remixed-project-id') return null;
    return pid;
  } catch {
    return null;
  }
}

const firebaseProjectId = loadFirebaseProjectId();
const adminApp = firebaseProjectId
  ? getApps().length
    ? getApp()
    : initializeApp({ projectId: firebaseProjectId })
  : null;
const adminAuth = adminApp ? getAdminAuth(adminApp) : null;

interface VerifiedCaller {
  mode: 'google-verified' | 'guest';
  uid?: string;
  email?: string;
  name?: string;
}

async function verifyBearerToken(req: express.Request): Promise<VerifiedCaller> {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return { mode: 'guest' };
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token || token === 'guest-demo-session') {
    return { mode: 'guest' };
  }
  if (!adminAuth) {
    throw new Error('AUTH_NOT_CONFIGURED');
  }
  const decoded = await adminAuth.verifyIdToken(token);
  return {
    mode: 'google-verified',
    uid: decoded.uid,
    email: decoded.email,
    name: typeof decoded.name === 'string' ? decoded.name : undefined,
  };
}

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use('/api', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Simulate-429');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});

app.use(express.json({ limit: '1mb' }));

const geminiApiKey = process.env.GEMINI_API_KEY;
const ai = new GoogleGenAI({
  apiKey: geminiApiKey,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

// Dedicated v1beta client for Gemini 3.8 TTS (speech_metadata & speech_config).
const audioAi = new GoogleGenAI({
  apiKey: geminiApiKey,
  apiVersion: 'v1beta',
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const ASSISTANT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    mode: {
      type: 'string',
      enum: ['ACTION', 'QA'],
      description: 'Strictly ACTION for phone/app automation or QA for general questions.',
    },
    detectedLanguage: {
      type: 'string',
      enum: ['hi-IN', 'en-IN', 'en-US'],
      description: 'Detected language locale of the user request.',
    },
    confidence: {
      type: 'number',
      description: 'Routing confidence between 0.0 and 1.0.',
    },
    emotionStyle: {
      type: 'string',
      description:
        'Short natural TTS speaking direction matching the reply mood (e.g. "Warm, cheerful, smiling like a close friend", "Playful and enthusiastic", "Gentle, calm and reassuring").',
    },
    spokenReply: {
      type: 'string',
      description:
        'Concise warm natural female assistant reply (1 to 2 sentences) suitable for TextToSpeech with no markdown symbols.',
    },
    displayAnswer: {
      type: 'string',
      description:
        'Helpful readable response shown on screen. For QA, provide a clear complete answer. For ACTION, summarize what will happen.',
    },
    action: {
      type: 'object',
      properties: {
        actionType: {
          type: 'string',
          enum: [
            'OPEN_APP',
            'SEARCH_IN_APP',
            'ACCESSIBILITY_UI_ACTION',
            'GLOBAL_ACTION',
            'NONE',
          ],
        },
        targetAppName: { type: 'string' },
        targetPackage: { type: 'string' },
        intentAction: { type: 'string' },
        intentUri: { type: 'string' },
        query: { type: 'string' },
        requiresConfirmation: { type: 'boolean' },
        safetyLevel: {
          type: 'string',
          enum: ['SAFE', 'CONFIRM_REQUIRED', 'BLOCKED'],
        },
        safetyReason: { type: 'string' },
        accessibilitySteps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              stepOrder: { type: 'integer' },
              operation: {
                type: 'string',
                enum: [
                  'FIND_NODE',
                  'CLICK',
                  'SET_TEXT',
                  'SCROLL',
                  'WAIT_MS',
                  'GLOBAL_BACK',
                  'GLOBAL_HOME',
                ],
              },
              targetHint: { type: 'string' },
              value: { type: 'string' },
            },
            required: ['stepOrder', 'operation', 'targetHint', 'value'],
          },
        },
      },
      required: [
        'actionType',
        'targetAppName',
        'targetPackage',
        'intentAction',
        'intentUri',
        'query',
        'requiresConfirmation',
        'safetyLevel',
        'safetyReason',
        'accessibilitySteps',
      ],
    },
  },
  required: [
    'mode',
    'detectedLanguage',
    'confidence',
    'emotionStyle',
    'spokenReply',
    'displayAnswer',
    'action',
  ],
};

const COMPACT_SYSTEM_INSTRUCTION = `You are Luna, a lively, warm, expressive bilingual (Hindi/Hinglish/English) female voice assistant — talking like a fun, caring close friend with natural emotion.
Return ONE compact JSON object with no markdown or code fences:
- For general questions (QA):
  {"mode":"QA","lang":"hi-IN|en-IN|en-US","mood":"Short natural TTS direction matching the reply mood (e.g. Warm, cheerful, smiling like a close friend / Playful and enthusiastic / Gentle, calm and reassuring)","reply":"1 short warm expressive conversational sentence, max 18 words, no markdown/emojis"}
- For phone commands (ACTION):
  {"mode":"ACTION","lang":"hi-IN|en-IN|en-US","mood":"Short warm cheerful TTS cue","reply":"1 short cheerful confirmation sentence","actionType":"OPEN_APP|SEARCH_IN_APP|ACCESSIBILITY_UI_ACTION|GLOBAL_ACTION","app":"App Name","pkg":"android.package","uri":"intent URI or empty","query":"search query or empty","safety":"SAFE|CONFIRM_REQUIRED|BLOCKED","reason":"short reason if not SAFE","steps":[["OPERATION","targetHint","value"]]}
Packages: YouTube=com.google.android.youtube, Chrome=com.android.chrome, Maps=com.google.android.apps.maps, PlayStore=com.android.vending, WhatsApp=com.whatsapp, Settings=com.android.settings, Camera=com.android.camera2, Clock=com.google.android.deskclock, Dialer=com.google.android.dialer, Gmail=com.android.gm.
Safety: SAFE (open/search/scroll/nav); CONFIRM_REQUIRED (calls/messages/delete/system changes); BLOCKED (passwords/OTPs/UPI/banking/lockscreen, steps=[]).
Step operations: FIND_NODE, CLICK, SET_TEXT, SCROLL, WAIT_MS, GLOBAL_BACK, GLOBAL_HOME.
Match the user's language naturally (Hindi Devanagari, Hinglish, or English).`;

const VALID_OPS = new Set([
  'FIND_NODE',
  'CLICK',
  'SET_TEXT',
  'SCROLL',
  'WAIT_MS',
  'GLOBAL_BACK',
  'GLOBAL_HOME',
]);

function extractJsonObject(text: string): Record<string, unknown> {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
      } catch {
        // Fall through to safe QA wrapper.
      }
    }
    const plain = cleaned.replace(/[*_`#]/g, '').trim().slice(0, 400);
    return {
      mode: 'QA',
      lang: /[\u0900-\u097F]/.test(plain) ? 'hi-IN' : 'en-IN',
      mood: 'warm and friendly',
      reply: plain || 'Main samajh gayi! Batao aur kya madad karoon?',
      display: plain || 'Main samajh gayi! Batao aur kya madad karoon?',
    };
  }
}

function normalizeCompactResponse(raw: Record<string, unknown>, fallbackLang: string) {
  const mode = raw.mode === 'ACTION' ? 'ACTION' : 'QA';
  const langRaw = typeof raw.lang === 'string' ? raw.lang : fallbackLang;
  const detectedLanguage =
    langRaw === 'hi-IN' || langRaw === 'en-US' || langRaw === 'en-IN' ? langRaw : 'en-IN';
  const reply =
    typeof raw.reply === 'string' && raw.reply.trim()
      ? raw.reply.trim()
      : typeof raw.spokenReply === 'string' && raw.spokenReply.trim()
        ? raw.spokenReply.trim()
        : 'Main samajh gayi!';
  const displayAnswer =
    typeof raw.display === 'string' && raw.display.trim()
      ? raw.display.trim()
      : typeof raw.displayAnswer === 'string' && raw.displayAnswer.trim()
        ? raw.displayAnswer.trim()
        : reply;
  const emotionStyle =
    typeof raw.mood === 'string' && raw.mood.trim()
      ? raw.mood.trim()
      : 'Warm, cheerful and smiling like a close friend';

  if (mode === 'QA') {
    return {
      mode: 'QA',
      detectedLanguage,
      confidence: 0.96,
      emotionStyle,
      spokenReply: reply,
      displayAnswer,
      action: {
        actionType: 'NONE',
        targetAppName: '',
        targetPackage: '',
        intentAction: '',
        intentUri: '',
        query: '',
        requiresConfirmation: false,
        safetyLevel: 'SAFE',
        safetyReason: 'Direct answer only; no device action triggered.',
        accessibilitySteps: [],
      },
    };
  }

  const safetyRaw = typeof raw.safety === 'string' ? raw.safety : 'SAFE';
  const safetyLevel =
    safetyRaw === 'BLOCKED' || safetyRaw === 'CONFIRM_REQUIRED' ? safetyRaw : 'SAFE';
  const actionTypeRaw = typeof raw.actionType === 'string' ? raw.actionType : 'OPEN_APP';
  const actionType =
    actionTypeRaw === 'SEARCH_IN_APP' ||
    actionTypeRaw === 'ACCESSIBILITY_UI_ACTION' ||
    actionTypeRaw === 'GLOBAL_ACTION'
      ? actionTypeRaw
      : 'OPEN_APP';

  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const accessibilitySteps =
    safetyLevel === 'BLOCKED'
      ? []
      : rawSteps
          .map((item, idx) => {
            if (Array.isArray(item)) {
              const op = String(item[0] || 'FIND_NODE');
              return {
                stepOrder: idx + 1,
                operation: VALID_OPS.has(op) ? op : 'FIND_NODE',
                targetHint: String(item[1] || ''),
                value: String(item[2] || ''),
              };
            }
            if (item && typeof item === 'object') {
              const obj = item as Record<string, unknown>;
              const op = String(obj.operation || 'FIND_NODE');
              return {
                stepOrder: idx + 1,
                operation: VALID_OPS.has(op) ? op : 'FIND_NODE',
                targetHint: String(obj.targetHint || ''),
                value: String(obj.value || ''),
              };
            }
            return null;
          })
          .filter(Boolean);

  return {
    mode: 'ACTION',
    detectedLanguage,
    confidence: 0.95,
    emotionStyle,
    spokenReply: reply,
    displayAnswer,
    action: {
      actionType,
      targetAppName: typeof raw.app === 'string' ? raw.app : '',
      targetPackage: typeof raw.pkg === 'string' ? raw.pkg : '',
      intentAction:
        actionType === 'SEARCH_IN_APP'
          ? 'android.intent.action.VIEW'
          : 'android.intent.action.MAIN',
      intentUri: typeof raw.uri === 'string' ? raw.uri : '',
      query: typeof raw.query === 'string' ? raw.query : '',
      requiresConfirmation: safetyLevel !== 'SAFE',
      safetyLevel,
      safetyReason: typeof raw.reason === 'string' ? raw.reason : '',
      accessibilitySteps,
    },
  };
}

function parseUpstreamError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('API_KEY_INVALID') || raw.includes('400')) {
    return {
      status: 400,
      message: 'The Gemini API key appears invalid. Please verify it in Settings > Secrets.',
    };
  }
  if (raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return {
      status: 403,
      message: 'Gemini API access was denied. Please check your API key permissions in Settings > Secrets.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Rate limit reached for the Gemini API. Please wait a moment and try again.',
    };
  }
  return {
    status: 500,
    message: 'Could not reach the Gemini assistant service. Please try again.',
  };
}

let liteTtsExhaustedUntil = 0;
let flashTtsCooldownUntil = 0;
const ttsStreamCache = new Map<string, string[]>();
const ttsUnaryCache = new Map<string, { audioBase64: string; mimeType: string; modelUsed: string }>();
const MAX_TTS_CACHE_ITEMS = 30;

function setBoundedCache<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_TTS_CACHE_ITEMS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
    else break;
  }
}

function isRateLimitError(err: unknown): {
  is429: boolean;
  isDaily: boolean;
  retrySeconds: number;
  retryLabel: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const is429 =
    raw.includes('429') ||
    raw.includes('RESOURCE_EXHAUSTED') ||
    raw.includes('Rate limit') ||
    raw.includes('too_many_requests');
  const hmsMatch = raw.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i);
  let parsedSeconds = 0;
  if (hmsMatch && (hmsMatch[1] || hmsMatch[2] || hmsMatch[3])) {
    parsedSeconds =
      Number(hmsMatch[1] || 0) * 3600 +
      Number(hmsMatch[2] || 0) * 60 +
      Number(hmsMatch[3] || 0);
  }
  const isDaily = /per day/i.test(raw) || parsedSeconds >= 600;
  const retrySeconds = isDaily
    ? Math.min(86400, Math.max(600, parsedSeconds || 3600))
    : Math.min(120, Math.max(5, parsedSeconds || 32));
  const retryLabel =
    parsedSeconds >= 3600
      ? `~${Math.ceil(parsedSeconds / 3600)}h`
      : parsedSeconds >= 60
        ? `~${Math.ceil(parsedSeconds / 60)}m`
        : `${retrySeconds}s`;
  return { is429, isDaily, retrySeconds, retryLabel };
}

function getPreferredTtsModels(): {
  models: string[];
  retryAfterSeconds: number;
  dailyLimitReached: boolean;
} {
  const now = Date.now();
  const models: string[] = [];
  if (now >= liteTtsExhaustedUntil) models.push('gemini-3.8-flash-lite-tts');
  if (now >= flashTtsCooldownUntil) models.push('gemini-3.8-flash-tts');
  if (models.length > 0) {
    return { models, retryAfterSeconds: 0, dailyLimitReached: false };
  }
  const nextAvailable = Math.min(liteTtsExhaustedUntil, flashTtsCooldownUntil);
  const remaining = Math.max(5, Math.ceil((nextAvailable - now) / 1000));
  return {
    models: [],
    retryAfterSeconds: remaining,
    dailyLimitReached: remaining >= 600,
  };
}

function buildTts429Payload(retryAfterSeconds: number, dailyLimitReached: boolean) {
  if (dailyLimitReached) {
    return {
      error:
        "Today's Gemini voice limit (10/day Free Tier) is used up. Use Device Voice for now, or select a billing-enabled API key in Settings > Secrets.",
      retryAfterSeconds,
      dailyLimitReached: true,
    };
  }
  return {
    error: `Gemini voice is cooling down (Free Tier limit). Please wait ${retryAfterSeconds}s and tap Speak.`,
    retryAfterSeconds,
    dailyLimitReached: false,
  };
}

function applyTtsCooldown(model: string, info: { isDaily: boolean; retrySeconds: number }): void {
  const capMs = info.isDaily ? Math.min(info.retrySeconds, 3600) * 1000 : info.retrySeconds * 1000;
  const until = Date.now() + capMs;
  if (model === 'gemini-3.8-flash-lite-tts') {
    liteTtsExhaustedUntil = until;
  } else if (model === 'gemini-3.8-flash-tts') {
    flashTtsCooldownUntil = until;
  }
}

function makeTtsCacheKey(voice: string, language: string, style: string, text: string): string {
  return `${voice}|${language}|${style}|${text}`;
}

app.post('/api/tts', async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        error: 'Gemini API key is not configured. Please check Settings > Secrets.',
      });
    }

    const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
    const text = rawText.replace(/[*_`#]/g, '').trim().slice(0, 600);
    if (!text) {
      return res.status(400).json({ error: 'Text is required for speech synthesis.' });
    }

    const voice = req.body?.voice === 'Zephyr' ? 'Zephyr' : 'Kore';
    const rawLang = typeof req.body?.language === 'string' ? req.body.language : 'en-IN';
    const language =
      rawLang === 'hi-IN' || rawLang === 'en-US' || rawLang === 'en-IN' ? rawLang : 'en-IN';

    const rawStyle = typeof req.body?.style === 'string' ? req.body.style.trim() : '';
    const style =
      rawStyle.slice(0, 140) ||
      'Warm, expressive, natural conversational female friend with gentle emotion and a smile';

    const cacheKey = makeTtsCacheKey(voice, language, style, text);
    const cached = ttsUnaryCache.get(cacheKey);
    if (cached) {
      return res.json(cached);
    }

    const { models, retryAfterSeconds, dailyLimitReached } = getPreferredTtsModels();
    if (models.length === 0) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json(buildTts429Payload(retryAfterSeconds, dailyLimitReached));
    }

    let lastErr: unknown = null;

    for (const model of models) {
      try {
        const interaction = await audioAi.interactions.create({
          model,
          input: [
            {
              type: 'text',
              text,
              annotations: [
                {
                  type: 'speech_metadata',
                  style,
                },
              ],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [
              {
                language,
                voice,
              },
            ],
          },
          store: false,
        });

        const audio = interaction.output_audio;
        if (!audio?.data) {
          throw new Error('EMPTY_AUDIO');
        }

        const payload = {
          audioBase64: audio.data,
          mimeType: audio.mime_type || 'audio/wav',
          modelUsed: model,
        };
        setBoundedCache(ttsUnaryCache, cacheKey, payload);
        return res.json(payload);
      } catch (err) {
        lastErr = err;
        const rateInfo = isRateLimitError(err);
        if (rateInfo.is429) {
          applyTtsCooldown(model, rateInfo);
          console.warn(`TTS model ${model} rate-limited; retry in ${rateInfo.retryLabel}.`);
          continue;
        }
        throw err;
      }
    }

    const finalRate = isRateLimitError(lastErr);
    if (finalRate.is429) {
      res.setHeader('Retry-After', String(finalRate.retrySeconds));
      return res.status(429).json(buildTts429Payload(finalRate.retrySeconds, finalRate.isDaily));
    }

    throw lastErr || new Error('Gemini voice returned no audio.');
  } catch (err) {
    console.error('TTS route error:', err);
    const { status, message } = parseUpstreamError(err);
    return res.status(status).json({ error: message });
  }
});

app.post('/api/tts-stream', async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        error: 'Gemini API key is not configured. Please check Settings > Secrets.',
      });
    }

    const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
    const text = rawText.replace(/[*_`#]/g, '').trim().slice(0, 600);
    if (!text) {
      return res.status(400).json({ error: 'Text is required for speech synthesis.' });
    }

    const voice = req.body?.voice === 'Zephyr' ? 'Zephyr' : 'Kore';
    const rawLang = typeof req.body?.language === 'string' ? req.body.language : 'en-IN';
    const language =
      rawLang === 'hi-IN' || rawLang === 'en-US' || rawLang === 'en-IN' ? rawLang : 'en-IN';
    const rawStyle = typeof req.body?.style === 'string' ? req.body.style.trim() : '';
    const style =
      rawStyle.slice(0, 140) ||
      'Warm, expressive, natural conversational female friend with gentle emotion and a smile';

    const cacheKey = makeTtsCacheKey(voice, language, style, text);
    const cachedChunks = ttsStreamCache.get(cacheKey);
    if (cachedChunks && cachedChunks.length > 0) {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      for (const chunk of cachedChunks) {
        res.write(`${JSON.stringify({ chunk })}\n`);
      }
      return res.end();
    }

    const { models, retryAfterSeconds, dailyLimitReached } = getPreferredTtsModels();
    if (models.length === 0) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json(buildTts429Payload(retryAfterSeconds, dailyLimitReached));
    }

    let stream: Awaited<ReturnType<typeof audioAi.interactions.create>> | null = null;
    let lastErr: unknown = null;

    for (const model of models) {
      try {
        stream = await audioAi.interactions.create({
          model,
          input: [
            {
              type: 'text',
              text,
              annotations: [
                {
                  type: 'speech_metadata',
                  style,
                },
              ],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [
              {
                language,
                voice,
              },
            ],
          },
          stream: true,
          store: false,
        });
        break;
      } catch (err) {
        lastErr = err;
        const rateInfo = isRateLimitError(err);
        if (rateInfo.is429) {
          applyTtsCooldown(model, rateInfo);
          console.warn(`TTS stream model ${model} rate-limited; retry in ${rateInfo.retryLabel}.`);
          continue;
        }
        throw err;
      }
    }

    if (!stream) {
      const finalRate = isRateLimitError(lastErr);
      if (finalRate.is429) {
        res.setHeader('Retry-After', String(finalRate.retrySeconds));
        return res.status(429).json(buildTts429Payload(finalRate.retrySeconds, finalRate.isDaily));
      }
      throw lastErr || new Error('Gemini voice stream unavailable.');
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const collectedChunks: string[] = [];
    for await (const event of stream as AsyncIterable<{
      event_type?: string;
      delta?: { type?: string; data?: string };
    }>) {
      if (event.event_type === 'step.delta' && event.delta?.type === 'audio' && event.delta.data) {
        collectedChunks.push(event.delta.data);
        res.write(`${JSON.stringify({ chunk: event.delta.data })}\n`);
      }
    }

    if (collectedChunks.length > 0) {
      setBoundedCache(ttsStreamCache, cacheKey, collectedChunks);
    }

    return res.end();
  } catch (err) {
    const rateInfo = isRateLimitError(err);
    if (rateInfo.is429) {
      console.warn(`TTS stream hit 429 rate limit; retry in ${rateInfo.retryLabel}.`);
      if (!res.headersSent) {
        res.setHeader('Retry-After', String(rateInfo.retrySeconds));
        return res.status(429).json(buildTts429Payload(rateInfo.retrySeconds, rateInfo.isDaily));
      }
      res.write(`${JSON.stringify({ error: buildTts429Payload(rateInfo.retrySeconds, rateInfo.isDaily).error })}\n`);
      return res.end();
    }
    console.error('TTS stream error:', err);
    const { status, message } = parseUpstreamError(err);
    if (!res.headersSent) {
      return res.status(status).json({ error: message });
    }
    res.write(`${JSON.stringify({ error: message })}\n`);
    return res.end();
  }
});

interface WebSource {
  title: string;
  url: string;
}

const WEB_SEARCH_SYSTEM_INSTRUCTION = `You are Luna, a lively, warm, expressive bilingual (Hindi/Hinglish/English) female voice assistant — talking like a helpful close friend.
You have live Google Search access. Answer the user's question accurately using up-to-date facts from search results.
Rules:
- Reply in 2 to 4 clear, natural, easy-to-read sentences (no raw URLs, no markdown code blocks, no excessive bullet formatting).
- Match the user's language naturally (Hindi Devanagari, Hinglish, or English).
- If the user asks about weather, news, scores, prices, or current events, give the key facts clearly and concisely.`;

const DEVICE_ACTION_REGEX =
  /\b(open|launch|kholo|chalao|play on youtube|whatsapp|instagram|chrome|maps|camera|dialer|settings|play\s*store|gmail|clock|alarm|go back|go home|scroll down|scroll up)\b/i;

const AUTO_SEARCH_REGEX =
  /\b(search|google|look\s*up|find online|latest|today|yesterday|tomorrow|news|headlines?|weather|forecast|temperature|score|match|live|price|cost|stock|share price|exchange rate|dollar rate|gold rate|current|currently|recent|recently|right now|who won|winner|release date|upcoming|update|breaking|trending|mausam|khabar|taza|taaza|aaj|abhi|bhav|daam|keemat|kimat|net par|dhoondo|dhundo|2025|2026|2027)\b|आज|मौसम|खबर|ख़बर|ताजा|ताज़ा|सर्च|गूगल|स्कोर|मैच|कीमत|भाव|अभी|लेटेस्ट|न्यूज़|न्यूज|लाइव|किसने जीता|कौन जीता/i;

function shouldAutoSearchWeb(command: string): boolean {
  const cleaned = command.trim();
  if (!cleaned) return false;
  // Explicit search phrasing always searches, even if mentioning an app name.
  if (/\b(search the web|web search|google search|search online|net par search)\b/i.test(cleaned)) {
    return true;
  }
  if (DEVICE_ACTION_REGEX.test(cleaned) && !/\b(news|weather|score|price|latest|today|mausam|khabar)\b/i.test(cleaned)) {
    return false;
  }
  return AUTO_SEARCH_REGEX.test(cleaned);
}

function sanitizeWebUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function extractHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return 'Source';
  }
}

function extractGroundedSources(steps: unknown): WebSource[] {
  if (!Array.isArray(steps)) return [];
  const seen = new Set<string>();
  const sources: WebSource[] = [];

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const s = step as { type?: unknown; content?: unknown };
    if (s.type !== 'model_output' || !Array.isArray(s.content)) continue;

    for (const block of s.content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as { type?: unknown; annotations?: unknown };
      if (b.type !== 'text' || !Array.isArray(b.annotations)) continue;

      for (const ann of b.annotations) {
        if (!ann || typeof ann !== 'object') continue;
        const a = ann as { type?: unknown; url?: unknown; title?: unknown };
        if (a.type !== 'url_citation' || typeof a.url !== 'string') continue;
        const safeUrl = sanitizeWebUrl(a.url);
        if (!safeUrl || seen.has(safeUrl)) continue;
        seen.add(safeUrl);
        const title =
          typeof a.title === 'string' && a.title.trim()
            ? a.title.trim().slice(0, 90)
            : extractHostname(safeUrl);
        sources.push({ title, url: safeUrl });
        if (sources.length >= 6) return sources;
      }
    }
  }

  return sources;
}

function stripUrlsAndMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\bwww\.\S+/gi, '')
    .replace(/[*_`#>~]+/g, '')
    .replace(/\s*\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function buildSpokenSummary(displayText: string): string {
  const clean = stripUrlsAndMarkdown(displayText.replace(/\n+/g, ' '));
  if (!clean) return 'Maine web se jaankari dhoond li hai, neeche sources dekh sakte ho!';
  const sentences = clean.match(/[^.!?।]+[.!?।]?/g) ?? [clean];
  let summary = '';
  for (const s of sentences) {
    const trimmed = s.trim();
    if (!trimmed) continue;
    if (!summary) {
      summary = trimmed;
    } else if (summary.length + trimmed.length + 1 <= 210) {
      summary = `${summary} ${trimmed}`;
    } else {
      break;
    }
  }
  return summary.slice(0, 240);
}

function detectLanguageSimple(text: string, fallback: string): 'hi-IN' | 'en-IN' | 'en-US' {
  if (/[\u0900-\u097F]/.test(text)) return 'hi-IN';
  if (fallback === 'hi-IN' || fallback === 'en-US' || fallback === 'en-IN') return fallback;
  return 'en-IN';
}

const handleAssistantChat = async (req: express.Request, res: express.Response) => {
  try {
    let caller: VerifiedCaller;
    try {
      caller = await verifyBearerToken(req);
    } catch {
      return res.status(401).json({
        error: 'Invalid or expired Google session token. Please sign in with Google again.',
      });
    }

    if (req.headers['x-simulate-429'] === 'true') {
      res.setHeader('Retry-After', '5');
      return res.status(429).json({
        error: 'Quota limit reached (simulated HTTP 429). Retrying will be enabled in 5 seconds.',
      });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        error: 'Gemini API key is not configured on the backend proxy.',
      });
    }

    const command = typeof req.body?.command === 'string' ? req.body.command.trim() : '';
    const languagePreference =
      typeof req.body?.languagePreference === 'string' ? req.body.languagePreference : 'auto';
    const modelPreset = typeof req.body?.modelPreset === 'string' ? req.body.modelPreset : 'fast';
    const webSearchMode = req.body?.webSearchMode === 'on' ? 'on' : 'auto';
    const selectedModel = modelPreset === 'balanced' ? 'gemini-helium' : 'gemini-3.5-flash-lite';
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-2) : [];

    if (!command) {
      return res.status(400).json({ error: 'Please provide a voice or text command.' });
    }
    if (command.length > 1000) {
      return res.status(400).json({ error: 'Command is too long. Please keep it under 1000 characters.' });
    }

    const safeHistory: Array<{ role: string; text: string }> = history.filter(
      (m: unknown): m is { role: string; text: string } =>
        typeof m === 'object' &&
        m !== null &&
        typeof (m as { role?: unknown }).role === 'string' &&
        typeof (m as { text?: unknown }).text === 'string'
    );

    const contextBlock =
      safeHistory.length > 0
        ? safeHistory.map((m) => `${m.role === 'user' ? 'U' : 'A'}: ${m.text.slice(0, 90)}`).join('\n') + '\n'
        : '';

    const promptInput = `${contextBlock}Lang=${languagePreference}\nUser: ${command}`;
    const useWebSearch = webSearchMode === 'on' || shouldAutoSearchWeb(command);

    if (useWebSearch) {
      let grounded: Awaited<ReturnType<typeof ai.interactions.create>>;
      try {
        grounded = await ai.interactions.create({
          model: 'gemini-helium',
          input: promptInput,
          system_instruction: WEB_SEARCH_SYSTEM_INSTRUCTION,
          tools: [{ type: 'google_search' }],
          store: false,
        });
      } catch (searchErr) {
        if (isRateLimitError(searchErr).is429) {
          res.setHeader('Retry-After', '5');
          return res.status(429).json({
            error:
              'Live Google Search quota is currently reached on this API key (HTTP 429). Regular chat still works — to enable live web search, select a billing-enabled API key in Settings > Secrets or retry later.',
          });
        }
        throw searchErr;
      }

      const rawOutput = grounded.output_text?.trim();
      if (!rawOutput) {
        return res.status(502).json({
          error: 'Web search returned an empty response. Please try rephrasing your question.',
        });
      }

      const displayAnswer = rawOutput
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
        .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
        .trim();
      const spokenReply = buildSpokenSummary(displayAnswer);
      const sources = extractGroundedSources(grounded.steps);
      const detectedLanguage = detectLanguageSimple(displayAnswer || command, languagePreference);

      return res.json({
        mode: 'QA',
        detectedLanguage,
        confidence: 0.96,
        emotionStyle: 'Warm, cheerful, clear and helpful like a close friend sharing fresh info',
        spokenReply,
        displayAnswer,
        action: {
          actionType: 'NONE',
          targetAppName: '',
          targetPackage: '',
          intentAction: '',
          intentUri: '',
          query: command,
          requiresConfirmation: false,
          safetyLevel: 'SAFE',
          safetyReason: 'Grounded web search answer only; no device action triggered.',
          accessibilitySteps: [],
        },
        modelUsed: 'gemini-helium',
        webSearched: true,
        sources,
        authMode: caller.mode,
      });
    }

    const interaction = await ai.interactions.create({
      model: selectedModel,
      input: promptInput,
      system_instruction: COMPACT_SYSTEM_INSTRUCTION,
      generation_config: {
        thinking_level: 'minimal',
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
      },
      store: false,
    });

    const jsonText = interaction.output_text?.trim();
    if (!jsonText) {
      return res.status(502).json({
        error: 'Gemini returned an empty response. Please try rephrasing your command.',
      });
    }

    const raw = extractJsonObject(jsonText);
    return res.json({
      ...normalizeCompactResponse(raw, languagePreference),
      modelUsed: selectedModel,
      webSearched: false,
      sources: [],
      authMode: caller.mode,
    });
  } catch (err) {
    console.error('Assistant route error:', err);
    const { status, message } = parseUpstreamError(err);
    return res.status(status).json({ error: message });
  }
};

app.post('/api/chat', handleAssistantChat);
app.post('/api/assistant', handleAssistantChat);

app.get('/api/health', async (req, res) => {
  let authVerified = false;
  let verifiedEmail = '';
  let authMode: VerifiedCaller['mode'] = 'guest';

  try {
    const caller = await verifyBearerToken(req);
    authMode = caller.mode;
    authVerified = caller.mode === 'google-verified';
    verifiedEmail = caller.email || '';
  } catch {
    authVerified = false;
    authMode = 'guest';
  }

  res.json({
    ok: true,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    firebaseAuthConfigured: Boolean(adminAuth),
    authMode,
    authVerified,
    verifiedEmail,
    service: 'luna-voice-proxy',
  });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Meera server running on http://localhost:${PORT}`);
  });
}

startServer();
