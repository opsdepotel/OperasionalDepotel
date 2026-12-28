/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState, useDeferredValue, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { BudgetRequest, RequestStatus, UsageReportItem, UserActivity, UserProfile } from '../types';
import { useBackHandler } from '../hooks/useBackHandler';
import { fetchAllBbmUsageItems, getCachedAllBbmUsageItems, SPREADSHEET_ID } from '../lib/googleApi';
import { buildKnownPlatIndex, KnownPlatRecord, sanitizePlatNomor } from '../lib/platNomorUtils';
import {
  BbmVehicleType,
  formatBbmNoTransaksiDisplay,
  hasBbmNoTransaksi,
  isBbmItemVerified,
  isBbmItemUnverified,
  isBbmItemFailedVerification,
  getBbmFailureDisplayStatus,
  resolveActiveBbmUsageItems
} from '../lib/bbmReceiptVerificationLogic';
import { verifyBbmReceiptOnServer } from '../lib/bbmReceiptVerifier';
import {
  X,
  Search,
  ShieldCheck,
  CheckCircle2,
  MapPin,
  Image as ImageIcon,
  Loader2,
  AlertTriangle,
  ArrowUpDown,
  RefreshCw,
  Clock,
  Car,
  Fuel,
  Sparkles,
  FileText
} from 'lucide-react';

export type AdminVerificationTab = 'BBM' | 'BACKUP';

interface AdminBackupVerificationModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: AdminVerificationTab;
  activities: UserActivity[];
  profiles: UserProfile[];
  requests?: BudgetRequest[];
  usageItems?: UsageReportItem[];
  syncedBbmItems?: UsageReportItem[] | null;
  onBbmItemsSynced?: (items: UsageReportItem[]) => void;
  spreadsheetId?: string;
  googleToken?: string;
  onVerifyActivity: (activity: UserActivity) => Promise<void>;
  onUpdateBbmVerified?: (
    item: UsageReportItem,
    nextBbmVerified: string,
    nextNoTransaksiBBM?: string,
    alreadyPersistedOnServer?: boolean
  ) => Promise<void>;
  onRefresh?: () => Promise<void>;
  onPreviewDocument?: (doc: { url: string; fileId?: string; title: string }) => void;
}

const DATE_FMT_ID = new Intl.DateTimeFormat('id-ID', {
  day: '2-digit',
  month: 'short',
  year: 'numeric'
});

const IDR_FMT = new Intl.NumberFormat('id-ID', {
  style: 'currency',
  currency: 'IDR',
  maximumFractionDigits: 0
});

function formatIDR(val: number): string {
  return IDR_FMT.format(Number.isFinite(val) ? val : 0);
}

