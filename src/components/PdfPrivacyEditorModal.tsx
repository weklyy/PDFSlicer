import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  RotateCw,
  MousePointer2,
  SquareDashedMousePointer,
  Eye,
  Trash2,
  ScanSearch,
  Loader2,
  Check,
  Shield,
} from 'lucide-react';
import { Dictionary } from '../lib/i18n';
import { PDFDocumentProxy } from '../lib/pdfRenderer';
import {
  NormalizedBox,
  PrivacyCategory,
  RedactionBox,
  RedactionMaskStyle,
  inverseTransformBoxFromRotation,
  makeRedactionId,
  transformBoxForRotation,
} from '../lib/privacyRedaction';
import { PdfThumbnailCanvas } from './PdfThumbnailCanvas';
import { cn } from '../lib/utils';

interface PdfPrivacyEditorModalProps {
  t: Dictionary;
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  rotationDelta: number;
  redactions: RedactionBox[];
  maskStyle: RedactionMaskStyle;
  isScanningPage: boolean;
  onChangeMaskStyle: (style: RedactionMaskStyle) => void;
  onUpdateRedactions: (next: RedactionBox[]) => void;
  onRotatePage: () => void;
  onRescanPage: () => void;
  onClose: () => void;
}

type EditorTool = 'select' | 'draw';
type ResizeHandle = 'nw' | 'ne' | 'sw' | 'se';

