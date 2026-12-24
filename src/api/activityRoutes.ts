import express from 'express';
import stream from 'stream';
import {
  createLightDriveClient,
  createLightSheetsClient,
  type LightDriveClient,
  type LightSheetsClient
} from '../lib/googleRestClient.js';
import { getServerGoogleAuth, getServiceAccountAuth } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import { requireFirebaseAuth, resolveUserRole } from './authMiddleware.js';
import { Role, UserActivity } from '../types.js';

export const activityRouter = express.Router();

const SAFE_GOOGLE_ID_RE = /^[a-zA-Z0-9_-]{10,120}$/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const INDONESIAN_PLAT_FLEXIBLE_RE = /^[A-Z]{1,2}\d{1,4}[A-Z]{1,3}$/;
const MAX_PHOTO_BYTES = 12 * 1024 * 1024; // 12 MB decoded limit
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

// In-memory idempotency cache (30 min TTL) + in-flight deduplication to prevent duplicate uploads/rows on retries
const IDEMPOTENCY_TTL_MS = 30 * 60 * 1000;
const completedSubmissions = new Map<string, { activity: UserActivity; expiresAt: number }>();
const inFlightSubmissions = new Map<string, Promise<UserActivity>>();

interface ServerActivityCoordEntry {
  lat: number;
  lon: number;
  timestampMs: number;
  siteId: string;
}

interface ActivitySheetCacheEntry {
  ids: Set<string>;
  latestByUserDate: Map<string, ServerActivityCoordEntry>;
  coord6DatesByUser: Map<string, Set<string>>;
  fetchedAt: number;
}

// In-memory Activity index cache per spreadsheetId (15 min TTL):
// Cold read fetches Activity!A:H once (same 1 API call as A:A) to power zero-extra-cost server-side GPS audit;
// warm requests only perform a 2-cell health check (Activity!A1:A2).
const ACTIVITY_IDS_CACHE_TTL_MS = 15 * 60 * 1000;
const knownActivityIdsCache = new Map<string, ActivitySheetCacheEntry>();

function haversineMetersServer(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function parseServerCoordPair(raw?: string): { lat: number; lon: number; coord6: string } | null {
  if (!raw) return null;
  const clean = String(raw).replace(/[()\[\]]/g, '').trim();
  const parts = clean.split(/[\s,]+/);
  if (parts.length < 2) return null;
  const lat = parseFloat(parts[0]);
  const lon = parseFloat(parts[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon, coord6: `${lat.toFixed(6)},${lon.toFixed(6)}` };
}

function parseSheetJakartaTimestampMs(rawTs?: string): number {
  if (!rawTs) return 0;
  const str = String(rawTs).trim();
  if (!str) return 0;
  // Format id-ID e.g. "05/12/2026, 14.30.15" or "5/12/2026 14:30:15" (Asia/Jakarta = UTC+7)
  const m = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:[,\s]+(\d{1,2})[\.:](\d{1,2})(?:[\.:](\d{1,2}))?)?/);
  if (m) {
    const [, d, mo, y, h = '0', mi = '0', s = '0'] = m;
    const utcMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h) - 7, Number(mi), Number(s));
    if (Number.isFinite(utcMs) && utcMs > 0) return utcMs;
  }
  const direct = Date.parse(str);
  return Number.isFinite(direct) && direct > 0 ? direct : 0;
}

function pruneIdempotencyCache(): void {
  const now = Date.now();
  for (const [key, entry] of completedSubmissions.entries()) {
    if (entry.expiresAt <= now) {
      completedSubmissions.delete(key);
    }
  }
  if (completedSubmissions.size > 500) {
    const excess = completedSubmissions.size - 400;
    let removed = 0;
    for (const key of completedSubmissions.keys()) {
      completedSubmissions.delete(key);
      removed++;
      if (removed >= excess) break;
    }
  }
}

