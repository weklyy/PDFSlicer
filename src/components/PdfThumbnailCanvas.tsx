import { useEffect, useRef, useState } from 'react';
import { PDFDocumentProxy, renderPdfPageToCanvas } from '../lib/pdfRenderer';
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
}: PdfThumbnailCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rawCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [isVisible, setIsVisible] = useState(eager);
  const [rendered, setRendered] = useState(false);
  const [renderVersion, setRenderVersion] = useState(0);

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

  // Step 1: Render base PDF page into an offscreen buffer canvas
  useEffect(() => {
    if (!isVisible || !pdfDoc) return;
    let cancelled = false;
    setRendered(false);

    const offscreen = document.createElement('canvas');
    renderPdfPageToCanvas(pdfDoc, pageNumber, offscreen, targetWidth, extraRotation)
      .then(() => {
        if (cancelled) return;
        rawCanvasRef.current = offscreen;
        setRendered(true);
        setRenderVersion((v) => v + 1);
      })
      .catch(() => {
        // Ignore cancelled/stale renders
      });

    return () => {
      cancelled = true;
    };
  }, [isVisible, pdfDoc, pageNumber, targetWidth, extraRotation]);

  // Step 2: Blit base canvas and apply live redactions (instant toggle / style switching)
  useEffect(() => {
    const raw = rawCanvasRef.current;
    const dest = canvasRef.current;
    if (!rendered || !raw || !dest) return;

    dest.width = raw.width;
    dest.height = raw.height;
    dest.style.width = raw.style.width;
    dest.style.height = raw.style.height;

    const ctx = dest.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, dest.width, dest.height);
    ctx.drawImage(raw, 0, 0);

    if (!hideRedactions && redactions && redactions.length > 0) {
      drawRedactionsOnCanvas(ctx, dest.width, dest.height, redactions, extraRotation, maskStyle);
    }
  }, [rendered, renderVersion, redactions, maskStyle, extraRotation, hideRedactions]);

  return (
    <div
      ref={containerRef}
      className={cn(
        'relative flex items-center justify-center bg-white overflow-hidden select-none',
        className
      )}
      style={!rendered ? { aspectRatio: `${aspectRatio}` } : undefined}
    >
      {!rendered && (
        <div className="absolute inset-0 bg-slate-100 animate-pulse flex items-center justify-center">
          <span className="text-[11px] font-mono-num text-slate-400">{pageNumber}</span>
        </div>
      )}
      <canvas
        ref={canvasRef}
        className={cn(
          'max-w-full max-h-full h-auto w-auto block transition-opacity duration-150',
          rendered ? 'opacity-100' : 'opacity-0'
        )}
      />
    </div>
  );
}