interface DragState {
  mode: 'draw' | 'move' | 'resize';
  boxId?: string;
  handle?: ResizeHandle;
  startX: number; // normalized 0..1 in visual space
  startY: number;
  originBox?: NormalizedBox; // visual space box at drag start
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function getCategoryLabel(t: Dictionary, category: PrivacyCategory): string {
  switch (category) {
    case 'phone':
      return t.privacyCatPhone;
    case 'idCard':
      return t.privacyCatIdCard;
    case 'signature':
      return t.privacyCatSignature;
    case 'bankCard':
      return t.privacyCatBankCard;
    case 'emailAddress':
      return t.privacyCatEmailAddress;
    case 'custom':
      return t.privacyCatCustom;
  }
}

export function PdfPrivacyEditorModal({
  t,
  pdfDoc,
  pageNumber,
  rotationDelta,
  redactions,
  maskStyle,
  isScanningPage,
  onChangeMaskStyle,
  onUpdateRedactions,
  onRotatePage,
  onRescanPage,
  onClose,
}: PdfPrivacyEditorModalProps) {
  const [tool, setTool] = useState<EditorTool>('select');
  const [drawCategory, setDrawCategory] = useState<PrivacyCategory>('custom');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [holdingOriginal, setHoldingOriginal] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const [draftVisualBox, setDraftVisualBox] = useState<NormalizedBox | null>(null);

  const activeCount = useMemo(() => redactions.filter((r) => r.enabled).length, [redactions]);

  // Keyboard shortcuts: Delete selected box, Escape to deselect or close
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        e.preventDefault();
        onUpdateRedactions(redactions.filter((r) => r.id !== selectedId));
        setSelectedId(null);
      } else if (e.key === 'Escape') {
        if (selectedId) {
          setSelectedId(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId, redactions, onUpdateRedactions, onClose]);

  const getPointerNorm = (e: React.PointerEvent): { x: number; y: number } | null => {
    const el = stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp((e.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((e.clientY - rect.top) / rect.height, 0, 1),
    };
  };

  const handleStagePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const pt = getPointerNorm(e);
    if (!pt) return;

    if (tool === 'draw') {
      e.preventDefault();
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      dragRef.current = {
        mode: 'draw',
        startX: pt.x,
        startY: pt.y,
      };
      setSelectedId(null);
      setDraftVisualBox({ x: pt.x, y: pt.y, w: 0, h: 0 });
    } else {
      setSelectedId(null);
    }
  };

  const handleBoxPointerDown = (e: React.PointerEvent, box: RedactionBox, visualBox: NormalizedBox) => {
    if (tool === 'draw' || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const pt = getPointerNorm(e);
    if (!pt) return;

    setSelectedId(box.id);
    stageRef.current?.setPointerCapture(e.pointerId);
    dragRef.current = {
      mode: 'move',
      boxId: box.id,
      startX: pt.x,
      startY: pt.y,
      originBox: visualBox,
    };
  };

  const handleResizePointerDown = (
    e: React.PointerEvent,
    box: RedactionBox,
    visualBox: NormalizedBox,
    handle: ResizeHandle
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const pt = getPointerNorm(e);
    if (!pt) return;

    setSelectedId(box.id);
    stageRef.current?.setPointerCapture(e.pointerId);
    dragRef.current = {
      mode: 'resize',
      boxId: box.id,
      handle,
      startX: pt.x,
      startY: pt.y,
      originBox: visualBox,
    };
  };

  const handleStagePointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const pt = getPointerNorm(e);
    if (!pt) return;

    if (drag.mode === 'draw') {
      const x = Math.min(drag.startX, pt.x);
      const y = Math.min(drag.startY, pt.y);
      const w = Math.abs(pt.x - drag.startX);
      const h = Math.abs(pt.y - drag.startY);
      setDraftVisualBox({ x, y, w, h });
      return;
    }

    if (drag.mode === 'move' && drag.boxId && drag.originBox) {
      const dx = pt.x - drag.startX;
      const dy = pt.y - drag.startY;
      const nextVisual: NormalizedBox = {
        x: clamp(drag.originBox.x + dx, 0, 1 - drag.originBox.w),
        y: clamp(drag.originBox.y + dy, 0, 1 - drag.originBox.h),
        w: drag.originBox.w,
        h: drag.originBox.h,
      };
      const baseBox = inverseTransformBoxFromRotation(nextVisual, rotationDelta);
      onUpdateRedactions(
        redactions.map((r) => (r.id === drag.boxId ? { ...r, ...baseBox } : r))
      );
      return;
    }

    if (drag.mode === 'resize' && drag.boxId && drag.originBox && drag.handle) {
      const minW = 0.015;
      const minH = 0.012;
      let left = drag.originBox.x;
      let top = drag.originBox.y;
      let right = drag.originBox.x + drag.originBox.w;
      let bottom = drag.originBox.y + drag.originBox.h;

      if (drag.handle.includes('w')) {
        left = clamp(pt.x, 0, right - minW);
      }
      if (drag.handle.includes('e')) {
        right = clamp(pt.x, left + minW, 1);
      }
      if (drag.handle.includes('n')) {
        top = clamp(pt.y, 0, bottom - minH);
      }
      if (drag.handle.includes('s')) {
        bottom = clamp(pt.y, top + minH, 1);
      }

      const nextVisual: NormalizedBox = {
        x: left,
        y: top,
        w: right - left,
        h: bottom - top,
      };
      const baseBox = inverseTransformBoxFromRotation(nextVisual, rotationDelta);
      onUpdateRedactions(
        redactions.map((r) => (r.id === drag.boxId ? { ...r, ...baseBox } : r))
      );
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (stageRef.current?.hasPointerCapture(e.pointerId)) {
      stageRef.current.releasePointerCapture(e.pointerId);
    }

    if (drag.mode === 'draw' && draftVisualBox) {
      if (draftVisualBox.w >= 0.012 && draftVisualBox.h >= 0.01) {
        const baseBox = inverseTransformBoxFromRotation(draftVisualBox, rotationDelta);
        const created: RedactionBox = {
          id: makeRedactionId(),
          category: drawCategory,
          source: 'manual',
          ...baseBox,
          maskedLabel:
            drawCategory === 'custom'
              ? t.privacyManualLabel
              : `${getCategoryLabel(t, drawCategory)} (${t.privacySourceManual})`,
          enabled: true,
        };
        onUpdateRedactions([...redactions, created]);
        setSelectedId(created.id);
      }
      setDraftVisualBox(null);
    }

    dragRef.current = null;
  };

  const toggleBox = (id: string) => {
    onUpdateRedactions(
      redactions.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r))
    );
  };

