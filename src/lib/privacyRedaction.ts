import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from './pdfRenderer';

export type PrivacyCategory =
  | 'phone'
  | 'idCard'
  | 'signature'
  | 'bankCard'
  | 'emailAddress'
  | 'custom';

export type RedactionSource = 'local' | 'ai' | 'manual';
export type RedactionMaskStyle = 'solid' | 'mosaic' | 'blur';
export type PrivacyEngineMode = 'hybrid' | 'localOnly';

export interface NormalizedBox {
  x: number; // 0..1 (left)
  y: number; // 0..1 (top)
  w: number; // 0..1 (width)
  h: number; // 0..1 (height)
}

export interface RedactionBox extends NormalizedBox {
  id: string;
  category: PrivacyCategory;
  source: RedactionSource;
  maskedLabel: string;
  enabled: boolean;
  confidence?: number;
}

export interface PrivacySettings {
  engineMode: PrivacyEngineMode;
  categories: Record<PrivacyCategory, boolean>;
  customKeywordsText: string;
  maskStyle: RedactionMaskStyle;
  flattenRedactedPages: boolean;
}

export const ALL_PRIVACY_CATEGORIES: PrivacyCategory[] = [
  'phone',
  'idCard',
  'signature',
  'bankCard',
  'emailAddress',
  'custom',
];

export const DEFAULT_PRIVACY_SETTINGS: PrivacySettings = {
  engineMode: 'hybrid',
  categories: {
    phone: true,
    idCard: true,
    signature: true,
    bankCard: false,
    emailAddress: false,
    custom: false,
  },
  customKeywordsText: '',
  maskStyle: 'solid',
  flattenRedactedPages: true,
};

export type PrivacyAiErrorCode =
  | 'API_KEY_MISSING'
  | 'API_KEY_INVALID'
  | 'QUOTA_EXCEEDED'
  | 'NETWORK_ERROR'
  | 'UPSTREAM_ERROR'
  | 'ABORTED';

export class PrivacyAiError extends Error {
  errorCode: PrivacyAiErrorCode;
  status: number;

  constructor(errorCode: PrivacyAiErrorCode, message: string, status = 500) {
    super(message);
    this.name = 'PrivacyAiError';
    this.errorCode = errorCode;
    this.status = status;
  }
}

