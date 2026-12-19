import React, { useState, useRef, useCallback, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  UserCheck,
  Search,
  Send,
  CheckCircle2,
  AlertTriangle,
  Pause,
  Square,
  Play,
  Loader2,
  ShieldCheck,
  FolderOpen,
  Info,
  RefreshCw,
  LogIn,
  Zap,
  Clock,
  ChevronDown,
  ChevronUp
} from 'lucide-react';
import { useBackHandler } from '../hooks/useBackHandler';
import { requestGoogleAccessTokenClientSide } from '../lib/googleClientAuth';
import {
  TRANSFER_SOURCE_OWNER_EMAIL,
  TRANSFER_TARGET_OWNER_EMAIL,
  TRANSFER_DEFAULT_FOLDER_ID,
  TransferScanResponse,
  scanFolderForOwnershipTransfer,
  proposeOwnershipTransferBatch,
  verifyGoogleDriveTokenEmail,
  discoverTargetAcceptCandidates,
  acceptOwnershipTransferBatch
} from '../lib/driveOwnershipTransfer';

interface AdminTransferOwnershipModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultFolderId?: string;
}

interface LogEntry {
  id: string;
  time: string;
  type: 'info' | 'success' | 'warn' | 'error';
  message: string;
}

const MAX_LOG_ENTRIES = 150;
const DRIVE_ID_REGEX = /^[a-zA-Z0-9_-]{10,120}$/;
// Stop auto mode 3 minutes before Google OAuth popup access token expires (~1 hour)
const TOKEN_SAFETY_BUFFER_SEC = 180;
const SESSION_LIMIT_OPTIONS = [
  { value: 1000, label: '1.000 file (~15–20 mnt)' },
  { value: 2000, label: '2.000 file (~30–40 mnt — Aman)' },
  { value: 2500, label: '2.500 file (~40–50 mnt)' },
  { value: 3000, label: '3.000 file (~45–60 mnt — Maks.)' }
];

function formatTimeNow(): string {
  return new Date().toLocaleTimeString('id-ID', { hour12: false });
}

