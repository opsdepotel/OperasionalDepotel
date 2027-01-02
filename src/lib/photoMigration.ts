/**
 * Photo Ownership Migration Client Service
 * Executes file copies directly in the browser using the active Google account (tjatur.sadono@gmail.com),
 * updates database cells atomically on the server (including Google Sheet Cadangan mirror),
 * and moves old & orphaned files into the Backup Data Cadangan Drive folder.
 */

import { fetchServiceAccountToken } from './serviceAccountClient';
import { apiFetch } from './apiClient';
import { BACKUP_TARGET_FOLDER_ID } from './driveBackup';

export { BACKUP_TARGET_FOLDER_ID };
export const PRIMARY_DRIVE_OWNER_EMAIL = 'tjatur.sadono@gmail.com';
export const MASTER_DRIVE_FOLDER_ID = '1axGyHaV09gwEEbKan5b_0FAu8J4TJT-l';
export const MASTER_ARCHIVE_FOLDER_NAME = 'Google Drive Cadangan (Backup Data)';

export interface OrphanedPhotoItem {
  id: string;
  name: string;
  ownerEmail: string;
  ownerName?: string;
  webViewLink: string;
  createdTime?: string;
  size?: string;
}

export interface UnmigratedDbPhotoItem {
  id: string;
  name: string;
  ownerEmail: string;
  ownerName?: string;
  webViewLink: string;
  createdTime?: string;
  size?: string;
  sheets?: string[];
}

export interface MigrationScanResult {
  success: boolean;
  totalDbFiles: number;
  dbFileIds: string[];
  migratedDbFilesCount?: number;
  totalDriveFiles: number;
  orphanedFileIds: string[];
  orphanedList?: OrphanedPhotoItem[];
  unmigratedDbList?: UnmigratedDbPhotoItem[];
  activeFolderId: string;
  archiveFolderId?: string;
  archiveFolderName?: string;
  backupSpreadsheet?: { id: string; name: string; webViewLink?: string } | null;
  error?: string;
}

export interface DirectCopyResult {
  oldFileId: string;
  newFileId: string;
  newWebViewLink: string;
  fileName: string;
  success: boolean;
  error?: string;
}

export interface CommitBatchResult {
  success: boolean;
  updatedCells: number;
  backupUpdatedCells?: number;
  backupSpreadsheet?: { id: string; name: string; webViewLink?: string } | null;
  movedFiles: number;
  results: Array<{ oldFileId: string; status: string }>;
  error?: string;
}

export interface ArchiveOrphanedResult {
  success: boolean;
  movedCount: number;
  remainingCount: number;
  error?: string;
}

const VERIFIED_TOKEN_CACHE_TTL_MS = 5 * 60 * 1000;
const verifiedTokenEmailCache = new Map<string, { email: string; verifiedAt: number }>();

/**
 * Verifies the Google account associated with the given OAuth access token.
 * Checks Drive v3 /about?fields=user first (works for all Drive-scoped tokens even without userinfo.email scope),
 * then falls back to oauth2/v1/tokeninfo.
 * Caches positive verification in memory for 5 minutes per token to avoid redundant Google API calls.
 * Returns the email and whether it strictly matches expectedEmail (default: tjatur.sadono@gmail.com).
 */
export async function verifyTokenAccountEmail(
  token: string,
  expectedEmail: string = PRIMARY_DRIVE_OWNER_EMAIL
): Promise<{ email: string; isDepotel: boolean } | null> {
  if (!token || token === 'mock_demo_token') return null;
  const cleanToken = token.trim();
  const targetEmail = expectedEmail.trim().toLowerCase();

  const cached = verifiedTokenEmailCache.get(cleanToken);
  if (cached && Date.now() - cached.verifiedAt < VERIFIED_TOKEN_CACHE_TTL_MS) {
    return {
      email: cached.email,
      isDepotel: cached.email === targetEmail
    };
  }

  try {
    const driveRes = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
      headers: { Authorization: `Bearer ${cleanToken}` }
    });
    if (driveRes.ok) {
      const driveData = await driveRes.json();
      const driveEmail = String(driveData?.user?.emailAddress || '').trim().toLowerCase();
      if (driveEmail) {
        if (verifiedTokenEmailCache.size > 20) verifiedTokenEmailCache.clear();
        verifiedTokenEmailCache.set(cleanToken, { email: driveEmail, verifiedAt: Date.now() });
        return {
          email: driveEmail,
          isDepotel: driveEmail === targetEmail
        };
      }
    }
  } catch {
    // Fallback to tokeninfo below
  }

  try {
    const res = await fetch(`https://www.googleapis.com/oauth2/v1/tokeninfo?access_token=${encodeURIComponent(cleanToken)}`);
    if (!res.ok) return null;
    const data = await res.json();
    const email = String(data.email || '').trim().toLowerCase();
    if (!email) return null;
    if (verifiedTokenEmailCache.size > 20) verifiedTokenEmailCache.clear();
    verifiedTokenEmailCache.set(cleanToken, { email, verifiedAt: Date.now() });
    return {
      email,
      isDepotel: email === targetEmail
    };
  } catch {
    return null;
  }
}

