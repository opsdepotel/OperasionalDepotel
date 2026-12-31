/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BudgetRequest, UsageReportItem, UserProfile, Role, RequestStatus, ItemStatus, SiteInfo, UserActivity, ResetDeviceLog, ItemReviewHistory, formatTimestamp } from '../types';
import {
  uploadReceiptViaServiceAccount,
  fetchServiceAccountToken,
  invalidateServiceAccountToken,
  isServiceAccountTokenStale
} from './serviceAccountClient';
import { getStoredSessionToken } from './sessionClient';

const originalFetch = window.fetch;

async function executeFetch(
  resource: string | Request,
  options: RequestInit & { timeout?: number },
  attempt = 0
): Promise<Response> {
  const { timeout = 45000, ...restOptions } = options;
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);

  try {
    const resourceUrl = typeof resource === 'string' ? resource : (resource as any)?.url || '';
    const isGoogleApiCall = resourceUrl.includes('googleapis.com');
    const isGetOrRead = !restOptions.method || restOptions.method.toUpperCase() === 'GET';
    let effectiveOptions: RequestInit = restOptions;

    // Proactively refresh an expiring Service Account token BEFORE calling Google API to eliminate 401 errors
    if (isGoogleApiCall && isServiceAccountTokenStale()) {
      try {
        const fresh = await fetchServiceAccountToken(false);
        if (fresh && fresh.token) {
          const updatedHeaders = new Headers(restOptions.headers || {});
          if (updatedHeaders.has('Authorization')) {
            updatedHeaders.set('Authorization', `Bearer ${fresh.token}`);
            effectiveOptions = { ...restOptions, headers: updatedHeaders };
          }
        }
      } catch (proactiveErr) {
        console.warn('[GoogleAPI] Proactive token refresh skipped:', proactiveErr);
      }
    }

    let response = await originalFetch(resource, {
      ...effectiveOptions,
      signal: controller.signal
    });

    // Auto-recovery for Google API 401 Unauthorized (Expired / stale access token)
    if (response.status === 401 && isGoogleApiCall) {
      console.warn('[GoogleAPI] Request returned 401 Unauthorized. Auto-refreshing token from server...');
      invalidateServiceAccountToken();
      try {
        const fresh = await fetchServiceAccountToken(true);
        if (fresh && fresh.token) {
          const newHeaders = new Headers(effectiveOptions.headers || {});
          newHeaders.set('Authorization', `Bearer ${fresh.token}`);
          response = await originalFetch(resource, {
            ...effectiveOptions,
            headers: newHeaders,
            signal: controller.signal
          });
        }
      } catch (tokenRefreshErr) {
        console.warn('[GoogleAPI] Auto-refresh retry failed:', tokenRefreshErr);
      }
    }

    // Gentle jittered retry once on transient 429 / 503 for idempotent GET requests
    if (isGoogleApiCall && isGetOrRead && (response.status === 429 || response.status === 503) && attempt < 1) {
      const backoffMs = 1500 + Math.floor(Math.random() * 500);
      console.warn(`[GoogleAPI] HTTP ${response.status} on GET, retrying once in ${backoffMs}ms...`);
      clearTimeout(id);
      await new Promise((r) => setTimeout(r, backoffMs));
      return executeFetch(resource, options, attempt + 1);
    }

    return response;
  } catch (err: any) {
    const isTimeout = err.name === 'AbortError' || (err.message && err.message.toLowerCase().includes('timeout'));
    const isNetworkErr = err.message === 'Failed to fetch' || (err.message && err.message.includes('Failed to fetch'));

    // Retry once for GET / read requests on timeout or network blip
    const isGetOrRead = !restOptions.method || restOptions.method.toUpperCase() === 'GET';
    if ((isTimeout || isNetworkErr) && isGetOrRead && attempt < 1) {
      console.warn(`[GoogleAPI] Network/timeout glitch encountered (attempt ${attempt + 1}), retrying in 1.2s...`);
      await new Promise(r => setTimeout(r, 1200));
      return executeFetch(resource, options, attempt + 1);
    }

    if (isTimeout) {
      throw new Error('Permintaan ke Google API mengalami timeout. Silakan periksa koneksi internet Anda atau gunakan Mode Demo (Offline).');
    }
    if (isNetworkErr) {
      throw new Error('Gagal terhubung ke Google API (Koneksi jaringan terputus atau diblokir). Silakan periksa koneksi internet Anda dan coba lagi.');
    }
    throw err;
  } finally {
    clearTimeout(id);
  }
}

async function fetchWithTimeout(resource: string | Request, options: RequestInit & { timeout?: number } = {}): Promise<Response> {
  return executeFetch(resource, options, 0);
}
const fetch = fetchWithTimeout;

/**
 * Generates a collision-resistant unique Request UID (e.g. OP-20260915-213745-8492, OPT-..., BBMDS-..., ADJ-...)
 * Uses YYYYMMDD date, HHMMSS time, and a 4-digit random number.
 * Continuously checks against existing requests/IDs to guarantee uniqueness.
 */
export function generateUniqueUID(
  prefix: 'OP' | 'OPT' | 'BBMDS' | 'ADJ' | string,
  dateStr: string,
  existingList: Array<{ id: string }> | string[] = []
): string {
  const cleanDate = (dateStr || '').replace(/-/g, '');
  const existingSet = new Set(
    existingList.map(item => (typeof item === 'string' ? item : item?.id || '').toUpperCase())
  );

  let attempts = 0;
  let uid = '';

  do {
    const now = new Date();
    let hours = String(now.getHours()).padStart(2, '0');
    let minutes = String(now.getMinutes()).padStart(2, '0');
    let seconds = String(now.getSeconds()).padStart(2, '0');
    try {
      const jakartaStr = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Jakarta', hour12: false });
      const parts = jakartaStr.split(':');
      if (parts.length >= 3) {
        hours = parts[0].padStart(2, '0');
        minutes = parts[1].padStart(2, '0');
        seconds = parts[2].padStart(2, '0');
      }
    } catch (e) {}

    const timeStr = `${hours}${minutes}${seconds}`;
    const randomDigits = Math.floor(1000 + Math.random() * 9000);
    uid = `${prefix}-${cleanDate}-${timeStr}-${randomDigits}`;
    attempts++;
  } while (existingSet.has(uid.toUpperCase()) && attempts < 100);

  return uid;
}

const DB_FILE_NAME = 'Operasional Perusahaan DB';
const FOLDER_NAME = 'Operasional Perusahaan Bukti';

const PENGAJUAN_HEADERS = [
  'UID', 'UserEmail', 'ManagerEmail', 'TanggalPemakaian', 'SiteID',
  'JumlahPengajuan', 'Keterangan', 'Status', 'ManagerActionAmount',
  'ManagerComment', 'AdminActionAmount', 'AdminComment', 'CreatedAt', 'BuktiTransferUrl', 'BuktiTransferFileId',
  'AdminActionTime',
  'Timestamp'
];

const LAPORAN_HEADERS = [
  'ItemUID', 'UID', 'TanggalPenggunaan', 'Nominal', 'Keterangan',
  'BuktiUrl', 'BuktiFileId', 'StatusManager', 'ManagerComment',
  'StatusAdmin', 'AdminComment', 'UpdatedAt',
  'Timestamp',
  'IsBBM', 'PlatNomorKendaraan', 'IsGenset', 'BBMVerified', 'NoTransaksiBBM'
];

const USERS_HEADERS = [
  'UserID', 'Password', 'Nama', 'Email', 'Role', 'ManagerEmail', 'Divisi', 'SubDivisi', 'AksesBBM', 'Mobile', 'DeviceID', 'FotoProfile', 'FotoProfileFileId', 'PushSubscriptions'
];

const ACTIVITY_HEADERS = [
  'ActivityID', 'UserEmail', 'Tanggal', 'CreatedAt', 'SiteID', 'SiteName', 'CoordinatesDb', 'CoordinatesActual', 'Keterangan', 'BuktiUrl', 'BuktiFileId',
  'IndikasiFake', 'FakeReason',
  'AiRecaptureVerdict', 'AiRecaptureConfidence', 'AiRecaptureSummary', 'AiRecaptureIndicators', 'AiRecaptureCheckedAt',
  'Timestamp',
  'JenisKendaraan', 'PlatNomor',
  'IsBackup', 'BackupVerified'
];

const RESET_DEVICE_LOG_HEADERS = [
  'LogID', 'Timestamp', 'AdminEmail', 'AdminNama', 'TargetUserEmail', 'TargetUserNama', 'OldDeviceId', 'Keterangan'
];

const ITEM_REVIEW_HISTORY_HEADERS = [
  'HistoryID', 'ItemUID', 'RequestUID', 'Timestamp', 'ActorRole', 'ActorEmail', 'ActorNama', 'ActionType', 'Status', 'Catatan', 'TanggalPenggunaan', 'Nominal', 'Keterangan', 'BuktiFileId', 'BuktiUrl'
];

// Helper to convert sheet rows (2D array) to JSON objects
function parseSheetRows<T>(headers: string[], rows: any[][], mapper: (rowMap: Record<string, any>) => T): T[] {
  if (!rows || rows.length <= 1) return [];
  const sheetHeaders = rows[0].map(h => String(h).trim());
  const sheetHeadersNorm = sheetHeaders.map(sh => sh.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const dataRows = rows.slice(1);

  const resolvedCols = headers.map((h, colIndex) => {
    let idx = sheetHeaders.indexOf(h);
    if (idx === -1) {
      const hNorm = h.toLowerCase().replace(/[^a-z0-9]/g, '');
      idx = sheetHeadersNorm.findIndex(shNorm => {
        if (shNorm === hNorm) return true;
        if (hNorm === 'aksesbbm') {
          return shNorm.startsWith('aksesbbm') || shNorm.includes('bbmdurensawit') || shNorm === 'bbm' || shNorm.includes('aksespengisianbbm');
        }
        if (hNorm === 'mobile') {
          return shNorm.startsWith('mobile') || shNorm.includes('mobiledevice');
        }
        if (hNorm === 'deviceid') {
          return shNorm.startsWith('deviceid');
        }
        return false;
      });
    }
    if (idx === -1 && colIndex < sheetHeadersNorm.length && !sheetHeadersNorm[colIndex]) {
      idx = colIndex;
    }
    return { header: h, idx };
  });

  const nonEmptySheetHeaders: { name: string; idx: number }[] = [];
  for (let idx = 0; idx < sheetHeaders.length; idx++) {
    const sh = sheetHeaders[idx];
    if (sh) nonEmptySheetHeaders.push({ name: sh, idx });
  }

  return dataRows.map((row) => {
    const rowMap: Record<string, any> = {
      _rawRow: row,
      _sheetHeaders: sheetHeaders
    };
    for (let c = 0; c < resolvedCols.length; c++) {
      const { header, idx } = resolvedCols[c];
      rowMap[header] = idx !== -1 && row[idx] !== undefined ? row[idx] : '';
    }

    // Also copy all original sheet header key-values into rowMap for flexibility
    for (let c = 0; c < nonEmptySheetHeaders.length; c++) {
      const { name, idx } = nonEmptySheetHeaders[c];
      if (row[idx] !== undefined) {
        rowMap[name] = row[idx];
      }
    }

    return mapper(rowMap);
  });
}

// Helper to parse numeric values from various formats (number, string with dots/commas/Rp, etc.)
export function parseNumericValue(val: any): number {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return isNaN(val) ? 0 : val;
  const str = String(val).trim();
  if (!str) return 0;

  if (/^-?\d+$/.test(str)) {
    return parseInt(str, 10);
  }

  const isNegative = str.includes('-') || (str.startsWith('(') && str.endsWith(')'));

  let cleaned = str.replace(/Rp\.?/gi, '').trim();
  if (cleaned.includes(',') && cleaned.includes('.')) {
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      cleaned = cleaned.split(',')[0].replace(/\./g, '');
    } else {
      cleaned = cleaned.split('.')[0].replace(/,/g, '');
    }
  } else if (cleaned.includes('.')) {
    const parts = cleaned.split('.');
    if (parts.length > 1 && parts.every((p, idx) => idx === 0 || p.length === 3)) {
      cleaned = parts.join('');
    } else {
      cleaned = cleaned.replace(/\./g, '');
    }
  } else if (cleaned.includes(',')) {
    const parts = cleaned.split(',');
    if (parts.length > 1 && parts.every((p, idx) => idx === 0 || p.length === 3)) {
      cleaned = parts.join('');
    } else {
      cleaned = parts[0];
    }
  }
  const parsed = parseInt(cleaned.replace(/[^0-9]/g, ''), 10);
  const num = isNaN(parsed) ? 0 : parsed;
  return isNegative ? -num : num;
}

// Map row map to BudgetRequest
function mapToBudgetRequest(row: Record<string, any>): BudgetRequest {
  const ts = String(row.Timestamp || row.timestamp || row.CreatedAt || '');
  const rawJumlah = row.JumlahPengajuan ?? row.jumlahPengajuan ?? row['Jumlah Pengajuan'] ?? row.Jumlah ?? row.Nominal;
  const rawMgrAction = row.ManagerActionAmount ?? row.managerActionAmount ?? row['Manager Action Amount'];
  const rawAdminAction = row.AdminActionAmount ?? row.adminActionAmount ?? row['Admin Action Amount'];
  return {
    id: String(row.UID || row.uid || ''),
    userEmail: String(row.UserEmail || row.userEmail || ''),
    managerEmail: String(row.ManagerEmail || row.managerEmail || ''),
    tanggalPemakaian: String(row.TanggalPemakaian || row.tanggalPemakaian || row.Tanggal || ''),
    siteId: String(row.SiteID || row.siteId || ''),
    jumlahPengajuan: parseNumericValue(rawJumlah),
    keterangan: String(row.Keterangan || row.keterangan || ''),
    status: (row.Status as RequestStatus) || (row.status as RequestStatus) || RequestStatus.PENDING_APPROVAL,
    managerActionAmount: parseNumericValue(rawMgrAction),
    managerComment: String(row.ManagerComment || row.managerComment || ''),
    adminActionAmount: parseNumericValue(rawAdminAction),
    adminComment: String(row.AdminComment || row.adminComment || ''),
    createdAt: String(row.CreatedAt || row.createdAt || ''),
    timestamp: ts,
    buktiTransferUrl: sanitizeBuktiUrlFromSheets(String(row.BuktiTransferUrl || row.buktiTransferUrl || '')),
    buktiTransferFileId: String(row.BuktiTransferFileId || row.buktiTransferFileId || ''),
    adminActionTime: String(row.AdminActionTime || row.adminActionTime || row['Admin Action Time'] || '')
  };
}

// Map row map to UsageReportItem
function mapToUsageItem(row: Record<string, any>): UsageReportItem {
  const ts = String(row.Timestamp || row.timestamp || row.UpdatedAt || '');
  const rawNominal = row.Nominal ?? row.nominal ?? row['Nominal (Rp)'] ?? row['Nominal (Rupiah)'] ?? row.Jumlah ?? row.JumlahPengajuan;
  const hasSheetHeaders = Array.isArray(row._sheetHeaders) && row._sheetHeaders.some((h: any) => String(h || '').trim().length > 0);

  const rawIsBbm =
    row.IsBBM ?? row.isBBM ?? row.isBbm ?? row['Is BBM'] ?? row['Pengisian BBM'] ??
    (!hasSheetHeaders && Array.isArray(row._rawRow) && row._rawRow.length > 13 ? row._rawRow[13] : '');
  const isBbmStr = String(rawIsBbm ?? '').trim().toUpperCase();
  const isBBM = rawIsBbm === true || isBbmStr === 'TRUE' || isBbmStr === 'YA' || isBbmStr === 'YES' || isBbmStr === '1';

  const rawPlat =
    row.PlatNomorKendaraan ?? row.platNomorKendaraan ?? row['Plat Nomor Kendaraan'] ?? row.PlatNomor ?? row.platNomor ??
    (!hasSheetHeaders && Array.isArray(row._rawRow) && row._rawRow.length > 14 ? row._rawRow[14] : '');
  const platNomorKendaraan = String(rawPlat ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

  const rawIsGenset =
    row.IsGenset ?? row.isGenset ?? row['Is Genset'] ??
    (!hasSheetHeaders && Array.isArray(row._rawRow) && row._rawRow.length > 15 ? row._rawRow[15] : '');
  const isGensetStr = String(rawIsGenset ?? '').trim().toUpperCase();
  const isGenset: boolean | undefined =
    rawIsGenset === true || isGensetStr === 'TRUE' || isGensetStr === 'YA' || isGensetStr === 'YES' || isGensetStr === '1'
      ? true
      : rawIsGenset === false || isGensetStr === 'FALSE' || isGensetStr === 'TIDAK' || isGensetStr === 'NO' || isGensetStr === '0'
        ? false
        : undefined;

  const rawBbmVerified =
    row.BBMVerified ?? row.bbmVerified ?? row['BBM Verified'] ?? row.VerifikasiBBM ?? row.verifikasiBBM ??
    (!hasSheetHeaders && Array.isArray(row._rawRow) && row._rawRow.length > 16 ? row._rawRow[16] : '');
  const bbmVerified = String(rawBbmVerified ?? '').trim();

  const rawNoTransaksiBbm =
    row.NoTransaksiBBM ?? row.noTransaksiBBM ?? row['No Transaksi BBM'] ?? row.NoTransaksi ?? row.noTransaksi ??
    (!hasSheetHeaders && Array.isArray(row._rawRow) && row._rawRow.length > 17 ? row._rawRow[17] : '');
  const noTransaksiBBM = String(rawNoTransaksiBbm ?? '').trim();

  const rawNonBbmVerified =
    row.NonBbmVerified ?? row.nonBbmVerified ?? row['Non BBM Verified'] ?? row.VerifikasiNonBBM ?? '';
  const nonBbmVerified = String(rawNonBbmVerified ?? '').trim();

  const rawNonBbmDetail =
    row.NonBbmDetail ?? row.nonBbmDetail ?? row['Non BBM Detail'] ?? row.DetailNonBBM ?? '';
  const nonBbmDetail = String(rawNonBbmDetail ?? '').trim();

  return {
    id: String(row.ItemUID || row.itemUid || row.ItemID || row.id || '').trim(),
    requestId: String(row.UID || row.uid || row.requestId || '').trim(),
    tanggalPenggunaan: String(row.TanggalPenggunaan || row.tanggalPenggunaan || row.Tanggal || '').trim(),
    nominal: parseNumericValue(rawNominal),
    keterangan: String(row.Keterangan || row.keterangan || ''),
    buktiUrl: sanitizeBuktiUrlFromSheets(String(row.BuktiUrl || row.buktiUrl || '')),
    buktiFileId: String(row.BuktiFileId || row.buktiFileId || ''),
    statusManager: (row.StatusManager as ItemStatus) || (row.statusManager as ItemStatus) || ItemStatus.PENDING,
    managerComment: String(row.ManagerComment || row.managerComment || ''),
    statusAdmin: (row.StatusAdmin as ItemStatus) || (row.statusAdmin as ItemStatus) || ItemStatus.PENDING,
    adminComment: String(row.AdminComment || row.adminComment || ''),
    updatedAt: String(row.UpdatedAt || row.updatedAt || ''),
    timestamp: ts,
    isBBM,
    platNomorKendaraan,
    isGenset,
    bbmVerified,
    noTransaksiBBM,
    nonBbmVerified,
    nonBbmDetail
  };
}

// Helper to format Divisi and SubDivisi safely
export function formatDivisiSubDivisi(divisi?: string, subDivisi?: string): string {
  const div = (divisi || '').trim();
  const sub = (subDivisi || '').trim();
  if (!div) return '-';
  const subUpper = sub.toUpperCase();
  const isInvalidSub = !sub || sub === '-' || subUpper === 'TRUE' || subUpper === 'FALSE' || subUpper === 'YA' || subUpper === 'TIDAK' || subUpper === 'NULL' || subUpper === 'UNDEFINED' || sub === '0' || sub === '1';
  return isInvalidSub ? div : `${div} - ${sub}`;
}

// Map row map to UserProfile
function mapToUserProfile(row: Record<string, any>): UserProfile {
  let rawBbm = row.AksesBBM ?? row['Akses BBM'] ?? row.aksesBBM ?? row['Akses BBM (Boolean)'] ?? row['AksesBBM(Boolean)'] ?? row['Akses BBM (TRUE/FALSE)'] ?? row['Akses Pengisian BBM'] ?? row['Akses BBM Duren Sawit'] ?? row['BBM Duren Sawit'] ?? row['BBM'] ?? '';
  if (!rawBbm && row._sheetHeaders && row._rawRow) {
    const bbmColIdx = (row._sheetHeaders as string[]).findIndex(sh => {
      const norm = sh.toLowerCase().replace(/[^a-z0-9]/g, '');
      return norm === 'aksesbbm' || norm.startsWith('aksesbbm') || norm === 'bbm' || norm.includes('bbmdurensawit') || norm.includes('aksespengisianbbm');
    });
    if (bbmColIdx !== -1 && bbmColIdx < row._rawRow.length) {
      rawBbm = row._rawRow[bbmColIdx];
    }
  }
  const bbmStr = String(rawBbm).trim().toUpperCase();
  const isAksesBBM = rawBbm === true || [
    'TRUE', 'YA', '1', 'BENAR', 'YES', 'Y', 'AKTIF', 'ACTIVE', 'CENTANG', 'V', '✓'
  ].includes(bbmStr);

  const rawMobile = row.Mobile ?? row['Mobile(Boolean)'] ?? row['Mobile'] ?? row['Mobile Device'] ?? row.mobile ?? '';
  const mobileStr = String(rawMobile).trim().toUpperCase();
  const isMobile = mobileStr === 'TRUE' || mobileStr === 'YA' || mobileStr === '1' || rawMobile === true;

  const rawDeviceId = row.DeviceID ?? row['Device ID'] ?? row['DeviceId'] ?? row.deviceId ?? row.Deviceid ?? '';
  const deviceIdVal = String(rawDeviceId).trim();

  const rawRole = String(row.Role || row.role || '').trim().toUpperCase();
  let roleVal = Role.USER;
  if (rawRole === 'ADMINISTRATOR' || rawRole === 'ADMIN') {
    roleVal = Role.ADMINISTRATOR;
  } else if (rawRole === 'FINANCE') {
    roleVal = Role.FINANCE;
  } else if (rawRole === 'MANAGER') {
    roleVal = Role.MANAGER;
  } else if (rawRole === 'DIREKTUR' || rawRole === 'DIRECTOR') {
    roleVal = Role.DIREKTUR;
  }
  let rawSubDiv = String(row.SubDivisi || row.subDivisi || row.Subdivisi || row.subdivisi || '').trim();
  const subUpper = rawSubDiv.toUpperCase();
  if (subUpper === 'TRUE' || subUpper === 'FALSE' || subUpper === 'YA' || subUpper === 'TIDAK' || subUpper === '1' || subUpper === '0' || subUpper === 'NULL' || subUpper === 'UNDEFINED' || subUpper === '-') {
    rawSubDiv = '';
  }

  const rawFotoProfile = row.FotoProfile ?? row.fotoProfile ?? row.FotoProfileUrl ?? row.fotoProfileUrl ?? '';
  const rawFotoProfileFileId = row.FotoProfileFileId ?? row.fotoProfileFileId ?? '';
  const rawPushSubscriptions = row.PushSubscriptions ?? row['Push Subscriptions'] ?? row.pushSubscriptions ?? row.PushSubscription ?? '';

  // Parse IsSupervisor (Column P / index 15 in Users sheet, or matching live header name)
  let rawIsSupervisor: any =
    row.IsSupervisor ??
    row['Is Supervisor'] ??
    row.isSupervisor ??
    row['is_supervisor'] ??
    row['IsSupervisor (Boolean)'] ??
    row['IsSupervisor(Boolean)'] ??
    '';
  if ((rawIsSupervisor === '' || rawIsSupervisor === undefined || rawIsSupervisor === null) && row._sheetHeaders && row._rawRow) {
    const supColIdx = (row._sheetHeaders as string[]).findIndex(sh => {
      const norm = String(sh || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      return norm === 'issupervisor' || norm.startsWith('issupervisor') || norm === 'supervisor';
    });
    if (supColIdx !== -1 && supColIdx < row._rawRow.length) {
      rawIsSupervisor = row._rawRow[supColIdx];
    } else if (row._rawRow.length > 15) {
      rawIsSupervisor = row._rawRow[15];
    }
  }
  const supStr = String(rawIsSupervisor ?? '').trim().toUpperCase();
  const isSupervisor =
    rawIsSupervisor === true ||
    ['TRUE', 'YA', '1', 'BENAR', 'YES', 'Y', 'AKTIF', 'ACTIVE', 'CENTANG', 'V', '✓'].includes(supStr);

  const rawEmail = String(row.Email || row.email || '').trim();
  const rawUserId = String(row.UserID || row.userId || row['User ID'] || row.User_ID || rawEmail || '').trim();
  let rawPassword = String(row.Password || row.password || row.Pass || row.pass || row.KataSandi || row['Kata Sandi'] || row['KataSandi'] || row.katasandi || row['PASS'] || row['PASSWORD'] || row.Sandi || row['Sandi'] || '').trim();
  if (!rawPassword && row._sheetHeaders && row._rawRow) {
    const pwdColIdx = (row._sheetHeaders as string[]).findIndex(sh => {
      const norm = sh.toLowerCase().replace(/[^a-z0-9]/g, '');
      return norm.includes('password') || norm.includes('pass') || norm.includes('katasandi') || norm.includes('sandi');
    });
    if (pwdColIdx !== -1 && pwdColIdx < row._rawRow.length && row._rawRow[pwdColIdx] !== undefined) {
      rawPassword = String(row._rawRow[pwdColIdx]).trim();
    }
  }

  const rawNama = String(row.Nama || row.nama || row.Name || '').trim();
  const rawManagerEmail = String(row.ManagerEmail || row.managerEmail || row['Manager Email'] || '').trim();
  const rawDivisi = String(row.Divisi || row.divisi || '').trim();

  const finalEmail = rawEmail;
  const finalUserId = rawUserId || (finalEmail ? finalEmail.split('@')[0] : '');
  // Celah default '123456' dihapus. Password pengguna tidak dikirimkan ke browser pada pemanggilan profil.
  const finalPassword = '';

  return {
    userId: finalUserId,
    password: finalPassword,
    nama: rawNama,
    email: finalEmail,
    role: roleVal,
    managerEmail: rawManagerEmail,
    divisi: rawDivisi,
    subDivisi: rawSubDiv,
    aksesBBM: isAksesBBM,
    mobile: isMobile,
    deviceId: deviceIdVal,
    fotoProfile: String(rawFotoProfile).trim(),
    fotoProfileFileId: String(rawFotoProfileFileId).trim(),
    pushSubscriptions: String(rawPushSubscriptions || '').trim(),
    isSupervisor
  };
}

// Map row map to UserActivity
function mapToUserActivity(row: Record<string, any>): UserActivity {
  const getVal = (...keys: string[]): string => {
    for (const k of keys) {
      if (row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') {
        return String(row[k]).trim();
      }
      const kNorm = k.toLowerCase().replace(/[^a-z0-9]/g, '');
      for (const rowKey of Object.keys(row)) {
        if (rowKey.startsWith('_')) continue;
        if (rowKey.toLowerCase().replace(/[^a-z0-9]/g, '') === kNorm) {
          if (row[rowKey] !== undefined && row[rowKey] !== null && String(row[rowKey]).trim() !== '') {
            return String(row[rowKey]).trim();
          }
        }
      }
    }
    return '';
  };

  const rawRow = Array.isArray(row._rawRow) ? row._rawRow : [];
  const rawFake = getVal('IndikasiFake', 'indikasiFake', 'Indikasi Fake', 'FakeGPS', 'Fake GPS', 'Fake');
  const isFake = rawFake === 'true' || rawFake.toUpperCase() === 'TRUE' || rawFake === '1' || rawFake.toUpperCase() === 'YA' || rawFake.toUpperCase() === 'YES';

  // Extract AI Recapture fields from named columns or positional fallback
  let rawVerdict = getVal('AiRecaptureVerdict', 'aiRecaptureVerdict', 'AI Recapture Verdict', 'AiVerdict', 'aiVerdict', 'Status Keaslian Foto', 'Keaslian Foto', 'Verdict', 'verdict', 'Status AI', 'StatusFoto');
  let rawConfidenceStr = getVal('AiRecaptureConfidence', 'aiRecaptureConfidence', 'AI Recapture Confidence', 'AiConfidence', 'Confidence', 'Tingkat Keyakinan', 'Keyakinan', 'Akurasi');
  let rawSummary = getVal('AiRecaptureSummary', 'aiRecaptureSummary', 'AI Recapture Summary', 'AiSummary', 'Summary', 'Ringkasan AI', 'Ringkasan');
  let rawIndicators = getVal('AiRecaptureIndicators', 'aiRecaptureIndicators', 'AI Recapture Indicators', 'AiIndicators', 'Indicators', 'Indikator AI', 'Indikator');
  let rawCheckedAt = getVal('AiRecaptureCheckedAt', 'aiRecaptureCheckedAt', 'AI Recapture Checked At', 'AiCheckedAt', 'CheckedAt', 'Waktu Cek AI', 'Tanggal Cek');

  // If rawVerdict is placeholder or empty, clear it
  if (
    rawVerdict === '-' ||
    rawVerdict.toLowerCase() === 'null' ||
    rawVerdict.toLowerCase() === 'undefined' ||
    rawVerdict.toLowerCase() === 'n/a' ||
    rawVerdict.toLowerCase() === 'none' ||
    rawVerdict.toLowerCase() === 'belum diperiksa' ||
    rawVerdict.toLowerCase() === 'belum cek' ||
    rawVerdict.toLowerCase() === 'not_checked' ||
    rawVerdict.toLowerCase() === 'unchecked'
  ) {
    rawVerdict = '';
  }

  // Positional fallback if row has extra columns from the expanded 19-column schema (indexes 13..17)
  if (!rawVerdict && rawRow.length >= 14 && rawRow[13]) {
    const val13 = String(rawRow[13]).trim();
    const val13Upper = val13.toUpperCase();
    if (
      val13Upper.includes('AUTHENTIC') ||
      val13Upper.includes('RECAPTURE') ||
      val13Upper.includes('LAYAR') ||
      val13Upper.includes('ASLI') ||
      val13Upper.includes('SUSPICIOUS') ||
      val13Upper.includes('MENCURIGAKAN') ||
      val13Upper === 'TRUE' ||
      val13Upper === 'FALSE'
    ) {
      rawVerdict = val13;
      if (!rawConfidenceStr && rawRow[14]) rawConfidenceStr = String(rawRow[14]).trim();
      if (!rawSummary && rawRow[15]) rawSummary = String(rawRow[15]).trim();
      if (!rawIndicators && rawRow[16]) rawIndicators = String(rawRow[16]).trim();
      if (!rawCheckedAt && rawRow[17]) rawCheckedAt = String(rawRow[17]).trim();
    }
  }

  // Parse confidence number safely (handles '95%', 95, 0.95, etc.)
  let confidenceVal: number | undefined = undefined;
  if (rawConfidenceStr) {
    const cleanedNum = parseFloat(rawConfidenceStr.replace(/[^0-9.]/g, ''));
    if (!isNaN(cleanedNum)) {
      confidenceVal = cleanedNum <= 1 && cleanedNum > 0 ? Math.round(cleanedNum * 100) : Math.round(cleanedNum);
    }
  }

  let ts = getVal('Timestamp', 'timestamp');
  const createdAtVal = getVal('CreatedAt', 'createdAt');
  if (!ts || ts.toUpperCase().includes('AUTHENTIC') || ts.toUpperCase().includes('RECAPTURE')) {
    ts = createdAtVal || (rawRow.length >= 19 && rawRow[18] ? String(rawRow[18]).trim() : '');
  }

  const rawIsBackup =
    getVal('IsBackup', 'isBackup', 'Is Backup') ||
    (rawRow.length >= 22 && rawRow[21] !== undefined && rawRow[21] !== null ? String(rawRow[21]).trim() : '');
  const isBackupVal: boolean | undefined =
    rawIsBackup.toUpperCase() === 'TRUE'
      ? true
      : rawIsBackup.toUpperCase() === 'FALSE'
        ? false
        : undefined;

  const rawBackupVerified =
    getVal('BackupVerified', 'backupVerified', 'Backup Verified') ||
    (rawRow.length >= 23 && rawRow[22] !== undefined && rawRow[22] !== null ? String(rawRow[22]).trim() : '');
  const backupVerifiedVal: boolean | undefined =
    rawBackupVerified.toUpperCase() === 'TRUE'
      ? true
      : rawBackupVerified.toUpperCase() === 'FALSE'
        ? false
        : undefined;

  return {
    id: getVal('ActivityID', 'activityId', 'id', 'Activity ID'),
    userEmail: getVal('UserEmail', 'userEmail', 'Email', 'User Email'),
    tanggal: getVal('Tanggal', 'tanggal', 'Date'),
    createdAt: createdAtVal,
    timestamp: ts,
    siteId: getVal('SiteID', 'siteId', 'Site ID'),
    siteName: getVal('SiteName', 'siteName', 'Site Name', 'Lokasi'),
    coordinatesDb: getVal('CoordinatesDb', 'coordinatesDb', 'Coordinates Db'),
    coordinatesActual: getVal('CoordinatesActual', 'coordinatesActual', 'Coordinates Actual'),
    keterangan: getVal('Keterangan', 'keterangan', 'Deskripsi'),
    buktiUrl: sanitizeBuktiUrlFromSheets(getVal('BuktiUrl', 'buktiUrl', 'Foto Bukti', 'Bukti URL')),
    buktiFileId: getVal('BuktiFileId', 'buktiFileId', 'Bukti File ID'),
    indikasiFake: isFake,
    fakeReason: getVal('FakeReason', 'fakeReason', 'Fake Reason', 'Alasan Fake'),
    aiRecaptureVerdict: rawVerdict || undefined,
    aiRecaptureConfidence: confidenceVal,
    aiRecaptureSummary: rawSummary || undefined,
    aiRecaptureIndicators: rawIndicators || undefined,
    aiRecaptureCheckedAt: rawCheckedAt || undefined,
    jenisKendaraan:
      getVal('JenisKendaraan', 'jenisKendaraan', 'Jenis Kendaraan') ||
      (rawRow.length >= 20 && rawRow[19] ? String(rawRow[19]).trim() : '') ||
      undefined,
    platNomor:
      (
        getVal('PlatNomor', 'platNomor', 'Plat Nomor') ||
        (rawRow.length >= 21 && rawRow[20] ? String(rawRow[20]).trim() : '')
      ).toUpperCase() || undefined,
    isBackup: isBackupVal,
    backupVerified: backupVerifiedVal
  };
}

// Map row map to ResetDeviceLog
function mapToResetDeviceLog(row: Record<string, any>): ResetDeviceLog {
  const ts = String(row.Timestamp || row.timestamp || '');
  return {
    id: String(row.LogID || row.logId || row.id || ''),
    timestamp: ts,
    adminEmail: String(row.AdminEmail || row.adminEmail || ''),
    adminNama: String(row.AdminNama || row.adminNama || ''),
    targetUserEmail: String(row.TargetUserEmail || row.targetUserEmail || ''),
    targetUserNama: String(row.TargetUserNama || row.targetUserNama || ''),
    oldDeviceId: String(row.OldDeviceId || row.oldDeviceId || ''),
    keterangan: String(row.Keterangan || row.keterangan || '')
  };
}

// Map row map to ItemReviewHistory
function mapToItemReviewHistory(row: Record<string, any>): ItemReviewHistory {
  const ts = String(row.Timestamp || row.timestamp || '');
  return {
    id: String(row.HistoryID || row.historyId || row.id || ''),
    itemUid: String(row.ItemUID || row.itemUid || ''),
    requestUid: String(row.RequestUID || row.requestUid || ''),
    timestamp: formatTimestamp(ts),
    actorRole: String(row.ActorRole || row.actorRole || ''),
    actorEmail: String(row.ActorEmail || row.actorEmail || ''),
    actorNama: String(row.ActorNama || row.actorNama || ''),
    actionType: String(row.ActionType || row.actionType || 'APPROVAL_MANAGER') as any,
    status: String(row.Status || row.status || ''),
    catatan: String(row.Catatan || row.catatan || ''),
    tanggalPenggunaan: String(row.TanggalPenggunaan || row.tanggalPenggunaan || ''),
    nominal: parseNumericValue(row.Nominal || row.nominal || 0),
    keterangan: String(row.Keterangan || row.keterangan || ''),
    buktiFileId: String(row.BuktiFileId || row.buktiFileId || ''),
    buktiUrl: sanitizeBuktiUrlFromSheets(String(row.BuktiUrl || row.buktiUrl || ''))
  };
}

// Dynamic Database and Folder names
export const SPREADSHEET_ID_KEY = 'op_company_sheet_id';
export const DRIVE_FOLDER_ID_KEY = 'op_company_folder_id';

export const SPREADSHEET_ID = '188ZcPoYJL3nzKMonb5e7VS9rFNe1baN5_d_WHk63O3M';
export const DRIVE_FOLDER_ID = '1axGyHaV09gwEEbKan5b_0FAu8J4TJT-l';

export function getStoredSpreadsheetId(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(SPREADSHEET_ID_KEY);
      if (stored && stored.trim()) return stored.trim();
    }
  } catch {}
  return SPREADSHEET_ID;
}

