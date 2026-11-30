import { apiFetch } from './apiClient';
import {
  BbmVehicleType,
  BbmVerificationEvaluation,
  ExtractedBbmReceiptData,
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
}

export interface VerifyBbmReceiptClientResult {
  success: boolean;
  skipped?: boolean;
  bbmVerified: string;
  modelUsed?: string;
  escalated?: boolean;
  extracted?: ExtractedBbmReceiptData;
  evaluation?: BbmVerificationEvaluation;
  reason?: string;
}

/**
 * Compresses an image File into a crisp JPEG base64 Data URL (max 1280px, quality 0.82)
 * optimized for fast receipt OCR while keeping small thermal text legible.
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
          const maxDim = 1280;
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
          const compressed = canvas.toDataURL('image/jpeg', 0.82);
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
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<VerifyBbmReceiptClientResult> {
  const timeoutMs = options?.timeoutMs ?? 20000;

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
      const res = await apiFetch('/api/ai/verify-bbm-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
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
        }),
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
      const evaluation = evaluateBbmReceiptVerification(extracted, {
        nominalInput: params.nominalInput,
        tanggalInput: params.tanggalInput,
        platNomorInput: params.platNomorInput,
        vehicleType: params.vehicleType,
        isGenset: params.isGenset,
        isMbpUser: params.isMbpUser,
      });

      return {
        success: true,
        bbmVerified: evaluation.bbmVerified,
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

export function getFileFingerprint(file?: File | null): string {
  if (!file) return '';
  return `${file.name}_${file.size}_${file.lastModified}`;
}
