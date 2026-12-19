/**
 * Temporary Google Drive Ownership Transfer Client Service
 * Two-stage consumer Gmail ownership transfer (pendingOwner -> accept):
 *   Stage 1: ops.depotel@gmail.com (server OAuth) proposes tjatur.sadono@gmail.com as pendingOwner.
 *   Stage 2: tjatur.sadono@gmail.com (browser GIS token, non-persisted) accepts ownership per batch.
 * Zero file duplication, zero File ID changes, zero broken Google Sheet links.
 */

import { apiFetch } from './apiClient';

export const TRANSFER_SOURCE_OWNER_EMAIL = 'ops.depotel@gmail.com';
export const TRANSFER_TARGET_OWNER_EMAIL = 'tjatur.sadono@gmail.com';
// Pinned explicitly to the folder undergoing ownership transfer (independent of backup target swap)
export const TRANSFER_DEFAULT_FOLDER_ID = '1axGyHaV09gwEEbKan5b_0FAu8J4TJT-l';

export interface TransferFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
}

export interface TransferScanResponse {
  success: boolean;
  folderId: string;
  folderName: string;
  activeAccountEmail: string | null;
  activeAuthMode: string;
  sourceOwnerEmail: string;
  targetOwnerEmail: string;
  counts: {
    total: number;
    ownedBySource: number;
    alreadyOwnedByTarget: number;
    otherOwner: number;
  };
  sourceFiles: TransferFileItem[];
  targetFilesSample: TransferFileItem[];
  otherOwnerSample: Array<TransferFileItem & { ownerEmail: string }>;
  error?: string;
}

export interface TransferProposeItemResult {
  fileId: string;
  status: 'PROPOSED' | 'ALREADY_PENDING' | 'ALREADY_OWNER' | 'SKIPPED_NOT_OWNER' | 'RATE_LIMITED' | 'FAILED';
  message?: string;
}

export interface TransferProposeBatchResponse {
  success: boolean;
  activeAccountEmail: string | null;
  processed: number;
  proposed: number;
  alreadyPending: number;
  alreadyOwner: number;
  skipped: number;
  failed: number;
  rateLimited: boolean;
  results: TransferProposeItemResult[];
  error?: string;
}

export interface AcceptOwnershipItemResult {
  fileId: string;
  status: 'ACCEPTED' | 'ALREADY_OWNER' | 'NOT_PENDING' | 'TOKEN_EXPIRED' | 'RATE_LIMITED' | 'FAILED';
  message?: string;
}

export interface PendingDiscoveryResponse {
  files: TransferFileItem[];
  tokenExpired: boolean;
  rateLimited: boolean;
  error?: string;
}

function isDriveRateLimitError(status: number, bodyText: string): boolean {
  if (status === 429) return true;
  if (status === 403 && /rateLimitExceeded|userRateLimitExceeded|sharingRateLimitExceeded|quotaExceeded/i.test(bodyText)) {
    return true;
  }
  return false;
}

export async function scanFolderForOwnershipTransfer(params?: {
  folderId?: string;
  sourceOwnerEmail?: string;
  targetOwnerEmail?: string;
  includeSpreadsheets?: boolean;
}): Promise<TransferScanResponse> {
  const res = await apiFetch('/api/google/transfer-ownership/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      folderId: params?.folderId || TRANSFER_DEFAULT_FOLDER_ID,
      sourceOwnerEmail: params?.sourceOwnerEmail || TRANSFER_SOURCE_OWNER_EMAIL,
      targetOwnerEmail: params?.targetOwnerEmail || TRANSFER_TARGET_OWNER_EMAIL,
      includeSpreadsheets: params?.includeSpreadsheets !== false
    })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || `Gagal memindai folder Drive (HTTP ${res.status}).`);
  }
  return data as TransferScanResponse;
}

