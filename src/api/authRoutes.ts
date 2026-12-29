import express from 'express';
import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import { Role, UserProfile } from '../types.js';
import { createSessionToken, verifySessionToken } from './sessionToken.js';
import { invalidateServerRoleCache, seedServerRoleCacheFromUsersRows } from './authMiddleware.js';
import {
  getSharedPublicUsersRows,
  invalidateServerSyncCache,
  seedMasterUsersPublicCacheFromRows
} from './syncRoutes.js';

export const authRouter = express.Router();

/**
 * Normalizes string for flexible column header matching.
 */
function normalizeHeader(h: string): string {
  return (h || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Server-side Permanent In-Memory Cache for Users sheet:
// - Stays permanently warm in RAM until invalidated by Users profile/DeviceID edit or Administrator Master Refresh.
// - Plaintext passwords remain in server RAM ONLY (never persisted to Firestore).
// - Login & Verify-Session ALWAYS perform an automatic live fallback re-fetch before rejecting an unrecognized user or wrong password (zero lockout guarantee).
interface UsersSheetCache {
  spreadsheetId: string;
  timestamp: number;
  values: any[][];
}
let usersSheetCache: UsersSheetCache | null = null;
const USERS_WARM_CACHE_TTL_MS = 365 * 24 * 60 * 60 * 1000; // Permanent in RAM until invalidated/refreshed
const USERS_FALLBACK_CACHE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000; // Graceful fallback on transient Google Sheets outage
const inFlightUsersFetchBySheet = new Map<
  string,
  Promise<{ ok: boolean; values?: any[][]; status?: number; error?: string }>
>();

/**
 * Seeds the auth Users sheet cache from an already-fetched Users matrix (e.g. from /api/sync/tables).
 */
export function seedUsersSheetCacheFromRows(
  spreadsheetId: string,
  values: any[][],
  timestamp = Date.now()
): void {
  if (!spreadsheetId || !Array.isArray(values) || values.length < 2) return;
  usersSheetCache = {
    spreadsheetId,
    timestamp,
    values
  };
}

/**
 * Helper to invalidate Users sheet cache manually (e.g. when profiles or DeviceID are updated)
 */
export function invalidateUsersSheetCache() {
  usersSheetCache = null;
  invalidateServerRoleCache();
  invalidateServerSyncCache(undefined, ['users']);
}

/**
 * Shared live Google Sheets fetcher for Users with in-flight deduplication.
 */
async function fetchLiveUsersSheetRowsDeduped(
  spreadsheetId: string
): Promise<{ ok: boolean; values?: any[][]; status?: number; error?: string }> {
  const existingFlight = inFlightUsersFetchBySheet.get(spreadsheetId);
  if (existingFlight) {
    return existingFlight;
  }

  const fetchPromise = (async (): Promise<{ ok: boolean; values?: any[][]; status?: number; error?: string }> => {
    const tokenResult = await getServerAccessToken();
    const token = tokenResult.token;
    if (!token) {
      return {
        ok: false,
        status: 503,
        error: 'Google Auth token tidak tersedia di server. Pastikan Service Account atau OAuth telah dikonfigurasi.'
      };
    }

    const sheetRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Users`,
      {
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${token}`
        }
      }
    );

    if (!sheetRes.ok) {
      let errTxt = '';
      try {
        const errJson = await sheetRes.json();
        errTxt = errJson.error?.message || JSON.stringify(errJson);
      } catch {
        errTxt = await sheetRes.text().catch(() => '');
      }
      console.error('[AuthLogin] Error reading Users sheet:', sheetRes.status, errTxt);
      return {
        ok: false,
        status: 502,
        error: 'Database operasional Google Sheets sedang tidak dapat dijangkau. Silakan periksa koneksi internet atau hubungi Administrator.'
      };
    }

    const sheetData = await sheetRes.json();
    const freshValues: any[][] = sheetData.values || [];

    if (freshValues.length >= 2) {
      const now = Date.now();
      usersSheetCache = {
        spreadsheetId,
        timestamp: now,
        values: freshValues
      };
      seedServerRoleCacheFromUsersRows(freshValues, now, { spreadsheetId });
      seedMasterUsersPublicCacheFromRows(spreadsheetId, freshValues, now);
    }

    return { ok: true, values: freshValues };
  })();

  inFlightUsersFetchBySheet.set(spreadsheetId, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inFlightUsersFetchBySheet.get(spreadsheetId) === fetchPromise) {
      inFlightUsersFetchBySheet.delete(spreadsheetId);
    }
  }
}

