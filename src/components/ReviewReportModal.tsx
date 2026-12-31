/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useBackHandler } from '../hooks/useBackHandler';
import { BudgetRequest, UsageReportItem, Role, ItemStatus, RequestStatus, UserActivity, ArchivedActivityRecord, UserProfile, ItemReviewHistory, KategoriLaporanRow } from '../types';
import { ItemHistoryModal } from './ItemHistoryModal';
import { ReviewBbmActivityModal } from './ReviewBbmActivityModal';
import { KategoriLaporanEditModal, KategoriEditGroupState } from './KategoriLaporanEditModal';
import { ZoomableImage } from './ZoomableImage';
import { FormProgressOverlay } from './FormProgressOverlay';
import { getStoredSpreadsheetId, parseNumericValue, SPREADSHEET_ID } from '../lib/googleApi';
import { fetchArchivedActivities, hasNonFinancialArchivesCached } from '../lib/archiveClient';
import { fetchKategoriLaporanRows } from '../lib/kategoriLaporanClient';
import { buildKnownPlatIndex, sanitizePlatNomor } from '../lib/platNomorUtils';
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
import {
  Shield, ShieldCheck, Check, X, AlertCircle, Info, ExternalLink,
  MessageSquare, Send, CheckCircle2, AlertTriangle, HelpCircle, Eye,
  Compass, ClipboardList, MapPin, Fuel, Camera, History, Calendar, Car, Clock,
  Edit3, Tags, Archive, Loader2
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

function normalizeActivityDateYmd(value?: string): string {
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

interface ReviewReportModalProps {
  request: BudgetRequest;
  requesterName?: string;
  items: UsageReportItem[];
  role: Role; // MANAGER or FINANCE
  onSubmitReview?: (
    updatedItems: { itemId: string; status: ItemStatus; comment: string }[],
    nextRequestStatus: RequestStatus
  ) => Promise<void>;
  onClose: () => void;
  onPreviewDocument?: (doc: { url: string; fileId?: string; title?: string }) => void;
  activities?: UserActivity[];
  profiles?: UserProfile[];
  requests?: BudgetRequest[];
  histories?: ItemReviewHistory[];
  isReviewOnly?: boolean;
}

export const ReviewReportModal: React.FC<ReviewReportModalProps> = ({
  request,
  requesterName,
  items,
  role,
  onSubmitReview,
  onClose,
  onPreviewDocument,
  activities = [],
  profiles = [],
  requests = [],
  histories = [],
  isReviewOnly = false
}) => {
  // Filter items for this request
  const currentItems = items.filter(item => item.requestId === request.id);

  // Check user BBM access
  const requesterProfile = profiles.find(p => p.email.toLowerCase() === request.userEmail.toLowerCase());
  const isRequesterManagerOrFinance = requesterProfile?.role === Role.MANAGER || requesterProfile?.role === Role.FINANCE;
  const supervisorTitle = isRequesterManagerOrFinance ? 'Direktur' : 'Manager';

  const isTalangan = request.id.startsWith('OPT-') || request.id.startsWith('BBMDS') || request.id.startsWith('BBM_DurenSawit') || request.tipePengajuan === 'DANA_TALANGAN' || request.keterangan.startsWith('[DANA TALANGAN]');
  const userForRequest = profiles.find(p => p.email.toLowerCase() === request.userEmail.toLowerCase());
  const isMbpRequester = (userForRequest?.subDivisi || '').trim().toUpperCase() === 'MBP';
  const hasBbmAccess = userForRequest?.aksesBBM === true || [
    'TRUE', 'YA', '1', 'BENAR', 'YES', 'Y', 'AKTIF', 'ACTIVE', 'CENTANG', 'V', '✓'
  ].includes(String(userForRequest?.aksesBBM ?? '').trim().toUpperCase());

  const knownPlatVehicleMap = React.useMemo(() => {
    const map = new Map<string, string>();
    const records = buildKnownPlatIndex(activities, request.userEmail);
    for (const rec of records) {
      if (rec.plat && rec.vehicleType) {
        map.set(rec.plat, rec.vehicleType);
      }
    }
    return map;
  }, [activities, request.userEmail]);

  const resolveBbmNonGensetLabel = (platRaw?: string): string => {
    if (!isMbpRequester) return 'BBM Pickup';
    const cleanPlat = sanitizePlatNomor(platRaw || '');
    if (!cleanPlat) return 'BBM Pickup';
    const indexedVehicle = knownPlatVehicleMap.get(cleanPlat);
    if (indexedVehicle) {
      return `BBM ${indexedVehicle}`;
    }
    for (let i = activities.length - 1; i >= 0; i--) {
      const act = activities[i];
      if (!act) continue;
      if (sanitizePlatNomor(act.platNomor || '') === cleanPlat && act.jenisKendaraan?.trim()) {
        return `BBM ${act.jenisKendaraan.trim()}`;
      }
    }
    return 'BBM Pickup';
  };

  // Track BBM popup item view state
  const [viewingBbmItem, setViewingBbmItem] = useState<{ item: UsageReportItem; date: string; userEmail: string; userName: string } | null>(null);

  // Track review decisions locally before submitting
  // Format: { [itemId]: { status: ItemStatus, comment: string } }
  const [decisions, setDecisions] = useState<Record<string, { status: ItemStatus; comment: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitStep, setSubmitStep] = useState<string>('');
  const [isSuccess, setIsSuccess] = useState<boolean>(false);
  const [viewingActivityItem, setViewingActivityItem] = useState<{ item: UsageReportItem; date: string } | null>(null);
  const [selectedActivityDate, setSelectedActivityDate] = useState<string>('');
  const [archivedActivitiesForModal, setArchivedActivitiesForModal] = useState<ArchivedActivityRecord[]>([]);
  const [isLoadingArchivedActivities, setIsLoadingArchivedActivities] = useState(false);
  const [previewActivityPhoto, setPreviewActivityPhoto] = useState<{ url: string; fileId?: string; title: string } | null>(null);
  const [historyModalItem, setHistoryModalItem] = useState<UsageReportItem | null>(null);
  const [reviewBbmItem, setReviewBbmItem] = useState<UsageReportItem | null>(null);

  const activeActivityModalDate = useMemo(() => {
    if (!viewingActivityItem) return '';
    return normalizeActivityDateYmd(selectedActivityDate || viewingActivityItem.date);
  }, [viewingActivityItem, selectedActivityDate]);

  const activeMatchedActivitiesForModal = useMemo(() => {
    if (!viewingActivityItem || !activeActivityModalDate) return [] as UserActivity[];
    const targetEmail = (request.userEmail || '').trim().toLowerCase();
    return (activities || []).filter(
      (act) =>
        (act.userEmail || '').trim().toLowerCase() === targetEmail &&
        normalizeActivityDateYmd(act.tanggal) === activeActivityModalDate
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
        console.warn('[ReviewReportModal] Failed to load archived activities fallback:', err);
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

  // Role FINANCE only: cached KategoriLaporan rows + editor modal state
  const [financeKategoriRows, setFinanceKategoriRows] = useState<KategoriLaporanRow[]>([]);
  const [isLoadingFinanceKategori, setIsLoadingFinanceKategori] = useState(false);
  const [editingFinanceKategoriGroup, setEditingFinanceKategoriGroup] = useState<KategoriEditGroupState | null>(null);
  const [financeKategoriNotice, setFinanceKategoriNotice] = useState<string | null>(null);

  useEffect(() => {
    if (role !== Role.FINANCE) return;
    let active = true;
    setIsLoadingFinanceKategori(true);
    fetchKategoriLaporanRows(SPREADSHEET_ID)
      .then((rows) => {
        if (active) setFinanceKategoriRows(rows);
      })
      .catch((err) => {
        console.warn('[ReviewReportModal] Failed to load KategoriLaporan for Finance:', err);
      })
      .finally(() => {
        if (active) setIsLoadingFinanceKategori(false);
      });
    return () => {
      active = false;
    };
  }, [role, request.id]);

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

  useEffect(() => {
    if (viewingActivityItem) {
      setSelectedActivityDate(viewingActivityItem.date);
    }
  }, [viewingActivityItem]);

  useBackHandler(!!viewingBbmItem, () => setViewingBbmItem(null), 'reviewReport_bbmItem');
  useBackHandler(!!viewingActivityItem, () => setViewingActivityItem(null), 'reviewReport_activityItem');
  useBackHandler(!!previewActivityPhoto, () => setPreviewActivityPhoto(null), 'reviewReport_previewActivityPhoto');
  useBackHandler(!!historyModalItem, () => setHistoryModalItem(null), 'reviewReport_historyModal');

  // Pre-fill local decisions with current values
  useEffect(() => {
    const initialDecisions: Record<string, { status: ItemStatus; comment: string }> = {};
    currentItems.forEach((item) => {
      if (role === Role.MANAGER || role === Role.DIREKTUR) {
        initialDecisions[item.id] = {
          status: item.statusManager,
          comment: item.managerComment
        };
      } else if (role === Role.FINANCE) {
        initialDecisions[item.id] = {
          status: item.statusAdmin,
          comment: item.adminComment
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

  const formatIDR = (num: any) => {
    const val = parseNumericValue(num);
    return new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      minimumFractionDigits: 0
    }).format(val);
  };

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

  const handleSubmit = async () => {
    setError(null);

    // Validate that all items have a decision (cannot be PENDING)
    const pendingCount = currentItems.filter(item => {
      const dec = decisions[item.id];
      return !dec || dec.status === ItemStatus.PENDING;
    }).length;

    if (pendingCount > 0) {
      setError(`Harap berikan keputusan (Setujui / Revisi) untuk seluruh ${pendingCount} item pengeluaran.`);
      return;
    }

    // Validate that all rejected items have comments
    const missingCommentCount = currentItems.filter(item => {
      const dec = decisions[item.id];
      return dec?.status === ItemStatus.REJECTED && !dec.comment.trim();
    }).length;

    if (missingCommentCount > 0) {
      setError('Setiap item yang butuh revisi wajib mencantumkan alasan revisi.');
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
        // If the manager or direktur rejects any item, it goes back to User for reporting/correction
        nextRequestStatus = RequestStatus.REPORTING;
      } else {
        // After manager approves, status moves to REVIEW_ADMIN for Finance to review
        nextRequestStatus = RequestStatus.REVIEW_ADMIN;
      }
    } else {
      // Role is ADMIN / FINANCE
      if (hasRejections) {
        // If Finance rejects any item, it goes back to User for reporting/correction
        nextRequestStatus = RequestStatus.REPORTING;
      } else {
        // If Finance approves all items, Dana Talangan moves to PENDING_TALANGAN_TRANSFER for reimbursement transfer & closing;
        // standard OP- stays in REVIEW_ADMIN until Closing modal confirms CLOSED (preventing overlap with reopened REPORTING UIDs)
        nextRequestStatus = isTalangan ? RequestStatus.PENDING_TALANGAN_TRANSFER : RequestStatus.REVIEW_ADMIN;
      }
    }

    const payload = currentItems.map(item => ({
      itemId: item.id,
      status: decisions[item.id].status,
      comment: decisions[item.id].comment.trim()
    }));

    setIsSubmitting(true);
    setIsSuccess(false);
    setSubmitStep('Menyimpan status review ke database...');
    try {
      if (onSubmitReview) {
        await onSubmitReview(payload, nextRequestStatus);
      }
      setSubmitStep('Hasil review berhasil disimpan!');
      setIsSuccess(true);
      await new Promise(r => setTimeout(r, 600));
    } catch (err: any) {
      setError(err.message || 'Gagal menyimpan hasil review.');
      setIsSubmitting(false);
    }
  };

  const totalReported = currentItems.reduce((sum, i) => sum + i.nominal, 0);

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl p-5 max-w-4xl w-full max-h-[90vh] overflow-y-auto animate-in fade-in zoom-in-95 duration-150 space-y-4 my-auto relative overflow-hidden">
        <FormProgressOverlay
          isOpen={isSubmitting}
          title="Menyimpan Hasil Review"
          step={submitStep}
          isSuccess={isSuccess}
        />
      {/* Header */}
      <div className="flex items-center justify-between pb-2 border-b border-slate-100">
        <div>
          <h2 className="font-display font-bold text-slate-800 text-sm">
            {isReviewOnly ? 'Tinjau Item Laporan' : 'Review Laporan Penggunaan'}
          </h2>
          <p className="text-[10px] text-indigo-600 font-semibold">
            {isReviewOnly ? 'Mode Review Item Laporan (Tanpa Fungsi Approval)' : `Tingkat Review: ${role === Role.MANAGER ? supervisorTitle : 'Finance'}`}
          </p>
        </div>
        <button
          onClick={onClose}
          className="text-xs font-semibold text-slate-400 hover:text-slate-600 px-2 py-1 rounded-lg hover:bg-slate-50"
        >
          Tutup
        </button>
      </div>

      {/* Request details */}
      <div className="bg-slate-50 rounded-xl p-3 text-xs text-slate-600 space-y-1">
        <p><strong>UID:</strong> <span className="font-mono">{request.id}</span> | <strong>Pemohon:</strong> {requesterName || request.userEmail}</p>
        <p><strong>Dana Ditransfer:</strong> <span className="text-blue-600 font-bold">{formatIDR(request.adminActionAmount)}</span> | <strong>Total Laporan:</strong> <span className="text-slate-800 font-bold">{formatIDR(totalReported)}</span></p>
      </div>

      {role === Role.FINANCE && financeKategoriNotice && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl p-2.5 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{financeKategoriNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setFinanceKategoriNotice(null)}
            className="text-emerald-700 hover:text-emerald-900 p-0.5 rounded cursor-pointer shrink-0"
            aria-label="Tutup notifikasi"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div className="bg-red-50 border border-red-100 text-red-600 rounded-xl p-3 text-xs flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Item List with Review Actions */}
      <div className="space-y-4 max-h-[340px] sm:max-h-[420px] overflow-y-auto pr-1">
        {currentItems.map((item, idx) => {
          const decision = decisions[item.id] || { status: ItemStatus.PENDING, comment: '' };

          return (
            <div key={item.id} className="border border-slate-100 bg-white rounded-xl p-3 space-y-3 shadow-sm">
              <div className="w-full space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <span className="text-[10px] text-slate-400 font-bold block">ITEM #{idx + 1}</span>
                    <h4 className="text-xs font-bold text-slate-800">{item.keterangan}</h4>
                    <p className="text-[10px] text-slate-500 font-medium">Tanggal: {item.tanggalPenggunaan} | Nominal: <strong>{formatIDR(item.nominal)}</strong></p>
                  </div>
                  {/* Status Badge Indikator */}
                  {(item.statusManager === ItemStatus.REJECTED || item.statusAdmin === ItemStatus.REJECTED) ? (
                    <span className="inline-flex items-center gap-1 text-[8.5px] font-bold bg-rose-50 text-rose-700 border border-rose-200 px-2 py-0.5 rounded-full shrink-0">
                      <AlertTriangle className="w-2.5 h-2.5 text-rose-600" />
                      Revisi
                    </span>
                  ) : (item.statusManager === ItemStatus.APPROVED && item.statusAdmin === ItemStatus.APPROVED) ? (
                    <span className="inline-flex items-center gap-1 text-[8.5px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded-full shrink-0">
                      <CheckCircle2 className="w-2.5 h-2.5 text-emerald-600" />
                      Disetujui
                    </span>
                  ) : null}
                </div>

                {item.isBBM && (
                  <div className="flex flex-col items-start gap-1.5 pt-0.5">
                    <div className="inline-flex items-center flex-wrap gap-1.5 px-2 py-0.5 rounded-lg bg-amber-50 border border-amber-200/80 text-[10px] font-bold text-amber-800">
                      <Fuel className="w-3 h-3 text-amber-600 shrink-0" />
                      <span>Pengisian BBM</span>
                      {(role === Role.MANAGER || role === Role.FINANCE) && typeof item.isGenset === 'boolean' && (
                        <span className="bg-amber-100/80 text-amber-900 px-1.5 py-0.2 rounded border border-amber-200">
                          {item.isGenset ? 'BBM Genset' : resolveBbmNonGensetLabel(item.platNomorKendaraan)}
                        </span>
                      )}
                      {item.platNomorKendaraan && (
                        <span className="font-mono bg-white px-1.5 py-0.2 rounded border border-amber-200 text-slate-800">
                          {item.platNomorKendaraan}
                        </span>
                      )}
                    </div>

                    {(role === Role.MANAGER || role === Role.FINANCE) && (() => {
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

                {!item.isBBM && (role === Role.MANAGER || role === Role.FINANCE || role === Role.DIREKTUR) && (() => {
                  const rawNonBbmVerified = String(item.bbmVerified || item.nonBbmVerified || '').trim();
                  const statusCategory = classifyNonBbmVerifiedStatus(rawNonBbmVerified);
                  const isTollDuplicate = isNonBbmTollDuplicateStatus(rawNonBbmVerified);
                  const displayNonBbmVerified = rawNonBbmVerified || 'Belum Dicek';

                  return (
                    <div className="flex flex-col items-start gap-1 pt-0.5">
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
              </div>

              {/* Display partner's status for context */}
              {role === Role.FINANCE && (
                <div className="text-[10px] bg-slate-50 p-2 rounded-lg text-slate-600">
                  <span>Status Persetujuan {supervisorTitle}: </span>
                  <span className={`font-bold ${item.statusManager === ItemStatus.APPROVED ? 'text-emerald-600' : 'text-red-600'}`}>
                    {item.statusManager === ItemStatus.APPROVED ? 'DISETUJUI' : 'REVISI'}
                  </span>
                  {item.managerComment && <p className="italic text-slate-400 mt-0.5">"{item.managerComment}"</p>}
                </div>
              )}

              {/* Role FINANCE: KategoriLaporan Badge & Adjustment Trigger */}
              {role === Role.FINANCE && !(item as any).isOfflineDraft && (() => {
                const recordedKategoriRows =
                  financeKategoriRowsByItemId.get(item.id.trim().toUpperCase()) || [];
                return (
                  <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-3 py-2 space-y-1.5">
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

              {/* Buttons as a single bar under the status bar for both ADMIN and MANAGER */}
              <div className="flex gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => {
                    const validUrl = (item.buktiUrl || '').trim();
                    if (!validUrl) {
                      alert('Foto bukti nota tidak tersedia atau tidak tersimpan di Google Drive.');
                      return;
                    }
                    if (onPreviewDocument) {
                      onPreviewDocument({
                        url: validUrl,
                        fileId: item.buktiFileId,
                        title: `Bukti Nota: ${item.keterangan}`
                      });
                    } else if (validUrl.startsWith('http://') || validUrl.startsWith('https://') || validUrl.startsWith('data:image/')) {
                      window.open(validUrl, '_blank');
                    } else {
                      alert('Format URL foto nota tidak valid.');
                    }
                  }}
                  className="flex-1 py-1.5 bg-indigo-55/10 hover:bg-indigo-55/20 text-indigo-700 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer border border-indigo-150"
                  style={{ backgroundColor: 'rgba(99, 102, 241, 0.08)', borderColor: 'rgba(99, 102, 241, 0.15)' }}
                >
                  <span>Nota</span>
                  <Eye className="w-3.5 h-3.5 text-indigo-600" />
                </button>

                <button
                  type="button"
                  onClick={() => setViewingActivityItem({ item, date: item.tanggalPenggunaan })}
                  className="flex-1 py-1.5 bg-slate-50 hover:bg-slate-100 text-slate-700 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer border border-slate-200"
                  title="Lihat Aktivitas Lapangan User"
                >
                  <span>Aktivitas</span>
                  <Compass className="w-3.5 h-3.5 text-slate-500" />
                </button>

                {hasBbmAccess && (
                  <button
                    type="button"
                    onClick={() => setViewingBbmItem({ item, date: item.tanggalPenggunaan, userEmail: request.userEmail, userName: requesterName || request.userEmail })}
                    className="flex-1 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer border border-amber-200"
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
                    className="flex-1 py-1.5 bg-orange-50 hover:bg-orange-100 text-orange-800 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer border border-orange-200"
                    title="Review Aktivitas Kendaraan berdasarkan Plat Nomor sejak pembelian BBM ini"
                  >
                    <span>Review BBM</span>
                    <Fuel className="w-3.5 h-3.5 text-orange-600" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setHistoryModalItem(item)}
                  className="flex-1 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer border border-indigo-200"
                  title="Lihat Riwayat Approval & Revisi Item ini"
                >
                  <span>Riwayat</span>
                  <History className="w-3.5 h-3.5 text-indigo-600" />
                </button>
              </div>

              {/* Reviewer Action selectors */}
              <div className="space-y-2 pt-2 border-t border-slate-50">
                {isReviewOnly || request.status === RequestStatus.CLOSED ? (
                  <div>
                    <span className="block text-[10px] font-bold text-slate-400 uppercase">
                      {isReviewOnly ? 'Status Item Laporan' : 'Keputusan Finance (Selesai/Closed)'}
                    </span>
                    <div className="mt-1 flex flex-col gap-1">
                      <div className={`text-xs font-bold px-3 py-1.5 rounded-lg border w-fit flex items-center gap-1.5 ${
                        item.statusAdmin === ItemStatus.APPROVED || item.statusManager === ItemStatus.APPROVED
                          ? 'text-emerald-600 bg-emerald-50/50 border-emerald-100' 
                          : item.statusAdmin === ItemStatus.REJECTED || item.statusManager === ItemStatus.REJECTED
                            ? 'text-red-600 bg-red-50/50 border-red-100'
                            : 'text-slate-600 bg-slate-50/50 border-slate-100'
                      }`}>
                        {item.statusAdmin === ItemStatus.APPROVED || item.statusManager === ItemStatus.APPROVED ? (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />
                            <span>Disetujui</span>
                          </>
                        ) : item.statusAdmin === ItemStatus.REJECTED || item.statusManager === ItemStatus.REJECTED ? (
                          <>
                            <X className="w-3.5 h-3.5 text-red-500" />
                            <span>Revisi</span>
                          </>
                        ) : (
                          <span>Menunggu Review Laporan</span>
                        )}
                      </div>
                      {(item.adminComment || item.managerComment) && (
                        <p className="text-[10px] text-slate-500 italic mt-0.5">"{item.adminComment || item.managerComment}"</p>
                      )}
                    </div>
                  </div>
                ) : (
                  <>
                    <span className="block text-[10px] font-bold text-slate-400 uppercase">Keputusan Anda</span>
                    {(role === Role.FINANCE && item.statusAdmin === ItemStatus.APPROVED) || (role === Role.MANAGER && item.statusManager === ItemStatus.APPROVED) ? (
                      <div className="text-xs font-bold text-emerald-600 bg-emerald-50/50 border border-emerald-100 rounded-lg py-1.5 px-3 flex items-center gap-1.5 w-fit">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />
                        <span>Disetujui</span>
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => handleDecisionChange(item.id, ItemStatus.APPROVED)}
                            className={`py-2.5 px-4 text-xs font-bold rounded-xl flex items-center justify-center gap-2 transition-all cursor-pointer shadow-sm active:scale-[0.98] ${
                              decision.status === ItemStatus.APPROVED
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
                              decision.status === ItemStatus.REJECTED
                                ? 'bg-amber-600 hover:bg-amber-700 text-white ring-2 ring-amber-600 ring-offset-2 shadow-amber-200 shadow-md'
                                : 'bg-amber-600 hover:bg-amber-700 text-white opacity-85 hover:opacity-100'
                            }`}
                          >
                            <X className="w-4 h-4 text-white" />
                            <span>Revisi</span>
                          </button>
                        </div>

                        {/* If rejected, reason is required */}
                        {decision.status === ItemStatus.REJECTED && (
                          <div className="space-y-1">
                            <label className="block text-[9px] font-bold text-red-500 uppercase">Alasan Revisi (Wajib)</label>
                            <div className="relative">
                              <input
                                type="text"
                                value={decision.comment}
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
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Form Closing Card for Finance when all items are approved */}
      {(() => {
        const allItemsApprovedByFinance = currentItems.length > 0 && currentItems.every(i => {
          const dec = decisions[i.id];
          return (dec ? dec.status : i.statusAdmin) === ItemStatus.APPROVED;
        });

        const totalApprovedAmount = currentItems
          .filter(i => (decisions[i.id]?.status || i.statusAdmin) === ItemStatus.APPROVED)
          .reduce((sum, i) => sum + i.nominal, 0);

        const totalTransferAmount = parseNumericValue(request.adminActionAmount || request.jumlahPengajuan);
        const selisih = totalApprovedAmount - totalTransferAmount;

        const allItemsApprovedByManager = currentItems.length > 0 && currentItems.every(i => {
          const dec = decisions[i.id];
          return (dec ? dec.status : i.statusManager) === ItemStatus.APPROVED;
        });

        const totalManagerApproved = currentItems
          .filter(i => (decisions[i.id]?.status || i.statusManager) === ItemStatus.APPROVED)
          .reduce((sum, i) => sum + (Number(i.nominal) || 0), 0);

        if ((role === Role.MANAGER || role === Role.DIREKTUR) && isTalangan && allItemsApprovedByManager) {
          return (
            <div className="bg-gradient-to-br from-indigo-950 via-slate-900 to-blue-950 text-white p-4 rounded-2xl border border-indigo-700/60 shadow-lg space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-indigo-500/20 border border-indigo-400/40 flex items-center justify-center text-indigo-300">
                    <ShieldCheck className="w-4.5 h-4.5" />
                  </div>
                  <div>
                    <h4 className="text-xs font-bold text-white">Verifikasi Item Dana Talangan ({supervisorTitle})</h4>
                    <p className="text-[10px] text-indigo-200">Seluruh item nota disetujui. Kolom ManagerActionAmount akan mencatat total nominal disetujui.</p>
                  </div>
                </div>
                <span className="text-[9px] font-extrabold uppercase px-2 py-0.5 rounded-md bg-indigo-500/30 text-indigo-300 border border-indigo-400/30">
                  Lanjut ke Finance
                </span>
              </div>
              <div className="bg-slate-800/60 p-2.5 rounded-xl border border-slate-700/50 flex items-center justify-between text-xs mt-1">
                <span className="text-[10px] text-slate-400 font-semibold uppercase">Total Disetujui {supervisorTitle} [ManagerActionAmount]</span>
                <span className="font-bold text-emerald-300 font-display text-sm">{formatIDR(totalManagerApproved)}</span>
              </div>
            </div>
          );
        }

        if (role === Role.FINANCE && request.status !== RequestStatus.CLOSED && allItemsApprovedByFinance) {
          if (isTalangan) {
            return (
              <div className="bg-gradient-to-br from-indigo-950 via-slate-900 to-blue-950 text-white p-4 rounded-2xl border border-indigo-700/60 shadow-lg space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 rounded-xl bg-indigo-500/20 border border-indigo-400/40 flex items-center justify-center text-indigo-300">
                      <ShieldCheck className="w-4.5 h-4.5" />
                    </div>
                    <div>
                      <h4 className="text-xs font-bold text-white">Verifikasi Dana Talangan Selesai</h4>
                      <p className="text-[10px] text-indigo-200">Seluruh item disetujui. Pengajuan akan dipindahkan ke Menunggu Transfer.</p>
                    </div>
                  </div>
                  <span className="text-[9px] font-extrabold uppercase px-2 py-0.5 rounded-md bg-indigo-500/30 text-indigo-300 border border-indigo-400/30">
                    Siap Transfer
                  </span>
                </div>
                <div className="bg-slate-800/60 p-2.5 rounded-xl border border-slate-700/50 flex items-center justify-between text-xs mt-1">
                  <span className="text-[10px] text-slate-400 font-semibold uppercase">Total Reimbursement Disetujui</span>
                  <span className="font-bold text-emerald-300 font-display text-sm">{formatIDR(totalApprovedAmount)}</span>
                </div>
              </div>
            );
          }

          return (
            <div className="bg-gradient-to-br from-emerald-950 via-slate-900 to-indigo-950 text-white p-4 rounded-2xl border border-emerald-700/60 shadow-lg space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-emerald-300">
                    <ShieldCheck className="w-4.5 h-4.5" />
                  </div>
                  <div>
                    <h4 className="text-xs font-bold text-white">Form Closing Laporan Keuangan</h4>
                    <p className="text-[10px] text-emerald-200">Seluruh item laporan disetujui Finance. Siap diproses Closing.</p>
                  </div>
                </div>
                <span className="text-[9px] font-extrabold uppercase px-2 py-0.5 rounded-md bg-emerald-500/30 text-emerald-300 border border-emerald-400/30">
                  Ready for Closing
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-700/60 text-xs">
                <div className="bg-slate-800/60 p-2 rounded-xl border border-slate-700/50">
                  <span className="text-[9px] text-slate-400 block font-semibold uppercase">Total Transfer</span>
                  <span className="font-bold text-white font-display text-xs">{formatIDR(totalTransferAmount)}</span>
                </div>
                <div className="bg-slate-800/60 p-2 rounded-xl border border-slate-700/50">
                  <span className="text-[9px] text-slate-400 block font-semibold uppercase">Total Laporan</span>
                  <span className="font-bold text-emerald-300 font-display text-xs">{formatIDR(totalApprovedAmount)}</span>
                </div>
                <div className="bg-slate-800/60 p-2 rounded-xl border border-slate-700/50">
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

      {/* Submit Decision Button / Closing UID option */}
      {!isReviewOnly && request.status !== RequestStatus.CLOSED && (
        <div className="space-y-2">
          {role === Role.FINANCE && currentItems.length > 0 && currentItems.every(i => (decisions[i.id]?.status || i.statusAdmin) === ItemStatus.APPROVED) && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 flex items-center gap-2.5 text-xs text-emerald-900 shadow-xs">
              <CheckCircle2 className="w-4.5 h-4.5 text-emerald-600 shrink-0" />
              <div>
                <p className="font-bold text-emerald-950">
                  {isTalangan ? 'Seluruh Item Dana Talangan Telah Disetujui Finance' : 'Seluruh Item Laporan Telah Disetujui'}
                </p>
                <p className="text-[10px] text-emerald-700 font-medium leading-tight">
                  {isTalangan
                    ? 'Item talangan terverifikasi. Klik tombol di bawah untuk memindahkan ke status Menunggu Transfer Dana Talangan.'
                    : 'Laporan item ini lengkap dan terverifikasi. Klik tombol di bawah ini untuk melakukan Closing UID.'}
                </p>
              </div>
            </div>
          )}

          <button
            onClick={handleSubmit}
            disabled={isSubmitting || !hasAtLeastOneDecision}
            className={`w-full py-2.5 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 shadow-md transition-all ${
              !hasAtLeastOneDecision
                ? 'bg-slate-300 text-slate-500 cursor-not-allowed shadow-none'
                : role === Role.FINANCE && currentItems.length > 0 && currentItems.every(i => (decisions[i.id]?.status || i.statusAdmin) === ItemStatus.APPROVED)
                ? 'bg-emerald-600 hover:bg-emerald-700 shadow-emerald-200 cursor-pointer'
                : 'bg-indigo-600 hover:bg-indigo-700 shadow-indigo-100 cursor-pointer'
            } disabled:bg-slate-300 disabled:text-slate-500 disabled:cursor-not-allowed disabled:shadow-none`}
          >
            {role === Role.FINANCE && currentItems.length > 0 && currentItems.every(i => (decisions[i.id]?.status || i.statusAdmin) === ItemStatus.APPROVED) ? (
              <>
                <ShieldCheck className="w-4 h-4 text-emerald-200" />
                <span>
                  {isSubmitting
                    ? 'Memproses Closing UID...'
                    : isTalangan
                    ? 'Simpan Review & Masuk Menunggu Transfer'
                    : 'Closing UID'}
                </span>
              </>
            ) : (
              <>
                <Send className="w-4 h-4" />
                <span>{isSubmitting ? 'Menyimpan Keputusan...' : 'Simpan Keputusan Review'}</span>
              </>
            )}
          </button>
        </div>
      )}

      {isReviewOnly && (
        <div className="pt-2 border-t border-slate-100 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="w-full py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl transition-all cursor-pointer text-center"
          >
            Tutup
          </button>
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
                  User: <span className="font-bold text-slate-700">{requesterName || request.userEmail}</span>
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
                          {(role === Role.FINANCE || role === Role.MANAGER) && (
                            <>
                              <span
                                className="inline-flex items-center gap-1 bg-slate-100 text-slate-700 border border-slate-200 text-[9px] font-bold px-2 py-0.5 rounded-full"
                                title="Jenis Kendaraan"
                              >
                                <Car className="w-3 h-3 text-indigo-600 shrink-0" />
                                <span>{act.jenisKendaraan || '-'}</span>
                              </span>
                              <span
                                className={`inline-flex items-center font-mono text-[9px] font-bold px-2 py-0.5 rounded-full tracking-wide ${
                                  act.platNomor
                                    ? 'bg-slate-900 text-amber-300'
                                    : 'bg-slate-100 text-slate-500 border border-slate-200 font-sans'
                                }`}
                                title="Plat Nomor Kendaraan"
                              >
                                {act.platNomor ? act.platNomor : 'Plat: -'}
                              </span>
                            </>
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
                      const fallback = document.getElementById('review-activity-photo-fallback');
                      if (fallback) fallback.classList.remove('hidden');
                    }}
                  />
                );
              })()}

              <div 
                id="review-activity-photo-fallback" 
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
                                    if (onPreviewDocument && photoUrl) {
                                      onPreviewDocument({
                                        url: photoUrl,
                                        fileId: fileId || undefined,
                                        title: `Foto Nota / Bukti Transfer (UID: ${req.id})`
                                      });
                                    } else if (photoUrl && (photoUrl.startsWith('http://') || photoUrl.startsWith('https://') || photoUrl.startsWith('data:image/'))) {
                                      window.open(photoUrl, '_blank');
                                    } else {
                                      alert('Foto nota tidak tersedia atau format URL tidak valid.');
                                    }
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
          onClose={() => setHistoryModalItem(null)}
          onPreviewDocument={onPreviewDocument}
        />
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
    </div>
  );
};