export async function proposeOwnershipTransferBatch(params: {
  fileIds: string[];
  sourceOwnerEmail?: string;
  targetOwnerEmail?: string;
}): Promise<TransferProposeBatchResponse> {
  const res = await apiFetch('/api/google/transfer-ownership/propose-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileIds: params.fileIds,
      sourceOwnerEmail: params.sourceOwnerEmail || TRANSFER_SOURCE_OWNER_EMAIL,
      targetOwnerEmail: params.targetOwnerEmail || TRANSFER_TARGET_OWNER_EMAIL
    })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || `Gagal mengajukan transfer kepemilikan (HTTP ${res.status}).`);
  }
  return data as TransferProposeBatchResponse;
}

/**
 * Verifies the Google Drive account email for a browser OAuth access token.
 */
export async function verifyGoogleDriveTokenEmail(token: string): Promise<string | null> {
  if (!token) return null;
  try {
    const res = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const email = String(data?.user?.emailAddress || '').trim().toLowerCase();
    return email || null;
  } catch {
    return null;
  }
}

/**
 * Lists files inside the target folder where the authenticated target user is NOT yet owner
 * (candidates for Stage 2 pendingOwner acceptance, even across page refreshes).
 */
export async function discoverTargetAcceptCandidates(params: {
  targetToken: string;
  folderId: string;
  targetOwnerEmail?: string;
}): Promise<PendingDiscoveryResponse> {
  const targetEmail = (params.targetOwnerEmail || TRANSFER_TARGET_OWNER_EMAIL).trim().toLowerCase();
  if (!/^[a-zA-Z0-9_-]{10,120}$/.test(params.folderId)) {
    return { files: [], tokenExpired: false, rateLimited: false, error: 'Folder ID Google Drive tidak valid.' };
  }
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(targetEmail)) {
    return { files: [], tokenExpired: false, rateLimited: false, error: 'Email akun tujuan tidak valid.' };
  }
  const files: TransferFileItem[] = [];
  let pageToken: string | undefined;

  try {
    do {
      const qs = new URLSearchParams({
        q: `'${params.folderId}' in parents and not '${targetEmail}' in owners and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
        fields: 'nextPageToken, files(id, name, mimeType, size)',
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true'
      });
      if (pageToken) qs.set('pageToken', pageToken);

      const res = await fetch(`https://www.googleapis.com/drive/v3/files?${qs.toString()}`, {
        headers: { Authorization: `Bearer ${params.targetToken}` }
      });

      if (res.status === 401) {
        return { files: [], tokenExpired: true, rateLimited: false, error: 'Sesi login Google sudah kedaluwarsa.' };
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        if (isDriveRateLimitError(res.status, text)) {
          return { files, tokenExpired: false, rateLimited: true, error: 'Batas kecepatan Google Drive tercapai sementara.' };
        }
        return { files, tokenExpired: false, rateLimited: false, error: `Gagal memuat daftar file (HTTP ${res.status}).` };
      }

      const data = await res.json();
      const batch = Array.isArray(data?.files) ? data.files : [];
      for (const f of batch) {
        if (f?.id) {
          files.push({
            id: f.id,
            name: f.name || f.id,
            mimeType: f.mimeType || 'application/octet-stream',
            size: f.size
          });
        }
      }
      pageToken = data?.nextPageToken || undefined;
    } while (pageToken);

    return { files, tokenExpired: false, rateLimited: false };
  } catch (err: any) {
    return {
      files,
      tokenExpired: false,
      rateLimited: false,
      error: err?.message || 'Koneksi terganggu saat memindai file.'
    };
  }
}

/**
 * Accepts pending ownership transfer for a single file using the target account's OAuth token.
 */