export interface MasterCacheVersions {
  site: number;
  users: number;
  sheetTitles: number;
  archiveMeta?: number;
}

export interface GlobalAppConfigResponse {
  success: boolean;
  spreadsheetId: string;
  driveFolderId: string;
  updatedAt?: string;
  updatedBy?: string;
  message?: string;
  masterCacheVersions?: MasterCacheVersions;
}

const knownServerMasterVersionsBySheet = new Map<string, MasterCacheVersions>();

export function getKnownServerMasterVersions(spreadsheetId: string): MasterCacheVersions {
  if (!spreadsheetId) return { site: 0, users: 0, sheetTitles: 0, archiveMeta: 0 };
  const mem = knownServerMasterVersionsBySheet.get(spreadsheetId);
  if (mem) return mem;
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(`op_master_cache_versions_v1_${spreadsheetId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          const entry: MasterCacheVersions = {
            site: Number(parsed.site || 0) || 0,
            users: Number(parsed.users || 0) || 0,
            sheetTitles: Number(parsed.sheetTitles || 0) || 0,
            archiveMeta: Number(parsed.archiveMeta || 0) || 0
          };
          knownServerMasterVersionsBySheet.set(spreadsheetId, entry);
          return entry;
        }
      }
    }
  } catch {}
  return { site: 0, users: 0, sheetTitles: 0, archiveMeta: 0 };
}

export function getKnownServerArchiveMetaVersion(spreadsheetId?: string): number {
  const sid = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID || '').trim();
  if (!sid) return 0;
  return Number(getKnownServerMasterVersions(sid).archiveMeta || 0) || 0;
}

export function saveKnownServerMasterVersions(spreadsheetId: string, versions: MasterCacheVersions): void {
  if (!spreadsheetId || !versions) return;
  const prev = getKnownServerMasterVersions(spreadsheetId);
  const next: MasterCacheVersions = {
    site: Math.max(prev.site, Number(versions.site || 0) || 0),
    users: Math.max(prev.users, Number(versions.users || 0) || 0),
    sheetTitles: Math.max(prev.sheetTitles, Number(versions.sheetTitles || 0) || 0),
    archiveMeta: Math.max(Number(prev.archiveMeta || 0) || 0, Number(versions.archiveMeta || 0) || 0)
  };
  knownServerMasterVersionsBySheet.set(spreadsheetId, next);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`op_master_cache_versions_v1_${spreadsheetId}`, JSON.stringify(next));
    }
  } catch {}

  // Auto-clear local tab titles cache immediately if Admin bumped sheetTitles version
  if (next.sheetTitles > prev.sheetTitles && next.sheetTitles > 0) {
    invalidateSpreadsheetSheetTitlesCache(spreadsheetId);
  }
}

export async function fetchGlobalConfig(force = false): Promise<GlobalAppConfigResponse> {
  try {
    const url = force ? '/api/config?force=1' : '/api/config';
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      if (data && data.success && data.spreadsheetId) {
        localStorage.setItem(SPREADSHEET_ID_KEY, data.spreadsheetId);
        if (data.driveFolderId) {
          localStorage.setItem(DRIVE_FOLDER_ID_KEY, data.driveFolderId);
        }
        if (data.masterCacheVersions && typeof data.masterCacheVersions === 'object') {
          saveKnownServerMasterVersions(data.spreadsheetId, data.masterCacheVersions);
        }
        return data;
      }
    }
  } catch (err) {
    console.warn('Backend /api/config fetch failed, using localStorage fallback:', err);
  }

  const localSheet = localStorage.getItem(SPREADSHEET_ID_KEY) || SPREADSHEET_ID;
  const localFolder = localStorage.getItem(DRIVE_FOLDER_ID_KEY) || DRIVE_FOLDER_ID;
  return {
    success: true,
    spreadsheetId: localSheet,
    driveFolderId: localFolder,
    updatedAt: new Date().toISOString(),
    updatedBy: 'LOCAL_CACHE',
    masterCacheVersions: getKnownServerMasterVersions(localSheet)
  };
}

export async function updateGlobalConfig(
  token: string,
  newSpreadsheetId: string,
  newDriveFolderId: string,
  userEmail: string
): Promise<GlobalAppConfigResponse> {
  const cleanSheetId = newSpreadsheetId.trim();
  const cleanFolderId = newDriveFolderId.trim() || DRIVE_FOLDER_ID;

  if (!cleanSheetId) {
    throw new Error('ID Google Sheet tidak boleh kosong.');
  }

  // 1. Verify schema on target Google Sheet
  await ensureSheetsAndHeaders(token, cleanSheetId);

  // 2. Persist to server config endpoint
  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        spreadsheetId: cleanSheetId,
        driveFolderId: cleanFolderId,
        userEmail
      })
    });

    if (res.ok) {
      const data = await res.json();
      if (data && data.success) {
        localStorage.setItem(SPREADSHEET_ID_KEY, data.spreadsheetId);
        localStorage.setItem(DRIVE_FOLDER_ID_KEY, data.driveFolderId);
        return data;
      } else {
        throw new Error(data?.error || 'Gagal menyimpan konfigurasi terpusat di server.');
      }
    } else {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData?.error || `Gagal memperbarui server config [HTTP ${res.status}]`);
    }
  } catch (err: any) {
    console.warn('API POST /api/config failed, updating localStorage fallback:', err.message);
    localStorage.setItem(SPREADSHEET_ID_KEY, cleanSheetId);
    localStorage.setItem(DRIVE_FOLDER_ID_KEY, cleanFolderId);
    return {
      success: true,
      spreadsheetId: cleanSheetId,
      driveFolderId: cleanFolderId,
      updatedAt: new Date().toISOString(),
      updatedBy: userEmail,
      message: 'Konfigurasi disimpan di penyimpanan lokal (Server offline).'
    };
  }
}

// Lightweight cache for actual spreadsheet tab titles so values:batchGet never fails with HTTP 400
// due to tab naming differences (e.g. "Site" vs "SiteID" vs "Site ID") or grid-column limits (!A1:Z).
const SHEET_TITLES_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (permanent until Admin refresh; auto-heals immediately on HTTP 400)
const sheetTitlesMemoryCache = new Map<string, { titles: string[]; timestamp: number }>();
const inFlightSheetTitleRequests = new Map<string, Promise<string[] | null>>();

function getCachedSpreadsheetSheetTitles(spreadsheetId: string): string[] | null {
  const now = Date.now();
  const mem = sheetTitlesMemoryCache.get(spreadsheetId);
  if (mem && mem.titles.length > 0 && now - mem.timestamp < SHEET_TITLES_CACHE_TTL_MS) {
    return mem.titles;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(`op_sheet_titles_v1_${spreadsheetId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          Array.isArray(parsed.titles) &&
          parsed.titles.length > 0 &&
          typeof parsed.timestamp === 'number' &&
          now - parsed.timestamp < SHEET_TITLES_CACHE_TTL_MS
        ) {
          sheetTitlesMemoryCache.set(spreadsheetId, { titles: parsed.titles, timestamp: parsed.timestamp });
          return parsed.titles;
        }
      }
    }
  } catch {}
  return null;
}

function cacheSpreadsheetSheetTitles(spreadsheetId: string, titles: string[]): void {
  const cleanTitles = Array.from(new Set(titles.map(t => String(t || '').trim()).filter(Boolean)));
  if (cleanTitles.length === 0) return;
  const entry = { titles: cleanTitles, timestamp: Date.now() };
  sheetTitlesMemoryCache.set(spreadsheetId, entry);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`op_sheet_titles_v1_${spreadsheetId}`, JSON.stringify(entry));
    }
  } catch {}
}

function invalidateSpreadsheetSheetTitlesCache(spreadsheetId: string): void {
  sheetTitlesMemoryCache.delete(spreadsheetId);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(`op_sheet_titles_v1_${spreadsheetId}`);
    }
  } catch {}
}

async function resolveSpreadsheetSheetTitles(
  token: string,
  spreadsheetId: string,
  forceRefresh = false
): Promise<string[] | null> {
  if (!forceRefresh) {
    const cached = getCachedSpreadsheetSheetTitles(spreadsheetId);
    if (cached) return cached;
  }

  const flightKey = `${spreadsheetId}:${forceRefresh ? 'force' : 'normal'}`;
  const existingFlight = inFlightSheetTitleRequests.get(flightKey) || (!forceRefresh ? inFlightSheetTitleRequests.get(`${spreadsheetId}:force`) : undefined);
  if (existingFlight) {
    return existingFlight;
  }

  const requestPromise = (async (): Promise<string[] | null> => {
    const metaRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties.title`,
      {
        headers: { Authorization: `Bearer ${token}` }
      }
    );
    if (metaRes.status === 401) {
      throw new Error('[HTTP 401] Request had invalid authentication credentials.');
    }
    if (metaRes.status === 429) {
      throw new Error('[HTTP 429] Batas antrean permintaan Google Sheets sementara tercapai. Silakan tunggu beberapa detik lalu coba sinkron ulang.');
    }
    if (!metaRes.ok) {
      return null;
    }

    const meta = await metaRes.json().catch(() => null);
    const titles: string[] = Array.isArray(meta?.sheets)
      ? meta.sheets.map((s: any) => String(s?.properties?.title || '').trim()).filter(Boolean)
      : [];

    if (titles.length > 0) {
      cacheSpreadsheetSheetTitles(spreadsheetId, titles);
      return titles;
    }
    return null;
  })();

  inFlightSheetTitleRequests.set(flightKey, requestPromise);
  try {
    return await requestPromise;
  } finally {
    if (inFlightSheetTitleRequests.get(flightKey) === requestPromise) {
      inFlightSheetTitleRequests.delete(flightKey);
    }
  }
}

function formatA1SheetRange(sheetTitle: string): string {
  const clean = String(sheetTitle || '').trim();
  if (/^[A-Za-z0-9_]+$/.test(clean)) {
    return clean;
  }
  return `'${clean.replace(/'/g, "''")}'`;
}

/**
 * Resolves the actual history sheet title ('ItemReviewHistory' vs 'ApprovalHistory')
 * using cached spreadsheet metadata so we never fire a failing HTTP 400 probe to a non-existent tab.
 */
async function resolveHistorySheetTitle(
  token: string,
  spreadsheetId: string
): Promise<string> {
  try {
    const titles = await resolveSpreadsheetSheetTitles(token, spreadsheetId, false);
    if (titles && titles.length > 0) {
      const normalize = (t: string) => t.trim().toLowerCase().replace(/[\s_-]/g, '');
      const exactPrimary = titles.find(t => normalize(t) === 'itemreviewhistory');
      if (exactPrimary) return exactPrimary;
      const legacyFallback = titles.find(t => normalize(t) === 'approvalhistory');
      if (legacyFallback) return legacyFallback;
    }
  } catch {
    // Fallback to default
  }
  return 'ItemReviewHistory';
}

/**
 * Expands a sheet's column grid count if an older sheet tab has fewer columns than required.
 */
async function expandSheetGridColumnsIfNeeded(
  token: string,
  spreadsheetId: string,
  sheetTitle: string,
  minColumns: number
): Promise<boolean> {
  try {
    const metaRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets(properties(sheetId,title,gridProperties.columnCount))`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!metaRes.ok) return false;
    const meta = await metaRes.json().catch(() => null);
    const sheets: any[] = Array.isArray(meta?.sheets) ? meta.sheets : [];
    const targetNorm = sheetTitle.trim().toLowerCase();
    const matched = sheets.find(
      s => String(s?.properties?.title || '').trim().toLowerCase() === targetNorm
    );
    if (!matched || typeof matched.properties?.sheetId !== 'number') return false;

    const currentCols = Number(matched.properties?.gridProperties?.columnCount || 0);
    const neededToAppend = minColumns - currentCols;
    if (neededToAppend <= 0) return true;

    const batchRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          requests: [
            {
              appendDimension: {
                sheetId: matched.properties.sheetId,
                dimension: 'COLUMNS',
                length: neededToAppend
              }
            }
          ]
        })
      }
    );
    return batchRes.ok;
  } catch {
    return false;
  }
}

/**
 * Executes a PUT values update on a whole row (`Sheet!row:row` or `Sheet!1:1`) so we never specify
 * an explicit end-column letter that could exceed the sheet's grid column count (`HTTP 400`).
 * If the sheet grid itself has fewer columns than `rowValues.length`, automatically expands the grid once and retries.
 */
/**
 * Prevents Google Sheets USER_ENTERED from converting date/timestamp strings
 * (e.g. "2026-12-20" or "20/12/2026, 02.30.02") into numeric serials (e.g. 46376)
 * while preserving numeric columns (Nominal, Amount) as real numbers.
 */
function keepSheetDateAsPlainText(value: any): string {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (s.startsWith("'")) return s;
  if (/^\d{4}-\d{2}-\d{2}(\s|T|$)/.test(s) || /^\d{1,2}[\/-]\d{1,2}[\/-]\d{4}(\s|,|$)/.test(s)) {
    return `'${s}`;
  }
  return s;
}

async function putSheetRowSafe(
  token: string,
  spreadsheetId: string,
  sheetTitle: string,
  rowNumber: number,
  rowValues: any[],
  valueInputOption: 'USER_ENTERED' | 'RAW' = 'USER_ENTERED'
): Promise<Response> {
  const formattedSheet = formatA1SheetRange(sheetTitle);
  const range = `${formattedSheet}!${rowNumber}:${rowNumber}`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=${valueInputOption}`;

  const doPut = () =>
    fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        values: [rowValues]
      })
    });

  let res = await doPut();
  if (res.status === 400 && rowValues.length > 0) {
    const expanded = await expandSheetGridColumnsIfNeeded(
      token,
      spreadsheetId,
      sheetTitle,
      rowValues.length
    );
    if (expanded) {
      res = await doPut();
    }
  }
  return res;
}

/**
 * Expands a sheet's row grid count (and column grid count if needed) via appendDimension
 * when an append call hits Google Sheets' grid limits (HTTP 400).
 */
async function expandSheetGridRows(
  token: string,
  spreadsheetId: string,
  sheetTitle: string,
  rowsToAdd = 500,
  minColumns = 0
): Promise<boolean> {
  try {
    const metaRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=${encodeURIComponent('sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))')}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!metaRes.ok) return false;
    const meta = await metaRes.json().catch(() => null);
    const sheets: any[] = Array.isArray(meta?.sheets) ? meta.sheets : [];
    const targetNorm = sheetTitle.trim().toLowerCase();
    const matched = sheets.find(
      s => String(s?.properties?.title || '').trim().toLowerCase() === targetNorm
    );
    if (!matched || typeof matched.properties?.sheetId !== 'number') return false;

    const currentCols = Number(matched.properties?.gridProperties?.columnCount || 0);
    const batchRequests: any[] = [
      {
        appendDimension: {
          sheetId: matched.properties.sheetId,
          dimension: 'ROWS',
          length: Math.max(100, rowsToAdd)
        }
      }
    ];

    if (minColumns > currentCols) {
      batchRequests.push({
        appendDimension: {
          sheetId: matched.properties.sheetId,
          dimension: 'COLUMNS',
          length: minColumns - currentCols
        }
      });
    }

    const batchRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ requests: batchRequests })
      }
    );
    return batchRes.ok;
  } catch {
    return false;
  }
}

/**
 * Reads Column A of a sheet once to determine:
 * - lastNonEmptyRow (1-indexed, minimum 1 for header) so appends ALWAYS anchor below the
 *   last real row rather than splitting the table at a blank gap left by :clear / manual deletes.
 * - matchingRowById (optional lookup for idempotent retries & uniqueness checks).
 */
async function readSheetColAForSafeWrite(
  token: string,
  spreadsheetId: string,
  sheetTitle: string
): Promise<{ lastNonEmptyRow: number; colARows: any[][]; rowByIdUpper: Map<string, number> }> {
  const formattedSheet = formatA1SheetRange(sheetTitle);
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${formattedSheet}!A:A`)}`,
    { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } }
  );
  if (res.status === 401) {
    throw new Error('[HTTP 401] Request had invalid authentication credentials.');
  }
  if (!res.ok) {
    throw new Error(`Gagal membaca kolom ID sheet ${sheetTitle}.`);
  }
  const data = await res.json();
  const colARows: any[][] = Array.isArray(data?.values) ? data.values : [];
  let lastNonEmptyRow = 1;
  const rowByIdUpper = new Map<string, number>();
  for (let i = 0; i < colARows.length; i++) {
    const cell = String(colARows[i]?.[0] ?? '').trim();
    if (cell) {
      lastNonEmptyRow = i + 1;
      if (i >= 1) {
        const key = cell.toUpperCase();
        if (!rowByIdUpper.has(key)) {
          rowByIdUpper.set(key, i); // 0-indexed
        }
      }
    }
  }
  if (colARows.length > 1) {
    seedSheetRowIndexFromColA(spreadsheetId, sheetTitle, colARows);
  } else {
    recordCachedSheetLastRow(spreadsheetId, sheetTitle, lastNonEmptyRow);
  }
  return { lastNonEmptyRow, colARows, rowByIdUpper };
}

const MIN_TRAILING_EMPTY_ROWS = 50;
const TARGET_TRAILING_EMPTY_ROWS = 200;
const SHEET_GRID_ROWCOUNT_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const sheetGridRowCountCache = new Map<string, { rowCount: number; checkedAt: number }>();
const inFlightTrailingBufferChecks = new Map<string, Promise<void>>();

function getSheetGridRowCountCacheKey(spreadsheetId: string, sheetTitle: string): string {
  return `${spreadsheetId}:${String(sheetTitle || '').trim().toLowerCase()}`;
}

function parseEndRow1BasedFromUpdatedRange(updatedRange?: string): number {
  if (typeof updatedRange !== 'string' || !updatedRange) return 0;
  const rangePart = updatedRange.includes('!') ? updatedRange.split('!').pop() || '' : updatedRange;
  const parts = rangePart.split(':');
  const endPart = parts[parts.length - 1] || '';
  const match = endPart.match(/[A-Z]+(\d+)/i);
  if (!match || !match[1]) return 0;
  const rowNum = parseInt(match[1], 10);
  return Number.isFinite(rowNum) && rowNum >= 1 ? rowNum : 0;
}

/**
 * Ensures the sheet tab retains a clean trailing empty-row buffer below the last written row
 * (at least MIN_TRAILING_EMPTY_ROWS, topped up to TARGET_TRAILING_EMPTY_ROWS).
 * Uses an in-memory rowCount cache so normal appends require 0 extra Google Sheets API calls
 * once the buffer is verified or expanded. Non-fatal: never fails an already-committed write.
 */
async function ensureTrailingEmptyRowsBuffer(
  token: string,
  spreadsheetId: string,
  sheetTitle: string,
  lastWrittenRow1Based: number,
  rowsJustInserted = 0
): Promise<void> {
  if (!token || !spreadsheetId || !sheetTitle || !Number.isFinite(lastWrittenRow1Based) || lastWrittenRow1Based < 1) {
    return;
  }
  const cacheKey = getSheetGridRowCountCacheKey(spreadsheetId, sheetTitle);
  const now = Date.now();
  const cached = sheetGridRowCountCache.get(cacheKey);
  if (cached && now - cached.checkedAt < SHEET_GRID_ROWCOUNT_CACHE_TTL_MS) {
    // INSERT_ROWS expands rowCount by rowsJustInserted whenever rows are inserted inside or at end of grid
    const estimatedRowCount = Math.max(cached.rowCount + Math.max(0, rowsJustInserted), lastWrittenRow1Based);
    cached.rowCount = estimatedRowCount;
    if (estimatedRowCount - lastWrittenRow1Based >= MIN_TRAILING_EMPTY_ROWS) {
      return;
    }
  }

  const existingFlight = inFlightTrailingBufferChecks.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const checkPromise = (async () => {
    try {
      const metaRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=${encodeURIComponent(
          'sheets(properties(sheetId,title,gridProperties(rowCount)))'
        )}`,
        { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } }
      );
      if (!metaRes.ok) return;
      const meta = await metaRes.json().catch(() => null);
      const sheets: any[] = Array.isArray(meta?.sheets) ? meta.sheets : [];
      const targetNorm = sheetTitle.trim().toLowerCase();
      const matched = sheets.find(
        s => String(s?.properties?.title || '').trim().toLowerCase() === targetNorm
      );
      if (!matched || typeof matched.properties?.sheetId !== 'number') return;

      const currentRowCount = Math.max(0, Number(matched.properties?.gridProperties?.rowCount || 0));
      const emptyRowsBelow = currentRowCount - lastWrittenRow1Based;

      if (emptyRowsBelow >= MIN_TRAILING_EMPTY_ROWS) {
        sheetGridRowCountCache.set(cacheKey, { rowCount: currentRowCount, checkedAt: Date.now() });
        return;
      }

      const rowsToAdd = Math.max(100, TARGET_TRAILING_EMPTY_ROWS - Math.max(0, emptyRowsBelow));
      const batchRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            requests: [
              {
                appendDimension: {
                  sheetId: matched.properties.sheetId,
                  dimension: 'ROWS',
                  length: rowsToAdd
                }
              }
            ]
          })
        }
      );
      if (batchRes.ok) {
        sheetGridRowCountCache.set(cacheKey, {
          rowCount: currentRowCount + rowsToAdd,
          checkedAt: Date.now()
        });
      }
    } catch {
      // Non-fatal: row data is already saved
    }
  })().finally(() => {
    if (inFlightTrailingBufferChecks.get(cacheKey) === checkPromise) {
      inFlightTrailingBufferChecks.delete(cacheKey);
    }
  });

  inFlightTrailingBufferChecks.set(cacheKey, checkPromise);
  await checkPromise;
}

/**
 * Executes a Google Sheets values:append strictly AFTER the live last non-empty row in Column A
 * using insertDataOption=INSERT_ROWS so new rows are always inserted cleanly at the bottom
 * instead of overwriting existing rows or leaving blank gaps after archiving / orphan cleanup.
 * Always verifies live Col A unless `anchorVerifiedLive: true` was already read by the caller.
 * If Google Sheets returns HTTP 400 due to grid limits, re-reads live Col A first (preventing
 * stale-row expansion), expands the grid (+500 rows) only if still needed, and retries once.
 * After a successful append, maintains a cached 200-row empty buffer below the last data row.
 */
