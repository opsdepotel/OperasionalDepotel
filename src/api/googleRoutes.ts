import crypto from 'crypto';
import express from 'express';
import { OAuth2Client } from 'google-auth-library';
import stream from 'stream';
import { Role } from '../types.js';
import { requireFirebaseAuth, requireRole } from './authMiddleware.js';
import { createLightDriveClient, createLightSheetsClient } from '../lib/googleRestClient.js';
import {
  getServerGoogleAuth,
  getServerAccessToken,
  getGoogleAuthStatus,
  getServiceAccountAuth,
  getServiceAccountStatus
} from '../lib/serverGoogleAuth.js';
import {
  GOOGLE_SHEETS_MIME,
  DriveFileBasic,
  MirrorSafetyGuardResult,
  PersistedMirrorBackupMeta,
  buildPhotoIdReplacementMap,
  computeIncrementalBackupCutoffIso,
  evaluateMirrorSafetyGuard,
  extractHistoricalPhotoIdMap,
  findFixedMirrorSpreadsheet,
  formatWibDateKey,
  getMirrorBackupSpreadsheetTitle,
  isValidGoogleDriveId,
  parseMirrorMetadataFromDescription,
  quoteSheetTabName,
  rewriteSheetRowsPhotoLinks,
  serializeMirrorMetadataToDescription,
} from '../lib/driveBackupMirrorLogic.js';

export const googleAuthRouter = express.Router();

const SERVER_BATCH_UPDATE_MAX_RANGES = 40;
const SERVER_BATCH_UPDATE_MAX_BYTES = 350 * 1024;
const SERVER_BATCH_UPDATE_MAX_ROWS_PER_SLICE = 1200;
const SERVER_TRANSIENT_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

async function executeChunkedServerValuesBatchUpdate(
  sheets: ReturnType<typeof createLightSheetsClient>,
  spreadsheetId: string,
  data: Array<{ range: string; values: any[][] }>,
  valueInputOption: 'RAW' | 'USER_ENTERED' = 'USER_ENTERED'
): Promise<void> {
  if (!Array.isArray(data) || data.length === 0) return;

  // 1. Expand oversized single-tab !A1 full-matrix entries into bounded row slices
  const normalizedEntries: Array<{ range: string; values: any[][] }> = [];
  for (const entry of data) {
    const rows = Array.isArray(entry.values) ? entry.values : [];
    const a1Match = String(entry.range || '').match(/^(.+)!A1$/i);
    if (a1Match && rows.length > 0) {
      const tabPrefix = a1Match[1];
      let startIdx = 0;
      while (startIdx < rows.length) {
        let endIdx = startIdx;
        let sliceBytes = 64 + tabPrefix.length;
        while (
          endIdx < rows.length &&
          endIdx - startIdx < SERVER_BATCH_UPDATE_MAX_ROWS_PER_SLICE
        ) {
          const rowBytes = JSON.stringify(rows[endIdx]).length + 2;
          if (endIdx > startIdx && sliceBytes + rowBytes > SERVER_BATCH_UPDATE_MAX_BYTES) {
            break;
          }
          sliceBytes += rowBytes;
          endIdx++;
        }
        normalizedEntries.push({
          range: `${tabPrefix}!A${startIdx + 1}`,
          values: rows.slice(startIdx, endIdx)
        });
        startIdx = endIdx;
      }
    } else {
      normalizedEntries.push(entry);
    }
  }

  // 2. Group normalized entries into bounded HTTP batchUpdate chunks
  const chunks: Array<Array<{ range: string; values: any[][] }>> = [];
  let currentChunk: Array<{ range: string; values: any[][] }> = [];
  let currentBytes = 64;

  for (const item of normalizedEntries) {
    const itemBytes = JSON.stringify(item).length + 2;
    if (
      currentChunk.length > 0 &&
      (currentChunk.length >= SERVER_BATCH_UPDATE_MAX_RANGES ||
        currentBytes + itemBytes > SERVER_BATCH_UPDATE_MAX_BYTES)
    ) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentBytes = 64;
    }
    currentChunk.push(item);
    currentBytes += itemBytes;
  }
  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  // 3. Execute sequentially with short transient retry on 429/5xx
  for (const chunk of chunks) {
    let attempt = 0;
    while (true) {
      try {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId,
          requestBody: {
            valueInputOption,
            data: chunk
          }
        });
        break;
      } catch (err: any) {
        const status = Number(err?.status || err?.code || err?.response?.status || 0);
        if (SERVER_TRANSIENT_STATUS_CODES.has(status) && attempt < 2) {
          const delayMs = attempt === 0 ? 600 : 1400;
          attempt++;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw err;
      }
    }
  }
}

/**
 * Returns overall Google Auth status on the server and live verified Google account details.
 */
googleAuthRouter.get('/status', async (req, res) => {
  try {
    const status = getGoogleAuthStatus();
    let verifiedAccount: { email?: string; displayName?: string; photoLink?: string } | null = null;

    try {
      const tokenResult = await getServerAccessToken();
      if (tokenResult.token) {
        const driveRes = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
          headers: { Authorization: `Bearer ${tokenResult.token}` },
          signal: AbortSignal.timeout(6000)
        });
        if (driveRes.ok) {
          const driveData = await driveRes.json();
          if (driveData?.user) {
            verifiedAccount = {
              email: driveData.user.emailAddress,
              displayName: driveData.user.displayName,
              photoLink: driveData.user.photoLink
            };
          }
        }
      }
    } catch (e) {
      // Non-blocking, fallback to static status
    }

    res.json({
      success: true,
      ...status,
      verifiedAccountEmail: verifiedAccount?.email || status.serviceAccountEmail || null,
      verifiedAccountName: verifiedAccount?.displayName || null,
      verifiedAccountPhoto: verifiedAccount?.photoLink || null
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message || 'Gagal memeriksa status Google Auth server.'
    });
  }
});

/**
 * Returns a valid OAuth Access Token from Server Refresh Token or Service Account.
 */
googleAuthRouter.get('/token', async (req, res) => {
  try {
    const tokenResult = await getServerAccessToken();
    if (!tokenResult.token) {
      return res.status(503).json({
        success: false,
        isConfigured: false,
        error: 'Google Auth (Refresh Token / Service Account) belum dikonfigurasi di server environment variables.'
      });
    }

    const status = getGoogleAuthStatus();
    res.json({
      success: true,
      token: tokenResult.token,
      accessToken: tokenResult.token,
      authMode: tokenResult.type,
      serviceAccountEmail: status.serviceAccountEmail
    });
  } catch (error: any) {
    console.error('Error generating Google token:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Gagal menghasilkan token dari Google Auth.'
    });
  }
});

/**
 * Streams photo file binary for cross-account browser migration fallback.
 */
googleAuthRouter.get('/photo-file/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    if (!fileId || fileId.includes('/') || fileId.includes('..')) {
      return res.status(400).send('Invalid file ID');
    }

    const authObj = await getServerGoogleAuth();
    if (!authObj) {
      return res.status(500).send('Server Google Auth unavailable');
    }

    const serviceDrive = createLightDriveClient(authObj.auth);
    
    // Get metadata for content-type
    const meta = await serviceDrive.files.get({
      fileId,
      fields: 'id, name, mimeType',
      supportsAllDrives: true
    }).catch(() => null);

    const streamRes = await serviceDrive.files.get(
      { fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'stream' }
    );

    res.setHeader('Content-Type', meta?.data?.mimeType || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    streamRes.data.pipe(res);
  } catch (err: any) {
    console.warn(`Could not serve photo binary for file ${req.params.fileId}:`, err?.message || err);
    res.status(404).send('Photo not found');
  }
});

/**
 * Generates OAuth Authorization URL for Admin to generate a GOOGLE_REFRESH_TOKEN
 */
googleAuthRouter.get('/oauth-auth-url', (req, res) => {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET;

    if (!clientId || !clientSecret) {
      return res.status(400).json({
        success: false,
        error: 'GOOGLE_CLIENT_ID dan GOOGLE_CLIENT_SECRET belum dikonfigurasi di Environment Variable.'
      });
    }

    const host = req.get('host') || 'localhost:3000';
    const protocol = req.protocol || 'http';
    const redirectUri = `${protocol}://${host}/api/google/oauth-callback`;

    const oauth2Client = new OAuth2Client(clientId, clientSecret, redirectUri);
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: [
        'https://www.googleapis.com/auth/drive',
        'https://www.googleapis.com/auth/drive.file',
        'https://www.googleapis.com/auth/spreadsheets'
      ]
    });

    res.json({
      success: true,
      authUrl,
      redirectUri
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err.message || 'Gagal membuat URL Otorisasi OAuth Google.'
    });
  }
});

/**
 * OAuth Callback endpoint to exchange code for Refresh Token
 */
