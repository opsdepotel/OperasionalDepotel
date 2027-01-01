/**
 * Server-side Database Archiving Engine (Financial & Non-Financial) + View-Only Archive Reader.
 *
 * Safeguards:
 * - Strict separation between NON_FINANCIAL (>60 days: Activity, ResetDeviceLog)
 *   and FINANCIAL (>60 days CLOSED / CANCELLED UIDs with linked Laporan, ItemReviewHistory, KategoriLaporan).
 * - Mandatory Per-User & Global Zero-Diff Balance Verification before removing ANY financial row.
 * - Synthetic Carry-Forward rows (`ADJ-CF-*`, `siteId: 'ADJUSTMENT'`, `jumlahPengajuan: 0`) preserve
 *   locked Operational Balance formulas (`Total Transfer + Total Adjustment - Total Laporan Disetujui`)
 *   with Rp 0 drift, and are never re-archived so Opsi B cumulative roll-up stays exact across unlimited batches.
 * - Copy-First -> Verify-Archive-Written -> Compact-Active-Tabs -> Persist-ArchiveMeta sequence guarantees
 *   zero data loss on transient network/API errors.
 * - All writes use `valueInputOption=RAW` to prevent spreadsheet formula injection.
 */

import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import { invalidateUsageCache } from './usageRoutes.js';
import { invalidateHistoryCache } from './historyRoutes.js';
import {
  KATEGORI_LAPORAN_HEADERS,
  KATEGORI_LAPORAN_SHEET,
  invalidateKategoriRowsCache
} from './kategoriLaporanService.js';
import {
  bumpMasterCacheVersion,
  getMasterCacheVersions,
  invalidateServerSyncCache
} from './syncRoutes.js';
import {
  deleteSharedServerCache,
  getSharedServerCache,
  setSharedServerCache
} from './firestoreServerCache.js';
import {
  ArchiveBatchMeta,
  ArchiveCarryForwardPreviewItem,
  ArchiveCategoryType,
  ArchiveExecuteResult,
  ArchivePreviewResult,
  ArchiveRollupSummary,
  ArchiveScheduleMode,
  ArchiveTargetFilePreview,
  ArchivedActivityRecord,
  ArchivedBudgetRequestRecord,
  BudgetRequest,
  ItemReviewHistory,
  ItemStatus,
  RequestStatus,
  Role,
  UsageReportItem,
  UserActivity
} from '../types.js';

export const ARCHIVE_META_SHEET = 'ArchiveMeta';
const DEFAULT_BACKUP_FOLDER_ID = '1RZHDhcGEdrEu1S1OJh24Za1qkxfU-1kE';
const ARCHIVE_META_HEADERS = [
  'ArchiveID',
  'Type',
  'CutoffDate',
  'MinAgeDays',
  'ExecutedAt',
  'ExecutedBy',
  'ArchiveSpreadsheetId',
  'ArchiveFileName',
  'ArchiveWebUrl',
  'RowCountsJson',
  'ArchivedTotalPengajuan',
  'ArchivedTotalTransferred',
  'ArchivedTotalClosed',
  'CarryForwardCount',
  'CarryForwardTotal',
  'ArchivedClosedCount',
  'ArchivedCancelledCount',
  'ZeroDiffVerified',
  'Status',
  'Notes'
];

const PENGAJUAN_DEFAULT_HEADERS = [
  'UID', 'UserEmail', 'ManagerEmail', 'TanggalPemakaian', 'SiteID',
  'JumlahPengajuan', 'Keterangan', 'Status', 'ManagerActionAmount',
  'ManagerComment', 'AdminActionAmount', 'AdminComment', 'CreatedAt', 'BuktiTransferUrl', 'BuktiTransferFileId',
  'AdminActionTime', 'Timestamp'
];

const LAPORAN_DEFAULT_HEADERS = [
  'ItemUID', 'UID', 'TanggalPenggunaan', 'Nominal', 'Keterangan',
  'BuktiUrl', 'BuktiFileId', 'StatusManager', 'ManagerComment',
  'StatusAdmin', 'AdminComment', 'UpdatedAt', 'Timestamp',
  'IsBBM', 'PlatNomorKendaraan', 'IsGenset', 'BBMVerified', 'NoTransaksiBBM'
];

const ITEM_REVIEW_HISTORY_DEFAULT_HEADERS = [
  'HistoryID', 'ItemUID', 'RequestUID', 'Timestamp', 'ActorRole', 'ActorEmail', 'ActorNama',
  'ActionType', 'Status', 'Catatan', 'TanggalPenggunaan', 'Nominal', 'Keterangan', 'BuktiFileId', 'BuktiUrl'
];

const ACTIVITY_DEFAULT_HEADERS = [
  'ActivityID', 'UserEmail', 'Tanggal', 'CreatedAt', 'SiteID', 'SiteName', 'CoordinatesDb', 'CoordinatesActual',
  'Keterangan', 'BuktiUrl', 'BuktiFileId', 'IndikasiFake', 'FakeReason',
  'AiRecaptureVerdict', 'AiRecaptureConfidence', 'AiRecaptureSummary', 'AiRecaptureIndicators', 'AiRecaptureCheckedAt',
  'Timestamp', 'JenisKendaraan', 'PlatNomor', 'IsBackup', 'BackupVerified'
];

const RESET_DEVICE_LOG_DEFAULT_HEADERS = [
  'LogID', 'Timestamp', 'AdminEmail', 'AdminNama', 'TargetUserEmail', 'TargetUserNama', 'OldDeviceId', 'Keterangan'
];

const ARCHIVE_META_RAM_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours RAM TTL (ArchiveMeta only changes on explicit Admin archive execute)
const ARCHIVE_META_SHARED_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours Firestore TTL (invalidated immediately on executeArchiveOperation)
const ARCHIVE_READ_RAM_TTL_MS = 10 * 60 * 1000;
const USERS_SUBORDINATE_TTL_MS = 5 * 60 * 1000;
const CHUNK_MAX_ROWS = 2_500;
const CHUNK_MAX_BYTES = 1_500 * 1024; // ~1.5 MB per Sheets write request (reduces write quota usage by ~6-7x)
const CHUNK_PACING_DELAY_MS = 250;
const TRANSIENT_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

const archiveSummaryRamCache = new Map<string, { summary: ArchiveRollupSummary; cachedAt: number }>();
const archiveFinancialDataCache = new Map<
  string,
  {
    requests: ArchivedBudgetRequestRecord[];
    usageItemsByUid: Map<string, UsageReportItem[]>;
    historiesByUid: Map<string, ItemReviewHistory[]>;
    cachedAt: number;
  }
>();
const archiveActivityDataCache = new Map<
  string,
  {
    activities: ArchivedActivityRecord[];
    cachedAt: number;
  }
>();
const managerSubordinatesCache = new Map<
  string,
  { map: Map<string, Set<string>>; divisiByEmail: Map<string, string>; cachedAt: number }
>();
const activeArchiveLocks = new Set<string>();

function getArchiveMetaSharedKey(spreadsheetId: string): string {
  return `archive_meta_${spreadsheetId.trim()}`;
}

export function invalidateArchiveCaches(spreadsheetId?: string): void {
  if (!spreadsheetId) {
    const keys = Array.from(archiveSummaryRamCache.keys());
    archiveSummaryRamCache.clear();
    archiveFinancialDataCache.clear();
    archiveActivityDataCache.clear();
    for (const sid of keys) {
      void deleteSharedServerCache(getArchiveMetaSharedKey(sid));
    }
    return;
  }
  archiveSummaryRamCache.delete(spreadsheetId);
  archiveFinancialDataCache.clear();
  archiveActivityDataCache.clear();
  void deleteSharedServerCache(getArchiveMetaSharedKey(spreadsheetId));
}

function normalizeHeaderKey(h: unknown): string {
  return String(h ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function buildHeaderIndexMap(headerRow: any[]): Map<string, number> {
  const map = new Map<string, number>();
  if (!Array.isArray(headerRow)) return map;
  headerRow.forEach((h, i) => {
    const key = normalizeHeaderKey(h);
    if (key && !map.has(key)) map.set(key, i);
  });
  return map;
}

function getCell(row: any[], colMap: Map<string, number>, keys: string[], fallbackIdx: number): any {
  for (const k of keys) {
    const idx = colMap.get(k);
    if (idx !== undefined && idx < row.length) return row[idx];
  }
  if (fallbackIdx >= 0 && fallbackIdx < row.length) return row[fallbackIdx];
  return '';
}

function parseNumeric(val: any): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const raw = String(val ?? '').trim();
  if (!raw) return 0;
  const direct = Number(raw);
  if (Number.isFinite(direct)) return direct;
  const cleaned = raw.replace(/[^0-9,.-]/g, '');
  if (!cleaned) return 0;
  if (/^\-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(cleaned)) {
    const num = Number(cleaned.replace(/\./g, '').replace(',', '.'));
    return Number.isFinite(num) ? num : 0;
  }
  const fallback = Number(cleaned.replace(/,/g, ''));
  return Number.isFinite(fallback) ? fallback : 0;
}

function colIndexToLetter(zeroBasedIndex: number): string {
  let n = zeroBasedIndex + 1;
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result || 'A';
}

function getJakartaNowParts(): {
  ymd: string;
  timestamp: string;
  year: string;
  todayMidnightUtcMs: number;
} {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).formatToParts(now);
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    const hh = map.hour === '24' ? '00' : map.hour || '00';
    const ymd = `${map.year}-${map.month}-${map.day}`;
    const todayMidnightUtcMs = Date.UTC(
      parseInt(map.year, 10),
      parseInt(map.month, 10) - 1,
      parseInt(map.day, 10)
    );
    return {
      ymd,
      timestamp: `${ymd} ${hh}:${map.minute}:${map.second}`,
      year: map.year,
      todayMidnightUtcMs
    };
  } catch {
    const ymd = now.toISOString().slice(0, 10);
    return {
      ymd,
      timestamp: now.toISOString().replace('T', ' ').slice(0, 19),
      year: ymd.slice(0, 4),
      todayMidnightUtcMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    };
  }
}

function computeCutoffYmd(minAgeDays: number): { cutoffDate: string; todayMidnightUtcMs: number } {
  const { todayMidnightUtcMs } = getJakartaNowParts();
  const cutoffMs = todayMidnightUtcMs - minAgeDays * 86_400_000;
  const d = new Date(cutoffMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return { cutoffDate: `${y}-${m}-${day}`, todayMidnightUtcMs };
}

/**
 * Parses YYYY-MM-DD, DD/MM/YYYY, DD/MM/YYYY, HH.mm.ss, ISO timestamps, or Excel serial dates
 * into a UTC midnight day timestamp (ms) so ageDays comparison is strictly date-consistent.
 */
export function parseAnyDateToUtcDayMs(input: unknown): number | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number' && Number.isFinite(input) && input > 25000 && input < 80000) {
    // Google Sheets / Excel serial date (days since 1899-12-30)
    const utcMs = Date.UTC(1899, 11, 30) + Math.floor(input) * 86_400_000;
    return utcMs;
  }
  const str = String(input).trim();
  if (!str) return null;

  // Stringified Google Sheets / Excel serial number (from UNFORMATTED_VALUE stringified rows)
  if (/^\d{5}(?:\.\d+)?$/.test(str)) {
    const serial = Number(str);
    if (Number.isFinite(serial) && serial > 25000 && serial < 80000) {
      return Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000;
    }
  }

  // YYYY-MM-DD ...
  const ymd = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (ymd) {
    const y = parseInt(ymd[1], 10);
    const m = parseInt(ymd[2], 10);
    const d = parseInt(ymd[3], 10);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return Date.UTC(y, m - 1, d);
    }
  }

  // DD/MM/YYYY or D-M-YYYY (Indonesian locale format)
  const dmy = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmy) {
    const d = parseInt(dmy[1], 10);
    const m = parseInt(dmy[2], 10);
    const y = parseInt(dmy[3], 10);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return Date.UTC(y, m - 1, d);
    }
  }

  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
  }
  return null;
}

function getAgeDays(dateMs: number | null, todayMidnightUtcMs: number): number {
  if (dateMs === null) return -1;
  return Math.floor((todayMidnightUtcMs - dateMs) / 86_400_000);
}

function utcDayMsToYmd(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function utcDayMsToYear(ms: number): string {
  return String(new Date(ms).getUTCFullYear());
}

function normalizePlatForArchive(raw: unknown): string {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function isTruthySheetFlag(raw: unknown): boolean {
  const v = String(raw ?? '').trim().toUpperCase();
  return v === 'TRUE' || v === '1' || v === 'YES' || v === 'YA';
}

interface ArchiveOperationOptions {
  mode?: ArchiveScheduleMode;
  targetYear?: number;
}

interface ResolvedArchiveOptions {
  mode: ArchiveScheduleMode;
  minAgeDays: number;
  targetYear?: number;
  cutoffDate: string;
  todayMidnightUtcMs: number;
  currentYearStr: string;
}

function resolveArchiveOptions(
  minAgeDays: number,
  options?: ArchiveOperationOptions
): ResolvedArchiveOptions {
  const nowParts = getJakartaNowParts();
  const mode: ArchiveScheduleMode = options?.mode === 'ANNUAL' ? 'ANNUAL' : 'BIMONTHLY';

  if (mode === 'ANNUAL') {
    const fallbackYear = parseInt(nowParts.year, 10) || new Date().getUTCFullYear();
    const safeYear =
      typeof options?.targetYear === 'number' &&
      Number.isInteger(options.targetYear) &&
      options.targetYear >= 2020 &&
      options.targetYear <= 2100
        ? options.targetYear
        : fallbackYear;
    return {
      mode: 'ANNUAL',
      minAgeDays: 0,
      targetYear: safeYear,
      cutoffDate: `${safeYear}-12-31`,
      todayMidnightUtcMs: nowParts.todayMidnightUtcMs,
      currentYearStr: nowParts.year
    };
  }

  const safeDays = Math.max(1, Math.min(3650, Math.floor(minAgeDays || 60)));
  const { cutoffDate, todayMidnightUtcMs } = computeCutoffYmd(safeDays);
  return {
    mode: 'BIMONTHLY',
    minAgeDays: safeDays,
    targetYear: undefined,
    cutoffDate,
    todayMidnightUtcMs,
    currentYearStr: nowParts.year
  };
}

// Locked BBM Duren Sawit exclusion helpers (identical to AGENTS.md & DashboardStats.tsx)
function isBbmDurenSawitRequest(req: { id?: string; siteId?: string; keterangan?: string }): boolean {
  const uid = String(req.id || '').trim().toUpperCase();
  const siteId = String(req.siteId || '').trim().toUpperCase();
  const ket = String(req.keterangan || '').trim().toUpperCase();
  return (
    uid.startsWith('BBMDS') ||
    uid.startsWith('BBM_DURENSAWIT') ||
    uid.startsWith('TFDS') ||
    siteId === 'OPT-DUREN SAWIT' ||
    siteId === 'BBM DUREN SAWIT' ||
    siteId.includes('DUREN SAWIT') ||
    ket.includes('DUREN SAWIT')
  );
}

function isBbmDurenSawitUsageItem(
  item: { requestId?: string; keterangan?: string },
  bbmReqIdsUpper: Set<string>
): boolean {
  const reqId = String(item.requestId || '').trim().toUpperCase();
  const ket = String(item.keterangan || '').trim().toUpperCase();
  return (
    bbmReqIdsUpper.has(reqId) ||
    reqId.startsWith('BBMDS') ||
    reqId.startsWith('BBM_DURENSAWIT') ||
    reqId.startsWith('TFDS') ||
    ket.includes('DUREN SAWIT')
  );
}

function isSyntheticCarryForwardId(id: string): boolean {
  return String(id || '').trim().toUpperCase().startsWith('ADJ-CF-');
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  timeoutMs = 20_000,
  maxRetries = 2
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const effectiveMaxRetries = res.status === 429 ? Math.max(maxRetries, 4) : maxRetries;
    if (!TRANSIENT_STATUS_CODES.has(res.status) || attempt >= effectiveMaxRetries) {
      return res;
    }

    let delayMs: number;
    if (res.status === 429) {
      const retryAfterRaw = res.headers.get('retry-after');
      const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN;
      if (Number.isFinite(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 45) {
        delayMs = Math.ceil(retryAfterSec * 1000) + 300;
      } else {
        const schedule = [3_000, 6_000, 12_000, 20_000];
        const base = schedule[Math.min(attempt, schedule.length - 1)];
        delayMs = base + Math.floor(Math.random() * 600);
      }
      console.warn(
        `[ArchiveService] Google API HTTP 429 rate-limited; waiting ${delayMs}ms before retry ${attempt + 1}/${effectiveMaxRetries}`
      );
    } else {
      const schedule = [800, 2_000, 4_000, 7_000];
      delayMs = schedule[Math.min(attempt, schedule.length - 1)];
    }

    attempt++;
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

async function getSpreadsheetTabsMeta(
  token: string,
  spreadsheetId: string
): Promise<Array<{ title: string; sheetId: number; rowCount: number; columnCount: number }>> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=${encodeURIComponent(
    'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))'
  )}`;
  const res = await fetchWithRetry(url, {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gagal membaca metadata spreadsheet [${res.status}]: ${errText.slice(0, 220)}`);
  }
  const json: any = await res.json();
  const sheets: any[] = Array.isArray(json?.sheets) ? json.sheets : [];
  return sheets.map(s => ({
    title: String(s?.properties?.title || ''),
    sheetId: Number(s?.properties?.sheetId ?? 0),
    rowCount: Number(s?.properties?.gridProperties?.rowCount ?? 1000),
    columnCount: Number(s?.properties?.gridProperties?.columnCount ?? 26)
  }));
}

async function batchGetTabsRaw(
  token: string,
  spreadsheetId: string,
  tabNames: string[]
): Promise<Record<string, any[][]>> {
  const out: Record<string, any[][]> = {};
  if (tabNames.length === 0) return out;

  const qs = tabNames.map(t => `ranges=${encodeURIComponent(t)}`).join('&');
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${qs}&valueRenderOption=UNFORMATTED_VALUE`;
  const res = await fetchWithRetry(url, {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${token}` }
  }, 25_000);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gagal membaca tab spreadsheet [${res.status}]: ${errText.slice(0, 240)}`);
  }
  const json: any = await res.json();
  const ranges: any[] = Array.isArray(json?.valueRanges) ? json.valueRanges : [];
  tabNames.forEach((name, idx) => {
    const vals = ranges[idx]?.values;
    out[name] = Array.isArray(vals) ? vals : [];
  });
  return out;
}

async function ensureTabsAndHeaders(
  token: string,
  spreadsheetId: string,
  tabSpecs: Array<{ title: string; headers: string[] }>
): Promise<void> {
  const existingTabs = await getSpreadsheetTabsMeta(token, spreadsheetId);
  const existingMap = new Map(existingTabs.map(t => [t.title.toLowerCase(), t]));
  const addRequests: any[] = [];

  for (const spec of tabSpecs) {
    if (!existingMap.has(spec.title.toLowerCase())) {
      addRequests.push({
        addSheet: {
          properties: {
            title: spec.title,
            gridProperties: { rowCount: 1000, columnCount: Math.max(26, spec.headers.length + 2) }
          }
        }
      });
    }
  }

  if (addRequests.length > 0) {
    const addRes = await fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ requests: addRequests })
      }
    );
    if (!addRes.ok) {
      const errText = await addRes.text().catch(() => '');
      if (!/already exists/i.test(errText)) {
        throw new Error(`Gagal membuat tab arsip [${addRes.status}]: ${errText.slice(0, 220)}`);
      }
    }
  }

  // Verify row 1 headers on target tabs
  const headerRanges = tabSpecs.map(s => `${s.title}!1:1`);
  const qs = headerRanges.map(r => `ranges=${encodeURIComponent(r)}`).join('&');
  const headRes = await fetchWithRetry(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${qs}`,
    {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    }
  );
  const headJson: any = headRes.ok ? await headRes.json().catch(() => null) : null;
  const valueRanges: any[] = Array.isArray(headJson?.valueRanges) ? headJson.valueRanges : [];
  const headerUpdates: Array<{ range: string; majorDimension: 'ROWS'; values: any[][] }> = [];

  tabSpecs.forEach((spec, idx) => {
    const firstRow: any[] = Array.isArray(valueRanges[idx]?.values?.[0]) ? valueRanges[idx].values[0] : [];
    if (firstRow.length === 0) {
      const lastCol = colIndexToLetter(spec.headers.length - 1);
      headerUpdates.push({
        range: `${spec.title}!A1:${lastCol}1`,
        majorDimension: 'ROWS',
        values: [spec.headers]
      });
    }
  });

  if (headerUpdates.length > 0) {
    const putRes = await fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          valueInputOption: 'RAW',
          data: headerUpdates
        })
      }
    );
    if (!putRes.ok) {
      const errText = await putRes.text().catch(() => '');
      throw new Error(`Gagal menulis header tab [${putRes.status}]: ${errText.slice(0, 220)}`);
    }
  }
}

