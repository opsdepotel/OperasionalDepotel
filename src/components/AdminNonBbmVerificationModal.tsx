/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState, useDeferredValue, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { BudgetRequest, KategoriLaporanRow, RequestStatus, UsageReportItem, UserProfile } from '../types';
import { useBackHandler } from '../hooks/useBackHandler';
import { fetchAllNonBbmUsageItems, SPREADSHEET_ID } from '../lib/googleApi';
import {
  NonBbmPersistedDetail,
  classifyNonBbmVerifiedStatus,
  formatNonBbmRupiah,
  parseNonBbmDetail,
  parseNonBbmSummaryFromBbmVerified,
} from '../lib/nonBbmReceiptVerificationLogic';
import {
  verifyNonBbmReceiptOnServer,
} from '../lib/nonBbmReceiptVerifier';
import {
  CATEGORY_MAP,
  SPECIAL_CATEGORY_LABELS,
  classifyTextWithRules,
  compileCategoryRules,
  getExpenseCategoryLabel,
  normalizeExpenseCategoryCode,
  STANDARD_EXPENSE_CATEGORIES,
} from '../lib/expenseCategoryRules';
import { fetchKategoriLaporanRows } from '../lib/kategoriLaporanClient';
import { KategoriEditGroupState, KategoriLaporanEditModal } from './KategoriLaporanEditModal';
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
  PenTool,
  Tags,
  Edit3,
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
    alreadyPersistedOnServer?: boolean,
    nextNoTransaksiBBM?: string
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

interface KategoriAiFallbackSummary {
  totalNota: number;
  receiptCount: number;
  selisih: number;
  isMatched: boolean;
  reconstructedStatus: string;
}

function deriveAiSummaryFromKategoriRows(
  rows: KategoriLaporanRow[],
  nominalInput: number
): KategoriAiFallbackSummary | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const aiRows = rows.filter(
    (r) =>
      String(r?.sumber || '').trim().toUpperCase() === 'AI_FOTO' &&
      (Number(r?.nominal) || 0) > 0 &&
      !/^selisih nota/i.test(String(r?.keterangan || '').trim()) &&
      String(r?.kategori || '').trim() !== SPECIAL_CATEGORY_LABELS.SELISIH_PERLU_CEK
  );
  if (aiRows.length === 0) return null;

  const totalNota = aiRows.reduce(
    (sum, r) => sum + Math.max(0, Math.round(Number(r.nominal) || 0)),
    0
  );
  if (totalNota <= 0) return null;

  const receiptCount = aiRows.length;
  const cleanInput = Math.max(0, Math.round(Number(nominalInput) || 0));
  const selisih = totalNota - cleanInput;
  const isMatched = cleanInput > 0 ? Math.abs(selisih) <= 100 : totalNota > 0;
  const totalFmt = formatNonBbmRupiah(totalNota);
  const bonLabel = `${receiptCount} bon`;
  const reconstructedStatus =
    cleanInput <= 0
      ? `Terbaca (${totalFmt} | ${bonLabel})`
      : isMatched
        ? `Sesuai (${totalFmt} | ${bonLabel})`
        : `Selisih Nominal (Nota ${totalFmt} vs Input ${formatNonBbmRupiah(cleanInput)} | ${bonLabel})`;

  return {
    totalNota,
    receiptCount,
    selisih,
    isMatched,
    reconstructedStatus,
  };
}

const LAYER1_RULES = compileCategoryRules();

const KATEGORI_SUMBER_LABEL: Record<string, string> = {
  AUTO_BBM: 'Auto BBM',
  AI_FOTO: 'AI Foto',
  TEKS_LAPIS_1: 'Teks Lapis 1',
  BELAJAR_MANUAL: 'Belajar Manual',
  MANUAL: 'Manual Admin',
};

const KATEGORI_SUMBER_BADGE: Record<string, string> = {
  AUTO_BBM: 'bg-amber-50 text-amber-800 border-amber-200',
  AI_FOTO: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  TEKS_LAPIS_1: 'bg-teal-50 text-teal-800 border-teal-200',
  BELAJAR_MANUAL: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  MANUAL: 'bg-violet-50 text-violet-800 border-violet-200',
};

