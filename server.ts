import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_MODES = new Set(['watermark', 'hd', 'both']);

type AiEnhanceMode = 'watermark' | 'hd' | 'both';

function getConfiguredApiKey(): string | null {
  const raw = (process.env.GEMINI_API_KEY || '').trim();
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

function createGeminiClient(apiKey: string) {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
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
      '- "signature": Handwritten personal signatures (cursive/ink names signed on signature lines, headers, or footers) AND personal red/blue name stamps or private seals (私章/手印/签字). Do NOT redact standard printed company logos or normal printed headings unless they are personal signatures/seals.',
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
    '1. Return bounding boxes in [ymin, xmin, ymax, xmax] format scaled 0 to 1000 (where 0 is top/left edge and 1000 is bottom/right edge).',
    '2. Tightly enclose ONLY the sensitive value/signature itself — do NOT include the field label like "电话：" or "身份证号：" or "签名：" inside the box.',
    '3. For "label", provide a short MASKED summary (never expose full numbers, e.g., "138****5678", "1101****123X", "手写签名", "个人印章", "a***@example.com").',
    '4. If a requested category does not appear on this page, simply omit it. Return an empty detections array if nothing matches.',
    '5. Be precise and avoid false positives on regular dates, page numbers, invoice totals, or document titles.',
  ].join('\n');
}

function normalizeAiDetections(
  rawText: string,
  allowedCategories: Set<PrivacyCategoryKey>
): Array<{
  category: PrivacyCategoryKey;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  confidence: number;
}> {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return [];
  }

  const list = Array.isArray((parsed as { detections?: unknown })?.detections)
    ? ((parsed as { detections: unknown[] }).detections)
    : Array.isArray(parsed)
    ? parsed
    : [];

  const results: Array<{
    category: PrivacyCategoryKey;
    label: string;
    x: number;
    y: number;
    w: number;
    h: number;
    confidence: number;
  }> = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as {
      category?: unknown;
      label?: unknown;
      box_2d?: unknown;
      confidence?: unknown;
    };
    const cat = typeof rec.category === 'string' ? rec.category : '';
    if (!allowedCategories.has(cat as PrivacyCategoryKey)) continue;
    if (!Array.isArray(rec.box_2d) || rec.box_2d.length !== 4) continue;

    const nums = rec.box_2d.map((n) => Number(n));
    if (nums.some((n) => !Number.isFinite(n))) continue;

    // Support both 0..1000 standard Gemini scale and 0..1 normalized fallback
    const maxVal = Math.max(...nums);
    const divisor = maxVal <= 1.05 ? 1 : 1000;
    const ymin = Math.max(0, Math.min(1, nums[0] / divisor));
    const xmin = Math.max(0, Math.min(1, nums[1] / divisor));
    const ymax = Math.max(0, Math.min(1, nums[2] / divisor));
    const xmax = Math.max(0, Math.min(1, nums[3] / divisor));

    const w = xmax - xmin;
    const h = ymax - ymin;
    if (w < 0.008 || h < 0.005 || w > 0.95 || h > 0.85) continue;

    const padX = Math.min(0.006, w * 0.06);
    const padY = Math.min(0.005, h * 0.12);
    const x = Math.max(0, xmin - padX);
    const y = Math.max(0, ymin - padY);
    const clampedW = Math.min(1 - x, w + padX * 2);
    const clampedH = Math.min(1 - y, h + padY * 2);

    const confRaw = Number(rec.confidence);
    const confidence = Number.isFinite(confRaw) ? Math.max(0, Math.min(1, confRaw)) : 0.85;
    if (confidence < 0.35) continue;

    results.push({
      category: cat as PrivacyCategoryKey,
      label:
        typeof rec.label === 'string' && rec.label.trim()
          ? rec.label.trim().slice(0, 48)
          : cat,
      x,
      y,
      w: clampedW,
      h: clampedH,
      confidence,
    });
  }

  return results;
}