async function ensureGridCapacity(
  token: string,
  spreadsheetId: string,
  tabTitle: string,
  minRows: number,
  minCols: number
): Promise<void> {
  const tabs = await getSpreadsheetTabsMeta(token, spreadsheetId);
  const target = tabs.find(t => t.title.toLowerCase() === tabTitle.toLowerCase());
  if (!target) return;

  const reqs: any[] = [];
  if (minRows > target.rowCount) {
    reqs.push({
      appendDimension: {
        sheetId: target.sheetId,
        dimension: 'ROWS',
        length: Math.max(200, minRows - target.rowCount + 100)
      }
    });
  }
  if (minCols > target.columnCount) {
    reqs.push({
      appendDimension: {
        sheetId: target.sheetId,
        dimension: 'COLUMNS',
        length: minCols - target.columnCount + 2
      }
    });
  }
  if (reqs.length === 0) return;

  await fetchWithRetry(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ requests: reqs })
    }
  );
}

async function appendRowsChunked(
  token: string,
  spreadsheetId: string,
  tabTitle: string,
  rows: any[][]
): Promise<void> {
  if (rows.length === 0) return;

  // Partition into large bounded chunks (<= 2,500 rows and <= 1.5 MB per request) to stay well within Sheets write quota
  const chunks: any[][][] = [];
  let current: any[][] = [];
  let bytes = 64;
  for (const row of rows) {
    const cleanRow = Array.isArray(row) ? row.map(c => (c === undefined || c === null ? '' : c)) : [];
    const rowBytes = Buffer.byteLength(JSON.stringify(cleanRow), 'utf8') + 2;
    if (current.length > 0 && (current.length >= CHUNK_MAX_ROWS || bytes + rowBytes > CHUNK_MAX_BYTES)) {
      chunks.push(current);
      current = [];
      bytes = 64;
    }
    current.push(cleanRow);
    bytes += rowBytes;
  }
  if (current.length > 0) chunks.push(current);

  const maxCols = rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 1);

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
      `${tabTitle}!A1`
    )}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

    const doPost = () =>
      fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            majorDimension: 'ROWS',
            values: chunk
          })
        },
        45_000,
        4
      );

    let res = await doPost();
    if (!res.ok && res.status === 400) {
      const errText = await res.clone().text().catch(() => '');
      if (/exceeds grid limits|grid limits|max rows|max columns/i.test(errText)) {
        await ensureGridCapacity(token, spreadsheetId, tabTitle, chunk.length + 500, maxCols);
        res = await doPost();
      }
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gagal menulis data ke tab arsip "${tabTitle}" [${res.status}]: ${errText.slice(0, 240)}`);
    }

    if (cIdx === chunks.length - 1) {
      // Non-fatal trailing buffer check on the last chunk so archive tabs keep >= 200 empty rows below data
      try {
        const appendJson: any = await res.clone().json().catch(() => null);
        const updatedRange = String(appendJson?.updates?.updatedRange || '');
        const endPart = updatedRange.includes('!') ? updatedRange.split('!').pop()?.split(':').pop() || '' : '';
        const endMatch = endPart.match(/[A-Z]+(\d+)/i);
        const endRow = endMatch ? parseInt(endMatch[1], 10) : 0;
        if (Number.isFinite(endRow) && endRow >= 1) {
          await ensureGridCapacity(token, spreadsheetId, tabTitle, endRow + 200, maxCols).catch(() => {});
        }
      } catch {}
    }

    if (cIdx < chunks.length - 1) {
      await new Promise(resolve => setTimeout(resolve, CHUNK_PACING_DELAY_MS));
    }
  }
}

async function getExistingIdsInArchiveTabs(
  token: string,
  archiveSpreadsheetId: string,
  tabTitles: string[]
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const uniqueTabs = Array.from(new Set(tabTitles.filter(Boolean)));
  if (uniqueTabs.length === 0) return out;

  const qs = uniqueTabs.map(t => `ranges=${encodeURIComponent(`${t}!A:A`)}`).join('&');
  const res = await fetchWithRetry(
    `https://sheets.googleapis.com/v4/spreadsheets/${archiveSpreadsheetId}/values:batchGet?${qs}`,
    {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    },
    20_000,
    1
  );
  if (!res.ok) return out;
  const json: any = await res.json().catch(() => null);
  const valueRanges: any[] = Array.isArray(json?.valueRanges) ? json.valueRanges : [];
  uniqueTabs.forEach((tab, idx) => {
    const colA: any[][] = Array.isArray(valueRanges[idx]?.values) ? valueRanges[idx].values : [];
    const set = new Set<string>();
    for (let i = 1; i < colA.length; i++) {
      const id = String(colA[i]?.[0] || '').trim().toUpperCase();
      if (id) set.add(id);
    }
    out.set(tab, set);
  });
  return out;
}

function filterOutAlreadyArchivedRows(
  rows: any[][],
  existingIds?: Set<string>
): any[][] {
  if (!existingIds || existingIds.size === 0) return rows;
  return rows.filter(row => {
    const id = String(row?.[0] || '').trim().toUpperCase();
    if (!id) return true;
    return !existingIds.has(id);
  });
}

async function verifyWrittenRowsInArchive(
  token: string,
  archiveSpreadsheetId: string,
  checks: Array<{ tabTitle: string; expectedIds: string[]; minTotalDataRows: number }>
): Promise<void> {
  const nonEmptyChecks = checks.filter(c => c.expectedIds.length > 0 || c.minTotalDataRows > 0);
  if (nonEmptyChecks.length === 0) return;

  const ranges = nonEmptyChecks.map(c => `${c.tabTitle}!A:A`);
  const qs = ranges.map(r => `ranges=${encodeURIComponent(r)}`).join('&');
  const res = await fetchWithRetry(
    `https://sheets.googleapis.com/v4/spreadsheets/${archiveSpreadsheetId}/values:batchGet?${qs}`,
    {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Verifikasi file arsip gagal [${res.status}]: ${errText.slice(0, 220)}`);
  }
  const json: any = await res.json();
  const valueRanges: any[] = Array.isArray(json?.valueRanges) ? json.valueRanges : [];

  nonEmptyChecks.forEach((check, idx) => {
    const colA: any[][] = Array.isArray(valueRanges[idx]?.values) ? valueRanges[idx].values : [];
    const dataRowCount = Math.max(0, colA.length - 1);
    if (dataRowCount < check.minTotalDataRows) {
      throw new Error(
        `Verifikasi arsip gagal pada tab "${check.tabTitle}": baris tersimpan (${dataRowCount}) lebih sedikit dari target (${check.minTotalDataRows}). Data aktif TIDAK dihapus.`
      );
    }
    if (check.expectedIds.length > 0) {
      const presentIds = new Set(
        colA.slice(1).map(r => String(r?.[0] || '').trim().toUpperCase()).filter(Boolean)
      );
      const missingCount = check.expectedIds.filter(id => id && !presentIds.has(id.toUpperCase())).length;
      if (missingCount > 0) {
        throw new Error(
          `Verifikasi arsip gagal pada tab "${check.tabTitle}": ${missingCount} ID tidak ditemukan di file arsip. Data aktif TIDAK dihapus.`
        );
      }
    }
  });
}

/**
 * Safely rewrites a tab with `[headerRow, ...remainingRows]` starting at A1 (protecting Row 1 header)
 * and clears trailing old rows beyond the new length in a single `values:clear` call.
 */
async function compactActiveTabSafely(
  token: string,
  spreadsheetId: string,
  tabTitle: string,
  headerRow: any[],
  remainingRows: any[][],
  previousTotalRowCount: number
): Promise<void> {
  if (!Array.isArray(headerRow) || headerRow.length === 0) {
    throw new Error(`Pengaman aktif: header tab "${tabTitle}" kosong, compaction dibatalkan.`);
  }

  const allOutputRows: any[][] = [headerRow, ...remainingRows];
  const width = Math.max(
    headerRow.length,
    remainingRows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)
  );
  const lastColLetter = colIndexToLetter(Math.max(width - 1, 0));

  await ensureGridCapacity(token, spreadsheetId, tabTitle, allOutputRows.length + 200, width);

  // Write in bounded chunks starting at row 1
  let startRow = 1;
  let idx = 0;
  while (idx < allOutputRows.length) {
    const chunk: any[][] = [];
    let bytes = 64;
    while (idx < allOutputRows.length) {
      const rawRow = Array.isArray(allOutputRows[idx]) ? allOutputRows[idx] : [];
      const padded = new Array(width);
      for (let c = 0; c < width; c++) {
        const val = rawRow[c];
        padded[c] = val === undefined || val === null ? '' : val;
      }
      const rowBytes = Buffer.byteLength(JSON.stringify(padded), 'utf8') + 2;
      if (chunk.length > 0 && (chunk.length >= CHUNK_MAX_ROWS || bytes + rowBytes > CHUNK_MAX_BYTES)) {
        break;
      }
      chunk.push(padded);
      bytes += rowBytes;
      idx++;
    }

    const endRow = startRow + chunk.length - 1;
    const range = `${tabTitle}!A${startRow}:${lastColLetter}${endRow}`;
    const putRes = await fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
        range
      )}?valueInputOption=RAW`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          range,
          majorDimension: 'ROWS',
          values: chunk
        })
      },
      45_000,
      4
    );
    if (!putRes.ok) {
      const errText = await putRes.text().catch(() => '');
      throw new Error(`Gagal memadatkan tab "${tabTitle}" (${range}) [${putRes.status}]: ${errText.slice(0, 220)}`);
    }
    startRow = endRow + 1;
    if (idx < allOutputRows.length) {
      await new Promise(resolve => setTimeout(resolve, CHUNK_PACING_DELAY_MS));
    }
  }

  // Clear trailing old rows (strictly row >= 2)
  const clearFromRow = allOutputRows.length + 1;
  if (previousTotalRowCount >= clearFromRow) {
    const clearRange = `${tabTitle}!A${clearFromRow}:${lastColLetter}${previousTotalRowCount}`;
    const clearRes = await fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
        clearRange
      )}:clear`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({})
      },
      30_000,
      4
    );
    if (!clearRes.ok) {
      const errText = await clearRes.text().catch(() => '');
      throw new Error(`Gagal membersihkan baris sisa tab "${tabTitle}" [${clearRes.status}]: ${errText.slice(0, 220)}`);
    }
  }
}

async function resolveMasterParentFolderIds(
  token: string,
  masterSpreadsheetId: string
): Promise<string[]> {
  if (!masterSpreadsheetId || !/^[a-zA-Z0-9_-]{10,128}$/.test(masterSpreadsheetId)) {
    return [];
  }
  try {
    const res = await fetchWithRetry(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(masterSpreadsheetId)}?fields=parents&supportsAllDrives=true`,
      { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } },
      10_000,
      1
    );
    if (!res.ok) return [];
    const json: any = await res.json();
    if (!Array.isArray(json?.parents)) return [];
    return json.parents
      .map((p: unknown) => String(p || '').trim())
      .filter((p: string) => /^[a-zA-Z0-9_-]{10,128}$/.test(p) && p !== DEFAULT_BACKUP_FOLDER_ID);
  } catch {
    return [];
  }
}