googleAuthRouter.get('/oauth-callback', async (req, res) => {
  try {
    const code = req.query.code as string;
    if (!code) {
      return res.status(400).send('<h3>Error: Parameter "code" dari Google tidak ditemukan.</h3>');
    }

    const clientId = process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET;

    const host = req.get('host') || 'localhost:3000';
    const protocol = req.protocol || 'http';
    const redirectUri = `${protocol}://${host}/api/google/oauth-callback`;

    const oauth2Client = new OAuth2Client(clientId, clientSecret, redirectUri);
    const { tokens } = await oauth2Client.getToken(code);

    const refreshToken = tokens.refresh_token;

    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Google OAuth Refresh Token Generator</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          body { font-family: system-ui, sans-serif; background: #f8fafc; color: #0f172a; padding: 2rem; display: flex; justify-content: center; }
          .card { background: white; border-radius: 12px; border: 1px solid #e2e8f0; padding: 2rem; max-width: 600px; width: 100%; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1); }
          h2 { color: #1e293b; margin-top: 0; }
          .code-box { background: #0f172a; color: #38bdf8; padding: 1rem; border-radius: 8px; font-family: monospace; word-break: break-all; margin: 1rem 0; position: relative; }
          .btn { background: #0284c7; color: white; border: none; padding: 0.6rem 1.2rem; border-radius: 6px; font-weight: bold; cursor: pointer; text-decoration: none; display: inline-block; }
          .note { background: #f0fdf4; border: 1px solid #bbf7d0; color: #166534; padding: 1rem; border-radius: 8px; margin-top: 1rem; font-size: 0.9rem; }
        </style>
      </head>
      <body>
        <div class="card">
          <h2>✅ Refresh Token Berhasil Dihasilkan!</h2>
          <p>Salin <strong>GOOGLE_REFRESH_TOKEN</strong> di bawah ini dan tambahkan ke Environment Variable (di Vercel / .env file):</p>
          <div class="code-box" id="tokenBox">${refreshToken || tokens.access_token || 'Refresh Token tidak terbit (Coba hapus akses aplikasi di myaccount.google.com/permissions lalu coba lagi).'}</div>
          <button class="btn" onclick="navigator.clipboard.writeText(document.getElementById('tokenBox').innerText); alert('Refresh Token telah disalin!');">Salin Refresh Token</button>
          
          <div class="note">
            <strong>Langkah Selanjutnya:</strong><br>
            1. Buka Vercel Settings -> Environment Variables (atau file <code>.env</code>).<br>
            2. Set <code>GOOGLE_REFRESH_TOKEN=${refreshToken || ''}</code><br>
            3. Pengunggahan foto ke Google Drive akan berjalan otomatis permanen tanpa 60 menit expired.
          </div>
        </div>
      </body>
      </html>
    `);
  } catch (err: any) {
    res.status(500).send(`<h3>Gagal menukar kode otorisasi Google: ${err.message || err}</h3>`);
  }
});

/**
 * Upload file/receipt proxy using Server OAuth (Primary) or Service Account (Secondary) directly to Google Drive.
 */
googleAuthRouter.post('/upload-receipt', async (req, res) => {
  try {
    const authObj = await getServerGoogleAuth();
    if (!authObj) {
      return res.status(503).json({
        success: false,
        error: 'Google Auth tidak dapat memverifikasi token (invalid_grant atau belum dikonfigurasi). Silakan periksa GOOGLE_REFRESH_TOKEN.'
      });
    }

    const { folderId, base64Data, fileName, mimeType } = req.body;
    if (!base64Data) {
      return res.status(400).json({
        success: false,
        error: 'Parameter base64Data gambar bukti wajib diisi.'
      });
    }

    const drive = createLightDriveClient(authObj.auth);

    // Clean base64 data
    let cleanBase64 = base64Data;
    let actualMime = mimeType || 'image/jpeg';
    if (base64Data.startsWith('data:')) {
      const match = base64Data.match(/:(.*?);/);
      if (match) actualMime = match[1];
      cleanBase64 = base64Data.split(',')[1];
    }

    const buffer = Buffer.from(cleanBase64, 'base64');
    const bufferStream = new stream.PassThrough();
    bufferStream.end(buffer);

    const targetFolderId = folderId || '1axGyHaV09gwEEbKan5b_0FAu8J4TJT-l';
    const fileMetadata: any = {
      name: fileName || `bukti_${Date.now()}.jpg`,
    };
    if (targetFolderId) {
      fileMetadata.parents = [targetFolderId];
    }

    const fileMedia = {
      mimeType: actualMime,
      body: bufferStream
    };

    let fileId = '';
    let viewUrl = '';

    try {
      let file;
      let uploadedToParentFolder = Boolean(fileMetadata.parents && fileMetadata.parents.length > 0);
      try {
        file = await drive.files.create({
          requestBody: fileMetadata,
          media: fileMedia,
          supportsAllDrives: true,
          fields: 'id, webViewLink, webContentLink'
        });
      } catch (parentErr: any) {
        console.warn('Upload with parent folder failed, attempting Drive root upload:', parentErr.message || parentErr);
        uploadedToParentFolder = false;
        delete fileMetadata.parents;
        const rootStream = new stream.PassThrough();
        rootStream.end(buffer);
        file = await drive.files.create({
          requestBody: fileMetadata,
          media: { mimeType: actualMime, body: rootStream },
          supportsAllDrives: true,
          fields: 'id, webViewLink, webContentLink'
        });
      }

      fileId = file.data.id || '';
      viewUrl = file.data.webViewLink || (fileId ? `https://drive.google.com/file/d/${fileId}/view` : '');

      // Active parent folder already grants public reader inheritance (anyone: reader).
      // Only set per-file permission if upload fell back to Drive root (saves 1 Drive API call per upload).
      if (fileId && !uploadedToParentFolder) {
        try {
          await drive.permissions.create({
            fileId,
            supportsAllDrives: true,
            requestBody: {
              role: 'reader',
              type: 'anyone'
            }
          });
        } catch (permErr) {
          console.warn('Warning: Could not set public permission on uploaded file:', permErr);
        }
      }

      return res.json({
        success: true,
        fileId,
        viewUrl,
        storageMode: authObj.type
      });
    } catch (driveErr: any) {
      console.warn('Primary Drive API upload failed, attempting Service Account fallback:', driveErr.message || driveErr);

      // Fallback: If primary auth failed (e.g. OAuth missing drive scope or invalid_grant), attempt Service Account
      const saAuth = getServiceAccountAuth();
      if (saAuth) {
        try {
          const saDrive = createLightDriveClient(saAuth);
          const saMetadata: any = {
            name: fileName || `bukti_${Date.now()}.jpg`,
          };
          if (targetFolderId) {
            saMetadata.parents = [targetFolderId];
          }

          const saBufferStream = new stream.PassThrough();
          saBufferStream.end(buffer);

          let saFile;
          let saUploadedToParentFolder = Boolean(saMetadata.parents && saMetadata.parents.length > 0);
          try {
            saFile = await saDrive.files.create({
              requestBody: saMetadata,
              media: { mimeType: actualMime, body: saBufferStream },
              supportsAllDrives: true,
              fields: 'id, webViewLink, webContentLink'
            });
          } catch (saParentErr: any) {
            console.warn('Service Account upload with parent folder failed, attempting Drive root upload:', saParentErr.message || saParentErr);
            saUploadedToParentFolder = false;
            delete saMetadata.parents;
            const saRootStream = new stream.PassThrough();
            saRootStream.end(buffer);
            saFile = await saDrive.files.create({
              requestBody: saMetadata,
              media: { mimeType: actualMime, body: saRootStream },
              supportsAllDrives: true,
              fields: 'id, webViewLink, webContentLink'
            });
          }

          const saFileId = saFile.data.id || '';
          const saViewUrl = saFile.data.webViewLink || (saFileId ? `https://drive.google.com/file/d/${saFileId}/view` : '');

          if (saFileId && !saUploadedToParentFolder) {
            try {
              await saDrive.permissions.create({
                fileId: saFileId,
                supportsAllDrives: true,
                requestBody: {
                  role: 'reader',
                  type: 'anyone'
                }
              });
            } catch (permErr) {
              console.warn('Warning: Could not set public permission on SA uploaded file:', permErr);
            }
          }

          return res.json({
            success: true,
            fileId: saFileId,
            viewUrl: saViewUrl,
            storageMode: 'service_account'
          });
        } catch (saErr: any) {
          console.error('Service Account fallback upload also failed:', saErr.message || saErr);
        }
      }

      return res.status(500).json({
        success: false,
        error: `Gagal mengunggah foto ke Google Drive: ${driveErr.message || driveErr}`
      });
    }
  } catch (error: any) {
    console.error('Error in /api/google/upload-receipt:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Gagal mengunggah berkas foto ke Google Drive.'
    });
  }
});

interface FolderCacheEntry {
  files: DriveFileBasic[];
  timestamp: number;
}
const folderFilesCache = new Map<string, FolderCacheEntry>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes cache

const DEFAULT_BACKUP_TARGET_FOLDER_ID = '1RZHDhcGEdrEu1S1OJh24Za1qkxfU-1kE';
const DEFAULT_BACKUP_SPREADSHEET_ID = '1H39tuO0E_WLJUtl6ebzH4w3kd76XZa9rMLadwDuxwQs';
const DEFAULT_MASTER_SPREADSHEET_ID = '188ZcPoYJL3nzKMonb5e7VS9rFNe1baN5_d_WHk63O3M';
const DEFAULT_SOURCE_PHOTOS_FOLDER_ID = '1axGyHaV09gwEEbKan5b_0FAu8J4TJT-l';

let backupInFlightLock = false;
let lastServerMirrorFolderId: string | null = null;
let lastServerMirrorMeta: PersistedMirrorBackupMeta | null = null;
let lastServerMirrorSheet: { id: string; name: string; webViewLink?: string; modifiedTime?: string } | null = null;
let lastServerMirrorStatusFetchedAt = 0;
const MIRROR_STATUS_CACHE_TTL_MS = 60 * 1000; // 1 minute lightweight status cache

function constantTimeSecretMatches(candidate: string, expected: string): boolean {
  const hashA = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function verifyBackupCronSecret(req: express.Request): { ok: boolean; status?: number; error?: string } {
  const expected = String(process.env.BACKUP_CRON_SECRET || '').trim();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      error: 'BACKUP_CRON_SECRET belum dikonfigurasi pada environment server. Set secret terlebih dahulu untuk mengaktifkan backup terjadwal.'
    };
  }

  const headerSecret = String(req.headers['x-backup-cron-secret'] || '').trim();
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerSecret = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const provided = headerSecret || bearerSecret;

  if (!provided || !constantTimeSecretMatches(provided, expected)) {
    return {
      ok: false,
      status: 401,
      error: 'Kredensial Cloud Scheduler (X-Backup-Cron-Secret) tidak valid.'
    };
  }

  return { ok: true };
}

async function getFolderFilesCached(
  drive: any,
  folderId: string,
  forceRefresh = false
): Promise<DriveFileBasic[]> {
  if (!isValidGoogleDriveId(folderId)) {
    throw new Error('Format ID folder Google Drive tidak valid.');
  }
  const now = Date.now();
  const cached = folderFilesCache.get(folderId);
  if (!forceRefresh && cached && now - cached.timestamp < CACHE_TTL_MS) {
    return cached.files;
  }

  const files: DriveFileBasic[] = [];
  let pageToken: string | undefined = undefined;
  do {
    const listRes: any = await drive.files.list({
      q: `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
      pageSize: 1000,
      pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      fields: 'nextPageToken, files(id, name, mimeType, modifiedTime)'
    });
    const batch = (listRes.data.files as DriveFileBasic[]) || [];
    files.push(...batch);
    pageToken = listRes.data.nextPageToken || undefined;
  } while (pageToken);

  folderFilesCache.set(folderId, {
    files,
    timestamp: now
  });

  return files;
}

const INCREMENTAL_BACKUP_SAFETY_BUFFER_HOURS = 48;

function escapeDriveQueryValue(value: string): string {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");
}

/**
 * Lists only non-folder files in a Google Drive folder modified on or after `sinceIso` (RFC3339).
 * Reduces Drive API listing calls from ~26+ pages down to typically 1 page during incremental backup.
 */
async function listFolderFilesModifiedSince(
  drive: any,
  folderId: string,
  sinceIso: string
): Promise<DriveFileBasic[]> {
  if (!isValidGoogleDriveId(folderId)) {
    throw new Error('Format ID folder Google Drive tidak valid.');
  }
  const safeIso = escapeDriveQueryValue(sinceIso);
  const files: DriveFileBasic[] = [];
  let pageToken: string | undefined = undefined;
  do {
    const listRes: any = await drive.files.list({
      q: `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false and modifiedTime >= '${safeIso}'`,
      pageSize: 1000,
      pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      fields: 'nextPageToken, files(id, name, mimeType, modifiedTime)'
    });
    const batch = (listRes.data.files as DriveFileBasic[]) || [];
    files.push(...batch);
    pageToken = listRes.data.nextPageToken || undefined;
  } while (pageToken);
  return files;
}

/**
 * Verifies in batched queries (20 names per call) whether any candidate filenames already exist
 * anywhere in `folderId` (even older than the incremental window), preventing duplicate copies.
 */
async function findExistingFilesByNamesInFolder(
  drive: any,
  folderId: string,
  fileNames: string[]
): Promise<Map<string, string>> {
  const existingMap = new Map<string, string>();
  if (!isValidGoogleDriveId(folderId) || !Array.isArray(fileNames) || fileNames.length === 0) {
    return existingMap;
  }
  const uniqueNames = Array.from(new Set(fileNames.map((n) => String(n || '').trim()).filter(Boolean)));
  const batchSize = 20;

  for (let i = 0; i < uniqueNames.length; i += batchSize) {
    const chunk = uniqueNames.slice(i, i + batchSize);
    const nameClauses = chunk.map((name) => `name = '${escapeDriveQueryValue(name)}'`).join(' or ');
    let pageToken: string | undefined = undefined;
    do {
      const listRes: any = await drive.files.list({
        q: `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false and (${nameClauses})`,
        pageSize: 1000,
        pageToken,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        fields: 'nextPageToken, files(id, name)'
      });
      const batch = (listRes.data.files as DriveFileBasic[]) || [];
      for (const f of batch) {
        if (f.name && f.id && !existingMap.has(f.name)) {
          existingMap.set(f.name, f.id);
        }
      }
      pageToken = listRes.data.nextPageToken || undefined;
    } while (pageToken);
  }

  return existingMap;
}

async function resolveExistingMirrorSheet(
  drive: any,
  existingFilesInBackup: DriveFileBasic[],
  masterSpreadsheetName: string,
  configuredBackupSpreadsheetId?: string,
  targetBackupFolderId?: string
): Promise<DriveFileBasic | null> {
  const envConfiguredId = String(configuredBackupSpreadsheetId || process.env.BACKUP_SPREADSHEET_ID || DEFAULT_BACKUP_SPREADSHEET_ID).trim();

  if (envConfiguredId && isValidGoogleDriveId(envConfiguredId)) {
    try {
      const res = await drive.files.get({
        fileId: envConfiguredId,
        supportsAllDrives: true,
        fields: 'id, name, mimeType, webViewLink, modifiedTime, description'
      });
      if (res?.data?.id) {
        return {
          id: res.data.id,
          name: res.data.name || getMirrorBackupSpreadsheetTitle(masterSpreadsheetName),
          mimeType: res.data.mimeType || GOOGLE_SHEETS_MIME,
          webViewLink: res.data.webViewLink || `https://docs.google.com/spreadsheets/d/${res.data.id}/edit`,
          modifiedTime: res.data.modifiedTime,
          description: res.data.description
        };
      }
    } catch (err: any) {
      console.warn('[backup] Configured BACKUP_SPREADSHEET_ID not accessible, falling back to folder lookup:', err?.message || err);
    }
  }

  let candidateSheets = existingFilesInBackup;
  if ((!candidateSheets || candidateSheets.length === 0) && targetBackupFolderId && isValidGoogleDriveId(targetBackupFolderId)) {
    try {
      const sheetListRes: any = await drive.files.list({
        q: `'${targetBackupFolderId}' in parents and mimeType = '${GOOGLE_SHEETS_MIME}' and trashed = false`,
        pageSize: 50,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        fields: 'files(id, name, mimeType, webViewLink, modifiedTime, description)'
      });
      candidateSheets = (sheetListRes?.data?.files as DriveFileBasic[]) || [];
    } catch (sheetListErr: any) {
      console.warn('[backup] Lightweight mirror sheet query failed:', sheetListErr?.message || sheetListErr);
    }
  }

  const found = findFixedMirrorSpreadsheet(candidateSheets, masterSpreadsheetName);
  if (!found?.id) return null;

  if (found.description !== undefined) {
    return {
      ...found,
      webViewLink: found.webViewLink || `https://docs.google.com/spreadsheets/d/${found.id}/edit`
    };
  }

  try {
    const fullMeta = await drive.files.get({
      fileId: found.id,
      supportsAllDrives: true,
      fields: 'id, name, mimeType, webViewLink, modifiedTime, description'
    });
    return {
      id: fullMeta.data.id || found.id,
      name: fullMeta.data.name || found.name,
      mimeType: fullMeta.data.mimeType || found.mimeType || GOOGLE_SHEETS_MIME,
      webViewLink: fullMeta.data.webViewLink || found.webViewLink || `https://docs.google.com/spreadsheets/d/${found.id}/edit`,
      modifiedTime: fullMeta.data.modifiedTime || found.modifiedTime,
      description: fullMeta.data.description
    };
  } catch {
    return {
      ...found,
      webViewLink: found.webViewLink || `https://docs.google.com/spreadsheets/d/${found.id}/edit`
    };
  }
}

async function runMirrorDriveBackup(params: {
  auth: any;
  action: 'scan' | 'run';
  mode: 'MANUAL' | 'SCHEDULED';
  targetBackupFolderId: string;
  spreadsheetId: string;
  sourceFolderId: string;
  backupSpreadsheetId?: string;
  copySpreadsheet: boolean;
  copyPhotos: boolean;
  maxPhotos: number;
  forceRefresh: boolean;
  forceRun?: boolean;
  forceFullScan?: boolean;
  priorCopiedPhotos?: number;
  priorFailedPhotos?: number;
}) {
  const runStartedAt = Date.now();
  const {
    auth,
    action,
    mode,
    targetBackupFolderId,
    spreadsheetId,
    sourceFolderId,
    backupSpreadsheetId,
    copySpreadsheet,
    copyPhotos,
    maxPhotos,
    forceRefresh,
    forceRun = false,
    forceFullScan = false,
    priorCopiedPhotos = 0,
    priorFailedPhotos = 0
  } = params;

  if (!isValidGoogleDriveId(targetBackupFolderId)) {
    throw Object.assign(new Error('Format ID Folder Google Drive cadangan tidak valid.'), { status: 400 });
  }
  if (!isValidGoogleDriveId(spreadsheetId)) {
    throw Object.assign(new Error('Format ID Spreadsheet Master tidak valid.'), { status: 400 });
  }
  if (!isValidGoogleDriveId(sourceFolderId)) {
    throw Object.assign(new Error('Format ID Folder Foto Master tidak valid.'), { status: 400 });
  }
  if (backupSpreadsheetId && !isValidGoogleDriveId(backupSpreadsheetId)) {
    throw Object.assign(new Error('Format ID Spreadsheet Backup tidak valid.'), { status: 400 });
  }

  const drive = createLightDriveClient(auth);
  const sheets = createLightSheetsClient(auth);

  // 1 & 2. Verify Target Backup Folder & fetch Master Spreadsheet metadata in parallel
  let targetFolderName = 'Google Drive Cadangan';
  let spreadsheetName = 'Operasional Perusahaan DB';
  type TargetFolderLookup = { ok: boolean; data?: any; err?: any };
  const [targetFolderResult, sheetMetaResult] = await Promise.all([
    drive.files
      .get({
        fileId: targetBackupFolderId,
        supportsAllDrives: true,
        fields: 'id, name, mimeType'
      })
      .then((res): TargetFolderLookup => ({ ok: true, data: res.data }))
      .catch((err): TargetFolderLookup => ({ ok: false, err })),
    drive.files
      .get({
        fileId: spreadsheetId,
        supportsAllDrives: true,
        fields: 'id, name'
      })
      .catch((sheetErr) => {
        console.warn('Could not read master spreadsheet metadata:', sheetErr);
        return null;
      })
  ]);

  if (!targetFolderResult.ok) {
    const folderErr: any = targetFolderResult.err;
    const status = folderErr?.response?.status || folderErr?.status || 403;
    if (status === 401) {
      throw Object.assign(
        new Error('Sesi otorisasi Google telah kedaluwarsa (HTTP 401). Silakan refresh halaman.'),
        { status: 401 }
      );
    }
    throw Object.assign(
      new Error(`Folder Google Drive cadangan (ID: ${targetBackupFolderId}) tidak dapat diakses atau belum dibagikan. Pastikan folder cadangan sudah dibagikan (Akses Editor) ke akun Google atau Service Account.`),
      { status: 403 }
    );
  }
  targetFolderName = targetFolderResult.data.name || targetFolderName;
  if (sheetMetaResult?.data?.name) {
    spreadsheetName = sheetMetaResult.data.name;
  }

  // 2.5 Locate the single fixed 1-on-1 Mirror Backup Spreadsheet BEFORE listing photos
  // so we can read its last successful timestamp and enable Incremental Scan (1-3 API calls instead of ~52).
  const existingMirror = await resolveExistingMirrorSheet(
    drive,
    [],
    spreadsheetName,
    backupSpreadsheetId,
    targetBackupFolderId
  );
  const persistedMeta = parseMirrorMetadataFromDescription(existingMirror?.description);
  const expectedMirrorName = getMirrorBackupSpreadsheetTitle(spreadsheetName);

  if (existingMirror) {
    lastServerMirrorFolderId = targetBackupFolderId;
    lastServerMirrorSheet = {
      id: existingMirror.id,
      name: existingMirror.name,
      webViewLink: existingMirror.webViewLink,
      modifiedTime: existingMirror.modifiedTime
    };
  }
  if (persistedMeta) {
    lastServerMirrorFolderId = targetBackupFolderId;
    lastServerMirrorMeta = persistedMeta;
    lastServerMirrorStatusFetchedAt = Date.now();
  }

  // 3. Decide Incremental vs Full Scan automatically:
  // Use Incremental mode (modifiedTime >= lastBackup - 48h) whenever the previous backup completed
  // with 0 remaining photos; otherwise safely fall back to Full Scan.
  const incrementalCutoffIso =
    !forceFullScan &&
    Boolean(existingMirror) &&
    persistedMeta &&
    persistedMeta.status === 'SUCCESS' &&
    persistedMeta.remainingPhotos === 0
      ? computeIncrementalBackupCutoffIso(persistedMeta.timestamp, INCREMENTAL_BACKUP_SAFETY_BUFFER_HOURS)
      : null;

  let useIncrementalScan = Boolean(incrementalCutoffIso);
  const listFoldersStartedAt = Date.now();
  let sourcePhotos: DriveFileBasic[] = [];
  let existingBackupPhotos: DriveFileBasic[] = [];
  let newPhotosToCopy: DriveFileBasic[] = [];
  const backupFilesByName = new Map<string, string>();
  let totalSourcePhotosCount = 0;
  let alreadyPresentCount = 0;
  const historicalSyncedBaseline = persistedMeta
    ? Math.max(0, (persistedMeta.alreadyPresentPhotos || 0) + (persistedMeta.copiedPhotos || 0))
    : 0;

  if (useIncrementalScan && incrementalCutoffIso) {
    try {
      const [recentSourceAll, recentBackupAll] = await Promise.all([
        listFolderFilesModifiedSince(drive, sourceFolderId, incrementalCutoffIso),
        listFolderFilesModifiedSince(drive, targetBackupFolderId, incrementalCutoffIso)
      ]);

      sourcePhotos = recentSourceAll.filter((f) => f.mimeType !== GOOGLE_SHEETS_MIME);
      existingBackupPhotos = recentBackupAll.filter((f) => f.mimeType !== GOOGLE_SHEETS_MIME);

      for (const bf of existingBackupPhotos) {
        if (bf.name && bf.id && !backupFilesByName.has(bf.name)) {
          backupFilesByName.set(bf.name, bf.id);
        }
      }

      const candidateNewPhotos = sourcePhotos.filter((f) => !backupFilesByName.has(f.name));

      // Verify candidate filenames against the entire backup folder in batched queries (prevents duplicate copies
      // if an older source file had its metadata touched recently)
      if (candidateNewPhotos.length > 0) {
        const olderMatches = await findExistingFilesByNamesInFolder(
          drive,
          targetBackupFolderId,
          candidateNewPhotos.map((f) => f.name)
        );
        for (const [name, id] of olderMatches.entries()) {
          if (!backupFilesByName.has(name)) {
            backupFilesByName.set(name, id);
          }
        }
      }

      newPhotosToCopy = candidateNewPhotos.filter((f) => !backupFilesByName.has(f.name));
      const recentAlreadyPresent = sourcePhotos.length - newPhotosToCopy.length;
      alreadyPresentCount = Math.max(historicalSyncedBaseline, recentAlreadyPresent);
      totalSourcePhotosCount = alreadyPresentCount + newPhotosToCopy.length;
    } catch (incErr: any) {
      console.warn('[backup] Incremental folder scan failed, falling back to full folder listing:', incErr?.message || incErr);
      useIncrementalScan = false;
      backupFilesByName.clear();
    }
  }

  if (!useIncrementalScan) {
    const [sourceAllFiles, existingAllInBackup] = await Promise.all([
      getFolderFilesCached(drive, sourceFolderId, forceRefresh).catch((listErr) => {
        console.warn('Could not list files in source folder:', listErr);
        return [] as DriveFileBasic[];
      }),
      getFolderFilesCached(drive, targetBackupFolderId, forceRefresh).catch((existErr) => {
        console.warn('Could not list existing files in target backup folder:', existErr);
        return [] as DriveFileBasic[];
      })
    ]);

    sourcePhotos = sourceAllFiles.filter((f) => f.mimeType !== GOOGLE_SHEETS_MIME);
    existingBackupPhotos = existingAllInBackup.filter((f) => f.mimeType !== GOOGLE_SHEETS_MIME);

    for (const bf of existingBackupPhotos) {
      if (bf.name && bf.id && !backupFilesByName.has(bf.name)) {
        backupFilesByName.set(bf.name, bf.id);
      }
    }

    newPhotosToCopy = sourcePhotos.filter((f) => !backupFilesByName.has(f.name));
    totalSourcePhotosCount = sourcePhotos.length;
    alreadyPresentCount = sourcePhotos.length - newPhotosToCopy.length;
  }

  const listFoldersMs = Date.now() - listFoldersStartedAt;

  // Scan-only preview
  if (action === 'scan') {
    return {
      statusCode: 200,
      payload: {
        success: true,
        targetFolderId: targetBackupFolderId,
        targetFolderName,
        spreadsheetId,
        spreadsheetName,
        mirrorMode: '1-ON-1',
        scanStrategy: useIncrementalScan ? 'INCREMENTAL' : 'FULL',
        expectedMirrorName,
        mirrorSheet: existingMirror
          ? {
              id: existingMirror.id,
              name: existingMirror.name,
              webViewLink: existingMirror.webViewLink,
              modifiedTime: existingMirror.modifiedTime
            }
          : null,
        lastMirrorMeta: persistedMeta,
        totalSourcePhotos: totalSourcePhotosCount,
        alreadyInBackupPhotos: alreadyPresentCount,
        newPhotosToCopy: newPhotosToCopy.length
      }
    };
  }

  // Daily WIB idempotency guard for scheduled runs (prevents duplicate nightly runs on retry)
  const todayWib = formatWibDateKey();
  if (
    mode === 'SCHEDULED' &&
    !forceRun &&
    persistedMeta &&
    persistedMeta.mode === 'SCHEDULED' &&
    persistedMeta.status === 'SUCCESS' &&
    persistedMeta.wibDate === todayWib &&
    persistedMeta.remainingPhotos === 0 &&
    newPhotosToCopy.length === 0
  ) {
    return {
      statusCode: 200,
      payload: {
        success: true,
        skipped: true,
        mode,
        timestamp: new Date().toISOString(),
        wibDate: todayWib,
        backupFolderId: targetBackupFolderId,
        backupFolderName: targetFolderName,
        copiedSheet: existingMirror
          ? {
              id: existingMirror.id,
              name: existingMirror.name,
              webViewLink: existingMirror.webViewLink,
              isNewMirror: false
            }
          : null,
        photosSummary: {
          totalSource: totalSourcePhotosCount,
          copied: 0,
          alreadyPresent: totalSourcePhotosCount,
          failed: 0,
          remaining: 0
        },
        details: [`Backup terjadwal harian (${todayWib} WIB) sudah selesai sebelumnya pada ${persistedMeta.timestamp}.`]
      }
    };
  }

  // Execute 1-on-1 Mirror Backup
  const details: string[] = [];
  if (useIncrementalScan && incrementalCutoffIso) {
    details.push(
      `Mode Backup Incremental aktif (memindai foto berubah sejak ${incrementalCutoffIso} — hemat kuota Google Drive API).`
    );
  }

  // Step A: Incremental Photo Copy FIRST so newly copied photos are immediately included in Sheet link mapping
  const copyPhotosStartedAt = Date.now();
  let copiedPhotosCount = 0;
  let failedPhotosCount = 0;
  let processedPhotosCount = 0;
  let stoppedEarlyForTimeBudget = false;
  const safeMaxPhotos = Math.min(250, Math.max(1, Number(maxPhotos) || 25));
  const photosToProcess = copyPhotos ? newPhotosToCopy.slice(0, safeMaxPhotos) : [];

  // Hard time-budget guard so Vercel serverless functions (60s maxDuration) never hit HTTP 504.
  // When also syncing the Mirror Spreadsheet in the same call, stop starting photo chunks at 22s
  // to guarantee ~38s headroom for Sheets batchGet/batchClear/batchUpdate.
  const photoTimeBudgetMs = copySpreadsheet ? 22_000 : 36_000;

  if (copyPhotos && photosToProcess.length > 0) {
    const chunkSize = 5;
    for (let i = 0; i < photosToProcess.length; i += chunkSize) {
      if (i > 0 && Date.now() - runStartedAt >= photoTimeBudgetMs) {
        stoppedEarlyForTimeBudget = true;
        break;
      }
      const chunk = photosToProcess.slice(i, i + chunkSize);
      processedPhotosCount += chunk.length;
      await Promise.all(
        chunk.map(async (photo) => {
          if (photo.mimeType === 'application/vnd.google-apps.folder') return;
          try {
            let newFileId: string | null = null;
            try {
              const copiedPhoto = await drive.files.copy({
                fileId: photo.id,
                requestBody: {
                  name: photo.name,
                  parents: [targetBackupFolderId],
                  description: `Salinan cadangan dari berkas ${photo.id}`
                },
                supportsAllDrives: true,
                fields: 'id, name'
              });
              newFileId = copiedPhoto.data.id || null;
            } catch (copyErr: any) {
              const errMsg = copyErr?.response?.data?.error?.message || copyErr?.message || '';
              const isRestrictedOrNotCopyable =
                errMsg.includes('cannot be copied') ||
                copyErr?.status === 403 ||
                copyErr?.code === 403;

              if (isRestrictedOrNotCopyable) {
                try {
                  const meta = await drive.files.get({
                    fileId: photo.id,
                    fields: 'id, name, mimeType',
                    supportsAllDrives: true
                  }).catch(() => null);

                  const mimeType = meta?.data?.mimeType || photo.mimeType || 'image/jpeg';
                  const targetName = photo.name || meta?.data?.name || `bukti_${photo.id}.jpg`;

                  const mediaStream = await drive.files.get(
                    { fileId: photo.id, alt: 'media', supportsAllDrives: true },
                    { responseType: 'stream' }
                  );

                  const created = await drive.files.create({
                    requestBody: {
                      name: targetName,
                      parents: [targetBackupFolderId],
                      description: `Salinan cadangan media dari berkas ${photo.id}`
                    },
                    media: {
                      mimeType,
                      body: mediaStream.data
                    },
                    supportsAllDrives: true,
                    fields: 'id, name'
                  });

                  newFileId = created.data.id || null;
                } catch (streamErr: any) {
                  throw new Error(`Fallback unduh & unggah gagal: ${streamErr?.response?.data?.error?.message || streamErr?.message || errMsg}`);
                }
              } else {
                throw copyErr;
              }
            }

            if (newFileId) {
              copiedPhotosCount++;
              if (photo.name) {
                backupFilesByName.set(photo.name, newFileId);
                const targetCache = folderFilesCache.get(targetBackupFolderId);
                if (targetCache && Array.isArray(targetCache.files)) {
                  targetCache.files.push({ id: newFileId, name: photo.name, mimeType: photo.mimeType });
                }
              }
            } else {
              failedPhotosCount++;
            }
          } catch (photoCopyErr: any) {
            failedPhotosCount++;
            const cleanErr = photoCopyErr?.response?.data?.error?.message || photoCopyErr?.message || 'Gagal menyalin';
            console.warn(`Peringatan backup foto (${photo.name || photo.id}): ${cleanErr}`);
          }
        })
      );
    }
  }

  const remainingToCopy = copyPhotos
    ? Math.max(0, newPhotosToCopy.length - processedPhotosCount)
    : newPhotosToCopy.length;

  if (copyPhotos && photosToProcess.length > 0) {
    details.push(
      `Menyalin foto bukti: ${copiedPhotosCount} baru berhasil, ${alreadyPresentCount} sudah ada sebelumnya${failedPhotosCount > 0 ? `, ${failedPhotosCount} gagal` : ''}.${remainingToCopy > 0 ? ` Tersisa ${remainingToCopy} foto antrean berikutnya${stoppedEarlyForTimeBudget ? ' (dijeda aman sebelum batas waktu server)' : ''}.` : ''}`
    );
  } else if (copyPhotos) {
    details.push(`Semua foto bukti (${totalSourcePhotosCount} berkas) sudah lengkap ada di Google Drive cadangan.`);
  }

  const copyPhotosMs = Date.now() - copyPhotosStartedAt;

  // Step B: 1-on-1 Fixed Mirror Spreadsheet Sync + Anti-Wipe Safety Guard + 100% In-Memory Photo Link Rewriting
  const mirrorSheetStartedAt = Date.now();
  let mirrorSheetResult: { id: string; name: string; webViewLink?: string; isNewMirror?: boolean } | null =
    existingMirror
      ? {
          id: existingMirror.id,
          name: existingMirror.name,
          webViewLink: existingMirror.webViewLink,
          isNewMirror: false
        }
      : null;
  let safetyGuardResult: MirrorSafetyGuardResult | null = null;
  let syncedTabsCount = 0;
  let totalReplacedLinks = 0;

  if (copySpreadsheet) {
    let targetMirrorId = existingMirror?.id || '';
    let targetMirrorName = existingMirror?.name || expectedMirrorName;
    let targetMirrorLink = existingMirror?.webViewLink;
    let isNewMirror = false;

    // Build photo ID replacement map for scanned photos (merged with historical mirror mappings below when incremental)
    const scannedPhotoIdMap = buildPhotoIdReplacementMap(sourcePhotos, backupFilesByName);

    if (!targetMirrorId) {
      // First-time creation of the SINGLE fixed 1-on-1 Mirror Backup Spreadsheet
      try {
        const copyRes = await drive.files.copy({
          fileId: spreadsheetId,
          requestBody: {
            name: expectedMirrorName,
            parents: [targetBackupFolderId]
          },
          supportsAllDrives: true,
          fields: 'id, name, webViewLink, modifiedTime'
        });

        targetMirrorId = String(copyRes.data.id || '');
        targetMirrorName = String(copyRes.data.name || expectedMirrorName);
        targetMirrorLink =
          copyRes.data.webViewLink ||
          (targetMirrorId ? `https://docs.google.com/spreadsheets/d/${targetMirrorId}/edit` : undefined);
        isNewMirror = true;

        const targetCache = folderFilesCache.get(targetBackupFolderId);
        if (targetCache && Array.isArray(targetCache.files) && targetMirrorId) {
          targetCache.files.push({
            id: targetMirrorId,
            name: targetMirrorName,
            mimeType: GOOGLE_SHEETS_MIME,
            webViewLink: targetMirrorLink,
            modifiedTime: copyRes.data.modifiedTime
          });
        }
        details.push(`Membuat 1 file Google Sheet Backup tetap (Mirror): ${targetMirrorName}`);
      } catch (sheetCopyErr: any) {
        console.error('Failed to create initial 1-on-1 mirror spreadsheet:', sheetCopyErr);
        throw new Error(`Gagal membuat Google Sheet cadangan tetap: ${sheetCopyErr.message || sheetCopyErr}`);
      }
    }

    // Read tab metadata of Master and Fixed Mirror
    const [masterMetaRes, mirrorMetaRes] = await Promise.all([
      sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'properties.title,sheets(properties(sheetId,title))'
      }),
      sheets.spreadsheets.get({
        spreadsheetId: targetMirrorId,
        fields: 'properties.title,sheets(properties(sheetId,title))'
      })
    ]);

    const masterTabTitles: string[] = ((masterMetaRes.data?.sheets as any[]) || [])
      .map((s) => String(s?.properties?.title || '').trim())
      .filter(Boolean);
    const mirrorTabTitles: string[] = ((mirrorMetaRes.data?.sheets as any[]) || [])
      .map((s) => String(s?.properties?.title || '').trim())
      .filter(Boolean);

    if (masterTabTitles.length === 0) {
      throw new Error('Spreadsheet Master tidak memiliki tab yang dapat dibaca.');
    }

    // Batch-read all Master tabs and (for existing mirror) all Mirror tabs for Safety Guard comparison
    const masterRanges = masterTabTitles.map((t) => quoteSheetTabName(t));
    const mirrorRanges = mirrorTabTitles.map((t) => quoteSheetTabName(t));

    const [masterValuesRes, mirrorValuesRes] = await Promise.all([
      sheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges: masterRanges
      }),
      !isNewMirror && mirrorRanges.length > 0
        ? sheets.spreadsheets.values.batchGet({
            spreadsheetId: targetMirrorId,
            ranges: mirrorRanges
          })
        : Promise.resolve({ data: { valueRanges: [] } })
    ]);

    const masterValueRanges: any[] = Array.isArray(masterValuesRes.data?.valueRanges)
      ? masterValuesRes.data.valueRanges
      : [];
    const mirrorValueRanges: any[] = Array.isArray(mirrorValuesRes.data?.valueRanges)
      ? mirrorValuesRes.data.valueRanges
      : [];

    const masterRowsByTab = new Map<string, any[][]>();
    const masterRowCounts: Record<string, number> = {};
    masterTabTitles.forEach((title, idx) => {
      const vals: any[][] = Array.isArray(masterValueRanges[idx]?.values)
        ? masterValueRanges[idx].values
        : [];
      masterRowsByTab.set(title, vals);
      masterRowCounts[title] = vals.length;
    });

    const backupRowsByTab = new Map<string, any[][]>();
    const backupRowCounts: Record<string, number> = {};
    mirrorTabTitles.forEach((title, idx) => {
      const vals: any[][] = Array.isArray(mirrorValueRanges[idx]?.values)
        ? mirrorValueRanges[idx].values
        : [];
      backupRowsByTab.set(title, vals);
      backupRowCounts[title] = vals.length;
    });

    // Enforce Anti-Wipe & Anti-Mass-Shrink Safety Guard on existing fixed Mirror
    if (!isNewMirror) {
      safetyGuardResult = evaluateMirrorSafetyGuard(masterRowCounts, backupRowCounts);
      if (!safetyGuardResult.safe) {
        const blockedMeta: PersistedMirrorBackupMeta = {
          version: 1,
          timestamp: new Date().toISOString(),
          wibDate: todayWib,
          mode,
          status: 'SAFETY_BLOCKED',
          copiedPhotos: copiedPhotosCount,
          alreadyPresentPhotos: alreadyPresentCount,
          failedPhotos: failedPhotosCount,
          remainingPhotos: remainingToCopy,
          syncedTabs: 0,
          replacedLinks: 0,
          safetySummary: safetyGuardResult.summary
        };
        lastServerMirrorFolderId = targetBackupFolderId;
        lastServerMirrorMeta = blockedMeta;
        lastServerMirrorStatusFetchedAt = Date.now();
        await drive.files
          .update({
            fileId: targetMirrorId,
            supportsAllDrives: true,
            requestBody: {
              description: serializeMirrorMetadataToDescription(blockedMeta)
            }
          })
          .catch(() => {});

        return {
          statusCode: 409,
          payload: {
            success: false,
            safetyGuardBlocked: true,
            safetyGuard: safetyGuardResult,
            mode,
            timestamp: blockedMeta.timestamp,
            wibDate: todayWib,
            backupFolderId: targetBackupFolderId,
            backupFolderName: targetFolderName,
            copiedSheet: {
              id: targetMirrorId,
              name: targetMirrorName,
              webViewLink: targetMirrorLink,
              isNewMirror: false
            },
            photosSummary: {
              totalSource: totalSourcePhotosCount,
              copied: copiedPhotosCount,
              alreadyPresent: alreadyPresentCount,
              failed: failedPhotosCount,
              remaining: remainingToCopy
            },
            details: [...details, safetyGuardResult.summary],
            error: safetyGuardResult.summary
          }
        };
      }
      details.push(safetyGuardResult.summary);
    } else {
      safetyGuardResult = {
        safe: true,
        violations: [],
        summary: 'Inisialisasi awal file Mirror Backup tetap berhasil dibuat.'
      };
    }

    // Ensure any new tab added in Master also exists in the fixed Mirror Spreadsheet
    const existingMirrorTabSet = new Set(mirrorTabTitles);
    const missingTabs = masterTabTitles.filter((t) => !existingMirrorTabSet.has(t));
    if (missingTabs.length > 0) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: targetMirrorId,
        requestBody: {
          requests: missingTabs.map((title) => ({
            addSheet: { properties: { title } }
          }))
        }
      });
      details.push(`Menambahkan ${missingTabs.length} tab baru ke Spreadsheet Backup: ${missingTabs.join(', ')}.`);
    }

    const areRowsIdentical = (a: any[][], b?: any[][]): boolean => {
      if (!b || a.length !== b.length) return false;
      for (let r = 0; r < a.length; r++) {
        const rowA = a[r] || [];
        const rowB = b[r] || [];
        if (rowA.length !== rowB.length) return false;
        for (let c = 0; c < rowA.length; c++) {
          if (String(rowA[c] ?? '') !== String(rowB[c] ?? '')) return false;
        }
      }
      return true;
    };

    // Merge historical Master->Backup photo mappings (extracted from existing Mirror tabs at 0 Drive API cost)
    // with authoritative recent mappings from the incremental/full scan so 100% of photo links stay pointed to Backup Drive.
    const photoIdMap = new Map<string, string>();
    if (useIncrementalScan && !isNewMirror) {
      const recentSourceIds = new Set(sourcePhotos.map((f) => f.id));
      const historicalMap = extractHistoricalPhotoIdMap(masterRowsByTab, backupRowsByTab, recentSourceIds);
      for (const [masterId, backupId] of historicalMap.entries()) {
        photoIdMap.set(masterId, backupId);
      }
    }
    for (const [masterId, backupId] of scannedPhotoIdMap.entries()) {
      photoIdMap.set(masterId, backupId);
    }

    // Rewrite 100% of Master photo File IDs -> Backup photo File IDs directly in server memory,
    // and only clear/write tabs that actually changed (massive speedup on Google Sheets API).
    const rangesToClear: string[] = [];
    const batchWriteData: Array<{ range: string; values: any[][] }> = [];
    let changedTabsCount = 0;

    for (const title of masterTabTitles) {
      const rawRows = masterRowsByTab.get(title) || [];
      const { rows: rewrittenRows, replacementsCount } = rewriteSheetRowsPhotoLinks(rawRows, photoIdMap);
      totalReplacedLinks += replacementsCount;

      if (isNewMirror) {
        // Freshly copied sheet already mirrors Master verbatim; only rewrite tabs whose photo links changed
        if (replacementsCount > 0 && rewrittenRows.length > 0) {
          changedTabsCount++;
          rangesToClear.push(quoteSheetTabName(title));
          batchWriteData.push({
            range: `${quoteSheetTabName(title)}!A1`,
            values: rewrittenRows
          });
        }
      } else {
        const existingRows = backupRowsByTab.get(title);
        if (!areRowsIdentical(rewrittenRows, existingRows)) {
          changedTabsCount++;
          rangesToClear.push(quoteSheetTabName(title));
          if (rewrittenRows.length > 0) {
            batchWriteData.push({
              range: `${quoteSheetTabName(title)}!A1`,
              values: rewrittenRows
            });
          }
        }
      }
    }

    // Clear ONLY changed tabs, then write fresh mirrored data (RAW preserves exact dates/zeros/IDs)
    if (rangesToClear.length > 0) {
      await sheets.spreadsheets.values.batchClear({
        spreadsheetId: targetMirrorId,
        requestBody: { ranges: rangesToClear }
      });

      if (batchWriteData.length > 0) {
        await executeChunkedServerValuesBatchUpdate(
          sheets,
          targetMirrorId,
          batchWriteData,
          'RAW'
        );
      }
    }

    syncedTabsCount = masterTabTitles.length;
    mirrorSheetResult = {
      id: targetMirrorId,
      name: targetMirrorName,
      webViewLink: targetMirrorLink,
      isNewMirror
    };

    details.push(
      `Sinkronisasi 1-on-1 Mirror berhasil (${syncedTabsCount} tab diperiksa, ${changedTabsCount} tab diperbarui pada file tetap "${targetMirrorName}" — Version History Google Sheets tetap terjaga).`
    );
    if (totalReplacedLinks > 0) {
      details.push(
        `Pemetaan link foto otomatis: ${totalReplacedLinks} tautan/ID foto di Sheet Backup diarahkan langsung ke Google Drive cadangan.`
      );
    }

    // Accumulate counts across multi-batch scheduled loops on the same WIB night
    // so the morning Admin Dashboard displays the true total photos backed up overnight.
    const isSameNightContinuation =
      mode === 'SCHEDULED' &&
      persistedMeta?.mode === 'SCHEDULED' &&
      persistedMeta.wibDate === todayWib &&
      (persistedMeta.remainingPhotos > 0 || persistedMeta.status === 'PARTIAL');

    const safePriorCopied = Math.max(0, Math.min(50000, Math.floor(Number(priorCopiedPhotos) || 0)));
    const safePriorFailed = Math.max(0, Math.min(50000, Math.floor(Number(priorFailedPhotos) || 0)));
    const isFinalSheetAfterPhotoBatches = !copyPhotos && (safePriorCopied > 0 || safePriorFailed > 0);

    const totalCopiedForRun = isFinalSheetAfterPhotoBatches
      ? safePriorCopied
      : isSameNightContinuation
        ? persistedMeta.copiedPhotos + copiedPhotosCount
        : copiedPhotosCount;
    const totalFailedForRun = isFinalSheetAfterPhotoBatches
      ? safePriorFailed
      : isSameNightContinuation
        ? persistedMeta.failedPhotos + failedPhotosCount
        : failedPhotosCount;
    const baselineAlreadyPresent = isFinalSheetAfterPhotoBatches
      ? useIncrementalScan
        ? historicalSyncedBaseline
        : Math.max(0, alreadyPresentCount - safePriorCopied)
      : isSameNightContinuation
        ? persistedMeta.alreadyPresentPhotos
        : alreadyPresentCount;

    // Persist compact mirror metadata on the Backup Spreadsheet Drive description (survives serverless restarts)
    const finalMeta: PersistedMirrorBackupMeta = {
      version: 1,
      timestamp: new Date().toISOString(),
      wibDate: todayWib,
      mode,
      status: totalFailedForRun > 0 || remainingToCopy > 0 ? 'PARTIAL' : 'SUCCESS',
      copiedPhotos: totalCopiedForRun,
      alreadyPresentPhotos: baselineAlreadyPresent,
      failedPhotos: totalFailedForRun,
      remainingPhotos: remainingToCopy,
      syncedTabs: syncedTabsCount,
      replacedLinks: totalReplacedLinks,
      safetySummary: safetyGuardResult?.summary
    };
    lastServerMirrorFolderId = targetBackupFolderId;
    lastServerMirrorMeta = finalMeta;
    lastServerMirrorStatusFetchedAt = Date.now();
    lastServerMirrorSheet = {
      id: targetMirrorId,
      name: targetMirrorName,
      webViewLink: targetMirrorLink,
      modifiedTime: finalMeta.timestamp
    };

    await drive.files
      .update({
        fileId: targetMirrorId,
        supportsAllDrives: true,
        requestBody: {
          description: serializeMirrorMetadataToDescription(finalMeta)
        }
      })
      .catch((descErr: any) => {
        console.warn('[backup] Could not update mirror description metadata:', descErr?.message || descErr);
      });
  }

  const mirrorSheetMs = copySpreadsheet ? Date.now() - mirrorSheetStartedAt : 0;

  return {
    statusCode: 200,
    payload: {
      success: true,
      mode,
      mirrorMode: '1-ON-1',
      scanStrategy: useIncrementalScan ? 'INCREMENTAL' : 'FULL',
      timestamp: new Date().toISOString(),
      wibDate: todayWib,
      backupFolderId: targetBackupFolderId,
      backupFolderName: targetFolderName,
      copiedSheet: mirrorSheetResult,
      safetyGuard: safetyGuardResult,
      syncedTabs: syncedTabsCount,
      replacedLinks: totalReplacedLinks,
      photosSummary: {
        totalSource: totalSourcePhotosCount,
        copied: copiedPhotosCount,
        alreadyPresent: alreadyPresentCount,
        failed: failedPhotosCount,
        remaining: remainingToCopy
      },
      timingsMs: {
        listFoldersMs,
        copyPhotosMs,
        mirrorSheetMs,
        totalMs: Date.now() - runStartedAt
      },
      details
    }
  };
}

