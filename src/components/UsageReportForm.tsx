/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useBackHandler } from '../hooks/useBackHandler';
import { BudgetRequest, UsageReportItem, ItemStatus, RequestStatus, Role, SiteInfo, UserActivity, ArchivedActivityRecord, UserProfile, ItemReviewHistory, KategoriLaporanRow, formatTimestamp } from '../types';
import { ItemHistoryModal } from './ItemHistoryModal';
import { ReviewBbmActivityModal } from './ReviewBbmActivityModal';
import { KategoriLaporanEditModal, KategoriEditGroupState } from './KategoriLaporanEditModal';
import { ZoomableImage } from './ZoomableImage';
import { FormProgressOverlay } from './FormProgressOverlay';
import { uploadReceiptFile, parseNumericValue, getCachedClosedUsageItems, fetchUsageItemsForUid, getStoredSpreadsheetId, SPREADSHEET_ID } from '../lib/googleApi';
import { fetchArchivedActivities, hasNonFinancialArchivesCached } from '../lib/archiveClient';
import { sanitizePlatNomor, buildKnownPlatIndex, KnownPlatRecord } from '../lib/platNomorUtils';
import { PlatNomorSmartInput } from './PlatNomorSmartInput';
import { BbmVehicleType } from '../lib/bbmReceiptVerificationLogic';
import { triggerPostSaveBbmVerification } from '../lib/bbmReceiptVerifier';
import { triggerPostSaveNonBbmVerification } from '../lib/nonBbmReceiptVerifier';
import { triggerKategoriLaporanSyncForItem, fetchKategoriLaporanRows } from '../lib/kategoriLaporanClient';
import {
  classifyNonBbmVerifiedStatus,
  isNonBbmTollDuplicateStatus,
  parseNonBbmDetail,
} from '../lib/nonBbmReceiptVerificationLogic';
import {
  CATEGORY_MAP,
  STANDARD_EXPENSE_CATEGORIES,
  classifyTextWithRules,
  compileCategoryRules,
  getExpenseCategoryLabel,
  normalizeExpenseCategoryCode,
} from '../lib/expenseCategoryRules';
import { classifyUsageItemReceiptAi } from '../lib/userReceiptAiSummary';
import { isRegularOpRequest, canUserDeleteOpUsageItem } from '../lib/opItemDeleteLogic';
import { OfflineUsageItem } from '../lib/offlineReportStorage';
import {
  Plus, Calendar, Coins, FileText, UploadCloud, AlertCircle, CheckCircle2,
  XCircle, ExternalLink, Send, Trash2, Edit2, Edit3, Info, Loader2, Camera, X, Eye, Video,
  MessageSquare, MapPin, Compass, ClipboardList, AlertTriangle, Clock, Fuel, Check, ShieldCheck, History, Paperclip, RefreshCw, Tags, Archive
} from 'lucide-react';

const FINANCE_LAYER1_RULES = compileCategoryRules();

const FINANCE_KATEGORI_SUMBER_LABEL: Record<string, string> = {
  AUTO_BBM: 'Auto BBM',
  AI_FOTO: 'AI Foto',
  TEKS_LAPIS_1: 'Teks Lapis 1',
  BELAJAR_MANUAL: 'Belajar Manual',
  MANUAL: 'Manual',
};

const FINANCE_KATEGORI_SUMBER_BADGE: Record<string, string> = {
  AUTO_BBM: 'bg-amber-50 text-amber-800 border-amber-200',
  AI_FOTO: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  TEKS_LAPIS_1: 'bg-teal-50 text-teal-800 border-teal-200',
  BELAJAR_MANUAL: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  MANUAL: 'bg-violet-50 text-violet-800 border-violet-200',
};

const FINANCE_KATEGORI_STATUS_BADGE: Record<string, string> = {
  SESUAI: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  SELISIH: 'bg-rose-50 text-rose-800 border-rose-200',
  PERLU_CEK: 'bg-amber-50 text-amber-800 border-amber-200',
};

function inferFinanceSubItemCategoryLabel(
  sub: { jenis?: string; kategori?: string; catatan?: string; isToll?: boolean },
  parentKeterangan?: string,
  isSingleSubItem?: boolean
): string {
  if (sub.isToll) return CATEGORY_MAP.TOLL.label;
  let code = normalizeExpenseCategoryCode(sub.kategori);
  if (!code || code === 'LAINNYA') {
    const subMatch = classifyTextWithRules(
      `${sub.jenis || ''} ${sub.catatan || ''}`.trim(),
      FINANCE_LAYER1_RULES
    );
    if (subMatch.categories.length === 1) {
      code = subMatch.categories[0];
    } else if (isSingleSubItem && parentKeterangan) {
      const parentMatch = classifyTextWithRules(parentKeterangan, FINANCE_LAYER1_RULES);
      if (parentMatch.categories.length === 1) {
        code = parentMatch.categories[0];
      }
    }
  }
  return getExpenseCategoryLabel(code || 'LAINNYA');
}