async function acceptSingleFileOwnership(
  targetToken: string,
  fileId: string,
  targetEmail: string
): Promise<AcceptOwnershipItemResult> {
  try {
    const listRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true&fields=permissions(id,emailAddress,role,pendingOwner)`,
      {
        headers: { Authorization: `Bearer ${targetToken}` }
      }
    );

    if (listRes.status === 401) {
      return { fileId, status: 'TOKEN_EXPIRED', message: 'Token kedaluwarsa (HTTP 401).' };
    }

    if (!listRes.ok) {
      const txt = await listRes.text().catch(() => '');
      if (isDriveRateLimitError(listRes.status, txt)) {
        return { fileId, status: 'RATE_LIMITED', message: 'Batas kecepatan Google Drive tercapai.' };
      }
      return { fileId, status: 'FAILED', message: `Gagal membaca izin file (HTTP ${listRes.status}).` };
    }

    const listData = await listRes.json();
    const perms: any[] = Array.isArray(listData?.permissions) ? listData.permissions : [];
    const targetPerm = perms.find(
      (p) => String(p?.emailAddress || '').trim().toLowerCase() === targetEmail
    );

    if (!targetPerm) {
      return { fileId, status: 'NOT_PENDING', message: 'Belum diajukan transfer ke akun tujuan.' };
    }
    if (String(targetPerm.role || '').toLowerCase() === 'owner') {
      return { fileId, status: 'ALREADY_OWNER' };
    }
    if (targetPerm.pendingOwner !== true) {
      return { fileId, status: 'NOT_PENDING', message: 'Status belum pendingOwner.' };
    }

    const updateRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(targetPerm.id)}?transferOwnership=true&supportsAllDrives=true&fields=id,role,emailAddress`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${targetToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ role: 'owner' })
      }
    );

    if (updateRes.status === 401) {
      return { fileId, status: 'TOKEN_EXPIRED', message: 'Token kedaluwarsa (HTTP 401).' };
    }

    if (!updateRes.ok) {
      const txt = await updateRes.text().catch(() => '');
      if (isDriveRateLimitError(updateRes.status, txt)) {
        return { fileId, status: 'RATE_LIMITED', message: 'Batas kecepatan Google Drive tercapai.' };
      }
      let msg = `HTTP ${updateRes.status}`;
      try {
        const parsed = JSON.parse(txt);
        if (parsed?.error?.message) msg = parsed.error.message;
      } catch {
        if (txt) msg = txt.slice(0, 180);
      }
      return { fileId, status: 'FAILED', message: msg };
    }

    return { fileId, status: 'ACCEPTED' };
  } catch (err: any) {
    return { fileId, status: 'FAILED', message: err?.message || 'Koneksi gagal.' };
  }
}

/**
 * Accepts pending ownership transfers for a batch of files with controlled concurrency (3 workers).
 */
export async function acceptOwnershipTransferBatch(params: {
  targetToken: string;
  fileIds: string[];
  targetOwnerEmail?: string;
  concurrency?: number;
}): Promise<{
  results: AcceptOwnershipItemResult[];
  tokenExpired: boolean;
  rateLimited: boolean;
}> {
  const targetEmail = (params.targetOwnerEmail || TRANSFER_TARGET_OWNER_EMAIL).trim().toLowerCase();
  const concurrency = Math.max(1, Math.min(5, params.concurrency || 3));
  const results: AcceptOwnershipItemResult[] = [];
  let tokenExpired = false;
  let rateLimited = false;
  let cursor = 0;

  const workers = Array.from({ length: Math.min(concurrency, params.fileIds.length) }, async () => {
    while (cursor < params.fileIds.length && !tokenExpired && !rateLimited) {
      const idx = cursor++;
      const fId = params.fileIds[idx];
      const res = await acceptSingleFileOwnership(params.targetToken, fId, targetEmail);
      results.push(res);
      if (res.status === 'TOKEN_EXPIRED') {
        tokenExpired = true;
      } else if (res.status === 'RATE_LIMITED') {
        rateLimited = true;
      }
    }
  });

  await Promise.all(workers);

  return { results, tokenExpired, rateLimited };
}