function tryParseMs(raw?: string): number {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (!s) return 0;
  // ISO YYYY-MM-DD or YYYY-MM-DD HH:mm:ss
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
  // DD/MM/YYYY[,] HH[:.]mm[:.]ss
  const idFmt = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[,\s]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?)?/);
  if (idFmt) {
    return new Date(
      Number(idFmt[3]),
      Number(idFmt[2]) - 1,
      Number(idFmt[1]),
      Number(idFmt[4] || 0),
      Number(idFmt[5] || 0),
      Number(idFmt[6] || 0)
    ).getTime();
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function parseDateMs(act: UserActivity): number {
  return tryParseMs(act.createdAt) || tryParseMs(act.timestamp) || tryParseMs(act.tanggal);
}

function parseUsageItemMs(item: UsageReportItem): number {
  return tryParseMs(item.tanggalPenggunaan) || tryParseMs(item.updatedAt) || tryParseMs(item.timestamp);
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

function extractTimeLabel(raw?: string): string {
  if (!raw) return '';
  const m = String(raw).match(/(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?/);
  if (!m) return '';
  return `${m[1].padStart(2, '0')}:${m[2]}${m[3] ? `:${m[3]}` : ''}`;
}

function parseCoords(coordStr?: string): { lat: number; lng: number } | null {
  if (!coordStr) return null;
  const parts = String(coordStr)
    .split(',')
    .map(p => Number(p.trim()));
  if (parts.length < 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return null;
  if (Math.abs(parts[0]) > 90 || Math.abs(parts[1]) > 180) return null;
  if (parts[0] === 0 && parts[1] === 0) return null;
  return { lat: parts[0], lng: parts[1] };
}

function calcDistanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return Math.round(2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}

function buildGoogleMapsUrl(coords: { lat: number; lng: number }): string {
  return `https://www.google.com/maps?q=${encodeURIComponent(`${coords.lat},${coords.lng}`)}`;
}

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

export type BbmVerificationStatusFilter = 'ALL' | 'UNVERIFIED' | 'FAILED';

export const AdminBackupVerificationModal: React.FC<AdminBackupVerificationModalProps> = ({
  isOpen,
  onClose,
  initialTab = 'BBM',
  activities,
  profiles,
  requests = [],
  usageItems = [],
  syncedBbmItems = null,
  onBbmItemsSynced,
  spreadsheetId,
  googleToken,
  onVerifyActivity,
  onUpdateBbmVerified,
  onRefresh,
  onPreviewDocument
}) => {
  const [activeTab, setActiveTab] = useState<AdminVerificationTab>(initialTab);
  const [bbmStatusFilter, setBbmStatusFilter] = useState<BbmVerificationStatusFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearch = useDeferredValue(searchQuery);
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc');
  const [verifyingIds, setVerifyingIds] = useState<Record<string, boolean>>({});
  const [aiCheckingIds, setAiCheckingIds] = useState<Record<string, boolean>>({});
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastVerifiedInfo, setLastVerifiedInfo] = useState<string | null>(null);

  // Authoritative server BBM snapshot (/api/laporan?allBbm=true); null means fallback to deduplicated usageItems
  const [serverBbmItems, setServerBbmItems] = useState<UsageReportItem[] | null>(syncedBbmItems);
  const [isLoadingBbmItems, setIsLoadingBbmItems] = useState(false);
  // Optimistic local overrides for bbmVerified and noTransaksiBBM by uppercase ItemUID
  const [localBbmOverrides, setLocalBbmOverrides] = useState<Record<string, string>>({});
  const [localNoTransOverrides, setLocalNoTransOverrides] = useState<Record<string, string>>({});

  const effectiveSpreadsheetId = spreadsheetId || SPREADSHEET_ID;

  useEffect(() => {
    if (syncedBbmItems !== null && syncedBbmItems !== undefined) {
      setServerBbmItems(syncedBbmItems);
    }
  }, [syncedBbmItems]);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setErrorMessage(null);
    }
  }, [isOpen, initialTab]);

  const loadAllBbmItems = useCallback(
    async (forceRefresh = false): Promise<UsageReportItem[] | null> => {
      setIsLoadingBbmItems(true);
      try {
        const fetched = await fetchAllBbmUsageItems(effectiveSpreadsheetId, forceRefresh);
        const hasVerifiedServerCache = getCachedAllBbmUsageItems(effectiveSpreadsheetId) !== null;
        if (Array.isArray(fetched) && (forceRefresh || hasVerifiedServerCache || fetched.length > 0)) {
          setServerBbmItems(fetched);
          onBbmItemsSynced?.(fetched);
          return fetched;
        }
        return null;
      } catch (err: any) {
        console.warn('[AdminBackupVerificationModal] Failed to load all BBM items:', err?.message || err);
        if (forceRefresh) throw err;
        return null;
      } finally {
        setIsLoadingBbmItems(false);
      }
    },
    [effectiveSpreadsheetId, onBbmItemsSynced]
  );

  useEffect(() => {
    if (isOpen) {
      loadAllBbmItems(false);
    }
  }, [isOpen, loadAllBbmItems]);

  useBackHandler(isOpen, onClose, 'adminBackupVerificationModal');

  const profileMap = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const p of profiles) {
      if (p.email) {
        map.set(p.email.trim().toLowerCase(), p);
      }
    }
    return map;
  }, [profiles]);

  const requestMap = useMemo(() => {
    const map = new Map<string, BudgetRequest>();
    for (const r of requests) {
      if (r.id) {
        map.set(r.id.trim().toUpperCase(), r);
      }
    }
    return map;
  }, [requests]);

  const knownPlatIndex = useMemo(() => {
    const map = new Map<string, KnownPlatRecord>();
    for (const rec of buildKnownPlatIndex(activities)) {
      map.set(rec.plat, rec);
    }
    return map;
  }, [activities]);

  // --- TAB 1: VERIFIKASI PENGISIAN BBM ---
  const mergedBbmItems = useMemo(() => {
    return resolveActiveBbmUsageItems({
      usageItems,
      serverBbmItems,
      requests,
      localBbmOverrides,
      localNoTransOverrides
    });
  }, [serverBbmItems, usageItems, requests, localBbmOverrides, localNoTransOverrides]);

  const pendingBbmItems = useMemo(() => {
    return mergedBbmItems
      .filter(item => !isBbmItemVerified(item))
      .map(item => {
        const parentReq = requestMap.get((item.requestId || '').trim().toUpperCase());
        const userEmail = (parentReq?.userEmail || '').trim().toLowerCase();
        const prof = userEmail ? profileMap.get(userEmail) : undefined;
        const cleanPlat = sanitizePlatNomor(item.platNomorKendaraan || '');
        const platEntry = cleanPlat ? knownPlatIndex.get(cleanPlat) : undefined;
        const isMbp = (prof?.subDivisi || '').trim().toUpperCase() === 'MBP';
        const resolvedVehicleType: BbmVehicleType =
          platEntry?.vehicleType === 'Mobil' || platEntry?.vehicleType === 'Sepeda Motor'
            ? platEntry.vehicleType
            : isMbp && item.isGenset === false
              ? 'Mobil'
              : '';

        return {
          item,
          parentReq,
          userName: prof?.nama || parentReq?.userEmail || '-',
          userDivisi: prof?.divisi || '',
          userSubDivisi: prof?.subDivisi || '',
          isMbp,
          siteId: parentReq?.siteId || '-',
          cleanPlat,
          vehicleType: resolvedVehicleType,
          sortMs: parseUsageItemMs(item)
        };
      })
      .sort((a, b) => (sortOrder === 'desc' ? b.sortMs - a.sortMs : a.sortMs - b.sortMs));
  }, [mergedBbmItems, requestMap, profileMap, knownPlatIndex, sortOrder]);

  const unverifiedBbmCount = useMemo(
    () => pendingBbmItems.filter(row => isBbmItemUnverified(row.item)).length,
    [pendingBbmItems]
  );

  const failedBbmCount = useMemo(
    () => pendingBbmItems.filter(row => isBbmItemFailedVerification(row.item)).length,
    [pendingBbmItems]
  );

  const filteredBbmItems = useMemo(() => {
    const statusFiltered = pendingBbmItems.filter(row => {
      if (bbmStatusFilter === 'UNVERIFIED') {
        return isBbmItemUnverified(row.item);
      }
      if (bbmStatusFilter === 'FAILED') {
        return isBbmItemFailedVerification(row.item);
      }
      return true;
    });

    const q = deferredSearch.trim().toLowerCase();
    if (!q) return statusFiltered;
    return statusFiltered.filter(row => {
      const { item, userName, userDivisi, userSubDivisi, isMbp, siteId, cleanPlat, vehicleType } = row;
      const haystack = [
        item.id,
        item.requestId,
        row.parentReq?.status || '',
        getUidStatusMeta(row.parentReq?.status).label,
        siteId,
        userName,
        userDivisi,
        userSubDivisi,
        cleanPlat,
        vehicleType,
        item.keterangan,
        item.tanggalPenggunaan,
        String(item.nominal),
        item.bbmVerified || 'belum diverifikasi',
        item.noTransaksiBBM || '',
        item.isGenset === true
          ? 'bbm genset'
          : item.isGenset === false && !(isMbp && vehicleType === 'Sepeda Motor')
            ? 'bbm pickup'
            : ''
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [pendingBbmItems, bbmStatusFilter, deferredSearch]);

  const totalBbmItemsCount = mergedBbmItems.length;
  const totalVerifiedBbmCount = useMemo(
    () => mergedBbmItems.filter(isBbmItemVerified).length,
    [mergedBbmItems]
  );

  // --- TAB 2: VERIFIKASI BACKUP GENSET ---
  const pendingBackupActivities = useMemo(() => {
    return activities
      .filter(act => act.isBackup === true && act.backupVerified !== true)
      .map(act => {
        const prof = profileMap.get((act.userEmail || '').trim().toLowerCase());
        const actualCoords = parseCoords(act.coordinatesActual);
        const dbCoords = parseCoords(act.coordinatesDb);
        const deviationMeters =
          actualCoords && dbCoords ? calcDistanceMeters(actualCoords, dbCoords) : null;
        return {
          act,
          userName: prof?.nama || act.userEmail || '-',
          userDivisi: prof?.divisi || '',
          sortMs: parseDateMs(act),
          timeLabel: extractTimeLabel(act.createdAt || act.timestamp),
          actualCoords,
          deviationMeters
        };
      })
      .sort((a, b) => (sortOrder === 'desc' ? b.sortMs - a.sortMs : a.sortMs - b.sortMs));
  }, [activities, profileMap, sortOrder]);

  const filteredBackupItems = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    if (!q) return pendingBackupActivities;
    return pendingBackupActivities.filter(item => {
      const { act, userName, userDivisi } = item;
      const haystack = [
        act.id,
        act.siteId,
        act.siteName,
        act.userEmail,
        userName,
        userDivisi,
        act.platNomor,
        act.jenisKendaraan,
        act.keterangan,
        act.tanggal
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [pendingBackupActivities, deferredSearch]);

  const totalBackupActivities = useMemo(
    () => activities.filter(act => act.isBackup === true).length,
    [activities]
  );

  const totalVerifiedBackup = useMemo(
    () => activities.filter(act => act.isBackup === true && act.backupVerified === true).length,
    [activities]
  );

  if (!isOpen) return null;

  const handleVerifyBackupClick = async (act: UserActivity) => {
    setErrorMessage(null);
    setVerifyingIds(prev => ({ ...prev, [act.id]: true }));
    try {
      await onVerifyActivity(act);
      setLastVerifiedInfo(`Backup Genset ${act.siteId || act.id} (${formatDisplayDate(act.tanggal)}) berhasil diverifikasi.`);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Gagal memverifikasi aktivitas Backup Genset di Google Sheets.');
    } finally {
      setVerifyingIds(prev => {
        const next = { ...prev };
        delete next[act.id];
        return next;
      });
    }
  };

  const handleVerifyBbmClick = async (item: UsageReportItem) => {
    if (!onUpdateBbmVerified) return;
    setErrorMessage(null);
    setVerifyingIds(prev => ({ ...prev, [item.id]: true }));
    try {
      const existingNoTrans = String(item.noTransaksiBBM || '').trim();
      const manualNoTransFallback = existingNoTrans || 'MANUAL';
      await onUpdateBbmVerified(
        item,
        'Verified',
        existingNoTrans ? undefined : manualNoTransFallback
      );
      const itemKey = item.id.trim().toUpperCase();
      setLocalBbmOverrides(prev => ({ ...prev, [itemKey]: 'Verified' }));
      if (!existingNoTrans) {
        setLocalNoTransOverrides(prev => ({ ...prev, [itemKey]: manualNoTransFallback }));
      }
      setServerBbmItems(prev => {
        if (!prev) return prev;
        let found = false;
        const next = prev.map(u => {
          if (u.id.trim().toUpperCase() === itemKey) {
            found = true;
            return {
              ...u,
              bbmVerified: 'Verified',
              ...(!existingNoTrans ? { noTransaksiBBM: manualNoTransFallback } : {})
            };
          }
          return u;
        });
        return found
          ? next
          : [
              ...next,
              {
                ...item,
                bbmVerified: 'Verified',
                ...(!existingNoTrans ? { noTransaksiBBM: manualNoTransFallback } : {})
              }
            ];
      });
      setLastVerifiedInfo(
        `Pengisian BBM ${item.requestId} (${formatDisplayDate(item.tanggalPenggunaan)} · ${formatIDR(item.nominal)}) berhasil diverifikasi.`
      );
    } catch (err: any) {
      setErrorMessage(err?.message || 'Gagal memverifikasi pengisian BBM di Google Sheets.');
    } finally {
      setVerifyingIds(prev => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    }
  };

  const handleAiRecheckBbmClick = async (row: {
    item: UsageReportItem;
    vehicleType: BbmVehicleType;
    isMbp: boolean;
    cleanPlat: string;
  }) => {
    if (!onUpdateBbmVerified) return;
    const { item, vehicleType, isMbp, cleanPlat } = row;
    if (!item.buktiUrl && !item.buktiFileId) {
      setErrorMessage('Foto nota tidak tersedia untuk diperiksa ulang oleh AI.');
      return;
    }

    setErrorMessage(null);
    setAiCheckingIds(prev => ({ ...prev, [item.id]: true }));
    try {
      const res = await verifyBbmReceiptOnServer(
        {
          imageUrl: item.buktiUrl,
          fileId: item.buktiFileId,
          googleAccessToken: googleToken,
          nominalInput: item.nominal,
          tanggalInput: item.tanggalPenggunaan,
          platNomorInput: cleanPlat,
          vehicleType,
          isGenset: item.isGenset,
          isMbpUser: isMbp,
          itemId: item.id,
          requestId: item.requestId,
          spreadsheetId: effectiveSpreadsheetId,
          persistToSheet: true
        },
        { timeoutMs: 55000 }
      );

      if (!res.success || !res.bbmVerified) {
        setErrorMessage(
          res.reason || 'Pemeriksaan AI belum dapat membaca nota saat ini. Anda dapat meninjau nota secara manual lalu klik Verifikasi.'
        );
        return;
      }

      const detectedNoTrans = res.noTransaksiBBM || res.extracted?.noTransaksiNota || '';
      const detectedDisplay = formatBbmNoTransaksiDisplay(detectedNoTrans);
      await onUpdateBbmVerified(
        item,
        res.bbmVerified,
        detectedNoTrans || undefined,
        Boolean(res.persistedToSheet)
      );
      const itemKey = item.id.trim().toUpperCase();
      setLocalBbmOverrides(prev => ({ ...prev, [itemKey]: res.bbmVerified }));
      if (detectedNoTrans) {
        setLocalNoTransOverrides(prev => ({ ...prev, [itemKey]: detectedNoTrans }));
      }
      setServerBbmItems(prev => {
        if (!prev) return prev;
        let found = false;
        const next = prev.map(u => {
          if (u.id.trim().toUpperCase() === itemKey) {
            found = true;
            return {
              ...u,
              bbmVerified: res.bbmVerified,
              ...(detectedNoTrans ? { noTransaksiBBM: detectedNoTrans } : {})
            };
          }
          return u;
        });
        return found
          ? next
          : [
              ...next,
              {
                ...item,
                bbmVerified: res.bbmVerified,
                ...(detectedNoTrans ? { noTransaksiBBM: detectedNoTrans } : {})
              }
            ];
      });
      setLastVerifiedInfo(
        `Hasil AI untuk ${item.requestId} (${formatDisplayDate(item.tanggalPenggunaan)}): "${res.bbmVerified}"${detectedDisplay.noTransaksi ? ` (No. Trans: ${detectedDisplay.noTransaksi}${detectedDisplay.metaText ? ` • ${detectedDisplay.metaText}` : ''})` : ''} telah disimpan.`
      );
    } catch (err: any) {
      setErrorMessage(err?.message || 'Gagal menyimpan hasil cek AI ke Google Sheets.');
    } finally {
      setAiCheckingIds(prev => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    }
  };

  const handleRefreshClick = async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    setErrorMessage(null);
    try {
      const [fetchedBbm] = await Promise.all([
        fetchAllBbmUsageItems(effectiveSpreadsheetId, true),
        onRefresh ? onRefresh() : Promise.resolve()
      ]);
      if (Array.isArray(fetchedBbm)) {
        setServerBbmItems(fetchedBbm);
        onBbmItemsSynced?.(fetchedBbm);
      }
      setLocalBbmOverrides({});
      setLocalNoTransOverrides({});
    } catch (err: any) {
      setErrorMessage(err?.message || 'Gagal menyegarkan data dari Google Sheets.');
    } finally {
      setIsRefreshing(false);
    }
  };

  const displayedCount = activeTab === 'BBM' ? filteredBbmItems.length : filteredBackupItems.length;

  return createPortal(
    <div
      className="fixed inset-0 z-[100] bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-2.5 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="backup-verification-modal-title"
    >
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 bg-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="backup-verification-modal-title"
                className="font-display font-bold text-base sm:text-lg tracking-tight text-white truncate"
              >
                Verifikasi Pengisian BBM &amp; Backup Genset
              </h2>
              <p className="text-xs text-slate-300 tabular-nums mt-0.5">
                {activeTab === 'BBM'
                  ? `${pendingBbmItems.length} pengisian BBM (UID belum CLOSED) belum Verified · ${totalVerifiedBbmCount} dari ${totalBbmItemsCount} terverifikasi`
                  : `${pendingBackupActivities.length} backup menunggu verifikasi · ${totalVerifiedBackup} dari ${totalBackupActivities} aktivitas backup terverifikasi`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleRefreshClick}
              disabled={isRefreshing}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors disabled:opacity-60 cursor-pointer"
              title="Muat ulang data dari Google Sheets"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Sinkronkan</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
              aria-label="Tutup modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Sub-Menu Tabs */}
        <div className="px-5 pt-3 bg-slate-50 border-b border-slate-200 flex items-center gap-2 shrink-0 overflow-x-auto">
          <button
            type="button"
            onClick={() => {
              setActiveTab('BBM');
              setSearchQuery('');
              setErrorMessage(null);
            }}
            className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-bold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'BBM'
                ? 'border-amber-600 text-amber-800 bg-white rounded-t-xl'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Fuel className={`w-3.5 h-3.5 ${activeTab === 'BBM' ? 'text-amber-600' : 'text-slate-400'}`} />
            <span>Verifikasi Pengisian BBM</span>
            <span
              className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md tabular-nums ${
                pendingBbmItems.length > 0
                  ? 'bg-amber-100 text-amber-800'
                  : 'bg-emerald-100 text-emerald-800'
              }`}
            >
              {pendingBbmItems.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveTab('BACKUP');
              setSearchQuery('');
              setErrorMessage(null);
            }}
            className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-bold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'BACKUP'
                ? 'border-emerald-600 text-emerald-800 bg-white rounded-t-xl'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <ShieldCheck className={`w-3.5 h-3.5 ${activeTab === 'BACKUP' ? 'text-emerald-600' : 'text-slate-400'}`} />
            <span>Verifikasi Backup Genset</span>
            <span
              className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md tabular-nums ${
                pendingBackupActivities.length > 0
                  ? 'bg-amber-100 text-amber-800'
                  : 'bg-emerald-100 text-emerald-800'
              }`}
            >
              {pendingBackupActivities.length}
            </span>
          </button>
        </div>

        {/* Filter & Search Bar */}
        <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex flex-col gap-2.5 shrink-0">
          {activeTab === 'BBM' && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setBbmStatusFilter('ALL')}
                title="Semua Item UID"
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                  bbmStatusFilter === 'ALL'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
                    : 'bg-white text-slate-600 border-slate-200 hover:border-slate-300 hover:text-slate-900'
                }`}
              >
                <span>Semua</span>
                <span
                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md tabular-nums ${
                    bbmStatusFilter === 'ALL'
                      ? 'bg-white/20 text-white'
                      : 'bg-slate-100 text-slate-700'
                  }`}
                >
                  {pendingBbmItems.length}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setBbmStatusFilter('UNVERIFIED')}
                title="Untuk yang belum ada status verifikasi"
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                  bbmStatusFilter === 'UNVERIFIED'
                    ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
                    : 'bg-white text-slate-600 border-slate-200 hover:border-amber-300 hover:text-amber-800'
                }`}
              >
                <Clock className={`w-3.5 h-3.5 ${bbmStatusFilter === 'UNVERIFIED' ? 'text-amber-100' : 'text-amber-600'}`} />
                <span>Belum verifikasi</span>
                <span
                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md tabular-nums ${
                    bbmStatusFilter === 'UNVERIFIED'
                      ? 'bg-white/20 text-white'
                      : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {unverifiedBbmCount}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setBbmStatusFilter('FAILED')}
                title="Untuk item yang sudah verifikasi namun tidak Verified"
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                  bbmStatusFilter === 'FAILED'
                    ? 'bg-rose-600 text-white border-rose-600 shadow-xs'
                    : 'bg-white text-slate-600 border-slate-200 hover:border-rose-300 hover:text-rose-800'
                }`}
              >
                <AlertTriangle className={`w-3.5 h-3.5 ${bbmStatusFilter === 'FAILED' ? 'text-rose-100' : 'text-rose-600'}`} />
                <span>Gagal verifikasi</span>
                <span
                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md tabular-nums ${
                    bbmStatusFilter === 'FAILED'
                      ? 'bg-white/20 text-white'
                      : 'bg-rose-100 text-rose-800'
                  }`}
                >
                  {failedBbmCount}
                </span>
              </button>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder={
                  activeTab === 'BBM'
                    ? 'Cari UID, Site ID, petugas, plat nomor, nominal, status BBMVerified...'
                    : 'Cari Site ID, nama site, petugas, plat nomor, atau keterangan...'
                }
                className="w-full pl-9 pr-8 py-2 text-xs bg-white border border-slate-200 rounded-xl text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/15"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                  aria-label="Hapus pencarian"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center justify-between sm:justify-end gap-2">
              <span className="text-[11px] font-medium text-slate-500 tabular-nums">
                Menampilkan <strong className="text-slate-800">{displayedCount}</strong> data
              </span>
              <button
                type="button"
                onClick={() => setSortOrder(prev => (prev === 'desc' ? 'asc' : 'desc'))}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-slate-200 hover:border-slate-300 text-xs font-semibold text-slate-700 transition-colors cursor-pointer"
              >
                <ArrowUpDown className="w-3.5 h-3.5 text-slate-500" />
                {sortOrder === 'desc' ? 'Terbaru' : 'Terlama'}
              </button>
            </div>
          </div>
        </div>

        {/* Inline Feedback Banners */}
        {errorMessage && (
          <div className="mx-5 mt-3 px-3.5 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start justify-between gap-2 shrink-0">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMessage}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="text-rose-500 hover:text-rose-700 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {lastVerifiedInfo && !errorMessage && (
          <div className="mx-5 mt-3 px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>{lastVerifiedInfo}</span>
            </div>
            <button
              type="button"
              onClick={() => setLastVerifiedInfo(null)}
              className="text-emerald-600 hover:text-emerald-800 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5">
          {activeTab === 'BBM' ? (
            isLoadingBbmItems && mergedBbmItems.length === 0 ? (
              <div className="py-16 text-center max-w-md mx-auto">
                <Loader2 className="w-7 h-7 text-amber-600 animate-spin mx-auto mb-3" />
                <p className="text-xs font-semibold text-slate-600">
                  Memuat daftar laporan pengisian BBM dari database...
                </p>
              </div>
            ) : filteredBbmItems.length === 0 ? (
              <div className="py-16 text-center max-w-md mx-auto">
                <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto mb-3">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <h3 className="font-display font-bold text-sm text-slate-800">
                  {pendingBbmItems.length === 0
                    ? 'Semua Pengisian BBM Terverifikasi'
                    : bbmStatusFilter === 'UNVERIFIED' && !searchQuery
                      ? 'Tidak Ada Item Belum Verifikasi'
                      : bbmStatusFilter === 'FAILED' && !searchQuery
                        ? 'Tidak Ada Item Gagal Verifikasi'
                        : 'Tidak Ada Data yang Cocok'}
                </h3>
                <p className="text-xs text-slate-500 mt-1">
                  {pendingBbmItems.length === 0
                    ? 'Seluruh laporan pengisian BBM pada UID yang belum CLOSED sudah berstatus Verified.'
                    : bbmStatusFilter === 'UNVERIFIED' && !searchQuery
                      ? 'Seluruh item pengisian BBM sudah pernah diperiksa status verifikasinya.'
                      : bbmStatusFilter === 'FAILED' && !searchQuery
                        ? 'Tidak ada item pengisian BBM yang gagal verifikasi.'
                        : 'Coba ubah filter atau kata kunci pencarian untuk menemukan laporan pengisian BBM.'}
                </p>
              </div>
            ) : (
              <>
                {/* Desktop Table - Verifikasi Pengisian BBM */}
                <div className="hidden md:block border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full min-w-[780px] table-fixed text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                        <th className="py-2.5 px-3 w-[22%]">Tanggal &amp; UID</th>
                        <th className="py-2.5 px-3 w-[22%]">Petugas &amp; Kendaraan</th>
                        <th className="py-2.5 px-3 w-[30%]">Nominal, Keterangan &amp; Status</th>
                        <th className="py-2.5 px-3 w-[11%] text-center">Nota</th>
                        <th className="py-2.5 px-3 w-[15%] text-right">Aksi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {filteredBbmItems.map(row => {
                        const {
                          item,
                          userName,
                          userDivisi,
                          userSubDivisi,
                          isMbp,
                          siteId,
                          cleanPlat,
                          vehicleType
                        } = row;
                        const isVerifying = Boolean(verifyingIds[item.id]);
                        const isAiChecking = Boolean(aiCheckingIds[item.id]);
                        const currentStatus = getBbmFailureDisplayStatus(item);

                        return (
                          <tr
                            key={item.id}
                            className="hover:bg-slate-50/80 transition-colors align-top"
                          >
                            <td className="py-2.5 px-3">
                              <div className="font-semibold text-slate-900 tabular-nums">
                                {formatDisplayDate(item.tanggalPenggunaan)}
                              </div>
                              <div
                                className="text-[11px] font-mono font-bold text-indigo-700 mt-0.5 truncate"
                                title={item.requestId}
                              >
                                {item.requestId}
                              </div>
                              {(() => {
                                const uidStatus = getUidStatusMeta(row.parentReq?.status);
                                return (
                                  <div className="mt-1">
                                    <span
                                      className={`inline-flex items-center text-[9px] font-bold px-1.5 py-0.5 rounded border tracking-wide uppercase ${uidStatus.className}`}
                                      title={row.parentReq?.status ? `Status UID: ${row.parentReq.status}` : 'Data induk Pengajuan belum termuat'}
                                    >
                                      {uidStatus.label}
                                    </span>
                                  </div>
                                );
                              })()}
                              <div
                                className="text-[10px] text-slate-500 mt-1 break-words line-clamp-2"
                                title={siteId}
                              >
                                Site: <strong className="text-slate-700">{siteId}</strong>
                              </div>
                              <div
                                className="text-[10px] font-mono text-slate-400 mt-0.5 truncate"
                                title={item.id}
                              >
                                {item.id}
                              </div>
                            </td>

                            <td className="py-2.5 px-3">
                              <div className="font-semibold text-slate-900 truncate" title={userName}>
                                {userName}
                              </div>
                              {(userDivisi || userSubDivisi) && (
                                <div className="text-[11px] text-slate-500 mt-0.5 truncate">
                                  {[userDivisi, userSubDivisi].filter(Boolean).join(' · ')}
                                </div>
                              )}
                              <div className="mt-1.5 flex flex-wrap items-center gap-1">
                                {cleanPlat && (
                                  <span className="inline-flex items-center gap-1 text-[11px] font-mono font-bold text-slate-800 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded-md">
                                    <Car className="w-3 h-3 text-slate-500 shrink-0" />
                                    {cleanPlat}
                                  </span>
                                )}
                                {vehicleType && (
                                  <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200/80">
                                    {vehicleType}
                                  </span>
                                )}
                                {(item.isGenset === true ||
                                  (item.isGenset === false && !(isMbp && vehicleType === 'Sepeda Motor'))) && (
                                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                                    {item.isGenset ? 'BBM Genset' : 'BBM Pickup'}
                                  </span>
                                )}
                              </div>
                            </td>

                            <td className="py-2.5 px-3">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="font-bold text-slate-900 tabular-nums text-[13px]">
                                  {formatIDR(item.nominal)}
                                </span>
                                {currentStatus ? (
                                  <span
                                    className="inline-flex items-center gap-1 text-[10px] font-bold text-rose-700 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-md max-w-full"
                                    title={currentStatus}
                                  >
                                    <AlertTriangle className="w-3 h-3 text-rose-600 shrink-0" />
                                    <span className="break-words">{currentStatus}</span>
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-md">
                                    <Clock className="w-3 h-3 text-amber-600 shrink-0" />
                                    <span>Belum Diverifikasi</span>
                                  </span>
                                )}
                                {item.noTransaksiBBM && (() => {
                                  const noTransDisplay = formatBbmNoTransaksiDisplay(item.noTransaksiBBM);
                                  return (
                                    <span
                                      className="inline-flex items-center gap-1 text-[10px] font-mono font-semibold text-slate-600 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded max-w-full"
                                      title={noTransDisplay.tooltipText}
                                    >
                                      <span className="truncate">
                                        No. Trans: {noTransDisplay.noTransaksi}
                                        {noTransDisplay.metaText ? ` • ${noTransDisplay.metaText}` : ''}
                                      </span>
                                    </span>
                                  );
                                })()}
                              </div>
                              {item.keterangan && (
                                <p
                                  className="text-[11px] text-slate-600 mt-1 leading-snug whitespace-pre-line break-words line-clamp-3"
                                  title={item.keterangan}
                                >
                                  {item.keterangan}
                                </p>
                              )}
                            </td>

                            <td className="py-2.5 px-2 text-center">
                              {item.buktiUrl || item.buktiFileId ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onPreviewDocument?.({
                                      url: item.buktiUrl,
                                      fileId: item.buktiFileId,
                                      title: `Nota BBM - ${item.requestId} (${cleanPlat || formatDisplayDate(item.tanggalPenggunaan)})`
                                    })
                                  }
                                  className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:border-indigo-300 hover:text-indigo-700 text-slate-700 text-[11px] font-semibold transition-colors whitespace-nowrap cursor-pointer"
                                >
                                  <FileText className="w-3.5 h-3.5 shrink-0" />
                                  <span>Nota</span>
                                </button>
                              ) : (
                                <span className="text-[11px] text-slate-400">Tidak ada</span>
                              )}
                            </td>

                            <td className="py-2.5 px-3 text-right">
                              <div className="inline-flex flex-col items-end gap-1">
                                <button
                                  type="button"
                                  onClick={() => handleVerifyBbmClick(item)}
                                  disabled={isVerifying || isAiChecking || !onUpdateBbmVerified}
                                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold shadow-xs transition-colors disabled:opacity-60 whitespace-nowrap cursor-pointer"
                                >
                                  {isVerifying ? (
                                    <>
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      Menyimpan...
                                    </>
                                  ) : (
                                    <>
                                      <CheckCircle2 className="w-3.5 h-3.5" />
                                      Verifikasi
                                    </>
                                  )}
                                </button>

                                {(item.buktiUrl || item.buktiFileId) && (
                                  <button
                                    type="button"
                                    onClick={() => handleAiRecheckBbmClick(row)}
                                    disabled={isVerifying || isAiChecking || !onUpdateBbmVerified}
                                    className="inline-flex items-center justify-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200/80 text-[11px] font-semibold transition-colors disabled:opacity-60 whitespace-nowrap cursor-pointer"
                                    title="Jalankan pembacaan ulang nota BBM menggunakan AI Hybrid"
                                  >
                                    {isAiChecking ? (
                                      <>
                                        <Loader2 className="w-3 h-3 animate-spin" />
                                        Memeriksa AI...
                                      </>
                                    ) : (
                                      <>
                                        <Sparkles className="w-3 h-3" />
                                        Cek AI
                                      </>
                                    )}
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Card List - Verifikasi Pengisian BBM */}
                <div className="md:hidden space-y-3">
                  {filteredBbmItems.map(row => {
                    const {
                      item,
                      userName,
                      userDivisi,
                      userSubDivisi,
                      isMbp,
                      siteId,
                      cleanPlat,
                      vehicleType
                    } = row;
                    const isVerifying = Boolean(verifyingIds[item.id]);
                    const isAiChecking = Boolean(aiCheckingIds[item.id]);
                    const currentStatus = getBbmFailureDisplayStatus(item);

                    return (
                      <div
                        key={item.id}
                        className="bg-white border border-slate-200 rounded-xl p-3.5 shadow-xs space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-mono font-bold text-xs text-indigo-700">
                              {item.requestId}
                            </div>
                            {(() => {
                              const uidStatus = getUidStatusMeta(row.parentReq?.status);
                              return (
                                <div className="mt-0.5">
                                  <span
                                    className={`inline-flex items-center text-[9px] font-bold px-1.5 py-0.5 rounded border tracking-wide uppercase ${uidStatus.className}`}
                                  >
                                    {uidStatus.label}
                                  </span>
                                </div>
                              );
                            })()}
                            <div className="text-[11px] text-slate-600 truncate mt-0.5">
                              Site: <strong className="text-slate-800">{siteId}</strong>
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="text-xs font-bold text-slate-900 tabular-nums">
                              {formatIDR(item.nominal)}
                            </div>
                            <div className="text-[10px] font-semibold text-slate-500 tabular-nums">
                              {formatDisplayDate(item.tanggalPenggunaan)}
                            </div>
                          </div>
                        </div>

                        <div className="pt-2 border-t border-slate-100 space-y-1.5 text-xs">
                          <div className="font-semibold text-slate-800">
                            {userName}
                            {(userDivisi || userSubDivisi) && (
                              <span className="font-normal text-slate-500">
                                {' '}
                                &ndash; {[userDivisi, userSubDivisi].filter(Boolean).join(' · ')}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            {cleanPlat && (
                              <span className="inline-flex items-center gap-1 text-[11px] font-mono font-bold text-slate-800 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-md">
                                <Car className="w-3 h-3 text-slate-500" />
                                {cleanPlat}
                              </span>
                            )}
                            {vehicleType && (
                              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200/80">
                                {vehicleType}
                              </span>
                            )}
                            {(item.isGenset === true ||
                              (item.isGenset === false && !(isMbp && vehicleType === 'Sepeda Motor'))) && (
                              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                                {item.isGenset ? 'BBM Genset' : 'BBM Pickup'}
                              </span>
                            )}
                          </div>

                          {item.keterangan && (
                            <p className="text-slate-700 leading-relaxed whitespace-pre-line">
                              {item.keterangan}
                            </p>
                          )}

                          <div className="flex flex-wrap items-center gap-1.5">
                            {currentStatus ? (
                              <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-rose-700 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-lg">
                                <AlertTriangle className="w-3 h-3 text-rose-600 shrink-0" />
                                <span>{currentStatus}</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-lg">
                                <Clock className="w-3 h-3 text-amber-600 shrink-0" />
                                <span>Belum Diverifikasi (Kosong)</span>
                              </span>
                            )}
                            {item.noTransaksiBBM && (() => {
                              const noTransDisplay = formatBbmNoTransaksiDisplay(item.noTransaksiBBM);
                              return (
                                <span
                                  className="inline-flex items-center gap-1 text-[10px] font-mono font-semibold text-slate-600 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-lg max-w-full"
                                  title={noTransDisplay.tooltipText}
                                >
                                  <span className="truncate">
                                    No. Trans: {noTransDisplay.noTransaksi}
                                    {noTransDisplay.metaText ? ` • ${noTransDisplay.metaText}` : ''}
                                  </span>
                                </span>
                              );
                            })()}
                          </div>
                        </div>

                        <div className="pt-2.5 border-t border-slate-100 flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-1.5">
                            {item.buktiUrl || item.buktiFileId ? (
                              <button
                                type="button"
                                onClick={() =>
                                  onPreviewDocument?.({
                                    url: item.buktiUrl,
                                    fileId: item.buktiFileId,
                                    title: `Nota BBM - ${item.requestId} (${cleanPlat || formatDisplayDate(item.tanggalPenggunaan)})`
                                  })
                                }
                                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 text-[11px] font-semibold cursor-pointer"
                              >
                                <FileText className="w-3.5 h-3.5" />
                                Lihat Nota
                              </button>
                            ) : (
                              <span className="text-[11px] text-slate-400">Tanpa nota</span>
                            )}

                            {(item.buktiUrl || item.buktiFileId) && (
                              <button
                                type="button"
                                onClick={() => handleAiRecheckBbmClick(row)}
                                disabled={isVerifying || isAiChecking || !onUpdateBbmVerified}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-200/80 text-[11px] font-semibold disabled:opacity-60 cursor-pointer"
                              >
                                {isAiChecking ? (
                                  <>
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                    AI...
                                  </>
                                ) : (
                                  <>
                                    <Sparkles className="w-3 h-3" />
                                    Cek AI
                                  </>
                                )}
                              </button>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => handleVerifyBbmClick(item)}
                            disabled={isVerifying || isAiChecking || !onUpdateBbmVerified}
                            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition-colors disabled:opacity-60 cursor-pointer"
                          >
                            {isVerifying ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                Menyimpan...
                              </>
                            ) : (
                              <>
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                Verifikasi
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )
          ) : filteredBackupItems.length === 0 ? (
            <div className="py-16 text-center max-w-md mx-auto">
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto mb-3">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <h3 className="font-display font-bold text-sm text-slate-800">
                {pendingBackupActivities.length === 0
                  ? 'Semua Backup Genset Terverifikasi'
                  : 'Tidak Ada Data yang Cocok'}
              </h3>
              {pendingBackupActivities.length > 0 && (
                <p className="text-xs text-slate-500 mt-1">
                  Coba ubah kata kunci pencarian untuk menemukan aktivitas backup genset.
                </p>
              )}
            </div>
          ) : (
            <>
              {/* Desktop Table - Verifikasi Backup Genset */}
              <div className="hidden md:block border border-slate-200 rounded-xl overflow-hidden">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      <th className="py-3 px-4 w-36">Tanggal &amp; Waktu</th>
                      <th className="py-3 px-4 w-52">Site</th>
                      <th className="py-3 px-4">Petugas &amp; Keterangan</th>
                      <th className="py-3 px-4 w-32 text-center">Bukti</th>
                      <th className="py-3 px-4 w-36 text-right">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {filteredBackupItems.map(({ act, userName, userDivisi, timeLabel, actualCoords, deviationMeters }) => {
                      const isVerifying = Boolean(verifyingIds[act.id]);
                      return (
                        <tr
                          key={act.id}
                          className="hover:bg-slate-50/80 transition-colors align-top"
                        >
                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <div className="font-semibold text-slate-900 tabular-nums">
                              {formatDisplayDate(act.tanggal)}
                            </div>
                            {timeLabel && (
                              <div className="text-[11px] text-slate-500 tabular-nums mt-0.5 flex items-center gap-1">
                                <Clock className="w-3 h-3 text-slate-400" />
                                {timeLabel}
                              </div>
                            )}
                            <div className="text-[10px] font-mono text-slate-400 mt-1">
                              {act.id}
                            </div>
                          </td>

                          <td className="py-3.5 px-4">
                            <div className="font-bold text-slate-900">{act.siteId || '-'}</div>
                            <div className="text-[11px] text-slate-600 mt-0.5 leading-snug">
                              {act.siteName || '-'}
                            </div>
                            {(act.platNomor || act.jenisKendaraan) && (
                              <div className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 bg-slate-100 px-2 py-0.5 rounded-md">
                                <Car className="w-3 h-3 text-slate-500" />
                                <span>
                                  {[act.jenisKendaraan, act.platNomor].filter(Boolean).join(' · ')}
                                </span>
                              </div>
                            )}
                          </td>

                          <td className="py-3.5 px-4">
                            <div className="font-semibold text-slate-900">
                              {userName}
                              {userDivisi && (
                                <span className="font-normal text-slate-500"> &ndash; {userDivisi}</span>
                              )}
                            </div>
                            {actualCoords && (
                              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 tabular-nums">
                                <a
                                  href={buildGoogleMapsUrl(actualCoords)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-indigo-600 hover:text-indigo-800 hover:underline font-medium"
                                  title="Buka titik koordinat di Google Maps"
                                >
                                  <MapPin className="w-3 h-3 shrink-0" />
                                  {actualCoords.lat.toFixed(6)}, {actualCoords.lng.toFixed(6)}
                                </a>
                                {deviationMeters !== null && (
                                  <span className="text-slate-400">
                                    &middot; deviasi {deviationMeters.toLocaleString('id-ID')} m
                                  </span>
                                )}
                              </div>
                            )}
                            {act.keterangan && (
                              <p className="text-slate-700 mt-1.5 leading-relaxed whitespace-pre-line">
                                {act.keterangan}
                              </p>
                            )}
                            {act.indikasiFake && (
                              <div className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-md">
                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                Indikasi GPS anomali{act.fakeReason ? `: ${act.fakeReason}` : ''}
                              </div>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-center">
                            {act.buktiUrl ? (
                              <button
                                type="button"
                                onClick={() =>
                                  onPreviewDocument?.({
                                    url: act.buktiUrl,
                                    fileId: act.buktiFileId,
                                    title: `Bukti Backup Genset - ${act.siteId || act.id}`
                                  })
                                }
                                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:border-indigo-300 hover:text-indigo-700 text-slate-700 text-[11px] font-semibold transition-colors cursor-pointer"
                              >
                                <ImageIcon className="w-3.5 h-3.5" />
                                Lihat Foto
                              </button>
                            ) : (
                              <span className="text-[11px] text-slate-400">Tidak ada</span>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => handleVerifyBackupClick(act)}
                              disabled={isVerifying}
                              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs transition-colors disabled:opacity-60 cursor-pointer"
                            >
                              {isVerifying ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  Menyimpan...
                                </>
                              ) : (
                                <>
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                  Verifikasi
                                </>
                              )}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Card List - Verifikasi Backup Genset */}
              <div className="md:hidden space-y-3">
                {filteredBackupItems.map(({ act, userName, userDivisi, timeLabel, actualCoords, deviationMeters }) => {
                  const isVerifying = Boolean(verifyingIds[act.id]);
                  return (
                    <div
                      key={act.id}
                      className="bg-white border border-slate-200 rounded-xl p-3.5 shadow-xs space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-bold text-xs text-slate-900">{act.siteId || '-'}</div>
                          <div className="text-[11px] text-slate-600 truncate">{act.siteName || '-'}</div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="text-[11px] font-semibold text-slate-800 tabular-nums">
                            {formatDisplayDate(act.tanggal)}
                          </div>
                          {timeLabel && (
                            <div className="text-[10px] text-slate-500 tabular-nums">{timeLabel}</div>
                          )}
                        </div>
                      </div>

                      <div className="pt-2 border-t border-slate-100 space-y-1.5 text-xs">
                        <div className="font-semibold text-slate-800">
                          {userName}
                          {userDivisi && <span className="font-normal text-slate-500"> &ndash; {userDivisi}</span>}
                        </div>

                        {(act.platNomor || act.jenisKendaraan) && (
                          <div className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 bg-slate-100 px-2 py-0.5 rounded-md">
                            <Car className="w-3 h-3 text-slate-500" />
                            {[act.jenisKendaraan, act.platNomor].filter(Boolean).join(' · ')}
                          </div>
                        )}

                        {actualCoords && (
                          <div className="flex flex-wrap items-center gap-x-2 text-[11px] tabular-nums">
                            <a
                              href={buildGoogleMapsUrl(actualCoords)}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-indigo-600 hover:underline font-medium"
                            >
                              <MapPin className="w-3 h-3 shrink-0" />
                              {actualCoords.lat.toFixed(6)}, {actualCoords.lng.toFixed(6)}
                            </a>
                            {deviationMeters !== null && (
                              <span className="text-slate-400">
                                &middot; deviasi {deviationMeters.toLocaleString('id-ID')} m
                              </span>
                            )}
                          </div>
                        )}

                        {act.keterangan && (
                          <p className="text-slate-700 leading-relaxed whitespace-pre-line">
                            {act.keterangan}
                          </p>
                        )}

                        {act.indikasiFake && (
                          <div className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-md">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            Indikasi GPS anomali{act.fakeReason ? `: ${act.fakeReason}` : ''}
                          </div>
                        )}
                      </div>

                      <div className="pt-2.5 border-t border-slate-100 flex items-center justify-between gap-2">
                        {act.buktiUrl ? (
                          <button
                            type="button"
                            onClick={() =>
                              onPreviewDocument?.({
                                url: act.buktiUrl,
                                fileId: act.buktiFileId,
                                title: `Bukti Backup Genset - ${act.siteId || act.id}`
                              })
                            }
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 text-[11px] font-semibold cursor-pointer"
                          >
                            <ImageIcon className="w-3.5 h-3.5" />
                            Lihat Foto
                          </button>
                        ) : (
                          <span className="text-[11px] text-slate-400">Tanpa foto bukti</span>
                        )}

                        <button
                          type="button"
                          onClick={() => handleVerifyBackupClick(act)}
                          disabled={isVerifying}
                          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition-colors disabled:opacity-60 cursor-pointer"
                        >
                          {isVerifying ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              Menyimpan...
                            </>
                          ) : (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Verifikasi
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
