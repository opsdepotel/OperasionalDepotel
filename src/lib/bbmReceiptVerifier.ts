import { apiFetch } from './apiClient';
import { getCachedLaporanRowNumberClient } from './googleApi';
import {
  BbmVehicleType,
  BbmVerificationEvaluation,
  ExtractedBbmReceiptData,
  buildBbmTransactionSignature,
  evaluateBbmReceiptVerification,
  sanitizeExtractedReceiptData,
} from './bbmReceiptVerificationLogic';

export interface VerifyBbmReceiptClientRequest {
  file?: File | null;
  imageUrl?: string;
  fileId?: string;
  googleAccessToken?: string;
  nominalInput: number;
  tanggalInput: string;
  platNomorInput: string;
  vehicleType: BbmVehicleType;
  isGenset?: boolean;
  isMbpUser?: boolean;
  itemId?: string;
  requestId?: string;
  spreadsheetId?: string;
  persistToSheet?: boolean;
  rowNumberHint?: number;
}

export interface VerifyBbmReceiptClientResult {
  success: boolean;
  skipped?: boolean;
  bbmVerified: string;
  noTransaksiBBM?: string;
  persistedToSheet?: boolean;
  modelUsed?: string;
  escalated?: boolean;
  extracted?: ExtractedBbmReceiptData;
  evaluation?: BbmVerificationEvaluation;
  reason?: string;
}

/**
 * Compresses an image File into a crisp JPEG base64 Data URL (max 2048px, quality 0.88)
 * optimized for tall vertical SPBU thermal receipts so small printed digits stay legible for OCR.
 */