const KATEGORI_STATUS_BADGE: Record<string, string> = {
  SESUAI: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  SELISIH: 'bg-rose-50 text-rose-800 border-rose-200',
  PERLU_CEK: 'bg-amber-50 text-amber-800 border-amber-200',
};

function getUidStatusMeta(status?: RequestStatus): { label: string; className: string } {
  switch (status) {
    case RequestStatus.PENDING_APPROVAL:
      return { label: 'PENDING APPROVAL', className: 'bg-amber-50 text-amber-800 border-amber-200' };
    case RequestStatus.PARTIALLY_APPROVED:
      return { label: 'DISETUJUI SEBAGIAN', className: 'bg-blue-50 text-blue-700 border-blue-200' };
    case RequestStatus.APPROVED:
      return { label: 'DISETUJUI', className: 'bg-blue-50 text-blue-700 border-blue-200' };
    case RequestStatus.PENDING_PENGAJUAN_TRANSFER:
      return { label: 'MENUNGGU TRANSFER', className: 'bg-amber-50 text-amber-800 border-amber-200' };
    case RequestStatus.PENDING_TALANGAN_TRANSFER:
      return { label: 'MENUNGGU REIMBURSE', className: 'bg-orange-50 text-orange-800 border-orange-200' };
    case RequestStatus.TRANSFERRED:
      return { label: 'SUDAH DITRANSFER', className: 'bg-purple-50 text-purple-800 border-purple-200' };
    case RequestStatus.TRANSFER_BERTAHAP:
      return { label: 'TRANSFER BERTAHAP', className: 'bg-fuchsia-50 text-fuchsia-800 border-fuchsia-200' };
    case RequestStatus.REPORTING:
      return { label: 'PROSES LAPORAN', className: 'bg-sky-50 text-sky-800 border-sky-200' };
    case RequestStatus.REVIEW_MANAGER:
      return { label: 'REVIEW MANAGER', className: 'bg-cyan-50 text-cyan-800 border-cyan-200' };
    case RequestStatus.REVIEW_ADMIN:
      return { label: 'REVIEW FINANCE', className: 'bg-indigo-50 text-indigo-800 border-indigo-200' };
    case RequestStatus.CLOSED:
      return { label: 'CLOSED', className: 'bg-emerald-50 text-emerald-800 border-emerald-200' };
    case RequestStatus.REJECTED:
      return { label: 'DITOLAK', className: 'bg-rose-50 text-rose-700 border-rose-200' };
    case RequestStatus.CANCELLED:
      return { label: 'DIBATALKAN', className: 'bg-slate-100 text-slate-600 border-slate-300' };
    default:
      return { label: 'STATUS TIDAK DITEMUKAN', className: 'bg-slate-100 text-slate-500 border-slate-200' };
  }
}

function inferSubItemCategoryLabel(
  sub: { jenis?: string; kategori?: string; catatan?: string; isToll?: boolean },
  parentKeterangan?: string,
  isSingleSubItem?: boolean
): string {
  if (sub.isToll) return CATEGORY_MAP.TOLL.label;
  let code = normalizeExpenseCategoryCode(sub.kategori);
  if (!code || code === 'LAINNYA') {
    const subMatch = classifyTextWithRules(`${sub.jenis || ''} ${sub.catatan || ''}`.trim(), LAYER1_RULES);
    if (subMatch.categories.length === 1) {
      code = subMatch.categories[0];
    } else if (isSingleSubItem && parentKeterangan) {
      const parentMatch = classifyTextWithRules(parentKeterangan, LAYER1_RULES);
      if (parentMatch.categories.length === 1) {
        code = parentMatch.categories[0];
      }
    }
  }
  return getExpenseCategoryLabel(code || 'LAINNYA');
}

