import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  PDFDocumentProxy,
  releaseCanvas,
  renderPdfPageToBlob,
} from '../lib/pdfRenderer';
import {
  RedactionBox,
  RedactionMaskStyle,
  drawRedactionsOnCanvas,
} from '../lib/privacyRedaction';
import { cn } from '../lib/utils';

interface PdfThumbnailCanvasProps {
  pdfDoc: PDFDocumentProxy | null;
  pageNumber: number;
  targetWidth?: number;
  extraRotation?: number;
  className?: string;
  aspectRatio?: number;
  eager?: boolean;
  redactions?: RedactionBox[];
  maskStyle?: RedactionMaskStyle;
  hideRedactions?: boolean;
  /**
   * When true (used in single-page interactive editor modal), draws to a live <canvas>
   * backed by a GPU-safe Blob image with automatic contextlost/contextrestored recovery
   * for smooth 60fps box dragging.
   * When false (default for page grids/lists), renders to lightweight <img> Blob URLs
   * with zero persistent GPU canvases so multi-page grids never exhaust GPU VRAM or go blank.
   */
  interactiveCanvas?: boolean;
}

interface BasePageAsset {
  url: string;
  cssWidth: number;
  cssHeight: number;
  pixelWidth: number;
  pixelHeight: number;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; message?: string };
  return (
    e.name === 'AbortError' ||
    e.name === 'RenderingCancelledException' ||
    /Rendering cancelled|AbortError/i.test(e.message || '')
  );
}