async function appendSheetRowsSafe(
  token: string,
  spreadsheetId: string,
  sheetTitle: string,
  rows: any[][],
  valueInputOption: 'USER_ENTERED' | 'RAW' = 'USER_ENTERED',
  options?: { knownAnchorRow?: number; anchorVerifiedLive?: boolean }
): Promise<Response> {
  const formattedSheet = formatA1SheetRange(sheetTitle);
  let anchorRow =
    options?.anchorVerifiedLive && options?.knownAnchorRow && options.knownAnchorRow >= 1
      ? Math.floor(options.knownAnchorRow)
      : 0;

  if (anchorRow < 1) {
    try {
      const colInfo = await readSheetColAForSafeWrite(token, spreadsheetId, sheetTitle);
      anchorRow = colInfo.lastNonEmptyRow;
    } catch {
      // Fallback to A1 only if live pre-read fails (still uses INSERT_ROWS, never OVERWRITE)
      anchorRow = 1;
    }
  }

  const doAppendAt = (targetAnchor: number) => {
    const formattedRange = encodeURIComponent(`${formattedSheet}!A${Math.max(1, targetAnchor)}`);
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${formattedRange}:append?valueInputOption=${valueInputOption}&insertDataOption=INSERT_ROWS`;
    return fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        values: rows
      })
    });
  };

  let res = await doAppendAt(anchorRow);
  if (!res.ok && res.status === 400) {
    let errText = '';
    try {
      errText = await res.clone().text();
    } catch {}
    const isGridLimitError = /exceeds grid limits|grid limits|max rows|max columns|out of bounds/i.test(errText);
    if (isGridLimitError) {
      // Re-read live Col A FIRST so we never expand the grid or jump to a stale anchor row after archiving/deletes
      let refreshedAnchor = anchorRow;
      try {
        const liveCol = await readSheetColAForSafeWrite(token, spreadsheetId, sheetTitle);
        refreshedAnchor = liveCol.lastNonEmptyRow;
      } catch {
        refreshedAnchor = 1;
      }

      if (refreshedAnchor !== anchorRow) {
        anchorRow = refreshedAnchor;
        res = await doAppendAt(anchorRow);
      }

      if (!res.ok && res.status === 400) {
        const requiredCols = rows.reduce(
          (max, r) => (Array.isArray(r) ? Math.max(max, r.length) : max),
          0
        );
        const expanded = await expandSheetGridRows(
          token,
          spreadsheetId,
          sheetTitle,
          Math.max(500, rows.length + TARGET_TRAILING_EMPTY_ROWS),
          requiredCols
        );
        if (expanded) {
          sheetGridRowCountCache.delete(getSheetGridRowCountCacheKey(spreadsheetId, sheetTitle));
          res = await doAppendAt(anchorRow);
        }
      }
    }
  }

  if (res.ok && rows.length > 0) {
    let writtenEndRow = anchorRow + rows.length;
    try {
      const clonedJson = await res.clone().json().catch(() => null);
      const parsedEndRow = parseEndRow1BasedFromUpdatedRange(clonedJson?.updates?.updatedRange);
      if (parsedEndRow >= 1) {
        writtenEndRow = parsedEndRow;
      }
    } catch {}

    recordCachedSheetLastRow(spreadsheetId, sheetTitle, writtenEndRow);
    // Maintain a clean trailing empty-row buffer below the last data row (0 extra calls when buffer >= 50)
    void ensureTrailingEmptyRowsBuffer(token, spreadsheetId, sheetTitle, writtenEndRow, rows.length);
  }
  return res;
}

const SHEETS_VERIFIED_LOCAL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const BATCH_UPDATE_MAX_RANGES_PER_CALL = 35;
const BATCH_UPDATE_MAX_BYTES_PER_CALL = 160 * 1024;
const TRANSIENT_SHEETS_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

async function executeChunkedValuesBatchUpdate(
  token: string,
  spreadsheetId: string,
  data: Array<{ range: string; values: any[][] }>,
  valueInputOption: 'USER_ENTERED' | 'RAW' = 'USER_ENTERED',
  expandGridHint?: { sheetTitle: string; minColumns: number }
): Promise<{ ok: boolean; status: number; response?: Response }> {
  if (!Array.isArray(data) || data.length === 0) {
    return { ok: true, status: 200 };
  }

  const chunks: Array<Array<{ range: string; values: any[][] }>> = [];
  let currentChunk: Array<{ range: string; values: any[][] }> = [];
  let currentBytes = 64;

  for (const item of data) {
    const itemBytes = JSON.stringify(item).length + 2;
    if (
      currentChunk.length > 0 &&
      (currentChunk.length >= BATCH_UPDATE_MAX_RANGES_PER_CALL ||
        currentBytes + itemBytes > BATCH_UPDATE_MAX_BYTES_PER_CALL)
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

  let gridExpandedAlready = false;
  let lastResponse: Response | undefined;

  for (const chunk of chunks) {
    const sendOnce = () =>
      fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            valueInputOption,
            data: chunk
          }),
          ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? { signal: AbortSignal.timeout(25000) }
            : {})
        }
      );

    let res = await sendOnce();

    if (
      res.status === 400 &&
      !gridExpandedAlready &&
      expandGridHint &&
      expandGridHint.minColumns > 0
    ) {
      const expanded = await expandSheetGridColumnsIfNeeded(
        token,
        spreadsheetId,
        expandGridHint.sheetTitle,
        expandGridHint.minColumns
      );
      if (expanded) {
        gridExpandedAlready = true;
        res = await sendOnce();
      }
    }

    let retryAttempt = 0;
    while (TRANSIENT_SHEETS_STATUS_CODES.has(res.status) && retryAttempt < 2) {
      const delayMs = retryAttempt === 0 ? 500 : 1200;
      retryAttempt++;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      res = await sendOnce();
    }

    lastResponse = res;
    if (!res.ok) {
      return { ok: false, status: res.status, response: res };
    }
  }

  return { ok: true, status: lastResponse?.status || 200, response: lastResponse };
}

// Helper to ensure sheets exist and set headers/seeds
export async function ensureSheetsAndHeaders(token: string, sheetId: string): Promise<void> {
  try {
    const sessionKey = `op_sheets_verified_${sheetId}`;
    if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(sessionKey) === 'true') {
      return;
    }
    const localKey = `op_sheets_verified_v2_${sheetId}`;
    if (typeof localStorage !== 'undefined') {
      const rawTs = localStorage.getItem(localKey);
      const verifiedAt = rawTs ? Number(rawTs) : 0;
      if (verifiedAt > 0 && Date.now() - verifiedAt < SHEETS_VERIFIED_LOCAL_TTL_MS) {
        try {
          sessionStorage.setItem(sessionKey, 'true');
        } catch {}
        return;
      }
    }
  } catch {}

  const requiredSheets = ['Pengajuan', 'Laporan', 'Users', 'Activity', 'ResetDeviceLog', 'ItemReviewHistory'];

  // Reuse cached sheet titles first (avoids duplicate GetSpreadsheet on fresh browser/mobile tabs)
  let sheetTitles = await resolveSpreadsheetSheetTitles(token, sheetId, false);
  let sheetsToAdd = sheetTitles ? requiredSheets.filter(title => !sheetTitles!.includes(title)) : requiredSheets;

  // If cache indicated missing sheets (or metadata wasn't cached yet), verify live once before creating tabs
  if (!sheetTitles || sheetsToAdd.length > 0) {
    const liveTitles = await resolveSpreadsheetSheetTitles(token, sheetId, true);
    if (!liveTitles) {
      throw new Error('Gagal memuat metadata Google Sheet database.');
    }
    sheetTitles = liveTitles;
    sheetsToAdd = requiredSheets.filter(title => !sheetTitles!.includes(title));
  }

  if (sheetsToAdd.length > 0) {
    // Add missing sheets
    const requests = sheetsToAdd.map(title => ({
      addSheet: { properties: { title } }
    }));
    const updateRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ requests })
    });
    if (!updateRes.ok) {
      throw new Error(`Gagal membuat tabel baru di spreadsheet: ${updateRes.statusText}`);
    }
    cacheSpreadsheetSheetTitles(sheetId, [...sheetTitles, ...sheetsToAdd]);

    // Set headers only for newly added sheets (using unbounded row 1 range !1:1 to avoid grid limit HTTP 400)
    const headerMap: Record<string, { range: string; values: string[][] }> = {
      Pengajuan: { range: 'Pengajuan!1:1', values: [PENGAJUAN_HEADERS] },
      Laporan: { range: 'Laporan!1:1', values: [LAPORAN_HEADERS] },
      Users: { range: 'Users!1:1', values: [USERS_HEADERS] },
      Activity: { range: 'Activity!1:1', values: [ACTIVITY_HEADERS] },
      ResetDeviceLog: { range: 'ResetDeviceLog!1:1', values: [RESET_DEVICE_LOG_HEADERS] },
      ItemReviewHistory: { range: 'ItemReviewHistory!1:1', values: [ITEM_REVIEW_HISTORY_HEADERS] }
    };

    const headerData = sheetsToAdd
      .filter(title => headerMap[title])
      .map(title => headerMap[title]);

    if (headerData.length > 0) {
      const headersBatch = await executeChunkedValuesBatchUpdate(token, sheetId, headerData, 'USER_ENTERED');
      if (!headersBatch.ok) {
        let errDetail = '';
        try {
          const errJson = await headersBatch.response?.json();
          errDetail = errJson?.error?.message || JSON.stringify(errJson);
        } catch {
          try { errDetail = (await headersBatch.response?.text()) || ''; } catch {}
        }
        throw new Error(`Gagal menginisialisasi header kolom: [HTTP ${headersBatch.status}] - ${errDetail}`);
      }
    }
  }

  try {
    sessionStorage.setItem(`op_sheets_verified_${sheetId}`, 'true');
    localStorage.setItem(`op_sheets_verified_v2_${sheetId}`, String(Date.now()));
  } catch {}
}

// --- Mock Data Store Helpers for Demo Mode ---
const getMockData = <T>(key: string, defaultVal: T): T => {
  try {
    const val = localStorage.getItem(key);
    if (!val) {
      try {
        localStorage.setItem(key, JSON.stringify(defaultVal));
      } catch (e) {}
      return defaultVal;
    }
    return JSON.parse(val);
  } catch {
    return defaultVal;
  }
};

const setMockData = <T>(key: string, data: T): void => {
  try {
    localStorage.setItem(key, JSON.stringify(data));
  } catch (e) {
    console.warn(`[MockData] Failed to save ${key} to localStorage:`, e);
  }
};

/**
 * Safely merges multiple sources of UserProfile arrays.
 * Deduplicates by email (or userId) so no valid user profile is lost during partial syncs or network glitches.
 */
export function mergeUserProfiles(...sources: (UserProfile[] | null | undefined)[]): UserProfile[] {
  const merged: UserProfile[] = [];
  const seenKeys = new Set<string>();

  for (const list of sources) {
    if (!list || !Array.isArray(list)) continue;
    for (const u of list) {
      if (!u) continue;
      const cleanEmail = (u.email || '').trim().toLowerCase();
      const cleanUserId = (u.userId || '').trim().toLowerCase();
      const primaryKey = cleanEmail || cleanUserId;

      if (!primaryKey) continue;

      if (!seenKeys.has(primaryKey)) {
        seenKeys.add(primaryKey);
        if (cleanUserId && cleanUserId !== primaryKey) {
          seenKeys.add(cleanUserId);
        }
        if (cleanEmail && cleanEmail !== primaryKey) {
          seenKeys.add(cleanEmail);
        }

        const normalizedProfile: UserProfile = {
          ...u,
          userId: (u.userId || '').trim() || (cleanEmail ? cleanEmail.split('@')[0] : ''),
          password: (u.password || '').trim(),
          email: (u.email || '').trim(),
          nama: (u.nama || '').trim(),
          managerEmail: (u.managerEmail || '').trim(),
          divisi: (u.divisi || '').trim(),
          subDivisi: (u.subDivisi || '').trim(),
          deviceId: (u.deviceId || '').trim()
        };
        merged.push(normalizedProfile);
      }
    }
  }

  return merged;
}

export const defaultRequests: BudgetRequest[] = [
  {
    id: 'OP-20260712-4321',
    userEmail: 'staff@company.com',
    managerEmail: 'manager@company.com',
    tanggalPemakaian: '2026-07-12',
    siteId: 'JKT-SOUTH-02',
    jumlahPengajuan: 2500000,
    keterangan: 'Pembelian Kabel FO dan Konektor RJ45',
    status: RequestStatus.PENDING_APPROVAL,
    managerActionAmount: 0,
    managerComment: '',
    adminActionAmount: 0,
    createdAt: '12/07/2026, 10:00:00',
    buktiTransferUrl: '',
    buktiTransferFileId: ''
  },
  {
    id: 'OPT-20260711-8899',
    userEmail: 'staff@company.com',
    managerEmail: 'manager@company.com',
    tanggalPemakaian: '2026-07-11',
    siteId: 'JKT-SOUTH-02',
    jumlahPengajuan: 1500000,
    keterangan: '[DANA TALANGAN] Sewa Genset Tambahan',
    status: RequestStatus.REPORTING,
    managerActionAmount: 1500000,
    managerComment: 'Disetujui untuk operasional darurat.',
    adminActionAmount: 1500000,
    createdAt: '11/07/2026, 14:30:00',
    buktiTransferUrl: '',
    buktiTransferFileId: ''
  },
  {
    id: 'OPT-20260812-9827',
    userEmail: 'staff@company.com',
    managerEmail: 'manager@company.com',
    tanggalPemakaian: '2026-08-12',
    siteId: 'JKT-SOUTH-02',
    jumlahPengajuan: 3500000,
    keterangan: '[DANA TALANGAN] Perbaikan & Operasional Darurat Lapangan',
    status: RequestStatus.REVIEW_MANAGER,
    managerActionAmount: 3500000,
    managerComment: 'Disetujui penuh oleh Manager untuk operasional lapangan.',
    adminActionAmount: 3500000,
    createdAt: '12/08/2026, 09:15:00',
    buktiTransferUrl: '',
    buktiTransferFileId: ''
  }
];

export const defaultUsageItems: UsageReportItem[] = [
  {
    id: 'ITEM-1',
    requestId: 'OPT-20260711-8899',
    tanggalPenggunaan: '2026-07-11',
    nominal: 1200000,
    keterangan: 'Kuitansi Sewa Genset CV Utama',
    buktiUrl: 'https://images.unsplash.com/photo-1554224155-8d04cb21cd6c?auto=format&fit=crop&q=80&w=300',
    buktiFileId: 'mock_file_genset',
    statusManager: ItemStatus.APPROVED,
    managerComment: 'Sesuai bukti.',
    statusAdmin: ItemStatus.PENDING,
    adminComment: '',
    updatedAt: '11/07/2026, 16:00:00'
  },
  {
    id: 'ITEM-2',
    requestId: 'OPT-20260812-9827',
    tanggalPenggunaan: '2026-08-12',
    nominal: 3500000,
    keterangan: 'Nota Pembelian & Perbaikan Darurat Lapangan',
    buktiUrl: 'https://images.unsplash.com/photo-1554224155-8d04cb21cd6c?auto=format&fit=crop&q=80&w=300',
    buktiFileId: 'mock_file_perbaikan',
    statusManager: ItemStatus.APPROVED,
    managerComment: 'Laporan dan bukti nota sesuai.',
    statusAdmin: ItemStatus.PENDING,
    adminComment: '',
    updatedAt: '12/08/2026, 10:30:00'
  }
];

// Initialize fixed spreadsheet or verify its sheets
export async function findOrCreateDatabase(token: string): Promise<string> {
  if (token === 'mock_demo_token') {
    return 'mock_spreadsheet_id';
  }

  console.log('Menggunakan ID spreadsheet operasional yang ditetapkan:', SPREADSHEET_ID);
  await ensureSheetsAndHeaders(token, SPREADSHEET_ID);
  localStorage.setItem(SPREADSHEET_ID_KEY, SPREADSHEET_ID);
  return SPREADSHEET_ID;
}

// Find Folder in Drive
export async function findOrCreateFolder(token: string): Promise<string> {
  if (token === 'mock_demo_token') {
    return 'mock_folder_id';
  }

  console.log('Menggunakan ID folder Google Drive yang ditetapkan:', DRIVE_FOLDER_ID);
  localStorage.setItem(DRIVE_FOLDER_ID_KEY, DRIVE_FOLDER_ID);
  return DRIVE_FOLDER_ID;
}

async function fileToBase64(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve((e.target?.result as string) || '');
    reader.onerror = (e) => reject(e);
    reader.readAsDataURL(file);
  });
}

/**
 * Ensures that Base64 image strings or corrupted '/jpeg;base64' strings are NEVER written to Google Sheets cells.
 * Returns a valid URL (e.g. Google Drive link or standard http/https URL) or an empty string.
 */
export function sanitizeBuktiUrlForSheets(url?: string): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (
    trimmed.startsWith('data:') ||
    trimmed.includes(';base64') ||
    trimmed.startsWith('/jpeg;') ||
    trimmed.startsWith('/png;') ||
    trimmed.startsWith('img_b64_')
  ) {
    return '';
  }
  return trimmed;
}

/**
 * Sanitizes buktiUrl read from Google Sheets.
 * If the cell contains corrupted '/jpeg;base64...' or raw Base64 without 'data:', cleans it to empty string so the UI doesn't treat it as a relative URL (which causes 404).
 */
export function sanitizeBuktiUrlFromSheets(url?: string): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (
    trimmed.startsWith('/jpeg;') ||
    trimmed.startsWith('/png;') ||
    trimmed.startsWith('img_b64_') ||
    (trimmed.includes(';base64') && !trimmed.startsWith('http://') && !trimmed.startsWith('https://') && !trimmed.startsWith('data:image/'))
  ) {
    return '';
  }
  return trimmed;
}

/**
 * Ensures any photo URL/data is converted to a Google Drive link before saving to Google Sheets.
 * If input is a base64 Data URL ('data:image/...'), uploads it to Google Drive and returns the webViewLink.
 */
export function ensureDriveUrl(
  token: string,
  inputUrl?: string,
  defaultFileName?: string
): Promise<{ url: string; fileId?: string }> {
  if (!inputUrl) return Promise.resolve({ url: '' });

  // If it's already a Google Drive link or standard URL, return it directly
  if (!inputUrl.startsWith('data:') && !inputUrl.includes(';base64')) {
    return Promise.resolve({ url: sanitizeBuktiUrlFromSheets(inputUrl) });
  }

  // Upload base64 Data URL to Google Drive
  const activeToken = token && token !== 'mock_demo_token' ? token : '';
  return uploadBase64Image(
    activeToken,
    DRIVE_FOLDER_ID,
    inputUrl,
    defaultFileName || `photo_${Date.now()}.jpg`
  )
    .then((uploadRes) => {
      if (uploadRes.viewUrl && !uploadRes.viewUrl.startsWith('data:') && !uploadRes.viewUrl.includes(';base64')) {
        return { url: uploadRes.viewUrl, fileId: uploadRes.fileId };
      }
      return { url: '', fileId: '' };
    })
    .catch((err) => {
      console.warn('Could not convert base64 image to Google Drive link:', err);
      // Return empty URL rather than writing raw Base64 data to Google Sheets cell
      return { url: '', fileId: '' };
    });
}

// Upload file & set view permission to "anyone"
export async function uploadReceiptFile(
  token: string,
  folderId: string,
  file: File
): Promise<{ fileId: string; viewUrl: string }> {
  const targetFolderId = folderId || DRIVE_FOLDER_ID;

  if (token === 'mock_demo_token') {
    const fileId = `mock_file_${Date.now()}`;
    const viewUrl = `https://drive.google.com/file/d/${fileId}/view`;
    return { fileId, viewUrl };
  }

  // Extract file extension cleanly if present (e.g. .jpg, .png, .pdf)
  let ext = '';
  if (file.name && file.name.includes('.')) {
    const rawExt = file.name.split('.').pop() || '';
    if (rawExt && rawExt.length <= 5) {
      ext = `.${rawExt.toLowerCase()}`;
    }
  } else if (file.type) {
    if (file.type.includes('png')) ext = '.png';
    else if (file.type.includes('jpeg') || file.type.includes('jpg')) ext = '.jpg';
    else if (file.type.includes('pdf')) ext = '.pdf';
  }

  if (ext === '.jpeg') ext = '.jpg';
  if (!ext) ext = '.jpg';

  const metadata = {
    name: `bukti_${Date.now()}${ext}`,
    parents: [targetFolderId]
  };

  // Priority 4: Always prefer direct Browser -> Google Drive upload (0 ms Vercel Fluid Active CPU).
  // If caller did not pass a token, proactively grab the cached Service Account token first.
  let effectiveToken = token && token !== 'mock_demo_token' ? token.trim() : '';
  if (!effectiveToken) {
    try {
      const sa = await fetchServiceAccountToken(false);
      if (sa?.token && sa.token !== 'mock_demo_token') {
        effectiveToken = sa.token.trim();
      }
    } catch {
      // Will fall back to backend upload below if token fetch fails
    }
  }

  if (effectiveToken) {
    try {
      const formData = new FormData();
      formData.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      formData.append('file', file);

      const uploadRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
        method: 'POST',
        headers: { Authorization: `Bearer ${effectiveToken}` },
        body: formData
      });

      if (uploadRes.ok) {
        const uploadData = await uploadRes.json();
        const fileId = uploadData.id;

        // Active Drive folder already grants public reader inheritance (anyone: reader).
        // Only set per-file permission if uploaded without a parent folder (saves 1 Drive API call per upload).
        if (fileId && !targetFolderId) {
          try {
            await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions?supportsAllDrives=true`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${effectiveToken}`,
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
        }

        // Reuse webViewLink already returned by upload response (saves 1 Drive API call per upload)
        let resolvedViewUrl: string = uploadData.webViewLink || '';
        if (!resolvedViewUrl && fileId) {
          try {
            const metaRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true&fields=webViewLink`, {
              headers: { Authorization: `Bearer ${effectiveToken}` }
            });
            const metaData = await metaRes.json().catch(() => ({}));
            resolvedViewUrl = metaData.webViewLink || '';
          } catch {
            // Fallback to canonical Drive link below
          }
        }

        return {
          fileId,
          viewUrl: resolvedViewUrl || `https://drive.google.com/file/d/${fileId}/view`
        };
      } else {
        const errText = await uploadRes.text();
        console.warn('Google Drive direct upload failed, attempting backend Service Account fallback:', errText);
      }
    } catch (driveErr: any) {
      console.warn('Google Drive direct upload failed, attempting backend Service Account fallback:', driveErr.message || driveErr);
    }
  }

  // Fallback: Upload via backend Service Account proxy to Google Drive
  try {
    const base64Data = await fileToBase64(file);
    const saResult = await uploadReceiptViaServiceAccount(targetFolderId, base64Data, file.name);
    return saResult;
  } catch (saErr: any) {
    console.warn('Service Account upload also failed:', saErr);
    throw new Error(`Gagal mengunggah foto ke Google Drive (${saErr?.message || 'Koneksi terganggu'}). Silakan periksa koneksi/sinyal HP Anda.`);
  }
}

// Upload base64 image data URL to Google Drive
export async function uploadBase64Image(token: string, folderId: string, base64DataUrl: string, fileName?: string): Promise<{ fileId: string; viewUrl: string }> {
  const parts = base64DataUrl.split(',');
  if (parts.length < 2) {
    throw new Error('Format Data URL base64 tidak valid.');
  }
  const mimeMatch = parts[0].match(/:(.*?);/);
  const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
  const bstr = atob(parts[1]);
  let n = bstr.length;
  const u8arr = new Uint8Array(n);
  while (n--) {
    u8arr[n] = bstr.charCodeAt(n);
  }
  const blob = new Blob([u8arr], { type: mime });
  const file = new File([blob], fileName || `bukti_${Date.now()}.jpg`, { type: mime });
  return await uploadReceiptFile(token, folderId, file);
}

const inFlightSingleTableReads = new Map<string, Promise<any>>();

function runDedupedInFlightRead<T>(flightKey: string, factory: () => Promise<T>): Promise<T> {
  const existing = inFlightSingleTableReads.get(flightKey);
  if (existing) {
    return existing as Promise<T>;
  }
  const promise = factory().finally(() => {
    if (inFlightSingleTableReads.get(flightKey) === promise) {
      inFlightSingleTableReads.delete(flightKey);
    }
  });
  inFlightSingleTableReads.set(flightKey, promise);
  return promise;
}

// Fetch Budget Requests
export async function fetchBudgetRequests(token: string, spreadsheetId: string): Promise<BudgetRequest[]> {
  if (token === 'mock_demo_token') {
    return getMockData<BudgetRequest[]>('mock_db_pengajuan', defaultRequests);
  }
  return runDedupedInFlightRead(`Pengajuan:${spreadsheetId}:${token.slice(-12)}`, async () => {
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Pengajuan`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 401) {
      throw new Error('[HTTP 401] Request had invalid authentication credentials.');
    }
    if (!res.ok) return [];
    const data = await res.json();
    try {
      const firstRow = (data.values && data.values[0]) || [];
      if (firstRow.length > 0) {
        const hasAdminActionTime = firstRow.some((col: any) => String(col).toLowerCase().includes('adminactiontime') || String(col).toLowerCase().includes('admin action time'));
        if (!hasAdminActionTime || firstRow.length < PENGAJUAN_HEADERS.length) {
          await putSheetRowSafe(token, spreadsheetId, 'Pengajuan', 1, PENGAJUAN_HEADERS);
        }
      }
    } catch (hdrErr) {
      console.warn('Could not auto-verify Pengajuan headers:', hdrErr);
    }
    const parsedReqs = parseSheetRows<BudgetRequest>(PENGAJUAN_HEADERS, data.values, mapToBudgetRequest).filter(
      r => Boolean(r.id && r.id.trim() !== '')
    );
    seedKnownPengajuanUids(spreadsheetId, parsedReqs.map(r => r.id));
    seedSheetRowIndexFromTable(spreadsheetId, 'Pengajuan', data.values || [], 'UID', ['id', 'pengajuanuid', 'request_uid', 'requestid']);
    return parsedReqs;
  });
}

// Lightweight single-row live fetch for a specific BudgetRequest UID (0 Vercel CPU; direct Google Sheets API)
export async function fetchBudgetRequestById(
  token: string,
  spreadsheetId: string,
  uid: string
): Promise<BudgetRequest | null> {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return null;

  if (token === 'mock_demo_token') {
    const list = getMockData<BudgetRequest[]>('mock_db_pengajuan', defaultRequests);
    return list.find(r => r.id.trim().toLowerCase() === cleanUid.toLowerCase()) || null;
  }

  const fetchRowAtSheetIdx = async (sheetRowIdx: number): Promise<BudgetRequest | null> => {
    const batchUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?ranges=${encodeURIComponent('Pengajuan!1:1')}&ranges=${encodeURIComponent(`Pengajuan!${sheetRowIdx}:${sheetRowIdx}`)}`;
    const res = await fetch(batchUrl, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store'
    });

    if (res.status === 401) {
      throw new Error('[HTTP 401] Request had invalid authentication credentials.');
    }
    if (!res.ok) {
      throw new Error('Gagal membaca detail status terbaru pengajuan dari database.');
    }

    const data = await res.json();
    const valueRanges: any[] = data.valueRanges || [];
    const headerRow: any[] = valueRanges[0]?.values?.[0] || PENGAJUAN_HEADERS;
    const targetRow: any[] | undefined = valueRanges[1]?.values?.[0];

    if (!targetRow || targetRow.length === 0) return null;

    const parsed = parseSheetRows<BudgetRequest>(PENGAJUAN_HEADERS, [headerRow, targetRow], mapToBudgetRequest);
    return parsed[0] || null;
  };

  const cachedRowIdx = getCachedSheetRowIndex(spreadsheetId, 'Pengajuan', cleanUid);
  const rowIdx = cachedRowIdx !== -1
    ? cachedRowIdx
    : await findRowIndexFast(
        token,
        spreadsheetId,
        'Pengajuan',
        'UID',
        cleanUid,
        ['id', 'pengajuanuid'],
        'Gagal memeriksa status terbaru pengajuan di database.'
      );

  if (rowIdx === -1) return null;

  const firstAttempt = await fetchRowAtSheetIdx(rowIdx + 1);
  if (firstAttempt && firstAttempt.id.trim().toUpperCase() === cleanUid.toUpperCase()) {
    markSheetRowLiveVerified(spreadsheetId, 'Pengajuan', cleanUid, rowIdx);
    return firstAttempt;
  }

  // Self-heal if cached row index was stale due to external manual edits in Google Sheets
  if (cachedRowIdx !== -1) {
    clearSheetRowIndexCache(spreadsheetId, 'Pengajuan');
    const liveRowIdx = await findRowIndexFast(
      token,
      spreadsheetId,
      'Pengajuan',
      'UID',
      cleanUid,
      ['id', 'pengajuanuid'],
      'Gagal memeriksa status terbaru pengajuan di database.',
      { skipCache: true }
    );
    if (liveRowIdx === -1) return null;
    const liveAttempt = await fetchRowAtSheetIdx(liveRowIdx + 1);
    if (liveAttempt && liveAttempt.id.trim().toUpperCase() === cleanUid.toUpperCase()) {
      markSheetRowLiveVerified(spreadsheetId, 'Pengajuan', cleanUid, liveRowIdx);
      return liveAttempt;
    }
    return liveAttempt;
  }

  return firstAttempt;
}

// Fetch Usage Report Items
export async function fetchUsageItems(token: string, spreadsheetId: string): Promise<UsageReportItem[]> {
  if (token === 'mock_demo_token') {
    return getMockData<UsageReportItem[]>('mock_db_laporan', defaultUsageItems);
  }
  return runDedupedInFlightRead(`Laporan:${spreadsheetId}:${token.slice(-12)}`, async () => {
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Laporan`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 401) {
      throw new Error('[HTTP 401] Request had invalid authentication credentials.');
    }
    if (!res.ok) return [];
    const data = await res.json();
    seedLaporanHeadersFromSyncRow(spreadsheetId, data.values?.[0]);
    seedSheetRowIndexFromTable(spreadsheetId, 'Laporan', data.values || [], 'ItemUID', ['id', 'item_uid']);
    return parseSheetRows<UsageReportItem>(LAPORAN_HEADERS, data.values, mapToUsageItem).filter(
      item => Boolean(item.id && item.id.trim() !== '' && item.requestId && item.requestId.trim() !== '')
    );
  });
}

// Fetch Profiles
export async function fetchProfiles(token: string, spreadsheetId: string): Promise<UserProfile[]> {
  if (token === 'mock_demo_token') {
    return getMockData<UserProfile[]>('mock_db_users', []);
  }
  return runDedupedInFlightRead(`Users:${spreadsheetId}:${token.slice(-12)}`, async () => {
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Users`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 401) {
      throw new Error('[HTTP 401] Token Google API expired atau tidak valid.');
    }
    if (!res.ok) {
      let errTxt = '';
      try {
        const errJson = await res.json();
        errTxt = errJson.error?.message || JSON.stringify(errJson);
      } catch {
        errTxt = await res.text().catch(() => '');
      }
      throw new Error(`[Google Sheets HTTP ${res.status}] ${errTxt || res.statusText || 'Gagal membaca tabel Users'}`);
    }
    const data = await res.json();
    const parsedProfiles = parseSheetRows<UserProfile>(USERS_HEADERS, data.values, mapToUserProfile);
    if (parsedProfiles.length > 0) {
      const serverMasterVersions = getKnownServerMasterVersions(spreadsheetId);
      saveCachedVersionedUsers(spreadsheetId, Math.max(1, serverMasterVersions.users), parsedProfiles);
      seedSheetRowIndexFromTable(spreadsheetId, 'Users', data.values || [], 'Email', ['email', 'userid']);
    }
    return parsedProfiles;
  });
}

// Fetch User Activities
export async function fetchUserActivities(token: string, spreadsheetId: string): Promise<UserActivity[]> {
  if (token === 'mock_demo_token') {
    return getMockData<UserActivity[]>('mock_db_kegiatan', []);
  }
  return runDedupedInFlightRead(`Activity:${spreadsheetId}:${token.slice(-12)}`, async () => {
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Activity`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 401) {
      throw new Error('[HTTP 401] Request had invalid authentication credentials.');
    }
    if (!res.ok) return [];
    const data = await res.json();
    seedActivityHeadersVerifiedFromSyncRow(spreadsheetId, data.values?.[0]);
    seedSheetRowIndexFromTable(spreadsheetId, 'Activity', data.values || [], 'ActivityID', ['id', 'activity_id']);
    return parseSheetRows<UserActivity>(ACTIVITY_HEADERS, data.values, mapToUserActivity);
  });
}

// Fetch Reset Device Logs
export async function fetchResetDeviceLogs(token: string, spreadsheetId: string): Promise<ResetDeviceLog[]> {
  if (token === 'mock_demo_token') {
    return getMockData<ResetDeviceLog[]>('mock_db_reset_device_log', []);
  }
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/ResetDeviceLog`, {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${token}` }
  });
  if (res.status === 401) {
    throw new Error('[HTTP 401] Request had invalid authentication credentials.');
  }
  if (!res.ok) return [];
  const data = await res.json();
  return parseSheetRows<ResetDeviceLog>(RESET_DEVICE_LOG_HEADERS, data.values, mapToResetDeviceLog);
}

// Fetch Item Review Histories
export async function fetchItemReviewHistories(token: string, spreadsheetId: string): Promise<ItemReviewHistory[]> {
  if (token === 'mock_demo_token') {
    return getMockData<ItemReviewHistory[]>('mock_db_item_review_history', []);
  }
  const sheetTitle = await resolveHistorySheetTitle(token, spreadsheetId);
  const formattedRange = encodeURIComponent(formatA1SheetRange(sheetTitle));
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${formattedRange}`, {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${token}` }
  });
  if (res.status === 401) {
    throw new Error('[HTTP 401] Request had invalid authentication credentials.');
  }
  if (!res.ok) return [];
  const data = await res.json();
  return parseSheetRows<ItemReviewHistory>(ITEM_REVIEW_HISTORY_HEADERS, data.values, mapToItemReviewHistory);
}

export interface FetchAllDatabaseTablesOptions {
  /**
   * When true, clears local row index cache and notifies server usage cache invalidation.
   * Should ONLY be true on explicit hard reset / spreadsheet switch, NOT routine user Refresh.
   */
  invalidateServerCache?: boolean;
  /**
   * When true, forces /api/history to bypass server RAM & Firestore cache and re-read Google Sheets.
   * Routine Soft Refresh sets this to false so warm server cache (already patched on every write) is reused.
   */
  forceHistoryRefresh?: boolean;
  /** Include SiteID/Site tab in batchGet (default: true). */
  includeSite?: boolean;
  /** Include Activity tab in batchGet (default: true). */
  includeActivity?: boolean;
  /** Include ResetDeviceLog tab in batchGet (default: true). */
  includeResetDeviceLog?: boolean;
}

export interface AllDatabaseTables {
  requests: BudgetRequest[];
  usageItems: UsageReportItem[];
  profiles: UserProfile[];
  sites: SiteInfo[];
  activities: UserActivity[];
  resetDeviceLogs: ResetDeviceLog[];
  itemReviewHistories: ItemReviewHistory[];
  fetchedTables?: {
    site: boolean;
    activity: boolean;
    resetDeviceLog: boolean;
  };
}

/**
 * In-memory client cache for active item review histories (reduces redundant Vercel CPU execution)
 */
let clientActiveHistoriesCache: {
  data: ItemReviewHistory[];
  timestamp: number;
  spreadsheetId: string;
} | null = null;
const CLIENT_ACTIVE_HISTORIES_TTL_MS = 5 * 60 * 1000; // 5 minutes TTL

let clientAllHistoriesCache: {
  data: ItemReviewHistory[];
  timestamp: number;
  spreadsheetId?: string;
} | null = null;

let allHistoriesSeededMeta: {
  spreadsheetId: string;
  timestamp: number;
} | null = null;

let lastHistoryCacheVersionTs = 1;
let lastUsageCacheVersionTs = 1;

async function resolveClientGoogleToken(token?: string): Promise<string> {
  const clean = (token || '').trim();
  if (clean && clean !== 'mock_demo_token') return clean;
  try {
    const sa = await fetchServiceAccountToken(false);
    if (sa?.token && sa.token !== 'mock_demo_token') {
      return sa.token.trim();
    }
  } catch {}
  return '';
}

export function notifyServerHistoryCacheInvalidated(): void {
  // History reads are served directly from Browser -> Google Sheets (0 ms Vercel Fluid Active CPU).
  // No routine /api/history/invalidate call needed.
  lastHistoryCacheVersionTs = Date.now();
  allHistoriesSeededMeta = null;
}

export function notifyServerHistoryCachePatched(_payload: {
  spreadsheetId?: string;
  action: 'upsert_request' | 'delete_request' | 'append_histories';
  request?: { id: string; status?: string; userEmail?: string };
  requestId?: string;
  histories?: ItemReviewHistory[];
}): void {
  // History reads are served directly from Browser -> Google Sheets + browser memory caches.
  // Skipping routine /api/history/patch eliminates unnecessary Vercel Fluid Active CPU & Firestore gzip rewrites.
  lastHistoryCacheVersionTs = Date.now();
}

export function notifyServerUsageCacheInvalidated(): void {
  // Laporan reads are served directly from Browser -> Google Sheets + browser memory caches (0 ms Vercel CPU).
  lastUsageCacheVersionTs = Date.now();
  allUsageItemsMemoryCache.clear();
}

type ServerSyncTableKey = 'pengajuan' | 'laporan' | 'users' | 'site' | 'activity' | 'resetDeviceLog';

export function notifyServerSyncCacheInvalidated(
  spreadsheetId?: string,
  tables?: ServerSyncTableKey[]
): void {
  // Operational tables sync directly from browser -> Google Sheets (0 ms Vercel Fluid Active CPU),
  // so no server invalidation call is needed for pengajuan/laporan/activity/resetDeviceLog.
  // For Users mutations, clear the local permanent Users cache immediately (server Users cache is
  // invalidated by /api/auth/invalidate-users-cache inside saveUserProfile).
  if (tables && tables.includes('users')) {
    clearLocalMasterCaches(spreadsheetId, ['users']);
  }
}

export type MasterCacheTarget = 'site' | 'users' | 'sheetTitles';

export interface MasterCacheItemStatus {
  cached: boolean;
  source: 'ram' | 'firestore' | 'none';
  count: number;
  updatedAt: number | null;
  version: number;
  titles?: string[];
}

export interface MasterCacheStatusSummary {
  site: MasterCacheItemStatus;
  users: MasterCacheItemStatus;
  sheetTitles: MasterCacheItemStatus & { titles: string[] };
}

export interface AdminMasterCacheResponse {
  success: boolean;
  spreadsheetId: string;
  masterCache: MasterCacheStatusSummary;
  masterCacheVersions?: MasterCacheVersions;
  refreshedTargets?: MasterCacheTarget[];
  message?: string;
  error?: string;
}

const versionedSitesMemoryCache = new Map<string, { version: number; sites: SiteInfo[] }>();
const versionedUsersMemoryCache = new Map<string, { version: number; profiles: UserProfile[] }>();

function getCachedVersionedSites(spreadsheetId: string): { version: number; sites: SiteInfo[] } | null {
  if (!spreadsheetId) return null;
  const mem = versionedSitesMemoryCache.get(spreadsheetId);
  if (mem && mem.version > 0 && mem.sites.length > 0) {
    return mem;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(`op_sync_site_cache_v1_${spreadsheetId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          typeof parsed.version === 'number' &&
          parsed.version > 0 &&
          Array.isArray(parsed.sites) &&
          parsed.sites.length > 0
        ) {
          const entry = { version: parsed.version, sites: parsed.sites as SiteInfo[] };
          versionedSitesMemoryCache.set(spreadsheetId, entry);
          return entry;
        }
      }
    }
  } catch {}
  return null;
}

function saveCachedVersionedSites(spreadsheetId: string, version: number, sites: SiteInfo[]): void {
  if (!spreadsheetId || !version || !Array.isArray(sites) || sites.length === 0) return;
  const entry = { version, sites };
  versionedSitesMemoryCache.set(spreadsheetId, entry);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`op_sync_site_cache_v1_${spreadsheetId}`, JSON.stringify(entry));
      localStorage.setItem('op_app_cached_sites', JSON.stringify(sites));
    }
  } catch {}
}