  const deleteBox = (id: string) => {
    onUpdateRedactions(redactions.filter((r) => r.id !== id));
    if (selectedId === id) setSelectedId(null);
  };

  const setAllEnabled = (enabled: boolean) => {
    onUpdateRedactions(redactions.map((r) => ({ ...r, enabled })));
  };

  const sourceLabel = (src: RedactionBox['source']) => {
    if (src === 'local') return t.privacySourceLocal;
    if (src === 'ai') return t.privacySourceAi;
    return t.privacySourceManual;
  };

  return (
    <div
      className="fixed inset-0 z-[100] bg-slate-950/70 backdrop-blur-[2px] flex items-center justify-center p-3 md:p-6"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-xl border border-slate-200 shadow-2xl w-full max-w-6xl h-[92vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Modal Header */}
        <div className="min-h-13 px-4 py-2 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0 bg-white">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <Shield size={15} className="text-blue-600 shrink-0" />
            <span className="font-semibold text-slate-900 font-mono-num">P{pageNumber}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono-num text-slate-600">
              {t.privacyActiveSummary
                .replace('{active}', String(activeCount))
                .replace('{total}', String(redactions.length))}
            </span>
          </div>

          {/* Center Tool Switcher */}
          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center bg-slate-100 p-0.5 rounded-lg">
              <button
                type="button"
                onClick={() => setTool('select')}
                className={cn(
                  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap',
                  tool === 'select'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                )}
              >
                <MousePointer2 size={13} />
                {t.privacyToolSelect}
              </button>
              <button
                type="button"
                onClick={() => setTool('draw')}
                className={cn(
                  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap',
                  tool === 'draw'
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                )}
              >
                <SquareDashedMousePointer size={13} />
                {t.privacyToolDraw}
              </button>
            </div>

            {tool === 'draw' && (
              <select
                value={drawCategory}
                onChange={(e) => setDrawCategory(e.target.value as PrivacyCategory)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 focus:outline-none focus:border-blue-600"
              >
                <option value="custom">{t.privacyCatCustom}</option>
                <option value="signature">{t.privacyCatSignature}</option>
                <option value="phone">{t.privacyCatPhone}</option>
                <option value="idCard">{t.privacyCatIdCard}</option>
                <option value="bankCard">{t.privacyCatBankCard}</option>
                <option value="emailAddress">{t.privacyCatEmailAddress}</option>
              </select>
            )}
          </div>

          {/* Right Actions */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onPointerDown={() => setHoldingOriginal(true)}
              onPointerUp={() => setHoldingOriginal(false)}
              onPointerLeave={() => setHoldingOriginal(false)}
              onPointerCancel={() => setHoldingOriginal(false)}
              className={cn(
                'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors select-none whitespace-nowrap',
                holdingOriginal
                  ? 'border-blue-600 bg-blue-50 text-blue-700'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              )}
            >
              <Eye size={13} />
              {t.privacyHoldCompare}
            </button>

            <button
              type="button"
              onClick={onRotatePage}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 whitespace-nowrap"
              title={t.rotateRight}
            >
              <RotateCw size={13} />
              +90°
            </button>

            <button
              type="button"
              onClick={onRescanPage}
              disabled={isScanningPage}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-medium text-slate-700 whitespace-nowrap"
            >
              {isScanningPage ? (
                <Loader2 size={13} className="animate-spin text-blue-600" />
              ) : (
                <ScanSearch size={13} />
              )}
              {t.privacyRescanPage}
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 transition-colors"
              aria-label={t.close}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Main Split Body */}
        <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
          {/* Interactive Page Canvas Stage */}
          <div className="flex-1 flex flex-col min-w-0 min-h-0 canvas-dot-bg">
            <div className="px-4 py-1.5 border-b border-slate-200/70 bg-white/80 text-[11px] text-slate-500 flex items-center justify-between">
              <span>{tool === 'draw' ? t.privacyDrawHint : t.privacySelectHint}</span>
              {holdingOriginal && (
                <span className="font-medium text-blue-700">{t.beforeLabel}</span>
              )}
            </div>

            <div className="flex-1 overflow-auto p-5 md:p-8 flex items-start justify-center">
              <div
                ref={stageRef}
                onPointerDown={handleStagePointerDown}
                onPointerMove={handleStagePointerMove}
                onPointerUp={handleStagePointerUp}
                className={cn(
                  'relative inline-block shadow-lg ring-1 ring-black/10 bg-white select-none touch-none',
                  tool === 'draw' ? 'cursor-crosshair' : 'cursor-default'
                )}
              >
                <PdfThumbnailCanvas
                  pdfDoc={pdfDoc}
                  pageNumber={pageNumber}
                  targetWidth={740}
                  extraRotation={rotationDelta}
                  redactions={redactions}
                  maskStyle={maskStyle}
                  hideRedactions={holdingOriginal}
                  eager
                  interactiveCanvas
                />

                {/* Interactive Box Overlay Layer */}
                <div className="absolute inset-0 pointer-events-none">
                  {redactions.map((box) => {
                    const vb = transformBoxForRotation(box, rotationDelta);
                    const isSelected = selectedId === box.id;
                    const isHovered = hoveredId === box.id;
                    const isSignature = box.category === 'signature';

                    return (
                      <div
                        key={box.id}
                        onPointerDown={(e) => handleBoxPointerDown(e, box, vb)}
                        onMouseEnter={() => setHoveredId(box.id)}
                        onMouseLeave={() => setHoveredId((prev) => (prev === box.id ? null : prev))}
                        style={{
                          left: `${vb.x * 100}%`,
                          top: `${vb.y * 100}%`,
                          width: `${vb.w * 100}%`,
                          height: `${vb.h * 100}%`,
                        }}
                        className={cn(
                          'absolute transition-[box-shadow,border-color] duration-100',
                          tool === 'select' ? 'pointer-events-auto cursor-move' : 'pointer-events-none',
                          box.enabled
                            ? isSelected
                              ? 'border-2 border-blue-600 ring-2 ring-blue-500/35 z-20'
                              : isHovered
                              ? isSignature
                                ? 'border-2 border-amber-500 ring-2 ring-amber-500/30 z-10'
                                : 'border-2 border-blue-500 ring-1 ring-blue-400/30 z-10'
                              : holdingOriginal
                              ? 'border border-dashed border-blue-500/80 bg-blue-500/10'
                              : isSignature
                              ? 'border border-amber-400/70'
                              : 'border border-blue-400/45'
                            : 'border border-dashed border-slate-400 bg-slate-200/25 opacity-75'
                        )}
                      >
                        {/* Corner Resize Handles when Selected */}
                        {isSelected && tool === 'select' && (
                          <>
                            {(
                              [
                                ['nw', '-top-1.5 -left-1.5 cursor-nwse-resize'],
                                ['ne', '-top-1.5 -right-1.5 cursor-nesw-resize'],
                                ['sw', '-bottom-1.5 -left-1.5 cursor-nesw-resize'],
                                ['se', '-bottom-1.5 -right-1.5 cursor-nwse-resize'],
                              ] as Array<[ResizeHandle, string]>
                            ).map(([handle, posCls]) => (
                              <div
                                key={handle}
                                onPointerDown={(e) => handleResizePointerDown(e, box, vb, handle)}
                                className={cn(
                                  'absolute w-3 h-3 rounded-xs bg-white border-2 border-blue-600 shadow-xs z-30',
                                  posCls
                                )}
                              />
                            ))}
                          </>
                        )}
                      </div>
                    );
                  })}

                  {/* Active Draft Drawing Box */}
                  {draftVisualBox && (
                    <div
                      style={{
                        left: `${draftVisualBox.x * 100}%`,
                        top: `${draftVisualBox.y * 100}%`,
                        width: `${draftVisualBox.w * 100}%`,
                        height: `${draftVisualBox.h * 100}%`,
                      }}
                      className="absolute border-2 border-blue-600 bg-blue-600/20 z-30"
                    />
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Right Page Detections Sidebar */}
          <aside className="w-full lg:w-[310px] border-t lg:border-t-0 lg:border-l border-slate-200 bg-white flex flex-col shrink-0 min-h-0">
            {/* Mask Style Switcher */}
            <div className="px-4 py-3 border-b border-slate-100 space-y-2 shrink-0">
              <div className="text-xs font-semibold text-slate-700">{t.privacyStyleLabel}</div>
              <div className="grid grid-cols-3 gap-1 bg-slate-100 p-0.5 rounded-lg">
                {(
                  [
                    ['solid', t.privacyStyleSolid],
                    ['mosaic', t.privacyStyleMosaic],
                    ['blur', t.privacyStyleBlur],
                  ] as Array<[RedactionMaskStyle, string]>
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => onChangeMaskStyle(key)}
                    className={cn(
                      'py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap',
                      maskStyle === key
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Detection List Header */}
            <div className="px-4 py-2.5 border-b border-slate-100 flex items-center justify-between shrink-0">
              <span className="text-xs font-semibold text-slate-800">{t.privacyPageItemsTitle}</span>
              {redactions.length > 0 && (
                <div className="flex items-center gap-2 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setAllEnabled(activeCount < redactions.length)}
                    className="text-blue-600 hover:text-blue-700 font-medium"
                  >
                    {activeCount < redactions.length ? t.privacyEnableAll : t.privacyDisableAll}
                  </button>
                  <span className="text-slate-300">/</span>
                  <button
                    type="button"
                    onClick={() => {
                      onUpdateRedactions([]);
                      setSelectedId(null);
                    }}
                    className="text-slate-500 hover:text-red-600 font-medium"
                  >
                    {t.privacyClearPage}
                  </button>
                </div>
              )}
            </div>

            {/* Detection Rows */}
            <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
              {redactions.length === 0 ? (
                <div className="px-4 py-10 text-center space-y-2">
                  <p className="text-xs text-slate-500 leading-relaxed">{t.privacyNoPageItems}</p>
                </div>
              ) : (
                redactions.map((box) => {
                  const isSelected = selectedId === box.id;
                  return (
                    <div
                      key={box.id}
                      onClick={() => setSelectedId(box.id)}
                      onMouseEnter={() => setHoveredId(box.id)}
                      onMouseLeave={() => setHoveredId((prev) => (prev === box.id ? null : prev))}
                      className={cn(
                        'px-4 py-2.5 flex items-center gap-2.5 cursor-pointer transition-colors',
                        isSelected ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                      )}
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleBox(box.id);
                        }}
                        className={cn(
                          'w-4 h-4 rounded flex items-center justify-center border shrink-0 transition-colors',
                          box.enabled
                            ? 'bg-blue-600 border-blue-600 text-white'
                            : 'bg-white border-slate-300 text-transparent'
                        )}
                        aria-label="Toggle redaction"
                      >
                        <Check size={11} strokeWidth={3} />
                      </button>

                      <div className="flex-1 min-w-0">
                        <div
                          className={cn(
                            'text-xs font-medium truncate font-mono-num',
                            box.enabled ? 'text-slate-900' : 'text-slate-400 line-through'
                          )}
                        >
                          {box.maskedLabel}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-500 mt-0.5">
                          <span
                            className={cn(
                              box.category === 'signature' ? 'text-amber-700 font-medium' : ''
                            )}
                          >
                            {getCategoryLabel(t, box.category)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{sourceLabel(box.source)}</span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteBox(box.id);
                        }}
                        className="p-1.5 text-slate-400 hover:text-red-600 rounded-md hover:bg-red-50 transition-colors shrink-0"
                        title={t.delete}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            {/* Footer Action */}
            <div className="p-3 border-t border-slate-200 bg-slate-50 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="w-full py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition-colors"
              >
                {t.save}
              </button>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
