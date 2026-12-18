import { GoogleGenAI } from '@google/genai';

interface WorkerEnv {
  GEMINI_API_KEY?: string;
  ASSETS: {
    fetch: (request: Request) => Promise<Response>;
  };
}

type AiEnhanceMode = 'watermark' | 'hd' | 'both';

const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_MODES = new Set(['watermark', 'hd', 'both']);

function getConfiguredApiKey(env: WorkerEnv): string | null {
  const raw = (env.GEMINI_API_KEY || '').trim();
  if (!raw || raw === 'MY_GEMINI_API_KEY') return null;
  return raw;
}

function buildDocumentPrompt(mode: AiEnhanceMode): string {
  const preservationRules =
    'CRITICAL RULES: Preserve every single word, character (Chinese, English, symbols, punctuation, numbers), equation, table line, layout position, and formatting with 100% accuracy. Do NOT invent, alter, translate, rephrase, or drop any text. Output a clean, flat, print-ready document page with uniform paper background.';

  if (mode === 'watermark') {
    return [
      'Remove all visible watermarks, diagonal tiled text watermarks, translucent logo overlays, background patterns, and distracting light stamps from this document image.',
      'Reconstruct any text strokes and table lines that sit underneath the watermarks cleanly and faithfully.',
      'Keep the document background clean, even, and crisp white/light paper without smudges.',
      preservationRules,
    ].join(' ');
  }

  if (mode === 'hd') {
    return [
      'Perform ultra-high-definition document super-resolution and restoration on this text document image.',
      'Eliminate blur, JPEG compression artifacts, camera noise, uneven shadows, and paper yellowing.',
      'Reconstruct razor-sharp, high-contrast, crisp printed text edges, fine strokes, and clean diagrams while making the paper background spotless and evenly lit.',
      preservationRules,
    ].join(' ');
  }

  return [
    'Perform both deep watermark removal AND ultra-high-definition document restoration on this image.',
    '1) Completely remove all translucent/tiled/colored watermarks, background gridlines, and distracting overlays while cleanly restoring covered text strokes.',
    '2) Eliminate blur, compression artifacts, noise, shadows, and yellowing, reconstructing razor-sharp, crisp high-resolution text on a clean uniform white paper background.',
    preservationRules,
  ].join(' ');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function handleAiEnhance(request: Request, env: WorkerEnv): Promise<Response> {
  try {
    const apiKey = getConfiguredApiKey(env);
    if (!apiKey) {
      return jsonResponse(
        {
          errorCode: 'API_KEY_MISSING',
          error:
            'Gemini API Key is not configured yet. Please set GEMINI_API_KEY in your Worker Secrets / Settings > Secrets before using AI restoration.',
        },
        503
      );
    }

    const body = (await request.json().catch(() => null)) as {
      imageBase64?: unknown;
      mimeType?: unknown;
      mode?: unknown;
    } | null;

    const imageBase64 = body?.imageBase64;
    const mimeType = body?.mimeType;
    const mode = body?.mode;

    if (typeof imageBase64 !== 'string' || imageBase64.length < 32) {
      return jsonResponse({ errorCode: 'INVALID_IMAGE', error: 'Invalid or empty image payload.' }, 400);
    }
    if (imageBase64.length > 20 * 1024 * 1024) {
      return jsonResponse(
        { errorCode: 'IMAGE_TOO_LARGE', error: 'Image payload exceeds 20MB limit.' },
        413
      );
    }

    const normalizedMime = typeof mimeType === 'string' ? mimeType.toLowerCase() : 'image/jpeg';
    if (!ALLOWED_MIMES.has(normalizedMime)) {
      return jsonResponse(
        { errorCode: 'UNSUPPORTED_MIME', error: 'Unsupported image MIME type.' },
        400
      );
    }

    const normalizedMode: AiEnhanceMode =
      typeof mode === 'string' && ALLOWED_MODES.has(mode) ? (mode as AiEnhanceMode) : 'both';

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const modelName =
      normalizedMode === 'watermark'
        ? 'gemini-3.1-flash-lite-image'
        : 'gemini-nano-banana-2.1';

    const response = await ai.models.generateContent({
      model: modelName,
      contents: {
        parts: [
          {
            inlineData: {
              data: imageBase64,
              mimeType: normalizedMime,
            },
          },
          {
            text: buildDocumentPrompt(normalizedMode),
          },
        ],
      },
      ...(modelName === 'gemini-nano-banana-2.1'
        ? {
            config: {
              imageConfig: {
                imageSize: '2K',
              },
            },
          }
        : {}),
    });

    const parts = response.candidates?.[0]?.content?.parts ?? [];
    let outBase64: string | null = null;
    let outMime = 'image/png';
    let noteText = '';

    for (const part of parts) {
      if (part.inlineData?.data) {
        outBase64 = part.inlineData.data;
        outMime = part.inlineData.mimeType || 'image/png';
        break;
      }
      if (part.text) {
        noteText += part.text;
      }
    }

    if (!outBase64) {
      return jsonResponse(
        {
          errorCode: 'NO_IMAGE_RETURNED',
          error: noteText
            ? `Model returned text instead of an edited image: ${noteText.slice(0, 180)}`
            : 'The AI model did not return an edited image. Please retry.',
        },
        502
      );
    }

    return jsonResponse({
      imageDataUrl: `data:${outMime};base64,${outBase64}`,
      mimeType: outMime,
      model: modelName,
    });
  } catch (err: unknown) {
    const e = err as { status?: number; code?: number; message?: string };
    const status = Number(e?.status || e?.code || 500);
    const msg = e?.message || 'AI enhancement request failed.';

    if (status === 400 || status === 401 || status === 403 || /API_KEY|PERMISSION_DENIED/i.test(msg)) {
      return jsonResponse(
        {
          errorCode: 'API_KEY_INVALID',
          error:
            'Gemini API key permission denied or invalid. Please check your GEMINI_API_KEY secret.',
        },
        status === 403 ? 403 : 400
      );
    }

    if (status === 429 || /RESOURCE_EXHAUSTED|QUOTA/i.test(msg)) {
      return jsonResponse(
        {
          errorCode: 'QUOTA_EXCEEDED',
          error: 'API quota exceeded or billing-enabled key required.',
        },
        429
      );
    }

    return jsonResponse({ errorCode: 'UPSTREAM_ERROR', error: msg }, 500);
  }
}

const ALLOWED_PRIVACY_CATEGORIES = new Set([
  'phone',
  'idCard',
  'signature',
  'bankCard',
  'emailAddress',
  'custom',
]);

type PrivacyCategoryKey =
  | 'phone'
  | 'idCard'
  | 'signature'
  | 'bankCard'
  | 'emailAddress'
  | 'custom';

function buildPrivacyDetectionPrompt(
  categories: PrivacyCategoryKey[],
  customKeywords: string[]
): string {
  const categoryDescriptions: Record<PrivacyCategoryKey, string> = {
    phone:
      '- "phone": Mobile phone numbers (e.g., Chinese 11-digit mobile 13x-19x, international +86/+1 numbers) and landline telephone/fax numbers.',
    idCard:
      '- "idCard": National ID card numbers (e.g., 18-digit or 15-digit Chinese Resident ID), passport numbers, driver license numbers, or HK/Macau/Taiwan travel permit numbers.',
    signature:
      '- "signature": Handwritten personal signatures (cursive/ink names signed on signature lines, headers, or footers) AND personal red/blue name stamps or private seals (私章/手印/签字).',
    bankCard:
      '- "bankCard": Bank card numbers (16-19 digits), bank account numbers, IBAN/SWIFT financial account numbers.',
    emailAddress:
      '- "emailAddress": Email addresses and specific personal residential street/apartment addresses.',
    custom:
      customKeywords.length > 0
        ? `- "custom": Any visual occurrence of these specific sensitive terms/names: ${customKeywords.map((k) => `"${k}"`).join(', ')}.`
        : '- "custom": Only if explicitly listed.',
  };

  const activeDesc = categories
    .filter((c) => c !== 'custom' || customKeywords.length > 0)
    .map((c) => categoryDescriptions[c])
    .join('\n');

  return [
    'Analyze this document page image and tightly localize ONLY the requested sensitive privacy items:',
    activeDesc,
    '',
    'Rules:',
    '1. Return bounding boxes in [ymin, xmin, ymax, xmax] format scaled 0 to 1000.',
    '2. Tightly enclose ONLY the sensitive value/signature itself, excluding printed field labels.',
    '3. For "label", provide a short MASKED summary (e.g., "138****5678", "1101****123X", "手写签名").',
    '4. Return an empty detections array if nothing matches.',
  ].join('\n');
}

async function handlePrivacyDetect(request: Request, env: WorkerEnv): Promise<Response> {
  try {
    const apiKey = getConfiguredApiKey(env);
    if (!apiKey) {
      return jsonResponse(
        {
          errorCode: 'API_KEY_MISSING',
          error:
            'Gemini API Key is not configured yet. Please set GEMINI_API_KEY in Settings > Secrets.',
        },
        503
      );
    }

    const body = (await request.json().catch(() => null)) as {
      imageBase64?: unknown;
      mimeType?: unknown;
      categories?: unknown;
      customKeywords?: unknown;
    } | null;

    const imageBase64 = body?.imageBase64;
    const mimeType = body?.mimeType;

    if (typeof imageBase64 !== 'string' || imageBase64.length < 32) {
      return jsonResponse({ errorCode: 'INVALID_IMAGE', error: 'Invalid or empty image payload.' }, 400);
    }
    if (imageBase64.length > 15 * 1024 * 1024) {
      return jsonResponse({ errorCode: 'IMAGE_TOO_LARGE', error: 'Image payload exceeds 15MB limit.' }, 413);
    }

    const normalizedMime = typeof mimeType === 'string' ? mimeType.toLowerCase() : 'image/jpeg';
    if (!ALLOWED_MIMES.has(normalizedMime)) {
      return jsonResponse({ errorCode: 'UNSUPPORTED_MIME', error: 'Unsupported image MIME type.' }, 400);
    }

    const requestedCategories: PrivacyCategoryKey[] = Array.isArray(body?.categories)
      ? body.categories.filter(
          (c): c is PrivacyCategoryKey =>
            typeof c === 'string' && ALLOWED_PRIVACY_CATEGORIES.has(c)
        )
      : ['phone', 'idCard', 'signature'];

    const safeKeywords: string[] = Array.isArray(body?.customKeywords)
      ? body.customKeywords
          .filter((k): k is string => typeof k === 'string')
          .map((k) => k.trim())
          .filter((k) => k.length >= 2 && k.length <= 60)
          .slice(0, 20)
      : [];

    if (requestedCategories.length === 0) {
      return jsonResponse({ detections: [], model: 'gemini-4-hydrogen' });
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      system_instruction:
        'You are a precision document privacy redaction engine. Locate requested PII and handwritten signatures accurately with tight 0..1000 [ymin, xmin, ymax, xmax] bounding boxes and masked labels. Never fabricate detections.',
      input: [
        {
          type: 'image',
          mime_type: normalizedMime as 'image/jpeg' | 'image/png' | 'image/webp',
          data: imageBase64,
        },
        {
          type: 'text',
          text: buildPrivacyDetectionPrompt(requestedCategories, safeKeywords),
        },
      ],
      generation_config: {
        thinking_level: 'low',
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            detections: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  category: {
                    type: 'string',
                    enum: ['phone', 'idCard', 'signature', 'bankCard', 'emailAddress', 'custom'],
                  },
                  label: { type: 'string' },
                  box_2d: { type: 'array', items: { type: 'number' } },
                  confidence: { type: 'number' },
                },
                required: ['category', 'label', 'box_2d'],
              },
            },
          },
          required: ['detections'],
        },
      },
      store: false,
    });

    const rawText = (interaction.output_text || '{"detections":[]}')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '');

    let parsed: { detections?: Array<{ category?: string; label?: string; box_2d?: number[]; confidence?: number }> } = {};
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { detections: [] };
    }

    const allowedSet = new Set(requestedCategories);
    const detections = (Array.isArray(parsed.detections) ? parsed.detections : [])
      .map((rec) => {
        if (!rec || !allowedSet.has(rec.category as PrivacyCategoryKey) || !Array.isArray(rec.box_2d) || rec.box_2d.length !== 4) {
          return null;
        }
        const nums = rec.box_2d.map(Number);
        if (nums.some((n) => !Number.isFinite(n))) return null;
        const divisor = Math.max(...nums) <= 1.05 ? 1 : 1000;
        const ymin = Math.max(0, Math.min(1, nums[0] / divisor));
        const xmin = Math.max(0, Math.min(1, nums[1] / divisor));
        const ymax = Math.max(0, Math.min(1, nums[2] / divisor));
        const xmax = Math.max(0, Math.min(1, nums[3] / divisor));
        const w = xmax - xmin;
        const h = ymax - ymin;
        if (w < 0.008 || h < 0.005 || w > 0.95 || h > 0.85) return null;
        const padX = Math.min(0.006, w * 0.06);
        const padY = Math.min(0.005, h * 0.12);
        const x = Math.max(0, xmin - padX);
        const y = Math.max(0, ymin - padY);
        const confidence = Number.isFinite(Number(rec.confidence))
          ? Math.max(0, Math.min(1, Number(rec.confidence)))
          : 0.85;
        if (confidence < 0.35) return null;
        return {
          category: rec.category as PrivacyCategoryKey,
          label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 48) : rec.category,
          x,
          y,
          w: Math.min(1 - x, w + padX * 2),
          h: Math.min(1 - y, h + padY * 2),
          confidence,
        };
      })
      .filter((d): d is NonNullable<typeof d> => d !== null);

    return jsonResponse({ detections, model: 'gemini-4-hydrogen' });
  } catch (err: unknown) {
    const e = err as { status?: number; code?: number; message?: string };
    const status = Number(e?.status || e?.code || 500);
    const msg = e?.message || 'AI privacy detection request failed.';
    if (status === 400 || status === 401 || status === 403 || /API_KEY|PERMISSION_DENIED/i.test(msg)) {
      return jsonResponse({ errorCode: 'API_KEY_INVALID', error: 'Gemini API key permission denied or invalid.' }, status === 403 ? 403 : 400);
    }
    if (status === 429 || /RESOURCE_EXHAUSTED|QUOTA/i.test(msg)) {
      return jsonResponse({ errorCode: 'QUOTA_EXCEEDED', error: 'API quota exceeded.' }, 429);
    }
    return jsonResponse({ errorCode: 'UPSTREAM_ERROR', error: msg }, 500);
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/health' && request.method === 'GET') {
      return jsonResponse({
        ok: true,
        aiConfigured: Boolean(getConfiguredApiKey(env)),
      });
    }

    if (url.pathname === '/api/privacy-detect' && request.method === 'POST') {
      return handlePrivacyDetect(request, env);
    }

    if (url.pathname === '/api/ai-enhance' && request.method === 'POST') {
      return handleAiEnhance(request, env);
    }

    return env.ASSETS.fetch(request);
  },
};
