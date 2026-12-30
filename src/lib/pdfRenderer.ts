import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type PDFDocumentProxy = pdfjsLib.PDFDocumentProxy;

/**
 * Explicitly release GPU/CPU backing memory of a canvas element.
 */
export function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

export async function loadPdfDocument(source: File | Blob): Promise<PDFDocumentProxy> {
  const data = new Uint8Array(await source.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({ data });
  return loadingTask.promise;
}

/**
 * Concurrency limiter for PDF.js rendering tasks.
 * Prevents 30+ thumbnails from rendering simultaneously, spiking GPU VRAM,
 * and triggering Chromium GPU process resets / blank canvases.
 */
const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
const waitQueue: Array<{
  resolve: () => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
}> = [];

function acquireRenderSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  if (activeRenders < MAX_CONCURRENT_RENDERS) {
    activeRenders++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const entry = { resolve, reject, signal };
    const onAbort = () => {
      const idx = waitQueue.indexOf(entry);
      if (idx !== -1) waitQueue.splice(idx, 1);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      const origResolve = entry.resolve;
      entry.resolve = () => {
        signal.removeEventListener('abort', onAbort);
        origResolve();
      };
    }
    waitQueue.push(entry);
  });
}

function releaseRenderSlot(): void {
  activeRenders = Math.max(0, activeRenders - 1);
  while (activeRenders < MAX_CONCURRENT_RENDERS && waitQueue.length > 0) {
    const next = waitQueue.shift();
    if (!next) break;
    if (next.signal?.aborted) continue;
    activeRenders++;
    next.resolve();
  }
}

export interface RenderedPdfPageResult {
  blob: Blob;
  cssWidth: number;
  cssHeight: number;
  pixelWidth: number;
  pixelHeight: number;
}

/**
 * Render a PDF page directly to a target canvas with bounded concurrency and AbortSignal cancellation.
 */
export async function renderPdfPageToCanvas(
  pdfDoc: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  targetWidth: number,
  extraRotation = 0,
  signal?: AbortSignal
): Promise<{ width: number; height: number }> {
  await acquireRenderSlot(signal);

  let renderTask: ReturnType<pdfjsLib.PDFPageProxy['render']> | null = null;
  const onAbort = () => {
    try {
      renderTask?.cancel();
    } catch {
      // ignore cancel errors
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const page = await pdfDoc.getPage(pageNumber);
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const baseRotation = (page.rotate + extraRotation) % 360;
    const unscaledViewport = page.getViewport({ scale: 1, rotation: baseRotation });
    const scale = targetWidth / Math.max(1, unscaledViewport.width);
    const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    const viewport = page.getViewport({ scale: scale * dpr, rotation: baseRotation });

    const cssWidth = Math.max(1, Math.floor(unscaledViewport.width * scale));
    const cssHeight = Math.max(1, Math.floor(unscaledViewport.height * scale));
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Could not obtain canvas 2D context');

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    renderTask = page.render({
      canvasContext: ctx,
      viewport,
      canvas,
    });

    await renderTask.promise;

    return {
      width: cssWidth,
      height: cssHeight,
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    releaseRenderSlot();
  }
}

/**
 * Render a PDF page into a transient scratch canvas, encode as a compact JPEG Blob,
 * and immediately release the canvas GPU backing store.
 * Blobs are immune to GPU context loss (`contextlost`) and use ~20x less memory than live canvases.
 */
export async function renderPdfPageToBlob(
  pdfDoc: PDFDocumentProxy,
  pageNumber: number,
  targetWidth: number,
  extraRotation = 0,
  signal?: AbortSignal
): Promise<RenderedPdfPageResult> {
  const scratch = document.createElement('canvas');
  try {
    const dims = await renderPdfPageToCanvas(
      pdfDoc,
      pageNumber,
      scratch,
      targetWidth,
      extraRotation,
      signal
    );

    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const pixelWidth = scratch.width;
    const pixelHeight = scratch.height;

    const blob = await new Promise<Blob>((resolve, reject) => {
      scratch.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to encode PDF page thumbnail'))),
        'image/jpeg',
        0.88
      );
    });

    return {
      blob,
      cssWidth: dims.width,
      cssHeight: dims.height,
      pixelWidth,
      pixelHeight,
    };
  } finally {
    releaseCanvas(scratch);
  }
}