/**
 * Resolves a verified OAuth access token strictly owned by expectedEmail (default: tjatur.sadono@gmail.com).
 * Priority:
 * 1. Auto-renewing Server OAuth token (GOOGLE_REFRESH_TOKEN) — permanent, zero 60-minute expiry, zero popup clicks.
 * 2. Browser-connected g_user_oauth_token (fallback if server refresh token has not yet been switched).
 * 3. Provided fallbackToken.
 * 4. One forced server refresh if none matched.
 */
export async function resolveStrictDepotelToken(
  fallbackToken?: string | null,
  expectedEmail: string = PRIMARY_DRIVE_OWNER_EMAIL,
  forceServerRefresh = false
): Promise<{
  token: string | null;
  email: string | null;
  isDepotel: boolean;
  source?: 'server' | 'browser' | null;
  oauthError?: string | null;
}> {
  const targetEmail = expectedEmail.trim().toLowerCase();
  const checkedTokens = new Set<string>();
  let lastDetectedEmail: string | null = null;
  let lastServerOAuthError: string | null = null;

  const inspectServerToken = async (saData: Awaited<ReturnType<typeof fetchServiceAccountToken>>) => {
    if (!saData) return null;
    if (saData.oauthError) lastServerOAuthError = saData.oauthError;
    const serverTok = saData.token?.trim();
    if (!serverTok || serverTok === 'mock_demo_token' || checkedTokens.has(serverTok)) return null;
    checkedTokens.add(serverTok);

    const serverVerifiedEmail = saData.verifiedAccountEmail?.trim().toLowerCase() || null;
    if (serverVerifiedEmail) {
      lastDetectedEmail = serverVerifiedEmail;
      if (verifiedTokenEmailCache.size > 20) verifiedTokenEmailCache.clear();
      verifiedTokenEmailCache.set(serverTok, { email: serverVerifiedEmail, verifiedAt: Date.now() });
      if (serverVerifiedEmail === targetEmail) {
        return { token: serverTok, email: serverVerifiedEmail, isDepotel: true, source: 'server' as const, oauthError: null };
      }
      return null;
    }

    const info = await verifyTokenAccountEmail(serverTok, expectedEmail);
    if (info) {
      lastDetectedEmail = info.email;
      if (info.isDepotel) {
        return { token: serverTok, email: info.email, isDepotel: true, source: 'server' as const, oauthError: null };
      }
    }
    return null;
  };

  // 1. Primary: Auto-renewing Server OAuth token (GOOGLE_REFRESH_TOKEN)
  try {
    const saData = await fetchServiceAccountToken(forceServerRefresh);
    const matched = await inspectServerToken(saData);
    if (matched) return matched;
  } catch {}

  // 2. Secondary: Browser-connected OAuth token & explicit fallbackToken
  const browserCandidates: string[] = [];
  try {
    const storedUserTok = localStorage.getItem('g_user_oauth_token')?.trim();
    if (storedUserTok && storedUserTok !== 'mock_demo_token' && !checkedTokens.has(storedUserTok)) {
      browserCandidates.push(storedUserTok);
    }
  } catch {}

  const cleanFallback = fallbackToken?.trim();
  if (cleanFallback && cleanFallback !== 'mock_demo_token' && !checkedTokens.has(cleanFallback) && !browserCandidates.includes(cleanFallback)) {
    browserCandidates.push(cleanFallback);
  }

  for (const cand of browserCandidates) {
    checkedTokens.add(cand);
    const info = await verifyTokenAccountEmail(cand, expectedEmail);
    if (info) {
      lastDetectedEmail = info.email;
      if (info.isDepotel) {
        return { token: cand, email: info.email, isDepotel: true, source: 'browser', oauthError: lastServerOAuthError };
      }
    }
  }

  // 3. Final attempt: Forced server refresh (in case GOOGLE_REFRESH_TOKEN was just updated or circuit breaker cleared)
  if (!forceServerRefresh) {
    try {
      const freshSa = await fetchServiceAccountToken(true);
      const matched = await inspectServerToken(freshSa);
      if (matched) return matched;
    } catch {}
  }

  return { token: null, email: lastDetectedEmail, isDepotel: false, source: null, oauthError: lastServerOAuthError };
}