function getCachedVersionedUsers(spreadsheetId: string): { version: number; profiles: UserProfile[] } | null {
  if (!spreadsheetId) return null;
  const mem = versionedUsersMemoryCache.get(spreadsheetId);
  if (mem && mem.version > 0 && mem.profiles.length > 0) {
    return mem;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(`op_sync_users_cache_v1_${spreadsheetId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          typeof parsed.version === 'number' &&
          parsed.version > 0 &&
          Array.isArray(parsed.profiles) &&
          parsed.profiles.length > 0
        ) {
          const entry = { version: parsed.version, profiles: parsed.profiles as UserProfile[] };
          versionedUsersMemoryCache.set(spreadsheetId, entry);
          return entry;
        }
      }
    }
  } catch {}
  return null;
}

function saveCachedVersionedUsers(spreadsheetId: string, version: number, profiles: UserProfile[]): void {
  if (!spreadsheetId || !version || !Array.isArray(profiles) || profiles.length === 0) return;
  // Strip password before storing in browser localStorage
  const safeProfiles: UserProfile[] = profiles.map((p) => ({ ...p, password: '' }));
  const entry = { version, profiles: safeProfiles };
  versionedUsersMemoryCache.set(spreadsheetId, entry);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`op_sync_users_cache_v1_${spreadsheetId}`, JSON.stringify(entry));
    }
  } catch {}
}

export function clearLocalMasterCaches(spreadsheetId?: string, targets?: MasterCacheTarget[]): void {
  const clearAll = !targets || targets.length === 0;
  const clearSite = clearAll || targets.includes('site');
  const clearUsers = clearAll || targets.includes('users');
  const clearTitles = clearAll || targets.includes('sheetTitles');

  if (clearSite) {
    if (spreadsheetId) {
      versionedSitesMemoryCache.delete(spreadsheetId);
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(`op_sync_site_cache_v1_${spreadsheetId}`);
        }
      } catch {}
    } else {
      versionedSitesMemoryCache.clear();
    }
  }
  if (clearUsers) {
    if (spreadsheetId) {
      versionedUsersMemoryCache.delete(spreadsheetId);
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(`op_sync_users_cache_v1_${spreadsheetId}`);
        }
      } catch {}
    } else {
      versionedUsersMemoryCache.clear();
    }
  }
  if (clearTitles) {
    if (spreadsheetId) {
      invalidateSpreadsheetSheetTitlesCache(spreadsheetId);
    } else {
      sheetTitlesMemoryCache.clear();
    }
  }
}

export async function fetchAdminMasterCacheStatus(
  spreadsheetId?: string
): Promise<AdminMasterCacheResponse> {
  const sessionToken = getStoredSessionToken();
  if (!sessionToken || sessionToken === 'mock_demo_token') {
    throw new Error('Sesi Administrator tidak ditemukan. Silakan login ulang.');
  }
  const params = new URLSearchParams();
  if (spreadsheetId && spreadsheetId.trim()) {
    params.set('spreadsheetId', spreadsheetId.trim());
  }
  const qs = params.toString();
  const res = await originalFetch(`/api/sync/admin/master-cache-status${qs ? `?${qs}` : ''}`, {
    method: 'GET',
    cache: 'no-store',
    headers: { Authorization: `Bearer ${sessionToken}` }
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || `Gagal memuat status cache master (HTTP ${res.status}).`);
  }
  return json as AdminMasterCacheResponse;
}

export async function refreshAdminMasterCache(
  targets?: MasterCacheTarget[],
  spreadsheetId?: string
): Promise<AdminMasterCacheResponse> {
  const sessionToken = getStoredSessionToken();
  if (!sessionToken || sessionToken === 'mock_demo_token') {
    throw new Error('Sesi Administrator tidak ditemukan. Silakan login ulang.');
  }
  const res = await originalFetch('/api/sync/admin/refresh-master', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sessionToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      spreadsheetId: spreadsheetId?.trim() || undefined,
      targets: Array.isArray(targets) && targets.length > 0 ? targets : undefined
    })
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || `Gagal menyegarkan cache master (HTTP ${res.status}).`);
  }
  const resolvedSid = json.spreadsheetId || spreadsheetId || SPREADSHEET_ID;
  if (json.masterCacheVersions && typeof json.masterCacheVersions === 'object') {
    saveKnownServerMasterVersions(resolvedSid, json.masterCacheVersions);
  }
  clearLocalMasterCaches(resolvedSid, targets);
  if (Array.isArray(json.masterCache?.sheetTitles?.titles) && json.masterCache.sheetTitles.titles.length > 0) {
    cacheSpreadsheetSheetTitles(resolvedSid, json.masterCache.sheetTitles.titles);
  }
  return json as AdminMasterCacheResponse;
}

export async function notifyServerUsageCachePatched(
  _payload: {
    spreadsheetId?: string;
    action: 'upsert' | 'batch_upsert' | 'delete';
    item?: UsageReportItem;
    items?: UsageReportItem[];
    itemId?: string;
    updatedRange?: string;
    rowNumber?: number;
  },
  _awaitShort = false
): Promise<void> {
  // Laporan reads are served directly from Browser -> Google Sheets + browser memory caches.
  // Skipping routine /api/laporan/patch eliminates unnecessary Vercel Fluid Active CPU & Firestore gzip rewrites.
  lastUsageCacheVersionTs = Date.now();
}

export function invalidateClientActiveHistoriesCache(): void {
  clientActiveHistoriesCache = null;
  clientAllHistoriesCache = null;
  allHistoriesSeededMeta = null;
  uidReviewHistoriesMemoryCache.clear();
  lastHistoryCacheVersionTs = Date.now();
}

export function patchClientHistoriesOnRequestChange(
  action: 'upsert' | 'delete',
  requestId: string,
  status?: string
): void {
  const uidUpper = String(requestId || '').trim().toUpperCase();
  if (!uidUpper) return;
  lastHistoryCacheVersionTs = Date.now();

  if (action === 'delete') {
    const matchesReq = (h: ItemReviewHistory) =>
      String(h.requestUid || '').trim().toUpperCase() === uidUpper ||
      String(h.itemUid || '').trim().toUpperCase() === uidUpper;

    if (clientActiveHistoriesCache) {
      clientActiveHistoriesCache = {
        ...clientActiveHistoriesCache,
        data: clientActiveHistoriesCache.data.filter(h => !matchesReq(h)),
        timestamp: Date.now()
      };
    }
    if (clientAllHistoriesCache) {
      clientAllHistoriesCache = {
        ...clientAllHistoriesCache,
        data: clientAllHistoriesCache.data.filter(h => !matchesReq(h)),
        timestamp: Date.now()
      };
    }
    uidReviewHistoriesMemoryCache.delete(uidUpper);
    return;
  }

  // upsert: remove from active cache when closed so active cache reflects live status without full re-fetch
  if (status && String(status).trim().toUpperCase() === 'CLOSED' && clientActiveHistoriesCache) {
    clientActiveHistoriesCache = {
      ...clientActiveHistoriesCache,
      data: clientActiveHistoriesCache.data.filter(
        h => String(h.requestUid || '').trim().toUpperCase() !== uidUpper
      ),
      timestamp: Date.now()
    };
  }
}

export function patchClientHistoriesOnAppend(logs: ItemReviewHistory[]): void {
  if (!Array.isArray(logs) || logs.length === 0) return;
  lastHistoryCacheVersionTs = Date.now();
  const now = Date.now();

  const mergeIntoList = (existing: ItemReviewHistory[], incoming: ItemReviewHistory[]): ItemReviewHistory[] => {
    const next = [...existing];
    for (const log of incoming) {
      const logIdUpper = String(log.id || '').trim().toUpperCase();
      const idx = logIdUpper ? next.findIndex(r => String(r.id || '').trim().toUpperCase() === logIdUpper) : -1;
      if (idx !== -1) {
        next[idx] = log;
      } else {
        next.unshift(log);
      }
    }
    return next;
  };

  if (clientActiveHistoriesCache) {
    clientActiveHistoriesCache = {
      ...clientActiveHistoriesCache,
      data: mergeIntoList(clientActiveHistoriesCache.data, logs),
      timestamp: now
    };
  }

  if (clientAllHistoriesCache) {
    clientAllHistoriesCache = {
      ...clientAllHistoriesCache,
      data: mergeIntoList(clientAllHistoriesCache.data, logs),
      timestamp: now
    };
  }

  for (const log of logs) {
    const rUid = String(log.requestUid || '').trim().toUpperCase();
    const iUid = String(log.itemUid || '').trim().toUpperCase();
    if (rUid && uidReviewHistoriesMemoryCache.has(rUid)) {
      const entry = uidReviewHistoriesMemoryCache.get(rUid)!;
      uidReviewHistoriesMemoryCache.set(rUid, {
        data: mergeIntoList(entry.data, [log]),
        timestamp: now
      });
    }
    if (iUid && iUid !== rUid && uidReviewHistoriesMemoryCache.has(iUid)) {
      const entry = uidReviewHistoriesMemoryCache.get(iUid)!;
      uidReviewHistoriesMemoryCache.set(iUid, {
        data: mergeIntoList(entry.data, [log]),
        timestamp: now
      });
    }
  }
}

/**
 * Seeds all client-side ItemReviewHistory caches (all, active, and per-UID map) from rows
 * fetched directly via Google Sheets batchGet (0 ms Vercel Fluid Active CPU, +0 Google API requests).
 */
export function seedClientHistoryCachesFromRows(
  spreadsheetId: string,
  allHistories: ItemReviewHistory[],
  requests?: BudgetRequest[]
): ItemReviewHistory[] {
  const sid = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();
  const now = Date.now();
  const list = Array.isArray(allHistories) ? allHistories : [];

  const closedUidSet = new Set<string>();
  if (Array.isArray(requests)) {
    for (const r of requests) {
      if (r && r.status === RequestStatus.CLOSED && r.id) {
        closedUidSet.add(r.id.trim().toUpperCase());
      }
    }
  }

  const active: ItemReviewHistory[] = [];
  const byUid = new Map<string, ItemReviewHistory[]>();

  for (const record of list) {
    const rUid = String(record?.requestUid || '').trim().toUpperCase();
    const iUid = String(record?.itemUid || '').trim().toUpperCase();
    if (rUid) {
      const bucket = byUid.get(rUid);
      if (bucket) bucket.push(record);
      else byUid.set(rUid, [record]);
    }
    if (iUid && iUid !== rUid) {
      const bucket = byUid.get(iUid);
      if (bucket) bucket.push(record);
      else byUid.set(iUid, [record]);
    }
    if (!rUid || !closedUidSet.has(rUid)) {
      active.push(record);
    }
  }

  clientAllHistoriesCache = { data: list, timestamp: now, spreadsheetId: sid };
  clientActiveHistoriesCache = { data: active, timestamp: now, spreadsheetId: sid };
  allHistoriesSeededMeta = { spreadsheetId: sid, timestamp: now };

  uidReviewHistoriesMemoryCache.clear();
  for (const [uidKey, records] of byUid.entries()) {
    uidReviewHistoriesMemoryCache.set(uidKey, { data: records, timestamp: now });
  }

  return active;
}

/**
 * Fetches full ItemReviewHistory records (active + closed) on-demand for Admin SLA Analytics.
 * Serves from browser memory cache first (seeded by sync), then queries Google Sheets directly
 * (0 ms Vercel Fluid Active CPU), falling back to /api/history?all=true only if no Google token exists.
 */
export async function fetchAllItemReviewHistories(
  forceRefresh = false,
  spreadsheetId?: string
): Promise<ItemReviewHistory[]> {
  const sid = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();
  const now = Date.now();
  if (
    !forceRefresh &&
    clientAllHistoriesCache &&
    (!clientAllHistoriesCache.spreadsheetId || clientAllHistoriesCache.spreadsheetId === sid) &&
    now - clientAllHistoriesCache.timestamp < CLIENT_ACTIVE_HISTORIES_TTL_MS
  ) {
    return clientAllHistoriesCache.data;
  }

  // Prefer direct Browser -> Google Sheets read (0 ms Vercel CPU)
  const googleToken = await resolveClientGoogleToken();
  if (googleToken && sid) {
    try {
      const directData = await fetchItemReviewHistories(googleToken, sid);
      seedClientHistoryCachesFromRows(sid, directData);
      return directData;
    } catch (directErr) {
      console.warn('[fetchAllItemReviewHistories] Direct Sheets read failed, falling back to /api/history:', directErr);
    }
  }

  const sessionToken = getStoredSessionToken();
  if (!sessionToken || sessionToken === 'mock_demo_token') return [];

  try {
    const url = `/api/history?all=true&spreadsheetId=${encodeURIComponent(sid)}&_v=${lastHistoryCacheVersionTs}${forceRefresh ? '&forceRefresh=true' : ''}`;
    const res = await fetch(url, {
      ...(forceRefresh ? { cache: 'no-store' as RequestCache } : {}),
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        ...(forceRefresh ? { 'Cache-Control': 'no-cache' } : {})
      }
    });
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        const records = json.data as ItemReviewHistory[];
        seedClientHistoryCachesFromRows(sid, records);
        return records;
      }
    }
  } catch (err) {
    console.warn('[fetchAllItemReviewHistories] /api/history?all=true failed:', err);
  }

  return clientAllHistoriesCache?.data || [];
}

/**
 * In-memory client cache for specific UID review histories
 */
const uidReviewHistoriesMemoryCache = new Map<string, { data: ItemReviewHistory[]; timestamp: number }>();
const UID_HISTORY_TTL_MS = 5 * 60 * 1000; // 5 minutes TTL

export function invalidateUidReviewHistoryCache(uid?: string): void {
  lastHistoryCacheVersionTs = Date.now();
  allHistoriesSeededMeta = null;
  if (uid) {
    uidReviewHistoriesMemoryCache.delete(uid.toUpperCase().trim());
  } else {
    uidReviewHistoriesMemoryCache.clear();
  }
}

/**
 * Fetches active item review histories directly from browser memory cache (seeded by batchGet sync)
 * or direct Google Sheets read (0 ms Vercel Fluid Active CPU), with /api/history fallback only if needed.
 */
export async function fetchActiveItemReviewHistories(
  token: string,
  spreadsheetId: string,
  forceRefresh = false
): Promise<ItemReviewHistory[]> {
  if (token === 'mock_demo_token') {
    return getMockData<ItemReviewHistory[]>('mock_db_item_review_history', []);
  }

  const sid = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();
  const now = Date.now();
  if (
    !forceRefresh &&
    clientActiveHistoriesCache &&
    clientActiveHistoriesCache.spreadsheetId === sid &&
    now - clientActiveHistoriesCache.timestamp < CLIENT_ACTIVE_HISTORIES_TTL_MS
  ) {
    return clientActiveHistoriesCache.data;
  }

  // Prefer direct Browser -> Google Sheets read (0 ms Vercel CPU)
  const effectiveToken = await resolveClientGoogleToken(token);
  if (effectiveToken && sid) {
    try {
      const directData = await fetchItemReviewHistories(effectiveToken, sid);
      return seedClientHistoryCachesFromRows(sid, directData);
    } catch (directErr) {
      console.warn('[fetchActiveItemReviewHistories] Direct Sheets read failed, falling back to /api/history:', directErr);
    }
  }

  const sessionToken = getStoredSessionToken();
  const authToken = sessionToken || token;

  try {
    const url = `/api/history?activeOnly=true&spreadsheetId=${encodeURIComponent(sid)}&_v=${lastHistoryCacheVersionTs}${forceRefresh ? '&forceRefresh=true' : ''}`;
    const res = await fetch(url, {
      ...(forceRefresh ? { cache: 'no-store' as RequestCache } : {}),
      headers: {
        Authorization: `Bearer ${authToken}`,
        ...(forceRefresh ? { 'Cache-Control': 'no-cache' } : {})
      }
    });
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        const records = json.data as ItemReviewHistory[];
        clientActiveHistoriesCache = {
          data: records,
          timestamp: Date.now(),
          spreadsheetId: sid
        };
        return records;
      }
    }
  } catch (err) {
    console.warn('[fetchActiveItemReviewHistories] /api/history fallback failed:', err);
  }

  return clientActiveHistoriesCache?.data || [];
}

/**
 * Fetches review history on-demand for a specific UID (active or closed).
 * Serves instantaneously from browser memory cache (seeded by batchGet sync = 0 ms Vercel CPU, 0 API requests),
 * and refreshes directly from Google Sheets if cold or forceRefresh is requested.
 */
export async function fetchHistoryForUid(
  token: string,
  spreadsheetId: string,
  uid: string,
  forceRefresh = false
): Promise<ItemReviewHistory[]> {
  if (!uid) return [];
  const cleanUid = uid.toUpperCase().trim();
  const sid = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();

  if (token === 'mock_demo_token') {
    const all = getMockData<ItemReviewHistory[]>('mock_db_item_review_history', []);
    return all.filter(h => h.requestUid === cleanUid || h.itemUid === cleanUid);
  }

  const now = Date.now();
  if (!forceRefresh) {
    const cached = uidReviewHistoriesMemoryCache.get(cleanUid);
    if (cached && now - cached.timestamp < UID_HISTORY_TTL_MS) {
      return cached.data;
    }
    // If full ItemReviewHistory table was freshly synced for this sheet, absence in map means 0 rows for this UID
    if (
      allHistoriesSeededMeta &&
      allHistoriesSeededMeta.spreadsheetId === sid &&
      now - allHistoriesSeededMeta.timestamp < UID_HISTORY_TTL_MS
    ) {
      return [];
    }
  }

  // Prefer direct Browser -> Google Sheets read (0 ms Vercel CPU)
  const effectiveToken = await resolveClientGoogleToken(token);
  if (effectiveToken && sid) {
    try {
      const directAll = await fetchItemReviewHistories(effectiveToken, sid);
      seedClientHistoryCachesFromRows(sid, directAll);
      return uidReviewHistoriesMemoryCache.get(cleanUid)?.data || [];
    } catch (directErr) {
      console.warn(`[fetchHistoryForUid] Direct Sheets read failed for ${cleanUid}, falling back to /api/history:`, directErr);
    }
  }

  const sessionToken = getStoredSessionToken();
  const authToken = sessionToken || token;

  try {
    const url = `/api/history?uid=${encodeURIComponent(cleanUid)}&spreadsheetId=${encodeURIComponent(sid)}&_v=${lastHistoryCacheVersionTs}${forceRefresh ? '&forceRefresh=true' : ''}`;
    const res = await fetch(url, {
      ...(forceRefresh ? { cache: 'no-store' as RequestCache } : {}),
      headers: {
        Authorization: `Bearer ${authToken}`,
        ...(forceRefresh ? { 'Cache-Control': 'no-cache' } : {})
      }
    });
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        const records = json.data as ItemReviewHistory[];
        uidReviewHistoriesMemoryCache.set(cleanUid, {
          data: records,
          timestamp: Date.now()
        });
        return records;
      }
    }
  } catch (err) {
    console.warn(`[fetchHistoryForUid] /api/history?uid=${cleanUid} fallback failed:`, err);
  }

  return [];
}

/**
 * In-memory client caches for Laporan (UsageReportItem) — seeded directly from batchGet sync
 * so UID lookups, BBM plate lookups, and BBM/Non-BBM lists cost 0 ms Vercel CPU & 0 extra API calls.
 */
const closedUsageItemsMemoryCache = new Map<string, UsageReportItem[]>();
const ALL_USAGE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes TTL
const allUsageItemsMemoryCache = new Map<
  string,
  { data: UsageReportItem[]; byUid: Map<string, UsageReportItem[]>; timestamp: number }
>();

export function getCachedClosedUsageItems(uid: string): UsageReportItem[] | undefined {
  if (!uid) return undefined;
  return closedUsageItemsMemoryCache.get(uid.toUpperCase().trim());
}

export function getAllCachedClosedUsageItems(): UsageReportItem[] {
  const result: UsageReportItem[] = [];
  for (const list of closedUsageItemsMemoryCache.values()) {
    if (Array.isArray(list) && list.length > 0) {
      result.push(...list);
    }
  }
  return result;
}

const ALL_BBM_CACHE_TTL_MS = 5 * 60 * 1000;
const allBbmUsageMemoryCache = new Map<string, { data: UsageReportItem[]; timestamp: number }>();
const allBbmUsageInFlight = new Map<string, Promise<UsageReportItem[]>>();

const allNonBbmUsageMemoryCache = new Map<string, { data: UsageReportItem[]; timestamp: number }>();
const allNonBbmUsageInFlight = new Map<string, Promise<UsageReportItem[]>>();
const ALL_NON_BBM_CACHE_TTL_MS = 5 * 60 * 1000;

export function seedAllBbmUsageCacheFromItems(
  spreadsheetId: string = SPREADSHEET_ID,
  rawUsageItems: UsageReportItem[]
): void {
  if (!Array.isArray(rawUsageItems)) return;
  const key = (spreadsheetId || SPREADSHEET_ID).trim();
  const dedupedBbm = new Map<string, UsageReportItem>();
  for (const item of rawUsageItems) {
    if (item?.isBBM === true && item.id && item.id.trim()) {
      dedupedBbm.set(item.id.trim().toUpperCase(), item);
    }
  }
  allBbmUsageMemoryCache.set(key, {
    data: Array.from(dedupedBbm.values()),
    timestamp: Date.now()
  });
}

export function seedAllNonBbmUsageCacheFromItems(
  spreadsheetId: string = SPREADSHEET_ID,
  rawUsageItems: UsageReportItem[]
): void {
  if (!Array.isArray(rawUsageItems)) return;
  const key = (spreadsheetId || SPREADSHEET_ID).trim();
  const dedupedNonBbm = new Map<string, UsageReportItem>();
  for (const item of rawUsageItems) {
    if (item?.isBBM !== true && item.id && item.id.trim()) {
      dedupedNonBbm.set(item.id.trim().toUpperCase(), item);
    }
  }
  allNonBbmUsageMemoryCache.set(key, {
    data: Array.from(dedupedNonBbm.values()),
    timestamp: Date.now()
  });
}

export function seedAllUsageSnapshotCacheFromItems(
  spreadsheetId: string = SPREADSHEET_ID,
  rawUsageItems: UsageReportItem[]
): void {
  if (!Array.isArray(rawUsageItems)) return;
  const key = (spreadsheetId || SPREADSHEET_ID).trim();
  const byUid = new Map<string, UsageReportItem[]>();
  const validItems: UsageReportItem[] = [];
  for (const item of rawUsageItems) {
    if (!item || !item.id || !item.id.trim() || !item.requestId || !item.requestId.trim()) continue;
    validItems.push(item);
    const uidUpper = item.requestId.trim().toUpperCase();
    const bucket = byUid.get(uidUpper);
    if (bucket) bucket.push(item);
    else byUid.set(uidUpper, [item]);
  }
  allUsageItemsMemoryCache.set(key, {
    data: validItems,
    byUid,
    timestamp: Date.now()
  });
  seedAllBbmUsageCacheFromItems(key, validItems);
  seedAllNonBbmUsageCacheFromItems(key, validItems);
}

async function fetchUsageItemsDirectAndSeed(
  spreadsheetId: string,
  token?: string
): Promise<UsageReportItem[] | null> {
  const sid = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();
  const effectiveToken = await resolveClientGoogleToken(token);
  if (!effectiveToken || !sid) return null;

  return runDedupedInFlightRead(`DirectLaporan:${sid}`, async () => {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${sid}/values/Laporan`;
    const res = await fetch(url, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${effectiveToken}` }
    });
    if (res.status === 401) {
      throw new Error('[HTTP 401] Request had invalid authentication credentials.');
    }
    if (!res.ok) {
      throw new Error(`Direct Sheets Laporan read failed [HTTP ${res.status}]`);
    }
    const data = await res.json();
    const rows: any[][] = data.values || [];
    seedLaporanHeadersFromSyncRow(sid, rows[0]);
    seedSheetRowIndexFromTable(sid, 'Laporan', rows, 'ItemUID', ['id', 'item_uid']);
    const items = parseSheetRows<UsageReportItem>(LAPORAN_HEADERS, rows, mapToUsageItem).filter(
      item => Boolean(item.id && item.id.trim() !== '' && item.requestId && item.requestId.trim() !== '')
    );
    seedAllUsageSnapshotCacheFromItems(sid, items);
    return items;
  });
}

export function getCachedAllBbmUsageItems(
  spreadsheetId: string = SPREADSHEET_ID
): UsageReportItem[] | null {
  const key = (spreadsheetId || SPREADSHEET_ID).trim();
  const entry = allBbmUsageMemoryCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > ALL_BBM_CACHE_TTL_MS) {
    return null;
  }
  return entry.data;
}

export async function fetchBbmUsageItemsByPlate(
  platNomor: string,
  isGenset?: boolean,
  spreadsheetId: string = SPREADSHEET_ID
): Promise<UsageReportItem[]> {
  const cleanPlat = String(platNomor || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cleanPlat) return [];

  const sessionToken = getStoredSessionToken();
  if (sessionToken === 'mock_demo_token') {
    return [];
  }

  const cacheKey = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();
  const filterByPlate = (items: UsageReportItem[]) =>
    items.filter(item => {
      if (!item.isBBM) return false;
      const itemPlat = String(item.platNomorKendaraan || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (itemPlat !== cleanPlat) return false;
      if (typeof isGenset === 'boolean') {
        return Boolean(item.isGenset) === isGenset;
      }
      return true;
    });

  // 1. Instant browser memory cache hit (0 ms Vercel CPU, 0 Google API requests)
  const cachedBbm = getCachedAllBbmUsageItems(cacheKey);
  if (cachedBbm) {
    return filterByPlate(cachedBbm);
  }

  // 2. Direct Browser -> Google Sheets read (0 ms Vercel CPU)
  try {
    const directAll = await fetchUsageItemsDirectAndSeed(cacheKey);
    if (directAll) {
      return filterByPlate(directAll);
    }
  } catch (err) {
    console.warn(`[fetchBbmUsageItemsByPlate] Direct Sheets read failed for ${cleanPlat}, falling back to /api/laporan:`, err);
  }

  // 3. Fallback to backend /api/laporan only if direct token is unavailable
  if (!sessionToken) return [];
  try {
    const isGensetQuery = typeof isGenset === 'boolean' ? `&isGenset=${isGenset ? 'true' : 'false'}` : '';
    const res = await fetch(
      `/api/laporan?plat=${encodeURIComponent(cleanPlat)}${isGensetQuery}&spreadsheetId=${encodeURIComponent(cacheKey)}&_v=${lastUsageCacheVersionTs}`,
      {
        headers: { Authorization: `Bearer ${sessionToken}` }
      }
    );
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        return json.data as UsageReportItem[];
      }
    }
  } catch (err) {
    console.warn(`[fetchBbmUsageItemsByPlate] /api/laporan?plat=${cleanPlat} fallback failed:`, err);
  }

  return [];
}

export async function fetchAllNonGensetBbmUsageItems(
  spreadsheetId: string = SPREADSHEET_ID,
  forceRefresh: boolean = false
): Promise<UsageReportItem[]> {
  const sessionToken = getStoredSessionToken();
  if (sessionToken === 'mock_demo_token') {
    return [];
  }

  const cacheKey = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();

  // 1. Instant browser memory cache hit (0 ms Vercel CPU, 0 Google API requests)
  if (!forceRefresh) {
    const cachedBbm = getCachedAllBbmUsageItems(cacheKey);
    if (cachedBbm) {
      return cachedBbm.filter(item => item.isBBM === true && item.isGenset !== true);
    }
  }

  // 2. Direct Browser -> Google Sheets read (0 ms Vercel CPU)
  try {
    const directAll = await fetchUsageItemsDirectAndSeed(cacheKey);
    if (directAll) {
      return directAll.filter(item => item.isBBM === true && item.isGenset !== true);
    }
  } catch (err) {
    console.warn('[fetchAllNonGensetBbmUsageItems] Direct Sheets read failed, falling back to /api/laporan:', err);
  }

  // 3. Fallback to backend /api/laporan only if direct token is unavailable
  if (!sessionToken) return [];
  try {
    const refreshParam = forceRefresh ? '&forceRefresh=true' : '';
    const res = await fetch(
      `/api/laporan?allBbm=true&excludeGenset=true&spreadsheetId=${encodeURIComponent(cacheKey)}&_v=${lastUsageCacheVersionTs}${refreshParam}`,
      {
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          ...(forceRefresh ? { 'Cache-Control': 'no-cache' } : {})
        }
      }
    );
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        return json.data as UsageReportItem[];
      }
    }
  } catch (err) {
    console.warn('[fetchAllNonGensetBbmUsageItems] /api/laporan?allBbm=true fallback failed:', err);
  }

  return [];
}

export async function fetchAllBbmUsageItems(
  spreadsheetId: string = SPREADSHEET_ID,
  forceRefresh: boolean = false
): Promise<UsageReportItem[]> {
  const sessionToken = getStoredSessionToken();
  if (sessionToken === 'mock_demo_token') {
    return [];
  }

  const cacheKey = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();
  if (!forceRefresh) {
    const cached = getCachedAllBbmUsageItems(cacheKey);
    if (cached) {
      return cached;
    }
    const existingPromise = allBbmUsageInFlight.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }
  }

  if (forceRefresh) {
    allBbmUsageMemoryCache.delete(cacheKey);
  }

  const requestPromise = (async (): Promise<UsageReportItem[]> => {
    // 1. Prefer direct Browser -> Google Sheets read (0 ms Vercel Fluid Active CPU)
    try {
      const directAll = await fetchUsageItemsDirectAndSeed(cacheKey);
      if (directAll) {
        return allBbmUsageMemoryCache.get(cacheKey)?.data || directAll.filter(i => i.isBBM === true);
      }
    } catch (directErr) {
      console.warn('[fetchAllBbmUsageItems] Direct Sheets read failed, falling back to /api/laporan:', directErr);
      if (forceRefresh && !sessionToken) {
        throw directErr;
      }
    }

    // 2. Fallback to backend /api/laporan only if direct token is unavailable or failed
    if (!sessionToken) {
      return allBbmUsageMemoryCache.get(cacheKey)?.data || [];
    }
    try {
      const refreshParam = forceRefresh ? `&forceRefresh=true&_t=${Date.now()}` : `&_v=${lastUsageCacheVersionTs}`;
      const res = await fetch(
        `/api/laporan?allBbm=true&spreadsheetId=${encodeURIComponent(cacheKey)}${refreshParam}`,
        {
          cache: forceRefresh ? 'no-store' : 'default',
          headers: {
            Authorization: `Bearer ${sessionToken}`,
            ...(forceRefresh ? { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } : {})
          }
        }
      );
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.data)) {
          const items = json.data as UsageReportItem[];
          allBbmUsageMemoryCache.set(cacheKey, { data: items, timestamp: Date.now() });
          return items;
        }
        if (forceRefresh) {
          throw new Error(json.error || 'Respons server tidak valid saat menyinkronkan data BBM.');
        }
      } else if (forceRefresh) {
        let errDetail = `HTTP ${res.status}`;
        try {
          const errJson = await res.json();
          if (errJson?.error) errDetail = errJson.error;
        } catch {}
        throw new Error(`Gagal menyinkronkan tabel Laporan (${errDetail}).`);
      }
    } catch (err) {
      console.warn('[fetchAllBbmUsageItems] /api/laporan?allBbm=true fallback failed:', err);
      if (forceRefresh) {
        throw err;
      }
    }

    return allBbmUsageMemoryCache.get(cacheKey)?.data || [];
  })();

  allBbmUsageInFlight.set(cacheKey, requestPromise);
  try {
    return await requestPromise;
  } finally {
    if (allBbmUsageInFlight.get(cacheKey) === requestPromise) {
      allBbmUsageInFlight.delete(cacheKey);
    }
  }
}

export function invalidateClosedUsageItemsCache(uid?: string): void {
  lastUsageCacheVersionTs = Date.now();
  if (uid) {
    closedUsageItemsMemoryCache.delete(uid.toUpperCase().trim());
    allUsageItemsMemoryCache.clear();
  } else {
    closedUsageItemsMemoryCache.clear();
    allUsageItemsMemoryCache.clear();
    allBbmUsageMemoryCache.clear();
    allNonBbmUsageMemoryCache.clear();
  }
}

export function updateCachedBbmUsageItemInPlace(
  itemId: string,
  updates: { bbmVerified?: string; noTransaksiBBM?: string }
): void {
  const cleanId = (itemId || '').trim().toUpperCase();
  if (!cleanId) return;

  const patchItem = (item: UsageReportItem): UsageReportItem => ({
    ...item,
    ...(updates.bbmVerified !== undefined ? { bbmVerified: updates.bbmVerified } : {}),
    ...(updates.noTransaksiBBM !== undefined && updates.noTransaksiBBM !== ''
      ? { noTransaksiBBM: updates.noTransaksiBBM }
      : {})
  });

  for (const [, entry] of allBbmUsageMemoryCache.entries()) {
    if (!Array.isArray(entry.data)) continue;
    for (let i = 0; i < entry.data.length; i++) {
      if ((entry.data[i].id || '').trim().toUpperCase() === cleanId) {
        entry.data[i] = patchItem(entry.data[i]);
      }
    }
  }

  for (const [, items] of closedUsageItemsMemoryCache.entries()) {
    if (!Array.isArray(items)) continue;
    for (let i = 0; i < items.length; i++) {
      if ((items[i].id || '').trim().toUpperCase() === cleanId) {
        items[i] = patchItem(items[i]);
      }
    }
  }

  for (const [, snapshot] of allUsageItemsMemoryCache.entries()) {
    for (let i = 0; i < snapshot.data.length; i++) {
      if ((snapshot.data[i].id || '').trim().toUpperCase() === cleanId) {
        snapshot.data[i] = patchItem(snapshot.data[i]);
      }
    }
    for (const [, uidList] of snapshot.byUid.entries()) {
      for (let i = 0; i < uidList.length; i++) {
        if ((uidList[i].id || '').trim().toUpperCase() === cleanId) {
          uidList[i] = patchItem(uidList[i]);
        }
      }
    }
  }
}

export async function fetchAllNonBbmUsageItems(
  spreadsheetId: string = SPREADSHEET_ID,
  forceRefresh: boolean = false
): Promise<UsageReportItem[]> {
  const sessionToken = getStoredSessionToken();
  if (sessionToken === 'mock_demo_token') {
    return [];
  }

  const cacheKey = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();
  if (!forceRefresh) {
    const entry = allNonBbmUsageMemoryCache.get(cacheKey);
    if (entry && Date.now() - entry.timestamp < ALL_NON_BBM_CACHE_TTL_MS) {
      return entry.data;
    }
    const existingPromise = allNonBbmUsageInFlight.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }
  }

  if (forceRefresh) {
    allNonBbmUsageMemoryCache.delete(cacheKey);
  }

  const requestPromise = (async (): Promise<UsageReportItem[]> => {
    // 1. Prefer direct Browser -> Google Sheets read (0 ms Vercel Fluid Active CPU)
    try {
      const directAll = await fetchUsageItemsDirectAndSeed(cacheKey);
      if (directAll) {
        return allNonBbmUsageMemoryCache.get(cacheKey)?.data || directAll.filter(i => i.isBBM !== true);
      }
    } catch (directErr) {
      console.warn('[fetchAllNonBbmUsageItems] Direct Sheets read failed, falling back to /api/laporan:', directErr);
    }

    // 2. Fallback to backend /api/laporan only if direct token is unavailable
    if (!sessionToken) {
      return allNonBbmUsageMemoryCache.get(cacheKey)?.data || [];
    }
    try {
      const refreshParam = forceRefresh ? `&forceRefresh=true&_t=${Date.now()}` : `&_v=${lastUsageCacheVersionTs}`;
      const res = await fetch(
        `/api/laporan?allNonBbm=true&spreadsheetId=${encodeURIComponent(cacheKey)}${refreshParam}`,
        {
          cache: forceRefresh ? 'no-store' : 'default',
          headers: {
            Authorization: `Bearer ${sessionToken}`,
            ...(forceRefresh ? { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } : {})
          }
        }
      );
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.data)) {
          const items = json.data as UsageReportItem[];
          allNonBbmUsageMemoryCache.set(cacheKey, { data: items, timestamp: Date.now() });
          return items;
        }
      }
    } catch (err) {
      console.warn('[fetchAllNonBbmUsageItems] /api/laporan?allNonBbm=true fallback failed:', err);
    }

    return allNonBbmUsageMemoryCache.get(cacheKey)?.data || [];
  })();

  allNonBbmUsageInFlight.set(cacheKey, requestPromise);
  try {
    return await requestPromise;
  } finally {
    if (allNonBbmUsageInFlight.get(cacheKey) === requestPromise) {
      allNonBbmUsageInFlight.delete(cacheKey);
    }
  }
}

function mergeCachedUsageItem(
  existing: UsageReportItem,
  incoming: UsageReportItem,
  preserveAiWhenEmpty: boolean
): UsageReportItem {
  if (!preserveAiWhenEmpty) {
    return { ...existing, ...incoming };
  }
  return {
    ...existing,
    ...incoming,
    bbmVerified: incoming.bbmVerified || existing.bbmVerified || '',
    noTransaksiBBM: incoming.noTransaksiBBM || existing.noTransaksiBBM || '',
    nonBbmVerified: incoming.nonBbmVerified || existing.nonBbmVerified || '',
    nonBbmDetail: incoming.nonBbmDetail || existing.nonBbmDetail || ''
  };
}

export function patchClientUsageCachesOnUpsert(
  items: UsageReportItem[],
  options?: { preserveAiWhenEmpty?: boolean }
): void {
  if (!Array.isArray(items) || items.length === 0) return;
  const preserveAiWhenEmpty = Boolean(options?.preserveAiWhenEmpty);
  lastUsageCacheVersionTs = Date.now();
  const now = Date.now();

  for (const item of items) {
    const cleanId = String(item.id || '').trim().toUpperCase();
    const cleanReqId = String(item.requestId || '').trim().toUpperCase();
    if (!cleanId) continue;

    if (cleanReqId && closedUsageItemsMemoryCache.has(cleanReqId)) {
      const list = closedUsageItemsMemoryCache.get(cleanReqId)!;
      const idx = list.findIndex(i => String(i.id || '').trim().toUpperCase() === cleanId);
      const next =
        idx !== -1
          ? list.map((x, k) => (k === idx ? mergeCachedUsageItem(x, item, preserveAiWhenEmpty) : x))
          : [...list, item];
      closedUsageItemsMemoryCache.set(cleanReqId, next);
    }

    for (const [k, snapshot] of allUsageItemsMemoryCache.entries()) {
      const idx = snapshot.data.findIndex(i => String(i.id || '').trim().toUpperCase() === cleanId);
      const mergedItem = idx !== -1 ? mergeCachedUsageItem(snapshot.data[idx], item, preserveAiWhenEmpty) : item;
      const nextData = idx !== -1 ? snapshot.data.map((x, j) => (j === idx ? mergedItem : x)) : [...snapshot.data, mergedItem];
      if (cleanReqId) {
        const uidList = snapshot.byUid.get(cleanReqId) || [];
        const uidIdx = uidList.findIndex(i => String(i.id || '').trim().toUpperCase() === cleanId);
        const nextUidList = uidIdx !== -1 ? uidList.map((x, j) => (j === uidIdx ? mergedItem : x)) : [...uidList, mergedItem];
        snapshot.byUid.set(cleanReqId, nextUidList);
      }
      allUsageItemsMemoryCache.set(k, { data: nextData, byUid: snapshot.byUid, timestamp: now });
    }

    for (const [k, entry] of allBbmUsageMemoryCache.entries()) {
      if (!Array.isArray(entry.data)) continue;
      const idx = entry.data.findIndex(i => String(i.id || '').trim().toUpperCase() === cleanId);
      if (item.isBBM) {
        const next = idx !== -1
          ? entry.data.map((x, j) => (j === idx ? mergeCachedUsageItem(x, item, preserveAiWhenEmpty) : x))
          : [...entry.data, item];
        allBbmUsageMemoryCache.set(k, { data: next, timestamp: now });
      } else if (idx !== -1) {
        allBbmUsageMemoryCache.set(k, {
          data: entry.data.filter((_, j) => j !== idx),
          timestamp: now
        });
      }
    }

    for (const [k, entry] of allNonBbmUsageMemoryCache.entries()) {
      if (!Array.isArray(entry.data)) continue;
      const idx = entry.data.findIndex(i => String(i.id || '').trim().toUpperCase() === cleanId);
      if (!item.isBBM) {
        const next = idx !== -1
          ? entry.data.map((x, j) => (j === idx ? mergeCachedUsageItem(x, item, preserveAiWhenEmpty) : x))
          : [...entry.data, item];
        allNonBbmUsageMemoryCache.set(k, { data: next, timestamp: now });
      } else if (idx !== -1) {
        allNonBbmUsageMemoryCache.set(k, {
          data: entry.data.filter((_, j) => j !== idx),
          timestamp: now
        });
      }
    }
  }
}

export function patchClientUsageCachesOnDelete(itemId: string): void {
  const cleanId = String(itemId || '').trim().toUpperCase();
  if (!cleanId) return;
  lastUsageCacheVersionTs = Date.now();
  const now = Date.now();

  for (const [uidKey, list] of closedUsageItemsMemoryCache.entries()) {
    if (!Array.isArray(list)) continue;
    const next = list.filter(i => String(i.id || '').trim().toUpperCase() !== cleanId);
    if (next.length !== list.length) {
      closedUsageItemsMemoryCache.set(uidKey, next);
    }
  }

  for (const [k, snapshot] of allUsageItemsMemoryCache.entries()) {
    const nextData = snapshot.data.filter(i => String(i.id || '').trim().toUpperCase() !== cleanId);
    if (nextData.length !== snapshot.data.length) {
      for (const [uidKey, uidList] of snapshot.byUid.entries()) {
        const nextUidList = uidList.filter(i => String(i.id || '').trim().toUpperCase() !== cleanId);
        if (nextUidList.length !== uidList.length) {
          snapshot.byUid.set(uidKey, nextUidList);
        }
      }
      allUsageItemsMemoryCache.set(k, { data: nextData, byUid: snapshot.byUid, timestamp: now });
    }
  }

  for (const [k, entry] of allBbmUsageMemoryCache.entries()) {
    if (!Array.isArray(entry.data)) continue;
    const next = entry.data.filter(i => String(i.id || '').trim().toUpperCase() !== cleanId);
    if (next.length !== entry.data.length) {
      allBbmUsageMemoryCache.set(k, { data: next, timestamp: now });
    }
  }

  for (const [k, entry] of allNonBbmUsageMemoryCache.entries()) {
    if (!Array.isArray(entry.data)) continue;
    const next = entry.data.filter(i => String(i.id || '').trim().toUpperCase() !== cleanId);
    if (next.length !== entry.data.length) {
      allNonBbmUsageMemoryCache.set(k, { data: next, timestamp: now });
    }
  }
}

export function updateCachedNonBbmUsageItemInPlace(
  itemId: string,
  updates: {
    bbmVerified?: string;
    nonBbmVerified?: string;
    nonBbmDetail?: string;
    noTransaksiBBM?: string;
  }
): void {
  const cleanId = (itemId || '').trim().toUpperCase();
  if (!cleanId) return;
  const resolvedVerified =
    updates.bbmVerified !== undefined ? updates.bbmVerified : updates.nonBbmVerified;

  const patchItem = (item: UsageReportItem): UsageReportItem => ({
    ...item,
    ...(resolvedVerified !== undefined
      ? { bbmVerified: resolvedVerified, nonBbmVerified: resolvedVerified }
      : {}),
    ...(updates.nonBbmDetail !== undefined ? { nonBbmDetail: updates.nonBbmDetail } : {}),
    ...(updates.noTransaksiBBM !== undefined ? { noTransaksiBBM: updates.noTransaksiBBM } : {}),
  });

  for (const [, entry] of allNonBbmUsageMemoryCache.entries()) {
    if (!Array.isArray(entry.data)) continue;
    for (let i = 0; i < entry.data.length; i++) {
      if ((entry.data[i].id || '').trim().toUpperCase() === cleanId) {
        entry.data[i] = patchItem(entry.data[i]);
      }
    }
  }

  for (const [, items] of closedUsageItemsMemoryCache.entries()) {
    if (!Array.isArray(items)) continue;
    for (let i = 0; i < items.length; i++) {
      if ((items[i].id || '').trim().toUpperCase() === cleanId) {
        items[i] = patchItem(items[i]);
      }
    }
  }

  for (const [, snapshot] of allUsageItemsMemoryCache.entries()) {
    for (let i = 0; i < snapshot.data.length; i++) {
      if ((snapshot.data[i].id || '').trim().toUpperCase() === cleanId) {
        snapshot.data[i] = patchItem(snapshot.data[i]);
      }
    }
    for (const [, uidList] of snapshot.byUid.entries()) {
      for (let i = 0; i < uidList.length; i++) {
        if ((uidList[i].id || '').trim().toUpperCase() === cleanId) {
          uidList[i] = patchItem(uidList[i]);
        }
      }
    }
  }
}

/**
 * High-performance on-demand loader for a specific UID's usage report items (Laporan).
 * Checks browser memory caches first (0ms, 0 Vercel CPU, 0 Google API requests),
 * then queries Google Sheets directly (0 ms Vercel CPU), with /api/laporan fallback only if needed.
 */
export async function fetchUsageItemsForUid(
  token: string,
  spreadsheetId: string,
  uid: string,
  options?: { forceFresh?: boolean }
): Promise<UsageReportItem[]> {
  if (!uid) return [];
  const cleanUid = uid.trim().toUpperCase();
  const sid = (spreadsheetId || getStoredSpreadsheetId() || SPREADSHEET_ID).trim();
  const forceFresh = Boolean(options?.forceFresh);

  // 1. Check in-memory caches first (instant if already cached), unless forceFresh is requested
  if (!forceFresh) {
    const cachedClosed = closedUsageItemsMemoryCache.get(cleanUid);
    if (cachedClosed && cachedClosed.length > 0) {
      return cachedClosed;
    }
    const snapshot = allUsageItemsMemoryCache.get(sid);
    if (snapshot && Date.now() - snapshot.timestamp < ALL_USAGE_CACHE_TTL_MS) {
      return snapshot.byUid.get(cleanUid) || [];
    }
  }

  if (token === 'mock_demo_token') {
    const all = getMockData<UsageReportItem[]>('mock_db_laporan', defaultUsageItems);
    const filtered = all.filter(i => (i.requestId || '').toUpperCase() === cleanUid);
    closedUsageItemsMemoryCache.set(cleanUid, filtered);
    return filtered;
  }

  // 2. Prefer direct Browser -> Google Sheets read (0 ms Vercel Fluid Active CPU)
  try {
    const directAll = await fetchUsageItemsDirectAndSeed(sid, token);
    if (directAll) {
      const items = allUsageItemsMemoryCache.get(sid)?.byUid.get(cleanUid) || [];
      if (items.length > 0) {
        closedUsageItemsMemoryCache.set(cleanUid, items);
      }
      return items;
    }
  } catch (sheetErr) {
    console.warn(`[fetchUsageItemsForUid] Direct Sheets read failed for ${cleanUid}, falling back to /api/laporan:`, sheetErr);
  }

  // 3. Fallback: Backend /api/laporan endpoint only if direct token is unavailable
  const sessionToken = getStoredSessionToken();
  const authToken = sessionToken || token;
  if (!authToken) return [];

  try {
    const refreshParam = forceFresh ? '&forceRefresh=true' : '';
    const headers: Record<string, string> = { Authorization: `Bearer ${authToken}` };
    if (forceFresh) {
      headers['Cache-Control'] = 'no-cache';
    }
    const res = await fetch(`/api/laporan?uid=${encodeURIComponent(cleanUid)}&spreadsheetId=${encodeURIComponent(sid)}&_v=${lastUsageCacheVersionTs}${refreshParam}`, {
      ...(forceFresh ? { cache: 'no-store' as RequestCache } : {}),
      headers
    });
    if (res.ok) {
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        const items = json.data as UsageReportItem[];
        closedUsageItemsMemoryCache.set(cleanUid, items);
        return items;
      }
    }
  } catch (err) {
    console.warn(`[fetchUsageItemsForUid] /api/laporan?uid=${cleanUid} fallback failed:`, err);
  }

  return [];
}

function parseUsageItemDateMs(dateStr?: string): number {
  if (!dateStr) return NaN;
  const trimmed = dateStr.trim();
  if (!trimmed) return NaN;

  if (/^\d{4}-\d{2}-\d{2}T.*(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
    const isoParsed = Date.parse(trimmed);
    if (!isNaN(isoParsed)) return isoParsed;
  }

  const idMatch = trimmed.match(
    /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[,\s]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?)?/
  );
  if (idMatch) {
    const day = parseInt(idMatch[1], 10);
    const month = parseInt(idMatch[2], 10) - 1;
    const year = parseInt(idMatch[3], 10);
    const hour = idMatch[4] ? parseInt(idMatch[4], 10) : 0;
    const minute = idMatch[5] ? parseInt(idMatch[5], 10) : 0;
    const second = idMatch[6] ? parseInt(idMatch[6], 10) : 0;
    const d = new Date(year, month, day, hour, minute, second);
    if (!isNaN(d.getTime())) return d.getTime();
  }

  const ymdMatch = trimmed.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?)?/
  );
  if (ymdMatch) {
    const year = parseInt(ymdMatch[1], 10);
    const month = parseInt(ymdMatch[2], 10) - 1;
    const day = parseInt(ymdMatch[3], 10);
    const hour = ymdMatch[4] ? parseInt(ymdMatch[4], 10) : 0;
    const minute = ymdMatch[5] ? parseInt(ymdMatch[5], 10) : 0;
    const second = ymdMatch[6] ? parseInt(ymdMatch[6], 10) : 0;
    const d = new Date(year, month, day, hour, minute, second);
    if (!isNaN(d.getTime())) return d.getTime();
  }

  const parsed = Date.parse(trimmed);
  return isNaN(parsed) ? NaN : parsed;
}

/**
 * Splits raw usage items into:
 * 1. Full detail items for ACTIVE requests
 * 2. Caches full closed items in `closedUsageItemsMemoryCache` for on-demand inspection
 * 3. Compact 1-item summary per CLOSED request for 100% exact mathematical balance calculations
 */
export function splitAndSummarizeUsageItems(
  requests: BudgetRequest[],
  rawUsageItems: UsageReportItem[]
): UsageReportItem[] {
  const closedReqMap = new Map<string, BudgetRequest>();
  for (const r of requests) {
    if (r.status === RequestStatus.CLOSED) {
      closedReqMap.set(r.id.toUpperCase().trim(), r);
    }
  }

  const activeItems: UsageReportItem[] = [];
  const closedItemsByReq = new Map<string, UsageReportItem[]>();

  for (const item of rawUsageItems) {
    const reqIdUpper = (item.requestId || '').toUpperCase().trim();
    if (closedReqMap.has(reqIdUpper)) {
      const list = closedItemsByReq.get(reqIdUpper) || [];
      list.push(item);
      closedItemsByReq.set(reqIdUpper, list);
    } else {
      activeItems.push(item);
    }
  }

  // Clear previous closed memory cache so direct edits/status changes on Google Sheets never leave stale entries
  closedUsageItemsMemoryCache.clear();
  // Populate memory cache for all closed requests so clicking any closed request is instant
  for (const [reqIdUpper, items] of closedItemsByReq.entries()) {
    closedUsageItemsMemoryCache.set(reqIdUpper, items);
  }

  // Create lightweight summary items for closed requests (1 per closed request with approved usage)
  const closedSummaries: UsageReportItem[] = [];
  for (const [reqIdUpper, items] of closedItemsByReq.entries()) {
    const req = closedReqMap.get(reqIdUpper);
    const approvedItems = items.filter(
      i => (i.statusManager === ItemStatus.APPROVED || (i.statusManager as string) === 'APPROVED') &&
           (i.statusAdmin === ItemStatus.APPROVED || (i.statusAdmin as string) === 'APPROVED')
    );
    const totalApproved = approvedItems.reduce((sum, i) => sum + (Number(i.nominal) || 0), 0);

    const isBbm = (req?.id || '').startsWith('BBMDS') || 
                  (req?.id || '').startsWith('BBM_DurenSawit') || 
                  (req?.id || '').startsWith('TFDS') || 
                  (req?.siteId || '').toUpperCase().includes('DUREN SAWIT');

    if (totalApproved > 0) {
      let latestUpdatedAt = '';
      let latestUpdatedAtMs = -Infinity;

      for (const item of items) {
        const rawUpdatedAt = (item.updatedAt || '').trim();
        if (!rawUpdatedAt) continue;
        const ms = parseUsageItemDateMs(rawUpdatedAt);
        if (!isNaN(ms) && ms > latestUpdatedAtMs) {
          latestUpdatedAtMs = ms;
          latestUpdatedAt = rawUpdatedAt;
        }
      }

      if (!latestUpdatedAt) {
        for (const item of items) {
          const rawTs = (item.timestamp || '').trim();
          if (!rawTs) continue;
          const ms = parseUsageItemDateMs(rawTs);
          if (!isNaN(ms) && ms > latestUpdatedAtMs) {
            latestUpdatedAtMs = ms;
            latestUpdatedAt = rawTs;
          }
        }
      }

      if (!latestUpdatedAt) {
        latestUpdatedAt = req?.createdAt || '';
      }

      closedSummaries.push({
        id: `summary_${reqIdUpper}`,
        requestId: req?.id || reqIdUpper,
        tanggalPenggunaan: req?.createdAt ? req.createdAt.split(',')[0].trim() : '',
        nominal: totalApproved,
        keterangan: isBbm ? '[BBM DUREN SAWIT] Ringkasan Laporan Selesai (CLOSED)' : 'Ringkasan Laporan Selesai (CLOSED)',
        statusManager: ItemStatus.APPROVED,
        managerComment: '',
        statusAdmin: ItemStatus.APPROVED,
        adminComment: '',
        buktiFileId: '',
        buktiUrl: '',
        updatedAt: latestUpdatedAt,
        timestamp: req?.createdAt || latestUpdatedAt
      });
    }
  }

  return [...activeItems, ...closedSummaries];
}

/**
 * High-performance data loader for operational database tables.
 * Uses a single Google Sheets batchGet request for primary tables (Pengajuan, Laporan, Users, SiteID, Activity, ResetDeviceLog)
 * combined with high-speed On-Demand active history loading from /api/history.
 * Eliminates 94% of history payload by excluding closed UIDs during initial sync.
 */
export async function fetchAllDatabaseTables(
  token: string,
  spreadsheetId: string,
  forceRefreshOrOptions: boolean | FetchAllDatabaseTablesOptions = false
): Promise<AllDatabaseTables> {
  const resolvedOpts: Required<FetchAllDatabaseTablesOptions> =
    typeof forceRefreshOrOptions === 'boolean'
      ? {
          invalidateServerCache: forceRefreshOrOptions,
          forceHistoryRefresh: forceRefreshOrOptions,
          includeSite: true,
          includeActivity: true,
          includeResetDeviceLog: true
        }
      : {
          invalidateServerCache: Boolean(forceRefreshOrOptions.invalidateServerCache),
          forceHistoryRefresh: Boolean(forceRefreshOrOptions.forceHistoryRefresh),
          includeSite: forceRefreshOrOptions.includeSite !== false,
          includeActivity: forceRefreshOrOptions.includeActivity !== false,
          includeResetDeviceLog: forceRefreshOrOptions.includeResetDeviceLog !== false
        };

  const fetchedTables = {
    site: resolvedOpts.includeSite,
    activity: resolvedOpts.includeActivity,
    resetDeviceLog: resolvedOpts.includeResetDeviceLog
  };

  if (token === 'mock_demo_token') {
    return {
      requests: getMockData<BudgetRequest[]>('mock_db_pengajuan', defaultRequests),
      usageItems: getMockData<UsageReportItem[]>('mock_db_laporan', defaultUsageItems),
      profiles: getMockData<UserProfile[]>('mock_db_users', []),
      sites: resolvedOpts.includeSite ? getMockData<SiteInfo[]>('mock_db_sites', []) : [],
      activities: resolvedOpts.includeActivity ? getMockData<UserActivity[]>('mock_db_kegiatan', []) : [],
      resetDeviceLogs: resolvedOpts.includeResetDeviceLog ? getMockData<ResetDeviceLog[]>('mock_db_reset_device_log', []) : [],
      itemReviewHistories: getMockData<ItemReviewHistory[]>('mock_db_item_review_history', []),
      fetchedTables
    };
  }

  // Direct browser -> Google Sheets values:batchGet (0 ms Vercel Fluid Active CPU!)
  // Includes ItemReviewHistory inside the SAME batchGet (+0 Google API requests, 0 ms Vercel CPU).
  // Permanent master tables (SiteID, Users, SheetTitles) are cached in localStorage and synced via
  // lightweight server version stamps from /api/config (refreshed automatically when Admin clicks Refresh Cache Master).
  type BatchTableKey = 'pengajuan' | 'laporan' | 'itemReviewHistory' | 'users' | 'site' | 'activity' | 'resetDeviceLog';
  const buildBatchEntries = (
    titles: string[] | null,
    skipFlags: { skipSite: boolean; skipUsers: boolean }
  ): Array<{ key: BatchTableKey; range: string }> => {
    const normalizeTitle = (t: string) => t.trim().toLowerCase().replace(/[\s_-]/g, '');
    const findTab = (candidates: string[]): string | undefined => {
      if (!titles || titles.length === 0) return undefined;
      return titles.find(t => candidates.includes(normalizeTitle(t)));
    };

    const specs: Array<{ key: BatchTableKey; candidates: string[]; defaultTitle?: string }> = [
      { key: 'pengajuan', candidates: ['pengajuan'], defaultTitle: 'Pengajuan' },
      { key: 'laporan', candidates: ['laporan'], defaultTitle: 'Laporan' },
      { key: 'itemReviewHistory', candidates: ['itemreviewhistory', 'approvalhistory'], defaultTitle: 'ItemReviewHistory' }
    ];
    if (!skipFlags.skipUsers) {
      specs.push({ key: 'users', candidates: ['users'], defaultTitle: 'Users' });
    }
    if (resolvedOpts.includeSite && !skipFlags.skipSite) {
      specs.push({ key: 'site', candidates: ['siteid', 'site'] });
    }
    if (resolvedOpts.includeActivity) {
      specs.push({ key: 'activity', candidates: ['activity'], defaultTitle: 'Activity' });
    }
    if (resolvedOpts.includeResetDeviceLog) {
      specs.push({ key: 'resetDeviceLog', candidates: ['resetdevicelog'], defaultTitle: 'ResetDeviceLog' });
    }

    const entries: Array<{ key: BatchTableKey; range: string }> = [];
    for (const spec of specs) {
      const matched = findTab(spec.candidates);
      if (matched) {
        entries.push({ key: spec.key, range: formatA1SheetRange(matched) });
      } else if (!titles && spec.defaultTitle) {
        // Only fall back to default tab names when metadata lookup was unavailable
        entries.push({ key: spec.key, range: formatA1SheetRange(spec.defaultTitle) });
      }
    }
    return entries;
  };

  return runDedupedInFlightRead(
    `AllTables:${spreadsheetId}:${resolvedOpts.invalidateServerCache ? 1 : 0}:${resolvedOpts.forceHistoryRefresh ? 1 : 0}:${resolvedOpts.includeSite ? 1 : 0}:${resolvedOpts.includeActivity ? 1 : 0}:${resolvedOpts.includeResetDeviceLog ? 1 : 0}:${token.slice(-12)}`,
    async () => {
  try {
    if (resolvedOpts.invalidateServerCache) {
      clearSheetRowIndexCache(spreadsheetId);
      notifyServerUsageCacheInvalidated();
      invalidateClientActiveHistoriesCache();
    }

    const serverMasterVersions = getKnownServerMasterVersions(spreadsheetId);
    const cachedVersionedSites = resolvedOpts.includeSite ? getCachedVersionedSites(spreadsheetId) : null;
    const canReuseCachedSites = Boolean(
      resolvedOpts.includeSite &&
        cachedVersionedSites &&
        cachedVersionedSites.sites.length > 0 &&
        cachedVersionedSites.version >= serverMasterVersions.site
    );

    const cachedVersionedUsers = getCachedVersionedUsers(spreadsheetId);
    const canReuseCachedUsers = Boolean(
      !resolvedOpts.invalidateServerCache &&
        cachedVersionedUsers &&
        cachedVersionedUsers.profiles.length > 0 &&
        cachedVersionedUsers.version >= serverMasterVersions.users
    );

    const skipFlags = {
      skipSite: canReuseCachedSites,
      skipUsers: canReuseCachedUsers
    };

    let resolvedTitles = await resolveSpreadsheetSheetTitles(token, spreadsheetId, false);
    let batchEntries = buildBatchEntries(resolvedTitles, skipFlags);

    const runBatchGet = async (entries: Array<{ key: BatchTableKey; range: string }>) => {
      const query = entries.map(e => `ranges=${encodeURIComponent(e.range)}`).join('&');
      return fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${query}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
        timeout: 60000
      });
    };

    let res = batchEntries.length > 0 ? await runBatchGet(batchEntries) : null;

    // Self-healing: if cached tab names became stale (e.g. a tab was renamed in Sheets), refresh titles once and retry batchGet
    if (res && res.status === 400) {
      invalidateSpreadsheetSheetTitlesCache(spreadsheetId);
      resolvedTitles = await resolveSpreadsheetSheetTitles(token, spreadsheetId, true);
      batchEntries = buildBatchEntries(resolvedTitles, skipFlags);
      if (batchEntries.length > 0) {
        res = await runBatchGet(batchEntries);
      }
    }

    if (res && res.status === 401) {
      throw new Error('[HTTP 401] Request had invalid authentication credentials.');
    }

    if (res && res.status === 429) {
      throw new Error('[HTTP 429] Batas antrean permintaan Google Sheets sementara tercapai. Silakan tunggu beberapa detik lalu coba sinkron ulang.');
    }

    if (res && res.ok) {
      const data = await res.json();
      const valueRanges: { range?: string; values?: any[][] }[] = data.valueRanges || [];

      const rowsByKey: Record<BatchTableKey, any[][]> = {
        pengajuan: [],
        laporan: [],
        itemReviewHistory: [],
        users: [],
        site: [],
        activity: [],
        resetDeviceLog: []
      };

      batchEntries.forEach((entry, idx) => {
        rowsByKey[entry.key] = valueRanges[idx]?.values || [];
      });

      const requests = parseSheetRows<BudgetRequest>(PENGAJUAN_HEADERS, rowsByKey.pengajuan, mapToBudgetRequest);
      seedKnownPengajuanUids(spreadsheetId, requests.map(r => r.id));
      seedLaporanHeadersFromSyncRow(spreadsheetId, rowsByKey.laporan?.[0]);
      // OPTIMASI-2: Seed in-memory row index & lastNonEmptyRow maps from sync so subsequent updates/appends skip GET !A:A
      seedSheetRowIndexFromTable(spreadsheetId, 'Pengajuan', rowsByKey.pengajuan, 'UID', ['id', 'pengajuanuid', 'request_uid', 'requestid']);
      seedSheetRowIndexFromTable(spreadsheetId, 'Laporan', rowsByKey.laporan, 'ItemUID', ['id', 'item_uid']);
      if (!skipFlags.skipUsers && rowsByKey.users.length > 0) {
        seedSheetRowIndexFromTable(spreadsheetId, 'Users', rowsByKey.users, 'Email', ['email', 'userid']);
      }
      if (resolvedOpts.includeActivity) {
        seedActivityHeadersVerifiedFromSyncRow(spreadsheetId, rowsByKey.activity?.[0]);
        seedSheetRowIndexFromTable(spreadsheetId, 'Activity', rowsByKey.activity, 'ActivityID', ['id', 'activity_id']);
      }
      if (resolvedOpts.includeResetDeviceLog) {
        seedSheetRowIndexFromTable(spreadsheetId, 'ResetDeviceLog', rowsByKey.resetDeviceLog, 'LogID', ['id', 'log_id']);
      }

      const rawUsageItems = parseSheetRows<UsageReportItem>(LAPORAN_HEADERS, rowsByKey.laporan, mapToUsageItem).filter(
        item => Boolean(item.id && item.id.trim() !== '' && item.requestId && item.requestId.trim() !== '')
      );
      seedAllUsageSnapshotCacheFromItems(spreadsheetId, rawUsageItems);

      const allParsedHistories = parseSheetRows<ItemReviewHistory>(
        ITEM_REVIEW_HISTORY_HEADERS,
        rowsByKey.itemReviewHistory,
        mapToItemReviewHistory
      );
      const activeHistories = seedClientHistoryCachesFromRows(spreadsheetId, allParsedHistories, requests);

      let profiles: UserProfile[] = [];
      if (skipFlags.skipUsers && cachedVersionedUsers && cachedVersionedUsers.profiles.length > 0) {
        profiles = cachedVersionedUsers.profiles;
      } else {
        profiles = parseSheetRows<UserProfile>(USERS_HEADERS, rowsByKey.users, mapToUserProfile);
        if (profiles.length > 0) {
          saveCachedVersionedUsers(spreadsheetId, Math.max(1, serverMasterVersions.users), profiles);
        }
      }

      let sites: SiteInfo[] = [];
      if (resolvedOpts.includeSite) {
        if (skipFlags.skipSite && cachedVersionedSites && cachedVersionedSites.sites.length > 0) {
          sites = cachedVersionedSites.sites;
        } else {
          sites = parseSitesRows(rowsByKey.site);
          if (sites.length > 0) {
            saveCachedVersionedSites(spreadsheetId, Math.max(1, serverMasterVersions.site), sites);
          }
        }
        if (sites.length === 0) {
          try {
            if (typeof window !== 'undefined') {
              const cachedSitesRaw = localStorage.getItem('op_app_cached_sites');
              if (cachedSitesRaw) {
                const parsedCachedSites = JSON.parse(cachedSitesRaw);
                if (Array.isArray(parsedCachedSites) && parsedCachedSites.length > 0) {
                  sites = parsedCachedSites;
                }
              }
            }
          } catch {}
        }
      }

      const activities = resolvedOpts.includeActivity
        ? parseSheetRows<UserActivity>(ACTIVITY_HEADERS, rowsByKey.activity, mapToUserActivity)
        : [];
      const resetDeviceLogs = resolvedOpts.includeResetDeviceLog
        ? parseSheetRows<ResetDeviceLog>(RESET_DEVICE_LOG_HEADERS, rowsByKey.resetDeviceLog, mapToResetDeviceLog)
        : [];

      const usageItems = splitAndSummarizeUsageItems(requests, rawUsageItems);

      return {
        requests,
        usageItems,
        profiles,
        sites,
        activities,
        resetDeviceLogs,
        itemReviewHistories: activeHistories,
        fetchedTables
      };
    }
  } catch (batchErr: any) {
    if (batchErr.message && (batchErr.message.includes('401') || batchErr.message.includes('429'))) {
      throw batchErr;
    }
    console.warn('[batchGet] batchGet encountered an issue, falling back to parallel fetch:', batchErr);
  }

  // Graceful Fallback: Individual calls in parallel (still honoring Smart Partial Sync options)
  const [allReqs, allItems, allProfs, allSites, allActs, allResetLogs, rawAllHistories] = await Promise.all([
    fetchBudgetRequests(token, spreadsheetId),
    fetchUsageItems(token, spreadsheetId),
    fetchProfiles(token, spreadsheetId),
    resolvedOpts.includeSite ? fetchSites(token, spreadsheetId) : Promise.resolve<SiteInfo[]>([]),
    resolvedOpts.includeActivity ? fetchUserActivities(token, spreadsheetId) : Promise.resolve<UserActivity[]>([]),
    resolvedOpts.includeResetDeviceLog ? fetchResetDeviceLogs(token, spreadsheetId) : Promise.resolve<ResetDeviceLog[]>([]),
    fetchItemReviewHistories(token, spreadsheetId).catch(() => [] as ItemReviewHistory[])
  ]);

  seedAllUsageSnapshotCacheFromItems(spreadsheetId, allItems);
  const activeHistories = seedClientHistoryCachesFromRows(spreadsheetId, rawAllHistories, allReqs);
  const summarizedUsageItems = splitAndSummarizeUsageItems(allReqs, allItems);

  return {
    requests: allReqs,
    usageItems: summarizedUsageItems,
    profiles: allProfs,
    sites: allSites,
    activities: allActs,
    resetDeviceLogs: allResetLogs,
    itemReviewHistories: activeHistories,
    fetchedTables
  };
  });
}

// Helper to convert object to spreadsheet row according to header list
function objectToRow(headers: string[], obj: Record<string, any>): any[] {
  return headers.map(h => {
    let val = obj[h] !== undefined ? obj[h] : '';
    if (typeof val === 'string' && val.length > 48000) {
      console.warn(`Cell value for column "${h}" exceeded 48,000 characters (${val.length}). Truncating to safe limit.`);
      val = val.substring(0, 48000);
    }
    return val;
  });
}

// Create Budget Request
export async function createBudgetRequest(
  token: string,
  spreadsheetId: string,
  req: BudgetRequest,
  _options?: { skipLock?: boolean }
): Promise<void> {
  if (token === 'mock_demo_token') {
    const list = getMockData<BudgetRequest[]>('mock_db_pengajuan', []);
    const prefix = req.id.startsWith('BBMDS') ? 'BBMDS' : req.id.startsWith('BBM_DurenSawit') ? 'BBM_DurenSawit' : req.id.startsWith('OPT') ? 'OPT' : req.id.startsWith('ADJ') ? 'ADJ' : 'OP';
    if (list.some(r => r.id.toUpperCase() === req.id.toUpperCase())) {
      req.id = generateUniqueUID(prefix, req.tanggalPemakaian, list);
    }
    const newList = [req, ...list];
    setMockData('mock_db_pengajuan', newList);
    return;
  }

  // Pengajuan!A1:append is atomic in Google Sheets API v4 and generateUniqueUID includes Jakarta HHMMSS + 4-digit random suffix.
  // Check collisions against our in-memory Pengajuan UID index (populated during sync and after each append) to save 1 GetValues(A:A) per new request.
  const knownUids = knownPengajuanUidsBySheet.get(spreadsheetId) || new Set<string>();
  const prefix = req.id.startsWith('BBMDS') ? 'BBMDS' : req.id.startsWith('BBM_DurenSawit') ? 'BBM_DurenSawit' : req.id.startsWith('OPT') ? 'OPT' : req.id.startsWith('ADJ') ? 'ADJ' : 'OP';
  if (!req.id || knownUids.has(req.id.toUpperCase())) {
    req.id = generateUniqueUID(prefix, req.tanggalPemakaian, Array.from(knownUids));
  }
  knownUids.add(req.id.toUpperCase());
  knownPengajuanUidsBySheet.set(spreadsheetId, knownUids);

    // Convert base64 data URL to Google Drive link if needed
    if (req.buktiTransferUrl && req.buktiTransferUrl.startsWith('data:')) {
      const driveRes = await ensureDriveUrl(token, req.buktiTransferUrl, `BUKTI_TF_${req.id}.jpg`);
      if (driveRes.url && !driveRes.url.startsWith('data:')) {
        req.buktiTransferUrl = driveRes.url;
        if (driveRes.fileId) req.buktiTransferFileId = driveRes.fileId;
      }
    }

    const nowTimestamp = req.timestamp ? formatTimestamp(req.timestamp) : formatTimestamp(new Date());
    req.timestamp = nowTimestamp;

    const rowData = objectToRow(PENGAJUAN_HEADERS, {
      UID: req.id,
      UserEmail: req.userEmail,
      ManagerEmail: req.managerEmail,
      TanggalPemakaian: keepSheetDateAsPlainText(req.tanggalPemakaian),
      SiteID: req.siteId,
      JumlahPengajuan: req.jumlahPengajuan,
      Keterangan: req.keterangan,
      Status: req.status,
      ManagerActionAmount: req.managerActionAmount,
      ManagerComment: req.managerComment,
      AdminActionAmount: req.adminActionAmount,
      AdminComment: req.adminComment || '',
      CreatedAt: keepSheetDateAsPlainText(req.createdAt || nowTimestamp),
      BuktiTransferUrl: sanitizeBuktiUrlForSheets(req.buktiTransferUrl),
      BuktiTransferFileId: req.buktiTransferFileId || '',
      AdminActionTime: keepSheetDateAsPlainText(req.adminActionTime || ''),
      Timestamp: keepSheetDateAsPlainText(nowTimestamp)
    });

    let appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'Pengajuan', [rowData], 'USER_ENTERED');
    let recoveredRowIdx = -1;

    // Idempotent auto-retry: before retrying on error, check Col A so timeout/5xx never creates a duplicate row
    if (!appendRes.ok) {
      await new Promise(resolve => setTimeout(resolve, 600));
      try {
        const colInfo = await readSheetColAForSafeWrite(token, spreadsheetId, 'Pengajuan');
        const existingIdx = colInfo.rowByIdUpper.get(req.id.toUpperCase());
        if (typeof existingIdx === 'number' && existingIdx >= 1) {
          recoveredRowIdx = existingIdx;
        } else {
          appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'Pengajuan', [rowData], 'USER_ENTERED', {
            knownAnchorRow: colInfo.lastNonEmptyRow,
            anchorVerifiedLive: true
          });
        }
      } catch {
        appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'Pengajuan', [rowData], 'USER_ENTERED');
      }
    }

    if (recoveredRowIdx === -1 && !appendRes.ok) {
      const txt = await appendRes.text();
      throw new Error(`Gagal menyimpan pengajuan: ${txt}`);
    }

    if (recoveredRowIdx >= 1) {
      setCachedSheetRowIndex(spreadsheetId, 'Pengajuan', req.id, recoveredRowIdx);
    } else {
      try {
        const appendJson = await appendRes.json().catch(() => null);
        const appendedRowIdx = parseStartRowIndexFromUpdatedRange(appendJson?.updates?.updatedRange);
        if (appendedRowIdx >= 1) {
          shiftOrRecordCachedRowOnInsert(spreadsheetId, 'Pengajuan', req.id, appendedRowIdx, 1);
        } else {
          clearSheetRowIndexCache(spreadsheetId, 'Pengajuan');
        }
      } catch {
        clearSheetRowIndexCache(spreadsheetId, 'Pengajuan');
      }
    }

    patchClientHistoriesOnRequestChange('upsert', req.id, req.status);
    notifyServerHistoryCachePatched({
      spreadsheetId,
      action: 'upsert_request',
      request: { id: req.id, status: req.status, userEmail: req.userEmail }
    });
    notifyServerSyncCacheInvalidated(spreadsheetId, ['pengajuan']);
}

// OPTIMASI-2: Client in-memory Row Index Map & lastNonEmptyRow cache { `${spreadsheetId}:${sheetNameLower}` -> { rowsById, lastNonEmptyRow, seededAt } }
const SHEET_ROW_INDEX_TTL_MS = 30 * 60 * 1000;
const LIVE_VERIFIED_ROW_TTL_MS = 15 * 1000; // 15s short-lived live-verification window (eliminates immediate double-verify after fetchBudgetRequestById)
const sheetRowIndexCache = new Map<
  string,
  { rowsById: Map<string, number>; lastNonEmptyRow: number; seededAt: number }
>();
const liveVerifiedRowCache = new Map<string, { rowIdx: number; verifiedAt: number }>();

function getSheetRowIndexCacheKey(spreadsheetId: string, sheetName: string): string {
  return `${spreadsheetId}:${String(sheetName || '').trim().toLowerCase()}`;
}

function getLiveVerifiedRowKey(spreadsheetId: string, sheetName: string, targetValue: string): string {
  return `${spreadsheetId}:${String(sheetName || '').trim().toLowerCase()}:${String(targetValue || '').trim().toUpperCase()}`;
}

function markSheetRowLiveVerified(
  spreadsheetId: string,
  sheetName: string,
  targetValue: string,
  rowIdx: number
): void {
  if (!spreadsheetId || !sheetName || !targetValue || !Number.isFinite(rowIdx) || rowIdx < 1) return;
  liveVerifiedRowCache.set(getLiveVerifiedRowKey(spreadsheetId, sheetName, targetValue), {
    rowIdx,
    verifiedAt: Date.now()
  });
}

function isSheetRowRecentlyLiveVerified(
  spreadsheetId: string,
  sheetName: string,
  targetValue: string,
  expectedRowIdx: number
): boolean {
  if (!spreadsheetId || !sheetName || !targetValue || expectedRowIdx < 1) return false;
  const key = getLiveVerifiedRowKey(spreadsheetId, sheetName, targetValue);
  const entry = liveVerifiedRowCache.get(key);
  if (!entry) return false;
  if (entry.rowIdx !== expectedRowIdx || Date.now() - entry.verifiedAt > LIVE_VERIFIED_ROW_TTL_MS) {
    liveVerifiedRowCache.delete(key);
    return false;
  }
  return true;
}

function clearLiveVerifiedRows(spreadsheetId?: string, sheetName?: string): void {
  if (!spreadsheetId) {
    liveVerifiedRowCache.clear();
    return;
  }
  const prefix = sheetName
    ? `${spreadsheetId}:${String(sheetName || '').trim().toLowerCase()}:`
    : `${spreadsheetId}:`;
  for (const k of Array.from(liveVerifiedRowCache.keys())) {
    if (k.startsWith(prefix)) {
      liveVerifiedRowCache.delete(k);
    }
  }
}

export function parseStartRowIndexFromUpdatedRange(updatedRange?: string): number {
  if (typeof updatedRange !== 'string' || !updatedRange) return -1;
  const match = updatedRange.match(/![A-Z]+(\d+)/i);
  if (!match || !match[1]) return -1;
  const rowNum1Based = parseInt(match[1], 10);
  return Number.isFinite(rowNum1Based) && rowNum1Based >= 2 ? rowNum1Based - 1 : -1;
}

function getCachedSheetLastRow(spreadsheetId: string, sheetName: string): number {
  if (!spreadsheetId || !sheetName) return 0;
  const entry = sheetRowIndexCache.get(getSheetRowIndexCacheKey(spreadsheetId, sheetName));
  if (!entry || Date.now() - entry.seededAt >= SHEET_ROW_INDEX_TTL_MS) {
    return 0;
  }
  return Number.isFinite(entry.lastNonEmptyRow) && entry.lastNonEmptyRow >= 1 ? entry.lastNonEmptyRow : 0;
}

function recordCachedSheetLastRow(spreadsheetId: string, sheetName: string, lastRow1Based: number): void {
  if (!spreadsheetId || !sheetName || !Number.isFinite(lastRow1Based) || lastRow1Based < 1) return;
  const key = getSheetRowIndexCacheKey(spreadsheetId, sheetName);
  const now = Date.now();
  const entry = sheetRowIndexCache.get(key);
  const safeRow = Math.floor(lastRow1Based);
  if (entry && now - entry.seededAt < SHEET_ROW_INDEX_TTL_MS) {
    entry.lastNonEmptyRow = Math.max(entry.lastNonEmptyRow || 1, safeRow);
    entry.seededAt = now;
  } else {
    sheetRowIndexCache.set(key, {
      rowsById: new Map<string, number>(),
      lastNonEmptyRow: safeRow,
      seededAt: now
    });
  }
}

function seedSheetRowIndexFromTable(
  spreadsheetId: string,
  sheetName: string,
  rows: any[][],
  primaryHeader: string,
  fallbackHeaders: string[] = []
): void {
  if (!spreadsheetId || !sheetName || !Array.isArray(rows) || rows.length === 0) return;
  const sheetHeaders = (rows[0] || []).map((h) => String(h || '').trim());
  const searchHeaders = [primaryHeader, ...fallbackHeaders].map((h) =>
    h.toLowerCase().replace(/[^a-z0-9]/g, '')
  );

  let colIdx = -1;
  for (let c = 0; c < sheetHeaders.length; c++) {
    const shNorm = sheetHeaders[c].toLowerCase().replace(/[^a-z0-9]/g, '');
    if (searchHeaders.includes(shNorm)) {
      colIdx = c;
      break;
    }
  }
  if (colIdx === -1) colIdx = 0;

  const map = new Map<string, number>();
  let lastNonEmptyRow = 1;
  for (let i = 1; i < rows.length; i++) {
    const colACell = String(rows[i]?.[0] ?? '').trim();
    const cellVal = String(rows[i]?.[colIdx] || '').trim().toUpperCase();
    if (colACell || cellVal) {
      lastNonEmptyRow = i + 1;
    }
    if (cellVal) {
      map.set(cellVal, i);
    }
  }
  sheetRowIndexCache.set(getSheetRowIndexCacheKey(spreadsheetId, sheetName), {
    rowsById: map,
    lastNonEmptyRow,
    seededAt: Date.now()
  });
}

function seedSheetRowIndexFromColA(
  spreadsheetId: string,
  sheetName: string,
  colARows: any[][]
): void {
  if (!spreadsheetId || !sheetName || !Array.isArray(colARows) || colARows.length === 0) return;
  const map = new Map<string, number>();
  let lastNonEmptyRow = 1;
  for (let i = 0; i < colARows.length; i++) {
    const cellRaw = String(colARows[i]?.[0] || '').trim();
    if (cellRaw) {
      lastNonEmptyRow = i + 1;
      if (i >= 1) {
        map.set(cellRaw.toUpperCase(), i);
      }
    }
  }
  sheetRowIndexCache.set(getSheetRowIndexCacheKey(spreadsheetId, sheetName), {
    rowsById: map,
    lastNonEmptyRow,
    seededAt: Date.now()
  });
}

function getCachedSheetRowIndex(
  spreadsheetId: string,
  sheetName: string,
  targetValue: string
): number {
  if (!spreadsheetId || !sheetName || !targetValue) return -1;
  const entry = sheetRowIndexCache.get(getSheetRowIndexCacheKey(spreadsheetId, sheetName));
  if (!entry || Date.now() - entry.seededAt >= SHEET_ROW_INDEX_TTL_MS) {
    return -1;
  }
  const idx = entry.rowsById.get(String(targetValue).trim().toUpperCase());
  return typeof idx === 'number' && idx >= 1 ? idx : -1;
}

/**
 * Returns the 1-based Google Sheets row number for an ItemUID from the warm client index cache,
 * converting GoogleApi's 0-based row index (+1). Returns undefined when not cached.
 */
export function getCachedLaporanRowNumberClient(
  spreadsheetId: string | undefined,
  itemId: string | undefined
): number | undefined {
  if (!spreadsheetId || !itemId) return undefined;
  const idx0Based = getCachedSheetRowIndex(spreadsheetId, 'Laporan', itemId);
  return idx0Based >= 1 ? idx0Based + 1 : undefined;
}

function setCachedSheetRowIndex(
  spreadsheetId: string,
  sheetName: string,
  targetValue: string,
  rowIdx: number
): void {
  if (!spreadsheetId || !sheetName || !targetValue || !Number.isFinite(rowIdx) || rowIdx < 1) return;
  const key = getSheetRowIndexCacheKey(spreadsheetId, sheetName);
  const idUpper = String(targetValue).trim().toUpperCase();
  const entry = sheetRowIndexCache.get(key);
  const now = Date.now();
  const rowNum1Based = rowIdx + 1;
  if (entry && now - entry.seededAt < SHEET_ROW_INDEX_TTL_MS) {
    entry.rowsById.set(idUpper, rowIdx);
    entry.lastNonEmptyRow = Math.max(entry.lastNonEmptyRow || 1, rowNum1Based);
    entry.seededAt = now;
  } else {
    const rowsById = new Map<string, number>();
    rowsById.set(idUpper, rowIdx);
    sheetRowIndexCache.set(key, { rowsById, lastNonEmptyRow: rowNum1Based, seededAt: now });
  }
}

/**
 * Shifts any cached row indices >= insertedRowIdx down by +rowCount after an INSERT_ROWS append,
 * keeping cached row numbers accurate even if a row was inserted above existing entries.
 */
function shiftOrRecordCachedRowOnInsert(
  spreadsheetId: string,
  sheetName: string,
  targetValue: string,
  insertedRowIdx: number,
  rowCount: number
): void {
  if (!spreadsheetId || !sheetName || !Number.isFinite(insertedRowIdx) || insertedRowIdx < 1) {
    clearSheetRowIndexCache(spreadsheetId, sheetName);
    return;
  }
  const key = getSheetRowIndexCacheKey(spreadsheetId, sheetName);
  const entry = sheetRowIndexCache.get(key);
  const now = Date.now();
  const idUpper = String(targetValue || '').trim().toUpperCase();
  const insertedEndRow1Based = insertedRowIdx + Math.max(1, rowCount);
  if (entry && now - entry.seededAt < SHEET_ROW_INDEX_TTL_MS) {
    if (rowCount > 0 && (!idUpper || !entry.rowsById.has(idUpper))) {
      for (const [k, idx] of entry.rowsById.entries()) {
        if (idx >= insertedRowIdx) {
          entry.rowsById.set(k, idx + rowCount);
        }
      }
      clearLiveVerifiedRows(spreadsheetId, sheetName);
      entry.lastNonEmptyRow = Math.max((entry.lastNonEmptyRow || 1) + rowCount, insertedEndRow1Based);
    } else {
      entry.lastNonEmptyRow = Math.max(entry.lastNonEmptyRow || 1, insertedEndRow1Based);
    }
    if (idUpper) {
      entry.rowsById.set(idUpper, insertedRowIdx);
    }
    entry.seededAt = now;
  } else if (idUpper) {
    const rowsById = new Map<string, number>();
    rowsById.set(idUpper, insertedRowIdx);
    sheetRowIndexCache.set(key, { rowsById, lastNonEmptyRow: insertedEndRow1Based, seededAt: now });
  }
}

function deleteCachedSheetRowIndex(
  spreadsheetId: string,
  sheetName: string,
  targetValue: string
): void {
  if (!spreadsheetId || !sheetName || !targetValue) return;
  const entry = sheetRowIndexCache.get(getSheetRowIndexCacheKey(spreadsheetId, sheetName));
  if (entry) {
    entry.rowsById.delete(String(targetValue).trim().toUpperCase());
  }
  liveVerifiedRowCache.delete(getLiveVerifiedRowKey(spreadsheetId, sheetName, targetValue));
}

export function clearSheetRowIndexCache(spreadsheetId?: string, sheetName?: string): void {
  clearLiveVerifiedRows(spreadsheetId, sheetName);
  if (!spreadsheetId) {
    sheetRowIndexCache.clear();
    return;
  }
  if (sheetName) {
    sheetRowIndexCache.delete(getSheetRowIndexCacheKey(spreadsheetId, sheetName));
    return;
  }
  const prefix = `${spreadsheetId}:`;
  for (const k of Array.from(sheetRowIndexCache.keys())) {
    if (k.startsWith(prefix)) {
      sheetRowIndexCache.delete(k);
    }
  }
}

// Helper to find 0-indexed row position in a 2D sheet array by header name and target value
function findRowIndexByHeaderAndValue(
  rows: any[][],
  primaryHeader: string,
  targetValue: string,
  fallbackHeaders: string[] = []
): number {
  if (!rows || rows.length <= 1) return -1;
  const sheetHeaders = rows[0].map(h => String(h || '').trim());
  const searchHeaders = [primaryHeader, ...fallbackHeaders].map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));

  let colIdx = -1;
  for (const sh of sheetHeaders) {
    const shNorm = sh.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (searchHeaders.includes(shNorm)) {
      colIdx = sheetHeaders.indexOf(sh);
      break;
    }
  }

  const normalizedTarget = String(targetValue || '').trim().toLowerCase();

  // 1. Search in target header column first if found
  if (colIdx !== -1) {
    for (let i = 1; i < rows.length; i++) {
      const cellVal = String(rows[i][colIdx] || '').trim().toLowerCase();
      if (cellVal === normalizedTarget) {
        return i;
      }
    }
  }

  // 2. Fallback: Search column 0 only (NEVER scan unrelated text columns like Keterangan/Catatan)
  for (let i = 1; i < rows.length; i++) {
    const cellVal = String(rows[i]?.[0] || '').trim().toLowerCase();
    if (cellVal === normalizedTarget) {
      return i;
    }
  }

  return -1;
}

async function findRowIndexFast(
  token: string,
  spreadsheetId: string,
  sheetName: string,
  primaryHeader: string,
  targetValue: string,
  fallbackHeaders: string[],
  readErrorMessage: string,
  options?: { skipCache?: boolean }
): Promise<number> {
  if (!options?.skipCache) {
    const cachedIdx = getCachedSheetRowIndex(spreadsheetId, sheetName, targetValue);
    if (cachedIdx !== -1) {
      return cachedIdx;
    }
  }

  const colARes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${sheetName}!A:A`,
    { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } }
  );
  if (!colARes.ok) throw new Error(readErrorMessage);

  const colAData = await colARes.json();
  const colARows: any[][] = colAData.values || [];
  if (colARows.length > 1) {
    const colAHeaderNorm = String(colARows[0]?.[0] || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const expectedHeadersNorm = [primaryHeader, ...fallbackHeaders].map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
    const normalizedTarget = String(targetValue || '').trim().toLowerCase();

    if (expectedHeadersNorm.includes(colAHeaderNorm)) {
      seedSheetRowIndexFromColA(spreadsheetId, sheetName, colARows);
    }

    for (let i = 1; i < colARows.length; i++) {
      if (String(colARows[i]?.[0] || '').trim().toLowerCase() === normalizedTarget) {
        return i;
      }
    }

    if (expectedHeadersNorm.includes(colAHeaderNorm)) {
      return -1;
    }
  }

  // Fallback to full-sheet scan only if column A does not hold the ID header
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${sheetName}`,
    { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) throw new Error(readErrorMessage);

  const data = await res.json();
  const rows: any[][] = data.values || [];
  seedSheetRowIndexFromTable(spreadsheetId, sheetName, rows, primaryHeader, fallbackHeaders);
  return findRowIndexByHeaderAndValue(rows, primaryHeader, targetValue, fallbackHeaders);
}

/**
 * Verify-Before-Write Guard: reads Column A of the candidate row directly from Google Sheets
 * and confirms it matches expectedId. Prevents stale caches or external row shifts from ever
 * overwriting the wrong row.
 */
async function verifySheetRowIdMatches(
  token: string,
  spreadsheetId: string,
  sheetName: string,
  rowIdx0Based: number,
  expectedId: string
): Promise<boolean> {
  if (rowIdx0Based < 1 || !expectedId) return false;
  const formattedSheet = formatA1SheetRange(sheetName);
  const sheetRowNum = rowIdx0Based + 1;
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${formattedSheet}!A${sheetRowNum}`)}`,
    { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } }
  );
  if (res.status === 401) {
    throw new Error('[HTTP 401] Request had invalid authentication credentials.');
  }
  if (!res.ok) return false;
  const data = await res.json();
  const liveCell = String(data?.values?.[0]?.[0] ?? '').trim().toUpperCase();
  return liveCell === expectedId.trim().toUpperCase();
}

/**
 * Resolves a verified 0-based row index for destructive/mutating operations (update or delete).
 * If the cached index fails live Column A verification, clears cache and performs a fresh
 * live scan so a shifted row can never be overwritten.
 */
async function resolveVerifiedRowIndexForWrite(
  token: string,
  spreadsheetId: string,
  sheetName: string,
  primaryHeader: string,
  targetValue: string,
  fallbackHeaders: string[],
  readErrorMessage: string
): Promise<number> {
  const cachedIdx = getCachedSheetRowIndex(spreadsheetId, sheetName, targetValue);
  if (cachedIdx !== -1) {
    if (isSheetRowRecentlyLiveVerified(spreadsheetId, sheetName, targetValue, cachedIdx)) {
      return cachedIdx;
    }
    const matches = await verifySheetRowIdMatches(token, spreadsheetId, sheetName, cachedIdx, targetValue);
    if (matches) {
      markSheetRowLiveVerified(spreadsheetId, sheetName, targetValue, cachedIdx);
      return cachedIdx;
    }
    console.warn(
      `[resolveVerifiedRowIndexForWrite] Stale cached row ${cachedIdx + 1} for ${sheetName} ID ${targetValue}; re-scanning live sheet.`
    );
    clearSheetRowIndexCache(spreadsheetId, sheetName);
  }

  const liveIdx = await findRowIndexFast(
    token,
    spreadsheetId,
    sheetName,
    primaryHeader,
    targetValue,
    fallbackHeaders,
    readErrorMessage,
    { skipCache: true }
  );
  return liveIdx;
}

// Update Budget Request
export async function updateBudgetRequest(token: string, spreadsheetId: string, req: BudgetRequest): Promise<void> {
  if (token === 'mock_demo_token') {
    const list = getMockData<BudgetRequest[]>('mock_db_pengajuan', []);
    const idx = list.findIndex(r => r.id === req.id);
    if (idx !== -1) {
      list[idx] = req;
      setMockData('mock_db_pengajuan', list);
    }
    return;
  }

  const rowIdx = await resolveVerifiedRowIndexForWrite(
    token,
    spreadsheetId,
    'Pengajuan',
    'UID',
    req.id,
    ['id', 'pengajuanuid'],
    'Gagal membaca data untuk update.'
  );

  if (rowIdx === -1) {
    throw new Error(`Data pengajuan dengan UID ${req.id} tidak ditemukan.`);
  }

  const nowTimestamp = req.timestamp ? formatTimestamp(req.timestamp) : formatTimestamp(new Date());
  req.timestamp = nowTimestamp;

  const sheetRowIdx = rowIdx + 1; // 1-indexed for spreadsheet
  const rowData = objectToRow(PENGAJUAN_HEADERS, {
    UID: req.id,
    UserEmail: req.userEmail,
    ManagerEmail: req.managerEmail,
    TanggalPemakaian: keepSheetDateAsPlainText(req.tanggalPemakaian),
    SiteID: req.siteId,
    JumlahPengajuan: req.jumlahPengajuan,
    Keterangan: req.keterangan,
    Status: req.status,
    ManagerActionAmount: req.managerActionAmount,
    ManagerComment: req.managerComment,
    AdminActionAmount: req.adminActionAmount,
    AdminComment: req.adminComment || '',
    CreatedAt: keepSheetDateAsPlainText(req.createdAt),
    BuktiTransferUrl: sanitizeBuktiUrlForSheets(req.buktiTransferUrl),
    BuktiTransferFileId: req.buktiTransferFileId || '',
    AdminActionTime: keepSheetDateAsPlainText(req.adminActionTime || ''),
    Timestamp: keepSheetDateAsPlainText(nowTimestamp)
  });

  const updateRes = await putSheetRowSafe(
    token,
    spreadsheetId,
    'Pengajuan',
    sheetRowIdx,
    rowData
  );

  if (!updateRes.ok) {
    throw new Error(`Gagal mengupdate pengajuan: ${await updateRes.text()}`);
  }

  patchClientHistoriesOnRequestChange('upsert', req.id, req.status);
  notifyServerHistoryCachePatched({
    spreadsheetId,
    action: 'upsert_request',
    request: { id: req.id, status: req.status, userEmail: req.userEmail }
  });
  notifyServerSyncCacheInvalidated(spreadsheetId, ['pengajuan']);
}

// Convert 0-based column index to A1 column letter (0 -> A, 14 -> O, 16 -> Q, 26 -> AA)
function colIndexToLetter(index: number): string {
  let n = Math.max(0, index);
  let letter = '';
  while (n >= 0) {
    letter = String.fromCharCode((n % 26) + 65) + letter;
    n = Math.floor(n / 26) - 1;
  }
  return letter;
}

const knownPengajuanUidsBySheet = new Map<string, Set<string>>();

function seedKnownPengajuanUids(spreadsheetId: string, uids: string[]): void {
  if (!spreadsheetId) return;
  const set = new Set<string>();
  for (const uid of uids) {
    const clean = String(uid || '').trim().toUpperCase();
    if (clean) set.add(clean);
  }
  knownPengajuanUidsBySheet.set(spreadsheetId, set);
}

const laporanHeadersCache = new Map<string, { headers: string[]; fetchedAt: number }>();
const inFlightLaporanHeaders = new Map<string, Promise<string[]>>();
const LAPORAN_HEADERS_CACHE_TTL_MS = 60 * 60 * 1000; // 60 minutes in-memory TTL
const LAPORAN_HEADERS_LOCAL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours localStorage TTL

function hasAllRequiredLaporanHeaders(headers: string[]): boolean {
  if (!Array.isArray(headers) || headers.length === 0) return false;
  const normalizeHeader = (h: string) => String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const existingNormSet = new Set(headers.map(normalizeHeader));
  for (const reqHeader of LAPORAN_HEADERS) {
    const reqNorm = normalizeHeader(reqHeader);
    const hasAlias =
      existingNormSet.has(reqNorm) ||
      (reqNorm === 'bbmverified' && (existingNormSet.has('verifikasibbm') || existingNormSet.has('bbmverification'))) ||
      (reqNorm === 'notransaksibbm' && (existingNormSet.has('notransaksi') || existingNormSet.has('nomortransaksibbm'))) ||
      (reqNorm === 'platnomorkendaraan' && existingNormSet.has('platnomor')) ||
      (reqNorm === 'isbbm' && existingNormSet.has('pengisianbbm'));
    if (!hasAlias) return false;
  }
  return true;
}

function saveLaporanHeadersCache(spreadsheetId: string, headers: string[]): void {
  const now = Date.now();
  laporanHeadersCache.set(spreadsheetId, { headers, fetchedAt: now });
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        `op_laporan_headers_v1_${spreadsheetId}`,
        JSON.stringify({ headers, fetchedAt: now })
      );
    }
  } catch {}
}

function seedLaporanHeadersFromSyncRow(spreadsheetId: string, headerRow?: any[]): void {
  if (!spreadsheetId || !Array.isArray(headerRow) || headerRow.length === 0) return;
  let lastNonEmpty = headerRow.length - 1;
  while (lastNonEmpty >= 0 && !String(headerRow[lastNonEmpty] ?? '').trim()) {
    lastNonEmpty--;
  }
  if (lastNonEmpty < 0) return;
  const liveHeaders = headerRow.slice(0, lastNonEmpty + 1).map((h) => String(h ?? '').trim());
  if (hasAllRequiredLaporanHeaders(liveHeaders)) {
    saveLaporanHeadersCache(spreadsheetId, liveHeaders);
  }
}

// Fetch actual Row 1 headers of Laporan sheet so writes always align with the live column order
// (e.g. if BBMVerified is placed in Column O, P, Q, or elsewhere), and auto-append any missing
// canonical headers (such as IsBBM, PlatNomorKendaraan, IsGenset, BBMVerified) to Row 1 so values are never dropped.
async function getLiveLaporanHeaders(token: string, spreadsheetId: string): Promise<string[]> {
  const cached = laporanHeadersCache.get(spreadsheetId);
  if (cached && Date.now() - cached.fetchedAt < LAPORAN_HEADERS_CACHE_TTL_MS) {
    return cached.headers;
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(`op_laporan_headers_v1_${spreadsheetId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          Array.isArray(parsed.headers) &&
          parsed.headers.length > 0 &&
          typeof parsed.fetchedAt === 'number' &&
          Date.now() - parsed.fetchedAt < LAPORAN_HEADERS_LOCAL_TTL_MS &&
          hasAllRequiredLaporanHeaders(parsed.headers)
        ) {
          laporanHeadersCache.set(spreadsheetId, { headers: parsed.headers, fetchedAt: Date.now() });
          return parsed.headers;
        }
      }
    }
  } catch {}

  const existingFlight = inFlightLaporanHeaders.get(spreadsheetId);
  if (existingFlight) {
    return existingFlight;
  }

  const fetchPromise = (async (): Promise<string[]> => {
    try {
      const res = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Laporan!1:1`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (res.ok) {
        const json = await res.json();
        const row0: any[] = json?.values?.[0] || [];
        if (row0.length > 0) {
          // Trim trailing empty cells while preserving interior positions
          let lastNonEmpty = row0.length - 1;
          while (lastNonEmpty >= 0 && !String(row0[lastNonEmpty] ?? '').trim()) {
            lastNonEmpty--;
          }
          if (lastNonEmpty >= 0) {
            const liveHeaders = row0.slice(0, lastNonEmpty + 1).map((h) => String(h ?? '').trim());
            const normalizeHeader = (h: string) => String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
            const existingNormSet = new Set(liveHeaders.map(normalizeHeader));

            // Check for any missing required headers from LAPORAN_HEADERS (especially IsBBM, PlatNomorKendaraan, IsGenset, BBMVerified, NoTransaksiBBM)
            let headersUpdated = false;
            for (const reqHeader of LAPORAN_HEADERS) {
              const reqNorm = normalizeHeader(reqHeader);
              const hasAlias =
                existingNormSet.has(reqNorm) ||
                (reqNorm === 'bbmverified' && (existingNormSet.has('verifikasibbm') || existingNormSet.has('bbmverification'))) ||
                (reqNorm === 'notransaksibbm' && (existingNormSet.has('notransaksi') || existingNormSet.has('nomortransaksibbm'))) ||
                (reqNorm === 'platnomorkendaraan' && existingNormSet.has('platnomor')) ||
                (reqNorm === 'isbbm' && existingNormSet.has('pengisianbbm'));
              if (!hasAlias) {
                liveHeaders.push(reqHeader);
                existingNormSet.add(reqNorm);
                headersUpdated = true;
              }
            }

            if (headersUpdated) {
              try {
                await putSheetRowSafe(token, spreadsheetId, 'Laporan', 1, liveHeaders);
              } catch (hdrUpdateErr) {
                console.warn('[getLiveLaporanHeaders] Could not auto-append missing Laporan headers to Row 1:', hdrUpdateErr);
              }
            }

            saveLaporanHeadersCache(spreadsheetId, liveHeaders);
            return liveHeaders;
          }
        }
      }
    } catch (err) {
      console.warn('[getLiveLaporanHeaders] Falling back to default LAPORAN_HEADERS:', err);
    }

    return LAPORAN_HEADERS;
  })();

  inFlightLaporanHeaders.set(spreadsheetId, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inFlightLaporanHeaders.get(spreadsheetId) === fetchPromise) {
      inFlightLaporanHeaders.delete(spreadsheetId);
    }
  }
}

function buildLaporanRowForHeaders(
  sheetHeaders: string[],
  item: UsageReportItem,
  nowTimestamp: string
): any[] {
  const cleanPlatNomor = item.isBBM
    ? String(item.platNomorKendaraan || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    : '';
  // Shared BBMVerified column stores both BBM and Non-BBM AI verification outcomes
  const cleanBbmVerified = String(
    item.bbmVerified || (!item.isBBM ? item.nonBbmVerified : '') || ''
  ).trim();
  const cleanNoTransaksiBbm = String(item.noTransaksiBBM || '').trim();
  const cleanNonBbmVerified = !item.isBBM ? String(item.nonBbmVerified || '').trim() : '';
  const cleanNonBbmDetail = !item.isBBM ? String(item.nonBbmDetail || '').trim() : '';

  const canonicalValues: Record<string, any> = {
    itemuid: item.id,
    itemid: item.id,
    uid: item.requestId,
    requestid: item.requestId,
    requestuid: item.requestId,
    tanggalpenggunaan: keepSheetDateAsPlainText(item.tanggalPenggunaan),
    tanggalnota: keepSheetDateAsPlainText(item.tanggalPenggunaan),
    tanggal: keepSheetDateAsPlainText(item.tanggalPenggunaan),
    nominal: item.nominal,
    nominalrp: item.nominal,
    jumlah: item.nominal,
    keterangan: item.keterangan,
    buktiurl: sanitizeBuktiUrlForSheets(item.buktiUrl),
    drivefileurl: sanitizeBuktiUrlForSheets(item.buktiUrl),
    urlbukti: sanitizeBuktiUrlForSheets(item.buktiUrl),
    buktifileid: item.buktiFileId,
    drivefileid: item.buktiFileId,
    fileid: item.buktiFileId,
    statusmanager: item.statusManager,
    managercomment: item.managerComment,
    catatanmanager: item.managerComment,
    statusadmin: item.statusAdmin,
    admincomment: item.adminComment,
    catatanadmin: item.adminComment,
    updatedat: keepSheetDateAsPlainText(item.updatedAt || nowTimestamp),
    timestamp: keepSheetDateAsPlainText(nowTimestamp),
    createdat: keepSheetDateAsPlainText(nowTimestamp),
    isbbm: item.isBBM ? 'TRUE' : 'FALSE',
    pengisianbbm: item.isBBM ? 'TRUE' : 'FALSE',
    platnomorkendaraan: cleanPlatNomor,
    platnomor: cleanPlatNomor,
    isgenset: item.isGenset === true ? 'TRUE' : item.isGenset === false ? 'FALSE' : '',
    bbmverified: cleanBbmVerified,
    verifikasibbm: cleanBbmVerified,
    bbmverification: cleanBbmVerified,
    notransaksibbm: cleanNoTransaksiBbm,
    notransaksi: cleanNoTransaksiBbm,
    nomortransaksibbm: cleanNoTransaksiBbm,
    nonbbmverified: cleanNonBbmVerified,
    verifikasinonbbm: cleanNonBbmVerified,
    nonbbmdetail: cleanNonBbmDetail,
    detailnonbbm: cleanNonBbmDetail,
  };

  return sheetHeaders.map((header) => {
    const norm = String(header || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!norm) return '';
    return Object.prototype.hasOwnProperty.call(canonicalValues, norm) ? canonicalValues[norm] : '';
  });
}

// Create Laporan Item
export async function createUsageItem(token: string, spreadsheetId: string, item: UsageReportItem): Promise<void> {
  if (token === 'mock_demo_token') {
    const list = getMockData<UsageReportItem[]>('mock_db_laporan', []);
    const newList = [...list, item];
    setMockData('mock_db_laporan', newList);
    return;
  }

  // Convert base64 data URL to Google Drive link if needed
  if (item.buktiUrl && (item.buktiUrl.startsWith('data:') || item.buktiUrl.includes(';base64'))) {
    const driveRes = await ensureDriveUrl(token, item.buktiUrl, `NOTA_${item.id}.jpg`);
    if (driveRes.url && !driveRes.url.startsWith('data:') && !driveRes.url.includes(';base64')) {
      item.buktiUrl = driveRes.url;
      if (driveRes.fileId) item.buktiFileId = driveRes.fileId;
    } else {
      item.buktiUrl = '';
    }
  }

  const nowTimestamp = item.timestamp ? formatTimestamp(item.timestamp) : formatTimestamp(new Date());
  item.timestamp = nowTimestamp;

  // Always read live Laporan!A:A ONCE for both exact bottom-row anchor (prevents post-archive blank gaps)
  // and live ItemUID collision check.
  let anchorRow = 1;
  let anchorVerifiedLive = false;
  try {
    const colInfo = await readSheetColAForSafeWrite(token, spreadsheetId, 'Laporan');
    anchorRow = colInfo.lastNonEmptyRow;
    anchorVerifiedLive = true;
    let finalId = String(item.id || '').trim();
    if (!finalId || colInfo.rowByIdUpper.has(finalId.toUpperCase())) {
      let candidate = `ITEM-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;
      let attempts = 0;
      while (colInfo.rowByIdUpper.has(candidate.toUpperCase()) && attempts < 20) {
        candidate = `ITEM-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;
        attempts++;
      }
      finalId = candidate;
      item.id = finalId;
    }
  } catch {
    // Keep anchorRow=1 fallback; appendSheetRowsSafe still uses INSERT_ROWS
    if (!item.id) {
      item.id = `ITEM-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;
    }
  }

  const liveHeaders = await getLiveLaporanHeaders(token, spreadsheetId);
  const rowData = buildLaporanRowForHeaders(liveHeaders, item, nowTimestamp);

  let appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'Laporan', [rowData], 'USER_ENTERED', {
    knownAnchorRow: anchorRow,
    anchorVerifiedLive
  });
  let recoveredRowIdx = -1;

  // Idempotent auto-retry: verify Col A before retrying so timeout/5xx never appends a duplicate ItemUID
  if (!appendRes.ok) {
    await new Promise(resolve => setTimeout(resolve, 600));
    try {
      const colInfo = await readSheetColAForSafeWrite(token, spreadsheetId, 'Laporan');
      const existingIdx = colInfo.rowByIdUpper.get(item.id.toUpperCase());
      if (typeof existingIdx === 'number' && existingIdx >= 1) {
        recoveredRowIdx = existingIdx;
      } else {
        appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'Laporan', [rowData], 'USER_ENTERED', {
          knownAnchorRow: colInfo.lastNonEmptyRow,
          anchorVerifiedLive: true
        });
      }
    } catch {
      appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'Laporan', [rowData], 'USER_ENTERED');
    }
  }

  if (recoveredRowIdx === -1 && !appendRes.ok) {
    throw new Error('Gagal menyimpan item laporan.');
  }

  let updatedRangeStr = '';
  let appendedRowIdx = recoveredRowIdx;
  if (recoveredRowIdx >= 1) {
    setCachedSheetRowIndex(spreadsheetId, 'Laporan', item.id, recoveredRowIdx);
  } else {
    try {
      const appendJson = await appendRes.json().catch(() => null);
      updatedRangeStr = String(appendJson?.updates?.updatedRange || '');
      appendedRowIdx = parseStartRowIndexFromUpdatedRange(updatedRangeStr);
      if (appendedRowIdx >= 1) {
        shiftOrRecordCachedRowOnInsert(spreadsheetId, 'Laporan', item.id, appendedRowIdx, 1);
      } else {
        clearSheetRowIndexCache(spreadsheetId, 'Laporan');
      }
    } catch {
      clearSheetRowIndexCache(spreadsheetId, 'Laporan');
    }
  }

  patchClientUsageCachesOnUpsert([item]);
  await notifyServerUsageCachePatched(
    {
      spreadsheetId,
      action: 'upsert',
      item,
      updatedRange: updatedRangeStr || undefined,
      rowNumber: appendedRowIdx >= 1 ? appendedRowIdx + 1 : undefined
    },
    true
  );
  notifyServerSyncCacheInvalidated(spreadsheetId, ['laporan']);
}