async function createOrReuseArchiveSpreadsheet(
  token: string,
  masterSpreadsheetId: string,
  type: ArchiveCategoryType,
  year: string,
  existingBatches: ArchiveBatchMeta[]
): Promise<{ spreadsheetId: string; fileName: string; webUrl: string; reused: boolean }> {
  const targetFileName =
    type === 'FINANCIAL'
      ? `DIOMS_ARSIP_FINANSIAL_${year}`
      : `DIOMS_ARSIP_NON_FINANSIAL_${year}`;

  // 1. Reuse existing archive spreadsheet recorded in ArchiveMeta for the same type & filename
  const existing = existingBatches.find(
    b => b.status === 'COMPLETED' && b.type === type && b.archiveFileName === targetFileName && b.archiveSpreadsheetId
  );
  if (existing) {
    // Verify it is still accessible
    const checkRes = await fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${existing.archiveSpreadsheetId}?fields=spreadsheetId`,
      { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } },
      10_000,
      1
    );
    if (checkRes.ok) {
      return {
        spreadsheetId: existing.archiveSpreadsheetId,
        fileName: existing.archiveFileName,
        webUrl: existing.archiveWebUrl || `https://docs.google.com/spreadsheets/d/${existing.archiveSpreadsheetId}/edit`,
        reused: true
      };
    }
  }

  // 2. Discover parent Folder Utama candidates (same parent folder as Master Spreadsheet, or driveFolderId).
  //    Archive spreadsheets stay in Folder Utama and are mirrored into the Backup Folder by Backup Database.
  const serverCfg = readServerConfig();
  const masterParents = await resolveMasterParentFolderIds(token, masterSpreadsheetId);
  const mainDriveFolderId =
    serverCfg.driveFolderId && serverCfg.driveFolderId !== DEFAULT_BACKUP_FOLDER_ID
      ? serverCfg.driveFolderId
      : '';
  const folderCandidates = Array.from(
    new Set([...masterParents, mainDriveFolderId].filter(Boolean))
  );

  // 2b. Check Google Drive Folder Utama for an existing archive file with the exact same targetFileName
  //     (prevents creating duplicate Drive files if a previous run was interrupted before writing ArchiveMeta).
  const escapedName = targetFileName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  for (const parentFolderId of folderCandidates) {
    try {
      const q = `name = '${escapedName}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false and '${parentFolderId}' in parents`;
      const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
        q
      )}&orderBy=modifiedTime%20desc&pageSize=3&fields=files(id,name,webViewLink)&supportsAllDrives=true&includeItemsFromAllDrives=true`;
      const searchRes = await fetchWithRetry(
        searchUrl,
        { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } },
        15_000,
        2
      );
      if (searchRes.ok) {
        const searchJson: any = await searchRes.json().catch(() => null);
        const found = Array.isArray(searchJson?.files) ? searchJson.files[0] : null;
        const foundId = String(found?.id || '').trim();
        if (foundId) {
          return {
            spreadsheetId: foundId,
            fileName: String(found?.name || targetFileName),
            webUrl: String(found?.webViewLink || `https://docs.google.com/spreadsheets/d/${foundId}/edit`),
            reused: true
          };
        }
      }
    } catch {
      // Fall through to creation if Drive lookup transiently fails
    }
  }

  let createdId = '';
  let lastErr = '';

  for (const parentFolderId of [...folderCandidates, '']) {
    const metadata: Record<string, any> = {
      name: targetFileName,
      mimeType: 'application/vnd.google-apps.spreadsheet'
    };
    if (parentFolderId) {
      metadata.parents = [parentFolderId];
    }

    const createRes = await fetchWithRetry(
      'https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink&supportsAllDrives=true',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(metadata)
      },
      20_000,
      1
    );

    if (createRes.ok) {
      const json: any = await createRes.json();
      createdId = String(json?.id || '').trim();
      if (createdId) {
        return {
          spreadsheetId: createdId,
          fileName: targetFileName,
          webUrl: String(json?.webViewLink || `https://docs.google.com/spreadsheets/d/${createdId}/edit`),
          reused: false
        };
      }
    } else {
      lastErr = await createRes.text().catch(() => '');
    }
  }

  // Fallback via Sheets API spreadsheets.create
  const fallbackRes = await fetchWithRetry(
    'https://sheets.googleapis.com/v4/spreadsheets?fields=spreadsheetId,spreadsheetUrl',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        properties: { title: targetFileName }
      })
    },
    20_000,
    1
  );
  if (!fallbackRes.ok) {
    const fbErr = await fallbackRes.text().catch(() => '');
    throw new Error(`Gagal membuat Spreadsheet Arsip di Google Drive: ${lastErr.slice(0, 140)} | ${fbErr.slice(0, 140)}`);
  }
  const fbJson: any = await fallbackRes.json();
  const sid = String(fbJson?.spreadsheetId || '').trim();
  if (!sid) {
    throw new Error('Spreadsheet Arsip berhasil dibuat tetapi ID tidak dikembalikan.');
  }
  return {
    spreadsheetId: sid,
    fileName: targetFileName,
    webUrl: String(fbJson?.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${sid}/edit`),
    reused: false
  };
}

function parseArchiveMetaRows(rows: any[][]): ArchiveBatchMeta[] {
  if (!Array.isArray(rows) || rows.length <= 1) return [];
  const colMap = buildHeaderIndexMap(rows[0]);
  const batches: ArchiveBatchMeta[] = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length === 0) continue;
    const archiveId = String(getCell(row, colMap, ['archiveid'], 0) || '').trim();
    if (!archiveId) continue;

    const rawType = String(getCell(row, colMap, ['type'], 1) || '').trim().toUpperCase();
    const type: ArchiveCategoryType = rawType === 'FINANCIAL' ? 'FINANCIAL' : 'NON_FINANCIAL';
    let rowCounts: ArchiveBatchMeta['rowCounts'] = {};
    try {
      const rawJson = String(getCell(row, colMap, ['rowcountsjson'], 9) || '{}').trim();
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') rowCounts = parsed;
    } catch {
      rowCounts = {};
    }

    const rawZeroDiff = String(getCell(row, colMap, ['zerodiffverified'], 17) || '').trim().toUpperCase();
    const rawStatus = String(getCell(row, colMap, ['status'], 18) || 'COMPLETED').trim().toUpperCase();

    const rawMinAgeCell = getCell(row, colMap, ['minagedays'], 3);
    const parsedMinAgeDays =
      rawMinAgeCell === '' || rawMinAgeCell === null || rawMinAgeCell === undefined
        ? 60
        : Math.max(0, Math.round(parseNumeric(rawMinAgeCell)));

    batches.push({
      archiveId,
      type,
      cutoffDate: String(getCell(row, colMap, ['cutoffdate'], 2) || '').trim(),
      minAgeDays: parsedMinAgeDays,
      executedAt: String(getCell(row, colMap, ['executedat'], 4) || '').trim(),
      executedBy: String(getCell(row, colMap, ['executedby'], 5) || '').trim(),
      archiveSpreadsheetId: String(getCell(row, colMap, ['archivespreadsheetid'], 6) || '').trim(),
      archiveFileName: String(getCell(row, colMap, ['archivefilename'], 7) || '').trim(),
      archiveWebUrl: String(getCell(row, colMap, ['archiveweburl'], 8) || '').trim(),
      rowCounts,
      archivedTotalPengajuan: parseNumeric(getCell(row, colMap, ['archivedtotalpengajuan'], 10)),
      archivedTotalTransferred: parseNumeric(getCell(row, colMap, ['archivedtotaltransferred'], 11)),
      archivedTotalClosed: parseNumeric(getCell(row, colMap, ['archivedtotalclosed'], 12)),
      carryForwardCount: Math.round(parseNumeric(getCell(row, colMap, ['carryforwardcount'], 13))),
      carryForwardTotal: parseNumeric(getCell(row, colMap, ['carryforwardtotal'], 14)),
      archivedClosedCount: Math.round(parseNumeric(getCell(row, colMap, ['archivedclosedcount'], 15))),
      archivedCancelledCount: Math.round(parseNumeric(getCell(row, colMap, ['archivedcancelledcount'], 16))),
      zeroDiffVerified: rawZeroDiff === 'TRUE' || rawZeroDiff === '1' || rawZeroDiff === 'YES',
      status: rawStatus === 'FAILED' ? 'FAILED' : 'COMPLETED',
      notes: String(getCell(row, colMap, ['notes'], 19) || '').trim()
    });
  }

  return batches.sort((a, b) => (b.executedAt || '').localeCompare(a.executedAt || ''));
}

function buildRollupSummary(spreadsheetId: string, batches: ArchiveBatchMeta[]): ArchiveRollupSummary {
  const completed = batches.filter(b => b.status === 'COMPLETED');
  let financialBatchCount = 0;
  let nonFinancialBatchCount = 0;
  let archivedTotalPengajuan = 0;
  let archivedTotalTransferred = 0;
  let archivedTotalClosed = 0;
  let totalCarryForwardAmount = 0;
  let archivedClosedCount = 0;
  let archivedCancelledCount = 0;
  let archivedActivityCount = 0;
  let lastFinancialArchiveAt: string | undefined;
  let lastNonFinancialArchiveAt: string | undefined;

  for (const b of completed) {
    if (b.type === 'FINANCIAL') {
      financialBatchCount++;
      archivedTotalPengajuan += Number(b.archivedTotalPengajuan) || 0;
      archivedTotalTransferred += Number(b.archivedTotalTransferred) || 0;
      archivedTotalClosed += Number(b.archivedTotalClosed) || 0;
      totalCarryForwardAmount += Number(b.carryForwardTotal) || 0;
      archivedClosedCount += Number(b.archivedClosedCount) || 0;
      archivedCancelledCount += Number(b.archivedCancelledCount) || 0;
      if (!lastFinancialArchiveAt || (b.executedAt && b.executedAt > lastFinancialArchiveAt)) {
        lastFinancialArchiveAt = b.executedAt;
      }
    } else {
      nonFinancialBatchCount++;
      archivedActivityCount += Number(b.rowCounts?.activity) || 0;
      if (!lastNonFinancialArchiveAt || (b.executedAt && b.executedAt > lastNonFinancialArchiveAt)) {
        lastNonFinancialArchiveAt = b.executedAt;
      }
    }
  }

  return {
    spreadsheetId,
    financialBatchCount,
    nonFinancialBatchCount,
    archivedTotalPengajuan,
    archivedTotalTransferred,
    archivedTotalClosed,
    totalCarryForwardAmount,
    archivedClosedCount,
    archivedCancelledCount,
    archivedActivityCount,
    lastFinancialArchiveAt,
    lastNonFinancialArchiveAt,
    batches
  };
}

function archiveBatchToRow(batch: ArchiveBatchMeta): Array<string | number | boolean> {
  return [
    batch.archiveId,
    batch.type,
    batch.cutoffDate,
    batch.minAgeDays,
    batch.executedAt,
    batch.executedBy,
    batch.archiveSpreadsheetId,
    batch.archiveFileName,
    batch.archiveWebUrl,
    JSON.stringify(batch.rowCounts || {}),
    batch.archivedTotalPengajuan,
    batch.archivedTotalTransferred,
    batch.archivedTotalClosed,
    batch.carryForwardCount,
    batch.carryForwardTotal,
    batch.archivedClosedCount,
    batch.archivedCancelledCount,
    batch.zeroDiffVerified ? 'TRUE' : 'FALSE',
    batch.status,
    batch.notes || ''
  ];
}

async function hasArchiveMetaTab(
  token: string,
  spreadsheetId: string,
  forceRefresh: boolean
): Promise<boolean> {
  const targetLower = ARCHIVE_META_SHEET.toLowerCase();
  const masterMeta = await getMasterCacheVersions(spreadsheetId).catch(() => null);
  const cachedTitles = Array.isArray(masterMeta?.titles) ? masterMeta.titles : [];

  if (!forceRefresh && cachedTitles.length > 0) {
    return cachedTitles.some((t) => String(t || '').trim().toLowerCase() === targetLower);
  }

  // Query spreadsheet metadata (always HTTP 200) instead of probing a potentially missing range (HTTP 400)
  const metaRes = await fetchWithRetry(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties.title`,
    {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    },
    15_000,
    1
  );

  if (!metaRes.ok) {
    // Fallback conservatively to reading ArchiveMeta if metadata lookup transiently failed
    return true;
  }

  const metaJson: any = await metaRes.json().catch(() => null);
  const liveTitles: string[] = Array.isArray(metaJson?.sheets)
    ? metaJson.sheets
        .map((s: any) => String(s?.properties?.title || '').trim())
        .filter(Boolean)
    : [];

  if (liveTitles.length > 0 && cachedTitles.length === 0) {
    void bumpMasterCacheVersion(spreadsheetId, ['sheetTitles'], { titles: liveTitles });
  }

  return liveTitles.some((t) => t.toLowerCase() === targetLower);
}

/**
 * Loads `ArchiveMeta` summary (Opsi B Roll-up + batch history) using 3-tier cache:
 * L1 RAM (6 hours) -> L2 Shared Firestore Cache (24 hours) -> L3 Google Sheets `ArchiveMeta` tab.
 * Checks cached/live spreadsheet sheet titles first so a non-existent `ArchiveMeta` tab never
 * triggers HTTP 400 errors on Google Sheets API.
 */
export async function getArchiveSummary(
  spreadsheetId: string,
  forceRefresh = false
): Promise<ArchiveRollupSummary> {
  const sid = (spreadsheetId || readServerConfig().spreadsheetId || '').trim();
  if (!sid) {
    return buildRollupSummary('', []);
  }

  const now = Date.now();
  if (!forceRefresh) {
    const ram = archiveSummaryRamCache.get(sid);
    if (ram && now - ram.cachedAt < ARCHIVE_META_RAM_TTL_MS) {
      return ram.summary;
    }
    const shared = await getSharedServerCache<ArchiveRollupSummary>(getArchiveMetaSharedKey(sid));
    if (shared?.data && Array.isArray(shared.data.batches)) {
      archiveSummaryRamCache.set(sid, { summary: shared.data, cachedAt: now });
      return shared.data;
    }
  }

  // Fast path: if cached sheet titles already prove ArchiveMeta does not exist, avoid any Google Sheets API call
  if (!forceRefresh) {
    const masterMeta = await getMasterCacheVersions(sid).catch(() => null);
    const cachedTitles = Array.isArray(masterMeta?.titles) ? masterMeta.titles : [];
    if (
      cachedTitles.length > 0 &&
      !cachedTitles.some((t) => String(t || '').trim().toLowerCase() === ARCHIVE_META_SHEET.toLowerCase())
    ) {
      const emptySummary = buildRollupSummary(sid, []);
      archiveSummaryRamCache.set(sid, { summary: emptySummary, cachedAt: now });
      void setSharedServerCache(getArchiveMetaSharedKey(sid), emptySummary, ARCHIVE_META_SHARED_TTL_MS);
      return emptySummary;
    }
  }

  const tokenRes = await getServerAccessToken();
  if (!tokenRes.token) {
    throw new Error('Token Google server tidak tersedia.');
  }

  const archiveTabExists = await hasArchiveMetaTab(tokenRes.token, sid, forceRefresh);
  if (!archiveTabExists) {
    const emptySummary = buildRollupSummary(sid, []);
    archiveSummaryRamCache.set(sid, { summary: emptySummary, cachedAt: now });
    void setSharedServerCache(getArchiveMetaSharedKey(sid), emptySummary, ARCHIVE_META_SHARED_TTL_MS);
    return emptySummary;
  }

  const readUrl = `https://sheets.googleapis.com/v4/spreadsheets/${sid}/values/${encodeURIComponent(
    `${ARCHIVE_META_SHEET}!A:T`
  )}?valueRenderOption=UNFORMATTED_VALUE`;
  const res = await fetchWithRetry(readUrl, {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${tokenRes.token}` }
  }, 15_000, 1);

  if (res.status === 400 || res.status === 404) {
    // ArchiveMeta tab hasn't been created yet — return empty rollup cleanly without creating tabs on read
    const emptySummary = buildRollupSummary(sid, []);
    archiveSummaryRamCache.set(sid, { summary: emptySummary, cachedAt: now });
    void setSharedServerCache(getArchiveMetaSharedKey(sid), emptySummary, ARCHIVE_META_SHARED_TTL_MS);
    return emptySummary;
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gagal membaca metadata arsip [${res.status}]: ${errText.slice(0, 200)}`);
  }

  const json: any = await res.json();
  const rows: any[][] = Array.isArray(json?.values) ? json.values : [];
  const batches = parseArchiveMetaRows(rows);
  const summary = buildRollupSummary(sid, batches);

  archiveSummaryRamCache.set(sid, { summary, cachedAt: now });
  void setSharedServerCache(getArchiveMetaSharedKey(sid), summary, ARCHIVE_META_SHARED_TTL_MS);
  return summary;
}

// ---------------------------------------------------------------------------
// NON-FINANCIAL ARCHIVE (Bi-Monthly >60d OR Annual Target Year + Active UID Activity Protection)
// ---------------------------------------------------------------------------

interface NonFinancialYearBucket {
  year: string;
  fileName: string;
  existingArchiveSpreadsheetId?: string;
  activityRows: any[][];
  activityExpectedIds: string[];
  resetDeviceLogRows: any[][];
  resetDeviceLogExpectedIds: string[];
}

interface NonFinancialPlan {
  mode: ArchiveScheduleMode;
  targetYear?: number;
  minAgeDays: number;
  cutoffDate: string;
  targetFileName: string;
  existingArchiveSpreadsheetId?: string;
  yearBuckets: NonFinancialYearBucket[];
  protectedActivityCount: number;
  protectedActiveUidCount: number;
  tabs: {
    activity: { exists: boolean; header: any[]; oldLen: number; toArchiveCount: number; toKeep: any[][] };
    resetDeviceLog: { exists: boolean; header: any[]; oldLen: number; toArchiveCount: number; toKeep: any[][] };
  };
  preview: ArchivePreviewResult;
}

function buildActiveUidActivityProtection(
  pengRaw: any[][] | undefined,
  lapRaw: any[][] | undefined
): {
  activeUidCount: number;
  protectedUserDateKeys: Set<string>;
  protectedPlatMinDateMs: Map<string, number>;
  protectedBackupPlatMinDateMs: Map<string, number>;
} {
  const activeUidOwnerByUpper = new Map<string, string>();
  const protectedUserDateKeys = new Set<string>();
  const protectedPlatMinDateMs = new Map<string, number>();
  const protectedBackupPlatMinDateMs = new Map<string, number>();

  if (Array.isArray(pengRaw) && pengRaw.length > 1) {
    const pengHeader = Array.isArray(pengRaw[0]) && pengRaw[0].length > 0 ? pengRaw[0] : PENGAJUAN_DEFAULT_HEADERS;
    const pengColMap = buildHeaderIndexMap(pengHeader);

    for (let i = 1; i < pengRaw.length; i++) {
      const row = pengRaw[i];
      if (!Array.isArray(row) || row.every(c => String(c ?? '').trim() === '')) continue;

      const id = String(getCell(row, pengColMap, ['uid', 'id'], 0) || '').trim();
      if (!id || isSyntheticCarryForwardId(id)) continue;

      const status = String(getCell(row, pengColMap, ['status'], 7) || '').trim().toUpperCase();
      if (status === RequestStatus.CLOSED || status === RequestStatus.CANCELLED) continue;

      const idUpper = id.toUpperCase();
      const userEmail = String(getCell(row, pengColMap, ['useremail', 'email'], 1) || '').trim().toLowerCase();
      activeUidOwnerByUpper.set(idUpper, userEmail);

      // Protect Activity on header TanggalPemakaian for active UIDs (in case user has not entered usage items yet)
      if (userEmail) {
        const headerDateMs = parseAnyDateToUtcDayMs(getCell(row, pengColMap, ['tanggalpemakaian'], 3));
        if (headerDateMs !== null) {
          protectedUserDateKeys.add(`${userEmail}|${utcDayMsToYmd(headerDateMs)}`);
        }
      }
    }
  }

  if (Array.isArray(lapRaw) && lapRaw.length > 1 && activeUidOwnerByUpper.size > 0) {
    const lapHeader = Array.isArray(lapRaw[0]) && lapRaw[0].length > 0 ? lapRaw[0] : LAPORAN_DEFAULT_HEADERS;
    const lapColMap = buildHeaderIndexMap(lapHeader);

    for (let i = 1; i < lapRaw.length; i++) {
      const row = lapRaw[i];
      if (!Array.isArray(row) || row.every(c => String(c ?? '').trim() === '')) continue;

      const reqUidUpper = String(getCell(row, lapColMap, ['uid', 'requestid', 'requestuid'], 1) || '').trim().toUpperCase();
      if (!reqUidUpper || !activeUidOwnerByUpper.has(reqUidUpper)) continue;

      const ownerEmail = activeUidOwnerByUpper.get(reqUidUpper) || '';
      const itemDateMs =
        parseAnyDateToUtcDayMs(getCell(row, lapColMap, ['tanggalpenggunaan'], 2)) ??
        parseAnyDateToUtcDayMs(getCell(row, lapColMap, ['timestamp'], 12)) ??
        parseAnyDateToUtcDayMs(getCell(row, lapColMap, ['updatedat'], 11));

      if (itemDateMs !== null) {
        if (ownerEmail) {
          protectedUserDateKeys.add(`${ownerEmail}|${utcDayMsToYmd(itemDateMs)}`);
        }

        // Also protect BBM / Genset ReviewBbmActivityModal activity logs by PlatNomor from item date onwards
        const isBbm = isTruthySheetFlag(getCell(row, lapColMap, ['isbbm'], 13));
        const plat = normalizePlatForArchive(getCell(row, lapColMap, ['platnomorkendaraan', 'platnomor'], 14));
        const isGenset = isTruthySheetFlag(getCell(row, lapColMap, ['isgenset'], 15));

        if (isBbm && plat) {
          const targetMap = isGenset ? protectedBackupPlatMinDateMs : protectedPlatMinDateMs;
          const prevMin = targetMap.get(plat);
          if (prevMin === undefined || itemDateMs < prevMin) {
            targetMap.set(plat, itemDateMs);
          }
        }
      }
    }
  }

  return {
    activeUidCount: activeUidOwnerByUpper.size,
    protectedUserDateKeys,
    protectedPlatMinDateMs,
    protectedBackupPlatMinDateMs
  };
}