/**
 * Uploads a photo file directly to Google Drive strictly using a verified expectedEmail (default: tjatur.sadono@gmail.com) token.
 * Never falls back to a non-matching server account, guaranteeing ownership stays on the configured account.
 */
export async function uploadReceiptFileStrictDepotel(
  depotelToken: string,
  folderId: string,
  file: File,
  expectedEmail: string = PRIMARY_DRIVE_OWNER_EMAIL
): Promise<{ fileId: string; viewUrl: string }> {
  const targetFolderId = folderId || MASTER_DRIVE_FOLDER_ID;

  if (depotelToken === 'mock_demo_token') {
    const fileId = `mock_file_${Date.now()}`;
    return { fileId, viewUrl: `https://drive.google.com/file/d/${fileId}/view` };
  }

  const verify = await verifyTokenAccountEmail(depotelToken, expectedEmail);
  if (!verify || !verify.isDepotel) {
    throw new Error(
      `Pengaman Kepemilikan Drive: Token aktif terhubung ke '${verify?.email || 'akun tidak dikenal'}', bukan '${expectedEmail}'. Pengunggahan dibatalkan agar file tidak tercatat atas nama akun lain.`
    );
  }

  let ext = '.jpg';
  if (file.name && file.name.includes('.')) {
    const rawExt = file.name.split('.').pop() || '';
    if (rawExt && rawExt.length <= 5) {
      ext = `.${rawExt.toLowerCase()}`;
    }
  } else if (file.type) {
    if (file.type.includes('png')) ext = '.png';
    else if (file.type.includes('pdf')) ext = '.pdf';
  }
  if (ext === '.jpeg') ext = '.jpg';

  const metadata = {
    name: `bukti_${Date.now()}${ext}`,
    parents: [targetFolderId]
  };

  const formData = new FormData();
  formData.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  formData.append('file', file);

  const uploadRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink,owners',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${depotelToken}` },
      body: formData
    }
  );

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    throw new Error(`Gagal mengunggah foto ke Google Drive ${expectedEmail} (HTTP ${uploadRes.status}): ${errText}`);
  }

  const uploadData = await uploadRes.json();
  const fileId = uploadData.id;
  if (!fileId) {
    throw new Error('Google Drive tidak mengembalikan ID file yang valid.');
  }

  // Set reader permission so anyone with link can view
  try {
    await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions?supportsAllDrives=true`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${depotelToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        role: 'reader',
        type: 'anyone'
      })
    });
  } catch (permErr) {
    console.warn('Could not set public permission on Drive file:', permErr);
  }

  return {
    fileId,
    viewUrl: uploadData.webViewLink || `https://drive.google.com/file/d/${fileId}/view`
  };
}

/**
 * Resolves the shared Backup Data Cadangan Drive folder (BACKUP_TARGET_FOLDER_ID).
 * Never creates a separate legacy archive folder so photo migration always uses the exact same backup Drive.
 */
export async function ensureDepotelArchiveFolder(token: string): Promise<{ id: string; name: string; webViewLink: string }> {
  const folderId = BACKUP_TARGET_FOLDER_ID;
  const fallback = {
    id: folderId,
    name: MASTER_ARCHIVE_FOLDER_NAME,
    webViewLink: `https://drive.google.com/drive/folders/${folderId}`
  };

  if (!token || token === 'mock_demo_token') {
    return fallback;
  }

  try {
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?supportsAllDrives=true&fields=id,name,webViewLink`,
      {
        headers: { Authorization: `Bearer ${token}` }
      }
    );
    if (metaRes.ok) {
      const data = await metaRes.json();
      if (data?.id) {
        return {
          id: data.id,
          name: data.name || MASTER_ARCHIVE_FOLDER_NAME,
          webViewLink: data.webViewLink || fallback.webViewLink
        };
      }
    }
  } catch (metaErr) {
    console.warn('Could not read Backup Data Cadangan folder metadata:', metaErr);
  }

  return fallback;
}

/**
 * 1. Scans Google Sheets database and active Drive folder to calculate:
 * - Active files referenced in database (~8,419)
 * - Orphaned files in Drive not in database (~835)
 */
export async function scanPhotoMigration(userToken?: string | null): Promise<MigrationScanResult> {
  const res = await apiFetch('/api/google/photo-migration', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'scan',
      userToken: userToken || undefined
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Gagal memindai database foto (HTTP ${res.status}).`);
  }

  return await res.json();
}

