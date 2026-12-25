import { apiFetch } from './apiClient';
import { getCachedLaporanRowNumberClient } from './googleApi';
import {
  ExtractedNonBbmReceiptData,
  NonBbmVerificationEvaluation,
  evaluateNonBbmReceiptVerification,
  sanitizeExtractedNonBbmReceiptData,
} from './nonBbmReceiptVerificationLogic';

export interface VerifyNonBbmReceiptClientRequest {
  file?: File | null;
  imageUrl?: string;
  fileId?: string;
  googleAccessToken?: string;
  nominalInput: number;
  tanggalInput?: string;
  keteranganInput?: string;
  itemId?: string;
  requestId?: string;
  spreadsheetId?: string;
  persistToSheet?: boolean;
  syncKategoriLaporan?: boolean | 'IF_TRACKED';
  rowNumberHint?: number;
}

export interface VerifyNonBbmReceiptClientResult {
  success: boolean;
  skipped?: boolean;
  nonBbmVerified: string;
  nonBbmDetail?: string;
  noTransaksiBBM?: string;
  hasTollDuplicate?: boolean;
  duplicateTollUids?: string[];
  persistedToSheet?: boolean;
  kategoriSynced?: boolean;
  modelUsed?: string;
  escalated?: boolean;
  extracted?: ExtractedNonBbmReceiptData;
  evaluation?: NonBbmVerificationEvaluation;
  reason?: string;
}

/**
 * Compresses an image File into a crisp JPEG base64 Data URL (max 2048px, quality 0.88)
 * so multi-receipt photos (toll slips + handwritten receipts) remain sharp for OCR.
 */
async function compressNonBbmReceiptFileToBase64(file: File): Promise<string | null> {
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
 * Calls server-side quota-efficient Non-BBM receipt verification endpoint (/api/ai/verify-non-bbm-receipt).
 * Strictly non-blocking: NEVER throws uncaught exceptions.
 */
export async function verifyNonBbmReceiptOnServer(
  params: VerifyNonBbmReceiptClientRequest,
  options?: { timeoutMs?: number; signal?: AbortSignal; keepalive?: boolean }
): Promise<VerifyNonBbmReceiptClientResult> {
  const timeoutMs = options?.timeoutMs ?? 55000;

  try {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        skipped: true,
        nonBbmVerified: '',
        reason: 'Offline',
      };
    }

    let imageBase64: string | undefined;
    if (params.file) {
      const isPdf = params.file.type === 'application/pdf';
      if (!isPdf && (!params.file.type || params.file.type.startsWith('image/'))) {
        const compressed = await compressNonBbmReceiptFileToBase64(params.file);
        if (compressed) {
          imageBase64 = compressed;
        }
      }
      if (!imageBase64 && !params.imageUrl && !params.fileId) {
        return {
          success: false,
          skipped: true,
          nonBbmVerified: '',
          reason: isPdf ? 'Format non-gambar dilewati' : 'Gagal membaca gambar nota',
        };
      }
    } else if (!params.imageUrl && !params.fileId) {
      return {
        success: false,
        skipped: true,
        nonBbmVerified: '',
        reason: 'Tidak ada gambar nota',
      };
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        return { success: false, skipped: true, nonBbmVerified: '', reason: 'Dibatalkan' };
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
        keteranganInput: params.keteranganInput,
        itemId: params.itemId,
        requestId: params.requestId,
        spreadsheetId: params.spreadsheetId,
        persistToSheet: params.persistToSheet,
        syncKategoriLaporan: params.syncKategoriLaporan,
        ...(resolvedRowHint ? { rowNumberHint: resolvedRowHint } : {}),
      });

      const useKeepalive = Boolean(options?.keepalive && serializedBody.length < 58000);

      const res = await apiFetch('/api/ai/verify-non-bbm-receipt', {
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
          nonBbmVerified: '',
          reason: `Respons server non-JSON (${res.status})`,
        };
      }

      const json = await res.json();
      if (!json || !json.success) {
        return {
          success: false,
          skipped: true,
          nonBbmVerified: typeof json?.nonBbmVerified === 'string' ? json.nonBbmVerified : '',
          reason: json?.reason || json?.error || 'Pemeriksaan otomatis dilewati',
        };
      }

      const extracted = sanitizeExtractedNonBbmReceiptData(json.extracted || {});
      const fallbackEvaluation = evaluateNonBbmReceiptVerification(extracted, params.nominalInput);
      const serverEval =
        json.evaluation && typeof json.evaluation === 'object' ? json.evaluation : null;
      const evaluation: NonBbmVerificationEvaluation = serverEval
        ? {
            ...fallbackEvaluation,
            ...serverEval,
            items: Array.isArray(serverEval.items)
              ? serverEval.items
              : fallbackEvaluation.items,
            hasTollDuplicate: Boolean(
              serverEval.hasTollDuplicate ?? json.hasTollDuplicate ?? fallbackEvaluation.hasTollDuplicate
            ),
            duplicateTollUids: Array.isArray(serverEval.duplicateTollUids)
              ? serverEval.duplicateTollUids
              : Array.isArray(json.duplicateTollUids)
                ? json.duplicateTollUids
                : fallbackEvaluation.duplicateTollUids,
            tollSignatures: Array.isArray(serverEval.tollSignatures)
              ? serverEval.tollSignatures
              : fallbackEvaluation.tollSignatures,
            tollSignaturesJoined:
              typeof serverEval.tollSignaturesJoined === 'string'
                ? serverEval.tollSignaturesJoined
                : typeof json.noTransaksiBBM === 'string'
                  ? json.noTransaksiBBM
                  : fallbackEvaluation.tollSignaturesJoined,
          }
        : fallbackEvaluation;

      return {
        success: true,
        nonBbmVerified:
          typeof json.nonBbmVerified === 'string'
            ? json.nonBbmVerified
            : evaluation.nonBbmVerified,
        nonBbmDetail: typeof json.nonBbmDetail === 'string' ? json.nonBbmDetail : '',
        noTransaksiBBM:
          typeof json.noTransaksiBBM === 'string'
            ? json.noTransaksiBBM
            : evaluation.tollSignaturesJoined || '',
        hasTollDuplicate: Boolean(json.hasTollDuplicate ?? evaluation.hasTollDuplicate),
        duplicateTollUids: Array.isArray(json.duplicateTollUids)
          ? json.duplicateTollUids
          : evaluation.duplicateTollUids || [],
        persistedToSheet: Boolean(json.persistedToSheet),
        kategoriSynced: Boolean(json.kategoriSynced),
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
    console.warn('[verifyNonBbmReceiptOnServer] Non-blocking fallback:', err?.message || err);
    return {
      success: false,
      skipped: true,
      nonBbmVerified: '',
      reason: err?.name === 'AbortError' ? 'Waktu pemeriksaan habis' : 'Pemeriksaan otomatis tidak tersedia',
    };
  }
}