async function computeNonFinancialPlan(
  token: string,
  spreadsheetId: string,
  minAgeDays: number,
  options?: ArchiveOperationOptions
): Promise<NonFinancialPlan> {
  const resolved = resolveArchiveOptions(minAgeDays, options);
  const defaultYearStr = resolved.mode === 'ANNUAL' ? String(resolved.targetYear) : resolved.currentYearStr;

  const existingSummary = await getArchiveSummary(spreadsheetId, true);
  const findExistingNonFinBatchId = (fileName: string) =>
    existingSummary.batches.find(
      b => b.status === 'COMPLETED' && b.type === 'NON_FINANCIAL' && b.archiveFileName === fileName
    )?.archiveSpreadsheetId;

  const tabsMeta = await getSpreadsheetTabsMeta(token, spreadsheetId);
  const titleMap = new Map(tabsMeta.map(t => [t.title.toLowerCase(), t.title]));

  const actTab = titleMap.get('activity');
  const resetTab = titleMap.get('resetdevicelog');
  const pengTab = titleMap.get('pengajuan');
  const lapTab = titleMap.get('laporan');
  const tabsToRead = [actTab, resetTab, pengTab, lapTab].filter((x): x is string => Boolean(x));

  const rawByTab = await batchGetTabsRaw(token, spreadsheetId, tabsToRead);

  // Build active UID protection maps (protects Activity rows needed by Manager & Finance review)
  const activeProtection = buildActiveUidActivityProtection(
    pengTab ? rawByTab[pengTab] : undefined,
    lapTab ? rawByTab[lapTab] : undefined
  );

  const bucketsByYear = new Map<string, NonFinancialYearBucket>();
  const getOrCreateBucket = (y: string): NonFinancialYearBucket => {
    let bucket = bucketsByYear.get(y);
    if (!bucket) {
      const fileName = `DIOMS_ARSIP_NON_FINANSIAL_${y}`;
      bucket = {
        year: y,
        fileName,
        existingArchiveSpreadsheetId: findExistingNonFinBatchId(fileName),
        activityRows: [],
        activityExpectedIds: [],
        resetDeviceLogRows: [],
        resetDeviceLogExpectedIds: []
      };
      bucketsByYear.set(y, bucket);
    }
    return bucket;
  };

  const isDateEligible = (dateMs: number | null): boolean => {
    if (dateMs === null) return false;
    if (resolved.mode === 'ANNUAL') {
      return utcDayMsToYear(dateMs) === String(resolved.targetYear) && dateMs <= resolved.todayMidnightUtcMs;
    }
    return getAgeDays(dateMs, resolved.todayMidnightUtcMs) > resolved.minAgeDays;
  };

  // Partition Activity with Active UID Protection
  const actRaw = actTab ? rawByTab[actTab] : undefined;
  const actExists = Boolean(actRaw && actRaw.length > 0);
  const actHeader =
    actRaw && Array.isArray(actRaw[0]) && actRaw[0].length > 0 ? actRaw[0] : ACTIVITY_DEFAULT_HEADERS;
  const actColMap = buildHeaderIndexMap(actHeader);
  const actToKeep: any[][] = [];
  let actToArchiveCount = 0;
  let protectedActivityCount = 0;

  if (actRaw && actRaw.length > 1) {
    for (let i = 1; i < actRaw.length; i++) {
      const row = actRaw[i];
      if (!Array.isArray(row) || row.every(c => String(c ?? '').trim() === '')) continue;

      const dateMs =
        parseAnyDateToUtcDayMs(getCell(row, actColMap, ['tanggal'], 2)) ??
        parseAnyDateToUtcDayMs(getCell(row, actColMap, ['createdat'], 3)) ??
        parseAnyDateToUtcDayMs(getCell(row, actColMap, ['timestamp'], 18));

      if (!isDateEligible(dateMs) || dateMs === null) {
        actToKeep.push(row);
        continue;
      }

      // Check Active UID Activity Protection (Rule 1: UserEmail + Tanggal; Rule 2: Active BBM PlatNomor)
      const actEmail = String(getCell(row, actColMap, ['useremail', 'email'], 1) || '').trim().toLowerCase();
      const actYmd = utcDayMsToYmd(dateMs);
      const actPlat = normalizePlatForArchive(getCell(row, actColMap, ['platnomor'], 20));
      const actIsBackup = isTruthySheetFlag(getCell(row, actColMap, ['isbackup'], 21));

      const matchedByUserDate = Boolean(
        actEmail && activeProtection.protectedUserDateKeys.has(`${actEmail}|${actYmd}`)
      );
      const minNonBackupMs = actPlat ? activeProtection.protectedPlatMinDateMs.get(actPlat) : undefined;
      const matchedByVehiclePlat = minNonBackupMs !== undefined && dateMs >= minNonBackupMs;
      const minBackupMs =
        actIsBackup && actPlat ? activeProtection.protectedBackupPlatMinDateMs.get(actPlat) : undefined;
      const matchedByBackupPlat = minBackupMs !== undefined && dateMs >= minBackupMs;

      if (matchedByUserDate || matchedByVehiclePlat || matchedByBackupPlat) {
        actToKeep.push(row);
        protectedActivityCount++;
        continue;
      }

      const rowYear = utcDayMsToYear(dateMs);
      const bucket = getOrCreateBucket(rowYear);
      bucket.activityRows.push(row);
      const idVal = String(getCell(row, actColMap, ['activityid', 'id'], 0) || '').trim();
      if (idVal) bucket.activityExpectedIds.push(idVal);
      actToArchiveCount++;
    }
  }

  // Partition ResetDeviceLog
  const resetRaw = resetTab ? rawByTab[resetTab] : undefined;
  const resetExists = Boolean(resetRaw && resetRaw.length > 0);
  const resetHeader =
    resetRaw && Array.isArray(resetRaw[0]) && resetRaw[0].length > 0
      ? resetRaw[0]
      : RESET_DEVICE_LOG_DEFAULT_HEADERS;
  const resetColMap = buildHeaderIndexMap(resetHeader);
  const resetToKeep: any[][] = [];
  let resetToArchiveCount = 0;

  if (resetRaw && resetRaw.length > 1) {
    for (let i = 1; i < resetRaw.length; i++) {
      const row = resetRaw[i];
      if (!Array.isArray(row) || row.every(c => String(c ?? '').trim() === '')) continue;

      const dateMs = parseAnyDateToUtcDayMs(getCell(row, resetColMap, ['timestamp'], 1));
      if (!isDateEligible(dateMs) || dateMs === null) {
        resetToKeep.push(row);
        continue;
      }

      const rowYear = utcDayMsToYear(dateMs);
      const bucket = getOrCreateBucket(rowYear);
      bucket.resetDeviceLogRows.push(row);
      const idVal = String(getCell(row, resetColMap, ['logid', 'id'], 0) || '').trim();
      if (idVal) bucket.resetDeviceLogExpectedIds.push(idVal);
      resetToArchiveCount++;
    }
  }

  const yearBuckets = Array.from(bucketsByYear.values()).sort((a, b) => a.year.localeCompare(b.year));
  const totalRowsToArchive = actToArchiveCount + resetToArchiveCount;

  const targetFiles: ArchiveTargetFilePreview[] = yearBuckets.map(b => ({
    year: b.year,
    fileName: b.fileName,
    existingArchiveSpreadsheetId: b.existingArchiveSpreadsheetId,
    totalRows: b.activityRows.length + b.resetDeviceLogRows.length,
    rowCounts: {
      activity: b.activityRows.length,
      resetDeviceLog: b.resetDeviceLogRows.length
    }
  }));

  const primaryFileName =
    targetFiles.length === 1
      ? targetFiles[0].fileName
      : targetFiles.length > 1
        ? targetFiles.map(t => t.fileName).join(', ')
        : `DIOMS_ARSIP_NON_FINANSIAL_${defaultYearStr}`;
  const primaryExistingId =
    targetFiles.length === 1
      ? targetFiles[0].existingArchiveSpreadsheetId
      : findExistingNonFinBatchId(`DIOMS_ARSIP_NON_FINANSIAL_${defaultYearStr}`);

  const warnings: string[] = [];
  if (protectedActivityCount > 0) {
    warnings.push(
      `${protectedActivityCount.toLocaleString('id-ID')} baris Activity otomatis dipertahankan di database aktif karena masih terkait dengan ${activeProtection.activeUidCount.toLocaleString('id-ID')} UID Pengajuan Aktif (agar review Manager & Finance tidak terkendala).`
    );
  }
  if (targetFiles.length > 1) {
    warnings.push(
      `Data Non-Finansial mencakup ${targetFiles.length} tahun transaksi (${targetFiles.map(t => t.year).join(', ')}) dan akan dipisahkan otomatis ke masing-masing file arsip tahunan.`
    );
  }
  if (totalRowsToArchive === 0) {
    warnings.push(
      resolved.mode === 'ANNUAL'
        ? `Belum ada data Non-Finansial tahun ${resolved.targetYear} yang memenuhi kriteria pengarsipan (seluruh data mungkin sudah diarsipkan atau masih terkait UID aktif).`
        : `Belum ada data Non-Finansial yang berusia lebih dari ${resolved.minAgeDays} hari (sebelum ${resolved.cutoffDate}).`
    );
  }

  const preview: ArchivePreviewResult = {
    type: 'NON_FINANCIAL',
    mode: resolved.mode,
    targetYear: resolved.targetYear,
    spreadsheetId,
    minAgeDays: resolved.minAgeDays,
    cutoffDate: resolved.cutoffDate,
    targetFileName: primaryFileName,
    existingArchiveSpreadsheetId: primaryExistingId,
    targetFiles,
    totalRowsToArchive,
    rowCounts: {
      activity: actToArchiveCount,
      resetDeviceLog: resetToArchiveCount
    },
    remainingRowCounts: {
      activity: actToKeep.length,
      resetDeviceLog: resetToKeep.length
    },
    protectedActivityCount,
    protectedActiveUidCount: activeProtection.activeUidCount,
    warnings
  };

  return {
    mode: resolved.mode,
    targetYear: resolved.targetYear,
    minAgeDays: resolved.minAgeDays,
    cutoffDate: resolved.cutoffDate,
    targetFileName: primaryFileName,
    existingArchiveSpreadsheetId: primaryExistingId,
    yearBuckets,
    protectedActivityCount,
    protectedActiveUidCount: activeProtection.activeUidCount,
    tabs: {
      activity: {
        exists: actExists,
        header: actHeader,
        oldLen: actRaw ? actRaw.length : 0,
        toArchiveCount: actToArchiveCount,
        toKeep: actToKeep
      },
      resetDeviceLog: {
        exists: resetExists,
        header: resetHeader,
        oldLen: resetRaw ? resetRaw.length : 0,
        toArchiveCount: resetToArchiveCount,
        toKeep: resetToKeep
      }
    },
    preview
  };
}

// ---------------------------------------------------------------------------
// FINANCIAL ARCHIVE (Bi-Monthly >60d OR Annual Target Year + Consolidated ADJ-CF-* + Zero-Diff Rp 0)
// ---------------------------------------------------------------------------

interface ParsedPengajuanForArchive {
  row: any[];
  id: string;
  idUpper: string;
  userEmail: string;
  siteId: string;
  keterangan: string;
  status: string;
  jumlahPengajuan: number;
  adminActionAmount: number;
  refDateMs: number | null;
  dataYearDateMs: number | null;
  ageDays: number;
  isBbm: boolean;
  isSyntheticCarryForward: boolean;
}

interface ParsedLaporanForArchive {
  row: any[];
  itemId: string;
  itemIdUpper: string;
  requestId: string;
  requestIdUpper: string;
  nominal: number;
  keterangan: string;
  statusManager: string;
  statusAdmin: string;
}

interface FinancialYearBucket {
  year: string;
  fileName: string;
  existingArchiveSpreadsheetId?: string;
  pengajuanRows: any[][];
  pengajuanExpectedIds: string[];
  laporanRows: any[][];
  laporanExpectedIds: string[];
  histRows: any[][];
  histExpectedIds: string[];
  katRows: any[][];
  katExpectedIds: string[];
  archivedClosedCount: number;
  archivedCancelledCount: number;
  archivedTotalPengajuan: number;
  archivedTotalTransferred: number;
  archivedTotalClosed: number;
  carryForwardDelta: number;
}

interface FinancialPlan {
  mode: ArchiveScheduleMode;
  targetYear?: number;
  minAgeDays: number;
  cutoffDate: string;
  targetFileName: string;
  existingArchiveSpreadsheetId?: string;
  yearBuckets: FinancialYearBucket[];
  tabs: {
    pengajuan: { header: any[]; oldLen: number; toArchiveCount: number; toKeep: any[][] };
    laporan: { header: any[]; oldLen: number; toArchiveCount: number; toKeep: any[][] };
    itemReviewHistory: { exists: boolean; header: any[]; oldLen: number; toArchiveCount: number; toKeep: any[][] };
    kategoriLaporan: { exists: boolean; header: any[]; oldLen: number; toArchiveCount: number; toKeep: any[][] };
  };
  carryForwardItems: ArchiveCarryForwardPreviewItem[];
  carryForwardTotal: number; // Net delta for this execution (keeps Opsi B roll-up exact)
  existingCarryForwardRowCount: number;
  existingCarryForwardTotal: number;
  consolidatedCarryForwardCount: number;
  consolidatedCarryForwardTotal: number;
  archivedTotalPengajuan: number;
  archivedTotalTransferred: number;
  archivedTotalClosed: number;
  archivedClosedCount: number;
  archivedCancelledCount: number;
  zeroDiffVerified: boolean;
  preview: ArchivePreviewResult;
}

function buildCarryForwardSheetRow(
  header: any[],
  params: {
    id: string;
    userEmail: string;
    cutoffDate: string;
    deltaBalance: number;
    archiveId: string;
    mode: ArchiveScheduleMode;
    targetYear?: number;
  }
): any[] {
  const colMap = buildHeaderIndexMap(header);
  const row = new Array(header.length).fill('');
  const setByKeys = (keys: string[], fallbackIdx: number, val: any) => {
    for (const k of keys) {
      const idx = colMap.get(k);
      if (idx !== undefined) {
        row[idx] = val;
        return;
      }
    }
    if (fallbackIdx >= 0 && fallbackIdx < row.length) {
      row[fallbackIdx] = val;
    }
  };

  const ts = `${params.cutoffDate} 23:59:59`;
  const keteranganText =
    params.mode === 'ANNUAL' && params.targetYear
      ? `[SALDO AWAL TAHUNAN ${params.cutoffDate}] Carry-forward saldo terkonsolidasi Tutup Buku ${params.targetYear} (${params.archiveId}) (Otomatis, Jangan Ubah)`
      : `[SALDO AWAL ARSIP ${params.cutoffDate}] Carry-forward saldo terkonsolidasi batch ${params.archiveId} (Otomatis, Jangan Ubah)`;
  const adminCommentText =
    params.mode === 'ANNUAL' && params.targetYear
      ? `Carry-forward Terkonsolidasi Tahunan ${params.targetYear} (${params.archiveId})`
      : `Carry-forward Terkonsolidasi 2-Bulanan (${params.archiveId})`;

  setByKeys(['uid', 'id'], 0, params.id);
  setByKeys(['useremail', 'email'], 1, params.userEmail);
  setByKeys(['manageremail'], 2, '');
  setByKeys(['tanggalpemakaian'], 3, params.cutoffDate);
  setByKeys(['siteid'], 4, 'ADJUSTMENT');
  setByKeys(['jumlahpengajuan'], 5, 0); // 0 so totalPengajuan is never distorted by carry-forward
  setByKeys(['keterangan'], 6, keteranganText);
  setByKeys(['status'], 7, RequestStatus.CLOSED);
  setByKeys(['manageractionamount'], 8, 0);
  setByKeys(['managercomment'], 9, '');
  setByKeys(['adminactionamount'], 10, Math.round(params.deltaBalance * 100) / 100);
  setByKeys(['admincomment'], 11, adminCommentText);
  setByKeys(['createdat'], 12, ts);
  setByKeys(['buktitransferurl'], 13, '');
  setByKeys(['buktitransferfileid'], 14, '');
  setByKeys(['adminactiontime'], 15, ''); // Empty so todayTransferred metrics never count historical carry-forward
  setByKeys(['timestamp'], 16, ts);

  return row;
}