function getTodayJakartaYmd(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date());
    const y = parts.find(p => p.type === 'year')?.value || String(new Date().getFullYear());
    const m = parts.find(p => p.type === 'month')?.value || '01';
    const d = parts.find(p => p.type === 'day')?.value || '01';
    return `${y}-${m}-${d}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function sanitizeFreeTextForSheets(value: unknown, maxLen: number): string {
  const str = String(value ?? '').trim().slice(0, maxLen);
  if (!str) return '';
  // Guard against spreadsheet formula injection on untrusted free-text cells (leave '-' untouched for coordinates/dates)
  if (/^[=+@]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function sanitizeSafeFileName(rawName: unknown, fallbackExt = '.jpg'): string {
  const cleaned = String(rawName ?? '')
    .trim()
    .replace(/^.*[\\/]/, '') // strip any directory segments
    .replace(/^\.+/, '') // strip leading dots
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120);
  if (!cleaned) {
    return `ACT_${Date.now()}${fallbackExt}`;
  }
  return cleaned;
}

function parseValidatedPhoto(
  photoBase64: unknown,
  photoFileName: unknown
): { buffer: Buffer; mimeType: string; fileName: string } | null {
  if (!photoBase64 || typeof photoBase64 !== 'string') return null;
  const trimmed = photoBase64.trim();
  if (!trimmed) return null;

  let mimeType = 'image/jpeg';
  let rawBase64 = trimmed;

  if (trimmed.startsWith('data:')) {
    const match = trimmed.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/s);
    if (!match) {
      throw new Error('Format data gambar tidak valid.');
    }
    mimeType = match[1].toLowerCase().trim();
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    rawBase64 = match[2].trim();
  }

  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
    throw new Error(`Format gambar (${mimeType}) tidak didukung. Gunakan JPEG, PNG, atau WebP.`);
  }

  const buffer = Buffer.from(rawBase64, 'base64');
  if (!buffer || buffer.length === 0) {
    throw new Error('Berkas gambar kosong atau rusak.');
  }
  if (buffer.length > MAX_PHOTO_BYTES) {
    throw new Error('Ukuran berkas foto melebihi batas maksimal 12 MB.');
  }

  const ext = mimeType === 'image/png' ? '.png' : mimeType === 'image/webp' ? '.webp' : '.jpg';
  const fileName = sanitizeSafeFileName(photoFileName, ext);

  return { buffer, mimeType, fileName };
}

async function uploadPhotoToDrive(
  primaryAuth: any,
  saAuth: any,
  folderId: string,
  photo: { buffer: Buffer; mimeType: string; fileName: string }
): Promise<{ fileId: string; viewUrl: string; driveClient: LightDriveClient; permissionPromise: Promise<any> }> {
  const attemptUpload = async (
    authClient: any
  ): Promise<{ fileId: string; viewUrl: string; driveClient: LightDriveClient; permissionPromise: Promise<any> }> => {
    const drive = createLightDriveClient(authClient);
    const metadata: any = { name: photo.fileName };
    if (folderId) {
      metadata.parents = [folderId];
    }

    let createdFile;
    let uploadedToParentFolder = Boolean(folderId);
    try {
      const s1 = new stream.PassThrough();
      s1.end(photo.buffer);
      createdFile = await drive.files.create({
        requestBody: metadata,
        media: { mimeType: photo.mimeType, body: s1 },
        supportsAllDrives: true,
        fields: 'id, webViewLink'
      });
    } catch (parentErr: any) {
      console.warn('[ActivityAPI] Drive upload with folder failed, trying Drive root:', parentErr?.message || parentErr);
      uploadedToParentFolder = false;
      delete metadata.parents;
      const s2 = new stream.PassThrough();
      s2.end(photo.buffer);
      createdFile = await drive.files.create({
        requestBody: metadata,
        media: { mimeType: photo.mimeType, body: s2 },
        supportsAllDrives: true,
        fields: 'id, webViewLink'
      });
    }

    const fileId = createdFile.data.id || '';
    if (!fileId) {
      throw new Error('Google Drive tidak mengembalikan ID berkas yang valid.');
    }
    const viewUrl = createdFile.data.webViewLink || `https://drive.google.com/file/d/${fileId}/view`;

    // Active parent folder already grants public reader inheritance (anyone: reader).
    // Only set per-file permission if upload fell back to Drive root (saves 1 Drive API call per upload).
    const permissionPromise: Promise<unknown> = uploadedToParentFolder
      ? Promise.resolve()
      : drive.permissions
          .create({
            fileId,
            supportsAllDrives: true,
            requestBody: { role: 'reader', type: 'anyone' }
          })
          .catch((permErr: any) => {
            console.warn('[ActivityAPI] Could not set public permission on Drive file:', permErr?.message || permErr);
          });

    return { fileId, viewUrl, driveClient: drive, permissionPromise };
  };

  try {
    return await attemptUpload(primaryAuth);
  } catch (primaryErr: any) {
    if (saAuth && saAuth !== primaryAuth) {
      console.warn('[ActivityAPI] Primary Drive upload failed, trying Service Account fallback:', primaryErr?.message || primaryErr);
      return await attemptUpload(saAuth);
    }
    throw primaryErr;
  }
}

