import express from 'express';
import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import { requireFirebaseAuth, seedServerRoleCacheFromUsersRows } from './authMiddleware.js';
import { seedLaporanRowAndHeaderCacheFromRows } from './usageRoutes.js';
import { invalidateUsersSheetCache, seedUsersSheetCacheFromRows } from './authRoutes.js';

export const syncRouter = express.Router();

export type SyncTableKey =
  | 'pengajuan'
  | 'laporan'
  | 'users'
  | 'site'
  | 'activity'
  | 'resetDeviceLog';

const ALL_SYNC_TABLE_KEYS: SyncTableKey[] = [
  'pengajuan',
  'laporan',
  'users',
  'site',
  'activity',
  'resetDeviceLog'
];

// Carefully balanced per-table server RAM TTLs:
// - Operational transactional tables stay super fresh (15-20s) AND are invalidated immediately on every write.
// - Static / semi-static reference tables (Users, SiteID) stay warm longer (2-10 min) and are invalidated on edits.
// - Spreadsheet tab metadata (GetSpreadsheet) stays warm 24h and self-heals on HTTP 400.
const TABLE_CACHE_TTL_MS: Record<SyncTableKey, number> = {
  pengajuan: 20 * 1000,
  laporan: 20 * 1000,
  activity: 15 * 1000,
  resetDeviceLog: 60 * 1000,
  users: 2 * 60 * 1000,
  site: 10 * 60 * 1000
};

const SHEET_TITLES_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const VALID_SPREADSHEET_ID_RE = /^[a-zA-Z0-9_-]{10,128}$/;

interface CachedTableEntry {
  rows: any[][];
  fetchedAt: number;
}

interface SpreadsheetSyncCache {
  tables: Partial<Record<SyncTableKey, CachedTableEntry>>;
  sheetTitles?: { titles: string[]; fetchedAt: number };
}

const syncCacheBySpreadsheet = new Map<string, SpreadsheetSyncCache>();
const inFlightTitlesBySpreadsheet = new Map<string, Promise<string[] | null>>();
const inFlightBatchByKey = new Map<string, Promise<Partial<Record<SyncTableKey, any[][]>>>>();

function getOrCreateSpreadsheetCache(spreadsheetId: string): SpreadsheetSyncCache {
  let entry = syncCacheBySpreadsheet.get(spreadsheetId);
  if (!entry) {
    entry = { tables: {} };
    syncCacheBySpreadsheet.set(spreadsheetId, entry);
  }
  return entry;
}

function normalizeTitle(title: string): string {
  return String(title || '').trim().toLowerCase().replace(/[\s_-]/g, '');
}

function formatA1SheetRange(sheetTitle: string): string {
  const clean = String(sheetTitle || '').trim();
  if (/[^a-zA-Z0-9_]/.test(clean)) {
    return `'${clean.replace(/'/g, "''")}'`;
  }
  return clean;
}