async function compressReceiptFileToBase64(file: File): Promise<string | null> {
  if (!file || (file.type && !file.type.startsWith('image/'))) {
    return null;
  }

  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const dataUrl = typeof e.target?.result === 'string' ? e.target.result : '';
      if (!dataUrl) {
        resolve(null);
        return;
      }

      const img = new Image();
      img.onload = () => {
        try {
          const maxDim = 2048;
          let width = img.width || 800;
          let height = img.height || 800;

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
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d', { alpha: false });
          if (!ctx) {
            resolve(dataUrl);
            return;
          }
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          const compressed = canvas.toDataURL('image/jpeg', 0.88);
          canvas.width = 0;
          canvas.height = 0;
          resolve(compressed);
        } catch {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

/**
 * Calls server-side Hybrid Gemini endpoint (/api/ai/verify-bbm-receipt).
 * Strictly non-blocking: NEVER throws uncaught exceptions so user submission is never blocked.
 */
export async function verifyBbmReceiptOnServer(
  params: VerifyBbmReceiptClientRequest,
  options?: { timeoutMs?: number; signal?: AbortSignal; keepalive?: boolean }
): Promise<VerifyBbmReceiptClientResult> {
  const timeoutMs = options?.timeoutMs ?? 55000;

  try {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        skipped: true,
        bbmVerified: '',
        reason: 'Offline',
      };
    }

    let imageBase64: string | undefined;
    if (params.file) {
      // Skip explicit PDF files if no Drive fallback is available
      const isPdf = params.file.type === 'application/pdf';
      if (!isPdf && (!params.file.type || params.file.type.startsWith('image/'))) {
        const compressed = await compressReceiptFileToBase64(params.file);
        if (compressed) {
          imageBase64 = compressed;
        }
      }
      if (!imageBase64 && !params.imageUrl && !params.fileId) {
        return {
          success: false,
          skipped: true,
          bbmVerified: '',
          reason: isPdf ? 'Format non-gambar dilewati' : 'Gagal membaca gambar nota',
        };
      }
    } else if (!params.imageUrl && !params.fileId) {
      return {
        success: false,
        skipped: true,
        bbmVerified: '',
        reason: 'Tidak ada gambar nota',
      };
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        return { success: false, skipped: true, bbmVerified: '', reason: 'Dibatalkan' };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const resolvedRowHint =
        typeof params.rowNumberHint === 'number' &&
        Number.isFinite(params.rowNumberHint) &&
        params.rowNumberHint >= 2
          ? Math.floor(params.rowNumberHint)
          : getCachedLaporanRowNumberClient(params.spreadsheetId, params.itemId);

      const serializedBody = JSON.stringify({
        imageBase64,
        imageUrl: params.imageUrl,
        fileId: params.fileId,
        googleAccessToken: params.googleAccessToken,
        nominalInput: params.nominalInput,
        tanggalInput: params.tanggalInput,
        platNomorInput: params.platNomorInput,
        vehicleType: params.vehicleType,
        isGenset: params.isGenset,
        isMbpUser: params.isMbpUser,
        itemId: params.itemId,
        requestId: params.requestId,
        spreadsheetId: params.spreadsheetId,
        persistToSheet: params.persistToSheet,
        ...(resolvedRowHint ? { rowNumberHint: resolvedRowHint } : {}),
      });

      // Browsers cap fetch keepalive payloads at 64 KiB; enable keepalive safely only when payload is small
      const useKeepalive = Boolean(options?.keepalive && serializedBody.length < 58000);

      const res = await apiFetch('/api/ai/verify-bbm-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        ...(useKeepalive ? { keepalive: true } : {}),
        body: serializedBody,
      });

      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        return {
          success: false,
          skipped: true,
          bbmVerified: '',
          reason: `Respons server non-JSON (${res.status})`,
        };
      }

      const json = await res.json();
      if (!json || !json.success) {
        return {
          success: false,
          skipped: true,
          bbmVerified: typeof json?.bbmVerified === 'string' ? json.bbmVerified : '',
          reason: json?.reason || json?.error || 'Pemeriksaan otomatis dilewati',
        };
      }

      const extracted = sanitizeExtractedReceiptData(json.extracted || {});
      const duplicateOfRequestUid =
        typeof json?.evaluation?.duplicateOfRequestUid === 'string'
          ? json.evaluation.duplicateOfRequestUid
          : typeof json?.duplicateOfRequestUid === 'string'
            ? json.duplicateOfRequestUid
            : '';
      const evaluation = evaluateBbmReceiptVerification(extracted, {
        nominalInput: params.nominalInput,
        tanggalInput: params.tanggalInput,
        platNomorInput: params.platNomorInput,
        vehicleType: params.vehicleType,
        isGenset: params.isGenset,
        isMbpUser: params.isMbpUser,
        duplicateOfRequestUid: duplicateOfRequestUid || undefined,
        duplicateNoTransaksi: extracted.noTransaksiNota || undefined,
      });

      const noTransaksiBBM =
        typeof json.noTransaksiBBM === 'string' && json.noTransaksiBBM.trim()
          ? json.noTransaksiBBM.trim()
          : buildBbmTransactionSignature({
              noTransaksiNota: extracted.noTransaksiNota,
              tanggalNota: extracted.tanggalNota,
              tanggalInput: params.tanggalInput,
              waktuNota: extracted.waktuNota,
              kodeSpbu: extracted.kodeSpbu,
              namaSpbu: extracted.namaSpbu,
            });

      return {
        success: true,
        bbmVerified: evaluation.bbmVerified,
        noTransaksiBBM,
        persistedToSheet: Boolean(json.persistedToSheet),
        modelUsed: json.modelUsed,
        escalated: Boolean(json.escalated),
        extracted,
        evaluation,
      };
    } finally {
      clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  } catch (err: any) {
    console.warn('[verifyBbmReceiptOnServer] Non-blocking fallback:', err?.message || err);
    return {
      success: false,
      skipped: true,
      bbmVerified: '',
      reason: err?.name === 'AbortError' ? 'Waktu pemeriksaan habis' : 'Pemeriksaan otomatis tidak tersedia',
    };
  }
}

/**
 * Post-Save Background AI Verification:
 * Runs strictly AFTER the receipt photo and UsageReportItem row are already saved to Google Drive & Sheets.
 * Persists the resulting BBMVerified and NoTransaksiBBM values directly to the Laporan sheet on the server and invokes onVerified
 * to synchronize client state without blocking the user interface.
 */