/**
 * GET /api/google/backup/status
 * Administrator-only status endpoint showing the fixed 1-on-1 Mirror Spreadsheet,
 * last manual/scheduled backup metadata, and Cloud Scheduler readiness (never exposes secrets).
 */
googleAuthRouter.get(
  '/backup/status',
  requireFirebaseAuth,
  requireRole(Role.ADMINISTRATOR),
  async (req, res) => {
    try {
      const authStatus = getGoogleAuthStatus();
      const targetBackupFolderId = String(req.query.targetBackupFolderId || DEFAULT_BACKUP_TARGET_FOLDER_ID).trim();
      const spreadsheetId = String(req.query.spreadsheetId || DEFAULT_MASTER_SPREADSHEET_ID).trim();

      const forceRefreshStatus = String(req.query.forceRefresh || '').toLowerCase() === 'true';
      let mirrorSheet = lastServerMirrorFolderId === targetBackupFolderId ? lastServerMirrorSheet : null;
      let lastBackup = lastServerMirrorFolderId === targetBackupFolderId ? lastServerMirrorMeta : null;
      const isStatusCacheFresh =
        !forceRefreshStatus &&
        lastServerMirrorFolderId === targetBackupFolderId &&
        Boolean(mirrorSheet) &&
        Date.now() - lastServerMirrorStatusFetchedAt < MIRROR_STATUS_CACHE_TTL_MS;

      if (!isStatusCacheFresh) {
        const authObj = await getServerGoogleAuth();
        if (authObj && isValidGoogleDriveId(targetBackupFolderId) && isValidGoogleDriveId(spreadsheetId)) {
          try {
            const drive = createLightDriveClient(authObj.auth);
            const configuredMirrorId = String(
              process.env.BACKUP_SPREADSHEET_ID || DEFAULT_BACKUP_SPREADSHEET_ID
            ).trim();

            let resolved: DriveFileBasic | null = null;

            // Fast path: 1 direct files.get call on the fixed mirror spreadsheet ID
            // (avoids listing tens of thousands of backed-up photos in targetBackupFolderId!)
            if (configuredMirrorId && isValidGoogleDriveId(configuredMirrorId)) {
              try {
                const directRes = await drive.files.get({
                  fileId: configuredMirrorId,
                  supportsAllDrives: true,
                  fields: 'id, name, mimeType, webViewLink, modifiedTime, description'
                });
                if (directRes?.data?.id) {
                  resolved = {
                    id: directRes.data.id,
                    name: directRes.data.name || '[BACKUP] Operasional Perusahaan DB',
                    mimeType: directRes.data.mimeType || GOOGLE_SHEETS_MIME,
                    webViewLink:
                      directRes.data.webViewLink ||
                      `https://docs.google.com/spreadsheets/d/${directRes.data.id}/edit`,
                    modifiedTime: directRes.data.modifiedTime,
                    description: directRes.data.description
                  };
                }
              } catch (directErr: any) {
                console.warn(
                  '[backup/status] Direct mirror sheet lookup failed, falling back to spreadsheet-only query:',
                  directErr?.message || directErr
                );
              }
            }

            // Fallback path: list ONLY Google Spreadsheets in the backup folder (1 tiny API call, never photos)
            if (!resolved) {
              let masterName = 'Operasional Perusahaan DB';
              try {
                const masterRes = await drive.files.get({
                  fileId: spreadsheetId,
                  supportsAllDrives: true,
                  fields: 'id, name'
                });
                masterName = masterRes.data?.name || masterName;
              } catch {}

              const sheetListRes: any = await drive.files.list({
                q: `'${targetBackupFolderId}' in parents and mimeType = '${GOOGLE_SHEETS_MIME}' and trashed = false`,
                pageSize: 50,
                supportsAllDrives: true,
                includeItemsFromAllDrives: true,
                fields: 'files(id, name, mimeType, webViewLink, modifiedTime, description)'
              });
              const sheetFiles = (sheetListRes?.data?.files as DriveFileBasic[]) || [];
              const found = findFixedMirrorSpreadsheet(sheetFiles, masterName);
              if (found?.id) {
                resolved = {
                  ...found,
                  webViewLink:
                    found.webViewLink || `https://docs.google.com/spreadsheets/d/${found.id}/edit`
                };
              }
            }

            if (resolved) {
              mirrorSheet = {
                id: resolved.id,
                name: resolved.name,
                webViewLink: resolved.webViewLink,
                modifiedTime: resolved.modifiedTime
              };
              lastServerMirrorFolderId = targetBackupFolderId;
              lastServerMirrorSheet = mirrorSheet;
              lastServerMirrorStatusFetchedAt = Date.now();
              const parsedMeta = parseMirrorMetadataFromDescription(resolved.description);
              if (parsedMeta) {
                lastBackup = parsedMeta;
                lastServerMirrorMeta = parsedMeta;
              }
            }
          } catch (lookupErr: any) {
            console.warn('[backup/status] Non-blocking mirror lookup warning:', lookupErr?.message || lookupErr);
          }
        }
      }

      return res.json({
        success: true,
        mirrorMode: '1-ON-1',
        backupFolderId: targetBackupFolderId,
        mirrorSheet,
        lastBackup,
        scheduler: {
          endpointPath: '/api/google/backup/scheduled',
          cronExpression: '0 0 * * *',
          timeZone: 'Asia/Jakarta',
          cronSecretConfigured: Boolean(String(process.env.BACKUP_CRON_SECRET || '').trim()),
          serverAuthConfigured: Boolean(authStatus.isConfigured),
          serverAuthMode: authStatus.authMode || 'none',
          inProgress: backupInFlightLock
        }
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: error.message || 'Gagal memuat status backup otomatis.'
      });
    }
  }
);