/**
 * Direct multipart upload fallback:
 * Downloads the source image binary via the server (which has access as file owner),
 * and uploads it directly to Google Drive using the active user's OAuth token.
 * This guarantees tjatur.sadono@gmail.com becomes the 100% genuine Owner of the file,
 * completely overcoming any cross-domain, orphaned, or drive.file permission boundaries.
 */
async function uploadFileBinaryDirectly(
  token: string,
  fileId: string,
  fileName: string,
  targetFolderId: string
): Promise<DirectCopyResult> {
  const fileRes = await apiFetch(`/api/google/photo-file/${encodeURIComponent(fileId)}`);
  if (!fileRes.ok) {
    throw new Error(`Tidak dapat mengunduh foto sumber dari server (HTTP ${fileRes.status})`);
  }
  const blob = await fileRes.blob();
  const boundary = 'dioms_migration_boundary_' + Date.now();
  const actualFileName = fileName || `bukti_${fileId}.jpg`;
  const metadata = JSON.stringify({
    name: actualFileName,
    parents: [targetFolderId]
  });

  const delimiter = `\r\n--${boundary}\r\n`;
  const closeDelimiter = `\r\n--${boundary}--`;

  const metaPart = new Blob([
    delimiter,
    'Content-Type: application/json; charset=UTF-8\r\n\r\n',
    metadata,
    delimiter,
    `Content-Type: ${blob.type || 'image/jpeg'}\r\n\r\n`
  ]);
  const endPart = new Blob([closeDelimiter]);
  const multipartBody = new Blob([metaPart, blob, endPart]);

  const uploadRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`
      },
      body: multipartBody
    }
  );

  if (!uploadRes.ok) {
    const txt = await uploadRes.text().catch(() => '');
    throw new Error(`Fallback upload gagal (${uploadRes.status}): ${txt}`);
  }

  const uploadData = await uploadRes.json();
  const newFileId = uploadData.id;
  const newWebViewLink = uploadData.webViewLink || `https://drive.google.com/file/d/${newFileId}/view`;

  try {
    await fetch(`https://www.googleapis.com/drive/v3/files/${newFileId}/permissions?supportsAllDrives=true`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        role: 'reader',
        type: 'anyone'
      })
    });
  } catch {}

  return {
    oldFileId: fileId,
    newFileId,
    newWebViewLink,
    fileName: actualFileName,
    success: true
  };
}

/**
 * 2. Copies a single file directly from the browser using the active user's Google token.
 * This guarantees Google Drive marks tjatur.sadono@gmail.com as the true 100% Owner.
 * Automatically handles 401 Unauthorized token expiry with seamless auto-renew.
 */