async function rollbackDriveFile(
  driveClient: LightDriveClient | null,
  fileId: string
): Promise<boolean> {
  if (!driveClient || !fileId) return false;
  try {
    await driveClient.files.delete({
      fileId,
      supportsAllDrives: true
    });
    console.log(`[ActivityAPI] Rolled back orphan Drive file ${fileId} after Sheet write failure.`);
    return true;
  } catch (deleteErr: any) {
    console.warn(`[ActivityAPI] Hard delete failed for ${fileId}, attempting trash fallback:`, deleteErr?.message || deleteErr);
    try {
      await driveClient.files.update({
        fileId,
        supportsAllDrives: true,
        requestBody: { trashed: true }
      });
      console.log(`[ActivityAPI] Trashed orphan Drive file ${fileId} after Sheet write failure.`);
      return true;
    } catch (trashErr: any) {
      console.error(`[ActivityAPI] Failed to rollback Drive file ${fileId}:`, trashErr?.message || trashErr);
      return false;
    }
  }
}

async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * POST /api/activities
 * Unified, server-authenticated atomic Activity submission:
 * 1. Verifies user identity from signed session/Firebase token.
 * 2. Pre-verifies Activity sheet availability & generates unique ActivityID BEFORE uploading to Drive.
 * 3. Uploads photo via server Google auth (OAuth -> Service Account fallback).
 * 4. Appends row to Google Sheet Activity!A1:append (with retry & SA fallback).
 * 5. Automatically deletes/trashes uploaded Drive file if Sheet write fails (zero orphan files).
 */