/**
 * POST /api/google/backup/scheduled
 * Headless endpoint triggered nightly at 00:00 WIB by Google Cloud Scheduler.
 * Protected by constant-time verification of `X-Backup-Cron-Secret` against `process.env.BACKUP_CRON_SECRET`.
 */
googleAuthRouter.post('/backup/scheduled', async (req, res) => {
  const authCheck = verifyBackupCronSecret(req);
  if (!authCheck.ok) {
    return res.status(authCheck.status || 401).json({
      success: false,
      error: authCheck.error
    });
  }

  if (backupInFlightLock) {
    return res.status(409).json({
      success: false,
      error: 'Proses backup lain sedang berjalan di server. Permintaan jadwal ini dilewati sementara.'
    });
  }

  backupInFlightLock = true;
  try {
    const authObj = await getServerGoogleAuth();
    if (!authObj) {
      return res.status(503).json({
        success: false,
        error: 'Google Auth server (GOOGLE_REFRESH_TOKEN / Service Account) belum terkonfigurasi untuk menjalankan backup otomatis.'
      });
    }

    const {
      targetBackupFolderId = DEFAULT_BACKUP_TARGET_FOLDER_ID,
      spreadsheetId = DEFAULT_MASTER_SPREADSHEET_ID,
      sourceFolderId = DEFAULT_SOURCE_PHOTOS_FOLDER_ID,
      backupSpreadsheetId,
      copySpreadsheet = true,
      copyPhotos = true,
      maxPhotos = 25,
      forceRefresh = true,
      force = false,
      forceFullScan = false,
      priorCopiedPhotos = 0,
      priorFailedPhotos = 0
    } = req.body || {};

    const result = await runMirrorDriveBackup({
      auth: authObj.auth,
      action: 'run',
      mode: 'SCHEDULED',
      targetBackupFolderId: String(targetBackupFolderId).trim(),
      spreadsheetId: String(spreadsheetId).trim(),
      sourceFolderId: String(sourceFolderId).trim(),
      backupSpreadsheetId: backupSpreadsheetId ? String(backupSpreadsheetId).trim() : undefined,
      copySpreadsheet: Boolean(copySpreadsheet),
      copyPhotos: Boolean(copyPhotos),
      maxPhotos: Number(maxPhotos) || 25,
      forceRefresh: Boolean(forceRefresh),
      forceRun: Boolean(force),
      forceFullScan: Boolean(forceFullScan),
      priorCopiedPhotos: Number(priorCopiedPhotos) || 0,
      priorFailedPhotos: Number(priorFailedPhotos) || 0
    });

    return res.status(result.statusCode).json(result.payload);
  } catch (error: any) {
    console.error('Error in /api/google/backup/scheduled:', error);
    const status = Number(error?.status) || 500;
    return res.status(status).json({
      success: false,
      error: error.message || 'Gagal menjalankan proses backup terjadwal 00:00 WIB.'
    });
  } finally {
    backupInFlightLock = false;
  }
});

