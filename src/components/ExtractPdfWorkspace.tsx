import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDropzone } from 'react-dropzone';
import {
  FileUp,
  FileText,
  RotateCw,
  RotateCcw,
  Copy,
  Check,
  Download,
  Eye,
  Loader2,
  RefreshCw,
  Grid3x3,
  LayoutGrid,
  Shield,
  ShieldCheck,
  ShieldAlert,
  ScanSearch,
  Square,
  Trash2,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { Dictionary } from '../lib/i18n';
import {
  ExtractPageConfig,
  PdfPageMeta,
  extractPdfPagesAdvanced,
  formatBytes,
  formatPageRange,
  getPdfPagesMeta,
  parsePageNumbers,
} from '../lib/pdfSplitter';
import { loadPdfDocument, PDFDocumentProxy } from '../lib/pdfRenderer';
import {
  ALL_PRIVACY_CATEGORIES,
  DEFAULT_PRIVACY_SETTINGS,
  PrivacyAiError,
  PrivacyCategory,
  PrivacySettings,
  RedactionBox,
  RedactionMaskStyle,
  detectAiPrivacyOnPage,
  detectLocalPrivacyOnPage,
  mergeRedactionBoxes,
  parseCustomKeywords,
} from '../lib/privacyRedaction';
import { PdfThumbnailCanvas } from './PdfThumbnailCanvas';
import { PdfResultModal } from './PdfResultModal';
import { PdfPrivacyEditorModal, getCategoryLabel } from './PdfPrivacyEditorModal';
import { cn } from '../lib/utils';

interface ExtractPdfWorkspaceProps {
  t: Dictionary;
  onNotify: (type: 'success' | 'error' | 'info', msg: string) => void;
}

interface ExtractPageItem {
  uid: string;
  pageNumber: number; // 1-based source page
  selected: boolean;
  rotationDelta: number;
  aspectRatio: number;
  redactions: RedactionBox[];
  scanStatus: 'idle' | 'scanning' | 'done';
}

function makeUid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function ExtractPdfWorkspace({ t, onNotify }: ExtractPdfWorkspaceProps) {
  const [file, setFile] = useState<File | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [sourceMeta, setSourceMeta] = useState<PdfPageMeta[]>([]);
  const [pageItems, setPageItems] = useState<ExtractPageItem[]>([]);
  const [loadingPdf, setLoadingPdf] = useState(false);

  const [rangeInput, setRangeInput] = useState('');
  const [keepCustomOrder, setKeepCustomOrder] = useState(true);
  const [density, setDensity] = useState<'compact' | 'standard'>('standard');
  const [filename, setFilename] = useState('extracted.pdf');

  // Privacy Protection State
  const [privacySettings, setPrivacySettings] = useState<PrivacySettings>(DEFAULT_PRIVACY_SETTINGS);
  const [privacySectionOpen, setPrivacySectionOpen] = useState(true);
  const [isScanningPrivacy, setIsScanningPrivacy] = useState(false);
  const [scanProgress, setScanProgress] = useState<{ current: number; total: number } | null>(null);
  const [scanningPageUid, setScanningPageUid] = useState<string | null>(null);
  const [aiWarningNote, setAiWarningNote] = useState<string | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);

  // Single-page interactive privacy editor modal (tracks page uid)
  const [editingUid, setEditingUid] = useState<string | null>(null);

  const [isProcessing, setIsProcessing] = useState(false);
  const [resultBlob, setResultBlob] = useState<Blob | null>(null);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [showResultModal, setShowResultModal] = useState(false);

  const lastClickedUidRef = useRef<string | null>(null);
  const [draggingUid, setDraggingUid] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ uid: string; side: 'before' | 'after' } | null>(
    null
  );

  const replaceInputRef = useRef<HTMLInputElement>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const loadSeqRef = useRef(0);

  const clearResult = useCallback(() => {
    setResultBlob(null);
    setResultUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }, []);

  const stopOngoingScan = useCallback(() => {
    if (scanAbortRef.current) {
      scanAbortRef.current.abort();
      scanAbortRef.current = null;
    }
  }, []);

  const loadFile = useCallback(
    async (pdfFile: File) => {
      const seq = ++loadSeqRef.current;
      stopOngoingScan();
      setIsScanningPrivacy(false);
      setScanProgress(null);
      setAiWarningNote(null);
      setEditingUid(null);
      setLoadingPdf(true);
      clearResult();
      setFile(pdfFile);
      setFilename(pdfFile.name.replace(/\.[^/.]+$/, '') + '_extracted.pdf');

      try {
        const [meta, doc] = await Promise.all([getPdfPagesMeta(pdfFile), loadPdfDocument(pdfFile)]);
        if (seq !== loadSeqRef.current) {
          doc.destroy().catch(() => {});
          return;
        }
        const prevDoc = pdfDocRef.current;
        pdfDocRef.current = doc;
        setPdfDoc(doc);
        if (prevDoc && prevDoc !== doc) {
          prevDoc.destroy().catch(() => {});
        }
        setSourceMeta(meta);
        const initial: ExtractPageItem[] = meta.map((m) => ({
          uid: makeUid(),
          pageNumber: m.pageNumber,
          selected: true,
          rotationDelta: 0,
          aspectRatio: m.width / m.height,
          redactions: [],
          scanStatus: 'idle',
        }));
        setPageItems(initial);
        setRangeInput(meta.length > 0 ? `1-${meta.length}` : '');
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        console.error(err);
        onNotify('error', t.processError);
      } finally {
        if (seq === loadSeqRef.current) {
          setLoadingPdf(false);
        }
      }
    },
    [clearResult, onNotify, stopOngoingScan, t.processError]
  );

  useEffect(() => {
    return () => {
      loadSeqRef.current++;
      stopOngoingScan();
      const currentDoc = pdfDocRef.current;
      pdfDocRef.current = null;
      currentDoc?.destroy().catch(() => {});
    };
  }, [stopOngoingScan]);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop: (files) => {
      if (files[0]) loadFile(files[0]);
    },
    accept: { 'application/pdf': ['.pdf'] },
    multiple: false,
    maxFiles: 1,
    noClick: Boolean(file),
    noKeyboard: true,
    onDragEnter: undefined,
    onDragOver: undefined,
    onDragLeave: undefined,
  });

  // Sync range expression string whenever visual selection changes
  const syncRangeFromItems = (items: ExtractPageItem[]) => {
    const selectedNums = items.filter((i) => i.selected).map((i) => i.pageNumber);
    setRangeInput(formatPageRange(selectedNums));
  };

  // Apply typed range expression directly onto visual cards
  const handleRangeInputChange = (val: string) => {
    setRangeInput(val);
    clearResult();
    if (!sourceMeta.length) return;
    const parsed = new Set(parsePageNumbers(val, sourceMeta.length));
    setPageItems((prev) => prev.map((item) => ({ ...item, selected: parsed.has(item.pageNumber) })));
  };

  const toggleItem = (uid: string, e: React.MouseEvent) => {
    clearResult();
    setPageItems((prev) => {
      const next = [...prev];
      const idx = next.findIndex((x) => x.uid === uid);
      if (idx === -1) return prev;

      if (e.shiftKey && lastClickedUidRef.current) {
        const lastIdx = next.findIndex((x) => x.uid === lastClickedUidRef.current);
        if (lastIdx !== -1) {
          const [min, max] = idx < lastIdx ? [idx, lastIdx] : [lastIdx, idx];
          const targetState = !next[idx].selected;
          for (let i = min; i <= max; i++) {
            next[i] = { ...next[i], selected: targetState };
          }
          syncRangeFromItems(next);
          return next;
        }
      }

      next[idx] = { ...next[idx], selected: !next[idx].selected };
      syncRangeFromItems(next);
      return next;
    });
    lastClickedUidRef.current = uid;
  };

  const applyQuickSelect = (mode: 'all' | 'none' | 'invert' | 'odd' | 'even') => {
    clearResult();
    setPageItems((prev) => {
      const next = prev.map((item, idx) => {
        const pos = idx + 1;
        switch (mode) {
          case 'all':
            return { ...item, selected: true };
          case 'none':
            return { ...item, selected: false };
          case 'invert':
            return { ...item, selected: !item.selected };
          case 'odd':
            return { ...item, selected: pos % 2 === 1 };
          case 'even':
            return { ...item, selected: pos % 2 === 0 };
        }
      });
      syncRangeFromItems(next);
      return next;
    });
  };

  const rotateSelected = (delta: number) => {
    clearResult();
    setPageItems((prev) =>
      prev.map((item) =>
        item.selected
          ? { ...item, rotationDelta: (item.rotationDelta + delta + 360) % 360 }
          : item
      )
    );
  };

  const rotateSingle = (uid: string, delta: number) => {
    clearResult();
    setPageItems((prev) =>
      prev.map((item) =>
        item.uid === uid
          ? { ...item, rotationDelta: (item.rotationDelta + delta + 360) % 360 }
          : item
      )
    );
  };

  const duplicateSingle = (uid: string) => {
    clearResult();
    setPageItems((prev) => {
      const idx = prev.findIndex((x) => x.uid === uid);
      if (idx === -1) return prev;
      const copy: ExtractPageItem = {
        ...prev[idx],
        uid: makeUid(),
        selected: true,
        redactions: prev[idx].redactions.map((r) => ({ ...r, id: `${r.id}-c` })),
      };
      const next = [...prev];
      next.splice(idx + 1, 0, copy);
      syncRangeFromItems(next);
      return next;
    });
  };

  const resetOrderAndEdits = () => {
    stopOngoingScan();
    clearResult();
    setAiWarningNote(null);
    const fresh: ExtractPageItem[] = sourceMeta.map((m) => ({
      uid: makeUid(),
      pageNumber: m.pageNumber,
      selected: true,
      rotationDelta: 0,
      aspectRatio: m.width / m.height,
      redactions: [],
      scanStatus: 'idle',
    }));
    setPageItems(fresh);
    setRangeInput(sourceMeta.length > 0 ? `1-${sourceMeta.length}` : '');
  };

  // Drag & Drop reordering
  const onDragStart = (uid: string, e: React.DragEvent) => {
    setDraggingUid(uid);
    e.dataTransfer.effectAllowed = 'move';
  };

  const onDragOver = (targetUid: string, e: React.DragEvent) => {
    if (!draggingUid || draggingUid === targetUid) return;
    e.preventDefault();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const side = (e.clientX - rect.left) / rect.width < 0.5 ? 'before' : 'after';
    setDropTarget({ uid: targetUid, side });
  };

  const onDrop = (targetUid: string, e: React.DragEvent) => {
    if (!draggingUid || draggingUid === targetUid || !dropTarget) return;
    e.preventDefault();
    e.stopPropagation();
    clearResult();
    setPageItems((prev) => {
      const fromIdx = prev.findIndex((x) => x.uid === draggingUid);
      if (fromIdx === -1) return prev;
      const moving = prev[fromIdx];
      const remaining = prev.filter((x) => x.uid !== draggingUid);
      const toIdx = remaining.findIndex((x) => x.uid === targetUid);
      if (toIdx === -1) return prev;
      const insertIdx = dropTarget.side === 'after' ? toIdx + 1 : toIdx;
      const next = [...remaining];
      next.splice(insertIdx, 0, moving);
      return next;
    });
    setDraggingUid(null);
    setDropTarget(null);
  };

  const selectedItems = useMemo(() => pageItems.filter((p) => p.selected), [pageItems]);

  const activeCategories = useMemo(
    () => ALL_PRIVACY_CATEGORIES.filter((c) => privacySettings.categories[c]),
    [privacySettings.categories]
  );

  const customKeywords = useMemo(
    () => parseCustomKeywords(privacySettings.customKeywordsText),
    [privacySettings.customKeywordsText]
  );

  // Aggregate privacy detection metrics across all selected pages
  const privacyStats = useMemo(() => {
    let totalAll = 0;
    let totalActive = 0;
    let selectedActive = 0;
    const byCategory: Record<PrivacyCategory, number> = {
      phone: 0,
      idCard: 0,
      signature: 0,
      bankCard: 0,
      emailAddress: 0,
      custom: 0,
    };
    const pagesWithHits: Array<{ uid: string; pageNumber: number; activeCount: number }> = [];

    for (const item of pageItems) {
      let pageActive = 0;
      for (const box of item.redactions) {
        totalAll++;
        byCategory[box.category]++;
        if (box.enabled) {
          totalActive++;
          pageActive++;
          if (item.selected) selectedActive++;
        }
      }
      if (item.redactions.length > 0) {
        pagesWithHits.push({
          uid: item.uid,
          pageNumber: item.pageNumber,
          activeCount: pageActive,
        });
      }
    }
    return { totalAll, totalActive, selectedActive, byCategory, pagesWithHits };
  }, [pageItems]);

  const editingItem = useMemo(
    () => (editingUid ? pageItems.find((p) => p.uid === editingUid) ?? null : null),
    [editingUid, pageItems]
  );

  const formatAiErrorNote = useCallback(
    (err: PrivacyAiError) => {
      if (err.errorCode === 'API_KEY_MISSING') return t.aiKeyMissingTip;
      if (err.errorCode === 'API_KEY_INVALID') return t.aiKeyInvalidTip;
      if (err.errorCode === 'QUOTA_EXCEEDED') return t.aiQuotaTip;
      return err.message;
    },
    [t.aiKeyInvalidTip, t.aiKeyMissingTip, t.aiQuotaTip]
  );

  // Toggle a category globally and sync existing detected boxes of that category
  const handleToggleCategory = (cat: PrivacyCategory) => {
    clearResult();
    const nextEnabled = !privacySettings.categories[cat];
    setPrivacySettings((prev) => ({
      ...prev,
      categories: { ...prev.categories, [cat]: nextEnabled },
    }));
    setPageItems((prev) =>
      prev.map((item) => {
        if (!item.redactions.some((r) => r.category === cat && r.source !== 'manual')) {
          return item;
        }
        return {
          ...item,
          redactions: item.redactions.map((r) =>
            r.category === cat && r.source !== 'manual' ? { ...r, enabled: nextEnabled } : r
          ),
        };
      })
    );
  };

  // Instant pure-local matching for custom keywords (zero AI requests)
  const handleApplyCustomKeywords = async () => {
    if (!pdfDoc || selectedItems.length === 0) return;
    if (customKeywords.length === 0) {
      onNotify('info', t.privacyCustomPlaceholder);
      return;
    }

    clearResult();
    setPrivacySettings((prev) => ({
      ...prev,
      categories: { ...prev.categories, custom: true },
    }));

    const uniquePageNums = Array.from(new Set<number>(selectedItems.map((i) => i.pageNumber)));
    const localMap = new Map<number, RedactionBox[]>();
    let matchedCount = 0;

    for (const pNum of uniquePageNums) {
      const { boxes } = await detectLocalPrivacyOnPage(pdfDoc, pNum, ['custom'], customKeywords);
      localMap.set(pNum, boxes);
      matchedCount += boxes.length;
    }

    setPageItems((prev) =>
      prev.map((item) => {
        const found = localMap.get(item.pageNumber);
        if (!found) return item;
        const kept = item.redactions.filter(
          (r) => !(r.category === 'custom' && r.source === 'local')
        );
        return {
          ...item,
          redactions: mergeRedactionBoxes(kept, found, []),
        };
      })
    );

    if (matchedCount > 0) {
      onNotify('success', t.privacyScanDoneToast.replace('{count}', String(matchedCount)));
    } else {
      onNotify('info', t.privacyScanNoneToast);
    }
  };

  // Batch privacy scan across selected pages (Local instant + optional Hybrid AI visual)
  const handleScanPrivacy = async () => {
    if (!pdfDoc || selectedItems.length === 0) {
      onNotify('error', t.invalidPagesInfo);
      return;
    }

    const effectiveCategories = activeCategories.filter(
      (c) => c !== 'custom' || customKeywords.length > 0
    );
    if (effectiveCategories.length === 0) {
      onNotify('info', t.privacyNoHits);
      return;
    }

    stopOngoingScan();
    clearResult();
    setAiWarningNote(null);

    const controller = new AbortController();
    scanAbortRef.current = controller;
    const uniquePages = Array.from(new Set<number>(selectedItems.map((i) => i.pageNumber)));

    setIsScanningPrivacy(true);
    setScanProgress({ current: 0, total: uniquePages.length });
    setPageItems((prev) =>
      prev.map((item) =>
        uniquePages.includes(item.pageNumber) ? { ...item, scanStatus: 'scanning' } : item
      )
    );

    let aiFailed = false;
    let cancelled = false;
    let totalFound = 0;

    // Step 1: Instant local text-layer scan on all target pages
    const localResults = new Map<number, RedactionBox[]>();
    for (const pNum of uniquePages) {
      if (controller.signal.aborted) {
        cancelled = true;
        break;
      }
      try {
        const { boxes } = await detectLocalPrivacyOnPage(
          pdfDoc,
          pNum,
          effectiveCategories,
          customKeywords
        );
        localResults.set(pNum, boxes);
        // Show local hits immediately before AI finishes
        setPageItems((prev) =>
          prev.map((item) => {
            if (item.pageNumber !== pNum) return item;
            const manual = item.redactions.filter((r) => r.source === 'manual');
            return {
              ...item,
              redactions: mergeRedactionBoxes(manual, boxes, []),
              scanStatus: privacySettings.engineMode === 'localOnly' ? 'done' : 'scanning',
            };
          })
        );
      } catch (err) {
        console.error('Local scan failed for page', pNum, err);
        localResults.set(pNum, []);
      }
    }

    if (privacySettings.engineMode === 'localOnly' || cancelled) {
      for (const boxes of localResults.values()) totalFound += boxes.length;
      setIsScanningPrivacy(false);
      setScanProgress(null);
      setPageItems((prev) =>
        prev.map((item) =>
          item.scanStatus === 'scanning' ? { ...item, scanStatus: 'done' } : item
        )
      );
      if (cancelled) {
        onNotify('info', t.privacyScanCancelledToast);
      } else if (totalFound > 0) {
        onNotify('success', t.privacyScanDoneToast.replace('{count}', String(totalFound)));
      } else {
        onNotify('info', t.privacyScanNoneToast);
      }
      return;
    }

    // Step 2: Controlled-concurrency AI visual scan (2 pages in flight) for signatures, seals & scans
    let completed = 0;
    const queue = [...uniquePages];

    const runWorker = async () => {
      while (queue.length > 0) {
        if (controller.signal.aborted || aiFailed) break;
        const pNum = queue.shift();
        if (pNum === undefined) break;

        let aiBoxes: RedactionBox[] = [];
        try {
          aiBoxes = await detectAiPrivacyOnPage(
            pdfDoc,
            pNum,
            effectiveCategories,
            customKeywords,
            controller.signal
          );
        } catch (err: unknown) {
          if (err instanceof PrivacyAiError) {
            if (err.errorCode === 'ABORTED') {
              cancelled = true;
              break;
            }
            aiFailed = true;
            setAiWarningNote(formatAiErrorNote(err));
            onNotify('error', t.privacyAiFallbackToast);
            break;
          }
          console.error('AI privacy scan error on page', pNum, err);
        }

        const localBoxes = localResults.get(pNum) || [];
        const mergedForCount = mergeRedactionBoxes([], localBoxes, aiBoxes);
        totalFound += mergedForCount.length;

        setPageItems((prev) =>
          prev.map((item) => {
            if (item.pageNumber !== pNum) return item;
            const manual = item.redactions.filter((r) => r.source === 'manual');
            return {
              ...item,
              redactions: mergeRedactionBoxes(manual, localBoxes, aiBoxes),
              scanStatus: 'done',
            };
          })
        );

        completed++;
        setScanProgress({ current: completed, total: uniquePages.length });
      }
    };

    await Promise.all([runWorker(), runWorker()]);

    // Mark any remaining scanning items as done
    setPageItems((prev) =>
      prev.map((item) => (item.scanStatus === 'scanning' ? { ...item, scanStatus: 'done' } : item))
    );
    setIsScanningPrivacy(false);
    setScanProgress(null);
    scanAbortRef.current = null;

    if (cancelled) {
      onNotify('info', t.privacyScanCancelledToast);
    } else if (!aiFailed) {
      if (totalFound > 0) {
        onNotify('success', t.privacyScanDoneToast.replace('{count}', String(totalFound)));
      } else {
        onNotify('info', t.privacyScanNoneToast);
      }
    }
  };

  // Single-page rescan invoked from inside PdfPrivacyEditorModal
  const handleRescanSinglePage = async (uid: string) => {
    if (!pdfDoc) return;
    const target = pageItems.find((p) => p.uid === uid);
    if (!target) return;

    const effectiveCategories = activeCategories.filter(
      (c) => c !== 'custom' || customKeywords.length > 0
    );
    if (effectiveCategories.length === 0) return;

    clearResult();
    setScanningPageUid(uid);
    setAiWarningNote(null);

    try {
      const { boxes: localBoxes } = await detectLocalPrivacyOnPage(
        pdfDoc,
        target.pageNumber,
        effectiveCategories,
        customKeywords
      );

      let aiBoxes: RedactionBox[] = [];
      if (privacySettings.engineMode === 'hybrid') {
        try {
          aiBoxes = await detectAiPrivacyOnPage(
            pdfDoc,
            target.pageNumber,
            effectiveCategories,
            customKeywords
          );
        } catch (err: unknown) {
          if (err instanceof PrivacyAiError && err.errorCode !== 'ABORTED') {
            setAiWarningNote(formatAiErrorNote(err));
            onNotify('error', t.privacyAiFallbackToast);
          }
        }
      }

      const mergedCount = mergeRedactionBoxes([], localBoxes, aiBoxes).length;
      setPageItems((prev) =>
        prev.map((item) => {
          if (item.uid !== uid) return item;
          const manual = item.redactions.filter((r) => r.source === 'manual');
          return {
            ...item,
            redactions: mergeRedactionBoxes(manual, localBoxes, aiBoxes),
            scanStatus: 'done',
          };
        })
      );

      if (mergedCount > 0) {
        onNotify('success', t.privacyScanDoneToast.replace('{count}', String(mergedCount)));
      } else {
        onNotify('info', t.privacyScanNoneToast);
      }
    } catch (err) {
      console.error(err);
      onNotify('error', t.processError);
    } finally {
      setScanningPageUid(null);
    }
  };

  const handleUpdatePageRedactions = (uid: string, nextBoxes: RedactionBox[]) => {
    clearResult();
    setPageItems((prev) =>
      prev.map((item) => (item.uid === uid ? { ...item, redactions: nextBoxes } : item))
    );
  };

  const handleClearAllRedactions = () => {
    clearResult();
    setPageItems((prev) =>
      prev.map((item) => ({ ...item, redactions: [], scanStatus: 'idle' }))
    );
  };

  const handleExtract = async () => {
    if (!file || selectedItems.length === 0) {
      onNotify('error', t.invalidPagesInfo);
      return;
    }
    setIsProcessing(true);
    try {
      const configs: ExtractPageConfig[] = (
        keepCustomOrder
          ? selectedItems
          : [...selectedItems].sort((a, b) => a.pageNumber - b.pageNumber)
      ).map((p) => ({
        pageNumber: p.pageNumber,
        rotationDelta: p.rotationDelta,
        redactions: p.redactions,
      }));
      const blob = await extractPdfPagesAdvanced(file, configs, {
        pdfJsDoc: pdfDoc,
        maskStyle: privacySettings.maskStyle,
        flattenRedactedPages: privacySettings.flattenRedactedPages,
      });
      setResultBlob(blob);
      const url = URL.createObjectURL(blob);
      setResultUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return url;
      });
      onNotify('success', t.generatedSuccess);
    } catch (err) {
      console.error(err);
      onNotify('error', t.processError);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleDownload = () => {
    if (!resultUrl) return;
    const safeName = filename.trim().endsWith('.pdf')
      ? filename.trim()
      : `${filename.trim() || 'extracted'}.pdf`;
    const a = document.createElement('a');
    a.href = resultUrl;
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  return (
    <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
      <input
        ref={replaceInputRef}
        type="file"
        accept="application/pdf"
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.[0]) loadFile(e.target.files[0]);
          e.target.value = '';
        }}
      />

      {/* Main Canvas Stage */}
      <div
        {...getRootProps()}
        className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#F4F5F7] outline-none"
      >
        <input {...getInputProps()} />

        {/* Contextual Toolbar */}
        <div className="min-h-12 px-4 py-2 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              onClick={() => replaceInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
            >
              <FileUp size={14} />
              {file ? t.replacePdf : t.uploadPdf}
            </button>

            {pageItems.length > 0 && (
              <>
                <div className="w-px h-5 bg-slate-200 mx-1" />

                <div className="flex items-center bg-slate-100 p-0.5 rounded-lg">
                  {(
                    [
                      ['all', t.selectAll],
                      ['none', t.deselectAll],
                      ['invert', t.invertSelection],
                      ['odd', t.selectOdd],
                      ['even', t.selectEven],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      onClick={() => applyQuickSelect(key)}
                      className="px-2.5 py-1 rounded-md text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-white transition-colors whitespace-nowrap"
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="w-px h-5 bg-slate-200 mx-1" />

                <button
                  onClick={() => rotateSelected(-90)}
                  disabled={selectedItems.length === 0}
                  className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 text-slate-700 text-xs font-medium transition-colors"
                  title={t.rotateLeft}
                >
                  <RotateCcw size={13} />
                </button>
                <button
                  onClick={() => rotateSelected(90)}
                  disabled={selectedItems.length === 0}
                  className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 text-slate-700 text-xs font-medium transition-colors"
                  title={t.rotateRight}
                >
                  <RotateCw size={13} />
                </button>
                <button
                  onClick={resetOrderAndEdits}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 text-xs font-medium transition-colors whitespace-nowrap"
                >
                  <RefreshCw size={13} />
                  <span className="hidden md:inline">{t.resetOrder}</span>
                </button>

                <div className="w-px h-5 bg-slate-200 mx-1" />

                {/* Quick Privacy Auto-Scan Trigger in Toolbar */}
                {isScanningPrivacy ? (
                  <button
                    onClick={stopOngoingScan}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 text-xs font-semibold transition-colors whitespace-nowrap"
                  >
                    <Square size={11} className="fill-current" />
                    <span className="font-mono-num">
                      {scanProgress
                        ? t.privacyScanningProgress
                            .replace('{current}', String(scanProgress.current))
                            .replace('{total}', String(scanProgress.total))
                        : t.privacyCancelScan}
                    </span>
                  </button>
                ) : (
                  <button
                    onClick={handleScanPrivacy}
                    disabled={selectedItems.length === 0}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 disabled:opacity-40 text-blue-700 text-xs font-semibold transition-colors whitespace-nowrap"
                  >
                    <Shield size={13} />
                    <span>{t.privacyScanBtn}</span>
                  </button>
                )}
              </>
            )}
          </div>

          {pageItems.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="hidden xl:inline text-xs text-slate-400">
                {t.dragToReorderHint}
              </span>
              <div className="flex items-center bg-slate-100 p-0.5 rounded-lg">
                <button
                  onClick={() => setDensity('compact')}
                  className={cn(
                    'p-1.5 rounded-md transition-colors',
                    density === 'compact'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-500 hover:text-slate-800'
                  )}
                  title={t.viewCompact}
                >
                  <Grid3x3 size={14} />
                </button>
                <button
                  onClick={() => setDensity('standard')}
                  className={cn(
                    'p-1.5 rounded-md transition-colors',
                    density === 'standard'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-500 hover:text-slate-800'
                  )}
                  title={t.viewStandard}
                >
                  <LayoutGrid size={14} />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Visual PDF Page Grid */}
        <div className="flex-1 overflow-y-auto p-5 md:p-6">
          {!file ? (
            <div className="h-full min-h-[420px] flex items-center justify-center">
              <div
                className={cn(
                  'w-full max-w-xl rounded-xl border-2 border-dashed p-12 text-center transition-colors bg-white cursor-pointer flex flex-col items-center gap-4',
                  isDragActive
                    ? 'border-blue-500 bg-blue-50/40'
                    : 'border-slate-300 hover:border-blue-400'
                )}
              >
                <div className="w-14 h-14 rounded-xl bg-slate-100 flex items-center justify-center text-slate-600">
                  <FileText size={28} strokeWidth={1.6} />
                </div>
                <div className="space-y-1.5">
                  <h2 className="text-base font-semibold text-slate-900">{t.dropPdfHere}</h2>
                  <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
                    {t.dropPdfHint}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    replaceInputRef.current?.click();
                  }}
                  className="mt-1 px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors"
                >
                  {t.uploadPdf}
                </button>
              </div>
            </div>
          ) : loadingPdf ? (
            <div className="h-full flex flex-col items-center justify-center gap-2 text-slate-500">
              <Loader2 size={26} className="animate-spin text-blue-600" />
              <span className="text-xs font-medium">{t.loadingPages}</span>
            </div>
          ) : (
            <div
              className={cn('grid pb-10', density === 'compact' ? 'gap-3' : 'gap-4')}
              style={{
                gridTemplateColumns: `repeat(auto-fill, minmax(${
                  density === 'compact' ? 168 : 220
                }px, 1fr))`,
              }}
            >
              {pageItems.map((item, visualIdx) => {
                const isDragging = draggingUid === item.uid;
                const dropSide = dropTarget?.uid === item.uid ? dropTarget.side : null;
                const activeRedactionsCount = item.redactions.filter((r) => r.enabled).length;

                return (
                  <div
                    key={item.uid}
                    draggable
                    onDragStart={(e) => onDragStart(item.uid, e)}
                    onDragOver={(e) => onDragOver(item.uid, e)}
                    onDrop={(e) => onDrop(item.uid, e)}
                    onDragEnd={() => {
                      setDraggingUid(null);
                      setDropTarget(null);
                    }}
                    onClick={(e) => toggleItem(item.uid, e)}
                    className={cn(
                      'group relative flex flex-col rounded-xl bg-white border transition-all select-none cursor-grab active:cursor-grabbing',
                      item.selected
                        ? 'border-blue-600 ring-2 ring-blue-600/20 shadow-xs'
                        : 'border-slate-200/80 opacity-60 hover:opacity-90',
                      isDragging && 'opacity-30 scale-[0.97]'
                    )}
                  >
                    {dropSide === 'before' && (
                      <div className="absolute -left-2.5 inset-y-1 w-1 rounded-full bg-blue-600 z-20 pointer-events-none" />
                    )}
                    {dropSide === 'after' && (
                      <div className="absolute -right-2.5 inset-y-1 w-1 rounded-full bg-blue-600 z-20 pointer-events-none" />
                    )}

                    {/* Clean unboxed header metadata row (zero-pill discipline) */}
                    <div className="flex items-center justify-between gap-2 px-2.5 pt-2 pb-1.5">
                      <span
                        className={cn(
                          'w-5 h-5 rounded flex items-center justify-center border transition-colors shrink-0',
                          item.selected
                            ? 'bg-blue-600 border-blue-600 text-white'
                            : 'bg-white border-slate-300 text-transparent'
                        )}
                      >
                        <Check size={12} strokeWidth={3} />
                      </span>

                      <div className="flex items-center gap-1.5 text-[11px] font-mono-num text-slate-500 min-w-0 truncate">
                        {item.scanStatus === 'scanning' ? (
                          <Loader2 size={11} className="animate-spin text-blue-600 shrink-0" />
                        ) : activeRedactionsCount > 0 ? (
                          <span className="text-blue-700 font-semibold truncate">
                            {t.privacyFoundCount.replace('{count}', String(activeRedactionsCount))}
                          </span>
                        ) : null}
                        {activeRedactionsCount > 0 && (
                          <span aria-hidden="true" className="text-slate-300">
                            ·
                          </span>
                        )}
                        <span className="shrink-0">
                          {visualIdx + 1 !== item.pageNumber
                            ? `#${visualIdx + 1} (P${item.pageNumber})`
                            : `P${item.pageNumber}`}
                        </span>
                      </div>
                    </div>

                    {/* PDF Page Thumbnail with Live Redaction Preview */}
                    <div className="px-2.5 pb-2.5 flex-1 flex items-center justify-center relative">
                      <div className="w-full shadow-xs ring-1 ring-black/[0.08] bg-white overflow-hidden rounded-xs relative">
                        <PdfThumbnailCanvas
                          pdfDoc={pdfDoc}
                          pageNumber={item.pageNumber}
                          targetWidth={density === 'compact' ? 190 : 270}
                          extraRotation={item.rotationDelta}
                          redactions={item.redactions}
                          maskStyle={privacySettings.maskStyle}
                          aspectRatio={
                            item.rotationDelta % 180 === 90
                              ? 1 / item.aspectRatio
                              : item.aspectRatio
                          }
                        />

                        {/* Hover Actions */}
                        <div className="absolute inset-x-1.5 bottom-1.5 flex items-center justify-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity bg-slate-900/85 backdrop-blur-xs rounded-lg p-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingUid(item.uid);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded text-white/95 hover:text-white hover:bg-white/15 transition-colors text-[11px] font-medium whitespace-nowrap"
                            title={t.privacyEditPage}
                          >
                            <Shield size={12} />
                            <span>{t.privacyEditPage}</span>
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              rotateSingle(item.uid, 90);
                            }}
                            className="p-1.5 rounded text-white/90 hover:text-white hover:bg-white/15 transition-colors"
                            title={t.rotateRight}
                          >
                            <RotateCw size={13} />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              duplicateSingle(item.uid);
                            }}
                            className="p-1.5 rounded text-white/90 hover:text-white hover:bg-white/15 transition-colors"
                            title={t.duplicate}
                          >
                            <Copy size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right Inspector */}
      <aside className="w-full lg:w-[340px] xl:w-[360px] bg-white border-t lg:border-t-0 lg:border-l border-slate-200 flex flex-col shrink-0 overflow-y-auto">
        <div className="divide-y divide-slate-100 flex-1">
          {/* Header Info */}
          <div className="px-5 py-4 space-y-1">
            <h3 className="text-sm font-semibold text-slate-900">{t.extractTitle}</h3>
            {file && (
              <p className="text-xs text-slate-500 font-mono-num truncate">
                {file.name} · {sourceMeta.length} {t.pagesUnit} · {formatBytes(file.size)}
              </p>
            )}
          </div>

          {/* Privacy Protection & Auto-Redaction Section */}
          <div className="px-5 py-4 space-y-3.5">
            <button
              type="button"
              onClick={() => setPrivacySectionOpen((o) => !o)}
              className="w-full flex items-center justify-between text-left"
            >
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                <Shield size={14} className="text-blue-600" />
                {t.privacyTitle}
              </span>
              <span className="flex items-center gap-1.5 text-[11px] font-mono-num text-slate-500">
                {privacyStats.totalActive > 0 && (
                  <span className="text-blue-700 font-semibold">
                    {privacyStats.totalActive}
                  </span>
                )}
                {privacySectionOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </span>
            </button>

            {privacySectionOpen && (
              <div className="space-y-3.5 pt-0.5">
                {/* Detection Engine Mode */}
                <div className="space-y-1.5">
                  <div className="grid grid-cols-2 gap-1 bg-slate-100 p-0.5 rounded-lg">
                    <button
                      type="button"
                      onClick={() =>
                        setPrivacySettings((p) => ({ ...p, engineMode: 'hybrid' }))
                      }
                      className={cn(
                        'py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap',
                        privacySettings.engineMode === 'hybrid'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      )}
                    >
                      {t.privacyEngineHybrid}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPrivacySettings((p) => ({ ...p, engineMode: 'localOnly' }))
                      }
                      className={cn(
                        'py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap',
                        privacySettings.engineMode === 'localOnly'
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      )}
                    >
                      {t.privacyEngineLocal}
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    {privacySettings.engineMode === 'hybrid'
                      ? t.privacyEngineHybridHint
                      : t.privacyEngineLocalHint}
                  </p>
                </div>

                {/* Built-in Privacy Categories */}
                <div className="grid grid-cols-2 gap-x-2.5 gap-y-2">
                  {ALL_PRIVACY_CATEGORIES.map((cat) => {
                    const checked = privacySettings.categories[cat];
                    const hitCount = privacyStats.byCategory[cat];
                    const disabledByLocal =
                      cat === 'signature' && privacySettings.engineMode === 'localOnly';
                    return (
                      <label
                        key={cat}
                        className={cn(
                          'flex items-center justify-between gap-1.5 text-xs cursor-pointer select-none',
                          disabledByLocal ? 'opacity-45' : 'text-slate-700'
                        )}
                      >
                        <span className="flex items-center gap-1.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={disabledByLocal}
                            onChange={() => handleToggleCategory(cat)}
                            className="w-3.5 h-3.5 accent-blue-600 rounded shrink-0"
                          />
                          <span className="truncate">{getCategoryLabel(t, cat)}</span>
                        </span>
                        {hitCount > 0 && (
                          <span className="text-[11px] font-mono-num text-blue-600 font-medium shrink-0">
                            {hitCount}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>

                {/* Custom Sensitive Keywords Input */}
                {privacySettings.categories.custom && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={privacySettings.customKeywordsText}
                      disabled={!file}
                      onChange={(e) =>
                        setPrivacySettings((p) => ({
                          ...p,
                          customKeywordsText: e.target.value,
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleApplyCustomKeywords();
                      }}
                      placeholder={t.privacyCustomPlaceholder}
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-blue-600 disabled:bg-slate-50"
                    />
                    <button
                      type="button"
                      disabled={!file || customKeywords.length === 0}
                      onClick={handleApplyCustomKeywords}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 text-xs font-medium text-slate-700 whitespace-nowrap shrink-0"
                    >
                      {t.privacyCustomApply}
                    </button>
                  </div>
                )}

                {/* Primary Scan CTA + Progress Bar */}
                <div className="space-y-2">
                  {isScanningPrivacy ? (
                    <div className="space-y-1.5">
                      <button
                        type="button"
                        onClick={stopOngoingScan}
                        className="w-full py-2 px-3 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
                      >
                        <Loader2 size={13} className="animate-spin" />
                        <span className="font-mono-num">
                          {scanProgress
                            ? t.privacyScanningProgress
                                .replace('{current}', String(scanProgress.current))
                                .replace('{total}', String(scanProgress.total))
                            : t.privacyCancelScan}
                        </span>
                        <span className="text-red-500">· {t.privacyCancelScan}</span>
                      </button>
                      {scanProgress && scanProgress.total > 0 && (
                        <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                          <div
                            className="h-full bg-blue-600 transition-all duration-200"
                            style={{
                              width: `${Math.round(
                                (scanProgress.current / scanProgress.total) * 100
                              )}%`,
                            }}
                          />
                        </div>
                      )}
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={handleScanPrivacy}
                      disabled={!file || selectedItems.length === 0}
                      className="w-full py-2 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors"
                    >
                      <ScanSearch size={14} />
                      <span>{t.privacyScanBtn}</span>
                    </button>
                  )}

                  {aiWarningNote && (
                    <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-800 leading-relaxed flex items-start gap-2">
                      <ShieldAlert size={14} className="text-amber-600 shrink-0 mt-0.5" />
                      <span>{aiWarningNote}</span>
                    </div>
                  )}
                </div>

                {/* Mask Style Selector */}
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 block">
                    {t.privacyStyleLabel}
                  </span>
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
                        onClick={() => {
                          clearResult();
                          setPrivacySettings((p) => ({ ...p, maskStyle: key }));
                        }}
                        className={cn(
                          'py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap',
                          privacySettings.maskStyle === key
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Irreversible Flatten Security Toggle */}
                <div className="space-y-1">
                  <label className="flex items-center justify-between gap-2 cursor-pointer">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-800">
                      {privacySettings.flattenRedactedPages ? (
                        <ShieldCheck size={14} className="text-emerald-600 shrink-0" />
                      ) : (
                        <ShieldAlert size={14} className="text-amber-600 shrink-0" />
                      )}
                      {t.privacyFlattenLabel}
                    </span>
                    <input
                      type="checkbox"
                      checked={privacySettings.flattenRedactedPages}
                      onChange={(e) => {
                        clearResult();
                        setPrivacySettings((p) => ({
                          ...p,
                          flattenRedactedPages: e.target.checked,
                        }));
                      }}
                      className="w-4 h-4 accent-blue-600 rounded shrink-0"
                    />
                  </label>
                  <p
                    className={cn(
                      'text-[11px] leading-relaxed',
                      privacySettings.flattenRedactedPages ? 'text-emerald-700' : 'text-amber-700'
                    )}
                  >
                    {privacySettings.flattenRedactedPages
                      ? t.privacyFlattenDescSafe
                      : t.privacyFlattenDescWarn}
                  </p>
                </div>

                {/* Detection Summary & Page Quick Jump */}
                {privacyStats.totalAll > 0 ? (
                  <div className="pt-2 border-t border-slate-100 space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-mono-num text-slate-700 font-medium">
                        {t.privacyActiveSummary
                          .replace('{active}', String(privacyStats.totalActive))
                          .replace('{total}', String(privacyStats.totalAll))}
                      </span>
                      <button
                        type="button"
                        onClick={handleClearAllRedactions}
                        className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-red-600 font-medium transition-colors"
                      >
                        <Trash2 size={12} />
                        {t.privacyClearAll}
                      </button>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {privacyStats.pagesWithHits.map((entry) => (
                        <button
                          key={entry.uid}
                          type="button"
                          onClick={() => setEditingUid(entry.uid)}
                          className="px-2 py-1 rounded-md border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:border-blue-300 text-[11px] font-mono-num text-slate-700 hover:text-blue-700 transition-colors"
                        >
                          P{entry.pageNumber} ({entry.activeCount})
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  file && (
                    <p className="text-[11px] text-slate-400 leading-relaxed pt-1">
                      {t.privacyNoHits}
                    </p>
                  )
                )}
              </div>
            )}
          </div>

          {/* Page Range Expression */}
          <div className="px-5 py-4 space-y-3">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-slate-700">{t.pageRangeLabel}</label>
              <span className="text-xs font-mono-num text-blue-600 font-medium">
                {selectedItems.length} / {pageItems.length} {t.pagesUnit}
              </span>
            </div>
            <input
              type="text"
              value={rangeInput}
              disabled={!file}
              onChange={(e) => handleRangeInputChange(e.target.value)}
              placeholder={t.pageRangePlaceholder}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 text-xs font-mono-num text-slate-800 placeholder:font-sans placeholder:text-slate-400 focus:outline-none focus:border-blue-600 disabled:bg-slate-50"
            />
            <p className="text-[11px] text-slate-500 leading-relaxed">
              {t.dragToReorderHint}
            </p>
          </div>

          {/* Output Options */}
          <div className="px-5 py-4 space-y-4">
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-xs font-medium text-slate-700">{t.keepCustomOrder}</span>
              <input
                type="checkbox"
                checked={keepCustomOrder}
                onChange={(e) => {
                  setKeepCustomOrder(e.target.checked);
                  clearResult();
                }}
                className="w-4 h-4 accent-blue-600 rounded"
              />
            </label>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-700 block">
                {t.outputFilename}
              </label>
              <input
                type="text"
                value={filename}
                onChange={(e) => setFilename(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 text-xs font-medium text-slate-800 focus:outline-none focus:border-blue-600"
              />
            </div>
          </div>
        </div>

        {/* Sticky Export CTA */}
        <div className="sticky bottom-0 p-4 border-t border-slate-200 bg-slate-50/95 backdrop-blur-xs space-y-2.5 shrink-0">
          {privacyStats.selectedActive > 0 && (
            <div className="flex items-center justify-center gap-1.5 text-[11px] text-emerald-700 font-medium">
              <ShieldCheck size={13} className="shrink-0" />
              <span className="font-mono-num">
                {t.privacyExportRedactedNote.replace(
                  '{count}',
                  String(privacyStats.selectedActive)
                )}
              </span>
            </div>
          )}

          <button
            onClick={handleExtract}
            disabled={!file || selectedItems.length === 0 || isProcessing}
            className="w-full py-2.5 px-4 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-400 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
          >
            {isProcessing ? (
              <>
                <Loader2 size={16} className="animate-spin" />
                {t.processing}
              </>
            ) : (
              <>
                {t.extractAction} ({selectedItems.length})
              </>
            )}
          </button>

          {resultBlob && resultUrl && (
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => setShowResultModal(true)}
                className="py-2 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors"
              >
                <Eye size={14} />
                {t.previewResult}
              </button>
              <button
                onClick={handleDownload}
                className="py-2 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors"
              >
                <Download size={14} />
                {t.downloadPdf}
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* Single Page Interactive Privacy Review & Redaction Modal */}
      {editingItem && pdfDoc && (
        <PdfPrivacyEditorModal
          t={t}
          pdfDoc={pdfDoc}
          pageNumber={editingItem.pageNumber}
          rotationDelta={editingItem.rotationDelta}
          redactions={editingItem.redactions}
          maskStyle={privacySettings.maskStyle}
          isScanningPage={scanningPageUid === editingItem.uid}
          onChangeMaskStyle={(style) => {
            clearResult();
            setPrivacySettings((p) => ({ ...p, maskStyle: style }));
          }}
          onUpdateRedactions={(next) => handleUpdatePageRedactions(editingItem.uid, next)}
          onRotatePage={() => rotateSingle(editingItem.uid, 90)}
          onRescanPage={() => handleRescanSinglePage(editingItem.uid)}
          onClose={() => setEditingUid(null)}
        />
      )}

      {/* Result Preview Modal */}
      {showResultModal && resultBlob && (
        <PdfResultModal
          blob={resultBlob}
          filename={filename.endsWith('.pdf') ? filename : `${filename}.pdf`}
          onClose={() => setShowResultModal(false)}
          onDownload={handleDownload}
          t={t}
        />
      )}
    </div>
  );
}