const LAPORAN_REVIEW_ONLY_HEADER_SET = new Set([
  'statusmanager',
  'managercomment',
  'catatanmanager',
  'statusadmin',
  'admincomment',
  'catatanadmin',
  'updatedat'
]);

const LAPORAN_AI_VERIFICATION_HEADER_SET = new Set([
  'bbmverified',
  'verifikasibbm',
  'bbmverification',
  'notransaksibbm',
  'notransaksi',
  'nomortransaksibbm',
  'nonbbmverified',
  'verifikasinonbbm',
  'nonbbmdetail',
  'detailnonbbm'
]);

function sheetColIdxToLetter(colIdx: number): string {
  let n = colIdx + 1;
  let letter = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

/**
 * Builds minimal contiguous A1 ranges for a single Laporan row so targeted writes
 * (e.g. Manager/Finance review decisions or non-receipt edits) NEVER overwrite
 * AI verification columns (`BBMVerified`, `NoTransaksiBBM`) with stale empty values.
 */
function buildTargetedLaporanColumnRanges(
  sheetHeaders: string[],
  sheetRowIdx: number,
  item: UsageReportItem,
  nowTimestamp: string,
  mode: 'REVIEW_ONLY' | 'EXCLUDE_AI_COLS'
): Array<{ range: string; values: any[][] }> {
  const fullRow = buildLaporanRowForHeaders(sheetHeaders, item, nowTimestamp);
  const includedIndices: number[] = [];

  for (let i = 0; i < sheetHeaders.length; i++) {
    const norm = String(sheetHeaders[i] || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!norm) continue;
    if (mode === 'REVIEW_ONLY') {
      if (LAPORAN_REVIEW_ONLY_HEADER_SET.has(norm)) includedIndices.push(i);
    } else {
      if (!LAPORAN_AI_VERIFICATION_HEADER_SET.has(norm)) includedIndices.push(i);
    }
  }

  if (includedIndices.length === 0) {
    return [{ range: `Laporan!${sheetRowIdx}:${sheetRowIdx}`, values: [fullRow] }];
  }

  const ranges: Array<{ range: string; values: any[][] }> = [];
  let spanStart = includedIndices[0];
  let spanEnd = includedIndices[0];

  const flushSpan = () => {
    const startCol = sheetColIdxToLetter(spanStart);
    const endCol = sheetColIdxToLetter(spanEnd);
    const range =
      spanStart === spanEnd
        ? `Laporan!${startCol}${sheetRowIdx}`
        : `Laporan!${startCol}${sheetRowIdx}:${endCol}${sheetRowIdx}`;
    ranges.push({
      range,
      values: [fullRow.slice(spanStart, spanEnd + 1)]
    });
  };

  for (let k = 1; k < includedIndices.length; k++) {
    const curr = includedIndices[k];
    if (curr === spanEnd + 1) {
      spanEnd = curr;
    } else {
      flushSpan();
      spanStart = curr;
      spanEnd = curr;
    }
  }
  flushSpan();
  return ranges;
}

// Update Laporan Item
export async function updateUsageItem(
  token: string,
  spreadsheetId: string,
  item: UsageReportItem,
  options?: { preserveAiColumnsIfEmpty?: boolean }
): Promise<void> {
  if (token === 'mock_demo_token') {
    const list = getMockData<UsageReportItem[]>('mock_db_laporan', []);
    const idx = list.findIndex(i => i.id === item.id);
    if (idx !== -1) {
      list[idx] = item;
      setMockData('mock_db_laporan', list);
    }
    return;
  }

  const [rowIdx, liveHeaders] = await Promise.all([
    resolveVerifiedRowIndexForWrite(
      token,
      spreadsheetId,
      'Laporan',
      'ItemUID',
      item.id,
      ['id', 'item_uid'],
      'Gagal membaca data laporan untuk update.'
    ),
    getLiveLaporanHeaders(token, spreadsheetId)
  ]);

  if (rowIdx === -1) {
    throw new Error(`Data item laporan dengan ItemUID ${item.id} tidak ditemukan.`);
  }

  const nowTimestamp = item.timestamp ? formatTimestamp(item.timestamp) : formatTimestamp(new Date());
  item.timestamp = nowTimestamp;

  const sheetRowIdx = rowIdx + 1;
  const shouldSkipAiCols =
    Boolean(options?.preserveAiColumnsIfEmpty) &&
    !String(item.bbmVerified || '').trim() &&
    !String(item.nonBbmVerified || '').trim() &&
    !String(item.noTransaksiBBM || '').trim();

  if (shouldSkipAiCols) {
    const targetedRanges = buildTargetedLaporanColumnRanges(
      liveHeaders,
      sheetRowIdx,
      item,
      nowTimestamp,
      'EXCLUDE_AI_COLS'
    );
    const updateBatch = await executeChunkedValuesBatchUpdate(
      token,
      spreadsheetId,
      targetedRanges,
      'USER_ENTERED',
      liveHeaders.length > 0 ? { sheetTitle: 'Laporan', minColumns: liveHeaders.length } : undefined
    );
    if (!updateBatch.ok) {
      throw new Error('Gagal mengupdate item laporan.');
    }
  } else {
    const rowData = buildLaporanRowForHeaders(liveHeaders, item, nowTimestamp);
    const updateRes = await putSheetRowSafe(
      token,
      spreadsheetId,
      'Laporan',
      sheetRowIdx,
      rowData
    );

    if (!updateRes.ok) {
      throw new Error('Gagal mengupdate item laporan.');
    }
  }

  patchClientUsageCachesOnUpsert([item], { preserveAiWhenEmpty: shouldSkipAiCols });
  notifyServerUsageCachePatched({
    spreadsheetId,
    action: 'upsert',
    item,
    rowNumber: sheetRowIdx
  });
  notifyServerSyncCacheInvalidated(spreadsheetId, ['laporan']);
}

// Batch Update multiple Laporan Items (and optionally 1 parent Pengajuan row atomically in the same
// verify batchGet + write values:batchUpdate, cutting Google Sheets API calls by ~50% per review session).
export async function batchUpdateUsageItems(
  token: string,
  spreadsheetId: string,
  items: UsageReportItem[],
  options?: { reviewOnly?: boolean; updatedRequest?: BudgetRequest }
): Promise<void> {
  const updatedRequest = options?.updatedRequest;
  if ((!items || items.length === 0) && !updatedRequest) return;
  if (!items || items.length === 0) {
    if (updatedRequest) {
      await updateBudgetRequest(token, spreadsheetId, updatedRequest);
    }
    return;
  }
  const reviewOnly = Boolean(options?.reviewOnly);
  if (items.length === 1 && !reviewOnly && !updatedRequest) {
    return updateUsageItem(token, spreadsheetId, items[0]);
  }

  if (token === 'mock_demo_token') {
    const list = getMockData<UsageReportItem[]>('mock_db_laporan', []);
    const byId = new Map(items.map(it => [it.id, it]));
    const updatedList = list.map(existing => byId.get(existing.id) || existing);
    setMockData('mock_db_laporan', updatedList);
    if (updatedRequest) {
      await updateBudgetRequest(token, spreadsheetId, updatedRequest);
    }
    return;
  }

  // 1. Check in-memory row index map first; only read Laporan!A:A if any item is missing from cache
  const rowIndexMap = new Map<string, number>();
  let hasCacheMiss = false;
  for (const item of items) {
    const idLower = String(item.id || '').trim().toLowerCase();
    const cachedRowIdx = idLower ? getCachedSheetRowIndex(spreadsheetId, 'Laporan', idLower) : -1;
    if (cachedRowIdx !== -1) {
      rowIndexMap.set(idLower, cachedRowIdx);
    } else {
      hasCacheMiss = true;
    }
  }

  // Optionally piggyback parent Pengajuan row verification into the SAME batchGet
  let verifiedRequestRowIdx = -1;
  let shouldVerifyRequestInBatch = false;
  let candidateRequestRowIdx = -1;
  if (updatedRequest?.id) {
    const cachedReqIdx = getCachedSheetRowIndex(spreadsheetId, 'Pengajuan', updatedRequest.id);
    if (cachedReqIdx >= 1) {
      candidateRequestRowIdx = cachedReqIdx;
      if (isSheetRowRecentlyLiveVerified(spreadsheetId, 'Pengajuan', updatedRequest.id, cachedReqIdx)) {
        verifiedRequestRowIdx = cachedReqIdx;
      } else {
        shouldVerifyRequestInBatch = true;
      }
    }
  }

  const liveHeadersPromise = getLiveLaporanHeaders(token, spreadsheetId);

  // Verify-Before-Write Guard for cached rows: batch-check live Col A IDs (Laporan + optional Pengajuan) in 1 single batchGet
  if ((!hasCacheMiss && items.length > 0) || shouldVerifyRequestInBatch) {
    const checkRanges: string[] = [];
    const checkedItemIndices: number[] = [];
    if (!hasCacheMiss && items.length > 0) {
      for (let idx = 0; idx < items.length; idx++) {
        const idLower = String(items[idx].id || '').trim().toLowerCase();
        const rIdx = rowIndexMap.get(idLower);
        if (typeof rIdx === 'number' && rIdx >= 1) {
          checkRanges.push(`ranges=${encodeURIComponent(`Laporan!A${rIdx + 1}`)}`);
          checkedItemIndices.push(idx);
        }
      }
    }
    const reqCheckPosition = shouldVerifyRequestInBatch && candidateRequestRowIdx >= 1 ? checkRanges.length : -1;
    if (reqCheckPosition !== -1) {
      checkRanges.push(`ranges=${encodeURIComponent(`Pengajuan!A${candidateRequestRowIdx + 1}`)}`);
    }

    if (checkRanges.length > 0) {
      const verifyRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${checkRanges.join('&')}`,
        { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } }
      );
      if (verifyRes.status === 401) {
        throw new Error('[HTTP 401] Request had invalid authentication credentials.');
      }
      if (!verifyRes.ok) {
        if (!hasCacheMiss) hasCacheMiss = true;
      } else {
        const verifyJson = await verifyRes.json();
        const ranges: any[] = Array.isArray(verifyJson?.valueRanges) ? verifyJson.valueRanges : [];
        for (let k = 0; k < checkedItemIndices.length; k++) {
          const itemIdx = checkedItemIndices[k];
          const expectedUpper = String(items[itemIdx].id || '').trim().toUpperCase();
          const liveCellUpper = String(ranges[k]?.values?.[0]?.[0] ?? '').trim().toUpperCase();
          if (liveCellUpper !== expectedUpper) {
            console.warn(
              `[batchUpdateUsageItems] Stale cached row detected for ${expectedUpper} (found "${liveCellUpper}"); re-scanning Laporan!A:A.`
            );
            clearSheetRowIndexCache(spreadsheetId, 'Laporan');
            hasCacheMiss = true;
            break;
          }
        }
        if (reqCheckPosition !== -1 && updatedRequest) {
          const expectedReqUpper = String(updatedRequest.id || '').trim().toUpperCase();
          const liveReqCellUpper = String(ranges[reqCheckPosition]?.values?.[0]?.[0] ?? '').trim().toUpperCase();
          if (liveReqCellUpper === expectedReqUpper) {
            verifiedRequestRowIdx = candidateRequestRowIdx;
            markSheetRowLiveVerified(spreadsheetId, 'Pengajuan', updatedRequest.id, candidateRequestRowIdx);
          } else {
            console.warn(
              `[batchUpdateUsageItems] Stale cached Pengajuan row ${candidateRequestRowIdx + 1} for ${expectedReqUpper} (found "${liveReqCellUpper}"); falling back to live scan.`
            );
            clearSheetRowIndexCache(spreadsheetId, 'Pengajuan');
          }
        }
      }
    }
  }

  if (hasCacheMiss) {
    const colARes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Laporan!A:A`,
      { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } }
    );
    if (colARes.status === 401) {
      throw new Error('[HTTP 401] Request had invalid authentication credentials.');
    }
    if (!colARes.ok) {
      throw new Error('Gagal membaca daftar baris laporan untuk batch update.');
    }

    const colAData = await colARes.json();
    const colARows: any[][] = colAData.values || [];
    rowIndexMap.clear();

    const colAHeaderNorm = String(colARows[0]?.[0] || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (['itemuid', 'id', 'item_uid', 'itemid'].includes(colAHeaderNorm)) {
      seedSheetRowIndexFromColA(spreadsheetId, 'Laporan', colARows);
    }

    for (let i = 1; i < colARows.length; i++) {
      const cellId = String(colARows[i]?.[0] || '').trim().toLowerCase();
      if (cellId) {
        rowIndexMap.set(cellId, i);
      }
    }
  }

  const liveHeaders = await liveHeadersPromise;
  const batchData: Array<{ range: string; values: any[][] }> = [];
  const unmatchedItems: UsageReportItem[] = [];

  for (const item of items) {
    const foundRowIdx = rowIndexMap.get(String(item.id || '').trim().toLowerCase());
    if (foundRowIdx === undefined) {
      unmatchedItems.push(item);
      continue;
    }

    const nowTimestamp = item.timestamp ? formatTimestamp(item.timestamp) : formatTimestamp(new Date());
    item.timestamp = nowTimestamp;

    const sheetRowIdx = foundRowIdx + 1;
    if (reviewOnly) {
      batchData.push(
        ...buildTargetedLaporanColumnRanges(liveHeaders, sheetRowIdx, item, nowTimestamp, 'REVIEW_ONLY')
      );
    } else {
      const rowData = buildLaporanRowForHeaders(liveHeaders, item, nowTimestamp);
      batchData.push({
        range: `Laporan!${sheetRowIdx}:${sheetRowIdx}`,
        values: [rowData]
      });
    }
  }

  // Piggyback verified parent Pengajuan row into the SAME values:batchUpdate request (saves 1 PUT request)
  let requestIncludedInBatch = false;
  if (updatedRequest && verifiedRequestRowIdx >= 1) {
    const reqNowTimestamp = updatedRequest.timestamp
      ? formatTimestamp(updatedRequest.timestamp)
      : formatTimestamp(new Date());
    updatedRequest.timestamp = reqNowTimestamp;
    const reqSheetRowIdx = verifiedRequestRowIdx + 1;
    const reqRowData = objectToRow(PENGAJUAN_HEADERS, {
      UID: updatedRequest.id,
      UserEmail: updatedRequest.userEmail,
      ManagerEmail: updatedRequest.managerEmail,
      TanggalPemakaian: keepSheetDateAsPlainText(updatedRequest.tanggalPemakaian),
      SiteID: updatedRequest.siteId,
      JumlahPengajuan: updatedRequest.jumlahPengajuan,
      Keterangan: updatedRequest.keterangan,
      Status: updatedRequest.status,
      ManagerActionAmount: updatedRequest.managerActionAmount,
      ManagerComment: updatedRequest.managerComment,
      AdminActionAmount: updatedRequest.adminActionAmount,
      AdminComment: updatedRequest.adminComment || '',
      CreatedAt: keepSheetDateAsPlainText(updatedRequest.createdAt),
      BuktiTransferUrl: sanitizeBuktiUrlForSheets(updatedRequest.buktiTransferUrl),
      BuktiTransferFileId: updatedRequest.buktiTransferFileId || '',
      AdminActionTime: keepSheetDateAsPlainText(updatedRequest.adminActionTime || ''),
      Timestamp: keepSheetDateAsPlainText(reqNowTimestamp)
    });
    batchData.push({
      range: `Pengajuan!${reqSheetRowIdx}:${reqSheetRowIdx}`,
      values: [reqRowData]
    });
    requestIncludedInBatch = true;
  }

  // 2. Commit matched rows via bounded chunked values:batchUpdate (eliminates 25s monolith spikes)
  if (batchData.length > 0) {
    const batchResult = await executeChunkedValuesBatchUpdate(
      token,
      spreadsheetId,
      batchData,
      'USER_ENTERED',
      liveHeaders.length > 0 ? { sheetTitle: 'Laporan', minColumns: liveHeaders.length } : undefined
    );

    if (!batchResult.ok) {
      throw new Error('Gagal menyimpan batch update item laporan ke Google Sheets.');
    }
  }

  // 3. Fallback individually only for any item whose ID wasn't in column A
  for (const unmatched of unmatchedItems) {
    await updateUsageItem(token, spreadsheetId, unmatched, {
      preserveAiColumnsIfEmpty: reviewOnly
    });
  }

  patchClientUsageCachesOnUpsert(items, { preserveAiWhenEmpty: reviewOnly });
  notifyServerUsageCachePatched({
    spreadsheetId,
    action: 'batch_upsert',
    items
  });
  notifyServerSyncCacheInvalidated(spreadsheetId, ['laporan']);

  // 4. Finalize parent Pengajuan update (either notify caches if already committed in batch, or fallback to updateBudgetRequest)
  if (updatedRequest) {
    if (requestIncludedInBatch) {
      patchClientHistoriesOnRequestChange('upsert', updatedRequest.id, updatedRequest.status);
      notifyServerHistoryCachePatched({
        spreadsheetId,
        action: 'upsert_request',
        request: { id: updatedRequest.id, status: updatedRequest.status, userEmail: updatedRequest.userEmail }
      });
      notifyServerSyncCacheInvalidated(spreadsheetId, ['pengajuan']);
    } else {
      await updateBudgetRequest(token, spreadsheetId, updatedRequest);
    }
  }
}

// Delete Laporan Item
export async function deleteUsageItem(token: string, spreadsheetId: string, itemId: string): Promise<void> {
  if (token === 'mock_demo_token') {
    const list = getMockData<UsageReportItem[]>('mock_db_laporan', []);
    const newList = list.filter(i => i.id !== itemId);
    setMockData('mock_db_laporan', newList);
    return;
  }

  const rowIdx = await resolveVerifiedRowIndexForWrite(
    token,
    spreadsheetId,
    'Laporan',
    'ItemUID',
    itemId,
    ['id', 'item_uid'],
    'Gagal membaca data laporan untuk menghapus.'
  );

  if (rowIdx === -1) {
    throw new Error(`Data item laporan dengan ItemUID ${itemId} tidak ditemukan.`);
  }

  const sheetRowIdx = rowIdx + 1;

  // Clear the values of this row and reset cache so subsequent writes re-verify safely
  const clearRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Laporan!${sheetRowIdx}:${sheetRowIdx}:clear`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`
    }
  });

  if (!clearRes.ok) {
    throw new Error('Gagal menghapus item laporan.');
  }

  deleteCachedSheetRowIndex(spreadsheetId, 'Laporan', itemId);
  clearSheetRowIndexCache(spreadsheetId, 'Laporan');
  patchClientUsageCachesOnDelete(itemId);
  notifyServerUsageCachePatched({
    spreadsheetId,
    action: 'delete',
    itemId
  });
  notifyServerSyncCacheInvalidated(spreadsheetId, ['laporan']);
}