/**
 * POST /api/google/backup
 * Manual Administrator backup endpoint (1-on-1 Mirror Spreadsheet + Incremental Photo Copy + Safety Guard).
 */
googleAuthRouter.post(
  '/backup',
  requireFirebaseAuth,
  requireRole(Role.ADMINISTRATOR),
  async (req, res) => {
    const {
      action = 'run',
      targetBackupFolderId = DEFAULT_BACKUP_TARGET_FOLDER_ID,
      spreadsheetId = DEFAULT_MASTER_SPREADSHEET_ID,
      sourceFolderId = DEFAULT_SOURCE_PHOTOS_FOLDER_ID,
      backupSpreadsheetId,
      copySpreadsheet = true,
      copyPhotos = true,
      maxPhotos = 50,
      forceRefresh = false,
      forceFullScan = false,
      userToken
    } = req.body || {};

    const isRunAction = action !== 'scan';
    if (isRunAction && backupInFlightLock) {
      return res.status(409).json({
        success: false,
        error: 'Proses backup lain sedang berjalan di server. Tunggu beberapa saat hingga selesai.'
      });
    }

    if (isRunAction) backupInFlightLock = true;
    try {
      let authObj = await getServerGoogleAuth();

      if (!authObj && userToken) {
        const oauth2Client = new OAuth2Client();
        oauth2Client.setCredentials({ access_token: userToken });
        authObj = { auth: oauth2Client, type: 'oauth' };
      }

      if (!authObj) {
        return res.status(503).json({
          success: false,
          error: 'Google Auth belum terkonfigurasi di server atau token tidak valid. Silakan hubungkan akun Google Anda.'
        });
      }

      const result = await runMirrorDriveBackup({
        auth: authObj.auth,
        action: action === 'scan' ? 'scan' : 'run',
        mode: 'MANUAL',
        targetBackupFolderId: String(targetBackupFolderId).trim(),
        spreadsheetId: String(spreadsheetId).trim(),
        sourceFolderId: String(sourceFolderId).trim(),
        backupSpreadsheetId: backupSpreadsheetId ? String(backupSpreadsheetId).trim() : undefined,
        copySpreadsheet: Boolean(copySpreadsheet),
        copyPhotos: Boolean(copyPhotos),
        maxPhotos: Number(maxPhotos) || 50,
        forceRefresh: Boolean(forceRefresh),
        forceFullScan: Boolean(forceFullScan)
      });

      return res.status(result.statusCode).json(result.payload);
    } catch (error: any) {
      console.error('Error in /api/google/backup:', error);
      const status = Number(error?.status) || 500;
      return res.status(status).json({
        success: false,
        error: error.message || 'Gagal menjalankan proses backup ke Google Drive cadangan.'
      });
    } finally {
      if (isRunAction) backupInFlightLock = false;
    }
  }
);