/**
 * Post-Save Background AI Verification for Non-BBM receipts:
 * Runs strictly AFTER the UsageReportItem row and receipt photo are saved to Drive & Sheets.
 * Results are stored silently for Administrator Dashboard monitoring without disrupting User/Manager/Finance flows.
 */
export function triggerPostSaveNonBbmVerification(
  params: VerifyNonBbmReceiptClientRequest & {
    itemId: string;
    spreadsheetId?: string;
    onVerified?: (
      nonBbmVerified: string,
      persistedToSheet: boolean,
      nonBbmDetail?: string,
      noTransaksiBBM?: string
    ) => void;
  }
): void {
  void (async () => {
    let kategoriSynced = false;
    try {
      const requestPayload: VerifyNonBbmReceiptClientRequest = {
        ...params,
        itemId: params.itemId,
        spreadsheetId: params.spreadsheetId,
        persistToSheet: true,
      };

      let res = await verifyNonBbmReceiptOnServer(requestPayload, {
        timeoutMs: 55000,
        keepalive: true,
      });

      if ((!res.success || !res.nonBbmVerified) && (params.fileId || params.imageUrl || params.file)) {
        await new Promise((r) => setTimeout(r, 2500));
        const retryPayload: VerifyNonBbmReceiptClientRequest =
          params.fileId || params.imageUrl
            ? { ...requestPayload, file: null }
            : requestPayload;
        res = await verifyNonBbmReceiptOnServer(retryPayload, {
          timeoutMs: 55000,
          keepalive: true,
        });
      }

      if (res.success && res.nonBbmVerified) {
        params.onVerified?.(
          res.nonBbmVerified,
          Boolean(res.persistedToSheet),
          res.nonBbmDetail || '',
          res.noTransaksiBBM || undefined
        );
      }

      kategoriSynced = Boolean(res.kategoriSynced);
    } catch (err) {
      console.warn('[triggerPostSaveNonBbmVerification] Background verification error:', err);
    } finally {
      if (params.syncKategoriLaporan && params.itemId && params.requestId && !kategoriSynced) {
        try {
          const { triggerKategoriLaporanSyncForItem } = await import('./kategoriLaporanClient');
          triggerKategoriLaporanSyncForItem({
            spreadsheetId: params.spreadsheetId,
            mode: 'LAYER1_FALLBACK',
            onlyIfTracked: params.syncKategoriLaporan === 'IF_TRACKED',
            item: {
              id: params.itemId,
              requestId: params.requestId,
              tanggalPenggunaan: params.tanggalInput || '',
              nominal: Number(params.nominalInput) || 0,
              keterangan: params.keteranganInput || '',
              buktiUrl: params.imageUrl || '',
              buktiFileId: params.fileId || '',
              statusManager: 'PENDING' as any,
              managerComment: '',
              statusAdmin: 'PENDING' as any,
              adminComment: '',
              updatedAt: '',
              isBBM: false,
            },
          });
        } catch (fallbackErr) {
          console.warn('[triggerPostSaveNonBbmVerification] KategoriLaporan fallback trigger error:', fallbackErr);
        }
      }
    }
  })();
}