async function startServer() {
  const app = express();

  app.use(express.json({ limit: '25mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      aiConfigured: Boolean(getConfiguredApiKey()),
    });
  });

  app.post('/api/privacy-detect', async (req, res) => {
    try {
      const apiKey = getConfiguredApiKey();
      if (!apiKey) {
        res.status(503).json({
          errorCode: 'API_KEY_MISSING',
          error:
            'Gemini API Key is not configured yet. Please set GEMINI_API_KEY in Settings > Secrets to enable AI visual signature & scan detection.',
        });
        return;
      }

      const { imageBase64, mimeType, categories, customKeywords } = req.body ?? {};

      if (typeof imageBase64 !== 'string' || imageBase64.length < 32) {
        res.status(400).json({ errorCode: 'INVALID_IMAGE', error: 'Invalid or empty image payload.' });
        return;
      }

      if (imageBase64.length > 15 * 1024 * 1024) {
        res.status(413).json({ errorCode: 'IMAGE_TOO_LARGE', error: 'Image payload exceeds 15MB limit.' });
        return;
      }

      const normalizedMime = typeof mimeType === 'string' ? mimeType.toLowerCase() : 'image/jpeg';
      if (!ALLOWED_MIMES.has(normalizedMime)) {
        res.status(400).json({ errorCode: 'UNSUPPORTED_MIME', error: 'Unsupported image MIME type.' });
        return;
      }

      const requestedCategories: PrivacyCategoryKey[] = Array.isArray(categories)
        ? categories.filter(
            (c): c is PrivacyCategoryKey =>
              typeof c === 'string' && ALLOWED_PRIVACY_CATEGORIES.has(c)
          )
        : ['phone', 'idCard', 'signature'];

      const safeKeywords: string[] = Array.isArray(customKeywords)
        ? customKeywords
            .filter((k): k is string => typeof k === 'string')
            .map((k) => k.trim())
            .filter((k) => k.length >= 2 && k.length <= 60)
            .slice(0, 20)
        : [];

      if (requestedCategories.length === 0) {
        res.json({ detections: [], model: 'gemini-4-hydrogen' });
        return;
      }

      const ai = createGeminiClient(apiKey);
      const modelName = 'gemini-4-hydrogen';
      const prompt = buildPrivacyDetectionPrompt(requestedCategories, safeKeywords);

      const interaction = await ai.interactions.create({
        model: modelName,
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
            text: prompt,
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
                    label: {
                      type: 'string',
                      description: 'Short masked description without exposing full sensitive digits.',
                    },
                    box_2d: {
                      type: 'array',
                      items: { type: 'number' },
                      description: '[ymin, xmin, ymax, xmax] normalized 0..1000 coordinates.',
                    },
                    confidence: {
                      type: 'number',
                      description: 'Confidence score from 0 to 1.',
                    },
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

      const rawJson = interaction.output_text?.trim() || '{"detections":[]}';
      const detections = normalizeAiDetections(rawJson, new Set(requestedCategories));

      res.json({
        detections,
        model: modelName,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; code?: number; message?: string };
      const status = Number(e?.status || e?.code || 500);
      const msg = e?.message || 'AI privacy detection request failed.';

      if (status === 400 || status === 401 || status === 403 || /API_KEY|PERMISSION_DENIED/i.test(msg)) {
        res.status(status === 403 ? 403 : 400).json({
          errorCode: 'API_KEY_INVALID',
          error:
            'Gemini API key permission denied or invalid. Please check or select a valid key in Settings > Secrets.',
        });
        return;
      }

      if (status === 429 || /RESOURCE_EXHAUSTED|QUOTA/i.test(msg)) {
        res.status(429).json({
          errorCode: 'QUOTA_EXCEEDED',
          error:
            'API quota exceeded. Please check your key in Settings > Secrets or switch to Local Offline scan mode.',
        });
        return;
      }

      console.error('[/api/privacy-detect] Error:', err);
      res.status(500).json({
        errorCode: 'UPSTREAM_ERROR',
        error: msg,
      });
    }
  });

  app.post('/api/ai-enhance', async (req, res) => {
    try {
      const apiKey = getConfiguredApiKey();
      if (!apiKey) {
        res.status(503).json({
          errorCode: 'API_KEY_MISSING',
          error:
            'Gemini API Key is not configured yet. Please set GEMINI_API_KEY in Settings > Secrets before using AI restoration.',
        });
        return;
      }

      const { imageBase64, mimeType, mode } = req.body ?? {};

      if (typeof imageBase64 !== 'string' || imageBase64.length < 32) {
        res.status(400).json({ errorCode: 'INVALID_IMAGE', error: 'Invalid or empty image payload.' });
        return;
      }

      if (imageBase64.length > 20 * 1024 * 1024) {
        res.status(413).json({ errorCode: 'IMAGE_TOO_LARGE', error: 'Image payload exceeds 20MB limit.' });
        return;
      }

      const normalizedMime = typeof mimeType === 'string' ? mimeType.toLowerCase() : 'image/jpeg';
      if (!ALLOWED_MIMES.has(normalizedMime)) {
        res.status(400).json({ errorCode: 'UNSUPPORTED_MIME', error: 'Unsupported image MIME type.' });
        return;
      }

      const normalizedMode: AiEnhanceMode = ALLOWED_MODES.has(mode) ? mode : 'both';

      const ai = createGeminiClient(apiKey);
      const modelName =
        normalizedMode === 'watermark'
          ? 'gemini-3.1-flash-lite-image'
          : 'gemini-nano-banana-2.1';

      const prompt = buildDocumentPrompt(normalizedMode);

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
              text: prompt,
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
        res.status(502).json({
          errorCode: 'NO_IMAGE_RETURNED',
          error: noteText
            ? `Model returned text instead of an edited image: ${noteText.slice(0, 180)}`
            : 'The AI model did not return an edited image. Please retry.',
        });
        return;
      }

      res.json({
        imageDataUrl: `data:${outMime};base64,${outBase64}`,
        mimeType: outMime,
        model: modelName,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; code?: number; message?: string };
      const status = Number(e?.status || e?.code || 500);
      const msg = e?.message || 'AI enhancement request failed.';

      if (status === 400 || status === 401 || status === 403 || /API_KEY|PERMISSION_DENIED/i.test(msg)) {
        res.status(status === 403 ? 403 : 400).json({
          errorCode: 'API_KEY_INVALID',
          error:
            'Gemini API key permission denied or invalid. Please check or select a valid billing-enabled key in Settings > Secrets.',
        });
        return;
      }

      if (status === 429 || /RESOURCE_EXHAUSTED|QUOTA/i.test(msg)) {
        res.status(429).json({
          errorCode: 'QUOTA_EXCEEDED',
          error:
            'API quota exceeded or paid tier required for this image model. Please check your key in Settings > Secrets.',
        });
        return;
      }

      console.error('[/api/ai-enhance] Error:', err);
      res.status(500).json({
        errorCode: 'UPSTREAM_ERROR',
        error: msg,
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PDF Studio server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