// Delete Budget Request (Pengajuan UID)
export async function deleteBudgetRequest(token: string, spreadsheetId: string, requestId: string): Promise<void> {
  if (token === 'mock_demo_token') {
    const list = getMockData<BudgetRequest[]>('mock_db_pengajuan', defaultRequests);
    const newList = list.filter(r => r.id !== requestId);
    setMockData('mock_db_pengajuan', newList);
    return;
  }

  const rowIdx = await resolveVerifiedRowIndexForWrite(
    token,
    spreadsheetId,
    'Pengajuan',
    'UID',
    requestId,
    ['id', 'request_uid', 'requestid', 'uid'],
    'Gagal membaca data pengajuan untuk menghapus.'
  );

  if (rowIdx === -1) {
    console.warn(`Data pengajuan dengan UID ${requestId} tidak ditemukan saat penghapusan.`);
    return;
  }

  const sheetRowIdx = rowIdx + 1;

  // Clear the row in Pengajuan sheet and reset cache so subsequent writes re-verify safely
  const clearRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Pengajuan!${sheetRowIdx}:${sheetRowIdx}:clear`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`
    }
  });

  if (!clearRes.ok) {
    throw new Error('Gagal menghapus pengajuan UID di database.');
  }

  deleteCachedSheetRowIndex(spreadsheetId, 'Pengajuan', requestId);
  clearSheetRowIndexCache(spreadsheetId, 'Pengajuan');
  patchClientHistoriesOnRequestChange('delete', requestId);
  notifyServerHistoryCachePatched({
    spreadsheetId,
    action: 'delete_request',
    requestId
  });
  notifyServerSyncCacheInvalidated(spreadsheetId, ['pengajuan']);
}