export function makeRedactionId(): string {
  return `rd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function parseCustomKeywords(text: string): string[] {
  return Array.from(
    new Set(
      text
        .split(/[\n,，、;；]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2)
    )
  ).slice(0, 20);
}

/**
 * Transform a normalized box [0..1] from source page base orientation
 * into the visual viewport rotated clockwise by rotationDelta degrees.
 */
export function transformBoxForRotation(box: NormalizedBox, rotationDelta: number): NormalizedBox {
  const rot = ((rotationDelta % 360) + 360) % 360;
  if (rot === 90) {
    return {
      x: Math.max(0, Math.min(1, 1 - (box.y + box.h))),
      y: Math.max(0, Math.min(1, box.x)),
      w: Math.max(0, Math.min(1, box.h)),
      h: Math.max(0, Math.min(1, box.w)),
    };
  }
  if (rot === 180) {
    return {
      x: Math.max(0, Math.min(1, 1 - (box.x + box.w))),
      y: Math.max(0, Math.min(1, 1 - (box.y + box.h))),
      w: Math.max(0, Math.min(1, box.w)),
      h: Math.max(0, Math.min(1, box.h)),
    };
  }
  if (rot === 270) {
    return {
      x: Math.max(0, Math.min(1, box.y)),
      y: Math.max(0, Math.min(1, 1 - (box.x + box.w))),
      w: Math.max(0, Math.min(1, box.h)),
      h: Math.max(0, Math.min(1, box.w)),
    };
  }
  return { ...box };
}

/**
 * Inverse transform: map a normalized box from the rotated visual viewport
 * back into the source page base orientation.
 */
export function inverseTransformBoxFromRotation(
  visualBox: NormalizedBox,
  rotationDelta: number
): NormalizedBox {
  const inv = (360 - (((rotationDelta % 360) + 360) % 360)) % 360;
  return transformBoxForRotation(visualBox, inv);
}

/**
 * Validate 18-digit Chinese Resident Identity Card number (GB 11643-1999).
 */
export function isValidChineseId18(raw: string): boolean {
  const id = raw.replace(/[\s-]/g, '').toUpperCase();
  if (!/^[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dX]$/.test(id)) {
    return false;
  }
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checkMap = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += Number(id[i]) * weights[i];
  }
  return checkMap[sum % 11] === id[17];
}

/**
 * Validate bank card number using the Luhn checksum algorithm.
 */
export function isValidLuhn(raw: string): boolean {
  const digits = raw.replace(/[\s-]/g, '');
  if (!/^\d{16,19}$/.test(digits)) return false;
  // Exclude all-identical digit strings (e.g., 0000000000000000)
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (doubleNext) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

export function maskSensitiveValue(category: PrivacyCategory, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return category;

  if (category === 'phone') {
    const clean = trimmed.replace(/\s+/g, '');
    if (clean.length >= 7) {
      return `${clean.slice(0, 3)}****${clean.slice(-4)}`;
    }
    return `${clean.slice(0, 2)}****`;
  }

  if (category === 'idCard') {
    const clean = trimmed.replace(/[\s-]/g, '');
    if (clean.length >= 10) {
      return `${clean.slice(0, 4)}********${clean.slice(-4)}`;
    }
    return `${clean.slice(0, 2)}****${clean.slice(-2)}`;
  }

  if (category === 'bankCard') {
    const clean = trimmed.replace(/[\s-]/g, '');
    if (clean.length >= 10) {
      return `${clean.slice(0, 4)} **** ${clean.slice(-4)}`;
    }
    return `****${clean.slice(-4)}`;
  }

  if (category === 'emailAddress') {
    const atIdx = trimmed.indexOf('@');
    if (atIdx > 1) {
      return `${trimmed.slice(0, 2)}***${trimmed.slice(atIdx)}`;
    }
    if (trimmed.length > 6) {
      return `${trimmed.slice(0, 3)}****${trimmed.slice(-2)}`;
    }
    return `${trimmed.slice(0, 1)}***`;
  }

  if (category === 'custom') {
    if (trimmed.length <= 2) return `${trimmed[0]}*`;
    return `${trimmed[0]}${'*'.repeat(Math.min(4, trimmed.length - 1))}`;
  }

  return trimmed.slice(0, 24);
}

interface PositionedSpan {
  str: string;
  left: number;
  top: number;
  width: number;
  height: number;
  midY: number;
}

interface TextLine {
  text: string;
  segments: Array<{
    start: number;
    end: number;
    span: PositionedSpan;
  }>;
}

function buildTextLines(spans: PositionedSpan[]): TextLine[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => {
    const dy = a.midY - b.midY;
    if (Math.abs(dy) > Math.min(a.height, b.height) * 0.55) {
      return dy;
    }
    return a.left - b.left;
  });

  const groups: PositionedSpan[][] = [];
  for (const span of sorted) {
    const lastGroup = groups[groups.length - 1];
    if (!lastGroup) {
      groups.push([span]);
      continue;
    }
    const avgY = lastGroup.reduce((acc, s) => acc + s.midY, 0) / lastGroup.length;
    const avgH = lastGroup.reduce((acc, s) => acc + s.height, 0) / lastGroup.length;
    if (Math.abs(span.midY - avgY) <= Math.max(4, avgH * 0.6)) {
      lastGroup.push(span);
    } else {
      groups.push([span]);
    }
  }

  return groups.map((group) => {
    group.sort((a, b) => a.left - b.left);
    let text = '';
    const segments: TextLine['segments'] = [];
    for (let i = 0; i < group.length; i++) {
      const span = group[i];
      if (i > 0) {
        const prev = group[i - 1];
        const gap = span.left - (prev.left + prev.width);
        const charW = prev.str.length > 0 ? prev.width / prev.str.length : prev.height * 0.5;
        // Insert a synthetic space if there's a clear visual gap between spans
        if (gap > Math.max(2, charW * 0.45) && !text.endsWith(' ') && !span.str.startsWith(' ')) {
          text += ' ';
        }
      }
      const start = text.length;
      text += span.str;
      const end = text.length;
      segments.push({ start, end, span });
    }
    return { text, segments };
  });
}

function computeMatchBoundingBox(
  line: TextLine,
  matchStart: number,
  matchEnd: number,
  pageW: number,
  pageH: number
): NormalizedBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const seg of line.segments) {
    if (seg.end <= matchStart || seg.start >= matchEnd) continue;
    const len = Math.max(1, seg.end - seg.start);
    const localStart = Math.max(0, matchStart - seg.start);
    const localEnd = Math.min(len, matchEnd - seg.start);
    const ratioStart = localStart / len;
    const ratioEnd = localEnd / len;

    const sx = seg.span.left + seg.span.width * ratioStart;
    const ex = seg.span.left + seg.span.width * ratioEnd;
    const sy = seg.span.top;
    const ey = seg.span.top + seg.span.height;

    if (sx < minX) minX = sx;
    if (ex > maxX) maxX = ex;
    if (sy < minY) minY = sy;
    if (ey > maxY) maxY = ey;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY) || maxX <= minX || maxY <= minY) {
    return null;
  }

  const padX = Math.max(2, (maxY - minY) * 0.16);
  const padY = Math.max(1.5, (maxY - minY) * 0.1);
  const x = Math.max(0, (minX - padX) / pageW);
  const y = Math.max(0, (minY - padY) / pageH);
  const x2 = Math.min(1, (maxX + padX) / pageW);
  const y2 = Math.min(1, (maxY + padY) / pageH);

  const w = x2 - x;
  const h = y2 - y;
  if (w < 0.006 || h < 0.004) return null;
  return { x, y, w, h };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface PatternRule {
  category: PrivacyCategory;
  regex: RegExp;
  validate?: (match: string, fullText: string, index: number) => boolean;
}

function buildLocalRules(
  categories: PrivacyCategory[],
  customKeywords: string[]
): PatternRule[] {
  const active = new Set(categories);
  const rules: PatternRule[] = [];

  if (active.has('idCard')) {
    // 18-digit Chinese Resident ID (allow optional spaces/dashes in common formatted forms)
    rules.push({
      category: 'idCard',
      regex: /(?<![0-9A-Za-z])[1-9]\d{5}[\s-]?(?:19|20)\d{2}[\s-]?(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[\s-]?\d{3}[\dXx](?![0-9A-Za-z])/g,
      validate: (m) => isValidChineseId18(m),
    });
    // 15-digit legacy Chinese ID when preceded by ID context or clean standalone boundary
    rules.push({
      category: 'idCard',
      regex: /(?<![0-9])[1-9]\d{5}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}(?![0-9])/g,
      validate: (_m, full, idx) => {
        const before = full.slice(Math.max(0, idx - 12), idx);
        return /身份|证件|ID|号/i.test(before);
      },
    });
    // Chinese passport (E/G/D/S/P + 8 digits) or HK/Macau permit (H/M + 8-10 digits) near ID context
    rules.push({
      category: 'idCard',
      regex: /(?<![0-9A-Za-z])(?:[EGDSP]\d{8}|[HM]\d{8,10})(?![0-9A-Za-z])/g,
      validate: (_m, full, idx) => {
        const before = full.slice(Math.max(0, idx - 14), idx);
        return /护照|通行证|证件|passport|permit|号/i.test(before);
      },
    });
  }

  if (active.has('phone')) {
    // Chinese mobile phone (13x-19x, optional +86 and spaces/hyphens)
    rules.push({
      category: 'phone',
      regex: /(?<![0-9])(?:\+?86[\s-]?)?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?![0-9])/g,
      validate: (m) => {
        const digits = m.replace(/\D/g, '');
        return digits.length === 11 || (digits.length === 13 && digits.startsWith('86'));
      },
    });
    // Chinese landline with area code: 010-88886666, (021)66668888, 0755-88886666
    rules.push({
      category: 'phone',
      regex: /(?<![0-9])(?:\(?0\d{2,3}\)?[\s-])[2-9]\d{6,7}(?:-\d{1,5})?(?![0-9])/g,
    });
    // International phone numbers (+1 415-555-0199, +44 20 7946 0958, etc.)
    rules.push({
      category: 'phone',
      regex: /(?<![0-9])\+\d{1,3}[\s-]?\(?\d{2,4}\)?[\s-]?\d{3,4}[\s-]?\d{3,4}(?![0-9])/g,
    });
  }

  if (active.has('bankCard')) {
    // 16-19 digit bank card numbers (with optional space/hyphen every 4 digits), Luhn verified
    rules.push({
      category: 'bankCard',
      regex: /(?<![0-9])(?:[3456]\d{3}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}(?:[\s-]?\d{1,3})?)(?![0-9])/g,
      validate: (m) => isValidLuhn(m),
    });
  }

  if (active.has('emailAddress')) {
    // Email addresses
    rules.push({
      category: 'emailAddress',
      regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    });
    // Specific Chinese street/residential address following explicit address labels
    rules.push({
      category: 'emailAddress',
      regex: /(?:(?:北京|上海|天津|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|台湾|内蒙古|广西|西藏|宁夏|新疆|香港|澳门)[^\s,，;；。]{4,36}(?:号|室|栋|单元|楼|弄|巷|村))/g,
    });
  }

  if (active.has('custom') && customKeywords.length > 0) {
    for (const kw of customKeywords) {
      rules.push({
        category: 'custom',
        regex: new RegExp(escapeRegExp(kw), 'gi'),
      });
    }
  }

  return rules;
}

/**
 * Local offline PDF text-layer privacy scanner (zero upload, instant).
 * Returns normalized bounding boxes in the source page's base visual orientation.
 */
export async function detectLocalPrivacyOnPage(
  pdfDoc: PDFDocumentProxy,
  pageNumber: number,
  categories: PrivacyCategory[],
  customKeywords: string[]
): Promise<{ boxes: RedactionBox[]; textCharCount: number }> {
  const page = await pdfDoc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1 });
  const textContent = await page.getTextContent();

  const spans: PositionedSpan[] = [];
  let textCharCount = 0;

  for (const rawItem of textContent.items) {
    if (!('str' in rawItem) || !rawItem.str) continue;
    const str = rawItem.str;
    if (!str.trim()) continue;
    textCharCount += str.trim().length;

    const tx = pdfjsLib.Util.transform(viewport.transform, rawItem.transform);
    const fontHeight = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 12;
    const isHorizontal = Math.abs(tx[0]) >= Math.abs(tx[1]);

    if (isHorizontal) {
      const width =
        typeof rawItem.width === 'number' && rawItem.width > 0
          ? rawItem.width * viewport.scale
          : Math.max(fontHeight * 0.55 * str.length, 4);
      const left = tx[4];
      const top = tx[5] - fontHeight * 0.88;
      const height = Math.max(6, fontHeight * 1.18);
      spans.push({
        str,
        left,
        top,
        width,
        height,
        midY: top + height / 2,
      });
    } else {
      const height =
        typeof rawItem.width === 'number' && rawItem.width > 0
          ? rawItem.width * viewport.scale
          : Math.max(fontHeight * 0.55 * str.length, 4);
      const width = Math.max(6, fontHeight * 1.18);
      const left = tx[4] - width * 0.5;
      const top = tx[5] - height;
      spans.push({
        str,
        left,
        top,
        width,
        height,
        midY: top + height / 2,
      });
    }
  }

  const lines = buildTextLines(spans);
  const rules = buildLocalRules(categories, customKeywords);
  const detected: RedactionBox[] = [];

  for (const line of lines) {
    for (const rule of rules) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(line.text)) !== null) {
        const value = match[0];
        if (!value) break;
        if (rule.validate && !rule.validate(value, line.text, match.index)) {
          continue;
        }
        const rect = computeMatchBoundingBox(
          line,
          match.index,
          match.index + value.length,
          viewport.width,
          viewport.height
        );
        if (!rect) continue;

        detected.push({
          id: makeRedactionId(),
          category: rule.category,
          source: 'local',
          ...rect,
          maskedLabel: maskSensitiveValue(rule.category, value),
          enabled: true,
          confidence: 1,
        });
      }
    }
  }

  return {
    boxes: deduplicateBoxes(detected),
    textCharCount,
  };
}

/**
 * Render a PDF page in base orientation to a JPEG base64 payload for server-side AI vision detection.
 */
async function renderPageForAiScan(
  pdfDoc: PDFDocumentProxy,
  pageNumber: number,
  targetWidth = 1280
): Promise<{ imageBase64: string; mimeType: 'image/jpeg' }> {
  const page = await pdfDoc.getPage(pageNumber);
  const unscaled = page.getViewport({ scale: 1 });
  const scale = Math.min(2.2, Math.max(1.0, targetWidth / Math.max(1, unscaled.width)));
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  try {
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Unable to initialize canvas for AI scan');

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({
      canvasContext: ctx,
      viewport,
      canvas,
    }).promise;

    const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
    const imageBase64 = dataUrl.split(',')[1] || '';
    return { imageBase64, mimeType: 'image/jpeg' };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Call server-side Gemini multimodal privacy detection endpoint for signatures, seals, and scanned text.
 */
export async function detectAiPrivacyOnPage(
  pdfDoc: PDFDocumentProxy,
  pageNumber: number,
  categories: PrivacyCategory[],
  customKeywords: string[],
  signal?: AbortSignal
): Promise<RedactionBox[]> {
  if (signal?.aborted) {
    throw new PrivacyAiError('ABORTED', 'Scan cancelled.', 0);
  }

  const { imageBase64, mimeType } = await renderPageForAiScan(pdfDoc, pageNumber);

  if (signal?.aborted) {
    throw new PrivacyAiError('ABORTED', 'Scan cancelled.', 0);
  }

  let res: Response;
  try {
    res = await fetch('/api/privacy-detect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64,
        mimeType,
        categories,
        customKeywords,
      }),
      signal,
    });
  } catch (err: unknown) {
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new PrivacyAiError('ABORTED', 'Scan cancelled.', 0);
    }
    throw new PrivacyAiError('NETWORK_ERROR', 'Network error while contacting privacy AI service.', 0);
  }

  const data = (await res.json().catch(() => null)) as {
    detections?: Array<{
      category: PrivacyCategory;
      label: string;
      x: number;
      y: number;
      w: number;
      h: number;
      confidence?: number;
    }>;
    errorCode?: PrivacyAiErrorCode;
    error?: string;
  } | null;

  if (!res.ok) {
    const code: PrivacyAiErrorCode = data?.errorCode || 'UPSTREAM_ERROR';
    throw new PrivacyAiError(code, data?.error || `AI request failed (${res.status})`, res.status);
  }

  const rawList = Array.isArray(data?.detections) ? data.detections : [];
  return rawList.map((d) => ({
    id: makeRedactionId(),
    category: d.category,
    source: 'ai',
    x: d.x,
    y: d.y,
    w: d.w,
    h: d.h,
    maskedLabel: d.label || d.category,
    enabled: true,
    confidence: d.confidence,
  }));
}

function boxIoU(a: NormalizedBox, b: NormalizedBox): { iou: number; maxOverlapRatio: number } {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 <= x1 || y2 <= y1) return { iou: 0, maxOverlapRatio: 0 };
  const inter = (x2 - x1) * (y2 - y1);
  const areaA = Math.max(1e-6, a.w * a.h);
  const areaB = Math.max(1e-6, b.w * b.h);
  const union = areaA + areaB - inter;
  return {
    iou: inter / Math.max(1e-6, union),
    maxOverlapRatio: inter / Math.min(areaA, areaB),
  };
}

function deduplicateBoxes(boxes: RedactionBox[]): RedactionBox[] {
  const kept: RedactionBox[] = [];
  for (const box of boxes) {
    const duplicate = kept.some((k) => {
      const { iou, maxOverlapRatio } = boxIoU(k, box);
      if (k.category === box.category) {
        return iou >= 0.35 || maxOverlapRatio >= 0.7;
      }
      // Different text categories on the exact same string (e.g., 16-digit number): prefer higher priority
      return iou >= 0.72;
    });
    if (!duplicate) kept.push(box);
  }
  return kept;
}

/**
 * Merge manual user boxes (always kept) + local regex detections + AI visual detections with IoU deduplication.
 */
export function mergeRedactionBoxes(
  existingManual: RedactionBox[],
  localBoxes: RedactionBox[],
  aiBoxes: RedactionBox[]
): RedactionBox[] {
  const merged: RedactionBox[] = [...existingManual];

  for (const lb of localBoxes) {
    const dup = merged.some((m) => {
      const { iou, maxOverlapRatio } = boxIoU(m, lb);
      return iou >= 0.45 || maxOverlapRatio >= 0.75;
    });
    if (!dup) merged.push(lb);
  }

  for (const ab of aiBoxes) {
    const dup = merged.some((m) => {
      const { iou, maxOverlapRatio } = boxIoU(m, ab);
      if (m.category === ab.category) {
        return iou >= 0.3 || maxOverlapRatio >= 0.65;
      }
      // Keep signature boxes even if near text, only suppress near-exact duplicate on non-signature
      if (ab.category === 'signature' || m.category === 'signature') {
        return iou >= 0.65;
      }
      return iou >= 0.55 || maxOverlapRatio >= 0.8;
    });
    if (!dup) merged.push(ab);
  }

  return merged;
}

/**
 * Burn enabled redaction boxes directly onto a rendered PDF page canvas (solid, mosaic, or Gaussian blur).
 * Used identically across thumbnail previews, single-page editor, and flattened PDF exports.
 */
export function drawRedactionsOnCanvas(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  boxes: RedactionBox[],
  rotationDelta: number,
  maskStyle: RedactionMaskStyle
): void {
  const activeBoxes = boxes.filter((b) => b.enabled);
  if (activeBoxes.length === 0) return;

  for (const box of activeBoxes) {
    const rotBox = transformBoxForRotation(box, rotationDelta);
    const rx = Math.max(0, Math.floor(rotBox.x * canvasWidth));
    const ry = Math.max(0, Math.floor(rotBox.y * canvasHeight));
    const rw = Math.min(canvasWidth - rx, Math.max(2, Math.ceil(rotBox.w * canvasWidth)));
    const rh = Math.min(canvasHeight - ry, Math.max(2, Math.ceil(rotBox.h * canvasHeight)));
    if (rw <= 0 || rh <= 0) continue;

    if (maskStyle === 'solid') {
      ctx.save();
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.restore();
      continue;
    }

    if (maskStyle === 'mosaic') {
      const blockSize = Math.max(4, Math.min(18, Math.round(Math.min(rw, rh) * 0.34)));
      const imgData = ctx.getImageData(rx, ry, rw, rh);
      const data = imgData.data;
      for (let by = 0; by < rh; by += blockSize) {
        for (let bx = 0; bx < rw; bx += blockSize) {
          let r = 0;
          let g = 0;
          let b = 0;
          let count = 0;
          const maxY = Math.min(rh, by + blockSize);
          const maxX = Math.min(rw, bx + blockSize);
          for (let y = by; y < maxY; y++) {
            for (let x = bx; x < maxX; x++) {
              const idx = (y * rw + x) * 4;
              r += data[idx];
              g += data[idx + 1];
              b += data[idx + 2];
              count++;
            }
          }
          if (count > 0) {
            const ar = Math.round(r / count);
            const ag = Math.round(g / count);
            const ab = Math.round(b / count);
            // Slightly darken average so mosaic blocks clearly signal redaction even on bright paper
            const dr = Math.round(ar * 0.88);
            const dg = Math.round(ag * 0.88);
            const db = Math.round(ab * 0.88);
            for (let y = by; y < maxY; y++) {
              for (let x = bx; x < maxX; x++) {
                const idx = (y * rw + x) * 4;
                data[idx] = dr;
                data[idx + 1] = dg;
                data[idx + 2] = db;
                data[idx + 3] = 255;
              }
            }
          }
        }
      }
      ctx.putImageData(imgData, rx, ry);
      continue;
    }

    if (maskStyle === 'blur') {
      const blurRadius = Math.max(4, Math.min(16, Math.round(Math.min(rw, rh) * 0.35)));
      const tmp = document.createElement('canvas');
      try {
        tmp.width = rw;
        tmp.height = rh;
        const tctx = tmp.getContext('2d');
        if (tctx) {
          tctx.drawImage(ctx.canvas, rx, ry, rw, rh, 0, 0, rw, rh);
          ctx.save();
          ctx.beginPath();
          ctx.rect(rx, ry, rw, rh);
          ctx.clip();
          ctx.filter = `blur(${blurRadius}px)`;
          // Draw slightly oversized to avoid clean edge bleed-through
          ctx.drawImage(tmp, rx - blurRadius, ry - blurRadius, rw + blurRadius * 2, rh + blurRadius * 2);
          // Apply a subtle neutral veil so dark strokes can't be deconvolved
          ctx.filter = 'none';
          ctx.fillStyle = 'rgba(226, 232, 240, 0.32)';
          ctx.fillRect(rx, ry, rw, rh);
          ctx.restore();
        }
      } finally {
        tmp.width = 0;
        tmp.height = 0;
      }
    }
  }
}