async function computeFinancialPlan(
  token: string,
  spreadsheetId: string,
  minAgeDays: number,
  archiveIdForRows: string,
  options?: ArchiveOperationOptions
): Promise<FinancialPlan> {
  const resolved = resolveArchiveOptions(minAgeDays, options);
  const defaultYearStr = resolved.mode === 'ANNUAL' ? String(resolved.targetYear) : resolved.currentYearStr;

  const existingSummary = await getArchiveSummary(spreadsheetId, true);
  const findExistingFinBatchId = (fileName: string) =>
    existingSummary.batches.find(
      b => b.status === 'COMPLETED' && b.type === 'FINANCIAL' && b.archiveFileName === fileName
    )?.archiveSpreadsheetId;

  const tabsMeta = await getSpreadsheetTabsMeta(token, spreadsheetId);
  const titleMap = new Map(tabsMeta.map(t => [t.title.toLowerCase(), t.title]));

  const pengTab = titleMap.get('pengajuan') || 'Pengajuan';
  const lapTab = titleMap.get('laporan') || 'Laporan';
  const histTab = titleMap.get('itemreviewhistory');
  const katTab = titleMap.get(KATEGORI_LAPORAN_SHEET.toLowerCase());

  const tabsToRead = [pengTab, lapTab, histTab, katTab].filter((x): x is string => Boolean(x));
  const rawByTab = await batchGetTabsRaw(token, spreadsheetId, tabsToRead);

  const pengRaw = rawByTab[pengTab] || [];
  const lapRaw = rawByTab[lapTab] || [];
  const histRaw = histTab ? rawByTab[histTab] || [] : [];
  const katRaw = katTab ? rawByTab[katTab] || [] : [];

  const pengHeader = Array.isArray(pengRaw[0]) && pengRaw[0].length > 0 ? pengRaw[0] : PENGAJUAN_DEFAULT_HEADERS;
  const lapHeader = Array.isArray(lapRaw[0]) && lapRaw[0].length > 0 ? lapRaw[0] : LAPORAN_DEFAULT_HEADERS;
  const histHeader = Array.isArray(histRaw[0]) && histRaw[0].length > 0 ? histRaw[0] : ITEM_REVIEW_HISTORY_DEFAULT_HEADERS;
  const katHeader = Array.isArray(katRaw[0]) && katRaw[0].length > 0 ? katRaw[0] : KATEGORI_LAPORAN_HEADERS;

  const pengColMap = buildHeaderIndexMap(pengHeader);
  const lapColMap = buildHeaderIndexMap(lapHeader);
  const histColMap = buildHeaderIndexMap(histHeader);
  const katColMap = buildHeaderIndexMap(katHeader);

  // 1. Parse all active Pengajuan rows
  const parsedPengajuan: ParsedPengajuanForArchive[] = [];
  const bbmReqIdsUpper = new Set<string>();
  const reqOwnerByUidUpper = new Map<string, string>();
  const reqStatusByUidUpper = new Map<string, string>();

  for (let i = 1; i < pengRaw.length; i++) {
    const row = pengRaw[i];
    if (!Array.isArray(row) || row.every(c => String(c ?? '').trim() === '')) continue;

    const id = String(getCell(row, pengColMap, ['uid', 'id'], 0) || '').trim();
    if (!id) continue;
    const idUpper = id.toUpperCase();
    const userEmail = String(getCell(row, pengColMap, ['useremail', 'email'], 1) || '').trim().toLowerCase();
    const siteId = String(getCell(row, pengColMap, ['siteid'], 4) || '').trim();
    const keterangan = String(getCell(row, pengColMap, ['keterangan'], 6) || '').trim();
    const status = String(getCell(row, pengColMap, ['status'], 7) || '').trim().toUpperCase();
    const jumlahPengajuan = parseNumeric(getCell(row, pengColMap, ['jumlahpengajuan'], 5));
    const adminActionAmount = parseNumeric(getCell(row, pengColMap, ['adminactionamount'], 10));

    const adminTimeMs = parseAnyDateToUtcDayMs(getCell(row, pengColMap, ['adminactiontime'], 15));
    const tsMs = parseAnyDateToUtcDayMs(getCell(row, pengColMap, ['timestamp'], 16));
    const pemakaianMs = parseAnyDateToUtcDayMs(getCell(row, pengColMap, ['tanggalpemakaian'], 3));
    const createdMs = parseAnyDateToUtcDayMs(getCell(row, pengColMap, ['createdat'], 12));

    const candidateDates = [adminTimeMs, tsMs, pemakaianMs, createdMs].filter(
      (d): d is number => d !== null
    );
    // Newest date among available fields protects recently closed old requests in BIMONTHLY mode
    const refDateMs = candidateDates.length > 0 ? Math.max(...candidateDates) : null;
    // Primary transaction date determines which yearly archive file (YYYY) receives this UID
    const dataYearDateMs = pemakaianMs ?? createdMs ?? tsMs ?? adminTimeMs;
    const ageDays = getAgeDays(refDateMs, resolved.todayMidnightUtcMs);

    const isBbm = isBbmDurenSawitRequest({ id, siteId, keterangan });
    if (isBbm) bbmReqIdsUpper.add(idUpper);
    reqOwnerByUidUpper.set(idUpper, userEmail);
    reqStatusByUidUpper.set(idUpper, status);

    parsedPengajuan.push({
      row,
      id,
      idUpper,
      userEmail,
      siteId,
      keterangan,
      status,
      jumlahPengajuan,
      adminActionAmount,
      refDateMs,
      dataYearDateMs,
      ageDays,
      isBbm,
      isSyntheticCarryForward: isSyntheticCarryForwardId(id)
    });
  }

  // 2. Parse all active Laporan rows
  const parsedLaporan: ParsedLaporanForArchive[] = [];
  const laporanByReqUidUpper = new Map<string, ParsedLaporanForArchive[]>();

  for (let i = 1; i < lapRaw.length; i++) {
    const row = lapRaw[i];
    if (!Array.isArray(row) || row.every(c => String(c ?? '').trim() === '')) continue;

    const itemId = String(getCell(row, lapColMap, ['itemuid', 'itemid', 'id'], 0) || '').trim();
    const requestId = String(getCell(row, lapColMap, ['uid', 'requestid', 'requestuid'], 1) || '').trim();
    if (!itemId && !requestId) continue;

    const item: ParsedLaporanForArchive = {
      row,
      itemId,
      itemIdUpper: itemId.toUpperCase(),
      requestId,
      requestIdUpper: requestId.toUpperCase(),
      nominal: parseNumeric(getCell(row, lapColMap, ['nominal', 'nominalrp', 'jumlah'], 3)),
      keterangan: String(getCell(row, lapColMap, ['keterangan'], 4) || '').trim(),
      statusManager: String(getCell(row, lapColMap, ['statusmanager'], 7) || '').trim().toUpperCase(),
      statusAdmin: String(getCell(row, lapColMap, ['statusadmin'], 9) || '').trim().toUpperCase()
    };

    parsedLaporan.push(item);
    if (item.requestIdUpper) {
      const bucket = laporanByReqUidUpper.get(item.requestIdUpper) || [];
      bucket.push(item);
      laporanByReqUidUpper.set(item.requestIdUpper, bucket);
    }
  }

  // 3. Check latest ItemReviewHistory timestamp per UID so recently audited CLOSED UIDs are protected in BIMONTHLY
  const latestHistDateByUidUpper = new Map<string, number>();
  for (let i = 1; i < histRaw.length; i++) {
    const row = histRaw[i];
    if (!Array.isArray(row)) continue;
    const reqUid = String(getCell(row, histColMap, ['requestuid'], 2) || '').trim().toUpperCase();
    if (!reqUid) continue;
    const dt = parseAnyDateToUtcDayMs(getCell(row, histColMap, ['timestamp'], 3));
    if (dt !== null) {
      const prev = latestHistDateByUidUpper.get(reqUid);
      if (prev === undefined || dt > prev) {
        latestHistDateByUidUpper.set(reqUid, dt);
      }
    }
  }

  // 4. Separate existing ADJ-CF-* (for single-row consolidation) & determine eligible Pengajuan UIDs grouped by data year
  const archivedUidSet = new Set<string>();
  const uidToYear = new Map<string, string>();
  const warnings: string[] = [];
  let skippedAnomalousCount = 0;
  let archivedClosedCount = 0;
  let archivedCancelledCount = 0;

  const existingCfByUser = new Map<string, number>();
  let existingCarryForwardRowCount = 0;
  let existingCarryForwardTotal = 0;

  const pengToArchive: ParsedPengajuanForArchive[] = [];
  const pengToKeepNonCf: ParsedPengajuanForArchive[] = [];

  const bucketsByYear = new Map<string, FinancialYearBucket>();
  const getOrCreateFinBucket = (y: string): FinancialYearBucket => {
    let bucket = bucketsByYear.get(y);
    if (!bucket) {
      const fileName = `DIOMS_ARSIP_FINANSIAL_${y}`;
      bucket = {
        year: y,
        fileName,
        existingArchiveSpreadsheetId: findExistingFinBatchId(fileName),
        pengajuanRows: [],
        pengajuanExpectedIds: [],
        laporanRows: [],
        laporanExpectedIds: [],
        histRows: [],
        histExpectedIds: [],
        katRows: [],
        katExpectedIds: [],
        archivedClosedCount: 0,
        archivedCancelledCount: 0,
        archivedTotalPengajuan: 0,
        archivedTotalTransferred: 0,
        archivedTotalClosed: 0,
        carryForwardDelta: 0
      };
      bucketsByYear.set(y, bucket);
    }
    return bucket;
  };

  for (const p of parsedPengajuan) {
    if (p.isSyntheticCarryForward) {
      // Collect valid ADJ-CF-* rows for single-row per-user consolidation; never archive synthetic rows!
      if (p.userEmail && p.status !== RequestStatus.CANCELLED && !p.isBbm) {
        existingCarryForwardRowCount++;
        existingCarryForwardTotal += p.adminActionAmount;
        existingCfByUser.set(p.userEmail, (existingCfByUser.get(p.userEmail) || 0) + p.adminActionAmount);
      } else {
        // Fallback safety: keep any malformed synthetic row untouched so Zero-Diff is guaranteed
        pengToKeepNonCf.push(p);
      }
      continue;
    }

    const isTargetStatus = p.status === RequestStatus.CLOSED || p.status === RequestStatus.CANCELLED;
    if (!isTargetStatus) {
      pengToKeepNonCf.push(p);
      continue;
    }

    const histDateMs = latestHistDateByUidUpper.get(p.idUpper) ?? null;
    const effectiveDateMs =
      p.refDateMs !== null && histDateMs !== null
        ? Math.max(p.refDateMs, histDateMs)
        : (p.refDateMs ?? histDateMs);
    const dataDateForYearMs = p.dataYearDateMs ?? effectiveDateMs;
    if (dataDateForYearMs === null) {
      pengToKeepNonCf.push(p);
      continue;
    }
    const dataYear = utcDayMsToYear(dataDateForYearMs);

    if (resolved.mode === 'ANNUAL') {
      if (dataYear !== String(resolved.targetYear)) {
        pengToKeepNonCf.push(p);
        continue;
      }
    } else {
      const effectiveAge = getAgeDays(effectiveDateMs, resolved.todayMidnightUtcMs);
      if (effectiveAge <= resolved.minAgeDays) {
        pengToKeepNonCf.push(p);
        continue;
      }
    }

    // Safety guard for anomalous CANCELLED requests with financial activity
    if (p.status === RequestStatus.CANCELLED) {
      const linkedItems = laporanByReqUidUpper.get(p.idUpper) || [];
      const hasApprovedUsage = linkedItems.some(
        it =>
          it.statusManager === ItemStatus.APPROVED &&
          it.statusAdmin === ItemStatus.APPROVED &&
          !isBbmDurenSawitUsageItem(it, bbmReqIdsUpper) &&
          Math.abs(it.nominal) > 0.01
      );
      if (hasApprovedUsage || Math.abs(p.adminActionAmount) > 0.01) {
        skippedAnomalousCount++;
        warnings.push(`UID ${p.id} (CANCELLED) dilewati karena memiliki nominal transfer/laporan disetujui.`);
        pengToKeepNonCf.push(p);
        continue;
      }
    }

    archivedUidSet.add(p.idUpper);
    uidToYear.set(p.idUpper, dataYear);
    pengToArchive.push(p);

    const bucket = getOrCreateFinBucket(dataYear);
    bucket.pengajuanRows.push(p.row);
    bucket.pengajuanExpectedIds.push(p.id);
    if (p.status === RequestStatus.CLOSED) {
      archivedClosedCount++;
      bucket.archivedClosedCount++;
    } else {
      archivedCancelledCount++;
      bucket.archivedCancelledCount++;
    }
  }

  existingCarryForwardTotal = Math.round(existingCarryForwardTotal * 100) / 100;

  // 5. Partition linked Laporan, ItemReviewHistory, KategoriLaporan strictly into parent UID's year bucket
  const lapToArchive: ParsedLaporanForArchive[] = [];
  const lapToKeep: ParsedLaporanForArchive[] = [];
  const archivedItemIdToYear = new Map<string, string>();

  for (const item of parsedLaporan) {
    const parentYear = uidToYear.get(item.requestIdUpper);
    if (parentYear) {
      lapToArchive.push(item);
      if (item.itemIdUpper) archivedItemIdToYear.set(item.itemIdUpper, parentYear);
      const bucket = getOrCreateFinBucket(parentYear);
      bucket.laporanRows.push(item.row);
      if (item.itemId) bucket.laporanExpectedIds.push(item.itemId);
    } else {
      lapToKeep.push(item);
    }
  }

  let histToArchiveCount = 0;
  const histToKeep: any[][] = [];
  for (let i = 1; i < histRaw.length; i++) {
    const row = histRaw[i];
    if (!Array.isArray(row) || row.every(c => String(c ?? '').trim() === '')) continue;
    const reqUid = String(getCell(row, histColMap, ['requestuid'], 2) || '').trim().toUpperCase();
    const itemUid = String(getCell(row, histColMap, ['itemuid'], 1) || '').trim().toUpperCase();
    const targetYear = (reqUid && uidToYear.get(reqUid)) || (itemUid && archivedItemIdToYear.get(itemUid)) || '';
    if (targetYear) {
      const bucket = getOrCreateFinBucket(targetYear);
      bucket.histRows.push(row);
      const hid = String(getCell(row, histColMap, ['historyid', 'id'], 0) || '').trim();
      if (hid) bucket.histExpectedIds.push(hid);
      histToArchiveCount++;
    } else {
      histToKeep.push(row);
    }
  }

  let katToArchiveCount = 0;
  const katToKeep: any[][] = [];
  for (let i = 1; i < katRaw.length; i++) {
    const row = katRaw[i];
    if (!Array.isArray(row) || row.every(c => String(c ?? '').trim() === '')) continue;
    const itemId = String(getCell(row, katColMap, ['itemid', 'itemuid'], 1) || '').trim().toUpperCase();
    const reqUid = String(getCell(row, katColMap, ['requestuid', 'uid'], 2) || '').trim().toUpperCase();
    const targetYear = (reqUid && uidToYear.get(reqUid)) || (itemId && archivedItemIdToYear.get(itemId)) || '';
    if (targetYear) {
      const bucket = getOrCreateFinBucket(targetYear);
      bucket.katRows.push(row);
      const kid = String(getCell(row, katColMap, ['kategoriid'], 0) || '').trim();
      if (kid) bucket.katExpectedIds.push(kid);
      katToArchiveCount++;
    } else {
      katToKeep.push(row);
    }
  }

  // 6. Compute exact BEFORE balances (per-user & global) matching locked Operational Balance formula
  const computeBalances = (
    reqs: Array<{ idUpper: string; userEmail: string; status: string; isBbm: boolean; adminActionAmount: number }>,
    items: ParsedLaporanForArchive[]
  ) => {
    const userBalances = new Map<string, number>();
    const reqMap = new Map<string, { userEmail: string; status: string; isBbm: boolean }>();
    let globalTransferred = 0;
    let globalClosed = 0;

    for (const r of reqs) {
      reqMap.set(r.idUpper, { userEmail: r.userEmail, status: r.status, isBbm: r.isBbm });
      if (r.status === RequestStatus.CANCELLED || r.isBbm) continue;
      globalTransferred += r.adminActionAmount;
      if (r.userEmail) {
        userBalances.set(r.userEmail, (userBalances.get(r.userEmail) || 0) + r.adminActionAmount);
      }
    }

    for (const it of items) {
      if (it.statusManager !== ItemStatus.APPROVED || it.statusAdmin !== ItemStatus.APPROVED) continue;
      if (isBbmDurenSawitUsageItem(it, bbmReqIdsUpper)) continue;
      globalClosed += it.nominal;
      const parent = reqMap.get(it.requestIdUpper);
      if (parent && parent.status !== RequestStatus.CANCELLED && !parent.isBbm && parent.userEmail) {
        userBalances.set(parent.userEmail, (userBalances.get(parent.userEmail) || 0) - it.nominal);
      }
    }

    return {
      userBalances,
      globalTransferred,
      globalClosed,
      globalSelisih: globalTransferred - globalClosed
    };
  };

  const beforeState = computeBalances(parsedPengajuan, parsedLaporan);

  // 7. Compute per-user & per-year-bucket archived totals (strictly from real archived UIDs; NEVER old ADJ-CF-*)
  let archivedTotalPengajuan = 0;
  let archivedTotalTransferred = 0;
  let archivedTotalClosed = 0;

  const userArchivedTransferred = new Map<string, number>();
  const userArchivedUsage = new Map<string, number>();

  for (const p of pengToArchive) {
    if (p.status === RequestStatus.CANCELLED) continue;
    const bucketYear = uidToYear.get(p.idUpper);
    const bucket = bucketYear ? bucketsByYear.get(bucketYear) : undefined;
    archivedTotalPengajuan += p.jumlahPengajuan;
    if (bucket) bucket.archivedTotalPengajuan += p.jumlahPengajuan;
    if (!p.isBbm) {
      archivedTotalTransferred += p.adminActionAmount;
      if (bucket) bucket.archivedTotalTransferred += p.adminActionAmount;
      if (p.userEmail) {
        userArchivedTransferred.set(
          p.userEmail,
          (userArchivedTransferred.get(p.userEmail) || 0) + p.adminActionAmount
        );
      }
    }
  }

  for (const it of lapToArchive) {
    if (it.statusManager !== ItemStatus.APPROVED || it.statusAdmin !== ItemStatus.APPROVED) continue;
    if (isBbmDurenSawitUsageItem(it, bbmReqIdsUpper)) continue;
    const bucketYear = uidToYear.get(it.requestIdUpper);
    const bucket = bucketYear ? bucketsByYear.get(bucketYear) : undefined;
    archivedTotalClosed += it.nominal;
    if (bucket) bucket.archivedTotalClosed += it.nominal;
    const owner = reqOwnerByUidUpper.get(it.requestIdUpper) || '';
    const parentStatus = reqStatusByUidUpper.get(it.requestIdUpper) || '';
    if (owner && parentStatus !== RequestStatus.CANCELLED) {
      userArchivedUsage.set(owner, (userArchivedUsage.get(owner) || 0) + it.nominal);
    }
  }

  // 8. Consolidate ALL ADJ-CF-* into at most ONE single row per user (placed cleanly at top of active Pengajuan)
  const allAffectedUsers = new Set<string>([
    ...existingCfByUser.keys(),
    ...userArchivedTransferred.keys(),
    ...userArchivedUsage.keys()
  ]);

  const carryForwardItems: ArchiveCarryForwardPreviewItem[] = [];
  let consolidatedCarryForwardTotal = 0;
  const carryForwardSyntheticPengajuan: Array<{
    row: any[];
    idUpper: string;
    userEmail: string;
    status: string;
    isBbm: boolean;
    adminActionAmount: number;
  }> = [];

  let cfIndex = 1;
  for (const uEmail of Array.from(allAffectedUsers).sort()) {
    const prevCf = Math.round((existingCfByUser.get(uEmail) || 0) * 100) / 100;
    const trf = userArchivedTransferred.get(uEmail) || 0;
    const use = userArchivedUsage.get(uEmail) || 0;
    const batchDelta = Math.round((trf - use) * 100) / 100;
    const consolidatedBalance = Math.round((prevCf + batchDelta) * 100) / 100;

    if (Math.abs(prevCf) > 0.01 || Math.abs(batchDelta) > 0.01) {
      carryForwardItems.push({
        userEmail: uEmail,
        previousCarryForward: prevCf,
        archivedTransferred: trf,
        archivedApprovedUsage: use,
        deltaBalance: batchDelta,
        consolidatedBalance: Math.abs(consolidatedBalance) > 0.01 ? consolidatedBalance : 0
      });
    }

    if (Math.abs(consolidatedBalance) > 0.01) {
      consolidatedCarryForwardTotal += consolidatedBalance;
      const cfPrefix =
        resolved.mode === 'ANNUAL' && resolved.targetYear
          ? `ADJ-CF-${resolved.targetYear}-${archiveIdForRows.slice(-4)}`
          : `ADJ-CF-${archiveIdForRows.slice(-8)}`;
      const cfId = `${cfPrefix}-${String(cfIndex).padStart(3, '0')}`;
      cfIndex++;
      const cfRow = buildCarryForwardSheetRow(pengHeader, {
        id: cfId,
        userEmail: uEmail,
        cutoffDate: resolved.cutoffDate,
        deltaBalance: consolidatedBalance,
        archiveId: archiveIdForRows,
        mode: resolved.mode,
        targetYear: resolved.targetYear
      });
      carryForwardSyntheticPengajuan.push({
        row: cfRow,
        idUpper: cfId.toUpperCase(),
        userEmail: uEmail,
        status: RequestStatus.CLOSED,
        isBbm: false,
        adminActionAmount: consolidatedBalance
      });
    }
  }

  consolidatedCarryForwardTotal = Math.round(consolidatedCarryForwardTotal * 100) / 100;
  // Net delta recorded in ArchiveMeta so sum(ArchiveMeta.carryForwardTotal) === active ADJ-CF-* sum at all times
  const netCarryForwardDelta = Math.round((consolidatedCarryForwardTotal - existingCarryForwardTotal) * 100) / 100;

  // Attribute per-year bucket carryForwardDelta so multi-year ArchiveMeta rows sum EXACTLY to netCarryForwardDelta
  const yearBuckets = Array.from(bucketsByYear.values()).sort((a, b) => a.year.localeCompare(b.year));
  let assignedDeltaSum = 0;
  for (let i = 0; i < yearBuckets.length; i++) {
    const b = yearBuckets[i];
    if (i < yearBuckets.length - 1) {
      b.carryForwardDelta = Math.round((b.archivedTotalTransferred - b.archivedTotalClosed) * 100) / 100;
      assignedDeltaSum += b.carryForwardDelta;
    } else {
      b.carryForwardDelta = Math.round((netCarryForwardDelta - assignedDeltaSum) * 100) / 100;
    }
  }
  const sumBucketDeltas = Math.round(yearBuckets.reduce((acc, b) => acc + b.carryForwardDelta, 0) * 100) / 100;

  // 9. Mandatory Zero-Diff Verification (Per-User, Global, AND Opsi B Roll-up Alignment)
  const afterState = computeBalances(
    [...carryForwardSyntheticPengajuan, ...pengToKeepNonCf],
    lapToKeep
  );

  const allUsersChecked = new Set<string>([
    ...beforeState.userBalances.keys(),
    ...afterState.userBalances.keys()
  ]);
  let maxUserBalanceDiff = 0;
  for (const u of allUsersChecked) {
    const bVal = beforeState.userBalances.get(u) || 0;
    const aVal = afterState.userBalances.get(u) || 0;
    const diff = Math.abs(bVal - aVal);
    if (diff > maxUserBalanceDiff) maxUserBalanceDiff = diff;
  }

  const globalSelisihDiff = Math.abs(beforeState.globalSelisih - afterState.globalSelisih);
  const opsiBRollupDiff =
    pengToArchive.length > 0
      ? Math.abs(existingCarryForwardTotal + sumBucketDeltas - consolidatedCarryForwardTotal)
      : 0;
  const zeroDiffVerified = maxUserBalanceDiff <= 0.01 && globalSelisihDiff <= 0.01 && opsiBRollupDiff <= 0.01;

  if (!zeroDiffVerified) {
    warnings.push(
      `PERINGATAN KRITIS: Verifikasi Zero-Diff gagal (selisih user maks Rp ${maxUserBalanceDiff.toFixed(2)}, selisih global Rp ${globalSelisihDiff.toFixed(2)}, selisih roll-up Rp ${opsiBRollupDiff.toFixed(2)}). Eksekusi diblokir demi keamanan saldo.`
    );
  }

  const targetFiles: ArchiveTargetFilePreview[] = yearBuckets.map(b => ({
    year: b.year,
    fileName: b.fileName,
    existingArchiveSpreadsheetId: b.existingArchiveSpreadsheetId,
    totalRows: b.pengajuanRows.length + b.laporanRows.length + b.histRows.length + b.katRows.length,
    rowCounts: {
      pengajuan: b.pengajuanRows.length,
      laporan: b.laporanRows.length,
      itemReviewHistory: b.histRows.length,
      kategoriLaporan: b.katRows.length
    }
  }));

  const primaryFileName =
    targetFiles.length === 1
      ? targetFiles[0].fileName
      : targetFiles.length > 1
        ? targetFiles.map(t => t.fileName).join(', ')
        : `DIOMS_ARSIP_FINANSIAL_${defaultYearStr}`;
  const primaryExistingId =
    targetFiles.length === 1
      ? targetFiles[0].existingArchiveSpreadsheetId
      : findExistingFinBatchId(`DIOMS_ARSIP_FINANSIAL_${defaultYearStr}`);

  if (targetFiles.length > 1) {
    warnings.push(
      `UID Finansial mencakup ${targetFiles.length} tahun transaksi (${targetFiles.map(t => t.year).join(', ')}) dan akan dipisahkan otomatis ke masing-masing file arsip tahunan.`
    );
  }

  const totalRowsToArchive =
    pengToArchive.length + lapToArchive.length + histToArchiveCount + katToArchiveCount;
  if (pengToArchive.length === 0 && warnings.length === 0) {
    warnings.push(
      resolved.mode === 'ANNUAL'
        ? `Belum ada UID berstatus CLOSED atau CANCELLED untuk tahun ${resolved.targetYear} yang dapat diarsipkan.`
        : `Belum ada UID berstatus CLOSED atau CANCELLED yang berusia lebih dari ${resolved.minAgeDays} hari (sebelum ${resolved.cutoffDate}).`
    );
  }

  // Place consolidated single ADJ-CF-* rows at the very top of active Pengajuan (start of new period)
  const finalPengToKeepRows = [
    ...carryForwardSyntheticPengajuan.map(cf => cf.row),
    ...pengToKeepNonCf.map(p => p.row)
  ];

  const preview: ArchivePreviewResult = {
    type: 'FINANCIAL',
    mode: resolved.mode,
    targetYear: resolved.targetYear,
    spreadsheetId,
    minAgeDays: resolved.minAgeDays,
    cutoffDate: resolved.cutoffDate,
    targetFileName: primaryFileName,
    existingArchiveSpreadsheetId: primaryExistingId,
    targetFiles,
    totalRowsToArchive,
    rowCounts: {
      pengajuan: pengToArchive.length,
      laporan: lapToArchive.length,
      itemReviewHistory: histToArchiveCount,
      kategoriLaporan: katToArchiveCount
    },
    remainingRowCounts: {
      pengajuan: finalPengToKeepRows.length,
      laporan: lapToKeep.length,
      itemReviewHistory: histToKeep.length,
      kategoriLaporan: katToKeep.length
    },
    archivedClosedCount,
    archivedCancelledCount,
    skippedAnomalousCount,
    archivedTotalPengajuan,
    archivedTotalTransferred,
    archivedTotalClosed,
    carryForwardItems,
    carryForwardTotal: netCarryForwardDelta,
    existingCarryForwardRowCount,
    existingCarryForwardTotal,
    consolidatedCarryForwardCount: carryForwardSyntheticPengajuan.length,
    consolidatedCarryForwardTotal,
    zeroDiffVerified,
    maxUserBalanceDiff: Math.round(maxUserBalanceDiff * 100) / 100,
    globalSelisihBefore: Math.round(beforeState.globalSelisih * 100) / 100,
    globalSelisihAfter: Math.round(afterState.globalSelisih * 100) / 100,
    sampleUids: pengToArchive.slice(0, 12).map(p => p.id),
    warnings
  };

  return {
    mode: resolved.mode,
    targetYear: resolved.targetYear,
    minAgeDays: resolved.minAgeDays,
    cutoffDate: resolved.cutoffDate,
    targetFileName: primaryFileName,
    existingArchiveSpreadsheetId: primaryExistingId,
    yearBuckets,
    tabs: {
      pengajuan: {
        header: pengHeader,
        oldLen: pengRaw.length,
        toArchiveCount: pengToArchive.length,
        toKeep: finalPengToKeepRows
      },
      laporan: {
        header: lapHeader,
        oldLen: lapRaw.length,
        toArchiveCount: lapToArchive.length,
        toKeep: lapToKeep.map(l => l.row)
      },
      itemReviewHistory: {
        exists: Boolean(histTab && histRaw.length > 0),
        header: histHeader,
        oldLen: histRaw.length,
        toArchiveCount: histToArchiveCount,
        toKeep: histToKeep
      },
      kategoriLaporan: {
        exists: Boolean(katTab && katRaw.length > 0),
        header: katHeader,
        oldLen: katRaw.length,
        toArchiveCount: katToArchiveCount,
        toKeep: katToKeep
      }
    },
    carryForwardItems,
    carryForwardTotal: netCarryForwardDelta,
    existingCarryForwardRowCount,
    existingCarryForwardTotal,
    consolidatedCarryForwardCount: carryForwardSyntheticPengajuan.length,
    consolidatedCarryForwardTotal,
    archivedTotalPengajuan,
    archivedTotalTransferred,
    archivedTotalClosed,
    archivedClosedCount,
    archivedCancelledCount,
    zeroDiffVerified,
    preview
  };
}