function formatDurationMMSS(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const AdminTransferOwnershipModal: React.FC<AdminTransferOwnershipModalProps> = ({
  isOpen,
  onClose,
  defaultFolderId = TRANSFER_DEFAULT_FOLDER_ID
}) => {
  const [folderId, setFolderId] = useState(defaultFolderId || TRANSFER_DEFAULT_FOLDER_ID);
  const [includeSpreadsheets, setIncludeSpreadsheets] = useState(true);
  const [batchSize, setBatchSize] = useState<number>(20);
  const [sessionLimit, setSessionLimit] = useState<number>(2000);
  const [showManualControls, setShowManualControls] = useState(false);

  // Scan state
  const [isScanning, setIsScanning] = useState(false);
  const [scanResult, setScanResult] = useState<TransferScanResponse | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  // Target account browser GIS token (kept strictly in memory, never saved to localStorage)
  const targetTokenRef = useRef<string | null>(null);
  const targetTokenExpiresAtRef = useRef<number | null>(null);
  const [targetEmailVerified, setTargetEmailVerified] = useState<string | null>(null);
  const [tokenRemainingSec, setTokenRemainingSec] = useState<number | null>(null);
  const [isLoggingInTarget, setIsLoggingInTarget] = useState(false);

  // Auto 1-Click Mode (Stage 1 + Stage 2 pipelined per batch)
  const [isAutoRunning, setIsAutoRunning] = useState(false);
  const [autoPaused, setAutoPaused] = useState(false);
  const [autoCursor, setAutoCursor] = useState(0);
  const [autoSessionTarget, setAutoSessionTarget] = useState(0);
  const [autoCurrentPhase, setAutoCurrentPhase] = useState<'IDLE' | 'PROPOSE' | 'ACCEPT'>('IDLE');
  const [avgBatchMs, setAvgBatchMs] = useState<number | null>(null);
  const [autoStats, setAutoStats] = useState({
    transferred: 0,
    alreadyOwner: 0,
    skipped: 0,
    failed: 0
  });
  const autoStopRef = useRef(false);
  const autoPauseRef = useRef(false);
  const pendingAcceptRetryRef = useRef<string[]>([]);
  const [pendingRetryCount, setPendingRetryCount] = useState(0);

  // Manual Stage 1: Propose (ops.depotel@gmail.com via server OAuth)
  const [isProposing, setIsProposing] = useState(false);
  const [proposePaused, setProposePaused] = useState(false);
  const [proposeCursor, setProposeCursor] = useState(0);
  const [proposeStats, setProposeStats] = useState({
    proposed: 0,
    alreadyPending: 0,
    alreadyOwner: 0,
    skipped: 0,
    failed: 0
  });
  const proposeStopRef = useRef(false);
  const proposePauseRef = useRef(false);

  // Manual Stage 2: Accept (tjatur.sadono@gmail.com via non-persisted browser GIS token)
  const [isAccepting, setIsAccepting] = useState(false);
  const [acceptPaused, setAcceptPaused] = useState(false);
  const [acceptTotalCandidates, setAcceptTotalCandidates] = useState(0);
  const [acceptCursor, setAcceptCursor] = useState(0);
  const [acceptStats, setAcceptStats] = useState({
    accepted: 0,
    alreadyOwner: 0,
    notPending: 0,
    failed: 0
  });
  const acceptStopRef = useRef(false);
  const acceptPauseRef = useRef(false);

  // Activity Log
  const [logs, setLogs] = useState<LogEntry[]>([]);

  const isAnyRunning = isAutoRunning || isProposing || isAccepting;
  const isBusy = isScanning || isAnyRunning || isLoggingInTarget;

  const pushLog = useCallback((type: LogEntry['type'], message: string) => {
    const entry: LogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: formatTimeNow(),
      type,
      message
    };
    setLogs((prev) => [entry, ...prev].slice(0, MAX_LOG_ENTRIES));
  }, []);

  const clearTargetToken = useCallback(() => {
    targetTokenRef.current = null;
    targetTokenExpiresAtRef.current = null;
    setTargetEmailVerified(null);
    setTokenRemainingSec(null);
  }, []);

  const handleClose = useCallback(() => {
    if (isAnyRunning) {
      autoStopRef.current = true;
      proposeStopRef.current = true;
      acceptStopRef.current = true;
    }
    onClose();
  }, [isAnyRunning, onClose]);

  useBackHandler(isOpen, handleClose, 'admin-transfer-ownership-modal');

  // Update token expiry countdown while logged in
  useEffect(() => {
    if (!isOpen || !targetEmailVerified || !targetTokenExpiresAtRef.current) {
      return;
    }
    const tick = () => {
      if (!targetTokenExpiresAtRef.current) {
        setTokenRemainingSec(null);
        return;
      }
      const rem = Math.max(0, Math.floor((targetTokenExpiresAtRef.current - Date.now()) / 1000));
      setTokenRemainingSec(rem);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [isOpen, targetEmailVerified]);

  // Clear in-memory target token when modal closes so credentials are never held longer than needed
  useEffect(() => {
    if (!isOpen) {
      clearTargetToken();
      autoStopRef.current = true;
      proposeStopRef.current = true;
      acceptStopRef.current = true;
    }
  }, [isOpen, clearTargetToken]);

  const handleScan = async () => {
    const cleanFolderId = folderId.trim();
    if (!DRIVE_ID_REGEX.test(cleanFolderId)) {
      setScanError('Format Folder ID Google Drive tidak valid.');
      return;
    }

    setScanError(null);
    setIsScanning(true);
    setAutoCursor(0);
    setAutoSessionTarget(0);
    setAutoPaused(false);
    setAvgBatchMs(null);
    pendingAcceptRetryRef.current = [];
    setPendingRetryCount(0);
    setAutoStats({
      transferred: 0,
      alreadyOwner: 0,
      skipped: 0,
      failed: 0
    });
    setProposeCursor(0);
    setProposePaused(false);
    setProposeStats({
      proposed: 0,
      alreadyPending: 0,
      alreadyOwner: 0,
      skipped: 0,
      failed: 0
    });

    try {
      const data = await scanFolderForOwnershipTransfer({
        folderId: cleanFolderId,
        sourceOwnerEmail: TRANSFER_SOURCE_OWNER_EMAIL,
        targetOwnerEmail: TRANSFER_TARGET_OWNER_EMAIL,
        includeSpreadsheets
      });
      setScanResult(data);
      pushLog(
        'success',
        `Scan selesai di "${data.folderName}": ${data.counts.ownedBySource.toLocaleString('id-ID')} file milik ${TRANSFER_SOURCE_OWNER_EMAIL}, ${data.counts.alreadyOwnedByTarget.toLocaleString('id-ID')} sudah milik ${TRANSFER_TARGET_OWNER_EMAIL}, ${data.counts.otherOwner.toLocaleString('id-ID')} akun lain.`
      );
      if (data.activeAccountEmail && data.activeAccountEmail !== TRANSFER_SOURCE_OWNER_EMAIL) {
        pushLog(
          'warn',
          `Akun Google server aktif saat ini adalah ${data.activeAccountEmail}. Tahap 1 membutuhkan akun ${TRANSFER_SOURCE_OWNER_EMAIL}.`
        );
      }
    } catch (err: any) {
      const msg = err?.message || 'Gagal memindai folder Google Drive.';
      setScanError(msg);
      pushLog('error', msg);
    } finally {
      setIsScanning(false);
    }
  };

  const handleLoginTargetAccount = async () => {
    setIsLoggingInTarget(true);
    try {
      // persistSession: false keeps ops.depotel@gmail.com's saved browser OAuth session untouched
      const auth = await requestGoogleAccessTokenClientSide(TRANSFER_TARGET_OWNER_EMAIL, {
        persistSession: false
      });

      const verifiedEmail = await verifyGoogleDriveTokenEmail(auth.accessToken);
      if (!verifiedEmail) {
        clearTargetToken();
        pushLog('error', 'Gagal memverifikasi email akun Google tujuan dari token.');
        return;
      }

      if (verifiedEmail !== TRANSFER_TARGET_OWNER_EMAIL) {
        clearTargetToken();
        pushLog(
          'error',
          `Akun yang dipilih adalah ${verifiedEmail}. Harap login menggunakan ${TRANSFER_TARGET_OWNER_EMAIL}.`
        );
        return;
      }

      const ttlSec = auth.expiresIn && auth.expiresIn > 60 ? auth.expiresIn : 3600;
      targetTokenRef.current = auth.accessToken;
      targetTokenExpiresAtRef.current = Date.now() + ttlSec * 1000;
      setTokenRemainingSec(ttlSec);
      setTargetEmailVerified(verifiedEmail);
      pushLog(
        'success',
        `Login sementara terverifikasi sebagai ${verifiedEmail} (berlaku ~${Math.floor(ttlSec / 60)} menit, sesi utama aplikasi tidak berubah).`
      );
    } catch (err: any) {
      pushLog('error', err?.message || 'Login akun tujuan dibatalkan.');
    } finally {
      setIsLoggingInTarget(false);
    }
  };

  const isTokenNearExpiry = (): boolean => {
    if (!targetTokenExpiresAtRef.current) return true;
    const remSec = (targetTokenExpiresAtRef.current - Date.now()) / 1000;
    return remSec <= TOKEN_SAFETY_BUFFER_SEC;
  };

  /**
   * One-click pipelined transfer: for each batch of 20 files, Stage 1 proposes ownership
   * (ops.depotel@gmail.com via server) and Stage 2 immediately accepts those exact files
   * (tjatur.sadono@gmail.com via browser token in memory).
   */
  const handleStartAutoTransfer = async (resume = false) => {
    if (!scanResult || scanResult.sourceFiles.length === 0) {
      pushLog('warn', 'Klik Scan Folder terlebih dahulu dan pastikan ada file milik akun asal.');
      return;
    }

    if (
      scanResult.activeAccountEmail &&
      scanResult.activeAccountEmail !== TRANSFER_SOURCE_OWNER_EMAIL
    ) {
      pushLog(
        'error',
        `Tidak dapat memulai karena akun server aktif (${scanResult.activeAccountEmail}) bukan ${TRANSFER_SOURCE_OWNER_EMAIL}.`
      );
      return;
    }

    if (!targetTokenRef.current || targetEmailVerified !== TRANSFER_TARGET_OWNER_EMAIL) {
      pushLog('warn', `Harap klik Login ${TRANSFER_TARGET_OWNER_EMAIL} terlebih dahulu.`);
      return;
    }

    if (isTokenNearExpiry()) {
      clearTargetToken();
      pushLog(
        'warn',
        `Sisa waktu login ${TRANSFER_TARGET_OWNER_EMAIL} kurang dari 3 menit. Harap klik Login ulang agar sesi baru lebih panjang.`
      );
      return;
    }

    const files = scanResult.sourceFiles;
    const targetCount = Math.min(files.length, sessionLimit);
    let index = resume ? autoCursor : 0;

    if (!resume) {
      setAutoCursor(0);
      setAutoSessionTarget(targetCount);
      setAvgBatchMs(null);
      pendingAcceptRetryRef.current = [];
      setPendingRetryCount(0);
      setAutoStats({
        transferred: 0,
        alreadyOwner: 0,
        skipped: 0,
        failed: 0
      });
    } else if (autoSessionTarget === 0) {
      setAutoSessionTarget(targetCount);
    }

    const effectiveLimit = resume && autoSessionTarget > 0 ? Math.min(files.length, autoSessionTarget) : targetCount;

    autoStopRef.current = false;
    autoPauseRef.current = false;
    setAutoPaused(false);
    setIsAutoRunning(true);

    pushLog(
      'info',
      resume
        ? `Melanjutkan Otomatis (Tahap 1 + 2 per batch ${batchSize}) dari file ke-${index + 1} s.d. ${effectiveLimit.toLocaleString('id-ID')}...`
        : `Memulai Otomatis (Tahap 1 + 2 per batch ${batchSize}): target sesi ${effectiveLimit.toLocaleString('id-ID')} dari ${files.length.toLocaleString('id-ID')} file.`
    );

    let batchDurations: number[] = [];

    try {
      while (index < effectiveLimit || pendingAcceptRetryRef.current.length > 0) {
        if (autoStopRef.current) {
          pushLog('warn', 'Proses otomatis dihentikan oleh admin.');
          break;
        }
        if (autoPauseRef.current) {
          setAutoPaused(true);
          pushLog('warn', `Proses otomatis dijeda (${index}/${effectiveLimit} file diproses).`);
          break;
        }

        // Proactively pause before Google OAuth popup token expires (~3 min safety margin)
        if (isTokenNearExpiry()) {
          clearTargetToken();
          setAutoPaused(true);
          pushLog(
            'warn',
            `Sesi login ${TRANSFER_TARGET_OWNER_EMAIL} hampir berakhir (sisa < 3 menit). Proses dijeda otomatis — klik Login ulang lalu klik Lanjutkan Otomatis.`
          );
          break;
        }

        const batchStartMs = Date.now();
        let toAcceptIds: string[] = [];

        // If previous run paused/expired right after Stage 1, finish accepting those exact IDs first
        if (pendingAcceptRetryRef.current.length > 0) {
          toAcceptIds = [...pendingAcceptRetryRef.current];
        } else {
          setAutoCurrentPhase('PROPOSE');
          const endIdx = Math.min(effectiveLimit, index + batchSize);
          const chunk = files.slice(index, endIdx);
          const fileIds = chunk.map((f) => f.id);

          let proposeResp;
          try {
            proposeResp = await proposeOwnershipTransferBatch({
              fileIds,
              sourceOwnerEmail: TRANSFER_SOURCE_OWNER_EMAIL,
              targetOwnerEmail: TRANSFER_TARGET_OWNER_EMAIL
            });
          } catch (err: any) {
            setAutoPaused(true);
            pushLog('error', `Tahap 1 batch gagal: ${err?.message || 'Koneksi terganggu.'} Proses dijeda.`);
            break;
          }

          let batchAlreadyOwner = 0;
          let batchSkipped = 0;
          let batchFailed = 0;
          const proposedForAccept: string[] = [];

          for (const r of proposeResp.results) {
            if (r.status === 'PROPOSED' || r.status === 'ALREADY_PENDING') {
              proposedForAccept.push(r.fileId);
            } else if (r.status === 'ALREADY_OWNER') {
              batchAlreadyOwner++;
            } else if (r.status === 'SKIPPED_NOT_OWNER') {
              batchSkipped++;
            } else if (r.status === 'FAILED') {
              batchFailed++;
            }
          }

          setAutoStats((prev) => ({
            ...prev,
            alreadyOwner: prev.alreadyOwner + batchAlreadyOwner,
            skipped: prev.skipped + batchSkipped,
            failed: prev.failed + batchFailed
          }));

          // Advance cursor past all non-rate-limited items in Stage 1
          const nonRateLimitedCount = proposeResp.results.filter((r) => r.status !== 'RATE_LIMITED').length;
          index += proposeResp.rateLimited ? Math.max(0, nonRateLimitedCount) : chunk.length;
          setAutoCursor(index);

          // Store Stage 2 queue so nothing is ever orphaned if paused or token expires
          pendingAcceptRetryRef.current = proposedForAccept;
          setPendingRetryCount(proposedForAccept.length);
          toAcceptIds = proposedForAccept;

          if (proposeResp.rateLimited) {
            // Accept whatever already succeeded in Stage 1 only if we still have time, then pause
            if (toAcceptIds.length === 0) {
              setAutoPaused(true);
              pushLog(
                'warn',
                'Google Drive membatasi kecepatan permintaan pada Tahap 1. Proses dijeda otomatis — tunggu beberapa menit lalu klik Lanjutkan Otomatis.'
              );
              break;
            }
          }

          if (autoStopRef.current || autoPauseRef.current) {
            setAutoPaused(autoPauseRef.current);
            pushLog(
              'warn',
              autoStopRef.current
                ? `Dihentikan (${toAcceptIds.length} file menunggu Tahap 2 saat dilanjutkan).`
                : `Dijeda (${toAcceptIds.length} file menunggu Tahap 2 saat dilanjutkan).`
            );
            break;
          }
        }

        // Stage 2: Immediately accept the batch using tjatur.sadono@gmail.com's in-memory token
        if (toAcceptIds.length > 0) {
          setAutoCurrentPhase('ACCEPT');
          const token = targetTokenRef.current;
          if (!token) {
            setAutoPaused(true);
            pushLog('warn', `Token ${TRANSFER_TARGET_OWNER_EMAIL} tidak tersedia. Harap Login ulang.`);
            break;
          }

          const acceptRes = await acceptOwnershipTransferBatch({
            targetToken: token,
            fileIds: toAcceptIds,
            targetOwnerEmail: TRANSFER_TARGET_OWNER_EMAIL,
            concurrency: 3
          });

          const completedSet = new Set<string>();
          let batchTransferred = 0;
          let batchAlreadyOwner = 0;
          let batchFailed = 0;
          let batchNotPending = 0;

          for (const r of acceptRes.results) {
            if (r.status === 'ACCEPTED') {
              batchTransferred++;
              completedSet.add(r.fileId);
            } else if (r.status === 'ALREADY_OWNER') {
              batchAlreadyOwner++;
              completedSet.add(r.fileId);
            } else if (r.status === 'NOT_PENDING') {
              batchNotPending++;
              completedSet.add(r.fileId);
            } else if (r.status === 'FAILED') {
              batchFailed++;
              completedSet.add(r.fileId);
            }
          }

          const leftoverIds = toAcceptIds.filter((id) => !completedSet.has(id));
          pendingAcceptRetryRef.current = leftoverIds;
          setPendingRetryCount(leftoverIds.length);

          setAutoStats((prev) => ({
            ...prev,
            transferred: prev.transferred + batchTransferred,
            alreadyOwner: prev.alreadyOwner + batchAlreadyOwner,
            skipped: prev.skipped + batchNotPending,
            failed: prev.failed + batchFailed
          }));

          if (acceptRes.tokenExpired) {
            clearTargetToken();
            setAutoPaused(true);
            pushLog(
              'warn',
              `Sesi login ${TRANSFER_TARGET_OWNER_EMAIL} kedaluwarsa (HTTP 401). Proses dijeda otomatis (${leftoverIds.length} file antre diterima). Klik Login ulang lalu Lanjutkan Otomatis.`
            );
            break;
          }

          if (acceptRes.rateLimited) {
            setAutoPaused(true);
            pushLog(
              'warn',
              `Batas kecepatan Google Drive tercapai pada Tahap 2. Proses dijeda otomatis (${leftoverIds.length} file antre diterima). Tunggu beberapa menit lalu klik Lanjutkan Otomatis.`
            );
            break;
          }

          pushLog(
            'info',
            `Batch (${index}/${effectiveLimit}): +${batchTransferred} pindah ke ${TRANSFER_TARGET_OWNER_EMAIL}${batchAlreadyOwner ? `, ${batchAlreadyOwner} sudah milik` : ''}${batchNotPending ? `, ${batchNotPending} belum pending` : ''}${batchFailed ? `, ${batchFailed} gagal` : ''}.`
          );
        } else {
          pushLog('info', `Batch (${index}/${effectiveLimit}): tidak ada file baru yang perlu diterima.`);
        }

        const elapsedMs = Date.now() - batchStartMs;
        batchDurations = [...batchDurations.slice(-9), elapsedMs];
        const avgMs = Math.round(batchDurations.reduce((a, b) => a + b, 0) / batchDurations.length);
        setAvgBatchMs(avgMs);

        if (index < effectiveLimit && !autoStopRef.current && !autoPauseRef.current) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }

      if (
        index >= effectiveLimit &&
        pendingAcceptRetryRef.current.length === 0 &&
        !autoStopRef.current &&
        !autoPauseRef.current
      ) {
        const remainingInFolder = Math.max(0, files.length - effectiveLimit);
        pushLog(
          'success',
          remainingInFolder > 0
            ? `Sesi selesai (${effectiveLimit.toLocaleString('id-ID')} file diproses)! Masih ada ~${remainingInFolder.toLocaleString('id-ID')} file lain — klik Scan Folder untuk memulai sesi berikutnya.`
            : `Seluruh ${effectiveLimit.toLocaleString('id-ID')} file berhasil diproses! Klik Scan Folder kembali untuk memverifikasi hasil akhir.`
        );
      }
    } finally {
      setIsAutoRunning(false);
      setAutoCurrentPhase('IDLE');
    }
  };

  // Manual Stage 1
  const handleStartPropose = async (resume = false) => {
    if (!scanResult || scanResult.sourceFiles.length === 0) {
      pushLog('warn', 'Tidak ada file milik akun asal untuk diajukan transfer.');
      return;
    }

    if (
      scanResult.activeAccountEmail &&
      scanResult.activeAccountEmail !== TRANSFER_SOURCE_OWNER_EMAIL
    ) {
      pushLog(
        'error',
        `Tidak dapat menjalankan Tahap 1 karena akun server aktif (${scanResult.activeAccountEmail}) bukan ${TRANSFER_SOURCE_OWNER_EMAIL}.`
      );
      return;
    }

    const files = scanResult.sourceFiles;
    let index = resume ? proposeCursor : 0;

    if (!resume) {
      setProposeCursor(0);
      setProposeStats({
        proposed: 0,
        alreadyPending: 0,
        alreadyOwner: 0,
        skipped: 0,
        failed: 0
      });
    }

    proposeStopRef.current = false;
    proposePauseRef.current = false;
    setProposePaused(false);
    setIsProposing(true);
    pushLog(
      'info',
      resume
        ? `Melanjutkan Tahap 1 manual dari file ke-${index + 1} dari ${files.length}...`
        : `Memulai Tahap 1 manual: Mengajukan transfer ${files.length} file (batch ${batchSize})...`
    );

    try {
      while (index < files.length) {
        if (proposeStopRef.current) {
          pushLog('warn', 'Tahap 1 manual dihentikan oleh admin.');
          break;
        }
        if (proposePauseRef.current) {
          setProposePaused(true);
          pushLog('warn', `Tahap 1 manual dijeda pada file ke-${index + 1}.`);
          break;
        }

        const chunk = files.slice(index, index + batchSize);
        const fileIds = chunk.map((f) => f.id);

        try {
          const resp = await proposeOwnershipTransferBatch({
            fileIds,
            sourceOwnerEmail: TRANSFER_SOURCE_OWNER_EMAIL,
            targetOwnerEmail: TRANSFER_TARGET_OWNER_EMAIL
          });

          setProposeStats((prev) => ({
            proposed: prev.proposed + resp.proposed,
            alreadyPending: prev.alreadyPending + resp.alreadyPending,
            alreadyOwner: prev.alreadyOwner + resp.alreadyOwner,
            skipped: prev.skipped + resp.skipped,
            failed: prev.failed + resp.failed
          }));

          const nonRateLimitedCount = resp.results.filter((r) => r.status !== 'RATE_LIMITED').length;
          index += resp.rateLimited ? Math.max(0, nonRateLimitedCount) : chunk.length;
          setProposeCursor(index);

          pushLog(
            resp.rateLimited ? 'warn' : 'info',
            `Tahap 1 (${index}/${files.length}): +${resp.proposed} diajukan, ${resp.alreadyPending} sudah pending, ${resp.alreadyOwner} sudah milik, ${resp.skipped} dilewati, ${resp.failed} gagal.`
          );

          if (resp.rateLimited) {
            setProposePaused(true);
            pushLog(
              'warn',
              'Google Drive membatasi kecepatan permintaan sementara. Proses dijeda otomatis.'
            );
            break;
          }
        } catch (err: any) {
          setProposePaused(true);
          pushLog('error', `Batch gagal: ${err?.message || 'Koneksi terganggu.'} Proses dijeda.`);
          break;
        }

        if (index < files.length && !proposeStopRef.current && !proposePauseRef.current) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }

      if (index >= files.length && !proposeStopRef.current && !proposePauseRef.current) {
        pushLog(
          'success',
          `Tahap 1 manual selesai! Lanjutkan ke Tahap 2 untuk menerima kepemilikan.`
        );
      }
    } finally {
      setIsProposing(false);
    }
  };

  // Manual Stage 2
  const handleStartAccept = async () => {
    const token = targetTokenRef.current;
    const cleanFolderId = folderId.trim();

    if (!token || targetEmailVerified !== TRANSFER_TARGET_OWNER_EMAIL) {
      pushLog('warn', `Silakan login sebagai ${TRANSFER_TARGET_OWNER_EMAIL} terlebih dahulu.`);
      return;
    }
    if (!DRIVE_ID_REGEX.test(cleanFolderId)) {
      pushLog('error', 'Format Folder ID Google Drive tidak valid.');
      return;
    }

    acceptStopRef.current = false;
    acceptPauseRef.current = false;
    setAcceptPaused(false);
    setIsAccepting(true);
    setAcceptCursor(0);
    setAcceptStats({
      accepted: 0,
      alreadyOwner: 0,
      notPending: 0,
      failed: 0
    });

    try {
      pushLog(
        'info',
        `Memindai file yang menunggu persetujuan ${TRANSFER_TARGET_OWNER_EMAIL}...`
      );
      const discovery = await discoverTargetAcceptCandidates({
        targetToken: token,
        folderId: cleanFolderId,
        targetOwnerEmail: TRANSFER_TARGET_OWNER_EMAIL
      });

      if (discovery.tokenExpired) {
        clearTargetToken();
        pushLog('error', 'Sesi login tujuan kedaluwarsa. Silakan login ulang.');
        return;
      }

      if (discovery.rateLimited) {
        setAcceptPaused(true);
        pushLog('warn', 'Batas kecepatan Google Drive tercapai saat memindai. Coba lagi sebentar lagi.');
        return;
      }

      if (discovery.error && discovery.files.length === 0) {
        pushLog('error', discovery.error);
        return;
      }

      const candidates = discovery.files;
      setAcceptTotalCandidates(candidates.length);

      if (candidates.length === 0) {
        pushLog(
          'success',
          `Tidak ada file tersisa untuk diterima di folder ini.`
        );
        return;
      }

      let index = 0;
      const chunkSize = Math.min(20, Math.max(10, batchSize));

      while (index < candidates.length) {
        if (acceptStopRef.current) {
          pushLog('warn', 'Tahap 2 manual dihentikan oleh admin.');
          break;
        }
        if (acceptPauseRef.current) {
          setAcceptPaused(true);
          pushLog('warn', `Tahap 2 manual dijeda pada kandidat ke-${index + 1}.`);
          break;
        }
        if (isTokenNearExpiry()) {
          clearTargetToken();
          setAcceptPaused(true);
          pushLog('warn', `Sesi login ${TRANSFER_TARGET_OWNER_EMAIL} hampir berakhir (< 3 menit). Harap Login ulang.`);
          break;
        }

        const chunk = candidates.slice(index, index + chunkSize);
        const fileIds = chunk.map((f) => f.id);

        const batchRes = await acceptOwnershipTransferBatch({
          targetToken: token,
          fileIds,
          targetOwnerEmail: TRANSFER_TARGET_OWNER_EMAIL,
          concurrency: 3
        });

        let batchAccepted = 0;
        let batchAlready = 0;
        let batchNotPending = 0;
        let batchFailed = 0;

        for (const r of batchRes.results) {
          if (r.status === 'ACCEPTED') batchAccepted++;
          else if (r.status === 'ALREADY_OWNER') batchAlready++;
          else if (r.status === 'NOT_PENDING') batchNotPending++;
          else if (r.status === 'FAILED') batchFailed++;
        }

        setAcceptStats((prev) => ({
          accepted: prev.accepted + batchAccepted,
          alreadyOwner: prev.alreadyOwner + batchAlready,
          notPending: prev.notPending + batchNotPending,
          failed: prev.failed + batchFailed
        }));

        const completedCount = batchRes.results.filter(
          (r) => r.status !== 'TOKEN_EXPIRED' && r.status !== 'RATE_LIMITED'
        ).length;
        index += batchRes.tokenExpired || batchRes.rateLimited ? completedCount : chunk.length;
        setAcceptCursor(index);

        pushLog(
          batchRes.rateLimited || batchRes.tokenExpired ? 'warn' : 'info',
          `Tahap 2 (${index}/${candidates.length}): +${batchAccepted} diterima, ${batchAlready} sudah milik, ${batchNotPending} belum pending, ${batchFailed} gagal.`
        );

        if (batchRes.tokenExpired) {
          clearTargetToken();
          setAcceptPaused(true);
          pushLog('warn', `Sesi login ${TRANSFER_TARGET_OWNER_EMAIL} kedaluwarsa. Klik Login ulang.`);
          break;
        }

        if (batchRes.rateLimited) {
          setAcceptPaused(true);
          pushLog('warn', 'Batas kecepatan Google Drive tercapai sementara.');
          break;
        }

        if (index < candidates.length && !acceptStopRef.current && !acceptPauseRef.current) {
          await new Promise((r) => setTimeout(r, 350));
        }
      }

      if (index >= candidates.length && !acceptStopRef.current && !acceptPauseRef.current) {
        pushLog('success', 'Tahap 2 manual selesai! Klik Scan Folder kembali untuk memverifikasi.');
      }
    } finally {
      setIsAccepting(false);
    }
  };

  if (!isOpen) return null;

  const sourceTotal = scanResult?.sourceFiles.length || 0;
  const effectiveAutoTarget = autoSessionTarget > 0 ? autoSessionTarget : Math.min(sourceTotal, sessionLimit);
  const autoPercent =
    effectiveAutoTarget > 0 ? Math.min(100, Math.round((autoCursor / effectiveAutoTarget) * 100)) : 0;

  const proposePercent = sourceTotal > 0 ? Math.min(100, Math.round((proposeCursor / sourceTotal) * 100)) : 0;
  const acceptPercent =
    acceptTotalCandidates > 0
      ? Math.min(100, Math.round((acceptCursor / acceptTotalCandidates) * 100))
      : 0;

  const serverAccountMatches =
    !scanResult?.activeAccountEmail ||
    scanResult.activeAccountEmail === TRANSFER_SOURCE_OWNER_EMAIL;

  const remainingAutoFiles = Math.max(0, effectiveAutoTarget - autoCursor);
  const estimatedRemainingSec =
    avgBatchMs && remainingAutoFiles > 0
      ? Math.ceil((remainingAutoFiles / batchSize) * (avgBatchMs / 1000))
      : null;

  const tokenWarningLow = tokenRemainingSec !== null && tokenRemainingSec <= 600;
  const canResumeAuto =
    (autoPaused || pendingRetryCount > 0) &&
    (autoCursor > 0 || pendingRetryCount > 0) &&
    (autoCursor < effectiveAutoTarget || pendingRetryCount > 0);

  return createPortal(
    <div
      className="fixed inset-0 z-[120] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="transfer-ownership-modal-title"
    >
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 bg-gradient-to-r from-indigo-700 via-indigo-600 to-blue-600 text-white flex items-start justify-between gap-3 shrink-0">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
              <UserCheck className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 id="transfer-ownership-modal-title" className="text-base font-bold leading-tight">
                  Transfer Kepemilikan Google Drive
                </h2>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-400/25 border border-amber-300/60 text-amber-100 uppercase tracking-wide">
                  Fitur Sementara
                </span>
              </div>
              <p className="text-xs text-indigo-100 mt-1">
                {TRANSFER_SOURCE_OWNER_EMAIL} → {TRANSFER_TARGET_OWNER_EMAIL} (Tanpa duplikasi file &amp; link Google Sheet tidak berubah)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="p-1.5 rounded-lg hover:bg-white/15 text-white/90 transition-colors cursor-pointer"
            aria-label="Tutup modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs text-slate-700 flex-1">
          {/* Info banner */}
          <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200/80 flex items-start gap-2.5">
            <Info className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
            <div className="space-y-1 leading-relaxed text-indigo-950">
              <p className="font-semibold">Batas Aman Login Popup Google (±60 Menit):</p>
              <p>
                Token login sementara <span className="font-mono">{TRANSFER_TARGET_OWNER_EMAIL}</span> berlaku ~60 menit (otomatis dijeda 3 menit sebelum habis). Batas sesi default disetel ke <strong>2.000 file (±30–40 menit)</strong> dan bisa dipilih hingga 3.000 file. Setiap batch yang selesai langsung berpindah permanen.
              </p>
            </div>
          </div>

          {/* Target Folder & Scan Section */}
          <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-end gap-3">
              <div className="flex-1">
                <label className="block text-[11px] font-bold text-slate-700 mb-1 flex items-center gap-1.5">
                  <FolderOpen className="w-3.5 h-3.5 text-slate-500" />
                  ID Folder Google Drive Target
                </label>
                <input
                  type="text"
                  value={folderId}
                  onChange={(e) => setFolderId(e.target.value)}
                  disabled={isBusy}
                  placeholder={TRANSFER_DEFAULT_FOLDER_ID}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white font-mono text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:bg-slate-100"
                />
              </div>

              <button
                type="button"
                onClick={handleScan}
                disabled={isBusy}
                className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer shrink-0 transition-colors"
              >
                {isScanning ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Search className="w-3.5 h-3.5" />
                )}
                <span>{isScanning ? 'Memindai...' : 'Scan Folder'}</span>
              </button>
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeSpreadsheets}
                onChange={(e) => setIncludeSpreadsheets(e.target.checked)}
                disabled={isBusy}
                className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
              />
              <span>Sertakan Google Sheet (mis. Sheet Utama 188ZcPoY...)</span>
            </label>

            {scanError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                <span>{scanError}</span>
              </div>
            )}

            {scanResult && (
              <div className="space-y-2.5 pt-2 border-t border-slate-200">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="font-semibold text-slate-700">
                    Folder: <span className="text-slate-900">{scanResult.folderName}</span>
                  </span>
                  <span className="text-slate-600">
                    Akun Server:{' '}
                    <span
                      className={`font-mono font-bold ${
                        serverAccountMatches ? 'text-emerald-700' : 'text-rose-700'
                      }`}
                    >
                      {scanResult.activeAccountEmail || 'tidak terdeteksi'}
                    </span>
                  </span>
                </div>

                {!serverAccountMatches && (
                  <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                    <span>
                      Akun Google server saat ini bukan <strong className="font-mono">{TRANSFER_SOURCE_OWNER_EMAIL}</strong>. Tahap 1 tidak akan berjalan sampai koneksi OAuth server mengarah ke <strong className="font-mono">{TRANSFER_SOURCE_OWNER_EMAIL}</strong>.
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div className="p-2.5 rounded-lg bg-white border border-indigo-200">
                    <div className="text-[10px] font-semibold text-slate-500 uppercase">
                      Milik {TRANSFER_SOURCE_OWNER_EMAIL}
                    </div>
                    <div className="text-lg font-extrabold text-indigo-700 mt-0.5">
                      {scanResult.counts.ownedBySource.toLocaleString('id-ID')}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-white border border-emerald-200">
                    <div className="text-[10px] font-semibold text-slate-500 uppercase">
                      Sudah Milik {TRANSFER_TARGET_OWNER_EMAIL}
                    </div>
                    <div className="text-lg font-extrabold text-emerald-700 mt-0.5">
                      {scanResult.counts.alreadyOwnedByTarget.toLocaleString('id-ID')}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-white border border-slate-200">
                    <div className="text-[10px] font-semibold text-slate-500 uppercase">
                      Akun Lain (Terlewati)
                    </div>
                    <div className="text-lg font-extrabold text-slate-600 mt-0.5">
                      {scanResult.counts.otherOwner.toLocaleString('id-ID')}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Primary Recommended Mode: 1-Click Automated Transfer */}
          <div className="p-4 rounded-xl border-2 border-indigo-300 bg-gradient-to-br from-indigo-50/60 via-white to-emerald-50/40 space-y-3 shadow-xs">
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
              <div className="flex items-start gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-indigo-600 text-white flex items-center justify-center shrink-0 mt-0.5">
                  <Zap className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-slate-900 text-sm leading-tight">
                    1-Klik Otomatis (Tahap 1 + 2 per Batch)
                  </h3>
                  <p className="text-[11px] text-slate-600 mt-0.5">
                    Setiap batch {batchSize} file langsung diajukan &amp; diterima sebelum lanjut ke batch berikutnya.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleLoginTargetAccount}
                disabled={isAnyRunning || isLoggingInTarget}
                className={`px-3 py-1.5 rounded-lg font-bold text-xs flex items-center gap-1.5 cursor-pointer shrink-0 border transition-colors disabled:opacity-50 ${
                  targetEmailVerified
                    ? tokenWarningLow
                      ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
                      : 'bg-emerald-50 border-emerald-300 text-emerald-800 hover:bg-emerald-100'
                    : 'bg-slate-900 hover:bg-slate-800 border-slate-900 text-white'
                }`}
              >
                {isLoggingInTarget ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : targetEmailVerified ? (
                  <ShieldCheck className={`w-3.5 h-3.5 ${tokenWarningLow ? 'text-amber-600' : 'text-emerald-600'}`} />
                ) : (
                  <LogIn className="w-3.5 h-3.5" />
                )}
                <span>
                  {targetEmailVerified
                    ? tokenWarningLow
                      ? 'Perbarui Login'
                      : 'Login Aktif'
                    : `Login ${TRANSFER_TARGET_OWNER_EMAIL}`}
                </span>
              </button>
            </div>

            {/* Session controls & token countdown */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[10px] font-bold text-slate-600 uppercase mb-1">
                  Batas File per Sesi
                </label>
                <select
                  value={sessionLimit}
                  onChange={(e) => setSessionLimit(Number(e.target.value))}
                  disabled={isAnyRunning || canResumeAuto}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white font-semibold disabled:bg-slate-100"
                >
                  {SESSION_LIMIT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-600 uppercase mb-1">
                  Ukuran Batch
                </label>
                <select
                  value={batchSize}
                  onChange={(e) => setBatchSize(Number(e.target.value))}
                  disabled={isAnyRunning}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white font-semibold disabled:bg-slate-100"
                >
                  <option value={10}>10 file / batch</option>
                  <option value={20}>20 file / batch (Direkomendasikan)</option>
                  <option value={25}>25 file / batch</option>
                </select>
              </div>
            </div>

            {targetEmailVerified && tokenRemainingSec !== null && (
              <div
                className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg border text-[11px] font-medium ${
                  tokenWarningLow
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Sisa waktu login <strong>{targetEmailVerified}</strong>:{' '}
                    <span className="font-mono font-bold">{formatDurationMMSS(tokenRemainingSec)}</span>
                  </span>
                </span>
                {estimatedRemainingSec !== null && (
                  <span className="text-slate-600">
                    Estimasi sisa sesi: <strong className="font-mono">{formatDurationMMSS(estimatedRemainingSec)}</strong>
                  </span>
                )}
              </div>
            )}

            {/* Progress bar */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-600 font-semibold">
                <span>
                  {isAutoRunning
                    ? autoCurrentPhase === 'PROPOSE'
                      ? 'Sedang mengajukan (Tahap 1)...'
                      : 'Sedang menerima (Tahap 2)...'
                    : autoPaused
                      ? 'Dijeda'
                      : 'Progres Sesi'}
                </span>
                <span className="font-mono">
                  {autoCursor.toLocaleString('id-ID')} / {effectiveAutoTarget.toLocaleString('id-ID')} ({autoPercent}%)
                </span>
              </div>
              <div className="w-full bg-slate-200/80 rounded-full h-2.5 overflow-hidden">
                <div
                  className="bg-gradient-to-r from-indigo-600 to-emerald-600 h-2.5 rounded-full transition-all duration-300"
                  style={{ width: `${autoPercent}%` }}
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-2 text-[11px]">
              <span className="px-2 py-1 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 font-semibold">
                Berhasil Dipindah: {autoStats.transferred.toLocaleString('id-ID')}
              </span>
              <span className="px-2 py-1 rounded-md bg-sky-50 border border-sky-200 text-sky-800 font-semibold">
                Sudah Milik: {autoStats.alreadyOwner.toLocaleString('id-ID')}
              </span>
              <span className="px-2 py-1 rounded-md bg-amber-50 border border-amber-200 text-amber-800 font-semibold">
                Dilewati: {autoStats.skipped.toLocaleString('id-ID')}
              </span>
              <span className="px-2 py-1 rounded-md bg-rose-50 border border-rose-200 text-rose-800 font-semibold">
                Gagal: {autoStats.failed.toLocaleString('id-ID')}
              </span>
              {pendingRetryCount > 0 && (
                <span className="px-2 py-1 rounded-md bg-indigo-50 border border-indigo-200 text-indigo-800 font-semibold">
                  Antre Terima: {pendingRetryCount}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {!isAutoRunning ? (
                <>
                  <button
                    type="button"
                    onClick={() => handleStartAutoTransfer(canResumeAuto)}
                    disabled={
                      isProposing ||
                      isAccepting ||
                      isScanning ||
                      !scanResult ||
                      scanResult.sourceFiles.length === 0 ||
                      !serverAccountMatches ||
                      !targetEmailVerified
                    }
                    className="px-4 py-2 rounded-lg bg-gradient-to-r from-indigo-600 to-emerald-600 hover:from-indigo-700 hover:to-emerald-700 text-white font-bold text-xs flex items-center gap-1.5 disabled:opacity-50 cursor-pointer shadow-xs"
                  >
                    <Zap className="w-3.5 h-3.5" />
                    <span>
                      {canResumeAuto
                        ? `Lanjutkan Otomatis (${autoCursor}/${effectiveAutoTarget})`
                        : `Mulai Otomatis (${Math.min(sourceTotal || sessionLimit, sessionLimit).toLocaleString('id-ID')} File)`}
                    </span>
                  </button>
                  {canResumeAuto && (
                    <button
                      type="button"
                      onClick={() => handleStartAutoTransfer(false)}
                      disabled={!targetEmailVerified}
                      className="px-3 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Reset Sesi</span>
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      autoPauseRef.current = true;
                    }}
                    className="px-3.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-bold text-xs flex items-center gap-1.5 cursor-pointer"
                  >
                    <Pause className="w-3.5 h-3.5" />
                    <span>Jeda</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      autoStopRef.current = true;
                    }}
                    className="px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs flex items-center gap-1.5 cursor-pointer"
                  >
                    <Square className="w-3.5 h-3.5" />
                    <span>Hentikan</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Collapsible Manual Stage 1 & 2 Controls */}
          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowManualControls((prev) => !prev)}
              className="w-full px-4 py-2.5 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-[11px] font-bold text-slate-700 cursor-pointer transition-colors"
            >
              <span>Mode Manual Terpisah (Tahap 1 &amp; Tahap 2)</span>
              {showManualControls ? (
                <ChevronUp className="w-4 h-4 text-slate-500" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-500" />
              )}
            </button>

            {showManualControls && (
              <div className="p-4 space-y-3 bg-white border-t border-slate-200">
                {/* Manual Stage 1 */}
                <div className="p-3 rounded-xl border border-indigo-200 bg-white space-y-2.5">
                  <div className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full bg-indigo-600 text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                      1
                    </span>
                    <h4 className="font-bold text-slate-900">
                      Ajukan Transfer Saja ({TRANSFER_SOURCE_OWNER_EMAIL})
                    </h4>
                  </div>

                  <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                    <div
                      className="bg-indigo-600 h-1.5 rounded-full transition-all duration-300"
                      style={{ width: `${proposePercent}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap gap-1.5 text-[10px]">
                    <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-800 font-semibold">
                      Diajukan: {proposeStats.proposed}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-sky-50 text-sky-800 font-semibold">
                      Sudah Pending: {proposeStats.alreadyPending}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 font-semibold">
                      Sudah Milik: {proposeStats.alreadyOwner}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 font-semibold">
                      Dilewati: {proposeStats.skipped}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-rose-50 text-rose-800 font-semibold">
                      Gagal: {proposeStats.failed}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {!isProposing ? (
                      <button
                        type="button"
                        onClick={() => handleStartPropose(proposePaused && proposeCursor > 0)}
                        disabled={
                          isAutoRunning ||
                          isAccepting ||
                          isScanning ||
                          !scanResult ||
                          scanResult.sourceFiles.length === 0 ||
                          !serverAccountMatches
                        }
                        className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-[11px] flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                      >
                        <Send className="w-3 h-3" />
                        <span>
                          {proposePaused && proposeCursor > 0
                            ? `Lanjutkan (${proposeCursor}/${sourceTotal})`
                            : 'Ajukan Transfer'}
                        </span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            proposePauseRef.current = true;
                          }}
                          className="px-3 py-1.5 rounded-lg bg-amber-500 text-white font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          <Pause className="w-3 h-3" />
                          <span>Jeda</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            proposeStopRef.current = true;
                          }}
                          className="px-3 py-1.5 rounded-lg bg-rose-600 text-white font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          <Square className="w-3 h-3" />
                          <span>Hentikan</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Manual Stage 2 */}
                <div className="p-3 rounded-xl border border-emerald-200 bg-white space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="w-5 h-5 rounded-full bg-emerald-600 text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                        2
                      </span>
                      <h4 className="font-bold text-slate-900">
                        Terima Semua Pending ({TRANSFER_TARGET_OWNER_EMAIL})
                      </h4>
                    </div>
                    {targetEmailVerified && (
                      <span className="text-[10px] text-emerald-700 font-semibold flex items-center gap-1">
                        <CheckCircle2 className="w-3 h-3" />
                        Terverifikasi
                      </span>
                    )}
                  </div>

                  <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                    <div
                      className="bg-emerald-600 h-1.5 rounded-full transition-all duration-300"
                      style={{ width: `${acceptPercent}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap gap-1.5 text-[10px]">
                    <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 font-semibold">
                      Diterima: {acceptStats.accepted}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-sky-50 text-sky-800 font-semibold">
                      Sudah Milik: {acceptStats.alreadyOwner}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 font-semibold">
                      Belum Pending: {acceptStats.notPending}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-rose-50 text-rose-800 font-semibold">
                      Gagal: {acceptStats.failed}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {!isAccepting ? (
                      <button
                        type="button"
                        onClick={handleStartAccept}
                        disabled={isAutoRunning || isProposing || isScanning || !targetEmailVerified}
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px] flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                        <span>{acceptPaused ? 'Lanjutkan Terima' : 'Terima Kepemilikan'}</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            acceptPauseRef.current = true;
                          }}
                          className="px-3 py-1.5 rounded-lg bg-amber-500 text-white font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          <Pause className="w-3 h-3" />
                          <span>Jeda</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            acceptStopRef.current = true;
                          }}
                          className="px-3 py-1.5 rounded-lg bg-rose-600 text-white font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          <Square className="w-3 h-3" />
                          <span>Hentikan</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Activity Log */}
          <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-900 text-slate-100 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold text-slate-300 uppercase tracking-wide">
                Log Aktivitas ({logs.length})
              </span>
              {logs.length > 0 && (
                <button
                  type="button"
                  onClick={() => setLogs([])}
                  className="text-[11px] text-slate-400 hover:text-white cursor-pointer"
                >
                  Bersihkan
                </button>
              )}
            </div>
            <div className="max-h-40 overflow-y-auto space-y-1 font-mono text-[11px]">
              {logs.length === 0 ? (
                <p className="text-slate-400 italic">
                  1) Klik &quot;Scan Folder&quot; → 2) Login {TRANSFER_TARGET_OWNER_EMAIL} → 3) Klik &quot;Mulai Otomatis&quot;.
                </p>
              ) : (
                logs.map((entry) => (
                  <div
                    key={entry.id}
                    className={`leading-snug ${
                      entry.type === 'success'
                        ? 'text-emerald-300'
                        : entry.type === 'warn'
                          ? 'text-amber-300'
                          : entry.type === 'error'
                            ? 'text-rose-300'
                            : 'text-slate-200'
                    }`}
                  >
                    <span className="text-slate-500">[{entry.time}]</span> {entry.message}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 shrink-0">
          <span className="text-[11px] text-slate-500">
            Aman dijeda kapan saja — setiap batch selesai langsung pindah permanen.
          </span>
          <button
            type="button"
            onClick={handleClose}
            className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white font-bold text-xs cursor-pointer"
          >
            Tutup
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