/**
 * Route: /api/google/photo-migration
 * Handles scanning Google Drive photo ownership and batch migrating files to tjatur.sadono@gmail.com.
 * Uses the exact same Google Drive cadangan folder & Google Sheet cadangan mirror as Backup Data Cadangan.
 */
googleAuthRouter.post('/photo-migration', async (req, res) => {
  try {
    const targetOwnerEmail = 'tjatur.sadono@gmail.com';
    const {
      action = 'scan',
      userToken,
      batchSize = 10,
      activeFolderId = DEFAULT_SOURCE_PHOTOS_FOLDER_ID,
      archiveFolderId = DEFAULT_BACKUP_TARGET_FOLDER_ID,
      batchMappings = [],
      fileIds = []
    } = req.body || {};

    const authObj = await getServerGoogleAuth();
    const sheets = createLightSheetsClient(authObj?.auth);
    const serviceDrive = createLightDriveClient(authObj?.auth);
    const spreadsheetId = DEFAULT_MASTER_SPREADSHEET_ID;

    // Helper to extract file ID from URL or ID string
    const extractId = (url?: any, fid?: any): string | null => {
      let id = String(fid || '').trim();
      if (!id && url) {
        const m = String(url).match(/\/d\/([a-zA-Z0-9_-]+)/) || String(url).match(/[?&]id=([a-zA-Z0-9_-]+)/);
        if (m) id = m[1];
      }
      return id && !id.startsWith('BBM_NOTA_') && !id.startsWith('MOCK_') && !id.startsWith('http') ? id : null;
    };

    const fetchFourAuditRanges = async (targetSheetId: string = spreadsheetId) => {
      try {
        const batchRes = await sheets.spreadsheets.values.batchGet({
          spreadsheetId: targetSheetId,
          ranges: ['Pengajuan!N2:O', 'Laporan!F2:G', 'Activity!J2:K', 'ItemReviewHistory!N2:O']
        });
        const vr = batchRes.data.valueRanges || [];
        return [
          { data: { values: (vr[0]?.values || []) as any[][] } },
          { data: { values: (vr[1]?.values || []) as any[][] } },
          { data: { values: (vr[2]?.values || []) as any[][] } },
          { data: { values: (vr[3]?.values || []) as any[][] } }
        ] as const;
      } catch {
        // Fallback if any sheet tab is missing
        const [p, l, a, h] = await Promise.all([
          sheets.spreadsheets.values.get({ spreadsheetId: targetSheetId, range: 'Pengajuan!N2:O' }).catch(() => ({ data: { values: [] as any[][] } })),
          sheets.spreadsheets.values.get({ spreadsheetId: targetSheetId, range: 'Laporan!F2:G' }).catch(() => ({ data: { values: [] as any[][] } })),
          sheets.spreadsheets.values.get({ spreadsheetId: targetSheetId, range: 'Activity!J2:K' }).catch(() => ({ data: { values: [] as any[][] } })),
          sheets.spreadsheets.values.get({ spreadsheetId: targetSheetId, range: 'ItemReviewHistory!N2:O' }).catch(() => ({ data: { values: [] as any[][] } }))
        ]);
        return [p, l, a, h] as const;
      }
    };

    const resolveBackupTargetInfo = async () => {
      let archiveFolderName = 'Google Drive Cadangan (Backup Data)';
      let backupSpreadsheet: { id: string; name: string; webViewLink?: string } | null = null;
      if (!authObj?.auth || !isValidGoogleDriveId(archiveFolderId)) {
        return { archiveFolderName, backupSpreadsheet };
      }

      try {
        const folderMeta = await serviceDrive.files.get({
          fileId: archiveFolderId,
          supportsAllDrives: true,
          fields: 'id, name'
        });
        if (folderMeta?.data?.name) {
          archiveFolderName = folderMeta.data.name;
        }
      } catch {}

      try {
        const masterMeta = await serviceDrive.files.get({
          fileId: spreadsheetId,
          supportsAllDrives: true,
          fields: 'id, name'
        });
        const masterName = masterMeta?.data?.name || 'DIOMS Database';
        const existingBackupFiles = await getFolderFilesCached(serviceDrive, archiveFolderId, false);
        const mirrorSheet = await resolveExistingMirrorSheet(serviceDrive, existingBackupFiles, masterName);
        if (mirrorSheet?.id) {
          backupSpreadsheet = {
            id: mirrorSheet.id,
            name: mirrorSheet.name,
            webViewLink: mirrorSheet.webViewLink || `https://docs.google.com/spreadsheets/d/${mirrorSheet.id}/edit`
          };
        }
      } catch (mirrorErr: any) {
        console.warn('[photo-migration] Could not resolve backup mirror spreadsheet:', mirrorErr?.message || mirrorErr);
      }

      return { archiveFolderName, backupSpreadsheet };
    };

    if (action === 'scan') {
      // 1. Fetch 4 sheets in 1 values.batchGet call (saves 3 Sheets API calls per scan)
      const [pengajuanRes, laporanRes, actRes, histRes] = await fetchFourAuditRanges();

      const dbFileIdSet = new Set<string>();
      (pengajuanRes.data.values || []).forEach((r: any[]) => { const id = extractId(r[0], r[1]); if (id) dbFileIdSet.add(id); });
      (laporanRes.data.values || []).forEach((r: any[]) => { const id = extractId(r[0], r[1]); if (id) dbFileIdSet.add(id); });
      (actRes.data.values || []).forEach((r: any[]) => { const id = extractId(r[0], r[1]); if (id) dbFileIdSet.add(id); });
      (histRes.data.values || []).forEach((r: any[]) => { const id = extractId(r[1], r[0]); if (id) dbFileIdSet.add(id); });

      const dbFileIds = Array.from(dbFileIdSet);

      // 2. Fetch all physical files in active Drive folder NOT owned by ops.depotel@gmail.com
      const nonDepotelFiles: Array<{
        id: string;
        name?: string;
        owners?: Array<{ displayName?: string; emailAddress?: string }>;
        webViewLink?: string;
        createdTime?: string;
        size?: string;
      }> = [];
      let pageToken: string | undefined = undefined;

      try {
        do {
          const listRes: any = await serviceDrive.files.list({
            q: `'${activeFolderId}' in parents and not '${targetOwnerEmail}' in owners and mimeType != 'application/vnd.google-apps.folder' and mimeType != 'application/vnd.google-apps.spreadsheet' and trashed = false`,
            fields: 'nextPageToken, files(id, name, owners, webViewLink, createdTime, size)',
            pageSize: 1000,
            pageToken,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true
          });
          const fetched = (listRes.data.files || []).filter((f: any) => Boolean(f?.id));
          nonDepotelFiles.push(...fetched);
          pageToken = listRes.data.nextPageToken;
        } while (pageToken);
      } catch (listErr) {
        console.warn('Could not list non-owner files in active folder:', listErr);
      }

      // Filter: files still in Google Sheets that are NOT owned by ops.depotel@gmail.com (need duplication)
      const nonDepotelDbFiles = nonDepotelFiles.filter(f => dbFileIdSet.has(f.id));
      const nonDepotelDbFileIds = nonDepotelDbFiles.map(f => f.id);

      // Filter: files NOT in Google Sheets and NOT owned by ops.depotel@gmail.com (orphaned files, ready for backup)
      const orphanedFiles = nonDepotelFiles.filter(f => !dbFileIdSet.has(f.id));
      const orphanedFileIds = orphanedFiles.map(f => f.id);

      // Total files already owned by ops.depotel@gmail.com in database
      const migratedDbFilesCount = Math.max(0, dbFileIds.length - nonDepotelDbFileIds.length);
      const { archiveFolderName, backupSpreadsheet } = await resolveBackupTargetInfo();

      const orphanedList = orphanedFiles.map(f => ({
        id: f.id,
        name: f.name || `foto_${f.id}.jpg`,
        ownerEmail: f.owners?.[0]?.emailAddress || 'Tidak diketahui',
        ownerName: f.owners?.[0]?.displayName || '',
        webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`,
        createdTime: f.createdTime,
        size: f.size
      }));

      const unmigratedDbList = nonDepotelDbFiles.map(f => ({
        id: f.id,
        name: f.name || `foto_${f.id}.jpg`,
        ownerEmail: f.owners?.[0]?.emailAddress || 'Tidak diketahui',
        ownerName: f.owners?.[0]?.displayName || '',
        webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`,
        createdTime: f.createdTime,
        size: f.size
      }));

      return res.json({
        success: true,
        totalDbFiles: dbFileIds.length,
        dbFileIds: nonDepotelDbFileIds,
        migratedDbFilesCount,
        totalDriveFiles: nonDepotelFiles.length,
        orphanedFileIds,
        orphanedList,
        unmigratedDbList,
        activeFolderId,
        archiveFolderId,
        archiveFolderName,
        backupSpreadsheet
      });
    }

    if (action === 'verify-ownership') {
      const [pengajuanRes, laporanRes, actRes, histRes] = await fetchFourAuditRanges();

      const sheetFileEntries: Array<{ sheet: string; fileId: string }> = [];
      const dbFileIdSet = new Set<string>();

      const extractEntry = (val: any, sheet: string) => {
        if (!val) return;
        const str = String(val).trim();
        const m = str.match(/\/d\/([a-zA-Z0-9_-]+)/) || str.match(/[?&]id=([a-zA-Z0-9_-]+)/);
        let id: string | null = null;
        if (m) id = m[1];
        else if (str.length > 20 && !str.startsWith('http') && !str.startsWith('MOCK_') && !str.startsWith('BBM_NOTA_')) {
          id = str;
        }
        if (id) {
          dbFileIdSet.add(id);
          sheetFileEntries.push({ sheet, fileId: id });
        }
      };

      (pengajuanRes.data.values || []).forEach((r: any[]) => { extractEntry(r[0], 'Pengajuan'); extractEntry(r[1], 'Pengajuan'); });
      (laporanRes.data.values || []).forEach((r: any[]) => { extractEntry(r[0], 'Laporan'); extractEntry(r[1], 'Laporan'); });
      (actRes.data.values || []).forEach((r: any[]) => { extractEntry(r[0], 'Activity'); extractEntry(r[1], 'Activity'); });
      (histRes.data.values || []).forEach((r: any[]) => { extractEntry(r[1], 'ItemReviewHistory'); extractEntry(r[0], 'ItemReviewHistory'); });

      // 2. Query ALL files in Drive active folder that are NOT owned by tjatur.sadono@gmail.com
      const nonDepotelFiles: Array<{
        id: string;
        name?: string;
        owners?: Array<{ displayName?: string; emailAddress?: string }>;
        webViewLink?: string;
        createdTime?: string;
        size?: string;
      }> = [];
      let pageToken: string | undefined = undefined;

      try {
        do {
          const listRes: any = await serviceDrive.files.list({
            q: `'${activeFolderId}' in parents and not '${targetOwnerEmail}' in owners and mimeType != 'application/vnd.google-apps.folder' and mimeType != 'application/vnd.google-apps.spreadsheet' and trashed = false`,
            fields: 'nextPageToken, files(id, name, owners, webViewLink, createdTime, size)',
            pageSize: 1000,
            pageToken,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true
          });
          const fetched = (listRes.data.files || []).filter((f: any) => Boolean(f?.id));
          nonDepotelFiles.push(...fetched);
          pageToken = listRes.data.nextPageToken;
        } while (pageToken);
      } catch (listErr) {
        console.warn('Could not list non-owner files in active folder:', listErr);
      }

      const nonDepotelSet = new Set(nonDepotelFiles.map(f => f.id));

      // 3. Cross-check 100% of all Google Sheet links against non-depotel files
      const sheetMatches = sheetFileEntries.filter(e => nonDepotelSet.has(e.fileId));
      const uniqueNonDepotelSheetIds = new Set(sheetMatches.map(e => e.fileId));

      const totalUniqueFiles = dbFileIdSet.size;
      const unmigratedCount = uniqueNonDepotelSheetIds.size;
      const verifiedCount = Math.max(0, totalUniqueFiles - unmigratedCount);
      const percentage = totalUniqueFiles > 0 ? Number(((verifiedCount / totalUniqueFiles) * 100).toFixed(1)) : 100;

      // Detailed itemized lists for administrator inspection
      const orphanedList = nonDepotelFiles
        .filter(f => !dbFileIdSet.has(f.id))
        .map(f => ({
          id: f.id,
          name: f.name || `foto_${f.id}.jpg`,
          ownerEmail: f.owners?.[0]?.emailAddress || 'Tidak diketahui',
          ownerName: f.owners?.[0]?.displayName || '',
          webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`,
          createdTime: f.createdTime,
          size: f.size
        }));

      const unmigratedDbList = nonDepotelFiles
        .filter(f => dbFileIdSet.has(f.id))
        .map(f => {
          const occ = sheetMatches.filter(m => m.fileId === f.id);
          const sheetsUsed = Array.from(new Set(occ.map(o => o.sheet)));
          return {
            id: f.id,
            name: f.name || `foto_${f.id}.jpg`,
            ownerEmail: f.owners?.[0]?.emailAddress || 'Tidak diketahui',
            ownerName: f.owners?.[0]?.displayName || '',
            webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`,
            createdTime: f.createdTime,
            size: f.size,
            sheets: sheetsUsed
          };
        });

      const { archiveFolderName, backupSpreadsheet } = await resolveBackupTargetInfo();

      return res.json({
        success: true,
        isFullAudit: true,
        archiveFolderId,
        archiveFolderName,
        backupSpreadsheet,
        database: {
          totalCells: sheetFileEntries.length,
          totalUniqueFiles,
          verifiedFilesCount: verifiedCount,
          unmigratedFilesCount: unmigratedCount,
          percentage,
          unmigratedFileIds: Array.from(uniqueNonDepotelSheetIds),
          sheetBreakdown: {
            Pengajuan: {
              total: sheetFileEntries.filter(e => e.sheet === 'Pengajuan').length,
              unmigrated: sheetMatches.filter(e => e.sheet === 'Pengajuan').length
            },
            Laporan: {
              total: sheetFileEntries.filter(e => e.sheet === 'Laporan').length,
              unmigrated: sheetMatches.filter(e => e.sheet === 'Laporan').length
            },
            Activity: {
              total: sheetFileEntries.filter(e => e.sheet === 'Activity').length,
              unmigrated: sheetMatches.filter(e => e.sheet === 'Activity').length
            },
            ItemReviewHistory: {
              total: sheetFileEntries.filter(e => e.sheet === 'ItemReviewHistory').length,
              unmigrated: sheetMatches.filter(e => e.sheet === 'ItemReviewHistory').length
            }
          }
        },
        folder: {
          nonDepotelTotal: nonDepotelFiles.length,
          nonDepotelInDatabase: unmigratedCount,
          orphanedReadyForBackup: Math.max(0, nonDepotelFiles.length - unmigratedCount)
        },
        orphanedList,
        unmigratedDbList,
        databaseSample: {
          sampled: totalUniqueFiles,
          ownedByDepotel: verifiedCount,
          ownedByOther: unmigratedCount,
          depotelPercentage: Math.round(percentage)
        },
        folderSample: {
          sampled: nonDepotelFiles.length,
          ownedByDepotel: verifiedCount,
          ownedByOther: unmigratedCount,
          depotelPercentage: Math.round(percentage)
        }
      });
    }

    if (action === 'commit-batch') {
      const mappings: Array<{ oldFileId: string; newFileId: string; newWebViewLink: string; fileName?: string }> = batchMappings || [];
      if (mappings.length === 0) {
        return res.json({ success: true, updatedCells: 0, movedFiles: 0, results: [] });
      }

      // Fetch 4 sheets in 1 batchGet call
      const [pengajuanRes, laporanRes, actRes, histRes] = await fetchFourAuditRanges();

      const sheetUpdateRequests: any[] = [];
      const movedResults: any[] = [];

      for (const item of mappings) {
        const { oldFileId, newFileId, newWebViewLink } = item;
        if (!oldFileId || !newFileId) continue;

        // Queue cell updates
        // 1. Pengajuan
        (pengajuanRes.data.values || []).forEach((row: any[], idx: number) => {
          const rowIdx = idx + 2;
          if (row[0]?.includes(oldFileId) || row[1]?.trim() === oldFileId) {
            sheetUpdateRequests.push({
              range: `Pengajuan!N${rowIdx}:O${rowIdx}`,
              values: [[newWebViewLink, newFileId]]
            });
          }
        });

        // 2. Laporan
        (laporanRes.data.values || []).forEach((row: any[], idx: number) => {
          const rowIdx = idx + 2;
          if (row[0]?.includes(oldFileId) || row[1]?.trim() === oldFileId) {
            sheetUpdateRequests.push({
              range: `Laporan!F${rowIdx}:G${rowIdx}`,
              values: [[newWebViewLink, newFileId]]
            });
          }
        });

        // 3. Activity
        (actRes.data.values || []).forEach((row: any[], idx: number) => {
          const rowIdx = idx + 2;
          if (row[0]?.includes(oldFileId) || row[1]?.trim() === oldFileId) {
            sheetUpdateRequests.push({
              range: `Activity!J${rowIdx}:K${rowIdx}`,
              values: [[newWebViewLink, newFileId]]
            });
          }
        });

        // 4. ItemReviewHistory
        (histRes.data.values || []).forEach((row: any[], idx: number) => {
          const rowIdx = idx + 2;
          if (row[1]?.includes(oldFileId) || row[0]?.trim() === oldFileId) {
            sheetUpdateRequests.push({
              range: `ItemReviewHistory!N${rowIdx}:O${rowIdx}`,
              values: [[newFileId, newWebViewLink]]
            });
          }
        });

        // Move old file to archive folder
        let moved = false;
        try {
          await serviceDrive.files.update({
            fileId: oldFileId,
            addParents: archiveFolderId,
            removeParents: activeFolderId,
            supportsAllDrives: true
          });
          moved = true;
        } catch (mvErr) {
          console.warn(`Could not move old file ${oldFileId} to archive folder:`, mvErr);
        }

        movedResults.push({ oldFileId, newFileId, moved });
      }

      // Execute chunked batch update on Google Sheets (Master)
      if (sheetUpdateRequests.length > 0) {
        await executeChunkedServerValuesBatchUpdate(
          sheets,
          spreadsheetId,
          sheetUpdateRequests,
          'USER_ENTERED'
        );
      }

      // Also sync matching link updates to the Google Sheet Cadangan mirror (same sheet as Backup Data Cadangan)
      let backupUpdatedCells = 0;
      const { backupSpreadsheet } = await resolveBackupTargetInfo();
      if (backupSpreadsheet?.id && backupSpreadsheet.id !== spreadsheetId) {
        try {
          const [bPengajuan, bLaporan, bAct, bHist] = await fetchFourAuditRanges(backupSpreadsheet.id);
          const backupUpdateRequests: any[] = [];
          for (const item of mappings) {
            const { oldFileId, newFileId, newWebViewLink } = item;
            if (!oldFileId || !newFileId) continue;

            (bPengajuan.data.values || []).forEach((row: any[], idx: number) => {
              const rowIdx = idx + 2;
              if (row[0]?.includes(oldFileId) || row[1]?.trim() === oldFileId) {
                backupUpdateRequests.push({
                  range: `Pengajuan!N${rowIdx}:O${rowIdx}`,
                  values: [[newWebViewLink, newFileId]]
                });
              }
            });
            (bLaporan.data.values || []).forEach((row: any[], idx: number) => {
              const rowIdx = idx + 2;
              if (row[0]?.includes(oldFileId) || row[1]?.trim() === oldFileId) {
                backupUpdateRequests.push({
                  range: `Laporan!F${rowIdx}:G${rowIdx}`,
                  values: [[newWebViewLink, newFileId]]
                });
              }
            });
            (bAct.data.values || []).forEach((row: any[], idx: number) => {
              const rowIdx = idx + 2;
              if (row[0]?.includes(oldFileId) || row[1]?.trim() === oldFileId) {
                backupUpdateRequests.push({
                  range: `Activity!J${rowIdx}:K${rowIdx}`,
                  values: [[newWebViewLink, newFileId]]
                });
              }
            });
            (bHist.data.values || []).forEach((row: any[], idx: number) => {
              const rowIdx = idx + 2;
              if (row[1]?.includes(oldFileId) || row[0]?.trim() === oldFileId) {
                backupUpdateRequests.push({
                  range: `ItemReviewHistory!N${rowIdx}:O${rowIdx}`,
                  values: [[newFileId, newWebViewLink]]
                });
              }
            });
          }

          if (backupUpdateRequests.length > 0) {
            await executeChunkedServerValuesBatchUpdate(
              sheets,
              backupSpreadsheet.id,
              backupUpdateRequests,
              'USER_ENTERED'
            );
            backupUpdatedCells = backupUpdateRequests.length;
          }
        } catch (backupSyncErr: any) {
          console.warn('[photo-migration] Could not sync link updates to backup mirror sheet:', backupSyncErr?.message || backupSyncErr);
        }
      }

      return res.json({
        success: true,
        updatedCells: sheetUpdateRequests.length,
        backupUpdatedCells,
        backupSpreadsheet,
        movedFiles: movedResults.filter(r => r.moved).length,
        results: movedResults
      });
    }

    if (action === 'archive-orphaned') {
      const itemsToMove: string[] = (fileIds || []).slice(0, 50);
      let movedCount = 0;

      // Prioritize userToken (tjatur.sadono@gmail.com, the activeFolderId owner) for authority to move/remove children
      let driveClient = serviceDrive;
      if (userToken && userToken !== 'mock_demo_token') {
        const userAuth = new OAuth2Client();
        userAuth.setCredentials({ access_token: userToken });
        driveClient = createLightDriveClient(userAuth);
      }

      for (const fId of itemsToMove) {
        let moved = false;
        // Attempt 1: Move from activeFolderId to archiveFolderId (Backup Data Cadangan Drive folder)
        try {
          await driveClient.files.update({
            fileId: fId,
            addParents: archiveFolderId,
            removeParents: activeFolderId,
            supportsAllDrives: true,
            enforceSingleParent: true
          });
          moved = true;
        } catch (mErr: any) {
          // Attempt 2: If addParents to archiveFolder fails (cross-domain restrictions on external files),
          // remove the file from activeFolderId directly since ops.depotel@gmail.com owns activeFolderId
          try {
            await driveClient.files.update({
              fileId: fId,
              removeParents: activeFolderId,
              supportsAllDrives: true
            });
            moved = true;
          } catch (rErr: any) {
            console.warn(`Could not move/remove orphaned file ${fId}:`, rErr?.message || mErr?.message);
          }
        }

        if (moved) {
          movedCount++;
        }
      }

      return res.json({
        success: true,
        movedCount,
        remainingCount: Math.max(0, (fileIds || []).length - itemsToMove.length)
      });
    }

    return res.status(400).json({ success: false, error: 'Aksi tidak dikenali.' });
  } catch (err: any) {
    console.error('Error in /api/google/photo-migration:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Gagal memproses migrasi foto.'
    });
  }
});