export async function previewArchiveOperation(
  type: ArchiveCategoryType,
  spreadsheetId?: string,
  minAgeDays = 60,
  options?: ArchiveOperationOptions
): Promise<ArchivePreviewResult> {
  const sid = (spreadsheetId || readServerConfig().spreadsheetId || '').trim();
  if (!sid) throw new Error('Spreadsheet ID aktif tidak ditemukan.');

  const tokenRes = await getServerAccessToken();
  if (!tokenRes.token) throw new Error('Token Google server tidak tersedia.');

  if (type === 'NON_FINANCIAL') {
    const plan = await computeNonFinancialPlan(tokenRes.token, sid, minAgeDays, options);
    return plan.preview;
  }

  const plan = await computeFinancialPlan(tokenRes.token, sid, minAgeDays, 'PREVIEW', options);
  return plan.preview;
}

export async function executeArchiveOperation(
  type: ArchiveCategoryType,
  actorEmail: string,
  spreadsheetId?: string,
  minAgeDays = 60,
  options?: ArchiveOperationOptions
): Promise<ArchiveExecuteResult> {
  const sid = (spreadsheetId || readServerConfig().spreadsheetId || '').trim();
  if (!sid) throw new Error('Spreadsheet ID aktif tidak ditemukan.');

  const lockKey = `${sid}:${type}`;
  if (activeArchiveLocks.has(lockKey)) {
    throw new Error('Proses pengarsipan untuk kategori ini sedang berjalan. Mohon tunggu hingga selesai.');
  }

  activeArchiveLocks.add(lockKey);
  try {
    const tokenRes = await getServerAccessToken();
    if (!tokenRes.token) throw new Error('Token Google server tidak tersedia.');
    const token = tokenRes.token;

    const { timestamp: executedAt } = getJakartaNowParts();
    const rand = Math.floor(1000 + Math.random() * 9000);
    const baseArchiveId = `ARC-${type === 'FINANCIAL' ? 'FIN' : 'NON'}-${Date.now()}-${rand}`;

    const existingSummary = await getArchiveSummary(sid, true);
    const knownBatches: ArchiveBatchMeta[] = [...existingSummary.batches];

    if (type === 'NON_FINANCIAL') {
      const plan = await computeNonFinancialPlan(token, sid, minAgeDays, options);
      if (plan.preview.totalRowsToArchive === 0 || plan.yearBuckets.length === 0) {
        throw new Error(
          plan.mode === 'ANNUAL'
            ? `Tidak ada data Non-Finansial tahun ${plan.targetYear} yang dapat diarsipkan.`
            : `Tidak ada data Non-Finansial berusia lebih dari ${plan.minAgeDays} hari untuk diarsipkan.`
        );
      }

      const modeTag =
        plan.mode === 'ANNUAL'
          ? `[TAHUNAN ${plan.targetYear}]`
          : `[2-BULANAN >${plan.minAgeDays} HARI]`;

      const createdBatches: ArchiveBatchMeta[] = [];

      // 1-4. Write & verify EVERY yearly archive file BEFORE compacting any active tab
      for (const bucket of plan.yearBuckets) {
        const targetSheet = await createOrReuseArchiveSpreadsheet(
          token,
          sid,
          'NON_FINANCIAL',
          bucket.year,
          knownBatches
        );

        const archiveTabSpecs: Array<{ title: string; headers: string[] }> = [];
        const tabsNeedingAppend: string[] = [];
        if (bucket.activityRows.length > 0) {
          archiveTabSpecs.push({ title: 'Activity', headers: plan.tabs.activity.header.map(String) });
          tabsNeedingAppend.push('Activity');
        }
        if (bucket.resetDeviceLogRows.length > 0) {
          archiveTabSpecs.push({
            title: 'ResetDeviceLog',
            headers: plan.tabs.resetDeviceLog.header.map(String)
          });
          tabsNeedingAppend.push('ResetDeviceLog');
        }
        await ensureTabsAndHeaders(token, targetSheet.spreadsheetId, archiveTabSpecs);

        // Idempotency guard on reused yearly archive files: skip IDs already present from any interrupted retry
        const existingIdsByTab = targetSheet.reused
          ? await getExistingIdsInArchiveTabs(token, targetSheet.spreadsheetId, tabsNeedingAppend)
          : new Map<string, Set<string>>();

        if (bucket.activityRows.length > 0) {
          const rowsToWrite = filterOutAlreadyArchivedRows(
            bucket.activityRows,
            existingIdsByTab.get('Activity')
          );
          if (rowsToWrite.length > 0) {
            await appendRowsChunked(token, targetSheet.spreadsheetId, 'Activity', rowsToWrite);
          }
        }
        if (bucket.resetDeviceLogRows.length > 0) {
          const rowsToWrite = filterOutAlreadyArchivedRows(
            bucket.resetDeviceLogRows,
            existingIdsByTab.get('ResetDeviceLog')
          );
          if (rowsToWrite.length > 0) {
            await appendRowsChunked(token, targetSheet.spreadsheetId, 'ResetDeviceLog', rowsToWrite);
          }
        }

        await verifyWrittenRowsInArchive(token, targetSheet.spreadsheetId, [
          {
            tabTitle: 'Activity',
            expectedIds: bucket.activityExpectedIds,
            minTotalDataRows: bucket.activityRows.length
          },
          {
            tabTitle: 'ResetDeviceLog',
            expectedIds: bucket.resetDeviceLogExpectedIds,
            minTotalDataRows: bucket.resetDeviceLogRows.length
          }
        ]);

        const bucketArchiveId =
          plan.yearBuckets.length > 1 ? `${baseArchiveId}-${bucket.year}` : baseArchiveId;
        const bucketTotal = bucket.activityRows.length + bucket.resetDeviceLogRows.length;
        const protectedNote =
          plan.protectedActivityCount > 0
            ? `, ${plan.protectedActivityCount} Activity aktif dilindungi`
            : '';

        const batch: ArchiveBatchMeta = {
          archiveId: bucketArchiveId,
          type: 'NON_FINANCIAL',
          cutoffDate: plan.cutoffDate,
          minAgeDays: plan.minAgeDays,
          executedAt,
          executedBy: actorEmail,
          archiveSpreadsheetId: targetSheet.spreadsheetId,
          archiveFileName: targetSheet.fileName,
          archiveWebUrl: targetSheet.webUrl,
          rowCounts: {
            activity: bucket.activityRows.length,
            resetDeviceLog: bucket.resetDeviceLogRows.length
          },
          archivedTotalPengajuan: 0,
          archivedTotalTransferred: 0,
          archivedTotalClosed: 0,
          carryForwardCount: 0,
          carryForwardTotal: 0,
          archivedClosedCount: 0,
          archivedCancelledCount: 0,
          zeroDiffVerified: true,
          status: 'COMPLETED',
          notes: `${modeTag} Arsip Non-Finansial Tahun ${bucket.year} (${bucketTotal} baris${protectedNote})`
        };
        createdBatches.push(batch);
        knownBatches.unshift(batch);
      }

      // 5. Compact active tabs safely (only after ALL year files are verified!)
      if (plan.tabs.activity.exists && plan.tabs.activity.toArchiveCount > 0) {
        await compactActiveTabSafely(
          token,
          sid,
          'Activity',
          plan.tabs.activity.header,
          plan.tabs.activity.toKeep,
          plan.tabs.activity.oldLen
        );
      }
      if (plan.tabs.resetDeviceLog.exists && plan.tabs.resetDeviceLog.toArchiveCount > 0) {
        await compactActiveTabSafely(
          token,
          sid,
          'ResetDeviceLog',
          plan.tabs.resetDeviceLog.header,
          plan.tabs.resetDeviceLog.toKeep,
          plan.tabs.resetDeviceLog.oldLen
        );
      }

      // 6. Persist ArchiveMeta rows (1 per yearly archive file touched)
      await ensureTabsAndHeaders(token, sid, [{ title: ARCHIVE_META_SHEET, headers: ARCHIVE_META_HEADERS }]);
      await appendRowsChunked(
        token,
        sid,
        ARCHIVE_META_SHEET,
        createdBatches.map(b => archiveBatchToRow(b))
      );

      const curMeta = await getMasterCacheVersions(sid).catch(() => null);
      const needsTitleBump = Boolean(
        curMeta &&
          Array.isArray(curMeta.titles) &&
          curMeta.titles.length > 0 &&
          !curMeta.titles.some(t => t.trim().toLowerCase() === ARCHIVE_META_SHEET.toLowerCase())
      );
      if (needsTitleBump && curMeta) {
        void bumpMasterCacheVersion(sid, ['sheetTitles', 'archiveMeta'], {
          titles: [...curMeta.titles, ARCHIVE_META_SHEET]
        });
      } else {
        void bumpMasterCacheVersion(sid, ['archiveMeta']);
      }
      invalidateArchiveCaches(sid);
      invalidateServerSyncCache(sid, ['activity', 'resetDeviceLog'], { includeTitles: true });
      const updatedSummary = await getArchiveSummary(sid, true);

      return {
        success: true,
        batch: createdBatches[createdBatches.length - 1],
        batches: createdBatches,
        summary: updatedSummary,
        warnings: plan.preview.warnings
      };
    }

    // FINANCIAL ARCHIVE
    const plan = await computeFinancialPlan(token, sid, minAgeDays, baseArchiveId, options);
    if ((plan.preview.rowCounts.pengajuan || 0) === 0 || plan.yearBuckets.length === 0) {
      throw new Error(
        plan.mode === 'ANNUAL'
          ? `Tidak ada UID berstatus CLOSED/CANCELLED tahun ${plan.targetYear} untuk diarsipkan.`
          : `Tidak ada UID berstatus CLOSED/CANCELLED berusia lebih dari ${plan.minAgeDays} hari untuk diarsipkan.`
      );
    }
    if (!plan.zeroDiffVerified) {
      throw new Error(
        'Pengarsipan Finansial dibatalkan otomatis karena Verifikasi Zero-Diff saldo tidak lolos (selisih > Rp 0,01). Data aktif tidak diubah.'
      );
    }

    const modeTag =
      plan.mode === 'ANNUAL'
        ? `[TAHUNAN ${plan.targetYear}]`
        : `[2-BULANAN >${plan.minAgeDays} HARI]`;

    const createdBatches: ArchiveBatchMeta[] = [];

    // 1-4. Write & verify EVERY yearly financial archive file BEFORE touching ANY active tab
    for (let bIdx = 0; bIdx < plan.yearBuckets.length; bIdx++) {
      const bucket = plan.yearBuckets[bIdx];
      const targetSheet = await createOrReuseArchiveSpreadsheet(
        token,
        sid,
        'FINANCIAL',
        bucket.year,
        knownBatches
      );

      const archiveTabSpecs: Array<{ title: string; headers: string[] }> = [
        { title: 'Pengajuan', headers: plan.tabs.pengajuan.header.map(String) },
        { title: 'Laporan', headers: plan.tabs.laporan.header.map(String) },
        { title: 'ItemReviewHistory', headers: plan.tabs.itemReviewHistory.header.map(String) }
      ];
      const tabsNeedingAppend = ['Pengajuan'];
      if (bucket.laporanRows.length > 0) tabsNeedingAppend.push('Laporan');
      if (bucket.histRows.length > 0) tabsNeedingAppend.push('ItemReviewHistory');
      if (bucket.katRows.length > 0) {
        archiveTabSpecs.push({
          title: KATEGORI_LAPORAN_SHEET,
          headers: plan.tabs.kategoriLaporan.header.map(String)
        });
        tabsNeedingAppend.push(KATEGORI_LAPORAN_SHEET);
      }
      await ensureTabsAndHeaders(token, targetSheet.spreadsheetId, archiveTabSpecs);

      // Idempotency guard on reused yearly archive files
      const existingIdsByTab = targetSheet.reused
        ? await getExistingIdsInArchiveTabs(token, targetSheet.spreadsheetId, tabsNeedingAppend)
        : new Map<string, Set<string>>();

      const pengToWrite = filterOutAlreadyArchivedRows(
        bucket.pengajuanRows,
        existingIdsByTab.get('Pengajuan')
      );
      if (pengToWrite.length > 0) {
        await appendRowsChunked(token, targetSheet.spreadsheetId, 'Pengajuan', pengToWrite);
      }
      if (bucket.laporanRows.length > 0) {
        const lapToWrite = filterOutAlreadyArchivedRows(
          bucket.laporanRows,
          existingIdsByTab.get('Laporan')
        );
        if (lapToWrite.length > 0) {
          await appendRowsChunked(token, targetSheet.spreadsheetId, 'Laporan', lapToWrite);
        }
      }
      if (bucket.histRows.length > 0) {
        const histToWrite = filterOutAlreadyArchivedRows(
          bucket.histRows,
          existingIdsByTab.get('ItemReviewHistory')
        );
        if (histToWrite.length > 0) {
          await appendRowsChunked(token, targetSheet.spreadsheetId, 'ItemReviewHistory', histToWrite);
        }
      }
      if (bucket.katRows.length > 0) {
        const katToWrite = filterOutAlreadyArchivedRows(
          bucket.katRows,
          existingIdsByTab.get(KATEGORI_LAPORAN_SHEET)
        );
        if (katToWrite.length > 0) {
          await appendRowsChunked(token, targetSheet.spreadsheetId, KATEGORI_LAPORAN_SHEET, katToWrite);
        }
      }

      await verifyWrittenRowsInArchive(token, targetSheet.spreadsheetId, [
        {
          tabTitle: 'Pengajuan',
          expectedIds: bucket.pengajuanExpectedIds,
          minTotalDataRows: bucket.pengajuanRows.length
        },
        {
          tabTitle: 'Laporan',
          expectedIds: bucket.laporanExpectedIds,
          minTotalDataRows: bucket.laporanRows.length
        },
        {
          tabTitle: 'ItemReviewHistory',
          expectedIds: bucket.histExpectedIds,
          minTotalDataRows: bucket.histRows.length
        },
        {
          tabTitle: KATEGORI_LAPORAN_SHEET,
          expectedIds: bucket.katExpectedIds,
          minTotalDataRows: bucket.katRows.length
        }
      ]);

      const bucketArchiveId =
        plan.yearBuckets.length > 1 ? `${baseArchiveId}-${bucket.year}` : baseArchiveId;
      const isLastBucket = bIdx === plan.yearBuckets.length - 1;

      const batch: ArchiveBatchMeta = {
        archiveId: bucketArchiveId,
        type: 'FINANCIAL',
        cutoffDate: plan.cutoffDate,
        minAgeDays: plan.minAgeDays,
        executedAt,
        executedBy: actorEmail,
        archiveSpreadsheetId: targetSheet.spreadsheetId,
        archiveFileName: targetSheet.fileName,
        archiveWebUrl: targetSheet.webUrl,
        rowCounts: {
          pengajuan: bucket.pengajuanRows.length,
          laporan: bucket.laporanRows.length,
          itemReviewHistory: bucket.histRows.length,
          kategoriLaporan: bucket.katRows.length
        },
        archivedTotalPengajuan: bucket.archivedTotalPengajuan,
        archivedTotalTransferred: bucket.archivedTotalTransferred,
        archivedTotalClosed: bucket.archivedTotalClosed,
        carryForwardCount: isLastBucket ? plan.consolidatedCarryForwardCount : 0,
        carryForwardTotal: bucket.carryForwardDelta,
        archivedClosedCount: bucket.archivedClosedCount,
        archivedCancelledCount: bucket.archivedCancelledCount,
        zeroDiffVerified: true,
        status: 'COMPLETED',
        notes: `${modeTag} Arsip Finansial Tahun ${bucket.year} (${bucket.archivedClosedCount} CLOSED, ${bucket.archivedCancelledCount} CANCELLED, ${plan.consolidatedCarryForwardCount} CF Terkonsolidasi)`
      };
      createdBatches.push(batch);
      knownBatches.unshift(batch);
    }

    // 5. Compact active financial tabs (Pengajuan starts with consolidated single ADJ-CF-* rows per user!)
    await compactActiveTabSafely(
      token,
      sid,
      'Pengajuan',
      plan.tabs.pengajuan.header,
      plan.tabs.pengajuan.toKeep,
      plan.tabs.pengajuan.oldLen
    );
    if (plan.tabs.laporan.toArchiveCount > 0) {
      await compactActiveTabSafely(
        token,
        sid,
        'Laporan',
        plan.tabs.laporan.header,
        plan.tabs.laporan.toKeep,
        plan.tabs.laporan.oldLen
      );
    }
    if (plan.tabs.itemReviewHistory.exists && plan.tabs.itemReviewHistory.toArchiveCount > 0) {
      await compactActiveTabSafely(
        token,
        sid,
        'ItemReviewHistory',
        plan.tabs.itemReviewHistory.header,
        plan.tabs.itemReviewHistory.toKeep,
        plan.tabs.itemReviewHistory.oldLen
      );
    }
    if (plan.tabs.kategoriLaporan.exists && plan.tabs.kategoriLaporan.toArchiveCount > 0) {
      await compactActiveTabSafely(
        token,
        sid,
        KATEGORI_LAPORAN_SHEET,
        plan.tabs.kategoriLaporan.header,
        plan.tabs.kategoriLaporan.toKeep,
        plan.tabs.kategoriLaporan.oldLen
      );
    }

    // 6. Persist ArchiveMeta batch rows (Opsi B Roll-up source of truth)
    await ensureTabsAndHeaders(token, sid, [{ title: ARCHIVE_META_SHEET, headers: ARCHIVE_META_HEADERS }]);
    await appendRowsChunked(
      token,
      sid,
      ARCHIVE_META_SHEET,
      createdBatches.map(b => archiveBatchToRow(b))
    );

    // 7. Invalidate all active server caches so next requests read compacted data cleanly
    invalidateUsageCache(sid);
    invalidateHistoryCache(sid);
    invalidateKategoriRowsCache(sid);
    const curMeta = await getMasterCacheVersions(sid).catch(() => null);
    const needsTitleBump = Boolean(
      curMeta &&
        Array.isArray(curMeta.titles) &&
        curMeta.titles.length > 0 &&
        !curMeta.titles.some(t => t.trim().toLowerCase() === ARCHIVE_META_SHEET.toLowerCase())
    );
    if (needsTitleBump && curMeta) {
      void bumpMasterCacheVersion(sid, ['sheetTitles', 'archiveMeta'], {
        titles: [...curMeta.titles, ARCHIVE_META_SHEET]
      });
    } else {
      void bumpMasterCacheVersion(sid, ['archiveMeta']);
    }
    invalidateArchiveCaches(sid);
    invalidateServerSyncCache(sid, undefined, { includeTitles: true });

    const updatedSummary = await getArchiveSummary(sid, true);
    return {
      success: true,
      batch: createdBatches[createdBatches.length - 1],
      batches: createdBatches,
      summary: updatedSummary,
      warnings: plan.preview.warnings
    };
  } finally {
    activeArchiveLocks.delete(lockKey);
  }
}