function buildFinanceKategoriDraftEntries(item: UsageReportItem) {
  const expectedNominal = Math.max(0, Math.round(Number(item.nominal) || 0));

  if (item.isBBM) {
    return [
      {
        key: `bbm-${Date.now()}`,
        keterangan:
          String(item.keterangan || '').trim() ||
          (item.isGenset ? 'Pengisian BBM Genset' : 'Pengisian BBM Kendaraan'),
        kategori: CATEGORY_MAP.BBM.label,
        nominal: String(expectedNominal),
      },
    ];
  }

  const parsedDetail = parseNonBbmDetail(item.nonBbmDetail);
  const validSubItems = (parsedDetail?.items || []).filter(
    (sub) => !sub.isPartialEdge && (Number(sub.nominal) || 0) > 0
  );

  if (validSubItems.length > 0) {
    const entries = validSubItems.map((sub, idx, arr) => ({
      key: `fin-ai-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      keterangan: String(sub.jenis || '').trim() || item.keterangan || '-',
      kategori: inferFinanceSubItemCategoryLabel(sub, item.keterangan, arr.length === 1),
      nominal: String(Math.max(0, Math.round(Number(sub.nominal) || 0))),
    }));
    const sumAi = entries.reduce((s, e) => s + (Number(e.nominal) || 0), 0);
    const diff = expectedNominal - sumAi;
    if (expectedNominal > 0 && diff > 100) {
      entries.push({
        key: `fin-ai-diff-${Math.random().toString(36).slice(2, 7)}`,
        keterangan: `Selisih belum terbaca (${item.keterangan || '-'})`,
        kategori: 'Lainnya',
        nominal: String(diff),
      });
    }
    return entries;
  }

  const l1Match = classifyTextWithRules(item.keterangan || '', FINANCE_LAYER1_RULES);
  const guessedKat =
    l1Match.categories.length === 1 ? CATEGORY_MAP[l1Match.categories[0]].label : 'Lainnya';
  return [
    {
      key: `fin-manual-${Date.now()}`,
      keterangan: item.keterangan || '-',
      kategori: guessedKat,
      nominal: String(expectedNominal),
    },
  ];
}

// Helper to parse coordinate string and calculate Haversine distance
function parseCoords(coordStr: string): { lat: number; lng: number } | null {
  if (!coordStr) return null;
  const clean = coordStr.replace(/[()\[\]]/g, '').trim();
  const parts = clean.split(/[\s,]+/);
  if (parts.length >= 2) {
    const lat = parseFloat(parts[0]);
    const lng = parseFloat(parts[1]);
    if (!isNaN(lat) && !isNaN(lng)) {
      return { lat, lng };
    }
  }
  return null;
}

function getDistanceInMeters(coordStr1: string, coordStr2: string): number | null {
  const c1 = parseCoords(coordStr1);
  const c2 = parseCoords(coordStr2);
  if (!c1 || !c2) return null;

  const R = 6371e3; // Earth radius in meters
  const phi1 = (c1.lat * Math.PI) / 180;
  const phi2 = (c2.lat * Math.PI) / 180;
  const deltaPhi = ((c2.lat - c1.lat) * Math.PI) / 180;
  const deltaLambda = ((c2.lng - c1.lng) * Math.PI) / 180;

  const a =
    Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c; // in meters
}

function normalizeUsageActivityDateYmd(value?: string): string {
  const str = String(value || '').trim();
  if (!str) return '';
  const ymdMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (ymdMatch) {
    return `${ymdMatch[1]}-${ymdMatch[2].padStart(2, '0')}-${ymdMatch[3].padStart(2, '0')}`;
  }
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmyMatch) {
    return `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
  }
  return str.slice(0, 10);
}

interface UsageReportFormProps {
  request: BudgetRequest;
  items: UsageReportItem[];
  googleToken: string;
  driveFolderId: string;
  onAddItem: (item: UsageReportItem) => Promise<void>;
  onUpdateItem: (item: UsageReportItem) => Promise<void>;
  onDeleteItem: (itemId: string, deleteAssociatedRequest?: boolean) => Promise<void>;
  onSubmitReport?: (request: BudgetRequest) => Promise<void>;
  onSubmitReview?: (
    updatedItems: { itemId: string; status: ItemStatus; comment: string }[],
    nextRequestStatus: RequestStatus,
    targetReq?: BudgetRequest
  ) => Promise<void>;
  onClose: () => void;
  role?: Role;
  onAuthError?: () => void;
  sites?: SiteInfo[];
  activities?: UserActivity[];
  profiles?: UserProfile[];
  requests?: BudgetRequest[];
  histories?: ItemReviewHistory[];
  onPreviewDocument?: (doc: { url: string; fileId?: string; title?: string }) => void;
  userProfile?: UserProfile;
  offlineUsageItems?: OfflineUsageItem[];
  onRefreshOfflineQueues?: () => void;
  onSyncOffline?: () => Promise<void>;
  isSyncingOffline?: boolean;
  onPostSaveBbmVerified?: (
    item: UsageReportItem,
    bbmVerified: string,
    persistedToSheet: boolean,
    noTransaksiBBM?: string
  ) => void;
  onPostSaveNonBbmVerified?: (
    item: UsageReportItem,
    nonBbmVerified: string,
    persistedToSheet: boolean,
    nonBbmDetail?: string,
    noTransaksiBBM?: string
  ) => void;
  readOnlyArchive?: boolean;
  archiveFileName?: string;
  archiveCutoffDate?: string;
}

export const UsageReportForm: React.FC<UsageReportFormProps> = ({
  request,
  items,
  googleToken,
  driveFolderId,
  onAddItem,
  onUpdateItem,
  onDeleteItem,
  onSubmitReport,
  onSubmitReview,
  onClose,
  role = Role.USER,
  onAuthError,
  sites = [],
  activities = [],
  profiles = [],
  requests = [],
  histories = [],
  onPreviewDocument,
  userProfile,
  offlineUsageItems = [],
  onRefreshOfflineQueues,
  onSyncOffline,
  isSyncingOffline = false,
  onPostSaveBbmVerified,
  onPostSaveNonBbmVerified,
  readOnlyArchive = false,
  archiveFileName,
  archiveCutoffDate
}) => {
  const isUserRole = role === Role.USER;
  const normalizedUserSubDivisi = (userProfile?.subDivisi || '').trim().toUpperCase();
  const isMbpUser = isUserRole && normalizedUserSubDivisi === 'MBP';

  // Extract and match site IDs from request.siteId. Format is "XXXNNN" (3 letters, 3 digits)
  const siteIdRegex = /[A-Za-z]{3}\d{3}/g;
  const regexMatches = request.siteId.match(siteIdRegex) || [];
  const uniqueMatches = Array.from(new Set(regexMatches.map(m => m.toUpperCase())));
  const parsedIds = uniqueMatches.length > 0 ? uniqueMatches : (request.siteId.trim() ? [request.siteId.trim().toUpperCase()] : []);
  const isMultipleSites = parsedIds.length > 1;

  const siteResults = parsedIds.map(id => {
    const found = sites.find(s => s.siteId.toUpperCase().trim() === id);
    return {
      id,
      found: !!found,
      siteName: found ? found.siteName : null,
      coordinates: found ? found.coordinates : null
    };
  });
  const someFound = siteResults.some(r => r.found);

  // Filter items for this request UID, including offline draft items
  const offlineMapped: UsageReportItem[] = (offlineUsageItems || [])
    .filter(o => o.requestId === request.id)
    .map(o => ({
      id: o.id,
      requestId: o.requestId,
      tanggalPenggunaan: o.tanggalPenggunaan,
      nominal: o.nominal,
      keterangan: o.keterangan,
      buktiUrl: o.photoDataUrl,
      statusManager: ItemStatus.PENDING,
      managerComment: 'Tersimpan di HP (Belum Disinkronkan)',
      statusAdmin: ItemStatus.PENDING,
      adminComment: 'Tersimpan di HP (Belum Disinkronkan)',
      updatedAt: o.timestamp,
      timestamp: o.timestamp,
      isOfflineDraft: true
    } as any));

  const [closedDetailItems, setClosedDetailItems] = useState<UsageReportItem[] | null>(() => {
    if (!readOnlyArchive && request.status === RequestStatus.CLOSED) {
      const cached = getCachedClosedUsageItems(request.id);
      if (cached && cached.length > 0) return cached;
    }
    return null;
  });
  const [isLoadingClosedItems, setIsLoadingClosedItems] = useState(false);

  useEffect(() => {
    if (!readOnlyArchive && request.status === RequestStatus.CLOSED) {
      const cached = getCachedClosedUsageItems(request.id);
      if (cached && cached.length > 0) {
        setClosedDetailItems(cached);
        return;
      }

      let isMounted = true;
      setIsLoadingClosedItems(true);
      fetchUsageItemsForUid(googleToken, SPREADSHEET_ID, request.id)
        .then(fetched => {
          if (isMounted && fetched && fetched.length > 0) {
            setClosedDetailItems(fetched);
          }
        })
        .catch(err => {
          console.warn('[UsageReportForm] Failed to load on-demand closed items:', err);
        })
        .finally(() => {
          if (isMounted) setIsLoadingClosedItems(false);
        });

      return () => {
        isMounted = false;
      };
    }
  }, [request.id, request.status, googleToken, readOnlyArchive]);

  const baseItems = (!readOnlyArchive && request.status === RequestStatus.CLOSED && closedDetailItems && closedDetailItems.length > 0)
    ? closedDetailItems
    : items.filter(item => item.requestId === request.id);

  const currentItems = readOnlyArchive ? baseItems : [...baseItems, ...offlineMapped];

  // Check if the user associated with this UID request has BBM Duren Sawit access and Mobile mandatory setting
  const requesterProfile = profiles.find(p => p.email.toLowerCase() === request.userEmail.toLowerCase());
  const isRequesterManagerOrFinance = requesterProfile?.role === Role.MANAGER || requesterProfile?.role === Role.FINANCE;
  const hasBbmAccess = requesterProfile?.aksesBBM === true || [
    'TRUE', 'YA', '1', 'BENAR', 'YES', 'Y', 'AKTIF', 'ACTIVE', 'CENTANG', 'V', '✓'
  ].includes(String(requesterProfile?.aksesBBM ?? '').trim().toUpperCase());
  const isMobileUser = requesterProfile?.mobile === true ||
    String(requesterProfile?.mobile).trim().toUpperCase() === 'TRUE' ||
    String(requesterProfile?.mobile).trim().toUpperCase() === 'YA' ||
    String(requesterProfile?.mobile).trim() === '1';

  // Track BBM popup item view state
  const [viewingBbmItem, setViewingBbmItem] = useState<{ item: UsageReportItem; date: string; userEmail: string; userName: string } | null>(null);
  const [reviewBbmItem, setReviewBbmItem] = useState<UsageReportItem | null>(null);

  // Role FINANCE only: cached KategoriLaporan rows + editor modal state
  const [financeKategoriRows, setFinanceKategoriRows] = useState<KategoriLaporanRow[]>([]);
  const [isLoadingFinanceKategori, setIsLoadingFinanceKategori] = useState(false);
  const [editingFinanceKategoriGroup, setEditingFinanceKategoriGroup] = useState<KategoriEditGroupState | null>(null);
  const [financeKategoriNotice, setFinanceKategoriNotice] = useState<string | null>(null);

  useEffect(() => {
    if (role !== Role.FINANCE || readOnlyArchive) return;
    let active = true;
    setIsLoadingFinanceKategori(true);
    fetchKategoriLaporanRows(SPREADSHEET_ID)
      .then((rows) => {
        if (active) setFinanceKategoriRows(rows);
      })
      .catch((err) => {
        console.warn('[UsageReportForm] Failed to load KategoriLaporan for Finance:', err);
      })
      .finally(() => {
        if (active) setIsLoadingFinanceKategori(false);
      });
    return () => {
      active = false;
    };
  }, [role, request.id, readOnlyArchive]);

  const financeKategoriRowsByItemId = useMemo(() => {
    const map = new Map<string, KategoriLaporanRow[]>();
    if (role !== Role.FINANCE) return map;
    for (const row of financeKategoriRows) {
      const key = String(row.itemId || '').trim().toUpperCase();
      if (!key) continue;
      const list = map.get(key);
      if (list) list.push(row);
      else map.set(key, [row]);
    }
    return map;
  }, [role, financeKategoriRows]);

  const openFinanceKategoriEditor = (item: UsageReportItem, recordedRows: KategoriLaporanRow[]) => {
    const expectedNominal = Math.max(0, Math.round(Number(item.nominal) || 0));
    if (recordedRows.length > 0) {
      setEditingFinanceKategoriGroup({
        itemId: item.id,
        requestUid: item.requestId,
        tanggal: item.tanggalPenggunaan || recordedRows[0]?.tanggal || '',
        expectedNominal,
        originalKeterangan: item.keterangan || '',
        entries: recordedRows.map((r, idx) => ({
          key: `${r.kategoriId || idx}-${Math.random().toString(36).slice(2, 7)}`,
          keterangan: r.keterangan || '',
          kategori: r.kategori || STANDARD_EXPENSE_CATEGORIES[0].label,
          nominal: String(Math.max(0, Math.round(Number(r.nominal) || 0))),
        })),
      });
      return;
    }

    setEditingFinanceKategoriGroup({
      itemId: item.id,
      requestUid: item.requestId,
      tanggal: item.tanggalPenggunaan || '',
      expectedNominal,
      originalKeterangan: item.keterangan || '',
      entries: buildFinanceKategoriDraftEntries(item),
    });
  };

  // Track review decisions locally before submitting
  // Format: { [itemId]: { status: ItemStatus, comment: string } }
  const [decisions, setDecisions] = useState<Record<string, { status: ItemStatus; comment: string }>>({});
  const [isSubmittingReview, setIsSubmittingReview] = useState(false);

  // Pre-fill local decisions with current values
  useEffect(() => {
    const initialDecisions: Record<string, { status: ItemStatus; comment: string }> = {};
    currentItems.forEach((item) => {
      if (role === Role.MANAGER) {
        initialDecisions[item.id] = {
          status: item.statusManager,
          comment: item.managerComment || ''
        };
      } else if (role === Role.FINANCE) {
        initialDecisions[item.id] = {
          status: item.statusAdmin,
          comment: item.adminComment || ''
        };
      }
    });
    setDecisions(initialDecisions);
  }, [items, request, role]);

  // Check if at least 1 item has a decision (APPROVED or REJECTED)
  const hasAtLeastOneDecision = currentItems.length > 0 && currentItems.some(item => {
    const decStatus = decisions[item.id]?.status;
    return decStatus === ItemStatus.APPROVED || decStatus === ItemStatus.REJECTED;
  });

  const handleDecisionChange = (itemId: string, status: ItemStatus) => {
    setDecisions(prev => ({
      ...prev,
      [itemId]: {
        ...prev[itemId],
        status,
        // Reset comment if approving
        comment: status === ItemStatus.APPROVED ? '' : prev[itemId]?.comment || ''
      }
    }));
  };

  const handleCommentChange = (itemId: string, comment: string) => {
    setDecisions(prev => ({
      ...prev,
      [itemId]: {
        ...prev[itemId],
        comment
      }
    }));
  };

  const handleSubmitReview = async () => {
    setActionError(null);

    // Validate that all items have a decision (cannot be PENDING)
    const pendingCount = currentItems.filter(item => {
      const dec = decisions[item.id];
      return !dec || dec.status === ItemStatus.PENDING;
    }).length;

    if (pendingCount > 0) {
      setActionError(`Harap berikan keputusan (Setujui / Revisi) untuk seluruh ${pendingCount} item pengeluaran.`);
      return;
    }

    // Validate that all rejected items have comments
    const missingCommentCount = currentItems.filter(item => {
      const dec = decisions[item.id];
      return dec?.status === ItemStatus.REJECTED && !dec.comment?.trim();
    }).length;

    if (missingCommentCount > 0) {
      setActionError('Setiap item yang butuh revisi wajib mencantumkan alasan revisi.');
      return;
    }

    // Determine the next status of the BudgetRequest UID based on decisions
    const hasRejections = currentItems.some(item => {
      const dec = decisions[item.id];
      return dec?.status === ItemStatus.REJECTED;
    });

    const isTalangan = request.id.startsWith('OPT-') || request.id.startsWith('BBMDS') || request.id.startsWith('BBM_DurenSawit') || request.tipePengajuan === 'DANA_TALANGAN' || request.keterangan.startsWith('[DANA TALANGAN]');
    let nextRequestStatus: RequestStatus;

    if (role === Role.MANAGER || role === Role.DIREKTUR) {
      if (hasRejections) {
        nextRequestStatus = RequestStatus.REPORTING;
      } else {
        nextRequestStatus = RequestStatus.REVIEW_ADMIN;
      }
    } else {
      // Role is ADMIN / FINANCE
      if (hasRejections) {
        nextRequestStatus = RequestStatus.REPORTING;
      } else {
        nextRequestStatus = isTalangan ? RequestStatus.PENDING_TALANGAN_TRANSFER : RequestStatus.REVIEW_ADMIN;
      }
    }

    const payload = currentItems.map(item => ({
      itemId: item.id,
      status: decisions[item.id]?.status || ItemStatus.PENDING,
      comment: (decisions[item.id]?.comment || '').trim()
    }));

    setIsSubmittingReview(true);
    setIsReviewSuccess(false);
    setReviewStep('Menyimpan keputusan review ke database...');
    try {
      if (onSubmitReview) {
        await onSubmitReview(payload, nextRequestStatus, request);
      }
      setReviewStep('Keputusan review berhasil disimpan!');
      setIsReviewSuccess(true);
      await new Promise(r => setTimeout(r, 600));
    } catch (err: any) {
      const isAuthError = err.message && (
        err.message.includes('401') ||
        err.message.toLowerCase().includes('authentication credentials') ||
        err.message.toLowerCase().includes('invalid_grant') ||
        err.message.toLowerCase().includes('unauthorized') ||
        err.message.toLowerCase().includes('token')
      );
      if (isAuthError && onAuthError) {
        onAuthError();
      } else {
        setActionError(err.message || 'Gagal menyimpan hasil review.');
      }
    } finally {
      setIsSubmittingReview(false);
      setIsReviewSuccess(false);
    }
  };

  // Determine if logged-in user is the submitter of this request (or USER role)
  const isSubmitter = role === Role.USER || (
    !!userProfile?.email &&
    !!request.userEmail &&
    userProfile.email.trim().toLowerCase() === request.userEmail.trim().toLowerCase()
  );

  const isTalangan = request.id.startsWith('OPT-') || request.id.startsWith('BBMDS') || request.id.startsWith('BBM_DurenSawit') || request.tipePengajuan === 'DANA_TALANGAN' || request.keterangan.startsWith('[DANA TALANGAN]');
  const canUserAddItems = readOnlyArchive
    ? false
    : (isTalangan
      ? [RequestStatus.PENDING_APPROVAL, RequestStatus.PENDING_TALANGAN_TRANSFER, RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN].includes(request.status)
      : [RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN].includes(request.status));

  // Modal & Preview States
  const [isFormOpen, setIsFormOpen] = useState(() => isSubmitter && canUserAddItems && currentItems.length === 0);
  const [showCameraStream, setShowCameraStream] = useState(false);
  const [previewItem, setPreviewItem] = useState<UsageReportItem | null>(null);
  const [previewRequestProof, setPreviewRequestProof] = useState(false);
  const [isSubmittingReport, setIsSubmittingReport] = useState(false);
  const [viewingActivityItem, setViewingActivityItem] = useState<{ item: UsageReportItem; date: string } | null>(null);
  const [selectedActivityDate, setSelectedActivityDate] = useState<string>('');
  const [archivedActivitiesForModal, setArchivedActivitiesForModal] = useState<ArchivedActivityRecord[]>([]);
  const [isLoadingArchivedActivities, setIsLoadingArchivedActivities] = useState(false);
  const [previewActivityPhoto, setPreviewActivityPhoto] = useState<{ url: string; fileId?: string; title: string } | null>(null);
  const [historyModalItem, setHistoryModalItem] = useState<UsageReportItem | null>(null);

  useEffect(() => {
    if (viewingActivityItem) {
      setSelectedActivityDate(viewingActivityItem.date);
    }
  }, [viewingActivityItem]);

  const activeActivityModalDate = useMemo(() => {
    if (!viewingActivityItem) return '';
    return normalizeUsageActivityDateYmd(selectedActivityDate || viewingActivityItem.date);
  }, [viewingActivityItem, selectedActivityDate]);

  const activeMatchedActivitiesForModal = useMemo(() => {
    if (!viewingActivityItem || !activeActivityModalDate) return [] as UserActivity[];
    const reqEmailLower = String(request.userEmail || '').trim().toLowerCase();
    const safeActs = Array.isArray(activities) ? activities : [];
    return safeActs.filter(
      (act) =>
        act &&
        typeof act.userEmail === 'string' &&
        act.userEmail.trim().toLowerCase() === reqEmailLower &&
        normalizeUsageActivityDateYmd(act.tanggal) === activeActivityModalDate
    );
  }, [viewingActivityItem, activeActivityModalDate, activities, request.userEmail]);

  // On-demand fallback: read archived Non-Financial Activities only when active DB has 0 matches for that date
  useEffect(() => {
    if (!viewingActivityItem || !activeActivityModalDate) {
      setArchivedActivitiesForModal([]);
      setIsLoadingArchivedActivities(false);
      return;
    }

    if (activeMatchedActivitiesForModal.length > 0) {
      setArchivedActivitiesForModal([]);
      setIsLoadingArchivedActivities(false);
      return;
    }

    const activeSpreadsheetId = getStoredSpreadsheetId();
    if (hasNonFinancialArchivesCached(activeSpreadsheetId) === false) {
      setArchivedActivitiesForModal([]);
      setIsLoadingArchivedActivities(false);
      return;
    }

    let cancelled = false;
    setIsLoadingArchivedActivities(true);
    setArchivedActivitiesForModal([]);

    fetchArchivedActivities({
      spreadsheetId: activeSpreadsheetId,
      userEmail: request.userEmail,
      startDate: activeActivityModalDate,
      endDate: activeActivityModalDate,
      limit: 100
    })
      .then((res) => {
        if (!cancelled) {
          setArchivedActivitiesForModal(res.data || []);
        }
      })
      .catch((err) => {
        console.warn('[UsageReportForm] Failed to load archived activities fallback:', err);
        if (!cancelled) {
          setArchivedActivitiesForModal([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingArchivedActivities(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [viewingActivityItem, activeActivityModalDate, activeMatchedActivitiesForModal.length, request.userEmail]);

  // Mobile Back Button handlers for UsageReportForm modals
  useBackHandler(isFormOpen, () => setIsFormOpen(false), 'report_isFormOpen');
  useBackHandler(showCameraStream, () => setShowCameraStream(false), 'report_showCameraStream');
  useBackHandler(!!previewItem, () => setPreviewItem(null), 'report_previewItem');
  useBackHandler(previewRequestProof, () => setPreviewRequestProof(false), 'report_previewRequestProof');
  useBackHandler(!!viewingActivityItem, () => setViewingActivityItem(null), 'report_viewingActivityItem');
  useBackHandler(!!viewingBbmItem, () => setViewingBbmItem(null), 'report_viewingBbmItem');
  useBackHandler(!!previewActivityPhoto, () => setPreviewActivityPhoto(null), 'report_previewActivityPhoto');
  useBackHandler(!!historyModalItem, () => setHistoryModalItem(null), 'report_historyModalItem');
  // Form State for Adding/Editing Item
  const [editingItem, setEditingItem] = useState<UsageReportItem | null>(null);
  const [tanggal, setTanggal] = useState(() => new Date().toISOString().split('T')[0]);
  const [nominal, setNominal] = useState('');
  const [keterangan, setKeterangan] = useState('');
  const [isBBM, setIsBBM] = useState(false);
  const [bbmMbpType, setBbmMbpType] = useState<'GENSET' | 'PICKUP' | null>(null);
  const [platNomorKendaraan, setPlatNomorKendaraan] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [savingStep, setSavingStep] = useState<string>('Menyimpan item...');
  const [isSuccess, setIsSuccess] = useState<boolean>(false);
  const [reviewStep, setReviewStep] = useState<string>('');
  const [isReviewSuccess, setIsReviewSuccess] = useState<boolean>(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Deletion Modal State
  const [itemPendingDelete, setItemPendingDelete] = useState<UsageReportItem | null>(null);
  const [isDeletingItem, setIsDeletingItem] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useBackHandler(!!itemPendingDelete, () => { if (!isDeletingItem) setItemPendingDelete(null); }, 'report_itemPendingDelete');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const knownPlatIndex = useMemo(() => {
    const map = new Map<string, KnownPlatRecord>();
    try {
      const safeActivities = Array.isArray(activities) ? activities : [];
      for (const rec of buildKnownPlatIndex(safeActivities, userProfile?.email || request.userEmail)) {
        if (rec?.plat) map.set(rec.plat, rec);
      }
    } catch (err) {
      console.warn('[UsageReportForm] Failed to build knownPlatIndex:', err);
    }
    return map;
  }, [activities, userProfile?.email, request.userEmail]);

  const resolvedBbmVehicleType: BbmVehicleType = useMemo(() => {
    try {
      const cleaned = sanitizePlatNomor(platNomorKendaraan);
      if (!cleaned) return '';
      const found = knownPlatIndex instanceof Map ? knownPlatIndex.get(cleaned) : undefined;
      if (found?.vehicleType === 'Mobil' || found?.vehicleType === 'Sepeda Motor') {
        return found.vehicleType;
      }
      return '';
    } catch (err) {
      console.warn('[UsageReportForm] Failed to resolve vehicle type from plat:', err);
      return '';
    }
  }, [platNomorKendaraan, knownPlatIndex]);

  // Clean up camera stream on unmount
  useEffect(() => {
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(track => track.stop());
      }
    };
  }, []);

  // Format IDR Currency
  const formatIDR = (num: any) => {
    const val = parseNumericValue(num);
    return new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      minimumFractionDigits: 0
    }).format(val);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      setSelectedFile(e.target.files[0]);
    }
  };

  // In-App Web Camera Stream Helpers
  const startCameraStream = async () => {
    setActionError(null);
    try {
      setShowCameraStream(true);
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' }
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
    } catch (err: any) {
      console.error('Failed to get camera stream:', err);
      setActionError('Gagal mengakses kamera in-app. Silakan gunakan opsi "Kamera HP (Native)" atau "File / Galeri".');
      setShowCameraStream(false);
    }
  };

  const stopCameraStream = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    setShowCameraStream(false);
  };

  const captureInAppPhoto = () => {
    if (videoRef.current) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = videoRef.current.videoWidth || 640;
        canvas.height = videoRef.current.videoHeight || 480;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(videoRef.current, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => {
            if (blob) {
              const file = new File([blob], `nota_kamera_${Date.now()}.png`, { type: 'image/png' });
              setSelectedFile(file);
            }
          }, 'image/png');
        }
        stopCameraStream();
      } catch (err: any) {
        setActionError('Gagal mengambil foto dari kamera.');
      }
    }
  };

  // Submit single usage item (Add or Edit)
  const handleItemSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionError(null);

    const amount = parseNumericValue(nominal);
    if (amount <= 0) {
      setActionError('Nominal penggunaan harus lebih besar dari Rp 0.');
      return;
    }
    if (!keterangan.trim()) {
      setActionError('Keterangan penggunaan wajib diisi.');
      return;
    }
    if (isMbpUser && isBBM && !bbmMbpType) {
      setActionError('Wajib memilih salah satu opsi: BBM Genset atau BBM Kendaraan.');
      return;
    }
    const cleanedPlatNomor = isBBM ? sanitizePlatNomor(platNomorKendaraan) : '';
    if (isBBM && !cleanedPlatNomor) {
      setActionError('Plat Nomor Kendaraan wajib diisi jika Pengisian BBM dicentang.');
      return;
    }

    // Online-only enforcement for Budget Reports & Dana Talangan receipts
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setActionError('Koneksi internet tidak tersedia. Penginputan rincian nota Laporan Anggaran & Dana Talangan wajib online untuk menjamin data langsung tersinkronisasi ke server.');
      return;
    }

    setUploading(true);
    setIsSuccess(false);
    setSavingStep(selectedFile ? 'Mengunggah nota ke Google Drive...' : 'Menyimpan item ke database...');
    try {
      let finalBuktiUrl = editingItem?.buktiUrl || '';
      let finalBuktiFileId = editingItem?.buktiFileId || '';

      // Upload file to Google Drive if a new one is selected
      if (selectedFile) {
        setSavingStep('Mengunggah nota ke Google Drive...');
        const uploadResult = await uploadReceiptFile(googleToken, driveFolderId, selectedFile);
        finalBuktiUrl = uploadResult.viewUrl;
        finalBuktiFileId = uploadResult.fileId;
      }

      if (!finalBuktiUrl) {
        throw new Error('Bukti atau Nota pembayaran wajib diupload.');
      }

      const timestamp = formatTimestamp(new Date());

      const resolvedIsGenset: boolean | undefined = isMbpUser
        ? Boolean(isBBM && bbmMbpType === 'GENSET')
        : editingItem?.isGenset;

      // Pure Post-Save AI Verification Flow:
      // Every new or modified IsBBM=TRUE item saves first to Drive & Sheets, then immediately runs
      // server-side AI verification (including NoTransaksiBBM extraction & duplicate check).
      let finalBbmVerified = '';
      let needsPostSaveVerification = false;
      const currentEvalInput = {
        nominalInput: amount,
        tanggalInput: tanggal,
        platNomorInput: cleanedPlatNomor,
        vehicleType: resolvedBbmVehicleType,
        isGenset: resolvedIsGenset,
        isMbpUser,
      };

      const isRejectedItemResubmitByUser = Boolean(
        isUserRole &&
        editingItem &&
        (editingItem.statusManager === ItemStatus.REJECTED ||
          editingItem.statusAdmin === ItemStatus.REJECTED)
      );

      if (isBBM) {
        if (!editingItem || isRejectedItemResubmitByUser || Boolean(selectedFile)) {
          finalBbmVerified = '';
          needsPostSaveVerification = Boolean(finalBuktiFileId || finalBuktiUrl || selectedFile);
        } else {
          const fieldsChanged =
            editingItem.nominal !== amount ||
            editingItem.tanggalPenggunaan !== tanggal ||
            sanitizePlatNomor(editingItem.platNomorKendaraan || '') !== cleanedPlatNomor ||
            editingItem.isGenset !== resolvedIsGenset ||
            !editingItem.isBBM ||
            !editingItem.bbmVerified ||
            !editingItem.noTransaksiBBM;
          if (fieldsChanged && (finalBuktiFileId || finalBuktiUrl)) {
            finalBbmVerified = '';
            needsPostSaveVerification = true;
          } else {
            finalBbmVerified = editingItem.bbmVerified || '';
          }
        }
      }

      const reqIdUpper = (request.id || '').trim().toUpperCase();
      const reqSiteUpper = (request.siteId || '').trim().toUpperCase();
      const isExcludedNonBbmReq =
        reqSiteUpper === 'ADJUSTMENT' ||
        reqIdUpper.startsWith('BBMDS') ||
        reqIdUpper.startsWith('BBM_DURENSAWIT') ||
        reqIdUpper.startsWith('TFDS') ||
        reqSiteUpper === 'OPT-DUREN SAWIT' ||
        reqSiteUpper === 'BBM DUREN SAWIT';

      let needsNonBbmPostSaveVerification = false;
      const existingNonBbmStatus = String(
        editingItem?.bbmVerified || editingItem?.nonBbmVerified || ''
      ).trim();
      if (!isBBM && !isExcludedNonBbmReq) {
        if (!editingItem || isRejectedItemResubmitByUser || Boolean(selectedFile)) {
          needsNonBbmPostSaveVerification = Boolean(finalBuktiFileId || finalBuktiUrl || selectedFile);
        } else {
          const nonBbmFieldsChanged =
            editingItem.nominal !== amount ||
            Boolean(editingItem.isBBM) ||
            !existingNonBbmStatus;
          if (nonBbmFieldsChanged && (finalBuktiFileId || finalBuktiUrl)) {
            needsNonBbmPostSaveVerification = true;
          }
        }
      }

      const fileSnapshotForPostSave = selectedFile;
      let savedItemForPostSave: UsageReportItem;

      setSavingStep('Menyimpan item ke database...');
      if (editingItem) {
        const preservedNonBbmStatus =
          isBBM || needsNonBbmPostSaveVerification ? '' : existingNonBbmStatus;
        // Update existing item
        const updated: UsageReportItem = {
          ...editingItem,
          tanggalPenggunaan: tanggal,
          nominal: amount,
          keterangan: keterangan.trim(),
          buktiUrl: finalBuktiUrl,
          buktiFileId: finalBuktiFileId,
          // Reset rejection statuses when editing/correcting
          statusManager: ItemStatus.PENDING,
          statusAdmin: ItemStatus.PENDING,
          managerComment: '',
          adminComment: '',
          updatedAt: timestamp,
          isBBM,
          platNomorKendaraan: cleanedPlatNomor,
          isGenset: resolvedIsGenset,
          bbmVerified: isBBM ? finalBbmVerified : preservedNonBbmStatus,
          noTransaksiBBM: isBBM
            ? (isRejectedItemResubmitByUser || Boolean(selectedFile) || needsPostSaveVerification
                ? ''
                : editingItem.noTransaksiBBM || '')
            : (editingItem.isBBM ||
                isRejectedItemResubmitByUser ||
                Boolean(selectedFile) ||
                needsNonBbmPostSaveVerification
                ? ''
                : editingItem.noTransaksiBBM || ''),
          nonBbmVerified: preservedNonBbmStatus,
          nonBbmDetail:
            isBBM || needsNonBbmPostSaveVerification
              ? ''
              : editingItem.nonBbmDetail || ''
        };
        savedItemForPostSave = updated;
        await onUpdateItem(updated);
        setEditingItem(null);
      } else {
        // Add new item
        const newItem: UsageReportItem = {
          id: `ITEM-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
          requestId: request.id,
          tanggalPenggunaan: tanggal,
          nominal: amount,
          keterangan: keterangan.trim(),
          buktiUrl: finalBuktiUrl,
          buktiFileId: finalBuktiFileId,
          statusManager: ItemStatus.PENDING,
          managerComment: '',
          statusAdmin: ItemStatus.PENDING,
          adminComment: '',
          updatedAt: timestamp,
          isBBM,
          platNomorKendaraan: cleanedPlatNomor,
          isGenset: resolvedIsGenset,
          bbmVerified: '',
          noTransaksiBBM: '',
          nonBbmVerified: '',
          nonBbmDetail: ''
        };
        savedItemForPostSave = newItem;
        await onAddItem(newItem);
      }

      const isBbmDurenSawitReq =
        reqIdUpper.startsWith('BBMDS') ||
        reqIdUpper.startsWith('BBM_DURENSAWIT') ||
        reqIdUpper.startsWith('TFDS') ||
        reqSiteUpper === 'OPT-DUREN SAWIT' ||
        reqSiteUpper === 'BBM DUREN SAWIT';

      if (isBBM && needsPostSaveVerification) {
        triggerPostSaveBbmVerification({
          itemId: savedItemForPostSave.id,
          requestId: savedItemForPostSave.requestId,
          spreadsheetId: SPREADSHEET_ID,
          file: fileSnapshotForPostSave,
          fileId: finalBuktiFileId || undefined,
          imageUrl: finalBuktiUrl || undefined,
          googleAccessToken: googleToken || undefined,
          ...currentEvalInput,
          onVerified: (verifiedStatus, persistedToSheet, noTransaksiBBM) => {
            onPostSaveBbmVerified?.(savedItemForPostSave, verifiedStatus, persistedToSheet, noTransaksiBBM);
          },
        });
        triggerKategoriLaporanSyncForItem({
          item: savedItemForPostSave,
          spreadsheetId: SPREADSHEET_ID,
          mode: 'BBM',
          onlyIfTracked: Boolean(editingItem),
        });
      } else if (!isBBM && needsNonBbmPostSaveVerification) {
        triggerPostSaveNonBbmVerification({
          itemId: savedItemForPostSave.id,
          requestId: request.id,
          spreadsheetId: SPREADSHEET_ID,
          syncKategoriLaporan: editingItem ? 'IF_TRACKED' : true,
          file: fileSnapshotForPostSave,
          fileId: finalBuktiFileId || undefined,
          imageUrl: finalBuktiUrl || undefined,
          googleAccessToken: googleToken || undefined,
          nominalInput: amount,
          tanggalInput: tanggal,
          keteranganInput: keterangan.trim(),
          onVerified: (verifiedStatus, persistedToSheet, nonBbmDetail, noTransaksiBBM) => {
            onPostSaveNonBbmVerified?.(
              savedItemForPostSave,
              verifiedStatus,
              persistedToSheet,
              nonBbmDetail,
              noTransaksiBBM
            );
          },
        });
      } else if (reqSiteUpper !== 'ADJUSTMENT') {
        triggerKategoriLaporanSyncForItem({
          item: savedItemForPostSave,
          spreadsheetId: SPREADSHEET_ID,
          mode: isBBM || isBbmDurenSawitReq ? 'BBM' : 'AUTO',
          onlyIfTracked: Boolean(editingItem),
        });
      }

      setSavingStep('Item berhasil disimpan!');
      setIsSuccess(true);
      await new Promise(r => setTimeout(r, 600));

      // Reset form
      setNominal('');
      setKeterangan('');
      setIsBBM(false);
      setBbmMbpType(null);
      setPlatNomorKendaraan('');
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (cameraInputRef.current) cameraInputRef.current.value = '';
      setIsFormOpen(false);
      stopCameraStream();
    } catch (err: any) {
      const isAuthError = err.message && (
        err.message.includes('401') ||
        err.message.toLowerCase().includes('authentication credentials') ||
        err.message.toLowerCase().includes('invalid_grant') ||
        err.message.toLowerCase().includes('unauthorized') ||
        err.message.toLowerCase().includes('token')
      );
      if (isAuthError && onAuthError) {
        onAuthError();
      } else {
        setActionError(err.message || 'Gagal menyimpan item penggunaan. Harap periksa koneksi internet Anda.');
      }
    } finally {
      setUploading(false);
      setIsSuccess(false);
    }
  };

  const handleEditClick = (item: UsageReportItem) => {
    setEditingItem(item);
    setTanggal(item.tanggalPenggunaan);
    setNominal(String(item.nominal));
    setKeterangan(item.keterangan);
    setIsBBM(Boolean(item.isBBM));
    setBbmMbpType(
      isMbpUser && item.isBBM
        ? item.isGenset === true
          ? 'GENSET'
          : item.isGenset === false
            ? 'PICKUP'
            : null
        : null
    );
    setPlatNomorKendaraan(item.isBBM ? sanitizePlatNomor(item.platNomorKendaraan || '') : '');
    setSelectedFile(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (cameraInputRef.current) cameraInputRef.current.value = '';
    setActionError(null);
    setIsFormOpen(true);
  };

  const handleCancelEdit = () => {
    setEditingItem(null);
    setTanggal(new Date().toISOString().split('T')[0]);
    setNominal('');
    setKeterangan('');
    setIsBBM(false);
    setBbmMbpType(null);
    setPlatNomorKendaraan('');
    setSelectedFile(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (cameraInputRef.current) cameraInputRef.current.value = '';
    setActionError(null);
    stopCameraStream();
    setIsFormOpen(false);
  };

  const totalReportedAmount = currentItems.reduce((sum, i) => sum + i.nominal, 0);

  // Status check for rejected items
  const hasRejectedItems = currentItems.some(
    i => i.statusManager === ItemStatus.REJECTED || i.statusAdmin === ItemStatus.REJECTED
  );

  return (
    <div className="space-y-4 max-w-md mx-auto animate-slide-up pb-8">
      {/* Title Header */}
      <div className="flex items-center justify-between bg-white border border-slate-100 p-4 rounded-2xl shadow-sm">
        <div>
          <span className="text-[10px] font-bold text-slate-400 tracking-wider block">ID PROSES (UID)</span>
          <span className="text-sm font-display font-extrabold text-slate-800">{request.id}</span>
        </div>
        <button
          onClick={onClose}
          className="px-3 py-1.5 bg-slate-50 hover:bg-slate-100 text-slate-600 rounded-xl text-xs font-semibold transition-all cursor-pointer"
        >
          Kembali
        </button>
      </div>

      {/* Read-Only Archive Banner */}
      {readOnlyArchive && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3.5 flex items-start gap-2.5 text-amber-900 shadow-2xs">
          <Archive className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-0.5 min-w-0">
            <p className="text-xs font-extrabold tracking-wide uppercase text-amber-900">
              Mode Lihat Arsip (View Only)
            </p>
            <p className="text-[11px] text-amber-800 leading-relaxed">
              Data UID ini diambil dari Spreadsheet Arsip dan bersifat hanya-baca. Foto nota, bukti transfer, serta riwayat review tetap dapat dilihat.
            </p>
            {(archiveFileName || archiveCutoffDate) && (
              <p className="text-[10px] font-mono text-amber-700 truncate pt-0.5">
                {archiveFileName ? `Sumber: ${archiveFileName}` : ''}
                {archiveFileName && archiveCutoffDate ? ' • ' : ''}
                {archiveCutoffDate ? `Cutoff: ${archiveCutoffDate}` : ''}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Site ID / Lokasi Details block */}
      {parsedIds.length > 0 && (
        <div className="bg-white border border-slate-100 p-4 rounded-2xl shadow-sm space-y-2">
          <div className="flex items-center gap-1.5 text-[10px] font-bold text-slate-400 tracking-wider">
            <MapPin className="w-3.5 h-3.5 text-slate-400" />
            <span>SITE ID / LOKASI</span>
          </div>
          {isMultipleSites ? (
            someFound ? (
              <div className="space-y-1.5 pl-5">
                {siteResults.map((res, idx) => (
                  <div key={idx} className="text-xs flex flex-wrap gap-x-1.5 items-baseline">
                    <span className="font-mono font-bold text-slate-700">[{res.id}]:</span>
                    {res.found && (
                      <span className="text-slate-800 font-semibold">{res.siteName}</span>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="space-y-1.5 pl-5">
                {siteResults.map((res, idx) => (
                  <div key={idx} className="text-xs flex flex-wrap gap-x-1.5 items-baseline">
                    <span className="font-mono font-bold text-slate-700 bg-slate-100 px-1.5 py-0.5 rounded text-[11px]">[{res.id}]</span>
                  </div>
                ))}
              </div>
            )
          ) : (
            siteResults[0]?.found ? (
              <div className="pl-5 space-y-1">
                <p className="text-xs font-semibold text-slate-800">
                  Site: <span className="text-indigo-600 font-bold">{siteResults[0].id}</span> - {siteResults[0].siteName}
                </p>
                {siteResults[0].coordinates && (
                  <p className="text-[10px] text-slate-500 font-mono">
                    {siteResults[0].coordinates}
                  </p>
                )}
              </div>
            ) : (
              request.siteId.trim() && (
                <div className="pl-5 space-y-1">
                  <p className="text-xs font-semibold flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-bold text-slate-700 bg-slate-100 px-1.5 py-0.5 rounded text-[11px]">[{siteResults[0]?.id || request.siteId.trim()}]</span>
                  </p>
                </div>
              )
            )
          )}
        </div>
      )}

      {/* Financial Comparison Summary Card */}
      {(() => {
        const reconDiff = request.adminActionAmount - totalReportedAmount;
        return (
          <div className="bg-slate-900 text-white rounded-2xl p-4 shadow-sm">
            <p className="text-[10px] font-bold text-slate-400 tracking-widest uppercase">
              {isTalangan ? 'REKONSILIASI DANA TALANGAN PRIBADI' : 'REKONSILIASI NILAI ANGGARAN'}
            </p>
            <div className="grid grid-cols-3 gap-2 mt-3 pt-3 border-t border-slate-800 text-left">
              <div>
                <span className="text-[10px] text-slate-400 block font-semibold truncate">
                  {isTalangan ? 'Sumber Anggaran' : 'Dana Ditransfer'}
                </span>
                <span className="text-xs sm:text-sm font-bold font-display text-blue-400 block mt-0.5">
                  {isTalangan ? 'Talangan' : formatIDR(request.adminActionAmount)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-slate-400 block font-semibold truncate">Total Dilaporkan</span>
                <span className="text-xs sm:text-sm font-bold font-display text-emerald-400 block mt-0.5">
                  {formatIDR(totalReportedAmount)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-slate-400 block font-semibold truncate">
                  {reconDiff > 0 ? 'Lebih Operasional' : reconDiff < 0 ? 'Kurang Operasional' : 'Status'}
                </span>
                <span className={`text-xs sm:text-sm font-bold font-display block mt-0.5 ${
                  reconDiff > 0 ? 'text-amber-400' : reconDiff < 0 ? 'text-rose-400' : 'text-emerald-400'
                }`}>
                  {reconDiff > 0 
                    ? formatIDR(reconDiff) 
                    : reconDiff < 0 
                      ? formatIDR(Math.abs(reconDiff)) 
                      : 'Balance (Pas)'}
                </span>
              </div>
            </div>
            <div className="mt-3 text-[10px] text-slate-300 flex items-start gap-1.5 bg-slate-800/60 p-2.5 rounded-xl border border-slate-700/50">
              <Info className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                reconDiff > 0 ? 'text-amber-400' : reconDiff < 0 ? 'text-rose-400' : 'text-emerald-400'
              }`} />
              <span>
                {isTalangan
                  ? request.adminActionAmount > 0
                    ? reconDiff === 0
                      ? 'Balance: Pembayaran ganti rugi dana talangan telah pas dengan total pengeluaran dilaporkan.'
                      : reconDiff > 0
                        ? `Lebih Transfer: Nominal transfer ganti rugi melebihi pengeluaran sebesar ${formatIDR(reconDiff)}.`
                        : `Kurang Transfer: Nominal ganti rugi masih kurang ${formatIDR(Math.abs(reconDiff))} dari total pengeluaran.`
                    : 'Seluruh nominal pengeluaran di atas dibayarkan secara mandiri oleh user (Talangan Pribadi).'
                  : reconDiff > 0
                    ? `Lebih Operasional: Terdapat sisa/kelebihan dana operasional sebesar ${formatIDR(reconDiff)}.`
                    : reconDiff < 0
                      ? `Kurang Operasional: Laporan penggunaan melebihi dana transfer sebesar ${formatIDR(Math.abs(reconDiff))}.`
                      : 'Balance: Jumlah laporan penggunaan dan dana yang ditransfer seimbang (Pas).'}
              </span>
            </div>
          </div>
        );
      })()}

      {/* Catatan Manager / Finance Card */}
      {(request.managerComment || request.adminComment) && (
        <div className="bg-slate-50 border border-slate-200/80 rounded-2xl p-3.5 space-y-2 text-xs shadow-sm">
          {request.managerComment && (
            <div className="flex items-start gap-1.5 text-slate-700">
              <span className="font-bold text-slate-500 text-[10px] uppercase shrink-0">
                {isRequesterManagerOrFinance ? 'Catatan Direktur:' : 'Catatan Manager:'}
              </span>
              <span className="italic text-slate-800">{request.managerComment}</span>
            </div>
          )}
          {request.adminComment && (
            <div className="flex items-start gap-1.5 text-slate-700">
              <span className="font-bold text-slate-500 text-[10px] uppercase shrink-0">Catatan Finance:</span>
              <span className="italic text-slate-800">{request.adminComment}</span>
            </div>
          )}
        </div>
      )}

      {/* Bukti Transfer / Adjustment Card for CLOSED UIDs */}
      {request.buktiTransferUrl && (() => {
        const urls = request.buktiTransferUrl.split('||').map(u => u.trim()).filter(Boolean);
        const fileIds = (request.buktiTransferFileId || '').split('||').map(f => f.trim()).filter(Boolean);
        if (urls.length === 0) return null;

        return (
          <div className="bg-indigo-50 border border-indigo-200 rounded-2xl p-4 shadow-sm flex flex-col gap-3">
            <div className="flex items-center gap-2 text-indigo-800">
              <CheckCircle2 className="w-5 h-5 text-indigo-600 shrink-0" />
              <div>
                <p className="text-[10px] font-bold text-indigo-500 uppercase tracking-wider">BUKTI TRANSFER ({urls.length} RESI)</p>
                <h4 className="text-xs font-bold text-slate-800">Dokumen Transfer Bank</h4>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {urls.map((url, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => {
                    if (onPreviewDocument) {
                      onPreviewDocument({
                        url,
                        fileId: fileIds[idx] || undefined,
                        title: `Bukti Transfer #${idx + 1} (UID: ${request.id})`
                      });
                    } else {
                      setPreviewActivityPhoto({
                        url,
                        fileId: fileIds[idx] || undefined,
                        title: `Bukti Transfer #${idx + 1} (UID: ${request.id})`
                      });
                    }
                  }}
                  className="py-2.5 px-3 bg-white hover:bg-indigo-100/70 text-indigo-800 border border-indigo-200/80 font-bold text-xs rounded-xl flex items-center justify-between shadow-2xs transition-all cursor-pointer"
                >
                  <div className="flex items-center gap-2 truncate">
                    <Paperclip className="w-4 h-4 text-indigo-600 shrink-0" />
                    <span className="truncate">Bukti Transfer #{idx + 1}</span>
                  </div>
                  <Eye className="w-3.5 h-3.5 text-indigo-600 shrink-0 ml-1" />
                </button>
              ))}
            </div>
          </div>
        );
      })()}

      {/* Section 1: Item List */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold text-slate-500 uppercase tracking-wider">Item Laporan Penggunaan ({currentItems.length})</h3>
          {hasRejectedItems && (
            <span className="text-[10px] font-semibold bg-red-150 text-red-600 px-2 py-0.5 rounded-full flex items-center gap-1 animate-pulse">
              <AlertCircle className="w-3 h-3" />
              Butuh Perbaikan
            </span>
          )}
        </div>

        {role === Role.FINANCE && financeKategoriNotice && (
          <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2 text-xs text-emerald-800 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <span>{financeKategoriNotice}</span>
            </div>
            <button
              type="button"
              onClick={() => setFinanceKategoriNotice(null)}
              className="text-emerald-600 hover:text-emerald-800 cursor-pointer"
              aria-label="Tutup notifikasi"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Unsynced Offline Items Alert Banner */}
        {offlineMapped.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3.5 text-xs text-amber-900 flex items-center justify-between shadow-xs animate-slide-up">
            <div className="flex items-center gap-2.5">
              <RefreshCw className={`w-4 h-4 text-amber-600 shrink-0 ${isSyncingOffline ? 'animate-spin' : ''}`} />
              <div>
                <p className="font-bold">Terdapat {offlineMapped.length} Nota Belum Disinkronkan</p>
                <p className="text-[10px] text-amber-700">Tersimpan aman di perangkat (BELUM DISINKRONKAN). Segera sinkronkan agar saldo operasional terupdate.</p>
              </div>
            </div>
            {onSyncOffline && (
              <button
                type="button"
                onClick={onSyncOffline}
                disabled={isSyncingOffline}
                className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl text-xs transition-all shadow-xs disabled:opacity-50 cursor-pointer shrink-0 flex items-center gap-1.5"
              >
                {isSyncingOffline ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Menyinkronkan...</span>
                  </>
                ) : (
                  <>
                    <UploadCloud className="w-3.5 h-3.5" />
                    <span>Sinkronkan</span>
                  </>
                )}
              </button>
            )}
          </div>
        )}

        {isLoadingClosedItems && (
          <div className="flex items-center gap-2 p-3 bg-indigo-50/80 border border-indigo-150 rounded-2xl text-indigo-700 text-xs font-semibold animate-pulse">
            <Loader2 className="w-4 h-4 animate-spin text-indigo-600 shrink-0" />
            <span>Memuat rincian nota & bukti transaksi lengkap untuk UID CLOSED ini...</span>
          </div>
        )}

        {currentItems.length === 0 ? (
          <div className="bg-white border border-dashed border-slate-200 text-center py-8 px-4 rounded-2xl text-slate-400 text-xs font-medium">
            <FileText className="w-8 h-8 text-slate-300 mx-auto mb-2" />
            <p>Belum ada rincian penggunaan operasional.</p>
            {role !== Role.DIREKTUR && <p className="text-[10px] text-slate-400 mt-1">Klik tombol di bawah untuk menambahkan rincian penggunaan.</p>}
          </div>
        ) : (
          <div className="space-y-3">
            {currentItems.map((item) => {
              const isRejected = item.statusManager === ItemStatus.REJECTED || item.statusAdmin === ItemStatus.REJECTED;
              const isApproved = item.statusManager === ItemStatus.APPROVED && item.statusAdmin === ItemStatus.APPROVED;
              const isLocked = request.status === RequestStatus.CLOSED || ((item.statusManager === ItemStatus.APPROVED || item.statusAdmin === ItemStatus.APPROVED) && !isRejected);

              return (
                <div key={item.id} className="bg-white border border-slate-100 rounded-2xl p-3.5 shadow-sm space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <span className="text-[9px] font-mono text-slate-400 block">{item.id}</span>
                      <h4 className="text-xs font-bold text-slate-800 mt-0.5 whitespace-pre-wrap">{item.keterangan}</h4>
                      <p className="text-[10px] text-slate-500 font-medium flex items-center gap-1 mt-0.5">
                        <Calendar className="w-3.5 h-3.5 text-slate-400" />
                        {item.tanggalPenggunaan}
                      </p>
                      {item.isBBM && (
                        <div className="flex flex-col items-start gap-1.5 mt-1">
                          <div className="inline-flex items-center flex-wrap gap-1.5 px-2 py-0.5 rounded-lg bg-amber-50 border border-amber-200/80 text-[10px] font-bold text-amber-800">
                            <Fuel className="w-3 h-3 text-amber-600 shrink-0" />
                            <span>Pengisian BBM</span>
                            {(role === Role.USER || role === Role.MANAGER || role === Role.FINANCE) && typeof item.isGenset === 'boolean' && (
                              <span className="bg-amber-100/80 text-amber-900 px-1.5 py-0.2 rounded border border-amber-200">
                                {item.isGenset ? 'BBM Genset' : (isUserRole ? 'BBM Kendaraan' : 'BBM Pickup')}
                              </span>
                            )}
                            {item.platNomorKendaraan && (
                              <span className="font-mono bg-white px-1.5 py-0.2 rounded border border-amber-200 text-slate-800">
                                {item.platNomorKendaraan}
                              </span>
                            )}
                            {role !== Role.MANAGER && role !== Role.USER && item.bbmVerified && (
                              <span
                                className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded border text-[9px] font-bold ${
                                  item.bbmVerified === 'Verified'
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : 'bg-rose-50 text-rose-700 border-rose-200'
                                }`}
                              >
                                {item.bbmVerified === 'Verified' ? (
                                  <ShieldCheck className="w-2.5 h-2.5 text-emerald-600 shrink-0" />
                                ) : (
                                  <AlertTriangle className="w-2.5 h-2.5 text-rose-600 shrink-0" />
                                )}
                                <span>{item.bbmVerified}</span>
                              </span>
                            )}
                          </div>

                          {role === Role.USER && (() => {
                            const aiInfo = classifyUsageItemReceiptAi(item);
                            return (
                              <div
                                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg border text-[10px] font-bold max-w-full ${
                                  aiInfo.category === 'MATCHED'
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                    : aiInfo.category === 'ISSUE'
                                      ? aiInfo.isDuplicate
                                        ? 'bg-rose-100 border-rose-300 text-rose-900'
                                        : 'bg-amber-50 border-amber-200 text-amber-900'
                                      : 'bg-slate-50 border-slate-200 text-slate-600'
                                }`}
                                title={`Hasil Pemeriksaan AI Nota BBM: ${aiInfo.displayLabel}`}
                              >
                                {aiInfo.category === 'MATCHED' ? (
                                  <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />
                                ) : aiInfo.category === 'ISSUE' ? (
                                  <AlertTriangle className={`w-3 h-3 shrink-0 ${aiInfo.isDuplicate ? 'text-rose-600' : 'text-amber-600'}`} />
                                ) : (
                                  <Clock className="w-3 h-3 text-slate-400 shrink-0" />
                                )}
                                <span className="font-semibold opacity-75 shrink-0">Cek AI Nota BBM:</span>
                                <span className="break-words">{aiInfo.displayLabel}</span>
                              </div>
                            );
                          })()}

                          {role === Role.MANAGER && (() => {
                            const rawBbmVerified = String(item.bbmVerified || '').trim();
                            const displayBbmVerified = rawBbmVerified || 'Unverified';
                            const isVerified = rawBbmVerified.toLowerCase() === 'verified';

                            return (
                              <div
                                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg border text-[10px] font-bold max-w-full ${
                                  isVerified
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                    : 'bg-rose-50 border-rose-200 text-rose-700'
                                }`}
                                title={`Hasil Pemeriksaan AI Nota BBM: ${displayBbmVerified}`}
                              >
                                {isVerified ? (
                                  <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />
                                ) : (
                                  <AlertTriangle className="w-3 h-3 text-rose-600 shrink-0" />
                                )}
                                <span className="font-semibold opacity-75 shrink-0">AI Verification:</span>
                                <span className="break-words">{displayBbmVerified}</span>
                              </div>
                            );
                          })()}
                        </div>
                      )}

                      {!item.isBBM && role === Role.MANAGER && (() => {
                        const rawNonBbmVerified = String(item.bbmVerified || item.nonBbmVerified || '').trim();
                        const statusCategory = classifyNonBbmVerifiedStatus(rawNonBbmVerified);
                        const isTollDuplicate = isNonBbmTollDuplicateStatus(rawNonBbmVerified);
                        const displayNonBbmVerified = rawNonBbmVerified || 'Belum Dicek';

                        return (
                          <div className="flex flex-col items-start gap-1 mt-1">
                            <div
                              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg border text-[10px] font-bold max-w-full ${
                                isTollDuplicate
                                  ? 'bg-rose-100 border-rose-300 text-rose-900 shadow-xs'
                                  : statusCategory === 'MATCHED'
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                    : statusCategory === 'MISMATCH'
                                      ? 'bg-rose-50 border-rose-200 text-rose-700'
                                      : 'bg-slate-50 border-slate-200 text-slate-600'
                              }`}
                              title={`Hasil Pemeriksaan AI Nota Non-BBM: ${displayNonBbmVerified}`}
                            >
                              {statusCategory === 'MATCHED' ? (
                                <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />
                              ) : statusCategory === 'MISMATCH' ? (
                                <AlertTriangle className="w-3 h-3 text-rose-600 shrink-0" />
                              ) : (
                                <Clock className="w-3 h-3 text-slate-400 shrink-0" />
                              )}
                              <span className="font-semibold opacity-75 shrink-0">
                                {isTollDuplicate ? 'Peringatan AI:' : 'AI Verification:'}
                              </span>
                              <span className="break-words">{displayNonBbmVerified}</span>
                            </div>
                            {isTollDuplicate && (
                              <p className="text-[10px] font-semibold text-rose-700 bg-rose-50/90 border border-rose-200/80 rounded-md px-2 py-0.5 leading-snug">
                                Terindikasi nota tol ganda — harap periksa foto bukti sebelum Approved atau Reject.
                              </p>
                            )}
                          </div>
                        );
                      })()}

                      {!item.isBBM && role === Role.USER && (() => {
                        const aiInfo = classifyUsageItemReceiptAi(item);
                        return (
                          <div className="flex flex-col items-start gap-1 mt-1">
                            <div
                              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg border text-[10px] font-bold max-w-full ${
                                aiInfo.isDuplicate
                                  ? 'bg-rose-100 border-rose-300 text-rose-900 shadow-2xs'
                                  : aiInfo.category === 'MATCHED'
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                    : aiInfo.category === 'ISSUE'
                                      ? 'bg-amber-50 border-amber-200 text-amber-900'
                                      : 'bg-slate-50 border-slate-200 text-slate-600'
                              }`}
                              title={`Hasil Pemeriksaan AI Nota Non-BBM: ${aiInfo.displayLabel}`}
                            >
                              {aiInfo.category === 'MATCHED' ? (
                                <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />
                              ) : aiInfo.category === 'ISSUE' ? (
                                <AlertTriangle className={`w-3 h-3 shrink-0 ${aiInfo.isDuplicate ? 'text-rose-600' : 'text-amber-600'}`} />
                              ) : (
                                <Clock className="w-3 h-3 text-slate-400 shrink-0" />
                              )}
                              <span className="font-semibold opacity-75 shrink-0">
                                {aiInfo.isDuplicate ? 'Peringatan AI:' : 'Cek AI Nota:'}
                              </span>
                              <span className="break-words">{aiInfo.displayLabel}</span>
                            </div>
                            {aiInfo.isDuplicate && (
                              <p className="text-[10px] font-semibold text-rose-700 bg-rose-50/90 border border-rose-200/80 rounded-md px-2 py-0.5 leading-snug">
                                Terindikasi nota tol ganda — harap periksa kembali foto bukti Anda.
                              </p>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                    <div className="text-right shrink-0">
                      <span className="text-xs font-bold text-slate-700 block">{formatIDR(item.nominal)}</span>
                      {/* Status indicator badge */}
                      <div className="flex flex-col items-end gap-1 mt-1">
                        {(item as any).isOfflineDraft ? (
                          <span className="inline-flex items-center gap-1 text-[9px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300">
                            <Clock className="w-3 h-3 text-amber-600 animate-pulse" />
                            BELUM DISINKRONKAN
                          </span>
                        ) : isRejected ? (
                          <span className="inline-flex items-center gap-1 text-[9px] font-bold px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200">
                            <AlertCircle className="w-3 h-3 text-rose-600" />
                            Revisi
                          </span>
                        ) : isApproved ? (
                          <span className="inline-flex items-center gap-1 text-[9px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                            <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                            Disetujui
                          </span>
                        ) : item.statusManager === ItemStatus.APPROVED && item.statusAdmin === ItemStatus.PENDING ? (
                          <span className="inline-flex items-center gap-1 text-[9px] font-bold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                            <CheckCircle2 className="w-3 h-3 text-blue-600" />
                            Disetujui Manager
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[9px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                            <Clock className="w-3 h-3 text-amber-500" />
                            Proses Review
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Status Review Breakdown (Manager & Finance) */}
                  {(role === Role.USER || role === Role.DIREKTUR || request.status === RequestStatus.CLOSED || [RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN, RequestStatus.PENDING_APPROVAL].includes(request.status)) && (
                    <div className="bg-slate-50/80 rounded-xl p-2 border border-slate-100 mt-2">
                      <div className="grid grid-cols-2 gap-2 text-[10px]">
                        {/* Status Review Manager */}
                        <div className="bg-white p-2 rounded-lg border border-slate-150 flex flex-col justify-between">
                          <span className="text-[9px] font-bold text-slate-500 block mb-1">
                            Review {isRequesterManagerOrFinance ? 'Direktur' : 'Manager'}
                          </span>
                          <div>
                            <span className={`inline-flex items-center gap-1 font-bold px-2 py-0.5 rounded-md text-[9px] ${
                              item.statusManager === ItemStatus.APPROVED
                                ? 'bg-emerald-50 text-emerald-700 border border-emerald-100'
                                : item.statusManager === ItemStatus.REJECTED
                                ? 'bg-red-50 text-red-700 border border-red-100'
                                : 'bg-amber-50 text-amber-700 border border-amber-100'
                            }`}>
                              {item.statusManager === ItemStatus.APPROVED ? (
                                <>
                                  <CheckCircle2 className="w-3 h-3 text-emerald-500 shrink-0" />
                                  <span>Disetujui</span>
                                </>
                              ) : item.statusManager === ItemStatus.REJECTED ? (
                                <>
                                  <XCircle className="w-3 h-3 text-red-500 shrink-0" />
                                  <span>Butuh Revisi</span>
                                </>
                              ) : (
                                <>
                                  <Clock className="w-3 h-3 text-amber-500 shrink-0" />
                                  <span>Menunggu</span>
                                </>
                              )}
                            </span>
                            {item.managerComment && (
                              <p className={`text-[9px] leading-snug mt-1 font-medium ${
                                item.statusManager === ItemStatus.REJECTED ? 'text-red-600 font-bold bg-red-50/50 p-1 rounded border border-red-100/50' : 'text-slate-500 italic'
                              }`}>
                                "{item.managerComment}"
                              </p>
                            )}
                          </div>
                        </div>

                        {/* Status Review Finance */}
                        <div className="bg-white p-2 rounded-lg border border-slate-150 flex flex-col justify-between">
                          <span className="text-[9px] font-bold text-slate-500 block mb-1">Review Finance</span>
                          <div>
                            <span className={`inline-flex items-center gap-1 font-bold px-2 py-0.5 rounded-md text-[9px] ${
                              item.statusAdmin === ItemStatus.APPROVED
                                ? 'bg-emerald-50 text-emerald-700 border border-emerald-100'
                                : item.statusAdmin === ItemStatus.REJECTED
                                ? 'bg-red-50 text-red-700 border border-red-100'
                                : 'bg-amber-50 text-amber-700 border border-amber-100'
                            }`}>
                              {item.statusAdmin === ItemStatus.APPROVED ? (
                                <>
                                  <CheckCircle2 className="w-3 h-3 text-emerald-500 shrink-0" />
                                  <span>Disetujui</span>
                                </>
                              ) : item.statusAdmin === ItemStatus.REJECTED ? (
                                <>
                                  <XCircle className="w-3 h-3 text-red-500 shrink-0" />
                                  <span>Butuh Revisi</span>
                                </>
                              ) : (
                                <>
                                  <Clock className="w-3 h-3 text-amber-500 shrink-0" />
                                  <span>Menunggu</span>
                                </>
                              )}
                            </span>
                            {item.adminComment && (
                              <p className={`text-[9px] leading-snug mt-1 font-medium ${
                                item.statusAdmin === ItemStatus.REJECTED ? 'text-red-600 font-bold bg-red-50/50 p-1 rounded border border-red-100/50' : 'text-slate-500 italic'
                              }`}>
                                "{item.adminComment}"
                              </p>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Role FINANCE: KategoriLaporan Badge & Adjustment Trigger */}
                  {role === Role.FINANCE && !(item as any).isOfflineDraft && (() => {
                    const recordedKategoriRows =
                      financeKategoriRowsByItemId.get(item.id.trim().toUpperCase()) || [];
                    return (
                      <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-3 py-2 space-y-1.5 mt-2">
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wide flex items-center gap-1">
                            <Tags className="w-3 h-3 text-indigo-600 shrink-0" />
                            <span>Kategori Laporan</span>
                          </span>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {isLoadingFinanceKategori && recordedKategoriRows.length === 0 ? (
                              <span className="text-[10px] text-slate-400">Memuat kategori...</span>
                            ) : recordedKategoriRows.length > 0 ? (
                              <>
                                {Array.from(
                                  new Set<string>(
                                    recordedKategoriRows.map((r) => String(r.sumber || ''))
                                  )
                                ).map((sumber) => (
                                  <span
                                    key={sumber}
                                    className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${
                                      FINANCE_KATEGORI_SUMBER_BADGE[sumber] ||
                                      'bg-slate-100 text-slate-700 border-slate-200'
                                    }`}
                                  >
                                    {FINANCE_KATEGORI_SUMBER_LABEL[sumber] || sumber}
                                  </span>
                                ))}
                                {Array.from(
                                  new Set<string>(
                                    recordedKategoriRows.map((r) => String(r.status || ''))
                                  )
                                ).map((st) => (
                                  <span
                                    key={st}
                                    className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${
                                      FINANCE_KATEGORI_STATUS_BADGE[st] ||
                                      'bg-slate-100 text-slate-700 border-slate-200'
                                    }`}
                                  >
                                    {st}
                                  </span>
                                ))}
                              </>
                            ) : (
                              <span className="text-[10px] font-medium text-slate-400">
                                Belum dicatat di sheet KategoriLaporan
                              </span>
                            )}
                            {!readOnlyArchive && (
                              <button
                                type="button"
                                onClick={() => openFinanceKategoriEditor(item, recordedKategoriRows)}
                                className="px-2.5 py-1 rounded-lg bg-teal-50 hover:bg-teal-100 border border-teal-200 text-teal-800 font-bold text-[10px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                                title={
                                  recordedKategoriRows.length > 0
                                    ? 'Sesuaikan atau pecah kategori di sheet KategoriLaporan'
                                    : 'Catat dan sesuaikan kategori item ini ke sheet KategoriLaporan'
                                }
                              >
                                <Edit3 className="w-3 h-3 shrink-0" />
                                <span>
                                  {recordedKategoriRows.length > 0
                                    ? 'Sesuaikan Kategori'
                                    : 'Catat Kategori'}
                                </span>
                              </button>
                            )}
                          </div>
                        </div>

                        {recordedKategoriRows.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {recordedKategoriRows.map((kr) => (
                              <div
                                key={kr.kategoriId}
                                className="inline-flex items-center gap-1.5 text-[11px] bg-white border border-slate-200 rounded-lg px-2 py-1 max-w-full"
                                title={kr.keterangan}
                              >
                                <span className="font-bold text-indigo-800 shrink-0">
                                  {kr.kategori}
                                </span>
                                <span className="text-slate-400">·</span>
                                <span className="text-slate-600 max-w-[160px] truncate">
                                  {kr.keterangan}
                                </span>
                                <span className="font-bold text-slate-900 tabular-nums shrink-0">
                                  {formatIDR(kr.nominal)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Decision Buttons for Manager and Finance (When NOT CLOSED and NOT self-proposal for Manager/Finance) */}
                  {!readOnlyArchive && ((role === Role.MANAGER && !isRequesterManagerOrFinance) || (role === Role.FINANCE && requesterProfile?.role !== Role.FINANCE)) && request.status !== RequestStatus.CLOSED && request.status !== RequestStatus.PENDING_TALANGAN_TRANSFER && (
                    <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100 space-y-2 mt-2">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase">
                        Review Keputusan ({role === Role.MANAGER ? (isRequesterManagerOrFinance ? 'Direktur' : 'Manager') : 'Finance'})
                      </span>
                      
                      {/* If role is Finance, show Manager's decision for context */}
                      {role === Role.FINANCE && (
                        <div className="text-[10px] bg-white border border-slate-100 p-2 rounded-xl text-slate-600 mb-1.5">
                          <span>Status Persetujuan {isRequesterManagerOrFinance ? 'Direktur' : 'Manager'}: </span>
                          <span className={`font-bold ${item.statusManager === ItemStatus.APPROVED ? 'text-emerald-600' : 'text-red-600'}`}>
                            {item.statusManager === ItemStatus.APPROVED ? 'DISETUJUI' : 'REVISI'}
                          </span>
                          {item.managerComment && <p className="italic text-slate-400 mt-0.5">"{item.managerComment}"</p>}
                        </div>
                      )}

                      {(role === Role.MANAGER && item.statusManager === ItemStatus.APPROVED) || (role === Role.FINANCE && item.statusAdmin === ItemStatus.APPROVED) ? (
                        <div className="text-center py-2 bg-emerald-50 border border-emerald-100 rounded-xl text-emerald-700 font-bold text-xs flex items-center justify-center gap-2">
                          <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                          <span>{role === Role.MANAGER ? `Telah Disetujui ${isRequesterManagerOrFinance ? 'Direktur' : 'Manager'}` : 'Telah Disetujui Finance'}</span>
                        </div>
                      ) : (
                        <>
                          <div className="grid grid-cols-2 gap-2">
                            <button
                              type="button"
                              onClick={() => handleDecisionChange(item.id, ItemStatus.APPROVED)}
                              className={`py-2.5 px-4 text-xs font-bold rounded-xl flex items-center justify-center gap-2 transition-all cursor-pointer shadow-sm active:scale-[0.98] ${
                                decisions[item.id]?.status === ItemStatus.APPROVED
                                  ? 'bg-emerald-600 hover:bg-emerald-700 text-white ring-2 ring-emerald-600 ring-offset-2 shadow-emerald-200 shadow-md'
                                  : 'bg-emerald-600 hover:bg-emerald-700 text-white opacity-85 hover:opacity-100'
                              }`}
                            >
                              <Check className="w-4 h-4 text-white" />
                              <span>Setujui</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDecisionChange(item.id, ItemStatus.REJECTED)}
                              className={`py-2.5 px-4 text-xs font-bold rounded-xl flex items-center justify-center gap-2 transition-all cursor-pointer shadow-sm active:scale-[0.98] ${
                                decisions[item.id]?.status === ItemStatus.REJECTED
                                  ? 'bg-amber-600 hover:bg-amber-700 text-white ring-2 ring-amber-600 ring-offset-2 shadow-amber-200 shadow-md'
                                  : 'bg-amber-600 hover:bg-amber-700 text-white opacity-85 hover:opacity-100'
                              }`}
                            >
                              <X className="w-4 h-4 text-white" />
                              <span>Revisi</span>
                            </button>
                          </div>

                          {/* If rejected/revision, reason is required */}
                          {decisions[item.id]?.status === ItemStatus.REJECTED && (
                            <div className="space-y-1 mt-1.5">
                              <label className="block text-[9px] font-bold text-red-500 uppercase">Alasan Revisi (Wajib)</label>
                              <div className="relative">
                                <input
                                  type="text"
                                  value={decisions[item.id]?.comment || ''}
                                  onChange={(e) => handleCommentChange(item.id, e.target.value)}
                                  placeholder="Contoh: Bukti buram, Nominal tidak sesuai nota"
                                  className="w-full pl-8 pr-2 py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                                  required
                                />
                                <MessageSquare className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {/* Actions Bar */}
                  <div className="flex items-center justify-between pt-2 border-t border-slate-50 text-xs">
                    <div className="flex items-center gap-3 flex-wrap">
                      <button
                        type="button"
                        onClick={() => setPreviewItem(item)}
                        className="text-indigo-600 hover:text-indigo-800 font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <span>Nota</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </button>

                      {(role === Role.MANAGER || role === Role.FINANCE || role === Role.DIREKTUR) && (
                        <button
                          type="button"
                          onClick={() => setViewingActivityItem({ item, date: item.tanggalPenggunaan })}
                          className="text-slate-600 hover:text-slate-800 font-semibold flex items-center gap-1 cursor-pointer border-l border-slate-200 pl-3"
                          title="Lihat Aktivitas Lapangan User"
                        >
                          <span>Aktivitas</span>
                          <Compass className="w-3.5 h-3.5 text-indigo-500" />
                        </button>
                      )}

                      {hasBbmAccess && (role === Role.MANAGER || role === Role.FINANCE || role === Role.DIREKTUR) && (
                        <button
                          type="button"
                          onClick={() => setViewingBbmItem({
                            item,
                            date: item.tanggalPenggunaan,
                            userEmail: request.userEmail,
                            userName: requesterProfile?.nama || request.userEmail
                          })}
                          className="text-amber-700 hover:text-amber-900 font-semibold flex items-center gap-1 cursor-pointer border-l border-slate-200 pl-3"
                          title="Cek Pengisian BBM Duren Sawit User"
                        >
                          <span>BBM Duren Sawit</span>
                          <Fuel className="w-3.5 h-3.5 text-amber-600" />
                        </button>
                      )}

                      {(role === Role.MANAGER || role === Role.FINANCE) && item.isBBM && (
                        <button
                          type="button"
                          onClick={() => setReviewBbmItem(item)}
                          className="text-orange-700 hover:text-orange-900 font-semibold flex items-center gap-1 cursor-pointer border-l border-slate-200 pl-3"
                          title="Review Aktivitas Kendaraan berdasarkan Plat Nomor sejak pembelian BBM ini"
                        >
                          <span>Review BBM</span>
                          <Fuel className="w-3.5 h-3.5 text-orange-600" />
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => setHistoryModalItem(item)}
                        className="text-indigo-600 hover:text-indigo-800 font-semibold flex items-center gap-1 cursor-pointer border-l border-slate-200 pl-3"
                        title="Lihat Riwayat Approval & Revisi Item ini"
                      >
                        <History className="w-3.5 h-3.5 text-indigo-500" />
                        <span>Riwayat</span>
                      </button>
                    </div>

                     {/* Show delete or edit options if the item has not been approved by either Manager or Admin (isLocked) and current user is submitter */}
                    {(() => {
                      const isOpBiasaByUser = isUserRole && isRegularOpRequest(request);
                      const canDeleteThisOpItem = !isOpBiasaByUser || canUserDeleteOpUsageItem(request, item);
                      const isStatusAllowed = [
                        RequestStatus.PENDING_APPROVAL,
                        RequestStatus.PENDING_TALANGAN_TRANSFER,
                        RequestStatus.TRANSFERRED,
                        RequestStatus.TRANSFER_BERTAHAP,
                        RequestStatus.REPORTING,
                        RequestStatus.REVIEW_MANAGER,
                        RequestStatus.REVIEW_ADMIN
                      ].includes(request.status);

                      if (readOnlyArchive || !isSubmitter || isLocked || !isStatusAllowed) return null;

                      return (
                        <div className="flex items-center gap-1.5">
                          {isRejected && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleEditClick(item)}
                                className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-lg font-semibold flex items-center gap-1 transition-all cursor-pointer text-xs"
                                title="Perbaiki / Ajukan Kembali"
                              >
                                <Edit2 className="w-3.5 h-3.5" />
                                <span>Perbaiki</span>
                              </button>
                              {canDeleteThisOpItem && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setDeleteError(null);
                                    setItemPendingDelete(item);
                                  }}
                                  className="p-1.5 text-rose-500 hover:text-rose-700 hover:bg-rose-50 rounded-lg transition-all cursor-pointer"
                                  title="Hapus Item Laporan yang Perlu Revisi"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </>
                          )}
                          {!isRejected && (isOpBiasaByUser ? canDeleteThisOpItem : !hasRejectedItems) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDeleteError(null);
                                setItemPendingDelete(item);
                              }}
                              className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-all cursor-pointer"
                              title="Hapus Item Laporan"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Trigger Button to Open Input Form Modal (Only for Submitter of the Request) */}
      {!readOnlyArchive && isSubmitter && (
        canUserAddItems ? (
          !hasRejectedItems ? (
            <button
              onClick={() => {
                setEditingItem(null);
                setTanggal(new Date().toISOString().split('T')[0]);
                setNominal('');
                setKeterangan('');
                setIsBBM(false);
                setBbmMbpType(null);
                setPlatNomorKendaraan('');
                setSelectedFile(null);
                setActionError(null);
                setIsFormOpen(true);
              }}
              className="w-full py-3 border-2 border-dashed border-indigo-200 hover:border-indigo-400 bg-indigo-50/20 hover:bg-indigo-50/50 text-indigo-600 rounded-2xl text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer shadow-sm"
            >
              <Plus className="w-4.5 h-4.5" />
              <span>{isTalangan ? 'Tambah Item Talangan' : 'Tambah Rincian Penggunaan'}</span>
            </button>
          ) : (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3.5 text-xs text-amber-800 flex items-start gap-2.5">
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
              <div className="space-y-0.5">
                <p className="font-bold">Perbaikan Laporan Diperlukan</p>
                <p className="text-[11px] text-amber-700 leading-relaxed">
                  Terdapat item laporan yang ditolak / butuh revisi. Anda dapat memperbaiki atau menghapus item yang bersangkutan tanpa perlu memperbaikinya.
                </p>
              </div>
            </div>
          )
        ) : (
          !isTalangan && [RequestStatus.PENDING_APPROVAL, RequestStatus.APPROVED, RequestStatus.PARTIALLY_APPROVED, RequestStatus.PENDING_PENGAJUAN_TRANSFER].includes(request.status) && (
            <div className="bg-amber-50/80 border border-amber-200/80 rounded-2xl p-3.5 text-xs text-amber-800 flex items-start gap-2.5">
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
              <div className="space-y-0.5">
                <p className="font-bold">Menunggu Transfer Finance</p>
                <p className="text-[11px] text-amber-700 leading-relaxed">
                  Rincian penggunaan nota dapat diisi setelah anggaran disetujui dan ditransfer oleh Finance.
                </p>
              </div>
            </div>
          )
        )
      )}



      {/* Form Closing Card & Submit Review Button for Manager/Finance */}
      {!readOnlyArchive && ((role === Role.MANAGER && !isRequesterManagerOrFinance) || (role === Role.FINANCE && requesterProfile?.role !== Role.FINANCE)) && request.status !== RequestStatus.PENDING_TALANGAN_TRANSFER && request.status !== RequestStatus.CLOSED && onSubmitReview && currentItems.length > 0 && (
        <div className="space-y-3 pt-2 relative overflow-hidden rounded-2xl">
          <FormProgressOverlay
            isOpen={isSubmittingReview}
            title="Menyimpan Hasil Review"
            step={reviewStep}
            isSuccess={isReviewSuccess}
          />
          {/* Form Closing Banner for Finance when all items approved */}
          {(() => {
            const allApprovedByFinance = currentItems.length > 0 && currentItems.every(i => {
              const dec = decisions[i.id];
              return (dec ? dec.status : i.statusAdmin) === ItemStatus.APPROVED;
            });

            const totalApproved = currentItems
              .filter(i => (decisions[i.id]?.status || i.statusAdmin) === ItemStatus.APPROVED)
              .reduce((sum, i) => sum + i.nominal, 0);

            const totalTransfer = parseNumericValue(request.adminActionAmount || request.jumlahPengajuan);
            const selisih = totalApproved - totalTransfer;

            if (role === Role.FINANCE && allApprovedByFinance) {
              if (isTalangan) {
                return (
                  <div className="bg-gradient-to-br from-indigo-950 via-slate-900 to-blue-950 text-white p-4.5 rounded-2xl border border-indigo-700/60 shadow-xl space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2.5">
                        <div className="w-9 h-9 rounded-xl bg-indigo-500/20 border border-indigo-400/40 flex items-center justify-center text-indigo-300">
                          <ShieldCheck className="w-5 h-5" />
                        </div>
                        <div>
                          <h4 className="text-xs font-bold text-white">Verifikasi Dana Talangan Selesai</h4>
                          <p className="text-[10px] text-indigo-200">Seluruh item disetujui. Pengajuan akan dipindahkan ke Menunggu Transfer.</p>
                        </div>
                      </div>
                      <span className="text-[9px] font-extrabold uppercase px-2.5 py-1 rounded-lg bg-indigo-500/30 text-indigo-300 border border-indigo-400/30">
                        Siap Transfer
                      </span>
                    </div>
                    <div className="bg-slate-800/60 p-3 rounded-xl border border-slate-700/50 flex items-center justify-between text-xs">
                      <span className="text-[10px] text-slate-400 font-semibold uppercase">Total Reimbursement Disetujui</span>
                      <span className="font-bold text-emerald-300 font-display text-sm">{formatIDR(totalApproved)}</span>
                    </div>
                  </div>
                );
              }

              return (
                <div className="bg-gradient-to-br from-emerald-950 via-slate-900 to-indigo-950 text-white p-4.5 rounded-2xl border border-emerald-700/60 shadow-xl space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                      <div className="w-9 h-9 rounded-xl bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-emerald-300">
                        <ShieldCheck className="w-5 h-5" />
                      </div>
                      <div>
                        <h4 className="text-xs font-bold text-white">Form Closing Laporan Keuangan</h4>
                        <p className="text-[10px] text-emerald-200">Seluruh item laporan telah disetujui Finance. Siap diproses Closing.</p>
                      </div>
                    </div>
                    <span className="text-[9px] font-extrabold uppercase px-2.5 py-1 rounded-lg bg-emerald-500/30 text-emerald-300 border border-emerald-400/30">
                      Ready for Closing
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2.5 pt-2.5 border-t border-slate-700/60 text-xs">
                    <div className="bg-slate-800/60 p-2.5 rounded-xl border border-slate-700/50">
                      <span className="text-[9px] text-slate-400 block font-semibold uppercase">Total Transfer</span>
                      <span className="font-bold text-white font-display text-xs">{formatIDR(totalTransfer)}</span>
                    </div>
                    <div className="bg-slate-800/60 p-2.5 rounded-xl border border-slate-700/50">
                      <span className="text-[9px] text-slate-400 block font-semibold uppercase">Total Laporan</span>
                      <span className="font-bold text-emerald-300 font-display text-xs">{formatIDR(totalApproved)}</span>
                    </div>
                    <div className="bg-slate-800/60 p-2.5 rounded-xl border border-slate-700/50">
                      <span className="text-[9px] text-slate-400 block font-semibold uppercase">Rekonsiliasi</span>
                      <span className={`font-bold font-display text-xs ${selisih === 0 ? 'text-emerald-400' : selisih > 0 ? 'text-amber-300' : 'text-blue-300'}`}>
                        {selisih === 0 ? 'Pas / Clear' : selisih > 0 ? `+${formatIDR(selisih)}` : formatIDR(selisih)}
                      </span>
                    </div>
                  </div>
                </div>
              );
            }
            return null;
          })()}

          {actionError && (
            <div className="bg-red-50 border border-red-100 text-red-600 rounded-xl p-3 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{actionError}</span>
            </div>
          )}

          {offlineMapped.length > 0 && role === Role.FINANCE && (
            <div className="bg-amber-50 border border-amber-200 text-amber-800 rounded-xl p-3 text-xs flex items-start gap-2 animate-slide-up">
              <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 mt-0.5" />
              <span>Perhatian: Masih terdapat {offlineMapped.length} item laporan yang belum disinkronkan pada perangkat ini. Harap sinkronkan semua item terlebih dahulu sebelum menyelesaikan review/closing.</span>
            </div>
          )}

          <button
            onClick={handleSubmitReview}
            disabled={isSubmittingReview || !hasAtLeastOneDecision || (role === Role.FINANCE && offlineMapped.length > 0)}
            className={`w-full py-3 text-white font-bold text-xs rounded-2xl flex items-center justify-center gap-2 shadow-md transition-all ${
              !hasAtLeastOneDecision || (role === Role.FINANCE && offlineMapped.length > 0)
                ? 'bg-slate-300 text-slate-500 cursor-not-allowed shadow-none'
                : role === Role.FINANCE && currentItems.length > 0 && currentItems.every(i => (decisions[i.id]?.status || i.statusAdmin) === ItemStatus.APPROVED)
                ? 'bg-emerald-600 hover:bg-emerald-700 shadow-emerald-200 cursor-pointer'
                : 'bg-indigo-600 hover:bg-indigo-700 shadow-indigo-100 cursor-pointer'
            } disabled:bg-slate-300 disabled:text-slate-500 disabled:cursor-not-allowed disabled:shadow-none`}
          >
            {role === Role.FINANCE && currentItems.length > 0 && currentItems.every(i => (decisions[i.id]?.status || i.statusAdmin) === ItemStatus.APPROVED) ? (
              <>
                <ShieldCheck className="w-4.5 h-4.5 text-emerald-200" />
                <span>
                  {isSubmittingReview
                    ? 'Memproses Review...'
                    : isTalangan
                    ? 'Simpan Review & Masuk Menunggu Transfer'
                    : 'Simpan Review & Buka Form Closing'}
                </span>
              </>
            ) : (
              <>
                <Send className="w-4 h-4" />
                <span>{isSubmittingReview ? 'Menyimpan Keputusan...' : 'Simpan Keputusan Review'}</span>
              </>
            )}
          </button>
        </div>
      )}

      {/* ----------------- POPUP MODAL FORM INPUT ----------------- */}
      {isFormOpen && role !== Role.DIREKTUR && (
        <div className="fixed inset-0 bg-slate-900/15 backdrop-blur-[2px] z-50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white w-full max-w-md rounded-3xl shadow-2xl overflow-hidden animate-scale-up border border-slate-100 flex flex-col my-8 relative">
            <FormProgressOverlay
              isOpen={uploading}
              title={editingItem ? 'Memperbarui Item Laporan' : (isTalangan ? 'Menyimpan Item Talangan' : 'Menyimpan Item Laporan')}
              step={savingStep}
              isSuccess={isSuccess}
            />
            {/* Header */}
            <div className="flex items-center justify-between p-5 border-b border-slate-100 bg-slate-50/50">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-indigo-50 flex items-center justify-center text-indigo-600">
                  <Plus className="w-4.5 h-4.5" />
                </div>
                <h4 className="text-xs font-bold text-slate-800">
                  {editingItem ? 'Edit Item Laporan' : isTalangan ? 'Tambah Item Talangan' : 'Tambah Rincian Penggunaan'}
                </h4>
              </div>
              <button
                type="button"
                onClick={handleCancelEdit}
                className="w-8 h-8 rounded-xl hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-all cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Form Content */}
            <form onSubmit={handleItemSubmit} className="p-5 space-y-4 overflow-y-auto max-h-[70vh]">
              {actionError && (
                <div className="bg-red-50 border border-red-100 text-red-600 rounded-2xl p-3.5 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{actionError}</span>
                </div>
              )}

              {/* Date */}
              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">Tanggal Penggunaan</label>
                <div className="relative">
                  <input
                    type="date"
                    value={tanggal}
                    onChange={(e) => setTanggal(e.target.value)}
                    className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                    required
                  />
                  <Calendar className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                </div>
                {/* Informative Activity Check Indicator (Opsi 1) */}
                {tanggal && (() => {
                  const applicantEmail = String(request.userEmail || userProfile?.email || '').trim().toLowerCase();
                  const safeActs = Array.isArray(activities) ? activities : [];
                  const matchedActs = safeActs.filter(a =>
                    a && typeof a.userEmail === 'string' && a.userEmail.trim().toLowerCase() === applicantEmail && a.tanggal === tanggal
                  );
                  const hasAct = matchedActs.length > 0;
                  return hasAct ? (
                    <div className="mt-1.5 text-[10px] font-semibold text-emerald-700 bg-emerald-50/80 border border-emerald-200/60 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      <span>Ditemukan {matchedActs.length} Laporan Kegiatan Harian (Activity Log) Anda pada tanggal ini.</span>
                    </div>
                  ) : (
                    <div className="mt-1.5 text-[10px] font-medium text-amber-800 bg-amber-50/80 border border-amber-200/80 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      <span>Belum ada Laporan Kegiatan Harian (Activity Log) atas nama Anda pada tanggal ini.</span>
                    </div>
                  );
                })()}
              </div>

              {/* Nominal */}
              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">Nominal (Rupiah)</label>
                <div className="relative">
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    value={nominal}
                    onChange={(e) => setNominal(e.target.value.replace(/\D/g, ''))}
                    placeholder="contoh: 450000"
                    className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                    required
                  />
                  <Coins className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                </div>
                {nominal && parseNumericValue(nominal) > 0 && (
                  <p className="text-[10px] text-indigo-600 font-semibold mt-1">
                    Format: {formatIDR(nominal)}
                  </p>
                )}
              </div>

              {/* Keterangan */}
              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">Keterangan Belanja</label>
                <div className="relative">
                  <textarea
                    value={keterangan}
                    onChange={(e) => setKeterangan(e.target.value)}
                    placeholder="contoh: Makan siang tim survey, Bensin mobil dinas"
                    rows={3}
                    className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none resize-y"
                    required
                  />
                  <FileText className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                </div>
              </div>

              {/* Pengisian BBM Checkbox & Plat Nomor Kendaraan */}
              <div className="space-y-2.5 bg-slate-50/80 border border-slate-200/80 p-3.5 rounded-2xl">
                <label
                  htmlFor="usage-is-bbm-checkbox"
                  className="flex items-center gap-2.5 cursor-pointer select-none"
                >
                  <input
                    id="usage-is-bbm-checkbox"
                    type="checkbox"
                    checked={isBBM}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setIsBBM(checked);
                      if (!checked) {
                        setBbmMbpType(null);
                        setPlatNomorKendaraan('');
                      }
                      if (actionError) setActionError(null);
                    }}
                    className="w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer accent-indigo-600"
                  />
                  <div className="flex items-center gap-1.5">
                    <Fuel className={`w-3.5 h-3.5 ${isBBM ? 'text-amber-600' : 'text-slate-400'}`} />
                    <span className="text-xs font-bold text-slate-700">Pengisian BBM</span>
                  </div>
                </label>

                {/* Opsi BBM Genset / BBM Pickup dalam satu badge - Khusus ROLE USER SubDivisi MBP */}
                {isMbpUser && isBBM && (
                  <div className="bg-white border border-amber-200/90 rounded-xl p-2.5 space-y-2 animate-fade-in">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                        JENIS BBM <span className="text-red-500">*</span>
                      </span>
                      <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                        Wajib pilih salah satu
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label
                        htmlFor="usage-bbm-genset-checkbox"
                        className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border cursor-pointer select-none transition-all ${
                          bbmMbpType === 'GENSET'
                            ? 'bg-amber-50/80 border-amber-300 text-amber-900'
                            : 'bg-slate-50/70 border-slate-200 text-slate-700 hover:bg-slate-100/70'
                        }`}
                      >
                        <input
                          id="usage-bbm-genset-checkbox"
                          type="checkbox"
                          checked={bbmMbpType === 'GENSET'}
                          onChange={(e) => {
                            setBbmMbpType(e.target.checked ? 'GENSET' : null);
                            if (actionError) setActionError(null);
                          }}
                          className="w-4 h-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500 cursor-pointer accent-amber-600"
                        />
                        <span className="text-xs font-bold">BBM Genset</span>
                      </label>

                      <label
                        htmlFor="usage-bbm-pickup-checkbox"
                        className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border cursor-pointer select-none transition-all ${
                          bbmMbpType === 'PICKUP'
                            ? 'bg-indigo-50/80 border-indigo-300 text-indigo-900'
                            : 'bg-slate-50/70 border-slate-200 text-slate-700 hover:bg-slate-100/70'
                        }`}
                      >
                        <input
                          id="usage-bbm-pickup-checkbox"
                          type="checkbox"
                          checked={bbmMbpType === 'PICKUP'}
                          onChange={(e) => {
                            setBbmMbpType(e.target.checked ? 'PICKUP' : null);
                            if (actionError) setActionError(null);
                          }}
                          className="w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer accent-indigo-600"
                        />
                        <span className="text-xs font-bold">BBM Kendaraan</span>
                      </label>
                    </div>
                  </div>
                )}

                {isBBM && (
                  <div className="pt-1 animate-fade-in">
                    <PlatNomorSmartInput
                      id="usage-plat-nomor-input"
                      label="Plat Nomor Kendaraan"
                      value={platNomorKendaraan}
                      onChange={setPlatNomorKendaraan}
                      activities={activities}
                      currentUserEmail={userProfile?.email || request.userEmail}
                      required
                      showRequirementBadge
                      requirementBadgeText="Wajib diisi"
                      placeholder="Contoh: B1234XYZ atau ketik 4 angka"
                      onClearParentError={() => {
                        if (actionError) setActionError(null);
                      }}
                    />
                  </div>
                )}
              </div>

              {/* Bukti File / Nota Source Selection */}
              <div className="space-y-2 pt-1">
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider">Bukti / Nota Pembayaran</label>
                
                {/* File Status Indicator */}
                {selectedFile ? (
                  <div className="bg-emerald-50 border border-emerald-100 text-emerald-700 p-3 rounded-xl text-xs flex items-center justify-between">
                    <div className="flex items-center gap-2 truncate">
                      <CheckCircle2 className="w-4.5 h-4.5 text-emerald-500 shrink-0" />
                      <div className="truncate">
                        <p className="font-bold truncate">{selectedFile.name}</p>
                        <p className="text-[9px] text-emerald-500 font-mono">{(selectedFile.size / 1024).toFixed(0)} KB</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedFile(null)}
                      className="text-[10px] font-bold text-red-500 hover:text-red-700 hover:underline px-2 py-1 bg-red-50 rounded-lg shrink-0 cursor-pointer"
                    >
                      Hapus
                    </button>
                  </div>
                ) : editingItem ? (
                  <div className="bg-indigo-50 border border-indigo-100 text-indigo-700 p-3 rounded-xl text-xs flex items-center gap-2">
                    <Info className="w-4.5 h-4.5 text-indigo-500 shrink-0" />
                    <span>Menggunakan Nota sebelumnya (tetap aman jika tidak diganti)</span>
                  </div>
                ) : (
                  <div className="bg-amber-50 border border-amber-100 text-amber-700 p-3 rounded-xl text-xs flex items-center gap-2">
                    <AlertCircle className="w-4.5 h-4.5 text-amber-500 shrink-0" />
                    <span>Bukti nota wajib diupload atau diambil foto kamera</span>
                  </div>
                )}

                {/* Hidden Input Selectors */}
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleFileChange}
                  accept="image/*,application/pdf"
                  className="hidden"
                />
                <input
                  type="file"
                  ref={cameraInputRef}
                  onChange={(e) => {
                    if (e.target.files && e.target.files[0]) {
                      setSelectedFile(e.target.files[0]);
                    }
                  }}
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                />

                {/* Capture/Upload Options Panel */}
                <div className="grid grid-cols-2 gap-2">
                  {/* Native device camera */}
                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    className="p-3 bg-indigo-50/80 hover:bg-indigo-100/80 text-indigo-700 border border-indigo-200/80 rounded-xl text-center flex flex-col items-center justify-center gap-1.5 transition-all text-[10px] font-bold cursor-pointer"
                  >
                    <Camera className="w-5 h-5 text-indigo-600" />
                    <span>Kamera HP</span>
                  </button>

                  {/* Choose file / gallery */}
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="p-3 bg-slate-50 hover:bg-indigo-50 hover:text-indigo-600 border border-slate-200 rounded-xl text-center flex flex-col items-center justify-center gap-1.5 transition-all text-[10px] font-bold text-slate-600 cursor-pointer"
                  >
                    <UploadCloud className="w-5 h-5 text-indigo-500" />
                    <span>File / Galeri</span>
                  </button>
                </div>
              </div>

              {/* Submit Action Buttons */}
              <div className="pt-3 border-t border-slate-100 flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCancelEdit}
                  className="flex-1 py-2 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold rounded-xl text-xs cursor-pointer transition-all text-center"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={uploading}
                  className="flex-1 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1.5 shadow-md shadow-indigo-100 disabled:bg-slate-300 transition-all cursor-pointer"
                >
                  {uploading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Menyimpan...</span>
                    </>
                  ) : (
                    <>
                      <Check className="w-4 h-4" />
                      <span>Simpan</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ----------------- POPUP MODAL BUKTI PREVIEW ----------------- */}
      {previewItem && createPortal(
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-[100000] flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl p-5 space-y-4 animate-scale-up relative border border-slate-100 flex flex-col max-h-[90vh] my-auto">
            {/* Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-xs font-bold text-slate-400 uppercase tracking-widest">BUKTI NOTA PEMBAYARAN</h3>
                <h4 className="text-sm font-bold text-slate-800 mt-0.5">{previewItem.keterangan}</h4>
              </div>
              <button
                type="button"
                onClick={() => setPreviewItem(null)}
                className="w-8 h-8 rounded-xl hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-all cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Receipt metadata info */}
            <div className="bg-slate-50 rounded-2xl p-3 text-xs text-slate-600 grid grid-cols-2 gap-2 border border-slate-100">
              <div>
                <span className="text-[9px] text-slate-400 font-bold block uppercase">Nominal Laporan</span>
                <span className="font-bold text-slate-800">{formatIDR(previewItem.nominal)}</span>
              </div>
              <div>
                <span className="text-[9px] text-slate-400 font-bold block uppercase">Tanggal Belanja</span>
                <span className="font-bold text-indigo-600">{previewItem.tanggalPenggunaan}</span>
              </div>
            </div>

            {/* Inline Preview Window */}
            <div className="flex-1 bg-slate-100 rounded-2xl border border-slate-200 overflow-hidden flex flex-col items-center justify-center min-h-[300px] relative p-1">
              {previewItem.buktiFileId ? (
                <ZoomableImage
                  src={`https://drive.google.com/thumbnail?sz=w1000&id=${previewItem.buktiFileId}`}
                  alt="Bukti Nota"
                  maxHeightClass="max-h-[45vh]"
                  onError={(e) => {
                    e.currentTarget.style.display = 'none';
                    const fallback = document.getElementById('preview-fallback');
                    if (fallback) fallback.classList.remove('hidden');
                  }}
                />
              ) : null}
              
              {/* Fallback block for direct preview errors or non-image types (like PDF) */}
              <div 
                id="preview-fallback" 
                className={`flex flex-col items-center justify-center text-center p-6 text-slate-500 space-y-2 ${previewItem.buktiFileId ? 'hidden absolute inset-0 bg-slate-50 flex' : ''}`}
              >
                <FileText className="w-12 h-12 text-slate-300" />
                <p className="text-xs font-bold text-slate-700">Dokumen Nota Terlampir</p>
                <p className="text-[10px] text-slate-400 max-w-[240px]">Bukti nota ini tidak dapat ditampilkan sebagai gambar langsung (format PDF atau pembatasan akses). Silakan unduh atau buka langsung.</p>
              </div>
            </div>

            {/* Action footer */}
            <div className="pt-3 border-t border-slate-100 flex gap-2">
              <button
                type="button"
                onClick={() => setPreviewItem(null)}
                className="flex-1 py-2 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold rounded-xl text-xs transition-all cursor-pointer text-center"
              >
                Tutup Preview
              </button>
              <a
                href={previewItem.buktiUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1.5 transition-all shadow-md shadow-indigo-100 text-center"
              >
                <ExternalLink className="w-4 h-4" />
                <span>Buka Nota Asli</span>
              </a>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ----------------- POPUP MODAL REQUEST PROOF PREVIEW ----------------- */}
      {previewRequestProof && request.buktiTransferUrl && (
        <div className="fixed inset-0 bg-slate-900/15 backdrop-blur-[2px] z-50 flex items-center justify-center p-4">
          <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl p-5 space-y-4 animate-scale-up relative border border-slate-100 flex flex-col max-h-[90vh]">
            {/* Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-xs font-bold text-indigo-500 uppercase tracking-widest">BUKTI TRANSFER / PENYESUAIAN</h3>
                <h4 className="text-sm font-bold text-slate-800 mt-0.5 whitespace-pre-wrap">{request.keterangan}</h4>
              </div>
              <button
                type="button"
                onClick={() => setPreviewRequestProof(false)}
                className="w-8 h-8 rounded-xl hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-all cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Receipt metadata info */}
            <div className="bg-slate-50 rounded-2xl p-3 text-xs text-slate-600 flex flex-col gap-2 border border-slate-100">
              <div>
                <span className="text-[9px] text-slate-400 font-bold block uppercase">ID Proses (UID)</span>
                <span className="font-bold text-indigo-600">{request.id}</span>
              </div>
              <div>
                <span className="text-[9px] text-slate-400 font-bold block uppercase">Jumlah Transfer / Penyesuaian</span>
                <span className="font-bold text-slate-800">{formatIDR(request.adminActionAmount)}</span>
              </div>
              {request.adminActionTime && (
                <div>
                  <span className="text-[9px] text-slate-400 font-bold block uppercase">Waktu Transfer Finance</span>
                  <span className="font-bold text-emerald-600 font-mono text-[11px]">{request.adminActionTime}</span>
                </div>
              )}
            </div>

            {/* Inline Preview Window */}
            <div className="flex-1 bg-slate-100 rounded-2xl border border-slate-200 overflow-hidden flex flex-col items-center justify-center min-h-[300px] relative p-1">
              {request.buktiTransferFileId ? (
                <ZoomableImage
                  src={`https://drive.google.com/thumbnail?sz=w1000&id=${request.buktiTransferFileId}`}
                  alt="Bukti Transfer / Penyesuaian"
                  maxHeightClass="max-h-[45vh]"
                  onError={(e) => {
                    e.currentTarget.style.display = 'none';
                    const fallback = document.getElementById('request-preview-fallback');
                    if (fallback) fallback.classList.remove('hidden');
                  }}
                />
              ) : null}
              
              {/* Fallback block for direct preview errors or non-image types (like PDF) */}
              <div 
                id="request-preview-fallback" 
                className={`flex flex-col items-center justify-center text-center p-6 text-slate-500 space-y-2 ${request.buktiTransferFileId ? 'hidden absolute inset-0 bg-slate-50 flex' : ''}`}
              >
                <FileText className="w-12 h-12 text-slate-300" />
                <p className="text-xs font-bold text-slate-700">Dokumen Lampiran Terlampir</p>
                <p className="text-[10px] text-slate-400 max-w-[240px]">Dokumen ini tidak dapat ditampilkan sebagai gambar langsung (format PDF atau pembatasan akses). Silakan unduh atau buka langsung.</p>
              </div>
            </div>

            {/* Action footer */}
            <div className="pt-3 border-t border-slate-100 flex gap-2">
              <button
                type="button"
                onClick={() => setPreviewRequestProof(false)}
                className="flex-1 py-2 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold rounded-xl text-xs transition-all cursor-pointer text-center"
              >
                Tutup Preview
              </button>
              <a
                href={request.buktiTransferUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1.5 transition-all shadow-md shadow-indigo-100 text-center"
              >
                <ExternalLink className="w-4 h-4" />
                <span>Buka Dokumen Asli</span>
              </a>
            </div>
          </div>
        </div>
      )}

      {/* Activities Popup Modal */}
      {viewingActivityItem && createPortal(
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-[100000] flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white rounded-3xl p-5 max-w-lg w-full shadow-2xl border border-slate-200 flex flex-col max-h-[85vh] animate-scale-up my-auto relative">
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 gap-2">
              <div className="flex-1 min-w-0">
                <h3 className="font-display font-bold text-slate-800 text-sm">Aktivitas Lapangan Pemohon</h3>
                <p className="text-[10px] text-slate-500 font-medium truncate">
                  User: <span className="font-bold text-slate-700">{request.userEmail}</span>
                </p>
              </div>

              {/* Tanggal Picker Filter */}
              <div className="flex items-center gap-1.5 bg-indigo-50 border border-indigo-200/80 px-2.5 py-1 rounded-xl shrink-0">
                <Calendar className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                <input
                  type="date"
                  value={activeActivityModalDate || selectedActivityDate || viewingActivityItem.date}
                  onChange={(e) => setSelectedActivityDate(e.target.value)}
                  className="text-xs font-semibold text-indigo-900 bg-transparent border-none outline-hidden p-0 cursor-pointer focus:ring-0"
                />
              </div>
            </div>

            {/* Modal Content - List of Activities */}
            <div className="flex-1 overflow-y-auto py-4 space-y-4 pr-1">
              {(() => {
                const activeDate = activeActivityModalDate || selectedActivityDate || viewingActivityItem.date;
                const matchedActivities: (UserActivity | ArchivedActivityRecord)[] =
                  activeMatchedActivitiesForModal.length > 0
                    ? activeMatchedActivitiesForModal
                    : archivedActivitiesForModal;
                const archivedCount = matchedActivities.filter(
                  (a) => (a as ArchivedActivityRecord).isArchived
                ).length;

                if (isLoadingArchivedActivities && matchedActivities.length === 0) {
                  return (
                    <div className="text-center py-8 text-slate-500 space-y-2">
                      <Loader2 className="w-7 h-7 mx-auto text-amber-500 animate-spin" />
                      <p className="text-xs font-semibold text-slate-600">
                        Memeriksa data aktivitas di arsip...
                      </p>
                      <p className="text-[11px] text-slate-400">
                        Tanggal {activeDate}
                      </p>
                    </div>
                  );
                }

                if (matchedActivities.length === 0) {
                  return (
                    <div className="text-center py-8 text-slate-400 space-y-2">
                      <ClipboardList className="w-10 h-10 mx-auto text-slate-300" />
                      <p className="text-xs font-medium">Tidak ada aktivitas lapangan yang tercatat untuk tanggal {activeDate}.</p>
                    </div>
                  );
                }

                return (
                  <>
                    {archivedCount > 0 && (
                      <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-amber-50 border border-amber-200/80 text-amber-900 text-[11px] font-semibold">
                        <Archive className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                        <span>
                          Menampilkan {archivedCount} aktivitas dari File Arsip (read-only).
                        </span>
                      </div>
                    )}
                    {matchedActivities.map((act, i) => {
                      const isArchivedAct = Boolean((act as ArchivedActivityRecord).isArchived);
                      return (
                  <div
                    key={act.id || i}
                    className={`border rounded-2xl p-4 space-y-3 shadow-xs ${
                      isArchivedAct
                        ? 'border-amber-200/90 bg-amber-50/30'
                        : 'border-slate-150 bg-slate-50/50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="inline-block bg-indigo-50 text-indigo-700 text-[9px] font-bold px-2 py-0.5 rounded-full">
                            SITE: {act.siteId}
                          </span>
                          {isArchivedAct && (
                            <span
                              className="inline-flex items-center gap-1 bg-amber-100 text-amber-800 border border-amber-300 text-[9px] font-bold px-2 py-0.5 rounded-full"
                              title={(act as ArchivedActivityRecord).archiveFileName || 'Data dari File Arsip'}
                            >
                              <Archive className="w-2.5 h-2.5 text-amber-700 shrink-0" />
                              Dari Arsip
                            </span>
                          )}
                        </div>
                        <h4 className="text-xs font-bold text-slate-800 leading-snug">{act.siteName}</h4>
                      </div>

                      {act.buktiUrl && (
                        <button
                          type="button"
                          onClick={() => {
                            setPreviewActivityPhoto({
                              url: act.buktiUrl,
                              fileId: act.buktiFileId,
                              title: `Foto Aktivitas Site: ${act.siteId} (${act.siteName})`
                            });
                          }}
                          className="px-2.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-[10px] font-bold rounded-lg transition-colors flex items-center gap-1 cursor-pointer shrink-0 shadow-sm"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Lihat Foto</span>
                        </button>
                      )}
                    </div>

                    <div>
                      <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider block mb-0.5">KETERANGAN</span>
                      <p className="text-xs text-slate-600 font-normal leading-relaxed whitespace-pre-wrap bg-white p-2.5 rounded-xl border border-slate-100">
                        {act.keterangan || '-'}
                      </p>
                    </div>

                    {(act.coordinatesActual || act.coordinatesDb) && (
                      <div className="space-y-1.5 text-[10px] text-slate-500 font-mono bg-indigo-50/40 p-2.5 rounded-xl border border-indigo-100/30">
                        {(() => {
                          const siteIdLabel = act.siteId || 'SiteID';
                          const gmapsUrl = act.coordinatesDb && act.coordinatesActual
                            ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(act.coordinatesDb.trim())}&destination=${encodeURIComponent(act.coordinatesActual.trim())}`
                            : act.coordinatesActual
                              ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(act.coordinatesActual.trim())}`
                              : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(act.coordinatesDb.trim())}`;

                          return (
                            <>
                              {act.coordinatesActual && (
                                <div className="flex items-center gap-1.5">
                                  <Compass className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                                  <span className="font-bold text-slate-700 font-sans">Aktual:</span>
                                  <a
                                    href={gmapsUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-indigo-600 hover:underline font-bold"
                                  >
                                    {act.coordinatesActual}
                                  </a>
                                </div>
                              )}
                              {act.coordinatesDb && (
                                <div className="flex items-center gap-1.5">
                                  <MapPin className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                  <span className="font-bold text-slate-700 font-sans">{siteIdLabel}:</span>
                                  <a
                                    href={gmapsUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-indigo-600 hover:underline font-bold"
                                  >
                                    {act.coordinatesDb}
                                  </a>
                                </div>
                              )}
                            </>
                          );
                        })()}
                        {(() => {
                          const dist = getDistanceInMeters(act.coordinatesDb, act.coordinatesActual);
                          if (dist === null) return null;
                          const currentRole = role || Role.USER;
                          if (currentRole === Role.USER) return null;

                          const isWarning = dist > 500;
                          return (
                            <div className="space-y-1.5 pt-1.5 border-t border-indigo-100/30">
                              <div className="flex items-center gap-1.5">
                                <span className={`inline-block w-2 h-2 rounded-full ${isWarning ? 'bg-rose-500' : 'bg-emerald-500'} animate-pulse`}></span>
                                <span className="font-bold text-slate-700">Jarak ke DB:</span>
                                <span className={`font-bold px-1.5 py-0.5 rounded-md ${isWarning ? 'text-rose-600 bg-rose-50' : 'text-indigo-600 bg-indigo-50/50'}`}>
                                  {Math.round(dist).toLocaleString('id-ID')} meter
                                </span>
                              </div>
                              {isWarning && (
                                <div className="mt-1.5 p-2 bg-rose-50 border border-rose-100 rounded-xl text-[9px] font-bold text-rose-600 flex items-start gap-1 leading-relaxed">
                                  <AlertTriangle className="w-3.5 h-3.5 text-rose-500 shrink-0 mt-0.5" />
                                  <span>Jarak aktual melebihi 500 meter dari data koordinat site. Ada indikasi aktivitas tidak dilakukan di tempat yang sesuai.</span>
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>
                      );
                    })}
                  </>
                );
              })()}
            </div>

            {/* Modal Footer */}
            <div className="pt-3 border-t border-slate-100 flex justify-end">
              <button
                onClick={() => setViewingActivityItem(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer"
              >
                Kembali
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Modal Popup Foto Aktivitas User */}
      {previewActivityPhoto && createPortal(
        <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm z-[100001] flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white w-full max-w-2xl rounded-3xl shadow-2xl p-5 space-y-4 animate-scale-up relative border border-slate-100 flex flex-col max-h-[90vh] my-auto">
            {/* Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-xs font-bold text-slate-400 uppercase tracking-widest">FOTO AKTIVITAS USER</h3>
                <h4 className="text-sm font-bold text-slate-800 mt-0.5">{previewActivityPhoto.title}</h4>
              </div>
              <button
                type="button"
                onClick={() => setPreviewActivityPhoto(null)}
                className="w-8 h-8 rounded-xl hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-all cursor-pointer border border-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Content Preview Foto */}
            <div className="flex-1 overflow-hidden rounded-2xl bg-slate-900 flex flex-col items-center justify-center relative min-h-[280px] max-h-[60vh] border border-slate-200 p-2">
              {(() => {
                let fileId = previewActivityPhoto.fileId?.trim() || '';
                if (!fileId && previewActivityPhoto.url) {
                  const m = previewActivityPhoto.url.match(/\/d\/([a-zA-Z0-9_-]+)/) || 
                            previewActivityPhoto.url.match(/[?&]id=([a-zA-Z0-9_-]+)/) ||
                            previewActivityPhoto.url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
                  if (m && m[1]) fileId = m[1];
                }

                const displaySrc = previewActivityPhoto.url?.startsWith('data:')
                  ? previewActivityPhoto.url
                  : fileId
                    ? `https://drive.google.com/thumbnail?sz=w1000&id=${fileId}`
                    : previewActivityPhoto.url;

                if (!displaySrc) return null;

                return (
                  <ZoomableImage
                    src={displaySrc}
                    alt={previewActivityPhoto.title}
                    darkTheme={true}
                    maxHeightClass="max-h-[50vh]"
                    onError={(e) => {
                      const target = e.target as HTMLElement;
                      target.style.display = 'none';
                      const fallback = document.getElementById('activity-photo-fallback');
                      if (fallback) fallback.classList.remove('hidden');
                    }}
                  />
                );
              })()}

              <div 
                id="activity-photo-fallback" 
                className="hidden flex flex-col items-center justify-center text-center p-6 text-slate-300 space-y-2"
              >
                <Camera className="w-12 h-12 text-slate-500" />
                <p className="text-xs font-bold text-white">Gagal Memuat Preview Gambar</p>
                <p className="text-[10px] text-slate-400 max-w-[240px]">Gambar tidak dapat ditampilkan secara langsung. Silakan buka foto asli melalui tombol di bawah.</p>
              </div>
            </div>

            {/* Action Footer */}
            <div className="pt-3 border-t border-slate-100 flex gap-2">
              <button
                type="button"
                onClick={() => setPreviewActivityPhoto(null)}
                className="flex-1 py-2 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold rounded-xl text-xs transition-all cursor-pointer text-center"
              >
                Tutup
              </button>
              {previewActivityPhoto.url && (
                <a
                  href={previewActivityPhoto.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1.5 transition-all shadow-md shadow-indigo-100 text-center"
                >
                  <ExternalLink className="w-4 h-4" />
                  <span>Buka Foto Asli</span>
                </a>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Modal Popup Pengisian BBM Duren Sawit */}
      {viewingBbmItem && createPortal((() => {
        const matchingBbmRequests = (requests || []).filter(r => {
          const isBbm = r.id.startsWith('BBMDS') || r.id.startsWith('BBM_DurenSawit');
          const isSameUser = r.userEmail.toLowerCase() === viewingBbmItem.userEmail.toLowerCase();
          const isSameDate = r.tanggalPemakaian === viewingBbmItem.date;
          return isBbm && isSameUser && isSameDate;
        });

        return (
          <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-[100000] flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
            <div className="bg-white rounded-3xl p-5 max-w-lg w-full shadow-2xl border border-slate-100 flex flex-col max-h-[85vh] animate-scale-up space-y-4 my-auto relative">
              {/* Header */}
              <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                    <Fuel className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="font-display font-bold text-slate-800 text-sm">
                      Pengisian BBM Duren Sawit
                    </h3>
                    <p className="text-[11px] text-slate-500 font-medium">
                      User: <span className="font-bold text-slate-700">{viewingBbmItem.userName}</span> | Tanggal: <span className="font-semibold text-amber-700">{viewingBbmItem.date}</span>
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setViewingBbmItem(null)}
                  className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-xl transition-all cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Content Body */}
              <div className="overflow-y-auto space-y-3 pr-1 max-h-[60vh]">
                {matchingBbmRequests.length === 0 ? (
                  <div className="bg-amber-50/60 border border-amber-200/80 rounded-2xl p-6 text-center space-y-2">
                    <div className="w-10 h-10 rounded-full bg-amber-100 text-amber-600 mx-auto flex items-center justify-center">
                      <Fuel className="w-5 h-5" />
                    </div>
                    <p className="text-xs font-bold text-amber-900">
                      Tidak Ada Pengisian BBM Duren Sawit
                    </p>
                    <p className="text-[11px] text-slate-600 font-medium max-w-xs mx-auto">
                      Tidak ada data pengisian BBM Duren Sawit tercatat untuk user <strong className="text-slate-800">{viewingBbmItem.userName}</strong> pada tanggal <strong className="text-amber-800">{viewingBbmItem.date}</strong>.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="bg-emerald-50 border border-emerald-200/80 rounded-2xl p-3 flex items-center gap-2 text-xs font-bold text-emerald-800">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span>Ditemukan {matchingBbmRequests.length} transaksi pengisian BBM Duren Sawit pada tanggal ini</span>
                    </div>

                    {matchingBbmRequests.map((req) => {
                      const matchedUsageItem = (items || []).find(it => it.requestId === req.id || it.id.startsWith(req.id));
                      const firstBuktiUrl = req.buktiTransferUrl ? req.buktiTransferUrl.split('||')[0].trim() : '';
                      const firstFileId = req.buktiTransferFileId ? req.buktiTransferFileId.split('||')[0].trim() : '';
                      const photoUrl = matchedUsageItem?.buktiUrl || firstBuktiUrl;
                      const fileId = matchedUsageItem?.buktiFileId || firstFileId;
                      
                      let displayImg = '';
                      if (photoUrl) {
                        if (photoUrl.startsWith('data:')) {
                          displayImg = photoUrl;
                        } else if (fileId && !fileId.startsWith('BBM_NOTA_')) {
                          displayImg = `https://drive.google.com/thumbnail?sz=w1000&id=${fileId.trim()}`;
                        } else {
                          const m = photoUrl.match(/\/d\/([a-zA-Z0-9_-]+)/) || photoUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
                          displayImg = m && m[1] ? `https://drive.google.com/thumbnail?sz=w1000&id=${m[1]}` : photoUrl;
                        }
                      }

                      return (
                        <div key={req.id} className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-2.5 shadow-sm">
                          <div className="flex items-start justify-between gap-2 border-b border-slate-200/60 pb-2">
                            <div>
                              <span className="px-2 py-0.5 bg-amber-100 text-amber-800 rounded-md text-[10px] font-mono font-bold">
                                {req.id}
                              </span>
                              <h4 className="font-bold text-xs text-slate-800 mt-1">
                                Site: {req.siteId || '-'}
                              </h4>
                            </div>
                            <span className="text-xs font-extrabold text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-xl">
                              {formatIDR(req.jumlahPengajuan)}
                            </span>
                          </div>

                          {req.keterangan && (
                            <p className="text-xs text-slate-600 font-medium bg-white p-2.5 rounded-xl border border-slate-200/80">
                              <span className="font-bold text-slate-500 text-[10px] uppercase block mb-0.5">Keterangan:</span>
                              {req.keterangan}
                            </p>
                          )}

                          {displayImg && (
                            <div className="space-y-1">
                              <span className="text-[10px] font-bold text-slate-500 uppercase">Foto Nota Pengisian:</span>
                              <div className="relative rounded-xl overflow-hidden border border-slate-200 max-h-48 bg-black/5">
                                <img
                                  src={displayImg}
                                  alt="Nota BBM"
                                  className="w-full h-full object-contain max-h-48 cursor-pointer hover:opacity-95 transition-all"
                                  onClick={() => {
                                    if (photoUrl) window.open(photoUrl, '_blank');
                                  }}
                                />
                              </div>
                            </div>
                          )}

                          <div className="flex items-center justify-between text-[10px] text-slate-500 pt-1">
                            <span>Status: <strong className="text-emerald-700">{req.status}</strong></span>
                            {req.createdAt && <span>Dibuat: {req.createdAt}</span>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Footer */}
              <div className="pt-2 border-t border-slate-100 flex justify-end">
                <button
                  type="button"
                  onClick={() => setViewingBbmItem(null)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold transition-all cursor-pointer"
                >
                  Tutup
                </button>
              </div>
            </div>
          </div>
        );
      })(), document.body)}

      {/* Item Review History Modal */}
      {historyModalItem && (
        <ItemHistoryModal
          item={historyModalItem}
          histories={histories}
          googleToken={googleToken}
          spreadsheetId={SPREADSHEET_ID}
          onClose={() => setHistoryModalItem(null)}
          onPreviewDocument={(doc) => {
            setPreviewItem({
              id: doc.fileId || 'preview',
              requestId: historyModalItem.requestId,
              tanggalPenggunaan: historyModalItem.tanggalPenggunaan,
              nominal: historyModalItem.nominal,
              keterangan: doc.title || historyModalItem.keterangan,
              buktiFileId: doc.fileId || '',
              buktiUrl: doc.url,
              statusManager: historyModalItem.statusManager,
              statusAdmin: historyModalItem.statusAdmin
            });
          }}
        />
      )}

      {/* Delete Item Confirmation Modal */}
      {itemPendingDelete && createPortal(
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl p-5 max-w-md w-full animate-in zoom-in-95 duration-150 space-y-4 relative">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-100 flex items-center justify-center text-rose-600 shrink-0">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-bold text-slate-800 text-sm">Hapus Item Laporan</h3>
                  <p className="text-[11px] text-slate-400">Konfirmasi penghapusan item penggunaan</p>
                </div>
              </div>
              <button
                type="button"
                disabled={isDeletingItem}
                onClick={() => {
                  setItemPendingDelete(null);
                  setDeleteError(null);
                }}
                className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-all cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {deleteError && (
              <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-700 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-600 mt-0.5" />
                <span>{deleteError}</span>
              </div>
            )}

            {/* Item summary card */}
            <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-3 space-y-1.5 text-xs">
              <div className="flex justify-between items-center text-[10px] text-slate-400 font-mono">
                <span>{itemPendingDelete.id}</span>
                <span className="font-sans font-semibold text-slate-600">{itemPendingDelete.tanggalPenggunaan}</span>
              </div>
              <p className="font-bold text-slate-800 text-xs">{itemPendingDelete.keterangan}</p>
              <div className="flex justify-between items-center pt-1.5 border-t border-slate-200/60">
                <span className="text-[10px] text-slate-500">Nominal:</span>
                <span className="font-bold text-slate-800 font-mono text-sm">{formatIDR(itemPendingDelete.nominal)}</span>
              </div>
            </div>

            {/* Validation & Notification */}
            {(() => {
              const isLastTalanganItem = isTalangan && currentItems.length <= 1;
              const isBbmDurenSawitReq =
                request.id.startsWith('BBMDS') ||
                request.id.startsWith('BBM_DurenSawit') ||
                request.id.startsWith('TFDS') ||
                request.siteId === 'OPT-DUREN SAWIT' ||
                request.siteId === 'BBM DUREN SAWIT' ||
                (request.keterangan || '').toUpperCase().includes('DUREN SAWIT');
              const isOptTalanganReq =
                !isBbmDurenSawitReq &&
                (request.id.startsWith('OPT-') ||
                  request.tipePengajuan === 'DANA_TALANGAN' ||
                  (request.keterangan || '').startsWith('[DANA TALANGAN]'));
              const isLastOptTalanganByUser = isUserRole && isOptTalanganReq && currentItems.length <= 1;
              const hasTransferOrClosed =
                (Number(request.adminActionAmount) || 0) > 0 ||
                [
                  RequestStatus.PENDING_TALANGAN_TRANSFER,
                  RequestStatus.TRANSFERRED,
                  RequestStatus.TRANSFER_BERTAHAP,
                  RequestStatus.CLOSED
                ].includes(request.status);
              const isItemRejected =
                itemPendingDelete.statusManager === ItemStatus.REJECTED ||
                itemPendingDelete.statusAdmin === ItemStatus.REJECTED;
              const isItemApprovedWithoutReject =
                (itemPendingDelete.statusManager === ItemStatus.APPROVED ||
                  itemPendingDelete.statusAdmin === ItemStatus.APPROVED) &&
                !isItemRejected;
              const canUserDeleteLastOptUid =
                isLastOptTalanganByUser && !hasTransferOrClosed && !isItemApprovedWithoutReject;

              const isItemNotReviewedByManager =
                itemPendingDelete.statusManager === ItemStatus.PENDING ||
                itemPendingDelete.statusManager === 'PENDING' ||
                !itemPendingDelete.statusManager;
              const isLastTalanganPendingReview =
                !isUserRole && isLastTalanganItem && isItemNotReviewedByManager;

              if (canUserDeleteLastOptUid) {
                return (
                  <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs space-y-2.5 text-rose-900 animate-fade-in">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                      <div className="space-y-1">
                        <p className="font-bold text-rose-800">
                          Peringatan: Menghapus Item Terakhir UID Talangan
                        </p>
                        <p className="text-[11px] text-rose-700 leading-relaxed">
                          Menghapus item terakhir dari UID Talangan (<strong>{request.id}</strong>) akan <strong>menghapus total seluruh transaksi dengan UID tersebut</strong> dari sistem dan database.
                        </p>
                      </div>
                    </div>
                    <div className="p-2.5 bg-white/90 rounded-lg border border-rose-200/60 text-[11px] text-slate-700 font-medium">
                      Apakah Anda ingin melanjutkan penghapusan total transaksi UID <strong>{request.id}</strong>, atau memilih Batal?
                    </div>
                  </div>
                );
              }

              if (isLastOptTalanganByUser) {
                return (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-amber-800 text-xs flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 mt-0.5" />
                    <p className="leading-relaxed text-[11px]">
                      Transaksi UID Talangan ini tidak dapat dihapus karena sudah disetujui atau telah memasuki tahap transfer Finance. Jika ingin membatalkan, silakan hubungi Manager atau Finance terkait.
                    </p>
                  </div>
                );
              }

              if (isLastTalanganPendingReview) {
                return (
                  <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-xs space-y-2.5 text-rose-900 animate-fade-in">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                      <div className="space-y-1">
                        <p className="font-bold text-rose-800">
                          Peringatan: Menghapus Item Terakhir Dana Talangan
                        </p>
                        <p className="text-[11px] text-rose-700 leading-relaxed">
                          Dana Talangan wajib memiliki minimal 1 Item Laporan. Karena pengajuan ini hanya memiliki 1 Item Laporan dan dalam status <strong>belum di-review Manager</strong>, maka menghapus item terakhir ini <strong>berarti menghapus UID ({request.id}) terkait</strong> dengan item tersebut dari sistem dan database.
                        </p>
                      </div>
                    </div>
                    <div className="p-2.5 bg-white/90 rounded-lg border border-rose-200/60 text-[11px] text-slate-700 font-medium">
                      Apakah Anda ingin melanjutkan proses menghapus item terakhir ini berikut UID <strong>{request.id}</strong> terkait, atau membatalkan proses delete tersebut?
                    </div>
                  </div>
                );
              }

              if (isLastTalanganItem) {
                return (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-amber-800 text-xs flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 mt-0.5" />
                    <p className="leading-relaxed text-[11px]">
                      Pengajuan Dana Talangan wajib memiliki minimal 1 item laporan. Item ini telah di-review oleh Manager sehingga tidak dapat dihapus secara langsung. Jika ingin membatalkan pengajuan, silakan hubungi Manager terkait.
                    </p>
                  </div>
                );
              }

              const isOpBiasaByUser = isUserRole && isRegularOpRequest(request);
              if (isOpBiasaByUser && !canUserDeleteOpUsageItem(request, itemPendingDelete)) {
                return (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-amber-800 text-xs flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 mt-0.5" />
                    <p className="leading-relaxed text-[11px]">
                      Item laporan UID OP- ini tidak dapat dihapus karena sudah mendapatkan persetujuan Review Manager atau Finance. Hanya item yang belum disetujui atau berstatus Rejected yang dapat dihapus.
                    </p>
                  </div>
                );
              }

              if (isOpBiasaByUser && currentItems.length <= 1) {
                return (
                  <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl text-blue-900 text-xs flex items-start gap-2.5">
                    <Info className="w-4 h-4 shrink-0 text-blue-600 mt-0.5" />
                    <p className="leading-relaxed text-[11px]">
                      Ini adalah item laporan terakhir pada UID <strong>{request.id}</strong>. Jika dihapus, tidak ada lagi item laporan tersisa dan status UID akan otomatis kembali ke status transfer terakhir Finance (<strong>Sudah Ditransfer</strong> / <strong>Transfer Bertahap</strong>).
                    </p>
                  </div>
                );
              }

              return (
                <p className="text-xs text-slate-500 leading-relaxed">
                  Apakah Anda yakin ingin menghapus item laporan ini? Tindakan ini akan menghapus rincian pengeluaran dari database dan total pengajuan akan disesuaikan otomatis.
                </p>
              );
            })()}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              {(() => {
                const isLastTalanganItem = isTalangan && currentItems.length <= 1;
                const isBbmDurenSawitReq =
                  request.id.startsWith('BBMDS') ||
                  request.id.startsWith('BBM_DurenSawit') ||
                  request.id.startsWith('TFDS') ||
                  request.siteId === 'OPT-DUREN SAWIT' ||
                  request.siteId === 'BBM DUREN SAWIT' ||
                  (request.keterangan || '').toUpperCase().includes('DUREN SAWIT');
                const isOptTalanganReq =
                  !isBbmDurenSawitReq &&
                  (request.id.startsWith('OPT-') ||
                    request.tipePengajuan === 'DANA_TALANGAN' ||
                    (request.keterangan || '').startsWith('[DANA TALANGAN]'));
                const isLastOptTalanganByUser = isUserRole && isOptTalanganReq && currentItems.length <= 1;
                const hasTransferOrClosed =
                  (Number(request.adminActionAmount) || 0) > 0 ||
                  [
                    RequestStatus.PENDING_TALANGAN_TRANSFER,
                    RequestStatus.TRANSFERRED,
                    RequestStatus.TRANSFER_BERTAHAP,
                    RequestStatus.CLOSED
                  ].includes(request.status);
                const isItemRejected =
                  itemPendingDelete.statusManager === ItemStatus.REJECTED ||
                  itemPendingDelete.statusAdmin === ItemStatus.REJECTED;
                const isItemApprovedWithoutReject =
                  (itemPendingDelete.statusManager === ItemStatus.APPROVED ||
                    itemPendingDelete.statusAdmin === ItemStatus.APPROVED) &&
                  !isItemRejected;
                const canUserDeleteLastOptUid =
                  isLastOptTalanganByUser && !hasTransferOrClosed && !isItemApprovedWithoutReject;

                const isItemNotReviewedByManager =
                  itemPendingDelete.statusManager === ItemStatus.PENDING ||
                  itemPendingDelete.statusManager === 'PENDING' ||
                  !itemPendingDelete.statusManager;
                const isLastTalanganPendingReview =
                  !isUserRole && isLastTalanganItem && isItemNotReviewedByManager;

                const willDeleteAssociatedUid = canUserDeleteLastOptUid || isLastTalanganPendingReview;
                const isBlockedOpByUser =
                  isUserRole &&
                  isRegularOpRequest(request) &&
                  !canUserDeleteOpUsageItem(request, itemPendingDelete);
                const isBlockedLastTalangan =
                  (isLastTalanganItem && !willDeleteAssociatedUid) || isBlockedOpByUser;

                return (
                  <>
                    <button
                      type="button"
                      disabled={isDeletingItem}
                      onClick={() => {
                        setItemPendingDelete(null);
                        setDeleteError(null);
                      }}
                      className="px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-xl transition-all cursor-pointer disabled:opacity-50"
                    >
                      {isBlockedLastTalangan ? 'Tutup' : canUserDeleteLastOptUid ? 'Batal' : 'Batalkan'}
                    </button>

                    {!isBlockedLastTalangan && (
                      <button
                        type="button"
                        disabled={isDeletingItem}
                        onClick={async () => {
                          setIsDeletingItem(true);
                          setDeleteError(null);
                          try {
                            if (willDeleteAssociatedUid) {
                              await onDeleteItem(itemPendingDelete.id, true);
                              setIsDeletingItem(false);
                              setItemPendingDelete(null);
                              onClose();
                            } else {
                              await onDeleteItem(itemPendingDelete.id, false);
                              setIsDeletingItem(false);
                              setItemPendingDelete(null);
                            }
                          } catch (err: any) {
                            setDeleteError(err.message || 'Gagal menghapus item laporan.');
                            setIsDeletingItem(false);
                          }
                        }}
                        className="px-4 py-2 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 rounded-xl shadow-xs transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {isDeletingItem ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>{willDeleteAssociatedUid ? 'Menghapus Item & UID...' : 'Menghapus...'}</span>
                          </>
                        ) : (
                          <>
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>
                              {canUserDeleteLastOptUid
                                ? 'Lanjutkan'
                                : isLastTalanganPendingReview
                                  ? 'Ya, Hapus Item & UID Terkait'
                                  : 'Ya, Hapus Item'}
                            </span>
                          </>
                        )}
                      </button>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Review BBM Vehicle Activities Modal (Manager & Finance) */}
      {(role === Role.MANAGER || role === Role.FINANCE) && (
        <ReviewBbmActivityModal
          isOpen={!!reviewBbmItem}
          onClose={() => setReviewBbmItem(null)}
          item={reviewBbmItem}
          request={request}
          allUsageItems={items}
          allRequests={requests}
          activities={activities}
          profiles={profiles}
        />
      )}

      {/* Role FINANCE: KategoriLaporan Manual Edit / Split Modal */}
      {role === Role.FINANCE && (
        <KategoriLaporanEditModal
          editingGroup={editingFinanceKategoriGroup}
          spreadsheetId={SPREADSHEET_ID}
          formatIDR={formatIDR}
          onClose={() => setEditingFinanceKategoriGroup(null)}
          onSaved={(savedItemId, updatedRows) => {
            const savedUpper = savedItemId.trim().toUpperCase();
            setFinanceKategoriRows((prev) => [
              ...prev.filter((r) => String(r.itemId || '').trim().toUpperCase() !== savedUpper),
              ...updatedRows,
            ]);
            setFinanceKategoriNotice(
              `Kategori Laporan untuk item ${savedItemId} berhasil disimpan (${updatedRows.length} baris).`
            );
          }}
        />
      )}
    </div>
  );
};