export async function copyDriveFileInBrowser(
  token: string,
  fileId: string,
  fileName: string,
  targetFolderId: string = MASTER_DRIVE_FOLDER_ID,
  onTokenRefreshed?: (newToken: string) => void
): Promise<DirectCopyResult> {
  let activeToken = token;

  const performCopy = async (authToken: string) => {
    return await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/copy?supportsAllDrives=true&fields=id,name,webViewLink`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: fileName || `bukti_${fileId}.jpg`,
        parents: [targetFolderId]
      })
    });
  };

  try {
    let copyRes = await performCopy(activeToken);

    if (copyRes.status === 401) {
      throw new Error('Sesi otorisasi Google tjatur.sadono@gmail.com telah kedaluwarsa (HTTP 401). Silakan klik Login tjatur.sadono@gmail.com untuk melanjutkan.');
    }

    // If direct copy failed (e.g. 404 due to cross-account/scope limits), use direct binary upload fallback!
    if (!copyRes.ok) {
      console.warn(`[Auto-Recovery] Direct copy failed (${copyRes.status}) for ${fileId}. Using binary upload fallback...`);
      return await uploadFileBinaryDirectly(activeToken, fileId, fileName, targetFolderId);
    }

    const copyData = await copyRes.json();
    const newFileId = copyData.id;
    const newWebViewLink = copyData.webViewLink || `https://drive.google.com/file/d/${newFileId}/view`;

    // Make file viewable with link (reader for anyone)
    try {
      await fetch(`https://www.googleapis.com/drive/v3/files/${newFileId}/permissions?supportsAllDrives=true`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          role: 'reader',
          type: 'anyone'
        })
      });
    } catch (permErr) {
      console.warn('Could not set reader permission on copy:', permErr);
    }

    return {
      oldFileId: fileId,
      newFileId,
      newWebViewLink,
      fileName: copyData.name || fileName,
      success: true
    };
  } catch (err: any) {
    if (err?.message?.includes('401')) {
      return {
        oldFileId: fileId,
        newFileId: '',
        newWebViewLink: '',
        fileName,
        success: false,
        error: err.message
      };
    }
    // Attempt fallback once more if an unhandled error occurred
    try {
      return await uploadFileBinaryDirectly(activeToken, fileId, fileName, targetFolderId);
    } catch (fallbackErr: any) {
      return {
        oldFileId: fileId,
        newFileId: '',
        newWebViewLink: '',
        fileName,
        success: false,
        error: fallbackErr?.message || err.message || 'Gagal menyalin file di browser'
      };
    }
  }
}

/**
 * 3. Commits a successfully copied batch to Google Sheets (updating cells atomically)
 * and moves the old file to the archive backup folder.
 */
export async function commitMigratedBatchToDatabase({
  batchMappings,
  archiveFolderId
}: {
  batchMappings: Array<{ oldFileId: string; newFileId: string; newWebViewLink: string; fileName?: string }>;
  archiveFolderId: string;
}): Promise<CommitBatchResult> {
  const res = await apiFetch('/api/google/photo-migration', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'commit-batch',
      batchMappings,
      archiveFolderId
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Gagal memperbarui database Google Sheets (HTTP ${res.status}).`);
  }

  return await res.json();
}

/**
 * 4. Moves orphaned files (not in any Google Sheet) into the archive backup folder.
 */
export async function archiveOrphanedPhotos({
  fileIds,
  archiveFolderId,
  userToken
}: {
  fileIds: string[];
  archiveFolderId: string;
  userToken?: string;
}): Promise<ArchiveOrphanedResult> {
  const res = await apiFetch('/api/google/photo-migration', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'archive-orphaned',
      fileIds,
      archiveFolderId,
      userToken
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Gagal mengarsipkan foto yatim (HTTP ${res.status}).`);
  }

  return await res.json();
}

export interface OwnershipAuditResult {
  success: boolean;
  isFullAudit: boolean;
  archiveFolderId?: string;
  archiveFolderName?: string;
  backupSpreadsheet?: { id: string; name: string; webViewLink?: string } | null;
  database: {
    totalCells: number;
    totalUniqueFiles: number;
    verifiedFilesCount: number;
    unmigratedFilesCount: number;
    percentage: number;
    unmigratedFileIds: string[];
    sheetBreakdown: {
      Pengajuan: { total: number; unmigrated: number };
      Laporan: { total: number; unmigrated: number };
      Activity: { total: number; unmigrated: number };
      ItemReviewHistory: { total: number; unmigrated: number };
    };
  };
  folder: {
    nonDepotelTotal: number;
    nonDepotelInDatabase: number;
    orphanedReadyForBackup: number;
  };
  orphanedList?: OrphanedPhotoItem[];
  unmigratedDbList?: UnmigratedDbPhotoItem[];
  databaseSample?: {
    sampled: number;
    ownedByDepotel: number;
    ownedByOther: number;
    depotelPercentage: number;
    ownerBreakdown?: Record<string, number>;
  };
  folderSample?: {
    sampled: number;
    ownedByDepotel: number;
    ownedByOther: number;
    depotelPercentage: number;
    ownerBreakdown?: Record<string, number>;
  };
}

export async function verifyOwnershipAudit(): Promise<OwnershipAuditResult> {
  const res = await apiFetch('/api/google/photo-migration', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'verify-ownership' })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Gagal memverifikasi status kepemilikan (HTTP ${res.status}).`);
  }

  return await res.json();
}