// ---------------------------------------------------------------------------
// ON-DEMAND VIEW-ONLY ARCHIVE READERS (Role-Scoped & Cached)
// ---------------------------------------------------------------------------

async function getManagerScopeMaps(
  token: string,
  spreadsheetId: string
): Promise<{ subordinatesByManager: Map<string, Set<string>>; divisiByEmail: Map<string, string> }> {
  const now = Date.now();
  const cached = managerSubordinatesCache.get(spreadsheetId);
  if (cached && now - cached.cachedAt < USERS_SUBORDINATE_TTL_MS) {
    return { subordinatesByManager: cached.map, divisiByEmail: cached.divisiByEmail };
  }

  const res = await fetchWithRetry(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Users`,
    { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } },
    15_000,
    1
  );
  const subordinatesByManager = new Map<string, Set<string>>();
  const divisiByEmail = new Map<string, string>();

  if (res.ok) {
    const json: any = await res.json();
    const rows: any[][] = Array.isArray(json?.values) ? json.values : [];
    if (rows.length > 1) {
      const colMap = buildHeaderIndexMap(rows[0]);
      for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        const email = String(getCell(row, colMap, ['email'], 3) || '').trim().toLowerCase();
        const mgr = String(getCell(row, colMap, ['manageremail'], 5) || '').trim().toLowerCase();
        const div = String(getCell(row, colMap, ['divisi'], 6) || '').trim();
        if (!email) continue;
        if (div) divisiByEmail.set(email, div);
        if (mgr) {
          const set = subordinatesByManager.get(mgr) || new Set<string>();
          set.add(email);
          subordinatesByManager.set(mgr, set);
        }
      }
    }
  }

  managerSubordinatesCache.set(spreadsheetId, { map: subordinatesByManager, divisiByEmail, cachedAt: now });
  return { subordinatesByManager, divisiByEmail };
}

function mapArchivedPengajuanRow(
  row: any[],
  colMap: Map<string, number>,
  batch: ArchiveBatchMeta
): ArchivedBudgetRequestRecord | null {
  const id = String(getCell(row, colMap, ['uid', 'id'], 0) || '').trim();
  if (!id) return null;
  const rawStatus = String(getCell(row, colMap, ['status'], 7) || RequestStatus.CLOSED).trim().toUpperCase();
  const status = (Object.values(RequestStatus).includes(rawStatus as RequestStatus)
    ? rawStatus
    : RequestStatus.CLOSED) as RequestStatus;

  const rawTransferUrl = String(getCell(row, colMap, ['buktitransferurl'], 13) || '').trim();
  const safeTransferUrl = /^(?:https?:\/\/|\/|$)/i.test(rawTransferUrl) ? rawTransferUrl : '';

  return {
    id,
    userEmail: String(getCell(row, colMap, ['useremail', 'email'], 1) || '').trim(),
    managerEmail: String(getCell(row, colMap, ['manageremail'], 2) || '').trim(),
    tanggalPemakaian: String(getCell(row, colMap, ['tanggalpemakaian'], 3) || '').trim(),
    siteId: String(getCell(row, colMap, ['siteid'], 4) || '').trim(),
    jumlahPengajuan: parseNumeric(getCell(row, colMap, ['jumlahpengajuan'], 5)),
    keterangan: String(getCell(row, colMap, ['keterangan'], 6) || '').trim(),
    status,
    managerActionAmount: parseNumeric(getCell(row, colMap, ['manageractionamount'], 8)),
    managerComment: String(getCell(row, colMap, ['managercomment'], 9) || '').trim(),
    adminActionAmount: parseNumeric(getCell(row, colMap, ['adminactionamount'], 10)),
    adminComment: String(getCell(row, colMap, ['admincomment'], 11) || '').trim(),
    createdAt: String(getCell(row, colMap, ['createdat'], 12) || '').trim(),
    buktiTransferUrl: safeTransferUrl,
    buktiTransferFileId: String(getCell(row, colMap, ['buktitransferfileid'], 14) || '').trim(),
    adminActionTime: String(getCell(row, colMap, ['adminactiontime'], 15) || '').trim(),
    timestamp: String(getCell(row, colMap, ['timestamp'], 16) || '').trim(),
    isArchived: true,
    archiveId: batch.archiveId,
    archiveSpreadsheetId: batch.archiveSpreadsheetId,
    archiveFileName: batch.archiveFileName,
    archiveCutoffDate: batch.cutoffDate
  };
}

function mapArchivedUsageRow(row: any[], colMap: Map<string, number>): UsageReportItem | null {
  const id = String(getCell(row, colMap, ['itemuid', 'itemid', 'id'], 0) || '').trim();
  const requestId = String(getCell(row, colMap, ['uid', 'requestid', 'requestuid'], 1) || '').trim();
  if (!id || !requestId) return null;

  const rawUrl = String(getCell(row, colMap, ['buktiurl', 'drivefileurl'], 5) || '').trim();
  const buktiUrl = /^(?:https?:\/\/|\/|$)/i.test(rawUrl) ? rawUrl : '';
  const buktiFileId = String(getCell(row, colMap, ['buktifileid', 'drivefileid'], 6) || '').trim();

  const rawIsBbm = String(getCell(row, colMap, ['isbbm'], 13) || '').trim().toUpperCase();
  const rawIsGenset = String(getCell(row, colMap, ['isgenset'], 15) || '').trim().toUpperCase();
  const updatedAt = String(getCell(row, colMap, ['updatedat'], 11) || '').trim();
  const timestamp = String(getCell(row, colMap, ['timestamp', 'createdat'], 12) || updatedAt).trim();

  return {
    id,
    requestId,
    tanggalPenggunaan: String(getCell(row, colMap, ['tanggalpenggunaan', 'tanggalnota', 'tanggal'], 2) || '').trim(),
    nominal: parseNumeric(getCell(row, colMap, ['nominal', 'nominalrp', 'jumlah'], 3)),
    keterangan: String(getCell(row, colMap, ['keterangan'], 4) || '').trim(),
    buktiUrl,
    buktiFileId,
    statusManager: (String(getCell(row, colMap, ['statusmanager'], 7) || ItemStatus.PENDING).trim().toUpperCase() as ItemStatus) || ItemStatus.PENDING,
    managerComment: String(getCell(row, colMap, ['managercomment'], 8) || '').trim(),
    statusAdmin: (String(getCell(row, colMap, ['statusadmin'], 9) || ItemStatus.PENDING).trim().toUpperCase() as ItemStatus) || ItemStatus.PENDING,
    adminComment: String(getCell(row, colMap, ['admincomment'], 10) || '').trim(),
    updatedAt,
    timestamp,
    isBBM: rawIsBbm === 'TRUE' || rawIsBbm === 'YA' || rawIsBbm === 'YES' || rawIsBbm === '1',
    platNomorKendaraan: String(getCell(row, colMap, ['platnomorkendaraan', 'platnomor'], 14) || '').trim().toUpperCase(),
    isGenset:
      rawIsGenset === 'TRUE' || rawIsGenset === 'YA' || rawIsGenset === '1'
        ? true
        : rawIsGenset === 'FALSE' || rawIsGenset === 'TIDAK' || rawIsGenset === '0'
          ? false
          : undefined,
    bbmVerified: String(getCell(row, colMap, ['bbmverified'], 16) || '').trim(),
    noTransaksiBBM: String(getCell(row, colMap, ['notransaksibbm'], 17) || '').trim()
  };
}

function mapArchivedHistoryRow(row: any[], colMap: Map<string, number>, rowIndex: number): ItemReviewHistory | null {
  const reqUid = String(getCell(row, colMap, ['requestuid'], 2) || '').trim();
  const itemUid = String(getCell(row, colMap, ['itemuid'], 1) || '').trim();
  if (!reqUid && !itemUid) return null;
  const rawUrl = String(getCell(row, colMap, ['buktiurl'], 14) || '').trim();
  const buktiUrl = /^(?:https?:\/\/|\/|$)/i.test(rawUrl) ? rawUrl : '';

  return {
    id: String(getCell(row, colMap, ['historyid', 'id'], 0) || `arch_hist_${rowIndex}`).trim(),
    itemUid,
    requestUid: reqUid,
    timestamp: String(getCell(row, colMap, ['timestamp'], 3) || '').trim(),
    actorRole: String(getCell(row, colMap, ['actorrole'], 4) || '').trim(),
    actorEmail: String(getCell(row, colMap, ['actoremail'], 5) || '').trim(),
    actorNama: String(getCell(row, colMap, ['actornama'], 6) || '').trim(),
    actionType: (String(getCell(row, colMap, ['actiontype'], 7) || 'APPROVAL_MANAGER').trim()) as ItemReviewHistory['actionType'],
    status: String(getCell(row, colMap, ['status'], 8) || '').trim(),
    catatan: String(getCell(row, colMap, ['catatan'], 9) || '').trim(),
    tanggalPenggunaan: String(getCell(row, colMap, ['tanggalpenggunaan'], 10) || '').trim(),
    nominal: parseNumeric(getCell(row, colMap, ['nominal'], 11)),
    keterangan: String(getCell(row, colMap, ['keterangan'], 12) || '').trim(),
    buktiFileId: String(getCell(row, colMap, ['buktifileid'], 13) || '').trim(),
    buktiUrl
  };
}

function mapArchivedActivityRow(
  row: any[],
  colMap: Map<string, number>,
  batch: ArchiveBatchMeta
): ArchivedActivityRecord | null {
  const id = String(getCell(row, colMap, ['activityid', 'id'], 0) || '').trim();
  if (!id) return null;
  const rawUrl = String(getCell(row, colMap, ['buktiurl'], 9) || '').trim();
  const buktiUrl = /^(?:https?:\/\/|\/|$)/i.test(rawUrl) ? rawUrl : '';
  const rawFake = String(getCell(row, colMap, ['indikasifake'], 11) || '').trim().toUpperCase();
  const rawIsBackup = String(getCell(row, colMap, ['isbackup'], 21) || '').trim().toUpperCase();
  const rawBackupVerified = String(getCell(row, colMap, ['backupverified'], 22) || '').trim().toUpperCase();
  const rawTanggalCell = getCell(row, colMap, ['tanggal'], 2);
  const rawCreatedAtCell = getCell(row, colMap, ['createdat'], 3);
  const parsedTanggalMs = parseAnyDateToUtcDayMs(rawTanggalCell);
  const normalizedTanggal =
    parsedTanggalMs !== null
      ? utcDayMsToYmd(parsedTanggalMs)
      : String(rawTanggalCell || '').trim();

  return {
    id,
    userEmail: String(getCell(row, colMap, ['useremail', 'email'], 1) || '').trim(),
    tanggal: normalizedTanggal,
    createdAt: String(rawCreatedAtCell || '').trim(),
    siteId: String(getCell(row, colMap, ['siteid'], 4) || '').trim(),
    siteName: String(getCell(row, colMap, ['sitename'], 5) || '').trim(),
    coordinatesDb: String(getCell(row, colMap, ['coordinatesdb'], 6) || '').trim(),
    coordinatesActual: String(getCell(row, colMap, ['coordinatesactual'], 7) || '').trim(),
    keterangan: String(getCell(row, colMap, ['keterangan'], 8) || '').trim(),
    buktiUrl,
    buktiFileId: String(getCell(row, colMap, ['buktifileid'], 10) || '').trim(),
    indikasiFake: rawFake === 'TRUE' || rawFake === '1' || rawFake === 'YES',
    fakeReason: String(getCell(row, colMap, ['fakereason'], 12) || '').trim(),
    aiRecaptureVerdict: String(getCell(row, colMap, ['airecaptureverdict'], 13) || '').trim() || undefined,
    aiRecaptureConfidence: parseNumeric(getCell(row, colMap, ['airecaptureconfidence'], 14)) || undefined,
    aiRecaptureSummary: String(getCell(row, colMap, ['airecapturesummary'], 15) || '').trim() || undefined,
    aiRecaptureIndicators: String(getCell(row, colMap, ['airecaptureindicators'], 16) || '').trim() || undefined,
    aiRecaptureCheckedAt: String(getCell(row, colMap, ['airecapturecheckedat'], 17) || '').trim() || undefined,
    timestamp: String(getCell(row, colMap, ['timestamp'], 18) || '').trim(),
    jenisKendaraan: String(getCell(row, colMap, ['jeniskendaraan'], 19) || '').trim() || undefined,
    platNomor: String(getCell(row, colMap, ['platnomor'], 20) || '').trim() || undefined,
    isBackup: rawIsBackup === 'TRUE' || rawIsBackup === '1' || rawIsBackup === 'YA',
    backupVerified: rawBackupVerified === 'TRUE' || rawBackupVerified === '1' || rawBackupVerified === 'YA',
    isArchived: true,
    archiveId: batch.archiveId,
    archiveSpreadsheetId: batch.archiveSpreadsheetId,
    archiveFileName: batch.archiveFileName
  };
}

async function loadFinancialArchiveSpreadsheet(
  token: string,
  batch: ArchiveBatchMeta
): Promise<{
  requests: ArchivedBudgetRequestRecord[];
  usageItemsByUid: Map<string, UsageReportItem[]>;
  historiesByUid: Map<string, ItemReviewHistory[]>;
}> {
  const sid = batch.archiveSpreadsheetId;
  const cached = archiveFinancialDataCache.get(sid);
  if (cached && Date.now() - cached.cachedAt < ARCHIVE_READ_RAM_TTL_MS) {
    return cached;
  }

  const tabsMeta = await getSpreadsheetTabsMeta(token, sid);
  const titleMap = new Map(tabsMeta.map(t => [t.title.toLowerCase(), t.title]));
  const pengTab = titleMap.get('pengajuan');
  const lapTab = titleMap.get('laporan');
  const histTab = titleMap.get('itemreviewhistory');
  const toRead = [pengTab, lapTab, histTab].filter((x): x is string => Boolean(x));

  const rawByTab = await batchGetTabsRaw(token, sid, toRead);

  const requestsMap = new Map<string, ArchivedBudgetRequestRecord>();
  if (pengTab && rawByTab[pengTab] && rawByTab[pengTab].length > 1) {
    const colMap = buildHeaderIndexMap(rawByTab[pengTab][0]);
    for (let i = 1; i < rawByTab[pengTab].length; i++) {
      const rec = mapArchivedPengajuanRow(rawByTab[pengTab][i], colMap, batch);
      if (rec) requestsMap.set(rec.id.toUpperCase(), rec);
    }
  }

  const usageItemsByUid = new Map<string, UsageReportItem[]>();
  if (lapTab && rawByTab[lapTab] && rawByTab[lapTab].length > 1) {
    const colMap = buildHeaderIndexMap(rawByTab[lapTab][0]);
    const dedupItem = new Map<string, UsageReportItem>();
    for (let i = 1; i < rawByTab[lapTab].length; i++) {
      const item = mapArchivedUsageRow(rawByTab[lapTab][i], colMap);
      if (item) dedupItem.set(item.id.toUpperCase(), item);
    }
    for (const item of dedupItem.values()) {
      const k = item.requestId.toUpperCase();
      const list = usageItemsByUid.get(k) || [];
      list.push(item);
      usageItemsByUid.set(k, list);
    }
  }

  const historiesByUid = new Map<string, ItemReviewHistory[]>();
  if (histTab && rawByTab[histTab] && rawByTab[histTab].length > 1) {
    const colMap = buildHeaderIndexMap(rawByTab[histTab][0]);
    for (let i = 1; i < rawByTab[histTab].length; i++) {
      const h = mapArchivedHistoryRow(rawByTab[histTab][i], colMap, i);
      if (!h) continue;
      if (h.requestUid) {
        const k = h.requestUid.toUpperCase();
        const list = historiesByUid.get(k) || [];
        list.push(h);
        historiesByUid.set(k, list);
      }
    }
  }

  const entry = {
    requests: Array.from(requestsMap.values()),
    usageItemsByUid,
    historiesByUid,
    cachedAt: Date.now()
  };
  archiveFinancialDataCache.set(sid, entry);
  return entry;
}

async function loadActivityArchiveSpreadsheet(
  token: string,
  batch: ArchiveBatchMeta
): Promise<ArchivedActivityRecord[]> {
  const sid = batch.archiveSpreadsheetId;
  const cached = archiveActivityDataCache.get(sid);
  if (cached && Date.now() - cached.cachedAt < ARCHIVE_READ_RAM_TTL_MS) {
    return cached.activities;
  }

  const tabsMeta = await getSpreadsheetTabsMeta(token, sid);
  const actTab = tabsMeta.find(t => t.title.toLowerCase() === 'activity')?.title;
  if (!actTab) {
    archiveActivityDataCache.set(sid, { activities: [], cachedAt: Date.now() });
    return [];
  }

  const rawByTab = await batchGetTabsRaw(token, sid, [actTab]);
  const rows = rawByTab[actTab] || [];
  const dedup = new Map<string, ArchivedActivityRecord>();
  if (rows.length > 1) {
    const colMap = buildHeaderIndexMap(rows[0]);
    for (let i = 1; i < rows.length; i++) {
      const rec = mapArchivedActivityRow(rows[i], colMap, batch);
      if (rec) dedup.set(rec.id.toUpperCase(), rec);
    }
  }

  const activities = Array.from(dedup.values());
  archiveActivityDataCache.set(sid, { activities, cachedAt: Date.now() });
  return activities;
}

function getUniqueBatchesByArchiveFile(batches: ArchiveBatchMeta[], type: ArchiveCategoryType): ArchiveBatchMeta[] {
  const seen = new Set<string>();
  const out: ArchiveBatchMeta[] = [];
  for (const b of batches) {
    if (b.status !== 'COMPLETED' || b.type !== type || !b.archiveSpreadsheetId) continue;
    if (seen.has(b.archiveSpreadsheetId)) continue;
    seen.add(b.archiveSpreadsheetId);
    out.push(b);
  }
  return out;
}

export function extractYearFromArchiveFileName(fileName?: string | null): number | null {
  const raw = String(fileName || '').trim();
  if (!raw) return null;
  const match = raw.match(/(?:^|[_-])((?:19|20)\d{2})(?:$|[^0-9])/);
  if (!match) return null;
  const yr = Number(match[1]);
  return Number.isFinite(yr) && yr >= 1990 && yr <= 2100 ? yr : null;
}

/**
 * Deduplicates completed archive batches by spreadsheet ID and prunes files that cannot
 * possibly contain rows within [startMs, endMs] using:
 * 1) Maximum `cutoffDate` across all completed batches sharing the same spreadsheet ID.
 * 2) Explicit 4-digit year encoded in `archiveFileName` (e.g. DIOMS_ARSIP_NON_FINANSIAL_2026).
 */
export function filterRelevantArchiveBatchesByDateRange(
  batches: ArchiveBatchMeta[],
  type: ArchiveCategoryType,
  startMs: number | null,
  endMs: number | null
): ArchiveBatchMeta[] {
  const byFileId = new Map<string, { rep: ArchiveBatchMeta; maxCutoffMs: number | null }>();
  for (const b of batches) {
    if (b.status !== 'COMPLETED' || b.type !== type || !b.archiveSpreadsheetId) continue;
    const cutoffMs = b.cutoffDate ? parseAnyDateToUtcDayMs(b.cutoffDate) : null;
    const existing = byFileId.get(b.archiveSpreadsheetId);
    if (!existing) {
      byFileId.set(b.archiveSpreadsheetId, { rep: b, maxCutoffMs: cutoffMs });
    } else if (cutoffMs !== null && (existing.maxCutoffMs === null || cutoffMs > existing.maxCutoffMs)) {
      existing.maxCutoffMs = cutoffMs;
    }
  }

  const startYear = startMs !== null ? new Date(startMs).getUTCFullYear() : null;
  const endYear = endMs !== null ? new Date(endMs).getUTCFullYear() : null;

  const relevant: ArchiveBatchMeta[] = [];
  for (const { rep, maxCutoffMs } of byFileId.values()) {
    if (startMs !== null && maxCutoffMs !== null && startMs > maxCutoffMs) {
      continue;
    }
    const fileYear = extractYearFromArchiveFileName(rep.archiveFileName);
    if (fileYear !== null) {
      if (startYear !== null && fileYear < startYear) continue;
      if (endYear !== null && fileYear > endYear) continue;
    }
    relevant.push(rep);
  }
  return relevant;
}

export async function searchArchivedFinancialRequests(params: {
  spreadsheetId?: string;
  actorEmail: string;
  actorRole: Role;
  query?: string;
  uid?: string;
  status?: string;
  userEmail?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
}): Promise<{ data: ArchivedBudgetRequestRecord[]; totalMatched: number; archiveFileCount: number }> {
  const sid = (params.spreadsheetId || readServerConfig().spreadsheetId || '').trim();
  const summary = await getArchiveSummary(sid, false);
  const uniqueBatches = getUniqueBatchesByArchiveFile(summary.batches, 'FINANCIAL');
  if (uniqueBatches.length === 0) {
    return { data: [], totalMatched: 0, archiveFileCount: 0 };
  }

  const tokenRes = await getServerAccessToken();
  if (!tokenRes.token) throw new Error('Token Google server tidak tersedia.');
  const token = tokenRes.token;

  const actorLower = (params.actorEmail || '').trim().toLowerCase();
  let allowedEmailsForManager: Set<string> | null = null;
  if (params.actorRole === Role.MANAGER) {
    const { subordinatesByManager } = await getManagerScopeMaps(token, sid);
    const subs = subordinatesByManager.get(actorLower) || new Set<string>();
    allowedEmailsForManager = new Set<string>([actorLower, ...subs]);
  }

  const qLower = String(params.query || '').trim().toLowerCase();
  const uidUpper = String(params.uid || '').trim().toUpperCase();
  const statusFilter = String(params.status || '').trim().toUpperCase();
  const userEmailFilter = String(params.userEmail || '').trim().toLowerCase();
  const startMs = params.startDate ? parseAnyDateToUtcDayMs(params.startDate) : null;
  const endMs = params.endDate ? parseAnyDateToUtcDayMs(params.endDate) : null;
  const maxLimit = Math.max(1, Math.min(2000, Math.floor(params.limit || 250)));

  const matched: ArchivedBudgetRequestRecord[] = [];
  const seenIds = new Set<string>();

  for (const batch of uniqueBatches) {
    const loaded = await loadFinancialArchiveSpreadsheet(token, batch);
    for (const r of loaded.requests) {
      const idUp = r.id.toUpperCase();
      if (seenIds.has(idUp)) continue;

      const reqOwner = (r.userEmail || '').trim().toLowerCase();
      const reqMgr = (r.managerEmail || '').trim().toLowerCase();

      // Strict role-based authorization check
      if (params.actorRole === Role.USER && reqOwner !== actorLower) continue;
      if (
        params.actorRole === Role.MANAGER &&
        allowedEmailsForManager &&
        !allowedEmailsForManager.has(reqOwner) &&
        reqMgr !== actorLower
      ) {
        continue;
      }

      if (uidUpper && idUp !== uidUpper) continue;
      if (statusFilter && statusFilter !== 'ALL' && r.status !== statusFilter) continue;
      if (userEmailFilter && reqOwner !== userEmailFilter) continue;

      if (startMs !== null || endMs !== null) {
        const dt =
          parseAnyDateToUtcDayMs(r.adminActionTime) ??
          parseAnyDateToUtcDayMs(r.tanggalPemakaian) ??
          parseAnyDateToUtcDayMs(r.createdAt);
        if (dt === null) continue;
        if (startMs !== null && dt < startMs) continue;
        if (endMs !== null && dt > endMs) continue;
      }

      if (qLower) {
        const hay = `${r.id} ${r.userEmail} ${r.siteId} ${r.keterangan} ${r.tanggalPemakaian} ${r.status}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }

      seenIds.add(idUp);
      matched.push(r);
    }
  }

  matched.sort((a, b) => (b.tanggalPemakaian || b.createdAt || '').localeCompare(a.tanggalPemakaian || a.createdAt || ''));

  return {
    data: matched.slice(0, maxLimit),
    totalMatched: matched.length,
    archiveFileCount: uniqueBatches.length
  };
}

