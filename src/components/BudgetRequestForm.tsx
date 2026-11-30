/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useMemo, useEffect } from 'react';
import { BudgetRequest, RequestStatus, SiteInfo, UsageReportItem, UserProfile, UserActivity, ItemStatus, formatTimestamp, Role } from '../types';
import { parseNumericValue, generateUniqueUID } from '../lib/googleApi';
import { sanitizePlatNomor, buildKnownPlatIndex, KnownPlatRecord } from '../lib/platNomorUtils';
import { PlatNomorSmartInput } from './PlatNomorSmartInput';
import { BbmVerificationBanner } from './BbmVerificationBanner';
import {
  BbmVehicleType,
  ExtractedBbmReceiptData,
  evaluateBbmReceiptVerification,
} from '../lib/bbmReceiptVerificationLogic';
import {
  verifyBbmReceiptOnServer,
  getFileFingerprint,
} from '../lib/bbmReceiptVerifier';
import { FormProgressOverlay } from './FormProgressOverlay';
import { checkUserMurniSubmissionStatus } from './UserUidMonitoringModal';
import {
  Plus, Calendar, MapPin, Coins, FileText, AlertCircle, Sparkles,
  Camera, UploadCloud, X, Image as ImageIcon, AlertTriangle, ShieldCheck, CheckCircle2, Lock,
  ChevronLeft, ArrowRight, Edit3, Fuel
} from 'lucide-react';

interface BudgetRequestFormProps {
  userEmail: string;
  managerEmail: string;
  defaultSiteId: string;
  onSubmit: (req: BudgetRequest, firstItem?: UsageReportItem, itemFile?: File | null) => Promise<void>;
  onClose: () => void;
  initialIsTalangan?: boolean;
  sites?: SiteInfo[];
  initialRequest?: BudgetRequest;
  userProfile?: UserProfile;
  onRefreshOfflineQueues?: () => void;
  profiles?: UserProfile[];
  managerName?: string;
  requests?: BudgetRequest[];
  usageItems?: UsageReportItem[];
  activities?: UserActivity[];
}