function redactUsersPasswordColumn(rows: any[][]): any[][] {
  if (!Array.isArray(rows) || rows.length <= 1) return rows;
  const header = Array.isArray(rows[0]) ? rows[0] : [];
  const passIndices: number[] = [];
  for (let c = 0; c < header.length; c++) {
    const norm = String(header[c] ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (norm === 'password' || norm === 'pass' || norm === 'katasandi' || norm === 'sandi') {
      passIndices.push(c);
    }
  }
  if (passIndices.length === 0) return rows;

  return rows.map((row, idx) => {
    if (idx === 0 || !Array.isArray(row)) return row;
    const clone = row.slice();
    for (const c of passIndices) {
      if (c < clone.length) clone[c] = '';
    }
    return clone;
  });
}

/**
 * Invalidates cached server sync tables immediately after any write/mutation
 * so the very next sync reads 100% live Google Sheets data with zero staleness.
 */
export function invalidateServerSyncCache(
  spreadsheetId?: string,
  tables?: SyncTableKey[]
): void {
  const targetKeys =
    Array.isArray(tables) && tables.length > 0
      ? tables.filter((t): t is SyncTableKey => ALL_SYNC_TABLE_KEYS.includes(t))
      : ALL_SYNC_TABLE_KEYS;

  const invalidateOne = (entry: SpreadsheetSyncCache) => {
    for (const key of targetKeys) {
      delete entry.tables[key];
    }
  };

  if (spreadsheetId && spreadsheetId.trim()) {
    const entry = syncCacheBySpreadsheet.get(spreadsheetId.trim());
    if (entry) invalidateOne(entry);
  } else {
    for (const entry of syncCacheBySpreadsheet.values()) {
      invalidateOne(entry);
    }
  }
}

async function resolveServerSheetTitles(
  token: string,
  spreadsheetId: string,
  forceRefresh = false
): Promise<string[] | null> {
  const cacheEntry = getOrCreateSpreadsheetCache(spreadsheetId);
  const now = Date.now();
  if (
    !forceRefresh &&
    cacheEntry.sheetTitles &&
    cacheEntry.sheetTitles.titles.length > 0 &&
    now - cacheEntry.sheetTitles.fetchedAt < SHEET_TITLES_TTL_MS
  ) {
    return cacheEntry.sheetTitles.titles;
  }

  const flightKey = `${spreadsheetId}:${forceRefresh ? '1' : '0'}`;
  const existing = inFlightTitlesBySpreadsheet.get(flightKey);
  if (existing) return existing;

  const promise = (async (): Promise<string[] | null> => {
    try {
      const res = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties.title`,
        {
          cache: 'no-store',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000)
        }
      );
      if (!res.ok) return null;
      const meta = await res.json().catch(() => null);
      const titles: string[] = Array.isArray(meta?.sheets)
        ? meta.sheets.map((s: any) => String(s?.properties?.title || '').trim()).filter(Boolean)
        : [];
      if (titles.length > 0) {
        cacheEntry.sheetTitles = { titles, fetchedAt: Date.now() };
        return titles;
      }
      return null;
    } catch {
      return null;
    } finally {
      if (inFlightTitlesBySpreadsheet.get(flightKey) === promise) {
        inFlightTitlesBySpreadsheet.delete(flightKey);
      }
    }
  })();

  inFlightTitlesBySpreadsheet.set(flightKey, promise);
  return promise;
}

function buildBatchRangesForTables(
  titles: string[] | null,
  tablesToFetch: SyncTableKey[]
): Array<{ key: SyncTableKey; range: string }> {
  const findTab = (candidates: string[]): string | undefined => {
    if (!titles || titles.length === 0) return undefined;
    return titles.find((t) => candidates.includes(normalizeTitle(t)));
  };

  const specMap: Record<SyncTableKey, { candidates: string[]; defaultTitle?: string }> = {
    pengajuan: { candidates: ['pengajuan'], defaultTitle: 'Pengajuan' },
    laporan: { candidates: ['laporan'], defaultTitle: 'Laporan' },
    users: { candidates: ['users'], defaultTitle: 'Users' },
    site: { candidates: ['siteid', 'site'] },
    activity: { candidates: ['activity'], defaultTitle: 'Activity' },
    resetDeviceLog: { candidates: ['resetdevicelog'], defaultTitle: 'ResetDeviceLog' }
  };

  const entries: Array<{ key: SyncTableKey; range: string }> = [];
  for (const key of tablesToFetch) {
    const spec = specMap[key];
    const matched = findTab(spec.candidates);
    if (matched) {
      entries.push({ key, range: formatA1SheetRange(matched) });
    } else if (!titles && spec.defaultTitle) {
      entries.push({ key, range: formatA1SheetRange(spec.defaultTitle) });
    }
  }
  return entries;
}

async function fetchTablesBatchFromSheets(
  token: string,
  spreadsheetId: string,
  tablesToFetch: SyncTableKey[]
): Promise<{ fetched: Partial<Record<SyncTableKey, any[][]>>; titles: string[] | null }> {
  const sortedKeys = Array.from(new Set(tablesToFetch)).sort();
  const flightKey = `${spreadsheetId}:${sortedKeys.join(',')}`;
  const existingFlight = inFlightBatchByKey.get(flightKey);
  if (existingFlight) {
    const fetched = await existingFlight;
    const titles = syncCacheBySpreadsheet.get(spreadsheetId)?.sheetTitles?.titles || null;
    return { fetched, titles };
  }

  let resolvedTitles = await resolveServerSheetTitles(token, spreadsheetId, false);
  const promise = (async (): Promise<Partial<Record<SyncTableKey, any[][]>>> => {
    const runBatchGet = async (entries: Array<{ key: SyncTableKey; range: string }>) => {
      const query = entries.map((e) => `ranges=${encodeURIComponent(e.range)}`).join('&');
      return fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${query}`,
        {
          cache: 'no-store',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(45_000)
        }
      );
    };

    let batchEntries = buildBatchRangesForTables(resolvedTitles, sortedKeys);
    if (batchEntries.length === 0) {
      return {};
    }

    let res = await runBatchGet(batchEntries);
    // Self-heal if cached tab names became stale (HTTP 400)
    if (res.status === 400) {
      resolvedTitles = await resolveServerSheetTitles(token, spreadsheetId, true);
      batchEntries = buildBatchRangesForTables(resolvedTitles, sortedKeys);
      if (batchEntries.length > 0) {
        res = await runBatchGet(batchEntries);
      }
    }

    if (res.status === 429) {
      const err: any = new Error(
        '[HTTP 429] Batas antrean permintaan Google Sheets sementara tercapai. Silakan tunggu beberapa detik lalu coba sinkron ulang.'
      );
      err.status = 429;
      throw err;
    }

    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      const err: any = new Error(
        `[Google Sheets HTTP ${res.status}] Gagal sinkronisasi tabel server: ${errTxt.slice(0, 180)}`
      );
      err.status = res.status;
      throw err;
    }

    const json = await res.json();
    const valueRanges: Array<{ values?: any[][] }> = Array.isArray(json?.valueRanges)
      ? json.valueRanges
      : [];

    const now = Date.now();
    const cacheEntry = getOrCreateSpreadsheetCache(spreadsheetId);
    const fetched: Partial<Record<SyncTableKey, any[][]>> = {};

    batchEntries.forEach((entry, idx) => {
      const rows: any[][] = Array.isArray(valueRanges[idx]?.values) ? valueRanges[idx].values! : [];
      if (entry.key === 'users') {
        // Seed full Users rows into authRoutes & role cache before redacting passwords for browser sync
        if (rows.length >= 2) {
          seedUsersSheetCacheFromRows(spreadsheetId, rows, now);
          seedServerRoleCacheFromUsersRows(rows, now, { spreadsheetId });
        }
        const safeUsersRows = redactUsersPasswordColumn(rows);
        cacheEntry.tables.users = { rows: safeUsersRows, fetchedAt: now };
        fetched.users = safeUsersRows;
      } else {
        if (entry.key === 'laporan' && rows.length >= 1) {
          seedLaporanRowAndHeaderCacheFromRows(spreadsheetId, rows);
        }
        cacheEntry.tables[entry.key] = { rows, fetchedAt: now };
        fetched[entry.key] = rows;
      }
    });

    // If a requested optional table (e.g. site) does not exist in sheet titles, cache empty array so we don't re-query it
    for (const key of sortedKeys) {
      if (!(key in fetched)) {
        cacheEntry.tables[key] = { rows: [], fetchedAt: now };
        fetched[key] = [];
      }
    }

    return fetched;
  })();

  inFlightBatchByKey.set(flightKey, promise);
  try {
    const fetched = await promise;
    return {
      fetched,
      titles: syncCacheBySpreadsheet.get(spreadsheetId)?.sheetTitles?.titles || resolvedTitles
    };
  } finally {
    if (inFlightBatchByKey.get(flightKey) === promise) {
      inFlightBatchByKey.delete(flightKey);
    }
  }
}