/**
 * Endpoint to clear server-side Users & Role fallback caches immediately after profile edits.
 */
authRouter.post('/invalidate-users-cache', (_req, res) => {
  invalidateUsersSheetCache();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  return res.json({ success: true });
});

/**
 * Backend Login Verification Endpoint: /api/auth/login
 * 
 * Verifies credentials directly on the server against live Google Sheets (Users tab)
 * so any database edit in Google Sheets is read immediately.
 */
authRouter.post('/login', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  try {
    const { userId, password, spreadsheetId: customSheetId } = req.body;

    if (!userId || typeof userId !== 'string' || !userId.trim()) {
      return res.status(400).json({
        success: false,
        error: 'User ID wajib diisi.'
      });
    }

    if (!password || typeof password !== 'string' || !password.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Password wajib diisi.'
      });
    }

    const cleanInputId = userId.trim().toLowerCase();
    const cleanInputPassword = password.trim();

    // 1. Resolve Spreadsheet ID
    const config = readServerConfig();
    const spreadsheetId = (customSheetId && typeof customSheetId === 'string' && customSheetId.trim())
      ? customSheetId.trim()
      : config.spreadsheetId;

    const fetchLiveUsersRows = () => fetchLiveUsersSheetRowsDeduped(spreadsheetId);

    let values: any[][] = [];
    let usedCache = false;

    // 2. Use permanent warm RAM cache when available (invalidated immediately on edits; live retry runs before any rejection)
    if (
      usersSheetCache &&
      usersSheetCache.spreadsheetId === spreadsheetId &&
      Date.now() - usersSheetCache.timestamp < USERS_WARM_CACHE_TTL_MS &&
      usersSheetCache.values.length >= 2
    ) {
      values = usersSheetCache.values;
      usedCache = true;
    } else {
      const liveRes = await fetchLiveUsersRows();
      if (liveRes.ok && liveRes.values) {
        values = liveRes.values;
      } else if (
        usersSheetCache &&
        usersSheetCache.spreadsheetId === spreadsheetId &&
        Date.now() - usersSheetCache.timestamp < USERS_FALLBACK_CACHE_MAX_AGE_MS &&
        usersSheetCache.values.length >= 2
      ) {
        // Graceful fallback ONLY if live Google Sheets request fails transiently
        values = usersSheetCache.values;
        usedCache = true;
      } else {
        return res.status(liveRes.status || 502).json({
          success: false,
          error: liveRes.error || 'Database operasional Google Sheets sedang tidak dapat dijangkau.'
        });
      }
    }

    if (values.length < 2) {
      return res.status(401).json({
        success: false,
        error: 'Data pengguna tidak ditemukan di database.'
      });
    }

    const findMatchingUserInRows = (rows: any[][]) => {
      if (rows.length < 2) return null;
      const rawHeaders: string[] = rows[0].map(h => String(h || '').trim());
      const headerNorms = rawHeaders.map(normalizeHeader);

      const findCol = (...keywords: string[]) => {
        return headerNorms.findIndex(h => {
          return keywords.some(k => {
            const kNorm = normalizeHeader(k);
            return h === kNorm || h.includes(kNorm);
          });
        });
      };

      const colIdx = {
        userId: findCol('userid', 'user_id', 'uid'),
        password: findCol('password', 'pass', 'katasandi', 'sandi'),
        nama: findCol('nama', 'name'),
        email: findCol('email'),
        role: findCol('role', 'peran', 'jabatan'),
        managerEmail: findCol('manageremail', 'manager_email', 'atasan', 'approver'),
        divisi: findCol('divisi', 'division'),
        subDivisi: findCol('subdivisi', 'subdivision'),
        aksesBBM: findCol('aksesbbm', 'bbm'),
        mobile: findCol('mobile'),
        deviceId: findCol('deviceid', 'device_id'),
        fotoProfile: findCol('fotoprofile', 'fotoprofileurl', 'photo'),
        fotoProfileFileId: findCol('fotoprofilefileid', 'photofileid', 'fileid'),
        pushSubscriptions: findCol('pushsubscriptions', 'pushsubscription', 'subscription'),
        isSupervisor: findCol('issupervisor', 'supervisor')
      };

      for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        if (!row || row.length === 0) continue;

        const rawEmail = (colIdx.email !== -1 && row[colIdx.email] !== undefined ? String(row[colIdx.email]) : '').trim();
        const rawUserId = (colIdx.userId !== -1 && row[colIdx.userId] !== undefined ? String(row[colIdx.userId]) : '').trim();
        const uEmail = rawEmail.toLowerCase();
        const uId = (rawUserId || (rawEmail ? rawEmail.split('@')[0] : '')).toLowerCase();

        if ((uId && uId === cleanInputId) || (uEmail && uEmail === cleanInputId)) {
          const rawRole = (colIdx.role !== -1 && row[colIdx.role] !== undefined ? String(row[colIdx.role]) : '').trim().toUpperCase();
          let roleVal: Role = Role.USER;
          if (rawRole === 'ADMIN' || rawRole === 'ADMINISTRATOR') {
            roleVal = Role.ADMINISTRATOR;
          } else if (rawRole === 'FINANCE' || rawRole === 'KEUANGAN') {
            roleVal = Role.FINANCE;
          } else if (rawRole === 'MANAGER') {
            roleVal = Role.MANAGER;
          } else if (rawRole === 'DIREKTUR' || rawRole === 'DIRECTOR') {
            roleVal = Role.DIREKTUR;
          }

          const rawPassword = (colIdx.password !== -1 && row[colIdx.password] !== undefined ? String(row[colIdx.password]) : '').trim();

          const rawAksesBBM = colIdx.aksesBBM !== -1 && row[colIdx.aksesBBM] !== undefined ? String(row[colIdx.aksesBBM]).trim().toUpperCase() : '';
          const isAksesBBM = rawAksesBBM === 'TRUE' || rawAksesBBM === 'YA' || rawAksesBBM === '1';

          const rawMobile = colIdx.mobile !== -1 && row[colIdx.mobile] !== undefined ? String(row[colIdx.mobile]).trim().toUpperCase() : '';
          const isMobile = rawMobile === 'TRUE' || rawMobile === 'YA' || rawMobile === '1';

          const rawSubDiv = (colIdx.subDivisi !== -1 && row[colIdx.subDivisi] !== undefined ? String(row[colIdx.subDivisi]) : '').trim();
          const subUpper = rawSubDiv.toUpperCase();
          const cleanSubDiv = (subUpper === 'TRUE' || subUpper === 'FALSE' || subUpper === 'YA' || subUpper === 'TIDAK' || subUpper === '1' || subUpper === '0' || subUpper === 'NULL' || subUpper === 'UNDEFINED' || subUpper === '-') ? '' : rawSubDiv;

          const supIdx = colIdx.isSupervisor !== -1 ? colIdx.isSupervisor : 15;
          const rawSup = supIdx < row.length && row[supIdx] !== undefined ? String(row[supIdx]).trim().toUpperCase() : '';
          const isSupervisor = ['TRUE', 'YA', 'YES', '1', 'BENAR', 'Y', 'AKTIF', 'ACTIVE'].includes(rawSup);

          return {
            userId: rawUserId || (rawEmail ? rawEmail.split('@')[0] : ''),
            storedPassword: rawPassword,
            nama: (colIdx.nama !== -1 && row[colIdx.nama] !== undefined ? String(row[colIdx.nama]) : '').trim(),
            email: rawEmail,
            role: roleVal,
            managerEmail: (colIdx.managerEmail !== -1 && row[colIdx.managerEmail] !== undefined ? String(row[colIdx.managerEmail]) : '').trim(),
            divisi: (colIdx.divisi !== -1 && row[colIdx.divisi] !== undefined ? String(row[colIdx.divisi]) : '').trim(),
            subDivisi: cleanSubDiv,
            aksesBBM: isAksesBBM,
            mobile: isMobile,
            deviceId: (colIdx.deviceId !== -1 && row[colIdx.deviceId] !== undefined ? String(row[colIdx.deviceId]) : '').trim(),
            fotoProfile: (colIdx.fotoProfile !== -1 && row[colIdx.fotoProfile] !== undefined ? String(row[colIdx.fotoProfile]) : '').trim(),
            fotoProfileFileId: (colIdx.fotoProfileFileId !== -1 && row[colIdx.fotoProfileFileId] !== undefined ? String(row[colIdx.fotoProfileFileId]) : '').trim(),
            pushSubscriptions: (colIdx.pushSubscriptions !== -1 && row[colIdx.pushSubscriptions] !== undefined ? String(row[colIdx.pushSubscriptions]) : '').trim(),
            isSupervisor
          };
        }
      }
      return null;
    };

    let foundUser = findMatchingUserInRows(values);

    // If login fails against warm cache (e.g., Admin just edited password or added user directly in Google Sheets),
    // refresh Users sheet once from Google Sheets before rejecting.
    if (usedCache && (!foundUser || !foundUser.storedPassword || foundUser.storedPassword !== cleanInputPassword)) {
      const liveRes = await fetchLiveUsersRows();
      if (liveRes.ok && liveRes.values && liveRes.values.length >= 2) {
        foundUser = findMatchingUserInRows(liveRes.values);
      }
    }

    if (!foundUser) {
      return res.status(401).json({
        success: false,
        error: 'User ID atau Password salah. Silakan periksa kembali.'
      });
    }

    // Check Password
    // Rule 1: Menghapus celah default '123456' untuk akun berkata sandi kosong.
    if (!foundUser.storedPassword) {
      return res.status(401).json({
        success: false,
        error: 'Kata sandi untuk akun ini belum diatur. Silakan hubungi Administrator.'
      });
    }

    if (foundUser.storedPassword !== cleanInputPassword) {
      return res.status(401).json({
        success: false,
        error: 'User ID atau Password salah. Silakan periksa kembali.'
      });
    }

    // Password matches! Return ONLY this authenticated user's profile
    // Credentials of other users are never returned to or received by the browser.
    const { storedPassword, ...safeUserProfile } = foundUser;

    // Issue Server-Signed Session Token (HMAC-SHA256, 30 days validity)
    const sessionToken = createSessionToken({
      userId: foundUser.userId,
      email: foundUser.email,
      role: foundUser.role,
      deviceId: foundUser.deviceId
    });

    return res.json({
      success: true,
      sessionToken,
      user: {
        ...safeUserProfile,
        password: cleanInputPassword
      }
    });
  } catch (error: any) {
    console.error('[AuthLogin] Internal error during login:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Terjadi kesalahan sistem di server login.'
    });
  }
});

