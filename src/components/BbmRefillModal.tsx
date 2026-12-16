/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { BudgetRequest, UsageReportItem, RequestStatus, ItemStatus, SiteInfo, UserProfile, formatTimestamp } from '../types';
import { parseNumericValue, generateUniqueUID } from '../lib/googleApi';
import { saveOfflineBbmRefill } from '../lib/offlineReportStorage';
import { scanBbmReceiptForAutoFill } from '../lib/bbmReceiptVerifier';
import { Fuel, Calendar, MapPin, Coins, FileText, Camera, RefreshCw, CheckCircle2, AlertCircle, AlertTriangle, Sparkles, X, UploadCloud } from 'lucide-react';

interface BbmRefillModalProps {
  userEmail: string;
  managerEmail: string;
  defaultSiteId?: string;
  sites?: SiteInfo[];
  userProfile?: UserProfile;
  onSubmit: (req: BudgetRequest, reportItem: UsageReportItem, onProgress?: (msg: string) => void) => Promise<void>;
  onClose: () => void;
  requests?: BudgetRequest[];
}

// Utility to compress image to max 1024px with 0.72 quality (~100-180KB, perfect for mobile & Vercel)
const compressImageDataUrl = (
  source: string | HTMLVideoElement,
  quality = 0.72,
  maxDim = 1024
): Promise<string> => {
  return new Promise((resolve) => {
    const processCanvas = (
      imgWidth: number,
      imgHeight: number,
      draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void
    ) => {
      let width = imgWidth;
      let height = imgHeight;
      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(width, 1);
      canvas.height = Math.max(height, 1);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        draw(ctx, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      } else {
        resolve(typeof source === 'string' ? source : '');
      }
    };

    if (typeof source === 'string') {
      const img = new Image();
      img.onload = () => {
        processCanvas(img.width, img.height, (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h));
      };
      img.onerror = () => resolve(source);
      img.src = source;
    } else if (source instanceof HTMLVideoElement) {
      processCanvas(source.videoWidth || 640, source.videoHeight || 480, (ctx, w, h) => ctx.drawImage(source, 0, 0, w, h));
    }
  });
};