export function triggerPostSaveBbmVerification(
  params: VerifyBbmReceiptClientRequest & {
    itemId: string;
    spreadsheetId?: string;
    onVerified?: (bbmVerified: string, persistedToSheet: boolean, noTransaksiBBM?: string) => void;
  }
): void {
  void (async () => {
    try {
      const requestPayload: VerifyBbmReceiptClientRequest = {
        ...params,
        itemId: params.itemId,
        spreadsheetId: params.spreadsheetId,
        persistToSheet: true,
      };

      let res = await verifyBbmReceiptOnServer(requestPayload, {
        timeoutMs: 55000,
        keepalive: true,
      });

      // Client-side retry once after 2.5s if first attempt failed due to transient network blip.
      // When fileId/imageUrl is already on Drive, fall back to lightweight Drive-fetch payload (keepalive-safe).
      if ((!res.success || !res.bbmVerified) && (params.fileId || params.imageUrl || params.file)) {
        await new Promise((r) => setTimeout(r, 2500));
        const retryPayload: VerifyBbmReceiptClientRequest =
          params.fileId || params.imageUrl
            ? { ...requestPayload, file: null }
            : requestPayload;
        res = await verifyBbmReceiptOnServer(retryPayload, {
          timeoutMs: 55000,
          keepalive: true,
        });
      }

      if (res.success && res.bbmVerified) {
        params.onVerified?.(
          res.bbmVerified,
          Boolean(res.persistedToSheet),
          res.noTransaksiBBM || res.extracted?.noTransaksiNota || ''
        );
      }
    } catch (err) {
      console.warn('[triggerPostSaveBbmVerification] Background verification error:', err);
    }
  })();
}

export interface ScanBbmReceiptAutoFillResult {
  success: boolean;
  offline?: boolean;
  aborted?: boolean;
  extracted?: ExtractedBbmReceiptData;
  reason?: string;
}

/**
 * Lightweight, non-blocking AI receipt scan specifically for assisting form auto-fill
 * (e.g., BBM Duren Sawit). Never writes to Sheets, skips duplicate Sheets lookup,
 * and never throws uncaught errors so manual entry always stays unblocked.
 */
export async function scanBbmReceiptForAutoFill(
  params: {
    imageBase64: string;
    tanggalSystem: string;
  },
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<ScanBbmReceiptAutoFillResult> {
  const timeoutMs = options?.timeoutMs ?? 24000;

  try {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        offline: true,
        reason: 'Perangkat sedang offline.',
      };
    }

    if (!params.imageBase64 || !params.imageBase64.startsWith('data:image/')) {
      return {
        success: false,
        reason: 'Format foto nota tidak valid.',
      };
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        return { success: false, aborted: true, reason: 'Dibatalkan.' };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await apiFetch('/api/ai/verify-bbm-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          imageBase64: params.imageBase64,
          nominalInput: 0,
          tanggalInput: params.tanggalSystem,
          platNomorInput: '',
          vehicleType: '',
          persistToSheet: false,
          skipDuplicateCheck: true,
        }),
      });

      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        return {
          success: false,
          reason: 'Layanan AI sementara tidak merespons.',
        };
      }

      const json = await res.json();
      if (!json || !json.success || !json.extracted) {
        return {
          success: false,
          reason: json?.reason || json?.error || 'AI belum dapat membaca data nota.',
        };
      }

      const extracted = sanitizeExtractedReceiptData(json.extracted);
      return {
        success: true,
        extracted,
      };
    } finally {
      clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  } catch (err: any) {
    if (err?.name === 'AbortError' || options?.signal?.aborted) {
      return {
        success: false,
        aborted: Boolean(options?.signal?.aborted),
        reason: options?.signal?.aborted
          ? 'Pembacaan AI dibatalkan.'
          : 'Waktu pembacaan AI habis. Silakan isi manual.',
      };
    }
    return {
      success: false,
      offline: typeof navigator !== 'undefined' && !navigator.onLine,
      reason: 'Pembacaan otomatis AI tidak tersedia. Silakan isi manual.',
    };
  }
}