/**
 * Session Verification Endpoint: /api/auth/verify-session
 * 
 * Verifies the cryptographic signature of the session token and re-syncs the active user profile.
 * Automatically renews the token if within the sliding expiration window (remaining < 7 days).
 */
authRouter.post('/verify-session', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  try {
    const authHeader = req.headers.authorization;
    const bearerToken = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.slice(7).trim() : '';
    const sessionToken = req.body.sessionToken || bearerToken;
    const customSheetId = req.body.spreadsheetId;
    const legacyUserId = req.body.legacyUserId;

    if (!sessionToken && !legacyUserId) {
      return res.status(401).json({
        success: false,
        error: 'Token sesi tidak ditemukan.'
      });
    }

    let verifiedPayload: any = null;
    let needsRenewal = false;

    if (sessionToken) {
      const verifyResult = verifySessionToken(sessionToken);
      if (!verifyResult.valid || !verifyResult.payload) {
        return res.status(401).json({
          success: false,
          error: verifyResult.error || 'Sesi login tidak valid atau telah berakhir.'
        });
      }
      verifiedPayload = verifyResult.payload;
      needsRenewal = !!verifyResult.needsRenew;
    }

    const targetId = verifiedPayload ? (verifiedPayload.userId || verifiedPayload.email) : legacyUserId;
    const cleanTargetId = String(targetId || '').trim().toLowerCase();

    // 1. Obtain Server Google Access Token
    const tokenResult = await getServerAccessToken();
    const token = tokenResult.token;
    if (!token) {
      if (verifiedPayload) {
        // If server token temporarily unreachable but token signature is valid, gracefully allow session
        return res.json({
          success: true,
          user: {
            userId: verifiedPayload.userId,
            email: verifiedPayload.email,
            role: verifiedPayload.role,
            deviceId: verifiedPayload.deviceId
          },
          sessionToken
        });
      }
      return res.status(503).json({
        success: false,
        error: 'Koneksi Google Sheets server belum siap.'
      });
    }

    // 2. Resolve Spreadsheet ID
    const config = readServerConfig();
    const spreadsheetId = (customSheetId && typeof customSheetId === 'string' && customSheetId.trim())
      ? customSheetId.trim()
      : config.spreadsheetId;

    // 3. Use permanent warm RAM cache -> else shared password-redacted Firestore master cache (0 Sheets calls on cold start)
    //    -> else deduplicated live Google Sheets fetch. Always retries live Sheets before rejecting an unrecognized user.
    const now = Date.now();
    let values: any[][] = [];
    let usedCache = false;
    if (
      usersSheetCache &&
      usersSheetCache.spreadsheetId === spreadsheetId &&
      now - usersSheetCache.timestamp < USERS_WARM_CACHE_TTL_MS &&
      usersSheetCache.values.length >= 2
    ) {
      values = usersSheetCache.values;
      usedCache = true;
    } else {
      const sharedPublicRows = await getSharedPublicUsersRows(spreadsheetId);
      if (sharedPublicRows && sharedPublicRows.length >= 2) {
        values = sharedPublicRows;
        usedCache = true;
      } else {
        const liveRes = await fetchLiveUsersSheetRowsDeduped(spreadsheetId);
        if (liveRes.ok && liveRes.values) {
          values = liveRes.values;
        } else if (
          usersSheetCache &&
          usersSheetCache.spreadsheetId === spreadsheetId &&
          now - usersSheetCache.timestamp < USERS_FALLBACK_CACHE_MAX_AGE_MS &&
          usersSheetCache.values.length >= 2
        ) {
          // Graceful fallback ONLY if live Google Sheets request fails transiently
          values = usersSheetCache.values;
          usedCache = true;
        } else {
          if (verifiedPayload) {
            return res.json({
              success: true,
              user: {
                userId: verifiedPayload.userId,
                email: verifiedPayload.email,
                role: verifiedPayload.role,
                deviceId: verifiedPayload.deviceId
              },
              sessionToken
            });
          }
          return res.status(liveRes.status || 502).json({
            success: false,
            error: 'Database operasional Google Sheets sedang tidak dapat dijangkau. Silakan coba beberapa saat lagi.'
          });
        }
      }
    }

    if (values.length < 2) {
      return res.status(401).json({
        success: false,
        error: 'Data pengguna tidak ditemukan di database.'
      });
    }

    const findSessionUserInRows = (rows: any[][]) => {
      if (!Array.isArray(rows) || rows.length < 2) return null;
      const rawHeaders: string[] = rows[0].map(h => String(h || '').trim());
      const headerNorms = rawHeaders.map(normalizeHeader);

      const findCol = (...keywords: string[]) => {
        return headerNorms.findIndex(h => {
          return keywords.some(k => {
            const kNorm = normalizeHeader(k);
            return h === kNorm || h.includes(kNorm);
          });
        });
      };

      const colIdx = {
        userId: findCol('userid', 'user_id', 'uid'),
        password: findCol('password', 'pass', 'katasandi', 'sandi'),
        nama: findCol('nama', 'name'),
        email: findCol('email'),
        role: findCol('role', 'peran', 'jabatan'),
        managerEmail: findCol('manageremail', 'manager_email', 'atasan', 'approver'),
        divisi: findCol('divisi', 'division'),
        subDivisi: findCol('subdivisi', 'subdivision'),
        aksesBBM: findCol('aksesbbm', 'bbm'),
        mobile: findCol('mobile'),
        deviceId: findCol('deviceid', 'device_id'),
        fotoProfile: findCol('fotoprofile', 'fotoprofileurl', 'photo'),
        fotoProfileFileId: findCol('fotoprofilefileid', 'photofileid', 'fileid'),
        pushSubscriptions: findCol('pushsubscriptions', 'pushsubscription', 'subscription'),
        isSupervisor: findCol('issupervisor', 'supervisor')
      };

      for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        if (!row || row.length === 0) continue;

        const rawEmail = (colIdx.email !== -1 && row[colIdx.email] !== undefined ? String(row[colIdx.email]) : '').trim();
        const rawUserId = (colIdx.userId !== -1 && row[colIdx.userId] !== undefined ? String(row[colIdx.userId]) : '').trim();
        const uEmail = rawEmail.toLowerCase();
        const uId = (rawUserId || (rawEmail ? rawEmail.split('@')[0] : '')).toLowerCase();

        if ((uId && uId === cleanTargetId) || (uEmail && uEmail === cleanTargetId)) {
          const rawRole = (colIdx.role !== -1 && row[colIdx.role] !== undefined ? String(row[colIdx.role]) : '').trim().toUpperCase();
          let roleVal: Role = Role.USER;
          if (rawRole === 'ADMIN' || rawRole === 'ADMINISTRATOR') {
            roleVal = Role.ADMINISTRATOR;
          } else if (rawRole === 'FINANCE' || rawRole === 'KEUANGAN') {
            roleVal = Role.FINANCE;
          } else if (rawRole === 'MANAGER') {
            roleVal = Role.MANAGER;
          } else if (rawRole === 'DIREKTUR' || rawRole === 'DIRECTOR') {
            roleVal = Role.DIREKTUR;
          }

          const rawAksesBBM = colIdx.aksesBBM !== -1 && row[colIdx.aksesBBM] !== undefined ? String(row[colIdx.aksesBBM]).trim().toUpperCase() : '';
          const isAksesBBM = rawAksesBBM === 'TRUE' || rawAksesBBM === 'YA' || rawAksesBBM === '1';

          const rawMobile = colIdx.mobile !== -1 && row[colIdx.mobile] !== undefined ? String(row[colIdx.mobile]).trim().toUpperCase() : '';
          const isMobile = rawMobile === 'TRUE' || rawMobile === 'YA' || rawMobile === '1';

          const rawSubDiv = (colIdx.subDivisi !== -1 && row[colIdx.subDivisi] !== undefined ? String(row[colIdx.subDivisi]) : '').trim();
          const subUpper = rawSubDiv.toUpperCase();
          const cleanSubDiv = (subUpper === 'TRUE' || subUpper === 'FALSE' || subUpper === 'YA' || subUpper === 'TIDAK' || subUpper === '1' || subUpper === '0' || subUpper === 'NULL' || subUpper === 'UNDEFINED' || subUpper === '-') ? '' : rawSubDiv;

          const supIdx = colIdx.isSupervisor !== -1 ? colIdx.isSupervisor : 15;
          const rawSup = supIdx < row.length && row[supIdx] !== undefined ? String(row[supIdx]).trim().toUpperCase() : '';
          const isSupervisor = ['TRUE', 'YA', 'YES', '1', 'BENAR', 'Y', 'AKTIF', 'ACTIVE'].includes(rawSup);

          return {
            userId: rawUserId || (rawEmail ? rawEmail.split('@')[0] : ''),
            nama: (colIdx.nama !== -1 && row[colIdx.nama] !== undefined ? String(row[colIdx.nama]) : '').trim(),
            email: rawEmail,
            role: roleVal,
            managerEmail: (colIdx.managerEmail !== -1 && row[colIdx.managerEmail] !== undefined ? String(row[colIdx.managerEmail]) : '').trim(),
            divisi: (colIdx.divisi !== -1 && row[colIdx.divisi] !== undefined ? String(row[colIdx.divisi]) : '').trim(),
            subDivisi: cleanSubDiv,
            aksesBBM: isAksesBBM,
            mobile: isMobile,
            deviceId: (colIdx.deviceId !== -1 && row[colIdx.deviceId] !== undefined ? String(row[colIdx.deviceId]) : '').trim(),
            fotoProfile: (colIdx.fotoProfile !== -1 && row[colIdx.fotoProfile] !== undefined ? String(row[colIdx.fotoProfile]) : '').trim(),
            fotoProfileFileId: (colIdx.fotoProfileFileId !== -1 && row[colIdx.fotoProfileFileId] !== undefined ? String(row[colIdx.fotoProfileFileId]) : '').trim(),
            pushSubscriptions: (colIdx.pushSubscriptions !== -1 && row[colIdx.pushSubscriptions] !== undefined ? String(row[colIdx.pushSubscriptions]) : '').trim(),
            isSupervisor,
            password: ''
          };
        }
      }
      return null;
    };

    let foundUser = findSessionUserInRows(values);

    // Zero-lockout safety net: if session user wasn't in permanent cache (e.g. just added in Google Sheets),
    // re-fetch live Users sheet once before rejecting.
    if (usedCache && !foundUser) {
      const liveRes = await fetchLiveUsersSheetRowsDeduped(spreadsheetId);
      if (liveRes.ok && liveRes.values && liveRes.values.length >= 2) {
        foundUser = findSessionUserInRows(liveRes.values);
      }
    }

    if (!foundUser) {
      return res.status(401).json({
        success: false,
        error: 'Akun pengguna tidak ditemukan di database.'
      });
    }

    // Auto-renew token if sliding window reached, one-time legacy migration, or user role/identity changed in Users DB
    const hasIdentityChanged = Boolean(
      verifiedPayload && (
        verifiedPayload.role !== foundUser.role ||
        (verifiedPayload.email || '').trim().toLowerCase() !== (foundUser.email || '').trim().toLowerCase() ||
        (verifiedPayload.userId || '').trim().toLowerCase() !== (foundUser.userId || '').trim().toLowerCase() ||
        (verifiedPayload.deviceId || '').trim() !== (foundUser.deviceId || '').trim()
      )
    );
    let currentTokenStr = sessionToken;
    if (needsRenewal || !currentTokenStr || hasIdentityChanged) {
      currentTokenStr = createSessionToken({
        userId: foundUser.userId,
        email: foundUser.email,
        role: foundUser.role,
        deviceId: foundUser.deviceId
      });
    }

    return res.json({
      success: true,
      user: foundUser,
      sessionToken: currentTokenStr
    });
  } catch (error: any) {
    console.error('[VerifySession] Error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Gagal memverifikasi sesi.'
    });
  }
});