export async function getArchivedFinancialRequestDetail(params: {
  uid: string;
  spreadsheetId?: string;
  archiveSpreadsheetId?: string;
  actorEmail: string;
  actorRole: Role;
}): Promise<{
  request: ArchivedBudgetRequestRecord;
  usageItems: UsageReportItem[];
  histories: ItemReviewHistory[];
} | null> {
  const targetUidUpper = String(params.uid || '').trim().toUpperCase();
  if (!targetUidUpper) return null;

  const sid = (params.spreadsheetId || readServerConfig().spreadsheetId || '').trim();
  const summary = await getArchiveSummary(sid, false);
  let uniqueBatches = getUniqueBatchesByArchiveFile(summary.batches, 'FINANCIAL');
  if (params.archiveSpreadsheetId) {
    const exact = uniqueBatches.filter(b => b.archiveSpreadsheetId === params.archiveSpreadsheetId);
    if (exact.length > 0) uniqueBatches = exact;
  }
  if (uniqueBatches.length === 0) return null;

  const tokenRes = await getServerAccessToken();
  if (!tokenRes.token) throw new Error('Token Google server tidak tersedia.');
  const token = tokenRes.token;

  const actorLower = (params.actorEmail || '').trim().toLowerCase();
  let allowedEmailsForManager: Set<string> | null = null;
  if (params.actorRole === Role.MANAGER) {
    const { subordinatesByManager } = await getManagerScopeMaps(token, sid);
    const subs = subordinatesByManager.get(actorLower) || new Set<string>();
    allowedEmailsForManager = new Set<string>([actorLower, ...subs]);
  }

  for (const batch of uniqueBatches) {
    const loaded = await loadFinancialArchiveSpreadsheet(token, batch);
    const reqObj = loaded.requests.find(r => r.id.toUpperCase() === targetUidUpper);
    if (!reqObj) continue;

    const reqOwner = (reqObj.userEmail || '').trim().toLowerCase();
    const reqMgr = (reqObj.managerEmail || '').trim().toLowerCase();

    if (params.actorRole === Role.USER && reqOwner !== actorLower) {
      throw Object.assign(new Error('Anda tidak memiliki akses untuk melihat arsip pengajuan ini.'), { statusCode: 403 });
    }
    if (
      params.actorRole === Role.MANAGER &&
      allowedEmailsForManager &&
      !allowedEmailsForManager.has(reqOwner) &&
      reqMgr !== actorLower
    ) {
      throw Object.assign(new Error('Anda tidak memiliki akses untuk melihat arsip pengajuan ini.'), { statusCode: 403 });
    }

    const usageItems = loaded.usageItemsByUid.get(targetUidUpper) || [];
    const histories = loaded.historiesByUid.get(targetUidUpper) || [];
    return {
      request: reqObj,
      usageItems,
      histories
    };
  }

  return null;
}

export async function searchArchivedActivities(params: {
  spreadsheetId?: string;
  actorEmail: string;
  actorRole: Role;
  startDate?: string;
  endDate?: string;
  userEmail?: string;
  divisi?: string;
  platNomor?: string;
  isBackupOnly?: boolean;
  query?: string;
  limit?: number;
}): Promise<{ data: ArchivedActivityRecord[]; totalMatched: number; archiveFileCount: number }> {
  const sid = (params.spreadsheetId || readServerConfig().spreadsheetId || '').trim();
  const summary = await getArchiveSummary(sid, false);
  const startMs = params.startDate ? parseAnyDateToUtcDayMs(params.startDate) : null;
  const endMs = params.endDate ? parseAnyDateToUtcDayMs(params.endDate) : null;
  const relevantBatches = filterRelevantArchiveBatchesByDateRange(
    summary.batches,
    'NON_FINANCIAL',
    startMs,
    endMs
  );
  if (relevantBatches.length === 0) {
    return { data: [], totalMatched: 0, archiveFileCount: 0 };
  }

  const tokenRes = await getServerAccessToken();
  if (!tokenRes.token) throw new Error('Token Google server tidak tersedia.');
  const token = tokenRes.token;

  const actorLower = (params.actorEmail || '').trim().toLowerCase();
  const { subordinatesByManager, divisiByEmail } = await getManagerScopeMaps(token, sid);
  let allowedEmailsForManager: Set<string> | null = null;
  if (params.actorRole === Role.MANAGER) {
    const subs = subordinatesByManager.get(actorLower) || new Set<string>();
    allowedEmailsForManager = new Set<string>([actorLower, ...subs]);
  }

  const userEmailFilter = String(params.userEmail || '').trim().toLowerCase();
  const divisiFilter = String(params.divisi || '').trim().toLowerCase();
  const platFilter = normalizePlatForArchive(params.platNomor);
  const requireBackupOnly = params.isBackupOnly === true;
  const qLower = String(params.query || '').trim().toLowerCase();
  const maxLimit = Math.max(1, Math.min(2000, Math.floor(params.limit || 500)));

  const matched: ArchivedActivityRecord[] = [];
  const seenIds = new Set<string>();

  for (const batch of relevantBatches) {
    const activities = await loadActivityArchiveSpreadsheet(token, batch);
    for (const act of activities) {
      const idUp = act.id.toUpperCase();
      if (seenIds.has(idUp)) continue;

      const ownerLower = (act.userEmail || '').trim().toLowerCase();
      if (params.actorRole === Role.USER && ownerLower !== actorLower) continue;
      if (
        params.actorRole === Role.MANAGER &&
        !platFilter &&
        allowedEmailsForManager &&
        !allowedEmailsForManager.has(ownerLower)
      ) {
        continue;
      }

      if (userEmailFilter && ownerLower !== userEmailFilter) continue;
      if (divisiFilter && divisiFilter !== 'all') {
        const uDiv = (divisiByEmail.get(ownerLower) || '').toLowerCase();
        if (uDiv !== divisiFilter) continue;
      }

      if (platFilter && normalizePlatForArchive(act.platNomor) !== platFilter) continue;
      if (requireBackupOnly && act.isBackup !== true) continue;

      if (startMs !== null || endMs !== null) {
        const dt = parseAnyDateToUtcDayMs(act.tanggal) ?? parseAnyDateToUtcDayMs(act.createdAt);
        if (dt === null) continue;
        if (startMs !== null && dt < startMs) continue;
        if (endMs !== null && dt > endMs) continue;
      }

      if (qLower) {
        const hay = `${act.id} ${act.userEmail} ${act.siteId} ${act.siteName} ${act.keterangan} ${act.platNomor || ''}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }

      seenIds.add(idUp);
      matched.push(act);
    }
  }

  matched.sort((a, b) => (b.createdAt || b.tanggal || '').localeCompare(a.createdAt || a.tanggal || ''));

  return {
    data: matched.slice(0, maxLimit),
    totalMatched: matched.length,
    archiveFileCount: relevantBatches.length
  };
}
