/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState, useDeferredValue, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { BudgetRequest, RequestStatus, UsageReportItem, UserProfile } from '../types';
import { useBackHandler } from '../hooks/useBackHandler';
import { fetchAllNonBbmUsageItems, SPREADSHEET_ID } from '../lib/googleApi';
import {
  NonBbmPersistedDetail,
  classifyNonBbmVerifiedStatus,
  parseNonBbmDetail,
  parseNonBbmSummaryFromBbmVerified,
} from '../lib/nonBbmReceiptVerificationLogic';
import {
  verifyNonBbmReceiptOnServer,
  VerifyNonBbmReceiptClientResult,
} from '../lib/nonBbmReceiptVerifier';
import {
  X,
  Search,
  Receipt,
  CheckCircle2,
  AlertTriangle,
  Clock,
  RefreshCw,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  UploadCloud,
  PenTool,
  FlaskConical,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';

interface AdminNonBbmVerificationModalProps {
  isOpen: boolean;
  onClose: () => void;
  profiles: UserProfile[];
  requests: BudgetRequest[];
  usageItems: UsageReportItem[];
  spreadsheetId?: string;
  googleToken?: string;
  onUpdateNonBbmVerified?: (
    item: UsageReportItem,
    nextVerified: string,
    nextDetail: string,
    alreadyPersistedOnServer?: boolean
  ) => Promise<void>;
  onPreviewDocument?: (doc: { url: string; fileId?: string; title: string }) => void;
}

type NonBbmFilterTab = 'MISMATCH' | 'UNCHECKED' | 'MATCHED' | 'ALL';

const DATE_FMT_ID = new Intl.DateTimeFormat('id-ID', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const IDR_FMT = new Intl.NumberFormat('id-ID', {
  style: 'currency',
  currency: 'IDR',
  maximumFractionDigits: 0,
});

function formatIDR(val: number): string {
  return IDR_FMT.format(Number.isFinite(val) ? val : 0);
}

function formatDisplayDate(tanggal?: string): string {
  if (!tanggal) return '-';
  const iso = String(tanggal).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const dt = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    if (!Number.isNaN(dt.getTime())) {
      return DATE_FMT_ID.format(dt);
    }
  }
  return tanggal;
}

function tryParseMs(raw?: string): number {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (!s) return 0;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (iso) {
    return new Date(
      Number(iso[1]),
      Number(iso[2]) - 1,
      Number(iso[3]),
      Number(iso[4] || 0),
      Number(iso[5] || 0),
      Number(iso[6] || 0)
    ).getTime();
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function isBbmDurenSawitOrAdjustment(req?: BudgetRequest, item?: UsageReportItem): boolean {
  const reqId = String(req?.id || item?.requestId || '').trim().toUpperCase();
  const siteId = String(req?.siteId || '').trim().toUpperCase();
  const ket = `${req?.keterangan || ''} ${item?.keterangan || ''}`.toUpperCase();
  if (siteId === 'ADJUSTMENT') return true;
  if (
    reqId.startsWith('BBMDS') ||
    reqId.startsWith('BBM_DURENSAWIT') ||
    reqId.startsWith('TFDS') ||
    siteId === 'OPT-DUREN SAWIT' ||
    siteId === 'BBM DUREN SAWIT' ||
    ket.includes('DUREN SAWIT')
  ) {
    return true;
  }
  return false;
}

function getEffectiveNonBbmStatus(item: UsageReportItem): string {
  return String(item.bbmVerified || item.nonBbmVerified || '').trim();
}

function classifyNonBbmStatus(item: UsageReportItem): 'MATCHED' | 'MISMATCH' | 'UNCHECKED' {
  return classifyNonBbmVerifiedStatus(getEffectiveNonBbmStatus(item));
}

export const AdminNonBbmVerificationModal: React.FC<AdminNonBbmVerificationModalProps> = ({
  isOpen,
  onClose,
  profiles,
  requests,
  usageItems,
  spreadsheetId,
  googleToken,
  onUpdateNonBbmVerified,
  onPreviewDocument,
}) => {
  useBackHandler(isOpen, onClose, 'admin_non_bbm_verification_modal');

  const [activeTab, setActiveTab] = useState<NonBbmFilterTab>('ALL');
  const [scopeMode, setScopeMode] = useState<'ACTIVE' | 'ALL_UID'>('ACTIVE');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearch = useDeferredValue(searchQuery);

  const [serverItems, setServerItems] = useState<UsageReportItem[]>([]);
  const [isLoadingServer, setIsLoadingServer] = useState(false);
  const [localOverrides, setLocalOverrides] = useState<
    Record<string, { nonBbmVerified: string; nonBbmDetail: string }>
  >({});
  const [checkingItemIds, setCheckingItemIds] = useState<Record<string, boolean>>({});
  const [isBatchChecking, setIsBatchChecking] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [toastMsg, setToastMsg] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Standalone Quick Photo Lab (Test any receipt photo live without writing to Sheet)
  const [isLabOpen, setIsLabOpen] = useState(false);
  const [labFile, setLabFile] = useState<File | null>(null);
  const [labPreviewUrl, setLabPreviewUrl] = useState<string | null>(null);
  const [labNominalInput, setLabNominalInput] = useState('');
  const [labLoading, setLabLoading] = useState(false);
  const [labResult, setLabResult] = useState<VerifyNonBbmReceiptClientResult | null>(null);
  const labFileInputRef = useRef<HTMLInputElement>(null);

  const loadServerItems = useCallback(
    async (forceRefresh = false) => {
      setIsLoadingServer(true);
      try {
        const fetched = await fetchAllNonBbmUsageItems(spreadsheetId || SPREADSHEET_ID, forceRefresh);
        if (Array.isArray(fetched) && fetched.length > 0) {
          setServerItems(fetched);
        }
      } catch (err) {
        console.warn('[AdminNonBbmVerificationModal] Failed to load Non-BBM items:', err);
      } finally {
        setIsLoadingServer(false);
      }
    },
    [spreadsheetId]
  );

  useEffect(() => {
    if (isOpen) {
      void loadServerItems(false);
    }
  }, [isOpen, loadServerItems]);

  useEffect(() => {
    return () => {
      if (labPreviewUrl) {
        URL.revokeObjectURL(labPreviewUrl);
      }
    };
  }, [labPreviewUrl]);

  const requestMap = useMemo(() => {
    const map = new Map<string, BudgetRequest>();
    for (const r of requests || []) {
      if (r?.id) map.set(r.id.trim().toUpperCase(), r);
    }
    return map;
  }, [requests]);

  const profileMap = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const p of profiles || []) {
      if (p?.email) map.set(p.email.trim().toLowerCase(), p);
    }
    return map;
  }, [profiles]);

  // Merge prop usageItems + on-demand serverItems, deduplicate by uppercase ItemUID, apply optimistic overrides
  const allNonBbmItems = useMemo(() => {
    const byId = new Map<string, UsageReportItem>();
    for (const item of serverItems) {
      if (!item?.id || item.isBBM) continue;
      byId.set(item.id.trim().toUpperCase(), item);
    }
    for (const item of usageItems || []) {
      if (!item?.id || item.isBBM) continue;
      const key = item.id.trim().toUpperCase();
      const existing = byId.get(key);
      if (existing) {
        const mergedStatus =
          item.bbmVerified ||
          item.nonBbmVerified ||
          existing.bbmVerified ||
          existing.nonBbmVerified ||
          '';
        byId.set(key, {
          ...existing,
          ...item,
          bbmVerified: mergedStatus,
          nonBbmVerified: mergedStatus,
          nonBbmDetail: item.nonBbmDetail || existing.nonBbmDetail || '',
        });
      } else {
        byId.set(key, item);
      }
    }

    const result: UsageReportItem[] = [];
    for (const [key, item] of byId.entries()) {
      const req = requestMap.get((item.requestId || '').trim().toUpperCase());
      if (req?.status === RequestStatus.CANCELLED) continue;
      if (isBbmDurenSawitOrAdjustment(req, item)) continue;
      if (!item.buktiUrl && !item.buktiFileId) continue;

      if (scopeMode === 'ACTIVE' && req?.status === RequestStatus.CLOSED) {
        continue;
      }

      const ov = localOverrides[key];
      result.push(
        ov
          ? {
              ...item,
              bbmVerified: ov.nonBbmVerified,
              nonBbmVerified: ov.nonBbmVerified,
              nonBbmDetail: ov.nonBbmDetail,
            }
          : item
      );
    }

    result.sort((a, b) => {
      const tB = tryParseMs(b.updatedAt) || tryParseMs(b.timestamp) || tryParseMs(b.tanggalPenggunaan);
      const tA = tryParseMs(a.updatedAt) || tryParseMs(a.timestamp) || tryParseMs(a.tanggalPenggunaan);
      return tB - tA;
    });

    return result;
  }, [serverItems, usageItems, requestMap, scopeMode, localOverrides]);

  const counts = useMemo(() => {
    let mismatch = 0;
    let unchecked = 0;
    let matched = 0;
    for (const item of allNonBbmItems) {
      const cat = classifyNonBbmStatus(item);
      if (cat === 'MISMATCH') mismatch++;
      else if (cat === 'UNCHECKED') unchecked++;
      else matched++;
    }
    return { mismatch, unchecked, matched, total: allNonBbmItems.length };
  }, [allNonBbmItems]);

  const filteredItems = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return allNonBbmItems.filter((item) => {
      const cat = classifyNonBbmStatus(item);
      if (activeTab === 'MISMATCH' && cat !== 'MISMATCH') return false;
      if (activeTab === 'UNCHECKED' && cat !== 'UNCHECKED') return false;
      if (activeTab === 'MATCHED' && cat !== 'MATCHED') return false;

      if (!q) return true;
      const req = requestMap.get((item.requestId || '').trim().toUpperCase());
      const prof = req?.userEmail ? profileMap.get(req.userEmail.trim().toLowerCase()) : undefined;
      const haystack = [
        item.requestId,
        item.id,
        item.keterangan,
        item.tanggalPenggunaan,
        String(item.nominal),
        getEffectiveNonBbmStatus(item),
        req?.siteId || '',
        req?.userEmail || '',
        prof?.nama || '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [allNonBbmItems, activeTab, deferredSearch, requestMap, profileMap]);

  const handleCheckSingleItem = async (item: UsageReportItem) => {
    const key = item.id.trim().toUpperCase();
    setCheckingItemIds((prev) => ({ ...prev, [key]: true }));
    setToastMsg(null);
    try {
      const res = await verifyNonBbmReceiptOnServer(
        {
          itemId: item.id,
          spreadsheetId: spreadsheetId || SPREADSHEET_ID,
          fileId: item.buktiFileId || undefined,
          imageUrl: item.buktiUrl || undefined,
          googleAccessToken: googleToken || undefined,
          nominalInput: Number(item.nominal) || 0,
          tanggalInput: item.tanggalPenggunaan || '',
          keteranganInput: item.keterangan || '',
          persistToSheet: true,
        },
        { timeoutMs: 55000 }
      );

      if (!res.success || !res.nonBbmVerified) {
        setToastMsg({
          type: 'error',
          text: res.reason || 'AI tidak dapat memeriksa nota ini saat ini.',
        });
        return;
      }

      const detailStr = res.nonBbmDetail || '';
      setLocalOverrides((prev) => ({
        ...prev,
        [key]: { nonBbmVerified: res.nonBbmVerified, nonBbmDetail: detailStr },
      }));
      setServerItems((prev) =>
        prev.map((it) =>
          it.id.trim().toUpperCase() === key
            ? { ...it, bbmVerified: res.nonBbmVerified, nonBbmVerified: res.nonBbmVerified, nonBbmDetail: detailStr }
            : it
        )
      );
      await onUpdateNonBbmVerified?.(
        item,
        res.nonBbmVerified,
        detailStr,
        Boolean(res.persistedToSheet)
      );

      const totalNota = res.evaluation?.totalNota ?? 0;
      setToastMsg({
        type: res.evaluation?.isMatched ? 'success' : 'info',
        text: `${item.requestId}: ${res.nonBbmVerified} (Total Nota ${formatIDR(totalNota)} vs Input ${formatIDR(item.nominal)})${res.escalated ? ' • Eskalasi Flash' : ' • Flash-Lite'}.`,
      });
    } catch (err: any) {
      setToastMsg({
        type: 'error',
        text: err?.message || 'Gagal menjalankan pengecekan AI Non-BBM.',
      });
    } finally {
      setCheckingItemIds((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const handleManualVerifyItem = async (item: UsageReportItem) => {
    const key = item.id.trim().toUpperCase();
    setCheckingItemIds((prev) => ({ ...prev, [key]: true }));
    setToastMsg(null);
    try {
      const nextStatus = 'Manual Verified';
      const existingDetail = item.nonBbmDetail || '';
      await onUpdateNonBbmVerified?.(item, nextStatus, existingDetail, false);
      setLocalOverrides((prev) => ({
        ...prev,
        [key]: { nonBbmVerified: nextStatus, nonBbmDetail: existingDetail },
      }));
      setServerItems((prev) =>
        prev.map((it) =>
          it.id.trim().toUpperCase() === key
            ? { ...it, bbmVerified: nextStatus, nonBbmVerified: nextStatus }
            : it
        )
      );
      setToastMsg({
        type: 'success',
        text: `${item.requestId} (${formatDisplayDate(item.tanggalPenggunaan)}) ditandai Manual Verified pada kolom BBMVerified.`,
      });
    } catch (err: any) {
      setToastMsg({
        type: 'error',
        text: err?.message || 'Gagal menyimpan verifikasi manual.',
      });
    } finally {
      setCheckingItemIds((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const handleBatchCheckUnchecked = async () => {
    const targets = allNonBbmItems
      .filter((it) => classifyNonBbmStatus(it) === 'UNCHECKED')
      .slice(0, 5);
    if (targets.length === 0) {
      setToastMsg({ type: 'info', text: 'Tidak ada nota Non-BBM yang belum dicek.' });
      return;
    }

    setIsBatchChecking(true);
    setBatchProgress({ done: 0, total: targets.length });
    setToastMsg(null);
    let successCount = 0;

    try {
      for (let i = 0; i < targets.length; i++) {
        const item = targets[i];
        await handleCheckSingleItem(item);
        successCount++;
        setBatchProgress({ done: i + 1, total: targets.length });
        if (i < targets.length - 1) {
          await new Promise((r) => setTimeout(r, 900));
        }
      }
      setToastMsg({
        type: 'success',
        text: `Selesai mengecek ${successCount} nota Non-BBM secara bertahap.`,
      });
    } finally {
      setIsBatchChecking(false);
      setBatchProgress(null);
    }
  };

  const handleLabFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (labPreviewUrl) URL.revokeObjectURL(labPreviewUrl);
    setLabFile(file);
    setLabPreviewUrl(URL.createObjectURL(file));
    setLabResult(null);
  };

  const handleRunLabTest = async () => {
    if (!labFile) return;
    setLabLoading(true);
    setLabResult(null);
    try {
      const parsedNom = Number(labNominalInput.replace(/[^0-9]/g, '')) || 0;
      const res = await verifyNonBbmReceiptOnServer(
        {
          file: labFile,
          nominalInput: parsedNom,
          persistToSheet: false,
        },
        { timeoutMs: 55000 }
      );
      setLabResult(res);
    } finally {
      setLabLoading(false);
    }
  };

  if (!isOpen) return null;

  return createPortal(
    <div className="fixed inset-0 z-[100] bg-slate-900/65 backdrop-blur-sm flex items-center justify-center p-2.5 sm:p-4 animate-in fade-in duration-150">
      <div className="bg-white rounded-3xl w-full max-w-4xl max-h-[92vh] shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
        {/* Header */}
        <div className="bg-gradient-to-r from-indigo-900 via-slate-900 to-slate-800 text-white px-5 py-4 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/25 border border-indigo-400/40 flex items-center justify-center shrink-0">
              <Receipt className="w-5 h-5 text-indigo-200" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-display font-bold text-sm sm:text-base text-white">
                  Verifikasi Nota Non-BBM (AI)
                </h3>
                <span className="text-[9px] font-bold bg-indigo-500/30 text-indigo-100 border border-indigo-400/40 px-2 py-0.5 rounded-md uppercase tracking-wider">
                  Khusus Administrator
                </span>
              </div>
              <p className="text-[11px] text-slate-300 mt-0.5">
                Hemat Kuota: <span className="font-semibold text-white">Flash-Lite</span> (utama) &rarr; eskalasi{' '}
                <span className="font-semibold text-amber-200">Flash</span> hanya saat nominal selisih. Hasil disimpan di kolom <span className="font-mono text-indigo-200">BBMVerified</span>.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void loadServerItems(true)}
              disabled={isLoadingServer}
              className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors cursor-pointer disabled:opacity-50"
              title="Muat ulang data dari server"
            >
              <RefreshCw className={`w-4 h-4 ${isLoadingServer ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors cursor-pointer"
              title="Tutup"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Collapsible Quick Lab Tester */}
        <div className="bg-indigo-50/70 border-b border-indigo-100 px-4 py-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setIsLabOpen((v) => !v)}
            className="w-full flex items-center justify-between text-left cursor-pointer"
          >
            <div className="flex items-center gap-2">
              <FlaskConical className="w-4 h-4 text-indigo-600" />
              <span className="text-xs font-bold text-indigo-900">
                Uji Foto Nota Cepat (Simulasi tanpa menyimpan ke Sheet)
              </span>
            </div>
            {isLabOpen ? (
              <ChevronUp className="w-4 h-4 text-indigo-600" />
            ) : (
              <ChevronDown className="w-4 h-4 text-indigo-600" />
            )}
          </button>

          {isLabOpen && (
            <div className="mt-3 bg-white rounded-2xl border border-indigo-200 p-3.5 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                <div className="sm:col-span-5">
                  <label className="block text-[10px] font-bold text-slate-600 uppercase mb-1">
                    Pilih Foto Nota (1 bon / campuran banyak bon)
                  </label>
                  <input
                    ref={labFileInputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleLabFileSelect}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => labFileInputRef.current?.click()}
                    className="w-full px-3 py-2 rounded-xl border border-dashed border-indigo-300 bg-indigo-50/40 hover:bg-indigo-50 text-xs font-semibold text-indigo-700 flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <UploadCloud className="w-4 h-4" />
                    <span className="truncate">{labFile ? labFile.name : 'Pilih Foto Nota...'}</span>
                  </button>
                </div>

                <div className="sm:col-span-4">
                  <label className="block text-[10px] font-bold text-slate-600 uppercase mb-1">
                    Nominal Input Pembanding (Opsional)
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={labNominalInput}
                    onChange={(e) => setLabNominalInput(e.target.value.replace(/[^0-9]/g, ''))}
                    placeholder="Contoh: 30000"
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-800 focus:outline-none focus:border-indigo-400"
                  />
                </div>

                <div className="sm:col-span-3">
                  <button
                    type="button"
                    onClick={handleRunLabTest}
                    disabled={!labFile || labLoading}
                    className="w-full py-2 px-3 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-300 text-white font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  >
                    {labLoading ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Menganalisa...</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>Analisa Foto</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {labResult && (
                <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 space-y-2">
                  {!labResult.success ? (
                    <div className="text-xs text-rose-700 font-semibold">
                      {labResult.reason || 'Gagal menganalisa foto nota.'}
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                              labResult.evaluation?.isMatched
                                ? 'bg-emerald-100 text-emerald-800'
                                : 'bg-rose-100 text-rose-800'
                            }`}
                          >
                            {labResult.nonBbmVerified}
                          </span>
                          <span className="text-xs font-extrabold text-slate-900 tabular-nums">
                            Total Nota: {formatIDR(labResult.evaluation?.totalNota || 0)}
                          </span>
                          {(labResult.evaluation?.nominalInput || 0) > 0 && (
                            <span className="text-[11px] text-slate-600 tabular-nums">
                              vs Input: {formatIDR(labResult.evaluation?.nominalInput || 0)}
                              {labResult.evaluation?.selisih !== 0 && (
                                <span className="ml-1 font-bold text-rose-600">
                                  (Selisih {formatIDR(Math.abs(labResult.evaluation?.selisih || 0))})
                                </span>
                              )}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-[10px] font-semibold">
                          <span
                            className={`px-2 py-0.5 rounded ${
                              labResult.escalated
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-slate-200 text-slate-700'
                            }`}
                          >
                            {labResult.escalated ? 'Eskalasi Flash' : 'Flash-Lite'}
                          </span>
                          <span className="text-slate-500">
                            Keyakinan {labResult.extracted?.confidence ?? 0}%
                          </span>
                        </div>
                      </div>

                      {labResult.evaluation && labResult.evaluation.items.length > 0 && (
                        <div className="space-y-1 pt-1 border-t border-slate-200">
                          {labResult.evaluation.items.map((sub, idx) => (
                            <div
                              key={idx}
                              className="flex items-center justify-between gap-2 text-[11px] bg-white px-2.5 py-1.5 rounded-lg border border-slate-100"
                            >
                              <div className="min-w-0">
                                <span className="font-bold text-slate-800">
                                  {idx + 1}. {sub.jenis}
                                </span>
                                {sub.isHandwritten && (
                                  <span className="ml-1.5 inline-flex items-center gap-0.5 text-[9px] font-bold bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded">
                                    <PenTool className="w-2.5 h-2.5" /> Tulis Tangan
                                  </span>
                                )}
                                {sub.tanggal && (
                                  <span className="ml-1.5 text-[10px] text-slate-400">
                                    ({formatDisplayDate(sub.tanggal)})
                                  </span>
                                )}
                                {sub.catatan && (
                                  <p className="text-[10px] text-slate-500 truncate">{sub.catatan}</p>
                                )}
                              </div>
                              <span className="font-bold text-slate-900 tabular-nums shrink-0">
                                {formatIDR(sub.nominal)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Toolbar: Tabs, Scope, Search, Safe Batch Button */}
        <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/70 space-y-2.5 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              {[
                { key: 'ALL' as const, label: 'Semua', count: counts.total },
                { key: 'MISMATCH' as const, label: 'Selisih / Gagal', count: counts.mismatch },
                { key: 'UNCHECKED' as const, label: 'Belum Dicek', count: counts.unchecked },
                { key: 'MATCHED' as const, label: 'Sesuai', count: counts.matched },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setActiveTab(t.key)}
                  className={`px-2.5 py-1.5 rounded-xl text-[11px] font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                    activeTab === t.key
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'bg-white text-slate-600 border border-slate-200 hover:border-indigo-300'
                  }`}
                >
                  <span>{t.label}</span>
                  <span
                    className={`px-1.5 py-0.2 rounded-md text-[10px] tabular-nums ${
                      activeTab === t.key
                        ? 'bg-white/20 text-white'
                        : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {t.count}
                  </span>
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-xl bg-white border border-slate-200 p-0.5 text-[10px] font-bold">
                <button
                  type="button"
                  onClick={() => setScopeMode('ACTIVE')}
                  className={`px-2.5 py-1 rounded-lg cursor-pointer transition-colors ${
                    scopeMode === 'ACTIVE'
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  UID Aktif
                </button>
                <button
                  type="button"
                  onClick={() => setScopeMode('ALL_UID')}
                  className={`px-2.5 py-1 rounded-lg cursor-pointer transition-colors ${
                    scopeMode === 'ALL_UID'
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Semua UID
                </button>
              </div>

              <button
                type="button"
                onClick={handleBatchCheckUnchecked}
                disabled={isBatchChecking || counts.unchecked === 0}
                className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-300 text-white text-[11px] font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                title="Cek maksimal 5 nota yang belum diperiksa AI secara berurutan agar kuota aman"
              >
                {isBatchChecking ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>
                      {batchProgress ? `${batchProgress.done}/${batchProgress.total}` : 'Mengecek...'}
                    </span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Cek AI (5 Teratas)</span>
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Cari UID, nama pemohon, keterangan, nominal, atau status..."
              className="w-full pl-8 pr-3 py-2 bg-white border border-slate-200 rounded-xl text-xs text-slate-800 focus:outline-none focus:border-indigo-400"
            />
          </div>

          {toastMsg && (
            <div
              className={`px-3 py-2 rounded-xl text-xs font-semibold flex items-center justify-between gap-2 ${
                toastMsg.type === 'success'
                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                  : toastMsg.type === 'error'
                    ? 'bg-rose-50 text-rose-800 border border-rose-200'
                    : 'bg-amber-50 text-amber-800 border border-amber-200'
              }`}
            >
              <span>{toastMsg.text}</span>
              <button
                type="button"
                onClick={() => setToastMsg(null)}
                className="text-current opacity-70 hover:opacity-100 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Item List */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50/40">
          {isLoadingServer && filteredItems.length === 0 ? (
            <div className="py-16 text-center text-slate-500 text-xs flex flex-col items-center gap-2">
              <Loader2 className="w-6 h-6 animate-spin text-indigo-500" />
              <span>Memuat daftar nota Non-BBM...</span>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="py-16 text-center text-slate-400 text-xs">
              Tidak ada nota Non-BBM pada filter ini.
            </div>
          ) : (
            filteredItems.slice(0, 80).map((item) => {
              const itemKey = item.id.trim().toUpperCase();
              const req = requestMap.get((item.requestId || '').trim().toUpperCase());
              const prof = req?.userEmail ? profileMap.get(req.userEmail.trim().toLowerCase()) : undefined;
              const effectiveStatus = getEffectiveNonBbmStatus(item);
              const cat = classifyNonBbmStatus(item);
              const detail: NonBbmPersistedDetail | null = parseNonBbmDetail(item.nonBbmDetail);
              const parsedSummary = !detail
                ? parseNonBbmSummaryFromBbmVerified(effectiveStatus, item.nominal)
                : null;
              const displayTotalNota = detail ? detail.totalNota : parsedSummary?.totalNota ?? null;
              const displayReceiptCount = detail
                ? detail.receiptCount
                : parsedSummary?.receiptCount ?? 0;
              const displaySelisih = detail ? detail.selisih : parsedSummary?.selisih ?? 0;
              const isChecking = Boolean(checkingItemIds[itemKey]);

              return (
                <div
                  key={item.id}
                  className="bg-white rounded-2xl border border-slate-200 p-3.5 shadow-xs space-y-2.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-mono text-[11px] font-extrabold text-slate-800">
                          {item.requestId}
                        </span>
                        {req?.siteId && (
                          <span className="text-[10px] font-bold bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded">
                            {req.siteId}
                          </span>
                        )}
                        <span className="text-[10px] text-slate-400">
                          {formatDisplayDate(item.tanggalPenggunaan)}
                        </span>
                      </div>
                      <p className="text-xs font-bold text-slate-900">
                        {item.keterangan || '(Tanpa keterangan)'}
                      </p>
                      <p className="text-[10px] text-slate-500">
                        Pemohon: <span className="font-semibold text-slate-700">{prof?.nama || req?.userEmail || '-'}</span>
                      </p>
                    </div>

                    <div className="flex flex-col items-end gap-1 shrink-0 max-w-full">
                      <span
                        className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-lg text-right ${
                          cat === 'MATCHED'
                            ? 'bg-emerald-100 text-emerald-800'
                            : cat === 'MISMATCH'
                              ? 'bg-rose-100 text-rose-800'
                              : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {cat === 'MATCHED' ? (
                          <CheckCircle2 className="w-3 h-3 shrink-0" />
                        ) : cat === 'MISMATCH' ? (
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                        ) : (
                          <Clock className="w-3 h-3 shrink-0" />
                        )}
                        <span className="break-words">{effectiveStatus || 'Belum Dicek'}</span>
                      </span>

                      {detail && (
                        <div className="flex items-center gap-1 text-[9px] font-semibold">
                          <span
                            className={`px-1.5 py-0.5 rounded ${
                              detail.escalated
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-indigo-50 text-indigo-700'
                            }`}
                          >
                            {detail.escalated ? 'Eskalasi Flash' : 'Flash-Lite'}
                          </span>
                          <span className="text-slate-400">{detail.confidence}%</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Nominal Comparison Strip */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 bg-slate-50 rounded-xl p-2.5 border border-slate-100">
                    <div>
                      <span className="block text-[9px] font-bold text-slate-400 uppercase">
                        Input User
                      </span>
                      <span className="text-xs font-extrabold text-slate-900 tabular-nums">
                        {formatIDR(item.nominal)}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[9px] font-bold text-slate-400 uppercase">
                        Total Bacaan AI {displayReceiptCount > 0 ? `(${displayReceiptCount} bon)` : ''}
                      </span>
                      <span
                        className={`text-xs font-extrabold tabular-nums ${
                          displayTotalNota === null
                            ? 'text-slate-400'
                            : cat === 'MATCHED'
                              ? 'text-emerald-700'
                              : 'text-rose-700'
                        }`}
                      >
                        {displayTotalNota !== null ? formatIDR(displayTotalNota) : '-'}
                      </span>
                    </div>
                    {displayTotalNota !== null && displaySelisih !== 0 && (
                      <div className="col-span-2 sm:col-span-1">
                        <span className="block text-[9px] font-bold text-rose-400 uppercase">
                          Selisih (Nota - Input)
                        </span>
                        <span className="text-xs font-extrabold text-rose-700 tabular-nums">
                          {displaySelisih > 0 ? '+' : ''}
                          {formatIDR(displaySelisih)}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Per-Bon Breakdown */}
                  {detail && detail.items.length > 0 && (
                    <div className="space-y-1">
                      <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wide block">
                        Rincian Bon Terbaca ({detail.items.length} lembar)
                      </span>
                      <div className="space-y-1">
                        {detail.items.map((sub, idx) => (
                          <div
                            key={idx}
                            className="flex items-center justify-between gap-2 text-[11px] bg-slate-50/70 px-2.5 py-1.5 rounded-lg border border-slate-100"
                          >
                            <div className="min-w-0">
                              <span className="font-semibold text-slate-800">
                                {idx + 1}. {sub.jenis}
                              </span>
                              {sub.isHandwritten && (
                                <span className="ml-1.5 inline-flex items-center gap-0.5 text-[9px] font-bold bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded">
                                  <PenTool className="w-2.5 h-2.5" /> Tulis Tangan
                                </span>
                              )}
                              {sub.tanggal && (
                                <span className="ml-1.5 text-[10px] text-slate-400">
                                  ({formatDisplayDate(sub.tanggal)})
                                </span>
                              )}
                              {sub.catatan && (
                                <p className="text-[10px] text-slate-500 truncate">{sub.catatan}</p>
                              )}
                            </div>
                            <span className="font-bold text-slate-900 tabular-nums shrink-0">
                              {formatIDR(sub.nominal)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Action Buttons */}
                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1 border-t border-slate-100">
                    {onPreviewDocument && (item.buktiUrl || item.buktiFileId) && (
                      <button
                        type="button"
                        onClick={() =>
                          onPreviewDocument({
                            url: item.buktiUrl,
                            fileId: item.buktiFileId,
                            title: `Nota Non-BBM ${item.requestId} — ${formatIDR(item.nominal)}`,
                          })
                        }
                        className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[11px] flex items-center gap-1.5 cursor-pointer transition-colors"
                      >
                        <ImageIcon className="w-3.5 h-3.5" />
                        <span>Lihat Nota</span>
                      </button>
                    )}

                    {cat !== 'MATCHED' && (
                      <button
                        type="button"
                        onClick={() => void handleManualVerifyItem(item)}
                        disabled={isChecking || isBatchChecking}
                        className="px-3 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 font-bold text-[11px] flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Verifikasi Manual</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => void handleCheckSingleItem(item)}
                      disabled={isChecking || isBatchChecking}
                      className="px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-700 font-bold text-[11px] flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50"
                    >
                      {isChecking ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Memeriksa AI...</span>
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-3.5 h-3.5" />
                          <span>{effectiveStatus ? 'Cek Ulang AI' : 'Cek dengan AI'}</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              );
            })
          )}
          {filteredItems.length > 80 && (
            <p className="text-center text-[11px] text-slate-400 pt-2">
              Menampilkan 80 nota terbaru dari {filteredItems.length} total nota. Gunakan pencarian untuk menyaring lebih spesifik.
            </p>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