// Helper to get today's date in local Jakarta timezone
const getTodayDateStr = () => {
  try {
    const jakartaStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    if (/^\d{4}-\d{2}-\d{2}$/.test(jakartaStr)) return jakartaStr;
  } catch (e) {}
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export const BudgetRequestForm: React.FC<BudgetRequestFormProps> = ({
  userEmail,
  managerEmail,
  defaultSiteId,
  onSubmit,
  onClose,
  initialIsTalangan = false,
  sites = [],
  initialRequest,
  userProfile,
  onRefreshOfflineQueues,
  profiles = [],
  managerName,
  requests = [],
  usageItems = [],
  activities = []
}) => {
  const todayStr = getTodayDateStr();
  const isUserRole = userProfile?.role === Role.USER;
  const normalizedUserSubDivisi = (userProfile?.subDivisi || '').trim().toUpperCase();
  const isMbpUser = isUserRole && normalizedUserSubDivisi === 'MBP';

  // Status pembatasan pengajuan bagi User Murni (> 1 UID belum dilaporkan)
  const userMurniStatus = useMemo(() => {
    return checkUserMurniSubmissionStatus(userProfile, requests, usageItems);
  }, [userProfile, requests, usageItems]);

  // Resolve supervisor / reviewer display name
  const reviewerProfile = useMemo(() => {
    // If requester is Manager or Finance, supervisor is Direktur per rules
    const isManagerOrFinance = userProfile?.role === Role.MANAGER || userProfile?.role === Role.FINANCE;
    if (isManagerOrFinance) {
      const dirProf = profiles.find(p => p.role === Role.DIREKTUR);
      if (dirProf) return dirProf;
    }

    // Otherwise match by managerEmail or userId
    const targetEmail = (managerEmail || userProfile?.managerEmail || '').trim().toLowerCase();
    if (!targetEmail) return null;

    return profiles.find(p => 
      (p.email || '').trim().toLowerCase() === targetEmail || 
      (p.userId && p.userId.trim().toLowerCase() === targetEmail)
    ) || null;
  }, [profiles, managerEmail, userProfile]);

  const displayReviewerName = managerName || reviewerProfile?.nama || (managerEmail ? managerEmail.split('@')[0] : 'Atasan Langsung');

  const [isTalangan, setIsTalangan] = useState(() => {
    if (initialRequest) {
      return initialRequest.id.startsWith('OPT-') || initialRequest.keterangan.startsWith('[DANA TALANGAN]');
    }
    return initialIsTalangan;
  });

  const [tanggalPemakaian, setTanggalPemakaian] = useState(() => {
    if (initialIsTalangan || (initialRequest && (initialRequest.id.startsWith('OPT-') || initialRequest.keterangan.startsWith('[DANA TALANGAN]')))) {
      return todayStr;
    }
    if (initialRequest?.tanggalPemakaian) return initialRequest.tanggalPemakaian;
    return todayStr;
  });

  const [siteId, setSiteId] = useState(() => initialRequest?.siteId || defaultSiteId || '');
  const [jumlahPengajuan, setJumlahPengajuan] = useState<string>(() => 
    initialRequest?.jumlahPengajuan ? String(initialRequest.jumlahPengajuan) : ''
  );
  const [keterangan, setKeterangan] = useState(() => 
    initialRequest?.keterangan ? initialRequest.keterangan : ''
  );

  // States for Dana Talangan Item Pertama
  const [itemTanggal, setItemTanggal] = useState(() => {
    const d = new Date();
    return d.toISOString().split('T')[0];
  });
  const [itemNominal, setItemNominal] = useState<string>('');
  const [itemKeterangan, setItemKeterangan] = useState<string>('');
  const [itemIsBBM, setItemIsBBM] = useState<boolean>(false);
  const [itemBbmMbpType, setItemBbmMbpType] = useState<'GENSET' | 'PICKUP' | null>(null);
  const [itemPlatNomorKendaraan, setItemPlatNomorKendaraan] = useState<string>('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  // Popup Modal Alert when User submits without Talangan Item
  const [showItemPromptModal, setShowItemPromptModal] = useState<boolean>(false);
  const [missingItemReason, setMissingItemReason] = useState<string>('');

  // Step state for Dana Talangan: 1 = Informasi Kegiatan & Lokasi, 2 = Rincian Item Pertama
  const [talanganStep, setTalanganStep] = useState<1 | 2>(1);

  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitStep, setSubmitStep] = useState<string>('');
  const [isSuccess, setIsSuccess] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const itemSectionRef = useRef<HTMLDivElement>(null);

  // Hybrid AI BBM Receipt Verification states for Dana Talangan first item (strictly non-blocking)
  const [bbmVerifyLoading, setBbmVerifyLoading] = useState(false);
  const [bbmExtractedCache, setBbmExtractedCache] = useState<{
    fileKey: string;
    extracted: ExtractedBbmReceiptData;
  } | null>(null);
  const [bbmSkippedReason, setBbmSkippedReason] = useState<string | null>(null);
  const bbmInFlightRef = useRef<{
    fileKey: string;
    promise: Promise<ExtractedBbmReceiptData | null>;
  } | null>(null);

  const knownPlatIndex = useMemo(() => {
    const map = new Map<string, KnownPlatRecord>();
    try {
      const safeActivities = Array.isArray(activities) ? activities : [];
      for (const rec of buildKnownPlatIndex(safeActivities, userEmail)) {
        if (rec?.plat) map.set(rec.plat, rec);
      }
    } catch (err) {
      console.warn('[BudgetRequestForm] Failed to build knownPlatIndex:', err);
    }
    return map;
  }, [activities, userEmail]);

  const resolvedItemVehicleType: BbmVehicleType = useMemo(() => {
    try {
      if (isMbpUser && itemBbmMbpType === 'PICKUP') return 'Mobil';
      const cleaned = sanitizePlatNomor(itemPlatNomorKendaraan);
      if (!cleaned) return '';
      const found = knownPlatIndex instanceof Map ? knownPlatIndex.get(cleaned) : undefined;
      if (found?.vehicleType === 'Mobil' || found?.vehicleType === 'Sepeda Motor') {
        return found.vehicleType;
      }
      return '';
    } catch (err) {
      console.warn('[BudgetRequestForm] Failed to resolve vehicle type from plat:', err);
      return '';
    }
  }, [isMbpUser, itemBbmMbpType, itemPlatNomorKendaraan, knownPlatIndex]);

  const currentFileKey = getFileFingerprint(selectedFile);

  const bbmEvaluation = useMemo(() => {
    if (!itemIsBBM || !selectedFile || !bbmExtractedCache || bbmExtractedCache.fileKey !== currentFileKey) {
      return null;
    }
    const resolvedLocalIsGenset: boolean | undefined = isMbpUser
      ? (itemBbmMbpType === 'GENSET' ? true : itemBbmMbpType === 'PICKUP' ? false : undefined)
      : undefined;
    return evaluateBbmReceiptVerification(bbmExtractedCache.extracted, {
      nominalInput: parseNumericValue(itemNominal),
      tanggalInput: itemTanggal,
      platNomorInput: sanitizePlatNomor(itemPlatNomorKendaraan),
      vehicleType: resolvedItemVehicleType,
      isGenset: resolvedLocalIsGenset,
      isMbpUser,
    });
  }, [
    itemIsBBM,
    selectedFile,
    bbmExtractedCache,
    currentFileKey,
    itemNominal,
    itemTanggal,
    itemPlatNomorKendaraan,
    resolvedItemVehicleType,
    isMbpUser,
    itemBbmMbpType,
  ]);

  useEffect(() => {
    if (!isTalangan || initialRequest || talanganStep !== 2 || !itemIsBBM || !selectedFile) {
      setBbmVerifyLoading(false);
      setBbmSkippedReason(null);
      return;
    }
    if (selectedFile.type && !selectedFile.type.startsWith('image/')) {
      setBbmVerifyLoading(false);
      setBbmSkippedReason('Format non-gambar');
      return;
    }

    const fileKey = getFileFingerprint(selectedFile);
    if (bbmExtractedCache && bbmExtractedCache.fileKey === fileKey) {
      setBbmVerifyLoading(false);
      setBbmSkippedReason(null);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    const timer = setTimeout(() => {
      if (cancelled) return;
      setBbmVerifyLoading(true);
      setBbmSkippedReason(null);

      const runPromise: Promise<ExtractedBbmReceiptData | null> = verifyBbmReceiptOnServer(
        {
          file: selectedFile,
          nominalInput: parseNumericValue(itemNominal),
          tanggalInput: itemTanggal,
          platNomorInput: sanitizePlatNomor(itemPlatNomorKendaraan),
          vehicleType: resolvedItemVehicleType,
          isGenset: isMbpUser
            ? (itemBbmMbpType === 'GENSET' ? true : itemBbmMbpType === 'PICKUP' ? false : undefined)
            : undefined,
          isMbpUser,
        },
        { timeoutMs: 20000, signal: controller.signal }
      )
        .then((res) => {
          if (!cancelled) {
            if (res.success && res.extracted) {
              setBbmExtractedCache({ fileKey, extracted: res.extracted });
              setBbmSkippedReason(null);
              return res.extracted;
            }
            setBbmSkippedReason(res.reason || null);
          }
          return res.success && res.extracted ? res.extracted : null;
        })
        .catch(() => null)
        .finally(() => {
          if (!cancelled) {
            setBbmVerifyLoading(false);
          }
          if (bbmInFlightRef.current?.fileKey === fileKey) {
            bbmInFlightRef.current = null;
          }
        });

      bbmInFlightRef.current = { fileKey, promise: runPromise };
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [isTalangan, initialRequest, talanganStep, itemIsBBM, selectedFile]);

  const isMobileUser = userProfile?.mobile === true ||
    String(userProfile?.mobile).trim().toUpperCase() === 'TRUE' ||
    String(userProfile?.mobile).trim().toUpperCase() === 'YA' ||
    String(userProfile?.mobile).trim() === '1';

  // Advance from Step 1 to Step 2 in Dana Talangan
  const handleNextToStep2 = () => {
    setError(null);
    if (!siteId.trim()) {
      setError('Site ID / Lokasi Pemakaian wajib diisi.');
      return;
    }
    if (!keterangan.trim()) {
      setError('Keterangan Umum Kegiatan / Tujuan Talangan wajib diisi.');
      return;
    }
    setTalanganStep(2);
  };

  // Format IDR Currency
  const formatIDR = (num: any) => {
    const val = parseNumericValue(num);
    return new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      minimumFractionDigits: 0
    }).format(val);
  };

  // Handle file selection
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const file = e.target.files[0];
      setSelectedFile(file);
      const url = URL.createObjectURL(file);
      setPreviewUrl(url);
    }
  };

  const handleRemoveFile = () => {
    setSelectedFile(null);
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (cameraInputRef.current) cameraInputRef.current.value = '';
  };

  // Extract and match site IDs. Format is "XXXNNN" (3 letters, 3 digits)
  const siteIdRegex = /[A-Za-z]{3}\d{3}/g;
  const regexMatches = siteId.match(siteIdRegex) || [];
  const uniqueMatches = Array.from(new Set(regexMatches.map(m => m.toUpperCase())));
  
  const parsedIds = uniqueMatches.length > 0 ? uniqueMatches : (siteId.trim() ? [siteId.trim().toUpperCase()] : []);
  const isMultiple = parsedIds.length > 1;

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

  // Helper to generate a clean, unique collision-resistant UID
  const generateUID = () => {
    const prefix = isTalangan ? 'OPT' : 'OP';
    const dateForUid = isTalangan ? todayStr : tanggalPemakaian;
    return generateUniqueUID(prefix, dateForUid, requests);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    // If on Step 1 of Dana Talangan, advance to Step 2 instead of submitting
    if (isTalangan && !initialRequest && talanganStep === 1) {
      handleNextToStep2();
      return;
    }

    if (!siteId.trim()) {
      setError('Site ID / Lokasi wajib diisi.');
      return;
    }
    if (!keterangan.trim()) {
      setError(isTalangan ? 'Keterangan Kegiatan wajib diisi.' : 'Keterangan Pengajuan wajib diisi.');
      return;
    }

    // Validation for Dana Talangan: MUST HAVE FIRST ITEM
    let talanganAmount = 0;
    let firstItem: UsageReportItem | undefined = undefined;

    const cleanedItemPlatNomor = itemIsBBM ? sanitizePlatNomor(itemPlatNomorKendaraan) : '';

    if (isTalangan && !initialRequest) {
      const parsedItemAmount = parseNumericValue(itemNominal);
      const hasNominal = parsedItemAmount > 0;
      const hasKeterangan = !!itemKeterangan.trim();
      const hasProof = !!selectedFile;
      const hasBbmMbpTypeIfNeeded = !isMbpUser || !itemIsBBM || itemBbmMbpType !== null;
      const hasPlatIfBbm = !itemIsBBM || cleanedItemPlatNomor.length > 0;

      if (!hasNominal || !hasKeterangan || !hasProof || !hasBbmMbpTypeIfNeeded || !hasPlatIfBbm) {
        let reasons: string[] = [];
        if (!hasNominal) reasons.push('Nominal pengeluaran (> Rp 0)');
        if (!hasKeterangan) reasons.push('Keterangan / Uraian nota');
        if (!hasBbmMbpTypeIfNeeded) reasons.push('Jenis BBM (wajib pilih salah satu: BBM Genset atau BBM Pickup)');
        if (!hasPlatIfBbm) reasons.push('Plat Nomor Kendaraan (wajib karena Pengisian BBM dicentang)');
        if (!hasProof) reasons.push('Foto bukti nota / kuitansi pembayaran');

        setMissingItemReason(`Harap lengkapi: ${reasons.join(', ')}.`);
        setShowItemPromptModal(true);
        return;
      }

      talanganAmount = parsedItemAmount;
    }

    let finalAmount = 0;
    if (!isTalangan) {
      finalAmount = parseNumericValue(jumlahPengajuan);
      if (finalAmount <= 0) {
        setError('Jumlah Pengajuan anggaran harus lebih besar dari Rp 0.');
        return;
      }
    } else {
      finalAmount = initialRequest ? parseNumericValue(jumlahPengajuan) : talanganAmount;
    }

    // Enforcement: User Murni Pembatasan UID Belum Dilaporkan (> 1 UID)
    if (userMurniStatus.isBlocked && !initialRequest) {
      setError(
        `Pengajuan Dibatasi: Anda memiliki ${userMurniStatus.count} UID belum dilaporkan. Sesuai aturan sistem, User Murni tidak dapat membuat Pengajuan Operasional maupun Dana Talangan baru jika memiliki lebih dari 1 UID belum dilaporkan.`
      );
      return;
    }

    // Online-only enforcement for Budget Requests & Dana Talangan (Menjamin data selalu sinkron & bebas risiko multi-transfer)
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setError(
        isTalangan
          ? 'Koneksi internet tidak tersedia. Pengajuan Laporan Dana Talangan wajib online untuk menjamin data langsung tersinkronisasi dan mencegah risiko multi-transfer.'
          : 'Koneksi internet tidak tersedia. Pengajuan Anggaran wajib terhubung ke internet.'
      );
      return;
    }

    setIsSubmitting(true);
    setIsSuccess(false);
    setSubmitStep(selectedFile ? 'Mengunggah nota ke Google Drive...' : 'Menyimpan data ke database...');
    try {
      const uid = initialRequest ? initialRequest.id : generateUID();
      const newRequest: BudgetRequest = {
        id: uid,
        userEmail: initialRequest ? initialRequest.userEmail : userEmail,
        managerEmail: initialRequest ? initialRequest.managerEmail : managerEmail,
        tanggalPemakaian: isTalangan ? todayStr : tanggalPemakaian,
        siteId: siteId.toUpperCase().trim(),
        jumlahPengajuan: finalAmount,
        keterangan: isTalangan 
          ? (keterangan.trim().startsWith('[DANA TALANGAN]') ? keterangan.trim() : `[DANA TALANGAN] ${keterangan.trim()}`)
          : keterangan.trim(),
        status: isTalangan ? RequestStatus.REPORTING : RequestStatus.PENDING_APPROVAL,
        managerActionAmount: 0,
        managerComment: '',
        adminActionAmount: 0,
        createdAt: initialRequest?.createdAt || formatTimestamp(new Date())
      };

      if (isTalangan && !initialRequest && selectedFile) {
        const resolvedIsGenset = isMbpUser ? Boolean(itemIsBBM && itemBbmMbpType === 'GENSET') : undefined;
        let finalBbmVerified = '';

        if (itemIsBBM) {
          try {
            const currentEvalInput = {
              nominalInput: talanganAmount,
              tanggalInput: itemTanggal,
              platNomorInput: cleanedItemPlatNomor,
              vehicleType: resolvedItemVehicleType,
              isGenset: resolvedIsGenset,
              isMbpUser,
            };
            const fileKey = getFileFingerprint(selectedFile);

            if (bbmExtractedCache && bbmExtractedCache.fileKey === fileKey) {
              finalBbmVerified = evaluateBbmReceiptVerification(
                bbmExtractedCache.extracted,
                currentEvalInput
              ).bbmVerified;
            } else {
              setSubmitStep('Memeriksa kesesuaian nota BBM...');
              let extracted: ExtractedBbmReceiptData | null = null;
              if (bbmInFlightRef.current && bbmInFlightRef.current.fileKey === fileKey) {
                extracted = await bbmInFlightRef.current.promise.catch(() => null);
              }
              if (!extracted) {
                const verifyRes = await verifyBbmReceiptOnServer(
                  {
                    file: selectedFile,
                    ...currentEvalInput,
                  },
                  { timeoutMs: 18000 }
                );
                if (verifyRes.success && verifyRes.extracted) {
                  extracted = verifyRes.extracted;
                } else if (verifyRes.success && verifyRes.bbmVerified) {
                  finalBbmVerified = verifyRes.bbmVerified;
                }
              }
              if (extracted) {
                finalBbmVerified = evaluateBbmReceiptVerification(extracted, currentEvalInput).bbmVerified;
              }
            }
          } catch (verifyErr) {
            console.warn('[BudgetRequestForm] Non-blocking BBM receipt verification error:', verifyErr);
            finalBbmVerified = '';
          }
        }

        const timestamp = formatTimestamp(new Date());
        firstItem = {
          id: `ITEM-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
          requestId: uid,
          tanggalPenggunaan: itemTanggal,
          nominal: talanganAmount,
          keterangan: itemKeterangan.trim(),
          buktiUrl: '',
          buktiFileId: '',
          statusManager: ItemStatus.PENDING,
          managerComment: '',
          statusAdmin: ItemStatus.PENDING,
          adminComment: '',
          updatedAt: timestamp,
          timestamp: timestamp,
          isBBM: itemIsBBM,
          platNomorKendaraan: cleanedItemPlatNomor,
          isGenset: resolvedIsGenset,
          bbmVerified: itemIsBBM ? finalBbmVerified : ''
        };
      }

      setSubmitStep(firstItem ? 'Menyimpan pengajuan & nota...' : 'Menyimpan pengajuan ke database...');
      await onSubmit(newRequest, firstItem, selectedFile);
      setSubmitStep('Data berhasil disimpan!');
      setIsSuccess(true);
      await new Promise(r => setTimeout(r, 600));
    } catch (err: any) {
      setError(err.message || 'Gagal mengirimkan pengajuan anggaran. Harap periksa koneksi internet Anda.');
      setIsSubmitting(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-100 shadow-lg p-5 animate-slide-up relative overflow-hidden">
      <FormProgressOverlay
        isOpen={isSubmitting}
        title={isTalangan ? 'Menyimpan Laporan Dana Talangan' : (initialRequest ? 'Menyimpan Revisi Pengajuan' : 'Menyimpan Pengajuan Anggaran')}
        step={submitStep}
        isSuccess={isSuccess}
      />
      <div className="flex items-center justify-between mb-4 pb-2 border-b border-slate-50">
        <div>
          <h2 className="font-display font-bold text-slate-800 text-sm">
            {initialRequest 
              ? 'Revisi Pengajuan Anggaran' 
              : (isTalangan ? 'Lapor Dana Talangan Pribadi' : 'Pengajuan Anggaran Baru')}
          </h2>
          <p className="text-[10px] text-slate-400">
            {initialRequest
              ? `Perbaiki rincian pengajuan untuk UID ${initialRequest.id}`
              : (isTalangan ? 'Pengajuan Dana Talangan disimpan bersama item nota pertama' : 'Pengajuan dana operasional')}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-xs font-semibold text-slate-400 hover:text-slate-600 px-2 py-1 rounded-lg hover:bg-slate-50"
        >
          Batal
        </button>
      </div>

      {/* Segmented Control for Request Type */}
      {!initialRequest && (
        <div className="grid grid-cols-2 gap-2 bg-slate-100 p-1 rounded-xl mb-4">
          <button
            type="button"
            onClick={() => {
              setIsTalangan(false);
              setError(null);
            }}
            className={`py-1.5 text-[10px] font-bold rounded-lg transition-all cursor-pointer ${
              !isTalangan
                ? 'bg-white text-slate-800 shadow-sm'
                : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            Pengajuan Anggaran
          </button>
          <button
            type="button"
            onClick={() => {
              setIsTalangan(true);
              setError(null);
              setTanggalPemakaian(todayStr);
            }}
            className={`py-1.5 text-[10px] font-bold rounded-lg transition-all cursor-pointer ${
              isTalangan
                ? 'bg-white text-slate-800 shadow-sm'
                : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            Dana Talangan Pribadi
          </button>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="bg-red-50 border border-red-100 text-red-600 rounded-xl p-3 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {/* Banner Peringatan Pembatasan UID Belum Dilaporkan (> 1 UID) */}
        {userMurniStatus.isBlocked && !initialRequest && (
          <div className="bg-rose-50 border-2 border-rose-300 text-rose-900 rounded-2xl p-4 text-xs space-y-2 shadow-xs animate-slide-up">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              <div>
                <h4 className="font-bold text-rose-950 font-display">
                  Pengajuan Dibatasi ({userMurniStatus.blockReasonShort || `${userMurniStatus.count} UID Belum Dilaporkan`})
                </h4>
                <p className="text-[11px] text-rose-800 mt-1 leading-relaxed">
                  Anda memiliki <strong>{userMurniStatus.count} UID</strong> yang sudah ditransfer oleh Finance dengan total{' '}
                  <strong>
                    {new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(userMurniStatus.totalTransferredAmount)}
                  </strong>{' '}
                  namun belum dilaporkan sama sekali. Sesuai aturan sistem, User Murni tidak dapat melakukan Pengajuan Operasional maupun Dana Talangan baru jika memiliki lebih dari 1 UID belum dilaporkan.
                </p>
              </div>
            </div>
            <div className="pt-2 border-t border-rose-200 flex flex-wrap gap-1.5 items-center">
              <span className="text-[10px] font-bold text-rose-700">UID Perlu Dilaporkan:</span>
              {userMurniStatus.unreportedUids.map(u => (
                <span key={u.id} className="bg-white text-rose-800 px-2 py-0.5 rounded font-mono font-bold text-[10px] border border-rose-300">
                  {u.id}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Manager target info */}
        <div className="bg-blue-50/50 border border-blue-100 text-blue-700 rounded-xl p-3 text-xs">
          <p className="font-semibold">Reviewer Persetujuan Laporan:</p>
          <p className="font-medium text-[10px] text-slate-500 mt-1">
            Laporan/Pengajuan ini otomatis dialokasikan ke atasan langsung Anda: <span className="font-bold text-blue-600">{displayReviewerName}</span>
          </p>
        </div>

        {/* STEP PROGRESS INDICATOR (KHUSUS DANA TALANGAN) */}
        {isTalangan && !initialRequest && (
          <div className="flex items-center justify-between bg-slate-50/90 p-2.5 rounded-xl border border-slate-200/80">
            <button
              type="button"
              onClick={() => {
                if (talanganStep === 2) {
                  setError(null);
                  setTalanganStep(1);
                }
              }}
              className={`flex items-center gap-2 text-left transition-all ${
                talanganStep === 1 ? 'opacity-100' : 'opacity-80 hover:opacity-100 cursor-pointer'
              }`}
            >
              <div className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold ${
                talanganStep === 1 ? 'bg-indigo-600 text-white shadow-xs' : 'bg-emerald-600 text-white'
              }`}>
                {talanganStep > 1 ? '✓' : '1'}
              </div>
              <div>
                <p className={`text-[11px] font-bold leading-tight ${talanganStep === 1 ? 'text-indigo-950' : 'text-slate-700'}`}>
                  1. Informasi Kegiatan
                </p>
                <p className="text-[9px] text-slate-400">
                  {talanganStep === 1 ? 'Sedang Diisi' : 'Selesai (Klik untuk ubah)'}
                </p>
              </div>
            </button>

            <div className="flex-1 mx-3 border-t-2 border-dashed border-slate-200" />

            <div className={`flex items-center gap-2 ${talanganStep === 2 ? 'opacity-100' : 'opacity-50'}`}>
              <div className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold ${
                talanganStep === 2 ? 'bg-indigo-600 text-white shadow-xs' : 'bg-slate-200 text-slate-600'
              }`}>
                2
              </div>
              <div>
                <p className={`text-[11px] font-bold leading-tight ${talanganStep === 2 ? 'text-indigo-950' : 'text-slate-500'}`}>
                  2. Rincian Item Pertama
                </p>
                <p className="text-[9px] text-slate-400">
                  {talanganStep === 2 ? 'Lengkapi & Simpan' : 'Langkah Selanjutnya'}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* KONDISI 1: FORM PENGISIAN BAGIAN 1 (ATAU FORM STANDAR BUKAN TALANGAN) */}
        {/* ------------------------------------------------------------- */}
        {(!isTalangan || initialRequest || talanganStep === 1) && (
          <div className="space-y-3">
            <h3 className="text-xs font-bold text-slate-800 flex items-center gap-1.5 border-b border-slate-100 pb-1.5">
              <span className="w-5 h-5 rounded-full bg-indigo-100 text-indigo-700 font-bold flex items-center justify-center text-[10px]">1</span>
              <span>Informasi Kegiatan & Lokasi</span>
            </h3>

            {/* Date Field */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-semibold text-slate-500">
                  {isTalangan ? 'Tanggal Laporan' : 'Tanggal Pemakaian'}
                </label>
                {isTalangan && (
                  <span className="text-[10px] font-medium text-slate-400 flex items-center gap-1">
                    <Lock className="w-3 h-3 text-slate-400" />
                    Terkunci: Hari Ini
                  </span>
                )}
              </div>
              <div className="relative">
                <input
                  type="date"
                  value={isTalangan ? todayStr : tanggalPemakaian}
                  onChange={(e) => {
                    if (isTalangan) return; // locked to today for Dana Talangan
                    setTanggalPemakaian(e.target.value);
                    if (!itemTanggal) {
                      setItemTanggal(e.target.value);
                    }
                  }}
                  readOnly={isTalangan}
                  className={`w-full pl-9 ${
                    isTalangan
                      ? 'pr-9 bg-slate-100/80 text-slate-700 border-slate-200 cursor-not-allowed select-none font-medium'
                      : 'pr-3 bg-white text-slate-800 border-slate-200 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30'
                  } py-2 text-xs border rounded-xl transition-all outline-none`}
                  required
                />
                <Calendar className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                {isTalangan && (
                  <Lock className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-2.5 pointer-events-none" />
                )}
              </div>
            </div>

            {/* Site ID / Lokasi */}
            <div>
              <label className="block text-xs font-semibold text-slate-500 mb-1">Site ID / Lokasi Pemakaian</label>
              <div className="relative">
                <input
                  type="text"
                  value={siteId}
                  onChange={(e) => setSiteId(e.target.value.toUpperCase())}
                  placeholder="Site ID / lokasi (contoh: JKT123)"
                  className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                  required
                />
                <MapPin className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              </div>

              {/* Site ID Detail Match Info */}
              {parsedIds.length > 0 && (
                isMultiple ? (
                  someFound ? (
                    <div className="mt-1.5 p-2.5 bg-emerald-50 border border-emerald-100 rounded-xl space-y-1.5 animate-slide-up">
                      <div className="flex items-center gap-1 text-[9px] font-bold text-emerald-800">
                        <span className="w-1.5 h-1.5 bg-emerald-500 rounded-full animate-pulse shrink-0" />
                        <span>Site Terverifikasi (Multiple)</span>
                      </div>
                      <div className="space-y-1 ml-2.5">
                        {siteResults.filter(r => r.found).map((res, idx) => (
                          <div key={idx} className="text-[10px] flex flex-wrap gap-x-1 items-baseline">
                            <span className="font-mono font-bold text-slate-600">{res.id}:</span>
                            <span className="text-emerald-700 font-medium">{res.siteName}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null
                ) : (
                  siteResults[0]?.found ? (
                    <div className="mt-1.5 p-2 bg-emerald-50 border border-emerald-100 rounded-xl space-y-0.5 animate-slide-up">
                      <div className="flex items-center gap-1 text-[9px] font-bold text-emerald-800">
                        <span className="w-1.5 h-1.5 bg-emerald-500 rounded-full animate-pulse shrink-0" />
                        <span>Site Terverifikasi</span>
                      </div>
                      <p className="text-[10px] font-semibold text-slate-700 ml-2.5">
                        Nama: <span className="text-emerald-700">{siteResults[0].siteName}</span>
                      </p>
                    </div>
                  ) : null
                )
              )}
            </div>

            {/* Keterangan Umum */}
            <div>
              <label className="block text-xs font-semibold text-slate-500 mb-1">
                {isTalangan ? 'Keterangan Umum Kegiatan / Tujuan Talangan' : 'Keterangan / Tujuan Pemakaian'}
              </label>
              <div className="relative">
                <textarea
                  value={keterangan}
                  onChange={(e) => setKeterangan(e.target.value)}
                  placeholder="Jelaskan kebutuhan kegiatan atau operasional di lapangan"
                  rows={2}
                  className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                  required
                />
                <FileText className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              </div>
            </div>

            {/* TOMBOL LANJUTKAN KHUSUS DANA TALANGAN STEP 1 */}
            {isTalangan && !initialRequest && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={handleNextToStep2}
                  className="w-full py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 shadow-md shadow-indigo-100 transition-all cursor-pointer active:scale-[0.99]"
                >
                  <span>Lanjutkan Isi Item Laporan &gt;&gt;</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* KONDISI 2: JUMLAH PENGAJUAN (STANDAR PENGAJUAN ANGGARAN BIASA) */}
        {/* ------------------------------------------------------------- */}
        {!isTalangan && (
          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1">Jumlah Pengajuan (Rupiah)</label>
            <div className="relative">
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={jumlahPengajuan}
                onChange={(e) => setJumlahPengajuan(e.target.value.replace(/\D/g, ''))}
                placeholder="contoh: 1500000"
                className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                required
              />
              <Coins className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            </div>
            {jumlahPengajuan && parseNumericValue(jumlahPengajuan) > 0 && (
              <p className="text-[10px] text-indigo-600 font-semibold mt-1">
                Setara dengan: {formatIDR(jumlahPengajuan)}
              </p>
            )}
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* KONDISI 3: FORM PENGISIAN BAGIAN 2: RINCIAN ITEM PERTAMA DANA TALANGAN */}
        {/* ------------------------------------------------------------- */}
        {isTalangan && !initialRequest && talanganStep === 2 && (
          <div ref={itemSectionRef} className="space-y-4">
            {/* Ringkasan Singkat Bagian 1 */}
            <div className="bg-slate-50 border border-slate-200/90 rounded-xl p-3 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                  Informasi Kegiatan & Lokasi
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setTalanganStep(1);
                  }}
                  className="text-[11px] font-bold text-indigo-600 hover:text-indigo-800 flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  <span>Ubah</span>
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-200/60 text-slate-700 text-[11px]">
                <div>
                  <span className="text-slate-400 block text-[10px]">Tanggal Laporan:</span>
                  <span className="font-semibold">{todayStr}</span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[10px]">Site ID / Lokasi:</span>
                  <span className="font-semibold font-mono">{siteId.toUpperCase().trim() || '-'}</span>
                  {siteResults[0]?.found && (
                    <span className="text-emerald-700 block text-[10px] truncate">{siteResults[0].siteName}</span>
                  )}
                </div>
              </div>
              <div className="pt-1 border-t border-slate-200/60 text-[11px]">
                <span className="text-slate-400 block text-[10px]">Keterangan:</span>
                <span className="font-medium text-slate-700 line-clamp-2">{keterangan}</span>
              </div>
            </div>

            {/* Form Bagian 2 */}
            <div className="space-y-3 pt-1">
              <h3 className="text-xs font-bold text-slate-800 flex items-center gap-1.5 border-b border-slate-100 pb-1.5">
                <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-700 font-bold flex items-center justify-center text-[10px]">2</span>
                <span>Rincian Item Pertama Dana Talangan</span>
              </h3>

              <div className="bg-emerald-50/50 border border-emerald-100 text-emerald-800 rounded-xl p-3 text-[10px] leading-relaxed">
                <p className="font-bold flex items-center gap-1 text-[11px] text-emerald-900 mb-0.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Item Dana Talangan</span>
                </p>
                Dana Talangan harus memiliki minimal satu item. Masukkan item pertama Dana Talangan, untuk item-item selanjutnya dapat ditambahkan melalui Penambahan Item Dana Talangan.
              </div>

              {/* Tanggal Nota */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Tanggal Nota / Kuitansi</label>
                <div className="relative">
                  <input
                    type="date"
                    value={itemTanggal}
                    onChange={(e) => setItemTanggal(e.target.value)}
                    className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                    required
                  />
                  <Calendar className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                </div>
                {/* Informative Activity Check Indicator (Opsi 1) */}
                {itemTanggal && (() => {
                  const applicantEmail = String(userEmail || userProfile?.email || '').trim().toLowerCase();
                  const safeActs = Array.isArray(activities) ? activities : [];
                  const matchedActs = safeActs.filter(a =>
                    a && typeof a.userEmail === 'string' && a.userEmail.trim().toLowerCase() === applicantEmail && a.tanggal === itemTanggal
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

              {/* Nominal Item */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Nominal Pengeluaran (Rupiah) <span className="text-rose-500">*</span>
                </label>
                <div className="relative">
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    value={itemNominal}
                    onChange={(e) => setItemNominal(e.target.value.replace(/\D/g, ''))}
                    placeholder="contoh: 150000"
                    className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none font-semibold text-slate-800"
                  />
                  <Coins className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                </div>
                {itemNominal && parseNumericValue(itemNominal) > 0 && (
                  <p className="text-[10px] text-emerald-700 font-bold mt-1">
                    Nominal Dana Talangan: {formatIDR(itemNominal)}
                  </p>
                )}
              </div>

              {/* Keterangan Rincian Nota */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Keterangan <span className="text-rose-500">*</span>
                </label>
                <div className="relative">
                  <input
                    type="text"
                    value={itemKeterangan}
                    onChange={(e) => setItemKeterangan(e.target.value)}
                    placeholder="contoh: Pembelian bensin genset 15 liter di SPBU"
                    className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                  />
                  <FileText className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                </div>
              </div>

              {/* Pengisian BBM Checkbox & Plat Nomor Kendaraan */}
              <div className="space-y-2.5 bg-slate-50/80 border border-slate-200/80 p-3.5 rounded-2xl">
                <label
                  htmlFor="talangan-first-item-is-bbm-checkbox"
                  className="flex items-center gap-2.5 cursor-pointer select-none"
                >
                  <input
                    id="talangan-first-item-is-bbm-checkbox"
                    type="checkbox"
                    checked={itemIsBBM}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setItemIsBBM(checked);
                      if (!checked) {
                        setItemBbmMbpType(null);
                        setItemPlatNomorKendaraan('');
                      }
                      if (error) setError(null);
                    }}
                    className="w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer accent-indigo-600"
                  />
                  <div className="flex items-center gap-1.5">
                    <Fuel className={`w-3.5 h-3.5 ${itemIsBBM ? 'text-amber-600' : 'text-slate-400'}`} />
                    <span className="text-xs font-bold text-slate-700">Pengisian BBM</span>
                  </div>
                </label>

                {/* Opsi BBM Genset / BBM Pickup dalam satu badge - Khusus ROLE USER SubDivisi MBP */}
                {isMbpUser && itemIsBBM && (
                  <div className="bg-white border border-amber-200/90 rounded-xl p-2.5 space-y-2 animate-fade-in">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                        JENIS BBM <span className="text-rose-500">*</span>
                      </span>
                      <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                        Wajib pilih salah satu
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <label
                        htmlFor="talangan-first-item-bbm-genset-checkbox"
                        className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border cursor-pointer select-none transition-all ${
                          itemBbmMbpType === 'GENSET'
                            ? 'bg-amber-50/80 border-amber-300 text-amber-900'
                            : 'bg-slate-50/70 border-slate-200 text-slate-700 hover:bg-slate-100/70'
                        }`}
                      >
                        <input
                          id="talangan-first-item-bbm-genset-checkbox"
                          type="checkbox"
                          checked={itemBbmMbpType === 'GENSET'}
                          onChange={(e) => {
                            setItemBbmMbpType(e.target.checked ? 'GENSET' : null);
                            if (error) setError(null);
                          }}
                          className="w-4 h-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500 cursor-pointer accent-amber-600"
                        />
                        <span className="text-xs font-bold">BBM Genset</span>
                      </label>

                      <label
                        htmlFor="talangan-first-item-bbm-pickup-checkbox"
                        className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border cursor-pointer select-none transition-all ${
                          itemBbmMbpType === 'PICKUP'
                            ? 'bg-indigo-50/80 border-indigo-300 text-indigo-900'
                            : 'bg-slate-50/70 border-slate-200 text-slate-700 hover:bg-slate-100/70'
                        }`}
                      >
                        <input
                          id="talangan-first-item-bbm-pickup-checkbox"
                          type="checkbox"
                          checked={itemBbmMbpType === 'PICKUP'}
                          onChange={(e) => {
                            setItemBbmMbpType(e.target.checked ? 'PICKUP' : null);
                            if (error) setError(null);
                          }}
                          className="w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer accent-indigo-600"
                        />
                        <span className="text-xs font-bold">BBM Pickup</span>
                      </label>
                    </div>
                  </div>
                )}

                {itemIsBBM && (
                  <div className="pt-1 animate-fade-in">
                    <PlatNomorSmartInput
                      id="talangan-first-item-plat-nomor-input"
                      label="Plat Nomor Kendaraan"
                      value={itemPlatNomorKendaraan}
                      onChange={setItemPlatNomorKendaraan}
                      activities={activities}
                      currentUserEmail={userEmail}
                      selectedVehicleType={isMbpUser && itemBbmMbpType === 'PICKUP' ? 'Mobil' : ''}
                      expectedVehicleLabel={isMbpUser && itemBbmMbpType === 'PICKUP' ? 'BBM Pickup (Mobil)' : undefined}
                      required
                      requiredMarkClassName="text-rose-500"
                      showRequirementBadge
                      requirementBadgeText="Wajib diisi"
                      placeholder="Contoh: B1234XYZ atau ketik 4 angka"
                      onClearParentError={() => {
                        if (error) setError(null);
                      }}
                    />
                  </div>
                )}
              </div>

              {/* Upload Foto Nota */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Foto Nota <span className="text-rose-500">*</span>
                </label>

                {/* Hidden file inputs */}
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleFileChange}
                  accept="image/*"
                  className="hidden"
                />
                <input
                  type="file"
                  ref={cameraInputRef}
                  onChange={handleFileChange}
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                />

                {previewUrl && selectedFile ? (
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-2xl flex items-center justify-between gap-3 animate-fade-in">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-12 h-12 rounded-xl overflow-hidden bg-slate-200 border border-slate-300 shrink-0">
                        <img
                          src={previewUrl}
                          alt="Preview Nota"
                          className="w-full h-full object-cover"
                          referrerPolicy="no-referrer"
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-slate-800 truncate">{selectedFile.name}</p>
                        <p className="text-[10px] text-slate-400">{(selectedFile.size / 1024).toFixed(0)} KB • Siap Diunggah</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={handleRemoveFile}
                      className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 transition-colors"
                      title="Hapus foto"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => cameraInputRef.current?.click()}
                      className="py-3 px-3 border-2 border-dashed border-indigo-200 hover:border-indigo-400 bg-indigo-50/40 hover:bg-indigo-50 rounded-2xl flex flex-col items-center justify-center gap-1.5 transition-all text-indigo-700 cursor-pointer"
                    >
                      <Camera className="w-5 h-5 text-indigo-600" />
                      <span className="text-[11px] font-bold">Kamera HP (Native)</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="py-3 px-3 border-2 border-dashed border-slate-200 hover:border-slate-300 bg-slate-50 hover:bg-slate-100 rounded-2xl flex flex-col items-center justify-center gap-1.5 transition-all text-slate-600 cursor-pointer"
                    >
                      <UploadCloud className="w-5 h-5 text-slate-500" />
                      <span className="text-[11px] font-bold">Galeri / File</span>
                    </button>
                  </div>
                )}

                {/* Non-blocking Hybrid AI BBM Receipt Verification Status */}
                {itemIsBBM && selectedFile && (
                  <div className="pt-2">
                    <BbmVerificationBanner
                      isChecking={bbmVerifyLoading}
                      evaluation={bbmEvaluation}
                      extracted={bbmExtractedCache?.fileKey === currentFileKey ? bbmExtractedCache.extracted : null}
                      vehicleType={resolvedItemVehicleType}
                      isGenset={isMbpUser ? (itemBbmMbpType === 'GENSET' ? true : itemBbmMbpType === 'PICKUP' ? false : undefined) : undefined}
                      isMbpUser={isMbpUser}
                      skippedReason={bbmSkippedReason}
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Action Buttons di Bagian 2 */}
            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setTalanganStep(1);
                }}
                className="py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl flex items-center justify-center gap-1.5 transition-all cursor-pointer shrink-0"
              >
                <ChevronLeft className="w-4 h-4" />
                <span>&lt;&lt; Kembali</span>
              </button>

              <button
                type="submit"
                disabled={isSubmitting || (userMurniStatus.isBlocked && !initialRequest)}
                className="flex-1 py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 shadow-md shadow-emerald-100 disabled:bg-slate-300 disabled:cursor-not-allowed transition-all cursor-pointer"
              >
                <Sparkles className="w-4 h-4" />
                <span>
                  {isSubmitting 
                    ? 'Menyimpan Laporan Dana Talangan...' 
                    : (userMurniStatus.isBlocked && !initialRequest
                        ? `Pengajuan Dibatasi (${userMurniStatus.blockReasonShort || 'Belum Lapor'})`
                        : 'Simpan Laporan Dana Talangan')}
                </span>
              </button>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TOMBOL SUBMIT UNTUK BUKAN DANA TALANGAN / REVISI PENGAJUAN */}
        {/* ------------------------------------------------------------- */}
        {(!isTalangan || initialRequest) && (
          <button
            type="submit"
            disabled={isSubmitting || (userMurniStatus.isBlocked && !initialRequest)}
            className="w-full py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-2 shadow-md shadow-indigo-100 disabled:bg-slate-300 disabled:cursor-not-allowed transition-all cursor-pointer"
          >
            <Sparkles className="w-4 h-4" />
            <span>
              {isSubmitting 
                ? 'Menyimpan Pengajuan...' 
                : (userMurniStatus.isBlocked && !initialRequest
                    ? `Pengajuan Dibatasi (${userMurniStatus.blockReasonShort || 'Belum Lapor'})`
                    : (initialRequest ? 'Kirim Revisi Pengajuan' : 'Kirim Pengajuan Anggaran'))}
            </span>
          </button>
        )}
      </form>

      {/* POPUP MODAL: WARNING JIKA ITEM DANA TALANGAN BELUM DITAMBAHKAN */}
      {showItemPromptModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white w-full max-w-sm rounded-3xl shadow-2xl border border-slate-100 p-6 flex flex-col items-center text-center animate-scale-up space-y-4 my-auto">
            <div className="w-14 h-14 rounded-2xl bg-amber-100 border border-amber-200 text-amber-600 flex items-center justify-center">
              <AlertTriangle className="w-7 h-7" />
            </div>

            <div>
              <h3 className="font-display font-bold text-slate-800 text-base">
                Item Dana Talangan Wajib Diisi
              </h3>
              <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                Pengajuan Dana Talangan tidak dapat disimpan dengan nilai <strong>Rp 0</strong>. Database Pengajuan dan Laporan disimpan bersama item pertama pengeluaran.
              </p>
              {missingItemReason && (
                <div className="mt-2.5 p-2.5 bg-rose-50 border border-rose-100 rounded-xl text-[11px] font-semibold text-rose-700 text-left">
                  {missingItemReason}
                </div>
              )}
            </div>

            <div className="w-full pt-1">
              <button
                type="button"
                onClick={() => {
                  setShowItemPromptModal(false);
                  if (itemSectionRef.current) {
                    itemSectionRef.current.scrollIntoView({ behavior: 'smooth' });
                  }
                }}
                className="w-full py-2.5 px-4 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs rounded-xl shadow-md shadow-indigo-100 transition-all cursor-pointer"
              >
                Lengkapi Item Dana Talangan Sekarang
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