export const BbmRefillModal: React.FC<BbmRefillModalProps> = ({
  userEmail,
  managerEmail,
  defaultSiteId = '',
  sites = [],
  userProfile,
  onSubmit,
  onClose,
  requests = []
}) => {
  const isMobileUser = userProfile?.mobile === true ||
    String(userProfile?.mobile).trim().toUpperCase() === 'TRUE' ||
    String(userProfile?.mobile).trim().toUpperCase() === 'YA' ||
    String(userProfile?.mobile).trim() === '1';

  // Helper to format Date to local YYYY-MM-DD (WIB / Local timezone, immune to UTC day-shift)
  const getLocalDateString = (d: Date = new Date()) => {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  // System date calculation (immune to UTC offset issues)
  const tanggal = getLocalDateString(new Date());

  // Helper to format date string "2026-07-22" -> "22 Jul 2026"
  const formatDateDisplay = (dateStr: string) => {
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      const year = parts[0];
      const monthIdx = parseInt(parts[1], 10) - 1;
      const day = parseInt(parts[2], 10);
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
      return `${day} ${months[monthIdx] || ''} ${year}`;
    }
    const d = new Date(dateStr + 'T00:00:00');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    const day = d.getDate();
    const month = months[d.getMonth()];
    const year = d.getFullYear();
    return `${day} ${month} ${year}`;
  };

  const formattedSystemDate = formatDateDisplay(tanggal);

  const [siteId, setSiteId] = useState('');
  const [nominal, setNominal] = useState<string>('');
  const [keterangan, setKeterangan] = useState('');
  const [photoDataUrl, setPhotoDataUrl] = useState<string | null>(null);
  // Higher-res OCR image kept in memory only (not saved to localStorage draft) for sharper AI reading
  const ocrImageRef = useRef<string | null>(null);

  // Non-blocking AI Auto-Fill state (helper only — never locks or blocks manual editing/submission)
  const [isScanningAi, setIsScanningAi] = useState(false);
  const [aiScanNotice, setAiScanNotice] = useState<{
    tone: 'success' | 'info' | 'warning';
    message: string;
  } | null>(null);
  const [aiFilledFields, setAiFilledFields] = useState<{ nominal: boolean; keterangan: boolean }>({
    nominal: false,
    keterangan: false
  });
  const [aiReceiptDateMismatch, setAiReceiptDateMismatch] = useState<string | null>(null);
  const [aiDetectedMeta, setAiDetectedMeta] = useState<{
    nominal?: number | null;
    tanggalNota?: string;
    platNomor?: string;
    jenisBbm?: string;
  } | null>(null);

  // Track manual edits made after photo capture so AI never overwrites user-typed values
  const userEditedNominalRef = useRef(false);
  const userEditedKeteranganRef = useRef(false);
  const scanAbortRef = useRef<AbortController | null>(null);
  const scanTokenRef = useRef(0);

  // Compression & step status
  const [isCompressing, setIsCompressing] = useState(false);
  const [submitStep, setSubmitStep] = useState<string>('');

  // Draft persistence in local device storage
  const draftStorageKey = `bbm_refill_draft_${userEmail || 'user'}`;
  const [hasDraftRestored, setHasDraftRestored] = useState(false);

  // Restore draft on mount if available
  useEffect(() => {
    try {
      const rawDraft = localStorage.getItem(draftStorageKey);
      if (rawDraft) {
        const draft = JSON.parse(rawDraft);
        let restored = false;
        if (draft.siteId && !siteId) {
          setSiteId(draft.siteId);
          restored = true;
        }
        if (draft.nominal && !nominal) {
          setNominal(draft.nominal);
          restored = true;
        }
        if (draft.keterangan && !keterangan) {
          setKeterangan(draft.keterangan);
          restored = true;
        }
        if (draft.photoDataUrl && !photoDataUrl) {
          setPhotoDataUrl(draft.photoDataUrl);
          restored = true;
        }
        if (restored) {
          setHasDraftRestored(true);
        }
      }
    } catch (e) {
      console.warn('Gagal membaca draf BBM:', e);
    }
  }, []);

  // Auto-save draft on user input changes
  useEffect(() => {
    if (siteId || nominal || keterangan || photoDataUrl) {
      try {
        localStorage.setItem(
          draftStorageKey,
          JSON.stringify({
            siteId,
            nominal,
            keterangan,
            photoDataUrl,
            updatedAt: Date.now()
          })
        );
      } catch (e) {
        // Ignore quota/private mode restrictions
      }
    }
  }, [siteId, nominal, keterangan, photoDataUrl, draftStorageKey]);

  const cancelOngoingAiScan = () => {
    scanTokenRef.current += 1;
    if (scanAbortRef.current) {
      scanAbortRef.current.abort();
      scanAbortRef.current = null;
    }
    setIsScanningAi(false);
  };

  const resetAiScanFeedback = () => {
    setAiScanNotice(null);
    setAiFilledFields({ nominal: false, keterangan: false });
    setAiReceiptDateMismatch(null);
    setAiDetectedMeta(null);
  };

  // Clear draft helper
  const handleClearDraft = () => {
    cancelOngoingAiScan();
    resetAiScanFeedback();
    ocrImageRef.current = null;
    userEditedNominalRef.current = false;
    userEditedKeteranganRef.current = false;
    try {
      localStorage.removeItem(draftStorageKey);
    } catch {}
    setSiteId('');
    setNominal('');
    setKeterangan('');
    setPhotoDataUrl(null);
    setHasDraftRestored(false);
  };

  // Camera state
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraError, setCameraError] = useState<string | null>(null);
  
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Parse Site ID and match database (samakan dengan BudgetRequestForm)
  const siteIdRegex = /[A-Za-z]{3}\d{3}/g;
  const regexMatches = siteId.match(siteIdRegex) || [];
  const splitTokens = siteId
    .split(/[,;\s]+/)
    .map(s => s.trim().toUpperCase())
    .filter(Boolean);

  const combinedTokens = Array.from(new Set([...regexMatches.map(m => m.toUpperCase()), ...splitTokens]));
  const parsedIds = combinedTokens.length > 0 ? combinedTokens : (siteId.trim() ? [siteId.trim().toUpperCase()] : []);
  const isMultiple = parsedIds.length > 1;

  const siteResults = parsedIds.map(id => {
    const found = sites.find(s => s.siteId.toUpperCase().trim() === id);
    if (found) {
      return { id, found: true, siteName: found.siteName, coordinates: found.coordinates };
    }
    if (id === 'DUREN-SAWIT') {
      return { id, found: true, siteName: 'Depot / Pos Utama', coordinates: null };
    }
    return { id, found: false, siteName: null, coordinates: null };
  });

  const someFound = siteResults.some(r => r.found);

  // Start Live Camera
  const startCamera = async () => {
    setCameraError(null);
    try {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(track => track.stop());
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: facingMode }
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        videoRef.current.play();
      }
      setIsCameraActive(true);
    } catch (err: any) {
      console.warn('Camera access error:', err);
      setCameraError('Akses kamera langsung tidak tersedia. Mengalihkan ke Kamera Bawaan HP...');
      setIsCameraActive(false);
      // Fallback directly to native camera input
      fileInputRef.current?.click();
    }
  };

  // Stop Camera
  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    setIsCameraActive(false);
  };

  useEffect(() => {
    return () => {
      stopCamera();
      cancelOngoingAiScan();
    };
  }, []);

  // Trigger non-blocking AI auto-fill for Nominal, Plat Nomor, and Receipt Date check (Opsi B)
  const runAiReceiptAutoFill = async (
    imageForOcr: string,
    opts?: { allowOverwriteExisting?: boolean }
  ) => {
    cancelOngoingAiScan();
    resetAiScanFeedback();

    if (!imageForOcr) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setAiScanNotice({
        tone: 'info',
        message: 'Mode offline — pengisian otomatis AI dilewati. Silakan isi Nominal & Plat Nomor secara manual.'
      });
      return;
    }

    const token = scanTokenRef.current;
    const controller = new AbortController();
    scanAbortRef.current = controller;

    if (opts?.allowOverwriteExisting) {
      userEditedNominalRef.current = false;
      userEditedKeteranganRef.current = false;
    }

    setIsScanningAi(true);
    try {
      const res = await scanBbmReceiptForAutoFill(
        {
          imageBase64: imageForOcr,
          tanggalSystem: tanggal
        },
        { timeoutMs: 24000, signal: controller.signal }
      );

      if (token !== scanTokenRef.current) return;

      if (!res.success || !res.extracted) {
        if (res.aborted) return;
        setAiScanNotice({
          tone: 'info',
          message: res.offline
            ? 'Mode offline — pengisian otomatis AI dilewati. Silakan isi Nominal & Plat Nomor secara manual.'
            : `${res.reason || 'AI belum dapat membaca struk.'} Anda tetap dapat mengisi manual.`
        });
        return;
      }

      const ext = res.extracted;
      setAiDetectedMeta({
        nominal: ext.nominalNota,
        tanggalNota: ext.tanggalNota,
        platNomor: ext.platNomorNota,
        jenisBbm: ext.jenisBbm
      });

      // Opsi B: Tanggal transaksi tetap mengikuti hari ini, beri peringatan jika tanggal nota berbeda
      if (ext.tanggalNota && ext.tanggalNota !== tanggal) {
        setAiReceiptDateMismatch(ext.tanggalNota);
      } else {
        setAiReceiptDateMismatch(null);
      }

      const filledLabels: string[] = [];
      const missingLabels: string[] = [];
      let nextNominalAi = false;
      let nextKetAi = false;

      if (ext.nominalNota && ext.nominalNota > 0) {
        if (!userEditedNominalRef.current) {
          setNominal(String(ext.nominalNota));
          nextNominalAi = true;
          filledLabels.push(`Nominal (Rp ${ext.nominalNota.toLocaleString('id-ID')})`);
        } else {
          filledLabels.push(`Nominal terbaca Rp ${ext.nominalNota.toLocaleString('id-ID')} (isian manual dipertahankan)`);
        }
      } else {
        missingLabels.push('Nominal');
      }

      if (ext.platNomorNota) {
        if (!userEditedKeteranganRef.current) {
          setKeterangan(ext.platNomorNota);
          nextKetAi = true;
          filledLabels.push(`Plat Nomor (${ext.platNomorNota})`);
        } else {
          filledLabels.push(`Plat terbaca ${ext.platNomorNota} (isian manual dipertahankan)`);
        }
      } else {
        missingLabels.push('Plat Nomor');
      }

      setAiFilledFields({ nominal: nextNominalAi, keterangan: nextKetAi });

      if (ext.isNonStandardHandwritten) {
        setAiScanNotice({
          tone: 'warning',
          message:
            filledLabels.length > 0
              ? `Nota tulis tangan/non-standar. ${filledLabels.join(' & ')} terisi — silakan periksa kembali atau ubah manual.`
              : 'Nota terdeteksi non-standar/tulis tangan. Silakan isi Nominal & Plat Nomor secara manual.'
        });
      } else if (filledLabels.length > 0 && missingLabels.length === 0) {
        setAiScanNotice({
          tone: 'success',
          message: `Diisi otomatis oleh AI: ${filledLabels.join(' & ')}. Silakan periksa atau ubah bila perlu.`
        });
      } else if (filledLabels.length > 0) {
        setAiScanNotice({
          tone: 'success',
          message: `AI mengisi ${filledLabels.join(' & ')}. ${missingLabels.join(' & ')} tidak tercetak/tidak terbaca di nota — silakan isi manual.`
        });
      } else {
        setAiScanNotice({
          tone: 'info',
          message: 'Struk kurang jelas terbaca oleh AI. Silakan isi Nominal & Plat Nomor secara manual.'
        });
      }
    } catch {
      if (token !== scanTokenRef.current) return;
      setAiScanNotice({
        tone: 'info',
        message: 'Pengisian otomatis AI tidak tersedia saat ini. Silakan isi secara manual.'
      });
    } finally {
      if (token === scanTokenRef.current) {
        setIsScanningAi(false);
        scanAbortRef.current = null;
      }
    }
  };

  // Capture Photo from Video Stream with compression + automatic AI Auto-Fill
  const capturePhoto = async () => {
    if (!videoRef.current) return;
    setIsCompressing(true);
    try {
      const videoEl = videoRef.current;
      const [saveDataUrl, ocrDataUrl] = await Promise.all([
        compressImageDataUrl(videoEl, 0.72, 1024),
        compressImageDataUrl(videoEl, 0.86, 1600)
      ]);
      setPhotoDataUrl(saveDataUrl);
      ocrImageRef.current = ocrDataUrl || saveDataUrl;
      userEditedNominalRef.current = Boolean(nominal.trim()) && !aiFilledFields.nominal;
      userEditedKeteranganRef.current = Boolean(keterangan.trim()) && !aiFilledFields.keterangan;
      void runAiReceiptAutoFill(ocrDataUrl || saveDataUrl);
    } catch (e) {
      console.warn('Gagal kompresi foto:', e);
    } finally {
      setIsCompressing(false);
      stopCamera();
    }
  };

  // Handle camera/file input fallback with optimized auto-compression (~100-180KB) + automatic AI Auto-Fill
  const handleFileCapture = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setIsCompressing(true);
      const reader = new FileReader();
      reader.onloadend = async () => {
        if (typeof reader.result === 'string') {
          const rawDataUrl = reader.result;
          try {
            const [compressedUrl, ocrUrl] = await Promise.all([
              compressImageDataUrl(rawDataUrl, 0.72, 1024),
              compressImageDataUrl(rawDataUrl, 0.86, 1600)
            ]);
            setPhotoDataUrl(compressedUrl);
            ocrImageRef.current = ocrUrl || compressedUrl;
            userEditedNominalRef.current = Boolean(nominal.trim()) && !aiFilledFields.nominal;
            userEditedKeteranganRef.current = Boolean(keterangan.trim()) && !aiFilledFields.keterangan;
            void runAiReceiptAutoFill(ocrUrl || compressedUrl);
          } catch {
            setPhotoDataUrl(rawDataUrl);
            ocrImageRef.current = rawDataUrl;
            userEditedNominalRef.current = Boolean(nominal.trim()) && !aiFilledFields.nominal;
            userEditedKeteranganRef.current = Boolean(keterangan.trim()) && !aiFilledFields.keterangan;
            void runAiReceiptAutoFill(rawDataUrl);
          } finally {
            setIsCompressing(false);
          }
        } else {
          setIsCompressing(false);
        }
      };
      reader.onerror = () => setIsCompressing(false);
      reader.readAsDataURL(file);
    }
  };

  // Switch camera
  const toggleFacingMode = () => {
    setFacingMode(prev => (prev === 'environment' ? 'user' : 'environment'));
    if (isCameraActive) {
      stopCamera();
      setTimeout(() => startCamera(), 200);
    }
  };

  // Generate collision-resistant unique BBMDS UID
  const generateBbmUid = () => {
    return generateUniqueUID('BBMDS', tanggal, requests);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const amount = parseNumericValue(nominal);
    if (amount <= 0) {
      setError('Nominal pengisian BBM harus lebih besar dari Rp 0.');
      return;
    }

    if (!siteId.trim()) {
      setError('Site ID / Lokasi wajib diisi.');
      return;
    }

    if (!keterangan.trim()) {
      setError('Keterangan pengisian BBM wajib diisi.');
      return;
    }

    if (!photoDataUrl) {
      setError('Foto Nota BBM wajib diambil menggunakan kamera!');
      return;
    }

    cancelOngoingAiScan();
    setIsSubmitting(true);
    setSubmitStep('Menyiapkan transaksi BBM...');
    try {
      // Re-evaluate system date & timestamp at the exact moment of submission (ensures consistency across midnight)
      const submitDate = new Date();
      const currentTanggal = getLocalDateString(submitDate);
      const nowTimestamp = formatTimestamp(submitDate);
      const nowIso = submitDate.toISOString();
      const uid = generateUniqueUID('BBMDS', currentTanggal, requests);

      // 1. BudgetRequest (Pengajuan) -> Closed status directly
      const req: BudgetRequest = {
        id: uid,
        userEmail,
        managerEmail: managerEmail || userEmail,
        tanggalPemakaian: currentTanggal,
        siteId: siteId.trim().toUpperCase(),
        jumlahPengajuan: amount,
        keterangan: keterangan.trim(),
        status: RequestStatus.CLOSED,
        managerActionAmount: amount,
        managerComment: 'Otomatis disetujui & closed oleh sistem BBM Duren Sawit.',
        adminActionAmount: 0,
        createdAt: nowIso,
        timestamp: nowTimestamp
      };

      // 2. UsageReportItem (Laporan) -> ItemID prefix "BBMDS" bersesuaian dengan UID
      const reportItem: UsageReportItem = {
        id: `${uid}-1`,
        requestId: uid,
        tanggalPenggunaan: currentTanggal,
        nominal: amount,
        keterangan: keterangan.trim(),
        buktiUrl: photoDataUrl,
        buktiFileId: `BBM_NOTA_${Date.now()}`,
        statusManager: ItemStatus.APPROVED,
        managerComment: 'Otomatis terverifikasi sistem BBM Duren Sawit',
        statusAdmin: ItemStatus.APPROVED,
        adminComment: 'Otomatis terverifikasi sistem BBM Duren Sawit',
        updatedAt: nowIso,
        timestamp: nowTimestamp
      };

      await onSubmit(req, reportItem, (step) => setSubmitStep(step));
      setSubmitStep('Transaksi berhasil!');

      // Clear draft on successful submission
      try {
        localStorage.removeItem(draftStorageKey);
      } catch {}

      alert('Penyimpanan transaksi BBM Duren Sawit berhasil!');
      onClose();
    } catch (err: any) {
      const errStr = (err?.message || '').toLowerCase();
      const isOfflineErr = !navigator.onLine || errStr.includes('offline') || errStr.includes('fetch') || errStr.includes('network') || errStr.includes('gagal menyimpan transaksi');

      if (isOfflineErr) {
        try {
          setSubmitStep('Menyimpan laporan BBM ke IndexedDB HP...');
          const submitDate = new Date();
          const currentTanggal = getLocalDateString(submitDate);
          const nowTimestamp = formatTimestamp(submitDate);
          const nowIso = submitDate.toISOString();
          const uid = generateUniqueUID('BBMDS', currentTanggal, requests);
          const req: BudgetRequest = {
            id: uid,
            userEmail,
            managerEmail: managerEmail || userEmail,
            tanggalPemakaian: currentTanggal,
            siteId: siteId.trim().toUpperCase(),
            jumlahPengajuan: amount,
            keterangan: keterangan.trim(),
            status: RequestStatus.CLOSED,
            managerActionAmount: amount,
            managerComment: 'Otomatis disetujui & closed oleh sistem BBM Duren Sawit.',
            adminActionAmount: 0,
            createdAt: nowIso,
            timestamp: nowTimestamp
          };
          const reportItem: UsageReportItem = {
            id: `${uid}-1`,
            requestId: uid,
            tanggalPenggunaan: currentTanggal,
            nominal: amount,
            keterangan: keterangan.trim(),
            buktiUrl: photoDataUrl || '',
            buktiFileId: `BBM_NOTA_${Date.now()}`,
            statusManager: ItemStatus.APPROVED,
            managerComment: 'Otomatis terverifikasi sistem BBM Duren Sawit',
            statusAdmin: ItemStatus.APPROVED,
            adminComment: 'Otomatis terverifikasi sistem BBM Duren Sawit',
            updatedAt: nowIso,
            timestamp: nowTimestamp
          };

          await saveOfflineBbmRefill(
            {
              userEmail,
              managerEmail: managerEmail || userEmail,
              tanggal: currentTanggal,
              siteId: siteId.trim().toUpperCase(),
              siteName: someFound ? (siteResults.find(r => r.found)?.siteName || 'Depot / Pos Utama') : 'BBM DUREN SAWIT',
              nominal: amount,
              keterangan: keterangan.trim(),
              reqPayload: req,
              reportItemPayload: reportItem
            },
            photoDataUrl || ''
          );

          try {
            localStorage.removeItem(draftStorageKey);
          } catch {}

          alert('Pengisian BBM Duren Sawit berhasil disimpan secara OFFLINE pada perangkat HP. Laporan Belum Disinkronkan dan akan terkirim otomatis saat jaringan kembali terhubung.');
          onClose();
          return;
        } catch (offErr) {
          console.error('Gagal menyimpan BBM offline ke IndexedDB:', offErr);
        }
      }

      const errorMsg = err.message || 'Gagal menyimpan transaksi BBM Duren Sawit.';
      setError(errorMsg);
      alert(`Penyimpanan transaksi BBM Duren Sawit gagal: ${errorMsg}`);
    } finally {
      setIsSubmitting(false);
      setSubmitStep('');
    }
  };

  return createPortal(
    <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-md z-[200000] flex items-center justify-center p-4 overflow-y-auto animate-fade-in">
      <div className="bg-white rounded-3xl max-w-lg w-full p-6 shadow-2xl border border-slate-100 my-auto animate-in fade-in zoom-in-95 duration-150">
        
        {/* Header */}
        <div className="flex items-center justify-between pb-4 border-b border-slate-100">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-amber-500 to-orange-500 text-white flex items-center justify-center shadow-md shadow-amber-200">
              <Fuel className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-display font-bold text-slate-800 text-base">
                Pengisian BBM
              </h2>
              <p className="text-[11px] text-slate-400 font-medium">
                Duren Sawit
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 flex items-center justify-center transition-all"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Draft Restored Info Banner */}
        {hasDraftRestored && (
          <div className="mt-3 p-2.5 bg-amber-50 border border-amber-200 rounded-2xl flex items-center justify-between text-xs text-amber-900">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-amber-600 shrink-0" />
              <span>Draf pengisian sebelumnya dipulihkan otomatis.</span>
            </div>
            <button
              type="button"
              onClick={handleClearDraft}
              className="text-[10px] font-bold text-amber-700 hover:text-amber-900 underline ml-2 cursor-pointer"
            >
              Reset Form
            </button>
          </div>
        )}

        {/* Error Notification with Retry Action */}
        {error && (
          <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-2xl text-xs text-red-700 font-medium">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="font-bold text-red-800">Gagal Mengirim</p>
                <p className="text-[11px] text-red-600 mt-0.5">{error}</p>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="mt-2 px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1.5 shadow-xs transition-all cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${isSubmitting ? 'animate-spin' : ''}`} />
                  <span>Coba Kirim Ulang Transaksi</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          
          {/* Display Tanggal Pengisian (Opsi B: Tetap sesuai tanggal sistem hari ini + peringatan jika tanggal nota berbeda) */}
          <div className="space-y-2">
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-2xl flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Calendar className="w-4 h-4 text-indigo-600 shrink-0" />
                <span className="text-xs font-bold text-slate-800">
                  Tanggal Pengisian : <span className="text-indigo-600">{formattedSystemDate}</span>
                </span>
              </div>
              {aiDetectedMeta?.tanggalNota && aiDetectedMeta.tanggalNota === tanggal && (
                <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex items-center gap-1 shrink-0">
                  <CheckCircle2 className="w-3 h-3" /> Nota Sesuai
                </span>
              )}
            </div>

            {aiReceiptDateMismatch && (
              <div className="p-3 bg-amber-50 border border-amber-300 rounded-2xl flex items-start gap-2.5 text-xs text-amber-900">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <p className="font-bold text-amber-950">
                    Tanggal pada nota berbeda dari hari ini
                  </p>
                  <p className="text-[11px] text-amber-800 leading-relaxed">
                    Tanggal nota terbaca <strong>{formatDateDisplay(aiReceiptDateMismatch)}</strong>, sedangkan tanggal pengisian tetap tercatat <strong>{formattedSystemDate}</strong>. Harap pastikan foto nota yang diambil sudah benar.
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Step 1: Photo Nota BBM (Dipindahkan ke atas agar langsung memicu Auto-Fill AI) */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5">
                <Camera className="w-3.5 h-3.5 text-amber-600" />
                <span>Photo Nota BBM</span>
                <span className="text-[10px] font-semibold text-indigo-600 bg-indigo-50 border border-indigo-100 px-1.5 py-0.5 rounded-md inline-flex items-center gap-1">
                  <Sparkles className="w-2.5 h-2.5" /> Auto-Fill AI
                </span>
              </span>
              {photoDataUrl ? (
                <span className="text-[10px] font-bold text-emerald-600 flex items-center gap-1 shrink-0">
                  <CheckCircle2 className="w-3 h-3" /> Foto Siap
                </span>
              ) : null}
            </label>

            {/* Compressing indicator */}
            {isCompressing && (
              <div className="mb-2 p-3 bg-amber-50 border border-amber-200 rounded-2xl flex items-center gap-2.5 text-xs text-amber-900 animate-pulse">
                <RefreshCw className="w-4 h-4 text-amber-600 animate-spin shrink-0" />
                <span>Mengompresi dan mengoptimalkan ukuran foto nota...</span>
              </div>
            )}

            {/* Photo Captured Preview */}
            {photoDataUrl ? (
              <div className="space-y-2">
                <div className="relative rounded-2xl overflow-hidden border border-slate-200 bg-slate-900">
                  <img
                    src={photoDataUrl}
                    alt="Nota BBM"
                    className="w-full h-44 object-cover"
                  />
                  <div className="absolute top-2 right-2 flex items-center gap-1.5">
                    {!isScanningAi && (
                      <button
                        type="button"
                        onClick={() => {
                          void runAiReceiptAutoFill(ocrImageRef.current || photoDataUrl, {
                            allowOverwriteExisting: true
                          });
                        }}
                        className="px-2.5 py-1.5 bg-indigo-600/95 hover:bg-indigo-700 text-white font-bold text-[11px] rounded-xl shadow-md transition-all flex items-center gap-1 cursor-pointer"
                        title="Baca ulang nominal, tanggal & plat nomor dari foto nota dengan AI"
                      >
                        <Sparkles className="w-3 h-3" />
                        <span>Baca AI</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        cancelOngoingAiScan();
                        resetAiScanFeedback();
                        ocrImageRef.current = null;
                        setPhotoDataUrl(null);
                        if (fileInputRef.current) fileInputRef.current.value = '';
                        if (galleryInputRef.current) galleryInputRef.current.value = '';
                      }}
                      className="px-2.5 py-1.5 bg-white/95 hover:bg-white text-slate-800 font-bold text-[11px] rounded-xl shadow-md transition-all flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3 text-amber-600" />
                      <span>Foto Ulang</span>
                    </button>
                  </div>
                </div>

                {/* Non-blocking AI scanning status */}
                {isScanningAi && (
                  <div className="p-2.5 bg-indigo-50 border border-indigo-200 rounded-2xl flex items-center justify-between gap-2 text-xs text-indigo-900">
                    <div className="flex items-center gap-2 min-w-0">
                      <RefreshCw className="w-3.5 h-3.5 text-indigo-600 animate-spin shrink-0" />
                      <span className="text-[11px] font-semibold">
                        AI sedang membaca nominal, tanggal & plat nomor... (Anda tetap bisa mengetik manual)
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        cancelOngoingAiScan();
                        setAiScanNotice({
                          tone: 'info',
                          message: 'Pembacaan AI dilewati. Silakan isi data secara manual.'
                        });
                      }}
                      className="text-[10px] font-bold text-indigo-700 hover:text-indigo-950 underline shrink-0 cursor-pointer"
                    >
                      Lewati
                    </button>
                  </div>
                )}

                {!isScanningAi && aiScanNotice && (
                  <div
                    className={`p-2.5 rounded-2xl border flex items-start gap-2 text-[11px] leading-relaxed ${
                      aiScanNotice.tone === 'success'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                        : aiScanNotice.tone === 'warning'
                          ? 'bg-amber-50 border-amber-200 text-amber-900'
                          : 'bg-slate-50 border-slate-200 text-slate-700'
                    }`}
                  >
                    {aiScanNotice.tone === 'success' ? (
                      <Sparkles className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                    ) : aiScanNotice.tone === 'warning' ? (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
                    )}
                    <span>{aiScanNotice.message}</span>
                  </div>
                )}
              </div>
            ) : isMobileUser ? (
              /* Wajib Mobile User - Only Native Camera allowed */
              <div>
                <label className="w-full border-2 border-dashed border-amber-300/80 hover:border-amber-500 bg-amber-50/50 hover:bg-amber-50/90 rounded-2xl p-4 text-center cursor-pointer transition-all active:scale-[0.99] group flex flex-col items-center justify-center block">
                  <div className="w-11 h-11 rounded-2xl bg-amber-100 text-amber-700 mx-auto flex items-center justify-center mb-1.5 shadow-xs group-hover:scale-105 group-hover:bg-amber-500 group-hover:text-white transition-all">
                    <Camera className="w-5 h-5" />
                  </div>
                  <p className="text-xs font-bold text-slate-800 group-hover:text-amber-900 transition-colors">
                    Foto Nota BBM (Isi Otomatis AI)
                  </p>
                  <p className="text-[10px] text-amber-700/80 mt-0.5 font-medium">
                    Nominal & plat nomor terisi otomatis, tetap bisa diedit manual
                  </p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handleFileCapture}
                    className="hidden"
                  />
                </label>
              </div>
            ) : (
              /* Non-Wajib Mobile User - Option for Native Camera or Gallery Upload */
              <div className="grid grid-cols-2 gap-2.5">
                <label className="p-3.5 bg-amber-50/80 hover:bg-amber-100/80 text-amber-800 border border-amber-200/80 rounded-2xl text-center flex flex-col items-center justify-center gap-1 transition-all text-xs font-bold cursor-pointer active:scale-[0.99] group">
                  <Camera className="w-5 h-5 text-amber-600 mb-0.5 group-hover:scale-110 transition-transform" />
                  <span>Kamera Bawaan HP</span>
                  <span className="text-[9px] font-normal text-amber-700/80">Foto + Auto-Fill AI</span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handleFileCapture}
                    className="hidden"
                  />
                </label>

                <label className="p-3.5 bg-slate-50 hover:bg-indigo-50 hover:text-indigo-600 border border-slate-200 hover:border-indigo-200 rounded-2xl text-center flex flex-col items-center justify-center gap-1 transition-all text-xs font-bold text-slate-600 cursor-pointer active:scale-[0.99] group">
                  <UploadCloud className="w-5 h-5 text-indigo-500 mb-0.5 group-hover:scale-110 transition-transform" />
                  <span>Upload Galeri</span>
                  <span className="text-[9px] font-normal text-slate-400">Pilih + Auto-Fill AI</span>
                  <input
                    ref={galleryInputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleFileCapture}
                    className="hidden"
                  />
                </label>
              </div>
            )}
          </div>

          {/* Nominal */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5">
                <Coins className="w-3.5 h-3.5 text-amber-600" />
                <span>Nominal Pengisian (Rp)</span>
              </span>
              {aiFilledFields.nominal && (
                <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-md inline-flex items-center gap-1">
                  <Sparkles className="w-2.5 h-2.5" /> Diisi AI
                </span>
              )}
            </label>
            <div className="relative">
              <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-400">
                Rp
              </span>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={nominal}
                onChange={(e) => {
                  userEditedNominalRef.current = true;
                  setAiFilledFields(prev => (prev.nominal ? { ...prev, nominal: false } : prev));
                  setNominal(e.target.value.replace(/\D/g, ''));
                }}
                placeholder="0"
                required
                className="w-full pl-10 pr-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 outline-none transition-all"
              />
            </div>
            {nominal && parseNumericValue(nominal) > 0 && (
              <p className="text-[10px] text-indigo-600 font-bold mt-1">
                Total Nominal: Rp {parseNumericValue(nominal).toLocaleString('id-ID')}
              </p>
            )}
          </div>

          {/* Keterangan (Plat Nomor Kendaraan) */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-indigo-600" />
                <span>Keterangan Pengisian BBM</span>
              </span>
              {aiFilledFields.keterangan && (
                <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-md inline-flex items-center gap-1">
                  <Sparkles className="w-2.5 h-2.5" /> Diisi AI
                </span>
              )}
            </label>
            <input
              type="text"
              value={keterangan}
              onChange={(e) => {
                userEditedKeteranganRef.current = true;
                setAiFilledFields(prev => (prev.keterangan ? { ...prev, keterangan: false } : prev));
                setKeterangan(e.target.value);
              }}
              placeholder="Isikan plat nomor kendaraan..."
              required
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-800 focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 outline-none transition-all"
            />
          </div>

          {/* Rencana Site ID / Lokasi (Multi-site ID support) */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Rencana Site ID / Lokasi
            </label>
            <div className="relative">
              <input
                type="text"
                value={siteId}
                onChange={(e) => setSiteId(e.target.value.toUpperCase())}
                placeholder="SITE-A atau JAB001, JAB002..."
                className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none font-bold text-slate-800"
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

          {/* Action Buttons */}
          <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl transition-all"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={isSubmitting || isCompressing || !photoDataUrl}
              className="px-5 py-2.5 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-white font-bold text-xs rounded-xl shadow-md shadow-amber-200/50 disabled:opacity-50 disabled:cursor-not-allowed transition-all flex items-center gap-1.5 cursor-pointer"
            >
              {isSubmitting ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>{submitStep || 'Memproses Transaksi...'}</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Simpan Transaksi BBM</span>
                </>
              )}
            </button>
          </div>

        </form>
      </div>
    </div>,
    document.body
  );
};