function buildAiDraftEntriesForItem(
  item: UsageReportItem,
  aiItems: Array<{
    jenis?: string;
    kategori?: string;
    catatan?: string;
    isToll?: boolean;
    isPartialEdge?: boolean;
    nominal?: number;
  }>
) {
  const expectedNominal = Math.max(0, Math.round(Number(item.nominal) || 0));
  const validSubItems = (aiItems || []).filter(
    (sub) => !sub.isPartialEdge && (Number(sub.nominal) || 0) > 0
  );

  if (validSubItems.length > 0) {
    const entries = validSubItems.map((sub, idx, arr) => ({
      key: `ai-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      keterangan: String(sub.jenis || '').trim() || item.keterangan || '-',
      kategori: inferSubItemCategoryLabel(sub, item.keterangan, arr.length === 1),
      nominal: String(Math.max(0, Math.round(Number(sub.nominal) || 0))),
    }));
    const sumAi = entries.reduce((s, e) => s + (Number(e.nominal) || 0), 0);
    const diff = expectedNominal - sumAi;
    if (expectedNominal > 0 && diff > 100) {
      entries.push({
        key: `ai-diff-${Math.random().toString(36).slice(2, 7)}`,
        keterangan: `Selisih belum terbaca (${item.keterangan || '-'})`,
        kategori: 'Lainnya',
        nominal: String(diff),
      });
    }
    return entries;
  }

  const l1Match = classifyTextWithRules(item.keterangan || '', LAYER1_RULES);
  const guessedKat =
    l1Match.categories.length === 1 ? CATEGORY_MAP[l1Match.categories[0]].label : 'Lainnya';
  return [
    {
      key: `manual-init-${Date.now()}`,
      keterangan: item.keterangan || '-',
      kategori: guessedKat,
      nominal: String(expectedNominal),
    },
  ];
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
  const [activeTab, setActiveTab] = useState<NonBbmFilterTab>('ALL');
  const [scopeMode, setScopeMode] = useState<'ACTIVE' | 'ALL_UID'>('ACTIVE');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearch = useDeferredValue(searchQuery);

  const [serverItems, setServerItems] = useState<UsageReportItem[]>([]);
  const [isLoadingServer, setIsLoadingServer] = useState(false);
  const [kategoriRows, setKategoriRows] = useState<KategoriLaporanRow[]>([]);
  const [isLoadingKategori, setIsLoadingKategori] = useState(false);
  const [hasLoadedKategori, setHasLoadedKategori] = useState(false);
  const [editingKategoriGroup, setEditingKategoriGroup] = useState<KategoriEditGroupState | null>(null);
  const [localOverrides, setLocalOverrides] = useState<
    Record<string, { nonBbmVerified: string; nonBbmDetail: string; noTransaksiBBM?: string }>
  >({});
  const [checkingItemIds, setCheckingItemIds] = useState<Record<string, boolean>>({});
  const [isBatchChecking, setIsBatchChecking] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [toastMsg, setToastMsg] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  useBackHandler(isOpen && !editingKategoriGroup, onClose, 'admin_non_bbm_verification_modal');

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

  const loadKategoriRows = useCallback(async (forceRefresh = false) => {
    setIsLoadingKategori(true);
    try {
      const fetched = await fetchKategoriLaporanRows(spreadsheetId || SPREADSHEET_ID, {
        forceRefresh,
      });
      setKategoriRows(fetched);
      setHasLoadedKategori(true);
    } catch (err) {
      console.warn('[AdminNonBbmVerificationModal] Failed to load KategoriLaporan rows:', err);
    } finally {
      setIsLoadingKategori(false);
    }
  }, [spreadsheetId]);

  const hasAutoRefreshedDesyncRef = useRef(false);

  useEffect(() => {
    if (isOpen) {
      hasAutoRefreshedDesyncRef.current = false;
      void loadServerItems(false);
      void loadKategoriRows(false);
    } else {
      hasAutoRefreshedDesyncRef.current = false;
    }
  }, [isOpen, loadServerItems, loadKategoriRows]);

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

  const kategoriRowsByItemId = useMemo(() => {
    const map = new Map<string, KategoriLaporanRow[]>();
    for (const row of kategoriRows) {
      const key = (row.itemId || '').trim().toUpperCase();
      if (!key) continue;
      const list = map.get(key);
      if (list) list.push(row);
      else map.set(key, [row]);
    }
    return map;
  }, [kategoriRows]);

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
              ...(ov.noTransaksiBBM !== undefined ? { noTransaksiBBM: ov.noTransaksiBBM } : {}),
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

  const isMissingKategoriLaporan = useCallback(
    (item: UsageReportItem): boolean => {
      if (!hasLoadedKategori) return false;
      const key = (item.id || '').trim().toUpperCase();
      return !key || (kategoriRowsByItemId.get(key) || []).length === 0;
    },
    [hasLoadedKategori, kategoriRowsByItemId]
  );

  // Self-heal once per modal open if KategoriLaporan already has AI_FOTO rows while cached Laporan status is empty
  useEffect(() => {
    if (!isOpen || !hasLoadedKategori || isLoadingServer || hasAutoRefreshedDesyncRef.current) return;
    const hasStaleDesync = allNonBbmItems.some((item) => {
      if (getEffectiveNonBbmStatus(item)) return false;
      const rows = kategoriRowsByItemId.get(item.id.trim().toUpperCase()) || [];
      return deriveAiSummaryFromKategoriRows(rows, item.nominal) !== null;
    });
    if (hasStaleDesync) {
      hasAutoRefreshedDesyncRef.current = true;
      void loadServerItems(true);
    }
  }, [isOpen, hasLoadedKategori, isLoadingServer, allNonBbmItems, kategoriRowsByItemId, loadServerItems]);

  const isUncheckedItem = useCallback(
    (item: UsageReportItem): boolean => {
      return classifyNonBbmStatus(item) === 'UNCHECKED' || isMissingKategoriLaporan(item);
    },
    [isMissingKategoriLaporan]
  );

  const counts = useMemo(() => {
    let mismatch = 0;
    let unchecked = 0;
    let matched = 0;
    for (const item of allNonBbmItems) {
      const cat = classifyNonBbmStatus(item);
      if (cat === 'MISMATCH') mismatch++;
      if (cat === 'MATCHED') matched++;
      if (cat === 'UNCHECKED' || isMissingKategoriLaporan(item)) unchecked++;
    }
    return { mismatch, unchecked, matched, total: allNonBbmItems.length };
  }, [allNonBbmItems, isMissingKategoriLaporan]);

  const filteredItems = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return allNonBbmItems.filter((item) => {
      const cat = classifyNonBbmStatus(item);
      const missingKategori = isMissingKategoriLaporan(item);
      if (activeTab === 'MISMATCH' && cat !== 'MISMATCH') return false;
      if (activeTab === 'UNCHECKED' && cat !== 'UNCHECKED' && !missingKategori) return false;
      if (activeTab === 'MATCHED' && cat !== 'MATCHED') return false;

      if (!q) return true;
      const req = requestMap.get((item.requestId || '').trim().toUpperCase());
      const prof = req?.userEmail ? profileMap.get(req.userEmail.trim().toLowerCase()) : undefined;
      const recordedKategoriRows = kategoriRowsByItemId.get(item.id.trim().toUpperCase()) || [];
      const recordedKategoriText = recordedKategoriRows
        .map((r) => `${r.kategori} ${r.keterangan} ${r.sumber} ${r.status}`)
        .join(' ');
      const haystack = [
        item.requestId,
        req?.status || '',
        getUidStatusMeta(req?.status).label,
        item.id,
        item.keterangan,
        item.tanggalPenggunaan,
        String(item.nominal),
        getEffectiveNonBbmStatus(item),
        recordedKategoriText,
        missingKategori ? 'belum ada kategori laporan belum dicek' : '',
        req?.siteId || '',
        req?.userEmail || '',
        prof?.nama || '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [allNonBbmItems, activeTab, deferredSearch, requestMap, profileMap, kategoriRowsByItemId, isMissingKategoriLaporan]);

  const handleCheckSingleItem = async (
    item: UsageReportItem,
    options?: { openCategoryPrompt?: boolean }
  ) => {
    const shouldPromptCategory = options?.openCategoryPrompt !== false;
    const key = item.id.trim().toUpperCase();
    setCheckingItemIds((prev) => ({ ...prev, [key]: true }));
    setToastMsg(null);
    try {
      const res = await verifyNonBbmReceiptOnServer(
        {
          itemId: item.id,
          requestId: item.requestId,
          spreadsheetId: spreadsheetId || SPREADSHEET_ID,
          syncKategoriLaporan: shouldPromptCategory ? false : true,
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
      const hasValidReadWithoutToll =
        Boolean(res.evaluation && res.evaluation.receiptCount > 0 && res.evaluation.totalNota > 0) &&
        !res.noTransaksiBBM;
      const tollSigStr = res.noTransaksiBBM || (hasValidReadWithoutToll ? '' : undefined);
      setLocalOverrides((prev) => ({
        ...prev,
        [key]: {
          nonBbmVerified: res.nonBbmVerified,
          nonBbmDetail: detailStr,
          ...(tollSigStr !== undefined ? { noTransaksiBBM: tollSigStr } : {}),
        },
      }));
      setServerItems((prev) =>
        prev.map((it) =>
          it.id.trim().toUpperCase() === key
            ? {
                ...it,
                bbmVerified: res.nonBbmVerified,
                nonBbmVerified: res.nonBbmVerified,
                nonBbmDetail: detailStr,
                ...(tollSigStr !== undefined ? { noTransaksiBBM: tollSigStr } : {}),
              }
            : it
        )
      );
      await onUpdateNonBbmVerified?.(
        item,
        res.nonBbmVerified,
        detailStr,
        Boolean(res.persistedToSheet),
        tollSigStr
      );

      if (!shouldPromptCategory && res.kategoriSynced) {
        void loadKategoriRows();
      }

      const totalNota = res.evaluation?.totalNota ?? 0;
      setToastMsg({
        type: res.hasTollDuplicate ? 'error' : res.evaluation?.isMatched ? 'success' : 'info',
        text: `${item.requestId}: ${res.nonBbmVerified} (Total Nota ${formatIDR(totalNota)} vs Input ${formatIDR(item.nominal)})${res.escalated ? ' • Eskalasi Flash' : ' • Flash-Lite'}${!shouldPromptCategory && res.kategoriSynced ? ' • KategoriLaporan diperbarui' : ''}.`,
      });

      if (shouldPromptCategory) {
        const aiItems = res.evaluation?.items || res.extracted?.items || [];
        const existingRecorded = kategoriRowsByItemId.get(key) || [];
        const expectedNominal = Math.max(0, Math.round(Number(item.nominal) || 0));
        setEditingKategoriGroup({
          itemId: item.id,
          requestUid: item.requestId,
          tanggal: item.tanggalPenggunaan || '',
          expectedNominal,
          originalKeterangan: item.keterangan || '',
          mode: 'AI_REVIEW',
          subtitleNote:
            existingRecorded.length > 0
              ? 'Item ini sudah memiliki catatan Kategori Laporan sebelumnya. Klik Simpan untuk memperbarui sesuai hasil di bawah, atau Lewati / Batal untuk mempertahankan data sebelumnya.'
              : 'Anda bisa langsung klik Simpan Hasil AI ke KategoriLaporan, atau sesuaikan kategori/nominal/keterangan terlebih dahulu sebelum menyimpan.',
          entries: buildAiDraftEntriesForItem(item, aiItems),
        });
      }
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

  const handleSyncStatusFromKategori = async (
    item: UsageReportItem,
    fallback: KategoriAiFallbackSummary
  ) => {
    const key = item.id.trim().toUpperCase();
    setCheckingItemIds((prev) => ({ ...prev, [key]: true }));
    setToastMsg(null);
    try {
      const nextStatus = fallback.reconstructedStatus;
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
        text: `${item.requestId}: status "${nextStatus}" berhasil disinkronkan ke sheet Laporan tanpa memanggil AI ulang.`,
      });
    } catch (err: any) {
      setToastMsg({
        type: 'error',
        text: err?.message || 'Gagal menyinkronkan status bacaan AI ke sheet Laporan.',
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
      .filter((it) => isUncheckedItem(it))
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
        await handleCheckSingleItem(item, { openCategoryPrompt: false });
        successCount++;
        setBatchProgress({ done: i + 1, total: targets.length });
        if (i < targets.length - 1) {
          await new Promise((r) => setTimeout(r, 900));
        }
      }
      await loadKategoriRows(true);
      setToastMsg({
        type: 'success',
        text: `Selesai mengecek ${successCount} nota Non-BBM secara bertahap.`,
      });
    } finally {
      setIsBatchChecking(false);
      setBatchProgress(null);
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
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                void loadServerItems(true);
                void loadKategoriRows(true);
              }}
              disabled={isLoadingServer || isLoadingKategori}
              className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors cursor-pointer disabled:opacity-50"
              title="Muat ulang data dari server"
            >
              <RefreshCw className={`w-4 h-4 ${(isLoadingServer || isLoadingKategori) ? 'animate-spin' : ''}`} />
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
              const isChecking = Boolean(checkingItemIds[itemKey]);
              const recordedKategoriRows = kategoriRowsByItemId.get(itemKey) || [];
              const kategoriAiFallback =
                !detail && !parsedSummary
                  ? deriveAiSummaryFromKategoriRows(recordedKategoriRows, item.nominal)
                  : null;
              const displayTotalNota = detail
                ? detail.totalNota
                : parsedSummary?.totalNota ?? kategoriAiFallback?.totalNota ?? null;
              const displayReceiptCount = detail
                ? detail.receiptCount
                : parsedSummary?.receiptCount ?? kategoriAiFallback?.receiptCount ?? 0;
              const displaySelisih = detail
                ? detail.selisih
                : parsedSummary?.selisih ?? kategoriAiFallback?.selisih ?? 0;
              const displayIsMatched =
                cat === 'MATCHED' || (cat === 'UNCHECKED' && Boolean(kategoriAiFallback?.isMatched));

              const openKategoriEditor = () => {
                const expectedNominal = Math.max(0, Math.round(Number(item.nominal) || 0));
                if (recordedKategoriRows.length > 0) {
                  setEditingKategoriGroup({
                    itemId: item.id,
                    requestUid: item.requestId,
                    tanggal: item.tanggalPenggunaan || recordedKategoriRows[0]?.tanggal || '',
                    expectedNominal,
                    originalKeterangan: item.keterangan || '',
                    entries: recordedKategoriRows.map((r, idx) => ({
                      key: `${r.kategoriId || idx}-${Math.random().toString(36).slice(2, 7)}`,
                      keterangan: r.keterangan || '',
                      kategori: r.kategori || STANDARD_EXPENSE_CATEGORIES[0].label,
                      nominal: String(Math.max(0, Math.round(Number(r.nominal) || 0))),
                    })),
                  });
                  return;
                }

                if (detail && detail.items.length > 0) {
                  setEditingKategoriGroup({
                    itemId: item.id,
                    requestUid: item.requestId,
                    tanggal: item.tanggalPenggunaan || '',
                    expectedNominal,
                    originalKeterangan: item.keterangan || '',
                    entries: buildAiDraftEntriesForItem(item, detail.items),
                  });
                  return;
                }

                setEditingKategoriGroup({
                  itemId: item.id,
                  requestUid: item.requestId,
                  tanggal: item.tanggalPenggunaan || '',
                  expectedNominal,
                  originalKeterangan: item.keterangan || '',
                  entries: buildAiDraftEntriesForItem(item, []),
                });
              };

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
                      {(() => {
                        const uidStatus = getUidStatusMeta(req?.status);
                        return (
                          <div className="pt-0.5">
                            <span
                              className={`inline-flex items-center text-[9px] font-bold px-1.5 py-0.5 rounded border tracking-wide uppercase ${uidStatus.className}`}
                              title={req?.status ? `Status UID: ${req.status}` : 'Data induk Pengajuan belum termuat'}
                            >
                              {uidStatus.label}
                            </span>
                          </div>
                        );
                      })()}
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

                      {kategoriAiFallback && !effectiveStatus && (
                        <span className="inline-flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">
                          <RefreshCw className="w-2.5 h-2.5 shrink-0" />
                          <span>Status Laporan perlu disinkronkan</span>
                        </span>
                      )}

                      {hasLoadedKategori && recordedKategoriRows.length === 0 && Boolean(effectiveStatus) && (
                        <span className="inline-flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">
                          <Clock className="w-2.5 h-2.5 shrink-0" />
                          <span>Belum Ada Kategori Laporan</span>
                        </span>
                      )}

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
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`text-xs font-extrabold tabular-nums ${
                            displayTotalNota === null
                              ? 'text-slate-400'
                              : displayIsMatched
                                ? 'text-emerald-700'
                                : 'text-rose-700'
                          }`}
                        >
                          {displayTotalNota !== null ? formatIDR(displayTotalNota) : '-'}
                        </span>
                        {kategoriAiFallback && (
                          <span className="text-[9px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1 py-0.2 rounded">
                            dari Kategori
                          </span>
                        )}
                      </div>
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
                            className={`flex items-center justify-between gap-2 text-[11px] px-2.5 py-1.5 rounded-lg border ${
                              sub.duplicateOfRequestUid
                                ? 'bg-rose-50/80 border-rose-200'
                                : 'bg-slate-50/70 border-slate-100'
                            }`}
                          >
                            <div className="min-w-0">
                              <span className="font-semibold text-slate-800">
                                {idx + 1}. {sub.jenis}
                              </span>
                              <span className="ml-1.5 inline-flex items-center text-[9px] font-bold bg-teal-50 text-teal-800 border border-teal-200 px-1.5 py-0.5 rounded">
                                {inferSubItemCategoryLabel(sub, item.keterangan, detail.items.length === 1)}
                              </span>
                              {sub.tollGate && !sub.jenis.toUpperCase().includes(sub.tollGate.toUpperCase()) && (
                                <span className="ml-1.5 text-[10px] font-semibold text-indigo-700">
                                  [{sub.tollGate}]
                                </span>
                              )}
                              {sub.isHandwritten && (
                                <span className="ml-1.5 inline-flex items-center gap-0.5 text-[9px] font-bold bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded">
                                  <PenTool className="w-2.5 h-2.5" /> Tulis Tangan
                                </span>
                              )}
                              {sub.duplicateOfRequestUid && (
                                <span className="ml-1.5 inline-flex items-center gap-0.5 text-[9px] font-bold bg-rose-100 text-rose-800 border border-rose-200 px-1.5 py-0.5 rounded">
                                  <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                                  {sub.duplicateOfRequestUid === 'FOTO_SAMA'
                                    ? 'Duplikat di Foto Sama'
                                    : sub.duplicateSameRequestUid
                                      ? `Duplikat di Item Lain UID Ini (${sub.duplicateOfRequestUid})`
                                      : `Duplikat (${sub.duplicateOfRequestUid})`}
                                </span>
                              )}
                              {(sub.tanggal || sub.receiptTime) && (
                                <span className="ml-1.5 text-[10px] text-slate-400">
                                  ({[sub.tanggal ? formatDisplayDate(sub.tanggal) : '', sub.receiptTime || '']
                                    .filter(Boolean)
                                    .join(' ')})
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
                      {detail.ignoredEdgeItems && detail.ignoredEdgeItems.length > 0 && (
                        <div className="px-2.5 py-1.5 rounded-lg bg-slate-100/80 border border-slate-200 text-[10px] text-slate-600">
                          <span className="font-bold text-slate-700">
                            {detail.ignoredEdgeItems.length} potongan nota di tepi frame diabaikan otomatis:
                          </span>{' '}
                          {detail.ignoredEdgeItems
                            .map((edge) => `${edge.jenis} (${formatIDR(edge.nominal)})`)
                            .join(', ')}{' '}
                          — tidak dihitung ke total & tidak dicatat sebagai duplikat tol.
                        </div>
                      )}
                    </div>
                  )}

                  {/* Recorded KategoriLaporan Status */}
                  <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-3 py-2 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wide flex items-center gap-1">
                        <Tags className="w-3 h-3 text-indigo-600" />
                        <span>Kategori Laporan</span>
                      </span>
                      {isLoadingKategori && recordedKategoriRows.length === 0 ? (
                        <span className="text-[10px] text-slate-400">Memuat kategori...</span>
                      ) : recordedKategoriRows.length > 0 ? (
                        <div className="flex items-center gap-1 flex-wrap">
                          {Array.from(new Set<string>(recordedKategoriRows.map((r) => String(r.sumber || '')))).map((sumber) => (
                            <span
                              key={sumber}
                              className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${
                                KATEGORI_SUMBER_BADGE[sumber] || 'bg-slate-100 text-slate-700 border-slate-200'
                              }`}
                            >
                              {KATEGORI_SUMBER_LABEL[sumber] || sumber}
                            </span>
                          ))}
                          {Array.from(new Set<string>(recordedKategoriRows.map((r) => String(r.status || '')))).map((st) => (
                            <span
                              key={st}
                              className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${
                                KATEGORI_STATUS_BADGE[st] || 'bg-slate-100 text-slate-700 border-slate-200'
                              }`}
                            >
                              {st}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-[10px] font-medium text-slate-400">
                          Belum dicatat di sheet KategoriLaporan
                        </span>
                      )}
                    </div>

                    {recordedKategoriRows.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {recordedKategoriRows.map((kr) => (
                          <div
                            key={kr.kategoriId}
                            className="inline-flex items-center gap-1.5 text-[11px] bg-white border border-slate-200 rounded-lg px-2 py-1"
                            title={kr.keterangan}
                          >
                            <span className="font-bold text-indigo-800">{kr.kategori}</span>
                            <span className="text-slate-400">·</span>
                            <span className="text-slate-600 max-w-[160px] truncate">{kr.keterangan}</span>
                            <span className="font-bold text-slate-900 tabular-nums">{formatIDR(kr.nominal)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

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

                    <button
                      type="button"
                      onClick={openKategoriEditor}
                      disabled={isChecking || isBatchChecking}
                      className="px-3 py-1.5 rounded-xl bg-teal-50 hover:bg-teal-100 border border-teal-200 text-teal-800 font-bold text-[11px] flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50"
                      title={
                        recordedKategoriRows.length > 0
                          ? 'Sesuaikan atau pecah kategori di sheet KategoriLaporan'
                          : 'Catat dan sesuaikan kategori item ini ke sheet KategoriLaporan'
                      }
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      <span>{recordedKategoriRows.length > 0 ? 'Sesuaikan Kategori' : 'Catat Kategori'}</span>
                    </button>

                    {kategoriAiFallback && !effectiveStatus && (
                      <button
                        type="button"
                        onClick={() => void handleSyncStatusFromKategori(item, kategoriAiFallback)}
                        disabled={isChecking || isBatchChecking}
                        className="px-3 py-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-800 font-bold text-[11px] flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50"
                        title="Tulis ulang status bacaan AI dari KategoriLaporan ke kolom BBMVerified pada sheet Laporan tanpa memanggil AI ulang"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Sinkronkan Status</span>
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

      <KategoriLaporanEditModal
        editingGroup={editingKategoriGroup}
        spreadsheetId={spreadsheetId || SPREADSHEET_ID}
        formatIDR={formatIDR}
        onClose={() => setEditingKategoriGroup(null)}
        onSaved={(savedItemId, updatedRows) => {
          const targetUpper = savedItemId.trim().toUpperCase();
          setKategoriRows((prev) => [
            ...prev.filter((r) => (r.itemId || '').trim().toUpperCase() !== targetUpper),
            ...updatedRows,
          ]);
          setToastMsg({
            type: 'success',
            text: `Kategori Laporan untuk ${updatedRows[0]?.requestUid || savedItemId} berhasil disimpan ke sheet KategoriLaporan (${updatedRows.length} baris).`,
          });
        }}
      />
    </div>,
    document.body
  );
};