activityRouter.post('/', requireFirebaseAuth, async (req, res) => {
  try {
    const authenticatedEmail = String(req.user?.email || '').trim().toLowerCase();
    if (!authenticatedEmail) {
      return res.status(401).json({
        success: false,
        error: 'Identitas pengguna tidak ditemukan pada sesi login (HTTP 401).'
      });
    }

    const body = req.body || {};
    const serverConfig = readServerConfig();

    const rawSpreadsheetId = typeof body.spreadsheetId === 'string' ? body.spreadsheetId.trim() : '';
    const spreadsheetId = SAFE_GOOGLE_ID_RE.test(rawSpreadsheetId)
      ? rawSpreadsheetId
      : serverConfig.spreadsheetId;

    const rawDriveFolderId = typeof body.driveFolderId === 'string' ? body.driveFolderId.trim() : '';
    const driveFolderId = SAFE_GOOGLE_ID_RE.test(rawDriveFolderId)
      ? rawDriveFolderId
      : serverConfig.driveFolderId;

    // Validate required activity fields
    const rawTanggal = String(body.tanggal || '').trim();
    const tanggal = YMD_RE.test(rawTanggal) ? rawTanggal : getTodayJakartaYmd();

    const siteId = String(body.siteId || '').trim().slice(0, 120);
    if (!siteId) {
      return res.status(400).json({
        success: false,
        error: 'Site ID wajib diisi untuk menyimpan Log Kegiatan Harian.'
      });
    }

    const coordinatesActual = String(body.coordinatesActual || '').trim().slice(0, 100);
    const rawCoordLower = coordinatesActual.toLowerCase();
    const isInvalidGps =
      !rawCoordLower ||
      rawCoordLower.includes('tidak') ||
      rawCoordLower.includes('belum') ||
      rawCoordLower.includes('gagal') ||
      rawCoordLower.includes('error');
    if (isInvalidGps) {
      return res.status(400).json({
        success: false,
        error: 'Data koordinat GPS wajib ada untuk menyimpan Log Kegiatan Harian.'
      });
    }

    const siteName = sanitizeFreeTextForSheets(body.siteName, 250);
    const coordinatesDb = String(body.coordinatesDb || '').trim().slice(0, 100);
    const keterangan = sanitizeFreeTextForSheets(body.keterangan, 2000);
    const jenisKendaraan = String(body.jenisKendaraan || '').trim().slice(0, 80);
    const platNomor = String(body.platNomor || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 20);

    // Enforce flexible Indonesian license plate format strictly for ROLE USER
    const effectiveRole = req.user?.role || (await resolveUserRole(authenticatedEmail));
    if (effectiveRole === Role.USER) {
      const vehicleLower = jenisKendaraan.toLowerCase();
      const isPlatRequiredForVehicle = vehicleLower === 'mobil' || vehicleLower === 'sepeda motor';
      if (isPlatRequiredForVehicle && !platNomor) {
        return res.status(400).json({
          success: false,
          error: 'Plat Nomor Kendaraan wajib diisi untuk jenis kendaraan Mobil atau Sepeda Motor.'
        });
      }
      if ((isPlatRequiredForVehicle || platNomor.length > 0) && !INDONESIAN_PLAT_FLEXIBLE_RE.test(platNomor)) {
        return res.status(400).json({
          success: false,
          error:
            'Plat Nomor Kendaraan tidak boleh hanya angka. Wajib sesuai format plat Indonesia (1–2 huruf depan + 1–4 angka + 1–3 huruf belakang, contoh: B1234XYZ atau AB123CD).'
        });
      }
    }
    const isBackup: boolean | undefined =
      typeof body.isBackup === 'boolean' ? body.isBackup : undefined;
    const clientIndikasiFake = Boolean(body.indikasiFake);
    const clientFakeReason = sanitizeFreeTextForSheets(body.fakeReason, 450);
    const gpsAccuracyMeters: number | null =
      typeof body.gpsAccuracyMeters === 'number' && Number.isFinite(body.gpsAccuracyMeters)
        ? body.gpsAccuracyMeters
        : null;
    const clientCapturedAtMs: number | null =
      typeof body.clientCapturedAtMs === 'number' && Number.isFinite(body.clientCapturedAtMs) && body.clientCapturedAtMs > 0
        ? body.clientCapturedAtMs
        : null;

    let parsedPhoto: { buffer: Buffer; mimeType: string; fileName: string } | null = null;
    try {
      parsedPhoto = parseValidatedPhoto(body.photoBase64, body.photoFileName);
    } catch (photoValErr: any) {
      return res.status(400).json({
        success: false,
        error: photoValErr?.message || 'Berkas foto tidak valid.'
      });
    }

    // Idempotency key prevents duplicate Drive files or duplicate Sheet rows on network timeouts/retries
    const rawClientSubId =
      typeof body.clientSubmissionId === 'string' ? body.clientSubmissionId.trim().slice(0, 160) : '';
    const idempotencyKey = rawClientSubId ? `${authenticatedEmail}::${rawClientSubId}` : '';

    if (idempotencyKey) {
      pruneIdempotencyCache();
      const cached = completedSubmissions.get(idempotencyKey);
      if (cached && cached.expiresAt > Date.now()) {
        return res.json({
          success: true,
          deduplicated: true,
          activity: cached.activity
        });
      }
      const existingFlight = inFlightSubmissions.get(idempotencyKey);
      if (existingFlight) {
        const sharedActivity = await existingFlight;
        return res.json({
          success: true,
          deduplicated: true,
          activity: sharedActivity
        });
      }
    }

    const executeAtomicSave = async (): Promise<UserActivity> => {
      const primaryAuthObj = await getServerGoogleAuth();
      const saAuth = getServiceAccountAuth();

      if (!primaryAuthObj && !saAuth) {
        throw Object.assign(
          new Error('Koneksi database server tidak aktif (Google Auth belum dikonfigurasi).'),
          { statusCode: 503 }
        );
      }

      const primaryAuth = primaryAuthObj ? primaryAuthObj.auth : saAuth;
      let activeSheetsAuth = primaryAuth;
      let sheetsClient: LightSheetsClient = createLightSheetsClient(activeSheetsAuth);

      // STEP 1: Pre-verify Activity sheet accessibility & obtain existing IDs + server GPS audit index BEFORE touching Google Drive.
      // Cold read fetches Activity!A:H in 1 API call; warm requests only read 2 cells (Activity!A1:A2).
      const nowMs = Date.now();
      const cachedIdEntry = knownActivityIdsCache.get(spreadsheetId);
      const isIdCacheWarm = Boolean(cachedIdEntry && nowMs - cachedIdEntry.fetchedAt < ACTIVITY_IDS_CACHE_TTL_MS);
      const checkRange = isIdCacheWarm ? 'Activity!A1:A2' : 'Activity!A:H';
      const cacheEntry: ActivitySheetCacheEntry =
        isIdCacheWarm && cachedIdEntry
          ? cachedIdEntry
          : {
              ids: new Set<string>(),
              latestByUserDate: new Map<string, ServerActivityCoordEntry>(),
              coord6DatesByUser: new Map<string, Set<string>>(),
              fetchedAt: nowMs
            };
      const existingIds = cacheEntry.ids;

      const populateOrVerifyIds = async (client: LightSheetsClient) => {
        const checkRes = await client.spreadsheets.values.get({
          spreadsheetId,
          range: checkRange
        });
        const rows = checkRes.data.values || [];
        if (isIdCacheWarm) {
          for (const row of rows) {
            if (row && row[0]) {
              existingIds.add(String(row[0]).trim().toUpperCase());
            }
          }
          return;
        }

        // Cold read of Activity!A:H: A=ID, B=UserEmail, C=Tanggal, D=CreatedAt, E=SiteID, F=SiteName, G=CoordinatesDb, H=CoordinatesActual
        for (let i = 1; i < rows.length; i++) {
          const row = rows[i];
          if (!row) continue;
          const rowId = row[0] ? String(row[0]).trim().toUpperCase() : '';
          if (rowId) existingIds.add(rowId);

          const rowEmail = String(row[1] || '').trim().toLowerCase();
          const rowTanggal = String(row[2] || '').trim();
          const rowCreatedAt = String(row[3] || '').trim();
          const rowSiteId = String(row[4] || '').trim();
          const parsedCoord = parseServerCoordPair(row[7]);

          if (!rowEmail || !parsedCoord) continue;

          if (rowTanggal) {
            const coordKey = `${rowEmail}::${parsedCoord.coord6}`;
            let dateSet = cacheEntry.coord6DatesByUser.get(coordKey);
            if (!dateSet) {
              dateSet = new Set<string>();
              cacheEntry.coord6DatesByUser.set(coordKey, dateSet);
            }
            dateSet.add(rowTanggal);

            const tsMs = parseSheetJakartaTimestampMs(rowCreatedAt);
            if (tsMs > 0) {
              const userDateKey = `${rowEmail}::${rowTanggal}`;
              const prevLatest = cacheEntry.latestByUserDate.get(userDateKey);
              if (!prevLatest || tsMs > prevLatest.timestampMs) {
                cacheEntry.latestByUserDate.set(userDateKey, {
                  lat: parsedCoord.lat,
                  lon: parsedCoord.lon,
                  timestampMs: tsMs,
                  siteId: rowSiteId
                });
              }
            }
          }
        }
        cacheEntry.fetchedAt = Date.now();
        knownActivityIdsCache.set(spreadsheetId, cacheEntry);
      };

      try {
        await populateOrVerifyIds(sheetsClient);
      } catch (primaryReadErr: any) {
        if (saAuth && activeSheetsAuth !== saAuth) {
          console.warn(
            '[ActivityAPI] Primary Sheets read failed, switching to Service Account:',
            primaryReadErr?.message || primaryReadErr
          );
          activeSheetsAuth = saAuth;
          sheetsClient = createLightSheetsClient(saAuth);
          try {
            await populateOrVerifyIds(sheetsClient);
          } catch (saReadErr: any) {
            throw Object.assign(
              new Error(
                `Koneksi database Google Sheet gagal sebelum unggah foto (${saReadErr?.message || 'network error'}).`
              ),
              { statusCode: 503 }
            );
          }
        } else {
          throw Object.assign(
            new Error(
              `Koneksi database Google Sheet gagal sebelum unggah foto (${primaryReadErr?.message || 'network error'}).`
            ),
            { statusCode: 503 }
          );
        }
      }

      // Generate unique ActivityID and register immediately in memory set
      const todayStr = tanggal.replace(/-/g, '');
      let activityId = `ACT-${todayStr}-${Math.floor(1000 + Math.random() * 9000)}`;
      let attempts = 0;
      while (existingIds.has(activityId.toUpperCase()) && attempts < 20) {
        activityId = `ACT-${todayStr}-${Math.floor(1000 + Math.random() * 9000)}`;
        attempts++;
      }
      if (existingIds.has(activityId.toUpperCase())) {
        activityId = `ACT-${todayStr}-${Date.now().toString().slice(-6)}`;
      }
      existingIds.add(activityId.toUpperCase());

      // STEP 2: Upload photo to Google Drive (only after Sheets pre-check succeeded)
      let finalBuktiUrl = '';
      let finalBuktiFileId = '';
      let uploadedDriveClient: LightDriveClient | null = null;
      let pendingPermissionPromise: Promise<any> | null = null;

      if (parsedPhoto) {
        try {
          const uploadRes = await uploadPhotoToDrive(primaryAuth, saAuth, driveFolderId, parsedPhoto);
          finalBuktiFileId = uploadRes.fileId;
          finalBuktiUrl = uploadRes.viewUrl;
          uploadedDriveClient = uploadRes.driveClient;
          pendingPermissionPromise = uploadRes.permissionPromise;
        } catch (upErr: any) {
          throw Object.assign(
            new Error(
              `Gagal mengunggah foto ke Google Drive (koneksi terganggu: ${upErr?.message || 'upload failed'}).`
            ),
            { statusCode: 502 }
          );
        }
      }

      // STEP 2b: Tamper-Proof Server-Side GPS Integrity Audit (uses server clock + warm index + free Vercel IP headers)
      let finalIndikasiFake = clientIndikasiFake;
      const serverAuditFlags: string[] = [];
      const serverNowMs = Date.now();
      const parsedActual = parseServerCoordPair(coordinatesActual);
      const parsedDb = parseServerCoordPair(coordinatesDb);
      const clientHasWarningOrReason =
        clientIndikasiFake ||
        (Boolean(clientFakeReason) && !/^GPS Valid$/i.test(clientFakeReason.trim()));

      if (parsedActual) {
        // 1. Server-Side Cross-Activity Velocity Check (immune to phone clock manipulation & browser refresh)
        const userDateKey = `${authenticatedEmail}::${tanggal}`;
        const prevToday = cacheEntry.latestByUserDate.get(userDateKey);
        if (prevToday && prevToday.timestampMs > 0) {
          const elapsedMs = serverNowMs - prevToday.timestampMs;
          if (elapsedMs >= 3000 && elapsedMs <= 14 * 3600 * 1000) {
            const distMeters = haversineMetersServer(prevToday.lat, prevToday.lon, parsedActual.lat, parsedActual.lon);
            const elapsedSec = elapsedMs / 1000;
            const speedKmh = (distMeters / elapsedSec) * 3.6;
            if (distMeters > 1500 && (speedKmh > 150 || (distMeters > 2500 && elapsedSec < 90))) {
              finalIndikasiFake = true;
              if (!clientFakeReason.toLowerCase().includes('antar-laporan')) {
                const distKmStr = `${(distMeters / 1000).toFixed(1)} km`;
                const durStr = elapsedSec < 120 ? `${Math.round(elapsedSec)} detik` : `${Math.round(elapsedSec / 60)} menit`;
                const prevSiteTxt = prevToday.siteId ? ` [${prevToday.siteId}]` : '';
                serverAuditFlags.push(
                  `[SERVER] Dugaan Teleportasi antar-laporan (${distKmStr} dalam ${durStr}, ~${Math.round(speedKmh)} km/h dari laporan sebelumnya${prevSiteTxt})`
                );
              }
            }
          }
        }

        // 2. Server-Side Cross-Day Exact 6-Decimal Coordinate Replay (Bookmark/Favorite Pin Fake GPS)
        if (gpsAccuracyMeters === null || gpsAccuracyMeters <= 65) {
          const coordKey = `${authenticatedEmail}::${parsedActual.coord6}`;
          const prevDatesSet = cacheEntry.coord6DatesByUser.get(coordKey);
          if (prevDatesSet && prevDatesSet.size > 0) {
            const otherDates = Array.from(prevDatesSet).filter((d) => d && d !== tanggal);
            if (otherDates.length >= 2) {
              finalIndikasiFake = true;
              if (!clientFakeReason.toLowerCase().includes('bookmark/pin')) {
                serverAuditFlags.push(
                  `[SERVER] Koordinat 6 desimal identik persis pada ${otherDates.length} hari berbeda (${otherDates.slice(0, 3).join(', ')}) — indikasi kuat Bookmark/Pin Fake GPS`
                );
              }
            } else if (otherDates.length === 1) {
              const tightGpsAcc = gpsAccuracyMeters !== null && gpsAccuracyMeters <= 30;
              if (tightGpsAcc || clientHasWarningOrReason) {
                finalIndikasiFake = true;
              }
              if (!clientFakeReason.toLowerCase().includes('bookmark/pin')) {
                serverAuditFlags.push(
                  `[SERVER] Koordinat 6 desimal identik persis dengan laporan tanggal ${otherDates[0]} — indikasi Bookmark/Pin Fake GPS`
                );
              }
            }
          }
        }

        // 3. Server-Side Future Device Clock Tampering Check (only flags future clocks; offline past syncs stay valid)
        if (clientCapturedAtMs !== null) {
          const aheadMs = clientCapturedAtMs - serverNowMs;
          if (aheadMs > 10 * 60 * 1000) {
            const aheadMins = Math.round(aheadMs / 60000);
            serverAuditFlags.push(
              `[SERVER] Jam perangkat lebih maju +${aheadMins} menit dari waktu server (indikasi manipulasi waktu)`
            );
            if (aheadMs > 30 * 60 * 1000 || clientHasWarningOrReason) {
              finalIndikasiFake = true;
            }
          }
        }

        // 4. Server-Side Extreme IP Geolocation Mismatch via Free Vercel Edge Headers
        const rawIpLat = parseFloat(String(req.headers['x-vercel-ip-latitude'] || ''));
        const rawIpLon = parseFloat(String(req.headers['x-vercel-ip-longitude'] || ''));
        const ipCountry = String(req.headers['x-vercel-ip-country'] || '').trim().toUpperCase();
        const ipCity = decodeURIComponent(String(req.headers['x-vercel-ip-city'] || '').trim());
        const isGpsInIndonesia =
          parsedActual.lat >= -11.5 &&
          parsedActual.lat <= 6.5 &&
          parsedActual.lon >= 94.5 &&
          parsedActual.lon <= 141.5;

        if (Number.isFinite(rawIpLat) && Number.isFinite(rawIpLon) && (rawIpLat !== 0 || rawIpLon !== 0)) {
          const ipDistKm = haversineMetersServer(rawIpLat, rawIpLon, parsedActual.lat, parsedActual.lon) / 1000;
          const ipLabel = [ipCity, ipCountry].filter(Boolean).join(', ') || 'Tidak diketahui';

          if (ipCountry && ipCountry !== 'ID' && isGpsInIndonesia && ipDistKm > 1500) {
            finalIndikasiFake = true;
            serverAuditFlags.push(
              `[SERVER] Anomali IP/VPN luar negeri (${ipLabel}, selisih ~${Math.round(ipDistKm)} km dari GPS)`
            );
          } else if (ipDistKm > 800) {
            // Supporting audit note only (avoids false positives from inter-island cellular ISP routing)
            serverAuditFlags.push(
              `[SERVER-AUDIT] Selisih lokasi IP (${ipLabel}) terhadap GPS ~${Math.round(ipDistKm)} km`
            );
            if (clientHasWarningOrReason && ipCountry && ipCountry !== 'ID') {
              finalIndikasiFake = true;
            }
          }
        }

        // 5. Supporting Site DB Coordinate Distance Audit Note
        if (parsedDb) {
          const siteDistKm = haversineMetersServer(parsedDb.lat, parsedDb.lon, parsedActual.lat, parsedActual.lon) / 1000;
          if (siteDistKm > 50 || (siteDistKm > 15 && finalIndikasiFake)) {
            serverAuditFlags.push(
              `[SERVER-AUDIT] Jarak GPS aktual ke koordinat Site DB ${siteDistKm.toFixed(1)} km`
            );
          }
        }
      }

      const mergedReasonParts: string[] = [];
      if (clientFakeReason && !/^GPS Valid$/i.test(clientFakeReason.trim())) {
        mergedReasonParts.push(clientFakeReason);
      }
      for (const flag of serverAuditFlags) {
        mergedReasonParts.push(flag);
      }
      const finalFakeReason = sanitizeFreeTextForSheets(
        mergedReasonParts.length > 0 ? mergedReasonParts.join(' | ') : clientFakeReason,
        500
      );

      const nowTimestamp = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
      const newActivity: UserActivity = {
        id: activityId,
        userEmail: authenticatedEmail,
        tanggal,
        createdAt: nowTimestamp,
        timestamp: nowTimestamp,
        siteId,
        siteName,
        coordinatesDb,
        coordinatesActual,
        keterangan,
        buktiUrl: finalBuktiUrl,
        buktiFileId: finalBuktiFileId || undefined,
        indikasiFake: finalIndikasiFake,
        fakeReason: finalFakeReason,
        jenisKendaraan,
        platNomor,
        isBackup
      };

      // Exact 23-column ACTIVITY_HEADERS order (A..W)
      const rowData = [
        newActivity.id, // A: ActivityID
        newActivity.userEmail, // B: UserEmail
        newActivity.tanggal, // C: Tanggal
        newActivity.createdAt, // D: CreatedAt
        newActivity.siteId, // E: SiteID
        newActivity.siteName, // F: SiteName
        newActivity.coordinatesDb, // G: CoordinatesDb
        newActivity.coordinatesActual, // H: CoordinatesActual
        newActivity.keterangan, // I: Keterangan
        newActivity.buktiUrl, // J: BuktiUrl
        newActivity.buktiFileId || '', // K: BuktiFileId
        newActivity.indikasiFake ? 'TRUE' : 'FALSE', // L: IndikasiFake
        newActivity.fakeReason || '', // M: FakeReason
        '', // N: AiRecaptureVerdict
        '', // O: AiRecaptureConfidence
        '', // P: AiRecaptureSummary
        '', // Q: AiRecaptureIndicators
        '', // R: AiRecaptureCheckedAt
        nowTimestamp, // S: Timestamp
        newActivity.jenisKendaraan || '', // T: JenisKendaraan
        newActivity.platNomor || '', // U: PlatNomor
        newActivity.isBackup === true ? 'TRUE' : newActivity.isBackup === false ? 'FALSE' : '', // V: IsBackup
        '' // W: BackupVerified
      ];

      // STEP 3: Append row to Activity Sheet strictly at the bottom (after last non-empty row in Col A)
      // with INSERT_ROWS, transient retry (checking Col A first to prevent duplicates) & SA fallback
      const findLastRowAndCheckId = async (
        client: LightSheetsClient
      ): Promise<{ lastNonEmptyRow: number; alreadyExists: boolean }> => {
        const colARes = await client.spreadsheets.values.get({
          spreadsheetId,
          range: 'Activity!A:A'
        });
        const colARows: any[][] = Array.isArray(colARes?.data?.values) ? colARes.data.values : [];
        let lastNonEmptyRow = 1;
        let alreadyExists = false;
        const targetIdUpper = activityId.toUpperCase();
        for (let i = 0; i < colARows.length; i++) {
          const val = String(colARows[i]?.[0] ?? '').trim();
          if (val) {
            lastNonEmptyRow = i + 1;
            if (i >= 1 && val.toUpperCase() === targetIdUpper) {
              alreadyExists = true;
            }
          }
        }
        return { lastNonEmptyRow, alreadyExists };
      };

      const appendRowWithClient = async (client: LightSheetsClient, anchorRow: number) => {
        const safeAnchor = Math.max(1, anchorRow);
        await client.spreadsheets.values.append({
          spreadsheetId,
          range: `Activity!A${safeAnchor}`,
          valueInputOption: 'RAW',
          insertDataOption: 'INSERT_ROWS',
          requestBody: {
            values: [rowData]
          }
        });
      };

      let sheetWriteSucceeded = false;
      let lastSheetErr: any = null;

      for (let tryNum = 1; tryNum <= 2; tryNum++) {
        try {
          let anchorRow = 1;
          try {
            const check = await findLastRowAndCheckId(sheetsClient);
            if (check.alreadyExists) {
              sheetWriteSucceeded = true;
              break;
            }
            anchorRow = check.lastNonEmptyRow;
          } catch {
            // If pre-read failed on retry, be conservative and still fall back to A1 append
            anchorRow = 1;
          }

          await appendRowWithClient(sheetsClient, anchorRow);
          sheetWriteSucceeded = true;
          break;
        } catch (err: any) {
          lastSheetErr = err;
          console.warn(
            `[ActivityAPI] Sheet append attempt ${tryNum} failed for ${activityId}:`,
            err?.message || err
          );

          // Try switching to Service Account on first failure if available
          if (tryNum === 1 && saAuth && activeSheetsAuth !== saAuth) {
            activeSheetsAuth = saAuth;
            sheetsClient = createLightSheetsClient(saAuth);
          }
          if (tryNum < 2) {
            await sleep(800);
          }
        }
      }

      // STEP 4: Atomic Rollback — delete/trash uploaded Drive file if Sheet write failed (ZERO orphan files!)
      if (!sheetWriteSucceeded) {
        existingIds.delete(activityId.toUpperCase());
        if (pendingPermissionPromise) {
          await pendingPermissionPromise.catch(() => {});
        }
        const rolledBack = finalBuktiFileId
          ? await rollbackDriveFile(uploadedDriveClient, finalBuktiFileId)
          : false;
        throw Object.assign(
          new Error(
            `Gagal menyimpan ke Sheet Activity (koneksi database terganggu: ${lastSheetErr?.message || 'append failed'}).`
          ),
          { statusCode: 502, rolledBackDriveFile: rolledBack }
        );
      }

      if (pendingPermissionPromise) {
        await pendingPermissionPromise.catch(() => {});
      }

      // Keep server-side GPS integrity index immediately up-to-date after successful append
      if (parsedActual) {
        cacheEntry.latestByUserDate.set(`${authenticatedEmail}::${tanggal}`, {
          lat: parsedActual.lat,
          lon: parsedActual.lon,
          timestampMs: serverNowMs,
          siteId
        });
        const coordKey = `${authenticatedEmail}::${parsedActual.coord6}`;
        let dateSet = cacheEntry.coord6DatesByUser.get(coordKey);
        if (!dateSet) {
          dateSet = new Set<string>();
          cacheEntry.coord6DatesByUser.set(coordKey, dateSet);
        }
        dateSet.add(tanggal);
      }

      return newActivity;
    };

    const runPromise = executeAtomicSave();
    if (idempotencyKey) {
      inFlightSubmissions.set(idempotencyKey, runPromise);
    }

    try {
      const savedActivity = await runPromise;
      if (idempotencyKey) {
        completedSubmissions.set(idempotencyKey, {
          activity: savedActivity,
          expiresAt: Date.now() + IDEMPOTENCY_TTL_MS
        });
      }
      return res.json({
        success: true,
        activity: savedActivity
      });
    } finally {
      if (idempotencyKey && inFlightSubmissions.get(idempotencyKey) === runPromise) {
        inFlightSubmissions.delete(idempotencyKey);
      }
    }
  } catch (error: any) {
    const statusCode =
      typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500;
    console.error('[ActivityAPI] POST /api/activities error:', error?.message || error);
    return res.status(statusCode).json({
      success: false,
      rolledBackDriveFile: Boolean(error?.rolledBackDriveFile),
      error: error?.message || 'Gagal menyimpan Laporan Kegiatan Harian (koneksi terganggu).'
    });
  }
});