/**
 * GET /api/sync/tables
 * Shared server-side cache & in-flight deduplication for database table synchronization.
 * Serves concurrent users from 1 Google Sheets batchGet while keeping transactional tables
 * fresh (15-20s TTL + instant invalidation on every write) and separating static tables (SiteID/Users).
 */
syncRouter.get('/tables', requireFirebaseAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate, max-age=0');
  try {
    const rawSid = typeof req.query.spreadsheetId === 'string' ? req.query.spreadsheetId.trim() : '';
    const configSid = readServerConfig().spreadsheetId;
    const spreadsheetId =
      rawSid && VALID_SPREADSHEET_ID_RE.test(rawSid) ? rawSid : configSid;

    if (!spreadsheetId) {
      return res.status(503).json({
        success: false,
        error: 'Spreadsheet ID belum dikonfigurasi di server.'
      });
    }

    const parseBool = (val: unknown, defaultVal: boolean): boolean => {
      if (val === undefined || val === null || val === '') return defaultVal;
      const s = String(val).trim().toLowerCase();
      return s === '1' || s === 'true' || s === 'yes';
    };

    const includeSite = parseBool(req.query.includeSite, true);
    const includeActivity = parseBool(req.query.includeActivity, true);
    const includeResetDeviceLog = parseBool(req.query.includeResetDeviceLog, true);
    const force = parseBool(req.query.force, false);

    const requestedTables: SyncTableKey[] = ['pengajuan', 'laporan', 'users'];
    if (includeSite) requestedTables.push('site');
    if (includeActivity) requestedTables.push('activity');
    if (includeResetDeviceLog) requestedTables.push('resetDeviceLog');

    const now = Date.now();
    const cacheEntry = getOrCreateSpreadsheetCache(spreadsheetId);
    const staleTables: SyncTableKey[] = [];

    for (const key of requestedTables) {
      const cached = cacheEntry.tables[key];
      const ttl = TABLE_CACHE_TTL_MS[key];
      if (force || !cached || now - cached.fetchedAt >= ttl) {
        staleTables.push(key);
      }
    }

    let sheetTitles: string[] | null = cacheEntry.sheetTitles?.titles || null;

    if (staleTables.length > 0) {
      const tokenRes = await getServerAccessToken();
      if (!tokenRes.token) {
        return res.status(503).json({
          success: false,
          error: 'Google Auth server belum siap untuk sinkronisasi bersama.'
        });
      }
      const batchResult = await fetchTablesBatchFromSheets(
        tokenRes.token,
        spreadsheetId,
        staleTables
      );
      if (batchResult.titles && batchResult.titles.length > 0) {
        sheetTitles = batchResult.titles;
      }
    }

    const rowsByKey: Record<SyncTableKey, any[][]> = {
      pengajuan: cacheEntry.tables.pengajuan?.rows || [],
      laporan: cacheEntry.tables.laporan?.rows || [],
      users: cacheEntry.tables.users?.rows || [],
      site: includeSite ? cacheEntry.tables.site?.rows || [] : [],
      activity: includeActivity ? cacheEntry.tables.activity?.rows || [] : [],
      resetDeviceLog: includeResetDeviceLog ? cacheEntry.tables.resetDeviceLog?.rows || [] : []
    };

    return res.json({
      success: true,
      spreadsheetId,
      cached: staleTables.length === 0,
      fetchedTablesFromSheets: staleTables,
      sheetTitles: sheetTitles || [],
      rowsByKey
    });
  } catch (error: any) {
    const status = Number(error?.status) || 500;
    console.warn('[sync/tables] Sync error:', error?.message || error);
    return res.status(status).json({
      success: false,
      error: error?.message || 'Gagal sinkronisasi data dari server.'
    });
  }
});

/**
 * POST /api/sync/invalidate
 * Immediately clears affected table(s) from the shared server sync cache after any mutation.
 */
syncRouter.post('/invalidate', requireFirebaseAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  const rawSid = typeof req.body?.spreadsheetId === 'string' ? req.body.spreadsheetId.trim() : '';
  const spreadsheetId = rawSid && VALID_SPREADSHEET_ID_RE.test(rawSid) ? rawSid : undefined;
  const rawTables: unknown = req.body?.tables;
  const tables = Array.isArray(rawTables)
    ? rawTables.filter((t): t is SyncTableKey => ALL_SYNC_TABLE_KEYS.includes(t as SyncTableKey))
    : undefined;

  invalidateServerSyncCache(spreadsheetId, tables);
  if (!tables || tables.length === 0 || tables.includes('users')) {
    invalidateUsersSheetCache();
  }

  return res.json({ success: true });
});