const ACTIVITY_HEADERS_LOCAL_TTL_MS = 24 * 60 * 60 * 1000;

function hasRequiredActivityHeaders(headerRow?: any[]): boolean {
  if (!Array.isArray(headerRow) || headerRow.length < ACTIVITY_HEADERS.length) return false;
  const hasVerdictHeader = headerRow.some(
    (h: any) => String(h).toLowerCase().includes('recapture') || String(h).toLowerCase().includes('verdict')
  );
  const hasBackupVerifiedHeader = headerRow.some(
    (h: any) => String(h).trim().toLowerCase().replace(/\s+/g, '') === 'backupverified'
  );
  return hasVerdictHeader && hasBackupVerifiedHeader;
}

function seedActivityHeadersVerifiedFromSyncRow(spreadsheetId: string, headerRow?: any[]): void {
  if (!spreadsheetId || !hasRequiredActivityHeaders(headerRow)) return;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(`op_activity_headers_verified_v3_${spreadsheetId}`, 'true');
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`op_activity_headers_verified_v4_${spreadsheetId}`, String(Date.now()));
    }
  } catch {}
}

// Create User Activity
export async function createUserActivity(token: string, spreadsheetId: string, activity: UserActivity): Promise<void> {
  if (token === 'mock_demo_token') {
    const list = getMockData<UserActivity[]>('mock_db_kegiatan', []);
    const todayStr = activity.tanggal.replace(/-/g, '');
    let finalId = activity.id;
    let isUnique = !list.some(a => a.id.toUpperCase() === finalId.toUpperCase());
    while (!isUnique) {
      const randomDigits = Math.floor(1000 + Math.random() * 9000);
      finalId = `ACT-${todayStr}-${randomDigits}`;
      isUnique = !list.some(a => a.id.toUpperCase() === finalId.toUpperCase());
    }
    activity.id = finalId;
    const newList = [activity, ...list];
    setMockData('mock_db_kegiatan', newList);
    return;
  }

  // Real sync - read Activity!A:A ONCE for both ID collision check AND exact append anchor row
  let anchorRow = 1;
  let anchorVerifiedLive = false;
  try {
    const colInfo = await readSheetColAForSafeWrite(token, spreadsheetId, 'Activity');
    anchorRow = colInfo.lastNonEmptyRow;
    anchorVerifiedLive = true;
    const todayStr = activity.tanggal.replace(/-/g, '');
    let finalId = activity.id;
    let attempts = 0;
    while (colInfo.rowByIdUpper.has(String(finalId || '').trim().toUpperCase()) && attempts < 25) {
      const randomDigits = Math.floor(1000 + Math.random() * 9000);
      finalId = `ACT-${todayStr}-${randomDigits}`;
      attempts++;
    }
    activity.id = finalId;
  } catch {
    // Fallback to anchorRow=1 (still uses INSERT_ROWS)
  }

  // Convert base64 data URL to Google Drive link if needed
  if (activity.buktiUrl && (activity.buktiUrl.startsWith('data:') || activity.buktiUrl.includes(';base64'))) {
    const driveRes = await ensureDriveUrl(token, activity.buktiUrl, `KEGIATAN_${activity.id}.jpg`);
    if (driveRes.url && !driveRes.url.startsWith('data:') && !driveRes.url.includes(';base64')) {
      activity.buktiUrl = driveRes.url;
      if (driveRes.fileId) activity.buktiFileId = driveRes.fileId;
    } else {
      activity.buktiUrl = '';
    }
  }

  const nowTimestamp = activity.timestamp || new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  activity.timestamp = nowTimestamp;

  const rowData = objectToRow(ACTIVITY_HEADERS, {
    ActivityID: activity.id,
    UserEmail: activity.userEmail,
    Tanggal: activity.tanggal,
    CreatedAt: activity.createdAt || nowTimestamp,
    SiteID: activity.siteId,
    SiteName: activity.siteName,
    CoordinatesDb: activity.coordinatesDb,
    CoordinatesActual: activity.coordinatesActual,
    Keterangan: activity.keterangan,
    BuktiUrl: sanitizeBuktiUrlForSheets(activity.buktiUrl),
    BuktiFileId: activity.buktiFileId || '',
    IndikasiFake: activity.indikasiFake ? 'TRUE' : 'FALSE',
    FakeReason: activity.fakeReason || '',
    AiRecaptureVerdict: activity.aiRecaptureVerdict || '',
    AiRecaptureConfidence: activity.aiRecaptureConfidence !== undefined ? activity.aiRecaptureConfidence : '',
    AiRecaptureSummary: activity.aiRecaptureSummary || '',
    AiRecaptureIndicators: activity.aiRecaptureIndicators || '',
    AiRecaptureCheckedAt: activity.aiRecaptureCheckedAt || '',
    Timestamp: nowTimestamp,
    JenisKendaraan: activity.jenisKendaraan || '',
    PlatNomor: (activity.platNomor || '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
    IsBackup: activity.isBackup === true ? 'TRUE' : activity.isBackup === false ? 'FALSE' : '',
    BackupVerified: activity.backupVerified === true ? 'TRUE' : activity.backupVerified === false ? 'FALSE' : ''
  });

  let appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'Activity', [rowData], 'RAW', {
    knownAnchorRow: anchorRow,
    anchorVerifiedLive
  });
  let recoveredRowIdx = -1;

  // Idempotent auto-retry: check Col A before retrying so timeout/5xx never appends a duplicate ActivityID
  if (!appendRes.ok) {
    await new Promise(resolve => setTimeout(resolve, 600));
    try {
      const colInfo = await readSheetColAForSafeWrite(token, spreadsheetId, 'Activity');
      const existingIdx = colInfo.rowByIdUpper.get(activity.id.toUpperCase());
      if (typeof existingIdx === 'number' && existingIdx >= 1) {
        recoveredRowIdx = existingIdx;
      } else {
        appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'Activity', [rowData], 'RAW', {
          knownAnchorRow: colInfo.lastNonEmptyRow,
          anchorVerifiedLive: true
        });
      }
    } catch {
      appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'Activity', [rowData], 'RAW');
    }
  }

  if (recoveredRowIdx === -1 && !appendRes.ok) {
    const txt = await appendRes.text();
    throw new Error(`Gagal menyimpan kegiatan: ${txt}`);
  }

  if (recoveredRowIdx >= 1) {
    setCachedSheetRowIndex(spreadsheetId, 'Activity', activity.id, recoveredRowIdx);
  } else {
    try {
      const appendJson = await appendRes.json().catch(() => null);
      const appendedRowIdx = parseStartRowIndexFromUpdatedRange(appendJson?.updates?.updatedRange);
      if (appendedRowIdx >= 1) {
        shiftOrRecordCachedRowOnInsert(spreadsheetId, 'Activity', activity.id, appendedRowIdx, 1);
      } else {
        clearSheetRowIndexCache(spreadsheetId, 'Activity');
      }
    } catch {
      clearSheetRowIndexCache(spreadsheetId, 'Activity');
    }
  }
}