export function PdfThumbnailCanvas({
  pdfDoc,
  pageNumber,
  targetWidth = 240,
  extraRotation = 0,
  className,
  aspectRatio = 595 / 842,
  eager = false,
  redactions,
  maskStyle = 'solid',
  hideRedactions = false,
  interactiveCanvas = false,
}: PdfThumbnailCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const baseImgRef = useRef<HTMLImageElement | null>(null);
  const baseUrlRef = useRef<string | null>(null);
  const compositedUrlRef = useRef<string | null>(null);

  const [isVisible, setIsVisible] = useState(eager);
  const [baseAsset, setBaseAsset] = useState<BasePageAsset | null>(null);
  const [compositedUrl, setCompositedUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [contextRestoreNonce, setContextRestoreNonce] = useState(0);

  const activeRedactions = useMemo(
    () => (hideRedactions || !redactions ? [] : redactions.filter((r) => r.enabled)),
    [hideRedactions, redactions]
  );

  // Stable key for active redactions so grid thumbnails only re-composite when visible redaction geometry/style actually changes
  const activeRedactionsKey = useMemo(() => {
    if (activeRedactions.length === 0) return '';
    return activeRedactions
      .map((r) => `${r.id}:${r.x.toFixed(4)},${r.y.toFixed(4)},${r.w.toFixed(4)},${r.h.toFixed(4)}`)
      .join('|');
  }, [activeRedactions]);

  useEffect(() => {
    if (eager) {
      setIsVisible(true);
      return;
    }
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '250px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [eager]);

  // Step 1: Render base PDF page via bounded queue into a GPU-safe Blob URL (auto-retries once on transient errors)
  useEffect(() => {
    if (!isVisible || !pdfDoc) return;
    const controller = new AbortController();
    let active = true;

    setFailed(false);

    const runRender = async (attempt: number) => {
      try {
        const res = await renderPdfPageToBlob(
          pdfDoc,
          pageNumber,
          targetWidth,
          extraRotation,
          controller.signal
        );
        if (!active || controller.signal.aborted) return;

        const url = URL.createObjectURL(res.blob);
        try {
          const decoded = await loadImageElement(url);
          if (!active || controller.signal.aborted) {
            URL.revokeObjectURL(url);
            return;
          }

          const prevUrl = baseUrlRef.current;
          baseUrlRef.current = url;
          baseImgRef.current = decoded;
          setBaseAsset({
            url,
            cssWidth: res.cssWidth,
            cssHeight: res.cssHeight,
            pixelWidth: res.pixelWidth,
            pixelHeight: res.pixelHeight,
          });
          if (prevUrl && prevUrl !== url) {
            URL.revokeObjectURL(prevUrl);
          }
        } catch (imgErr) {
          URL.revokeObjectURL(url);
          throw imgErr;
        }
      } catch (err) {
        if (!active || controller.signal.aborted || isAbortLikeError(err)) return;
        if (attempt < 1) {
          window.setTimeout(() => {
            if (active && !controller.signal.aborted) {
              runRender(attempt + 1);
            }
          }, 280);
          return;
        }
        setFailed(true);
      }
    };

    runRender(0);

    return () => {
      active = false;
      controller.abort();
    };
  }, [isVisible, pdfDoc, pageNumber, targetWidth, extraRotation, retryNonce]);

  // Clean up object URLs & interactive canvas backing store on unmount
  useEffect(() => {
    return () => {
      if (baseUrlRef.current) {
        URL.revokeObjectURL(baseUrlRef.current);
        baseUrlRef.current = null;
      }
      if (compositedUrlRef.current) {
        URL.revokeObjectURL(compositedUrlRef.current);
        compositedUrlRef.current = null;
      }
      releaseCanvas(canvasRef.current);
      baseImgRef.current = null;
    };
  }, []);

  // Step 2A (Grid / Static Mode): Composite redactions onto a transient scratch canvas -> Blob URL -> <img>
  useEffect(() => {
    if (interactiveCanvas) return;
    if (!baseAsset || !baseImgRef.current || activeRedactions.length === 0) {
      if (compositedUrlRef.current) {
        URL.revokeObjectURL(compositedUrlRef.current);
        compositedUrlRef.current = null;
      }
      setCompositedUrl(null);
      return;
    }

    let cancelled = false;
    const scratch = document.createElement('canvas');
    try {
      scratch.width = baseAsset.pixelWidth;
      scratch.height = baseAsset.pixelHeight;
      const ctx = scratch.getContext('2d', {
        alpha: false,
        willReadFrequently: maskStyle === 'mosaic',
      });
      if (!ctx) {
        releaseCanvas(scratch);
        return;
      }

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, scratch.width, scratch.height);
      ctx.drawImage(baseImgRef.current, 0, 0, scratch.width, scratch.height);
      drawRedactionsOnCanvas(
        ctx,
        scratch.width,
        scratch.height,
        activeRedactions,
        extraRotation,
        maskStyle
      );

      scratch.toBlob(
        (blob) => {
          releaseCanvas(scratch);
          if (cancelled || !blob) return;
          const nextUrl = URL.createObjectURL(blob);
          const prevUrl = compositedUrlRef.current;
          compositedUrlRef.current = nextUrl;
          setCompositedUrl(nextUrl);
          if (prevUrl && prevUrl !== nextUrl) {
            URL.revokeObjectURL(prevUrl);
          }
        },
        'image/jpeg',
        0.88
      );
    } catch {
      releaseCanvas(scratch);
    }

    return () => {
      cancelled = true;
    };
  }, [interactiveCanvas, baseAsset, activeRedactionsKey, maskStyle, extraRotation]);

  // Step 2B (Interactive Canvas Mode): Listen for GPU contextlost/contextrestored & visibility recovery
  useEffect(() => {
    if (!interactiveCanvas) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onContextLost = (e: Event) => {
      e.preventDefault();
    };
    const onContextRestored = () => {
      setContextRestoreNonce((n) => n + 1);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        setContextRestoreNonce((n) => n + 1);
      }
    };

    canvas.addEventListener('contextlost', onContextLost);
    canvas.addEventListener('contextrestored', onContextRestored);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      canvas.removeEventListener('contextlost', onContextLost);
      canvas.removeEventListener('contextrestored', onContextRestored);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [interactiveCanvas]);

  // Step 2C (Interactive Canvas Mode): Blit GPU-safe base image + live redactions onto single display canvas
  useEffect(() => {
    if (!interactiveCanvas) return;
    const dest = canvasRef.current;
    const img = baseImgRef.current;
    if (!baseAsset || !dest || !img) return;

    dest.width = baseAsset.pixelWidth;
    dest.height = baseAsset.pixelHeight;
    dest.style.width = `${baseAsset.cssWidth}px`;
    dest.style.height = `${baseAsset.cssHeight}px`;

    const ctx = dest.getContext('2d', {
      alpha: false,
      willReadFrequently: maskStyle === 'mosaic',
    });
    if (!ctx) return;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, dest.width, dest.height);
    ctx.drawImage(img, 0, 0, dest.width, dest.height);

    if (activeRedactions.length > 0) {
      drawRedactionsOnCanvas(
        ctx,
        dest.width,
        dest.height,
        activeRedactions,
        extraRotation,
        maskStyle
      );
    }
  }, [
    interactiveCanvas,
    baseAsset,
    activeRedactions,
    maskStyle,
    extraRotation,
    contextRestoreNonce,
  ]);

  const rendered = Boolean(baseAsset);
  const displaySrc = compositedUrl || baseAsset?.url || null;

  return (
    <div
      ref={containerRef}
      className={cn(
        'relative flex items-center justify-center bg-white overflow-hidden select-none',
        className
      )}
      style={!rendered ? { aspectRatio: `${aspectRatio}` } : undefined}
    >
      {!rendered && !failed && (
        <div className="absolute inset-0 bg-slate-100 animate-pulse flex items-center justify-center">
          <span className="text-[11px] font-mono-num text-slate-400">{pageNumber}</span>
        </div>
      )}

      {!rendered && failed && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setRetryNonce((n) => n + 1);
          }}
          className="absolute inset-0 bg-slate-50 hover:bg-slate-100 flex flex-col items-center justify-center gap-1.5 text-slate-500 transition-colors"
        >
          <RefreshCw size={15} />
          <span className="text-[11px] font-mono-num">P{pageNumber}</span>
        </button>
      )}

      {interactiveCanvas ? (
        <canvas
          ref={canvasRef}
          className={cn(
            'max-w-full max-h-full h-auto w-auto block transition-opacity duration-150',
            rendered ? 'opacity-100' : 'opacity-0'
          )}
        />
      ) : (
        displaySrc && (
          <img
            src={displaySrc}
            alt={`Page ${pageNumber}`}
            draggable={false}
            style={
              baseAsset
                ? { width: `${baseAsset.cssWidth}px`, height: 'auto' }
                : undefined
            }
            className="max-w-full max-h-full h-auto w-auto block select-none pointer-events-none"
          />
        )
      )}
    </div>
  );
}