// Update User Activity (e.g. AI Screen Recapture results, corrections, etc.)
export async function updateUserActivity(token: string, spreadsheetId: string, activity: UserActivity): Promise<void> {
  if (token === 'mock_demo_token') {
    const list = getMockData<UserActivity[]>('mock_db_kegiatan', []);
    const idx = list.findIndex(a => a.id.toUpperCase() === activity.id.toUpperCase());
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...activity };
      setMockData('mock_db_kegiatan', list);
    }
    return;
  }

  // Ensure headers once per 24h if row 1 does not have the 23 columns (A..W)
  const activityHeaderSessionKey = `op_activity_headers_verified_v3_${spreadsheetId}`;
  const activityHeaderLocalKey = `op_activity_headers_verified_v4_${spreadsheetId}`;
  let activityHeadersAlreadyVerified = false;
  try {
    activityHeadersAlreadyVerified =
      typeof sessionStorage !== 'undefined' && sessionStorage.getItem(activityHeaderSessionKey) === 'true';
    if (!activityHeadersAlreadyVerified && typeof localStorage !== 'undefined') {
      const verifiedTs = Number(localStorage.getItem(activityHeaderLocalKey) || 0);
      if (verifiedTs > 0 && Date.now() - verifiedTs < ACTIVITY_HEADERS_LOCAL_TTL_MS) {
        activityHeadersAlreadyVerified = true;
        try {
          sessionStorage.setItem(activityHeaderSessionKey, 'true');
        } catch {}
      }
    }
  } catch {}

  if (!activityHeadersAlreadyVerified) {
    try {
      const headerCheckRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Activity!1:1`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (headerCheckRes.ok) {
        const headerData = await headerCheckRes.json();
        const existingHeaders = headerData.values?.[0] || [];
        if (!hasRequiredActivityHeaders(existingHeaders)) {
          await putSheetRowSafe(token, spreadsheetId, 'Activity', 1, ACTIVITY_HEADERS);
        }
        try {
          sessionStorage.setItem(activityHeaderSessionKey, 'true');
          localStorage.setItem(activityHeaderLocalKey, String(Date.now()));
        } catch {}
      }
    } catch (headerErr) {
      console.warn('Could not auto-verify Activity headers:', headerErr);
    }
  }

  const rowIdx = await resolveVerifiedRowIndexForWrite(
    token,
    spreadsheetId,
    'Activity',
    'ActivityID',
    activity.id,
    ['id', 'activity_id'],
    'Gagal membaca data kegiatan untuk update.'
  );

  if (rowIdx === -1) {
    throw new Error(`Data kegiatan dengan ActivityID ${activity.id} tidak ditemukan di Google Sheets.`);
  }

  const nowTimestamp = activity.timestamp || new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  activity.timestamp = nowTimestamp;

  const sheetRowIdx = rowIdx + 1;
  const rowData = objectToRow(ACTIVITY_HEADERS, {
    ActivityID: activity.id,
    UserEmail: activity.userEmail,
    Tanggal: activity.tanggal,
    CreatedAt: activity.createdAt || nowTimestamp,
    SiteID: activity.siteId,
    SiteName: activity.siteName,
    CoordinatesDb: activity.coordinatesDb,
    CoordinatesActual: activity.coordinatesActual,
    Keterangan: activity.keterangan,
    BuktiUrl: activity.buktiUrl,
    BuktiFileId: activity.buktiFileId || '',
    IndikasiFake: activity.indikasiFake ? 'TRUE' : 'FALSE',
    FakeReason: activity.fakeReason || '',
    AiRecaptureVerdict: activity.aiRecaptureVerdict || '',
    AiRecaptureConfidence: activity.aiRecaptureConfidence !== undefined ? activity.aiRecaptureConfidence : '',
    AiRecaptureSummary: activity.aiRecaptureSummary || '',
    AiRecaptureIndicators: activity.aiRecaptureIndicators || '',
    AiRecaptureCheckedAt: activity.aiRecaptureCheckedAt || '',
    Timestamp: nowTimestamp,
    JenisKendaraan: activity.jenisKendaraan || '',
    PlatNomor: (activity.platNomor || '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
    IsBackup: activity.isBackup === true ? 'TRUE' : activity.isBackup === false ? 'FALSE' : '',
    BackupVerified: activity.backupVerified === true ? 'TRUE' : activity.backupVerified === false ? 'FALSE' : ''
  });

  const updateRes = await putSheetRowSafe(
    token,
    spreadsheetId,
    'Activity',
    sheetRowIdx,
    rowData,
    'RAW'
  );

  if (updateRes.status === 401) {
    throw new Error('[HTTP 401] Request had invalid authentication credentials.');
  }

  if (!updateRes.ok) {
    const txt = await updateRes.text();
    throw new Error(`Gagal mengupdate data kegiatan di database: ${txt}`);
  }
}

// Create Reset Device Log
export async function createResetDeviceLog(token: string, spreadsheetId: string, log: ResetDeviceLog): Promise<void> {
  if (token === 'mock_demo_token') {
    const existing = getMockData<ResetDeviceLog[]>('mock_db_reset_device_log', []);
    setMockData('mock_db_reset_device_log', [log, ...existing]);
    return;
  }
  const rowData = objectToRow(RESET_DEVICE_LOG_HEADERS, {
    LogID: log.id,
    Timestamp: log.timestamp,
    AdminEmail: log.adminEmail,
    AdminNama: log.adminNama,
    TargetUserEmail: log.targetUserEmail,
    TargetUserNama: log.targetUserNama,
    OldDeviceId: log.oldDeviceId,
    Keterangan: log.keterangan
  });

  const appendRes = await appendSheetRowsSafe(token, spreadsheetId, 'ResetDeviceLog', [rowData], 'RAW');

  if (appendRes.status === 401) {
    throw new Error('[HTTP 401] Request had invalid authentication credentials.');
  }

  if (!appendRes.ok) {
    const txt = await appendRes.text();
    throw new Error(`Gagal menyimpan Riwayat Reset Device ID: ${txt}`);
  }
  notifyServerSyncCacheInvalidated(spreadsheetId, ['resetDeviceLog']);
}

// Create single Item Review History
export async function createItemReviewHistory(token: string, spreadsheetId: string, log: ItemReviewHistory): Promise<void> {
  return createBatchItemReviewHistories(token, spreadsheetId, [log]);
}

// Create batch Item Review Histories
export async function createBatchItemReviewHistories(token: string, spreadsheetId: string, logs: ItemReviewHistory[]): Promise<void> {
  if (logs.length === 0) return;
  if (token === 'mock_demo_token') {
    const existing = getMockData<ItemReviewHistory[]>('mock_db_item_review_history', []);
    setMockData('mock_db_item_review_history', [...logs, ...existing]);
    return;
  }

  for (const log of logs) {
    if (log.buktiUrl && (log.buktiUrl.startsWith('data:') || log.buktiUrl.includes(';base64'))) {
      const driveRes = await ensureDriveUrl(token, log.buktiUrl, `SNAPSHOT_${log.id}.jpg`);
      if (driveRes.url && !driveRes.url.startsWith('data:') && !driveRes.url.includes(';base64')) {
        log.buktiUrl = driveRes.url;
        if (driveRes.fileId) log.buktiFileId = driveRes.fileId;
      } else {
        log.buktiUrl = '';
      }
    }
  }

  const rowsData = logs.map(log => objectToRow(ITEM_REVIEW_HISTORY_HEADERS, {
    HistoryID: log.id,
    ItemUID: log.itemUid,
    RequestUID: log.requestUid,
    Timestamp: keepSheetDateAsPlainText(log.timestamp),
    ActorRole: log.actorRole,
    ActorEmail: log.actorEmail,
    ActorNama: log.actorNama,
    ActionType: log.actionType,
    Status: log.status,
    Catatan: log.catatan,
    TanggalPenggunaan: keepSheetDateAsPlainText(log.tanggalPenggunaan),
    Nominal: log.nominal,
    Keterangan: log.keterangan,
    BuktiFileId: log.buktiFileId || '',
    BuktiUrl: sanitizeBuktiUrlForSheets(log.buktiUrl)
  }));

  const historySheetTitle = await resolveHistorySheetTitle(token, spreadsheetId);
  let rowsToAppend = rowsData;
  let logsToAppend = logs;
  let anchorRow = 0;
  let anchorVerifiedLive = false;

  try {
    const colInfo = await readSheetColAForSafeWrite(token, spreadsheetId, historySheetTitle);
    anchorRow = colInfo.lastNonEmptyRow;
    anchorVerifiedLive = true;
    const filteredPairs = logs
      .map((log, i) => ({ log, row: rowsData[i] }))
      .filter(({ log }) => !log.id || !colInfo.rowByIdUpper.has(log.id.toUpperCase()));
    if (filteredPairs.length === 0) {
      patchClientHistoriesOnAppend(logs);
      return;
    }
    logsToAppend = filteredPairs.map(p => p.log);
    rowsToAppend = filteredPairs.map(p => p.row);
  } catch {
    anchorRow = 0;
    anchorVerifiedLive = false;
  }

  let appendRes = await appendSheetRowsSafe(
    token,
    spreadsheetId,
    historySheetTitle,
    rowsToAppend,
    'USER_ENTERED',
    anchorVerifiedLive && anchorRow >= 1 ? { knownAnchorRow: anchorRow, anchorVerifiedLive: true } : undefined
  );

  if (!appendRes.ok && appendRes.status !== 401) {
    await new Promise(resolve => setTimeout(resolve, 600));
    try {
      const colInfo = await readSheetColAForSafeWrite(token, spreadsheetId, historySheetTitle);
      const remainingPairs = logsToAppend
        .map((log, i) => ({ log, row: rowsToAppend[i] }))
        .filter(({ log }) => !log.id || !colInfo.rowByIdUpper.has(log.id.toUpperCase()));
      if (remainingPairs.length === 0) {
        patchClientHistoriesOnAppend(logs);
        return;
      }
      appendRes = await appendSheetRowsSafe(
        token,
        spreadsheetId,
        historySheetTitle,
        remainingPairs.map(p => p.row),
        'USER_ENTERED',
        { knownAnchorRow: colInfo.lastNonEmptyRow, anchorVerifiedLive: true }
      );
    } catch {
      appendRes = await appendSheetRowsSafe(token, spreadsheetId, historySheetTitle, rowsToAppend, 'USER_ENTERED');
    }
  }

  if (appendRes.status === 401) {
    throw new Error('[HTTP 401] Request had invalid authentication credentials.');
  }

  if (!appendRes.ok) {
    const txt = await appendRes.text();
    throw new Error(`Gagal menyimpan Riwayat Review Item: ${txt}`);
  }

  // Patch client and server on-demand history cache in-place (OPTIMASI-1: 0 Google Sheets re-fetches)
  patchClientHistoriesOnAppend(logs);
  notifyServerHistoryCachePatched({
    spreadsheetId,
    action: 'append_histories',
    histories: logs
  });
}

// Purge orphan ItemReviewHistory entries that do not correspond to any valid BudgetRequest or UsageReportItem
export async function purgeOrphanItemReviewHistories(
  token: string,
  spreadsheetId: string,
  validRequestIds: Set<string>,
  validUsageItemIds: Set<string>
): Promise<{ purgedCount: number; remainingCount: number }> {
  if (token === 'mock_demo_token') {
    const existing = getMockData<ItemReviewHistory[]>('mock_db_item_review_history', []);
    const valid = existing.filter(h => 
      (h.requestUid && validRequestIds.has(h.requestUid)) ||
      (h.itemUid && (validUsageItemIds.has(h.itemUid) || validRequestIds.has(h.itemUid)))
    );
    const purgedCount = existing.length - valid.length;
    setMockData('mock_db_item_review_history', valid);
    return { purgedCount, remainingCount: valid.length };
  }

  // Fetch current histories directly from Google Sheets
  const currentHistories = await fetchItemReviewHistories(token, spreadsheetId);
  const validHistories = currentHistories.filter(h => 
    (h.requestUid && validRequestIds.has(h.requestUid)) ||
    (h.itemUid && (validUsageItemIds.has(h.itemUid) || validRequestIds.has(h.itemUid)))
  );

  const purgedCount = currentHistories.length - validHistories.length;
  if (purgedCount === 0) {
    return { purgedCount: 0, remainingCount: currentHistories.length };
  }

  const historySheetTitle = await resolveHistorySheetTitle(token, spreadsheetId);
  const formattedSheet = formatA1SheetRange(historySheetTitle);
  let oldRowCount = currentHistories.length + 1;
  try {
    const colInfo = await readSheetColAForSafeWrite(token, spreadsheetId, historySheetTitle);
    oldRowCount = Math.max(oldRowCount, colInfo.lastNonEmptyRow);
  } catch {}

  // Non-destructive compaction: write valid histories FIRST starting at Row 2,
  // and ONLY clear leftover trailing rows after the write succeeds (prevents total data loss on failure).
  if (validHistories.length > 0) {
    const rowsData = validHistories.map(log =>
      objectToRow(ITEM_REVIEW_HISTORY_HEADERS, {
        HistoryID: log.id,
        ItemUID: log.itemUid,
        RequestUID: log.requestUid,
        Timestamp: keepSheetDateAsPlainText(log.timestamp),
        ActorRole: log.actorRole,
        ActorEmail: log.actorEmail,
        ActorNama: log.actorNama,
        ActionType: log.actionType,
        Status: log.status,
        Catatan: log.catatan,
        TanggalPenggunaan: keepSheetDateAsPlainText(log.tanggalPenggunaan),
        Nominal: log.nominal,
        Keterangan: log.keterangan,
        BuktiFileId: log.buktiFileId || '',
        BuktiUrl: sanitizeBuktiUrlForSheets(log.buktiUrl)
      })
    );
    const writeEndRow = validHistories.length + 1;
    const writeRange = encodeURIComponent(`${formattedSheet}!A2:O${writeEndRow}`);
    const putRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${writeRange}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ values: rowsData })
      }
    );
    if (!putRes.ok) {
      const txt = await putRes.text();
      throw new Error(`Gagal menulis ulang data valid ${historySheetTitle} saat pembersihan orphan: ${txt}`);
    }
  }

  const tailStartRow = validHistories.length + 2;
  if (tailStartRow <= oldRowCount) {
    const clearRange = encodeURIComponent(`${formattedSheet}!A${tailStartRow}:O${oldRowCount}`);
    const clearRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${clearRange}:clear`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    });
    if (!clearRes.ok) {
      const txt = await clearRes.text();
      throw new Error(`Gagal membersihkan sisa baris lama ${historySheetTitle}: ${txt}`);
    }
  }

  return { purgedCount, remainingCount: validHistories.length };
}

// Save profile
export async function saveUserProfile(token: string, spreadsheetId: string, profile: UserProfile): Promise<void> {
  if (token === 'mock_demo_token') {
    const list = getMockData<UserProfile[]>('mock_db_users', []);
    const idx = list.findIndex(p => p.email.toLowerCase() === profile.email.toLowerCase());
    const updatedProfile = {
      ...profile,
      userId: profile.userId || (profile.email ? profile.email.split('@')[0] : `user_${Date.now()}`),
      password: profile.password || '',
      aksesBBM: !!profile.aksesBBM,
      mobile: !!profile.mobile,
      deviceId: profile.deviceId || '',
      isSupervisor: !!profile.isSupervisor
    };
    if (idx !== -1) {
      list[idx] = updatedProfile;
    } else {
      list.push(updatedProfile);
    }
    setMockData('mock_db_users', list);
    return;
  }

  // Read Users (unbounded tab name so it never fails with HTTP 400 if column count < 14)
  const usersRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Users`,
    {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    }
  );
  if (usersRes.status === 401) {
    throw new Error('[HTTP 401] Token Google API expired atau tidak valid.');
  }
  if (!usersRes.ok) {
    throw new Error(`[Google Sheets HTTP ${usersRes.status}] Gagal membaca tabel Users untuk penyimpanan profil.`);
  }
  const usersData = await usersRes.json();
  const rawUserRows: any[][] = usersData.values || [];
  const profiles = parseSheetRows<UserProfile>(USERS_HEADERS, rawUserRows, mapToUserProfile);
  const existingIdx = profiles.findIndex(p => p.email.toLowerCase() === profile.email.toLowerCase());

  let finalPassword = profile.password ? profile.password.trim() : '';
  if (!finalPassword && existingIdx !== -1) {
    const rawRow = rawUserRows[existingIdx + 1];
    if (rawRow && rawRow[1] !== undefined) {
      finalPassword = String(rawRow[1]).trim();
    }
  }

  const rowData = objectToRow(USERS_HEADERS, {
    UserID: profile.userId || (profile.email ? profile.email.split('@')[0] : `user_${Date.now()}`),
    Password: finalPassword,
    Nama: profile.nama || '',
    Email: profile.email,
    Role: profile.role,
    ManagerEmail: profile.managerEmail,
    Divisi: profile.divisi,
    SubDivisi: profile.subDivisi || '',
    AksesBBM: profile.aksesBBM ? 'TRUE' : 'FALSE',
    Mobile: profile.mobile ? 'TRUE' : 'FALSE',
    DeviceID: profile.deviceId || '',
    FotoProfile: profile.fotoProfile || '',
    FotoProfileFileId: profile.fotoProfileFileId || '',
    PushSubscriptions: profile.pushSubscriptions || (existingIdx !== -1 ? profiles[existingIdx].pushSubscriptions || '' : '')
  });

  // Preserve Column O (index 14) and any extra live columns, and write IsSupervisor to its live header column (default Column P / index 15)
  const liveHeaderRow = (rawUserRows[0] || []).map((h: any) => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
  const liveSupColIdx = liveHeaderRow.findIndex(norm => norm === 'issupervisor' || norm.startsWith('issupervisor') || norm === 'supervisor');
  const targetSupColIdx = liveSupColIdx !== -1 ? liveSupColIdx : 15; // Column P (0-based index 15)
  const existingRawRow = existingIdx !== -1 ? (rawUserRows[existingIdx + 1] || []) : [];

  const desiredLen = Math.max(rowData.length, existingRawRow.length, targetSupColIdx + 1);
  while (rowData.length < desiredLen) {
    const colIdx = rowData.length;
    rowData.push(colIdx < existingRawRow.length && existingRawRow[colIdx] !== undefined ? existingRawRow[colIdx] : '');
  }
  const hasExplicitIsSupervisor = profile.isSupervisor !== undefined;
  if (hasExplicitIsSupervisor) {
    rowData[targetSupColIdx] = profile.isSupervisor ? 'TRUE' : 'FALSE';
  } else if (existingIdx !== -1 && existingRawRow[targetSupColIdx] !== undefined) {
    rowData[targetSupColIdx] = existingRawRow[targetSupColIdx];
  } else {
    rowData[targetSupColIdx] = 'FALSE';
  }

  if (existingIdx !== -1) {
    // Row is at existingIdx + 2 (since header is row 1, and index is 0-based index of slice(1))
    const sheetRowIdx = existingIdx + 2;
    await putSheetRowSafe(token, spreadsheetId, 'Users', sheetRowIdx, rowData);
  } else {
    // Append strictly after live last non-empty row already read from Users
    let liveLastUserRow = 1;
    for (let i = 0; i < rawUserRows.length; i++) {
      if (String(rawUserRows[i]?.[0] ?? '').trim() || String(rawUserRows[i]?.[3] ?? '').trim()) {
        liveLastUserRow = i + 1;
      }
    }
    await appendSheetRowsSafe(token, spreadsheetId, 'Users', [rowData], 'USER_ENTERED', {
      knownAnchorRow: liveLastUserRow,
      anchorVerifiedLive: true
    });
  }

  // Invalidate backend Users/Role & shared sync caches immediately after any profile change
  if (typeof window !== 'undefined') {
    fetch('/api/auth/invalidate-users-cache', { method: 'POST' }).catch(() => {});
  }
  notifyServerSyncCacheInvalidated(spreadsheetId, ['users']);
}

/**
 * Saves or updates Web Push Subscription directly to Column N (PushSubscriptions) in Users sheet.
 */
export async function saveUserPushSubscriptionToSheet(
  token: string,
  spreadsheetId: string,
  email: string,
  subscription: object | string,
  options?: { userAgent?: string; deviceId?: string }
): Promise<boolean> {
  if (!email || !spreadsheetId || !token) return false;

  if (token === 'mock_demo_token') {
    const list = getMockData<UserProfile[]>('mock_db_users', []);
    const idx = list.findIndex(p => p.email.toLowerCase() === email.toLowerCase());
    if (idx !== -1) {
      list[idx].pushSubscriptions = typeof subscription === 'string' ? subscription : JSON.stringify(subscription);
      setMockData('mock_db_users', list);
    }
    return true;
  }

  try {
    const profiles = await fetchProfiles(token, spreadsheetId);
    const existingIdx = profiles.findIndex(p => p.email.toLowerCase() === email.toLowerCase());
    if (existingIdx === -1) {
      console.warn('[PushToSheets] User not found in Users sheet:', email);
      return false;
    }

    const sheetRowIdx = existingIdx + 2;
    const existingSubRaw = profiles[existingIdx].pushSubscriptions || '';

    // Parse existing subscriptions or start new list
    let subsList: any[] = [];
    if (existingSubRaw) {
      try {
        const parsed = JSON.parse(existingSubRaw);
        if (Array.isArray(parsed)) {
          subsList = parsed;
        } else if (parsed && typeof parsed === 'object') {
          subsList = [parsed];
        }
      } catch {
        // Not valid JSON, ignore
      }
    }

    const newSubObj = typeof subscription === 'string' ? JSON.parse(subscription) : subscription;
    const endpoint = (newSubObj as any)?.endpoint;
    const newP256dh = String((newSubObj as any)?.keys?.p256dh || '');
    const newAuth = String((newSubObj as any)?.keys?.auth || '');

    // Skip redundant PUT Users!N when exact endpoint + keys are already stored in Users sheet
    const alreadyIdentical = Boolean(
      endpoint &&
      subsList.some(
        s =>
          s?.endpoint === endpoint &&
          String(s?.keys?.p256dh || '') === newP256dh &&
          String(s?.keys?.auth || '') === newAuth
      )
    );
    if (alreadyIdentical) {
      return true;
    }

    // Filter out same endpoint if exists, then add updated
    subsList = subsList.filter(s => s?.endpoint !== endpoint);
    subsList.push({
      ...newSubObj,
      userAgent: options?.userAgent || (typeof navigator !== 'undefined' ? navigator.userAgent : ''),
      deviceId: options?.deviceId || profiles[existingIdx].deviceId || '',
      updatedAt: new Date().toISOString()
    });

    const subString = JSON.stringify(subsList);

    // Write to Column N (PushSubscriptions) with automatic grid expansion if Users sheet has < 14 columns
    const doPutColN = () =>
      fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Users!N${sheetRowIdx}?valueInputOption=USER_ENTERED`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          values: [[subString]]
        })
      });

    let res = await doPutColN();
    if (res.status === 400) {
      const expanded = await expandSheetGridColumnsIfNeeded(token, spreadsheetId, 'Users', 14);
      if (expanded) {
        res = await doPutColN();
      }
    }

    if (!res.ok) {
      console.warn('[PushToSheets] Failed to write to Column N:', res.status, res.statusText);
      return false;
    }

    // Update in-memory profile
    profiles[existingIdx].pushSubscriptions = subString;
    return true;
  } catch (err) {
    console.error('[PushToSheets] Error saving push subscription to sheet:', err);
    return false;
  }
}

// Parse raw spreadsheet rows into SiteInfo list
export function parseSitesRows(rows: any[][]): SiteInfo[] {
  if (!rows || rows.length === 0) return [];

  // Determine if the first row is a header row
  const firstRowHasHeaders = rows[0].some((val: any) => {
    const s = String(val).toLowerCase();
    return s.includes('id') || s.includes('nama') || s.includes('name') || s.includes('lat') || s.includes('lon') || s.includes('koordinat');
  });

  let dataRows = rows;
  let idIdx = 0;
  let nameIdx = 1;
  let latIdx = 2;
  let lonIdx = 3;

  if (firstRowHasHeaders) {
    const headers = rows[0].map((h: any) => String(h).trim().toLowerCase());

    const foundIdIdx = headers.findIndex((h: string) => h === 'siteid' || h === 'id' || h.includes('siteid') || h.includes('site id') || h.includes('id'));
    if (foundIdIdx !== -1) idIdx = foundIdIdx;

    const foundNameIdx = headers.findIndex((h: string) => h === 'sitename' || h === 'name' || h.includes('sitename') || h.includes('site name') || h.includes('nama') || h.includes('name'));
    if (foundNameIdx !== -1) nameIdx = foundNameIdx;

    const foundLatIdx = headers.findIndex((h: string) => h === 'lat' || h === 'latitude' || h.includes('lat'));
    if (foundLatIdx !== -1) latIdx = foundLatIdx;

    const foundLonIdx = headers.findIndex((h: string) => h === 'lon' || h === 'longitude' || h.includes('lon') || h.includes('lng') || h.includes('long'));
    if (foundLonIdx !== -1) lonIdx = foundLonIdx;

    dataRows = rows.slice(1);
  }

  const sitesList = dataRows.map((row: any[]) => {
    const siteId = String(row[idIdx] !== undefined ? row[idIdx] : '').trim();
    const siteName = String(row[nameIdx] !== undefined ? row[nameIdx] : '').trim();

    const latVal = String(row[latIdx] !== undefined ? row[latIdx] : '').trim();
    const lonVal = String(row[lonIdx] !== undefined ? row[lonIdx] : '').trim();

    let coordinates = '';
    if (latVal && lonVal) {
      coordinates = `${latVal}, ${lonVal}`;
    } else {
      coordinates = latVal || lonVal;
    }

    return {
      siteId,
      siteName,
      coordinates
    };
  }).filter(s => s.siteId !== '');

  // Deduplicate sites by siteId (case-insensitive) to prevent duplicate key errors and inconsistent site lookups
  const uniqueSitesMap = new Map<string, SiteInfo>();
  for (const site of sitesList) {
    const key = site.siteId.toUpperCase();
    if (!uniqueSitesMap.has(key)) {
      uniqueSitesMap.set(key, site);
    } else {
      const existing = uniqueSitesMap.get(key)!;
      if ((!existing.coordinates && site.coordinates) || (!existing.siteName && site.siteName)) {
        uniqueSitesMap.set(key, {
          ...existing,
          siteName: existing.siteName || site.siteName,
          coordinates: existing.coordinates || site.coordinates
        });
      }
    }
  }
  return Array.from(uniqueSitesMap.values());
}

// Fetch Sites from SiteID Sheet
export async function fetchSites(token: string, spreadsheetId: string): Promise<SiteInfo[]> {
  if (token === 'mock_demo_token') {
    return getMockData<SiteInfo[]>('mock_db_sites', [
      { siteId: 'JKT-SOUTH-02', siteName: 'Depotel JKT South 02', coordinates: '-6.2088, 106.8456' },
      { siteId: 'SITE-A', siteName: 'Site Alfa Jakarta', coordinates: '-6.1751, 106.8272' },
      { siteId: 'SITE-B', siteName: 'Site Bravo Surabaya', coordinates: '-7.2575, 112.7521' },
      { siteId: 'SITE-C', siteName: 'Site Charlie Medan', coordinates: '3.5952, 98.6722' }
    ]);
  }

  return runDedupedInFlightRead(`SiteID:${spreadsheetId}:${token.slice(-12)}`, async () => {
    try {
      // 1. Lightly resolve spreadsheet sheet titles using cached metadata
      const titles = await resolveSpreadsheetSheetTitles(token, spreadsheetId, false);

      let resolvedTitle = 'SiteID'; // default fallback
      if (titles && titles.length > 0) {
        const found = titles.find(t => {
          const clean = t.trim().toLowerCase().replace(/[\s_-]/g, '');
          return clean === 'siteid' || clean === 'site';
        });
        if (found) {
          resolvedTitle = found;
        } else {
          // Neither SiteID nor Site exists on this spreadsheet — return cached sites without firing a 400 request
          return [];
        }
      }

      // 2. Fetch all sheet values
      const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(formatA1SheetRange(resolvedTitle))}`, {
        headers: { Authorization: `Bearer ${token}` }
      });

      if (res.status === 401) {
        throw new Error('[HTTP 401] Request had invalid authentication credentials.');
      }

      if (!res.ok) {
        console.warn(`Gagal membaca sheet "${resolvedTitle}". Pastikan sheet tersebut ada di Google Sheet.`);
        return [];
      }

      const data = await res.json();
      if (!data.values || data.values.length === 0) {
        return [];
      }

      return parseSitesRows(data.values);
    } catch (err: any) {
      console.warn('Kendala membaca sheet SiteID dari Google Sheet, mencoba menggunakan data cache lokal:', err?.message || err);
      try {
        if (typeof window !== 'undefined') {
          const cached = localStorage.getItem('op_app_cached_sites');
          if (cached) {
            const parsed = JSON.parse(cached);
            if (Array.isArray(parsed) && parsed.length > 0) {
              console.log(`Fallback: Memuat ${parsed.length} SiteID dari cache lokal.`);
              return parsed;
            }
          }
        }
      } catch (cacheErr) {
        // Ignore cache parse error
      }
      return [];
    }
  });
}


