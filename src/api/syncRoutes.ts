import express from 'express';
import { Role } from '../types.js';
import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import {
  requireFirebaseAuth,
  requireRole,
  invalidateServerRoleCache,
  seedServerRoleCacheFromUsersRows
} from './authMiddleware.js';
import { invalidateUsersSheetCache, seedUsersSheetCacheFromRows } from './authRoutes.js';
import {
  deleteSharedServerCache,
  getSharedServerCache,
  setSharedServerCache
} from './firestoreServerCache.js';

export const syncRouter = express.Router();

export type SyncTableKey =
  | 'pengajuan'
  | 'laporan'
  | 'users'
  | 'site'
  | 'activity'
  | 'resetDeviceLog';

export type MasterCacheTarget = 'site' | 'users' | 'sheetTitles' | 'archiveMeta';

export interface MasterVersionsMetadata {
  site: number;
  users: number;
  sheetTitles: number;
  archiveMeta: number;
  siteCount: number;
  usersCount: number;
  titlesCount: number;
  titles: string[];
  updatedAt: number;
}

const PERMANENT_MASTER_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const VALID_SPREADSHEET_ID_RE = /^[a-zA-Z0-9_-]{10,128}$/;

// Lightweight metadata-only permanent master version store (< 1 KB uncompressed JSON in Firestore, 0 gzip CPU).
// Browser clients read these tiny version numbers from `/api/config` and cache SiteID, Users, and SheetTitles
// permanently in localStorage while querying Google Sheets directly (0 ms Vercel Fluid Active CPU for routine sync!).
const masterVersionsBySpreadsheet = new Map<string, MasterVersionsMetadata>();
const inFlightVersionHydrate = new Map<string, Promise<MasterVersionsMetadata>>();

// Lightweight RAM-only cache for password-redacted Users rows (used by /api/auth/verify-session fallback)
const publicUsersRamBySpreadsheet = new Map<string, { rows: any[][]; updatedAt: number }>();

function getMasterVersionsCacheKey(spreadsheetId: string): string {
  return `sync_master_versions_v2_${spreadsheetId}`;
}

function getMasterUsersPublicCacheKey(spreadsheetId: string): string {
  return `sync_master_users_public_v1_${spreadsheetId}`;
}

function createEmptyMasterVersions(): MasterVersionsMetadata {
  return {
    site: 0,
    users: 0,
    sheetTitles: 0,
    archiveMeta: 0,
    siteCount: 0,
    usersCount: 0,
    titlesCount: 0,
    titles: [],
    updatedAt: 0
  };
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

function countNonEmptyDataRows(rows?: any[][]): number {
  if (!Array.isArray(rows) || rows.length <= 1) return 0;
  let count = 0;
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (Array.isArray(r) && r.some((cell) => String(cell ?? '').trim() !== '')) {
      count++;
    }
  }
  return count;
}

/**
 * Returns lightweight master cache version stamps from RAM (0ms) or tiny uncompressed Firestore doc (<1KB).
 * Never calls Google Sheets API.
 */
export async function getMasterCacheVersions(spreadsheetId?: string): Promise<MasterVersionsMetadata> {
  const sid = (spreadsheetId || readServerConfig().spreadsheetId || '').trim();
  if (!sid) return createEmptyMasterVersions();

  const ram = masterVersionsBySpreadsheet.get(sid);
  if (ram) return ram;

  const existingFlight = inFlightVersionHydrate.get(sid);
  if (existingFlight) return existingFlight;

  const promise = (async (): Promise<MasterVersionsMetadata> => {
    try {
      const shared = await getSharedServerCache<Partial<MasterVersionsMetadata>>(
        getMasterVersionsCacheKey(sid)
      );
      const data = shared?.data;
      const hydrated: MasterVersionsMetadata = {
        site: Number(data?.site || 0) || 0,
        users: Number(data?.users || 0) || 0,
        sheetTitles: Number(data?.sheetTitles || 0) || 0,
        archiveMeta: Number(data?.archiveMeta || 0) || 0,
        siteCount: Number(data?.siteCount || 0) || 0,
        usersCount: Number(data?.usersCount || 0) || 0,
        titlesCount: Number(data?.titlesCount || 0) || 0,
        titles: Array.isArray(data?.titles) ? data!.titles.map((t) => String(t)) : [],
        updatedAt: Number(data?.updatedAt || shared?.updatedAt || 0) || 0
      };
      masterVersionsBySpreadsheet.set(sid, hydrated);
      return hydrated;
    } catch {
      const fallback = createEmptyMasterVersions();
      masterVersionsBySpreadsheet.set(sid, fallback);
      return fallback;
    } finally {
      if (inFlightVersionHydrate.get(sid) === promise) {
        inFlightVersionHydrate.delete(sid);
      }
    }
  })();

  inFlightVersionHydrate.set(sid, promise);
  return promise;
}

/**
 * Bumps lightweight version stamp(s) for SiteID, Users, and/or SheetTitles in RAM + tiny Firestore doc (< 1KB).
 */
export async function bumpMasterCacheVersion(
  spreadsheetId?: string,
  targets: MasterCacheTarget[] = ['site', 'users', 'sheetTitles'],
  metadataUpdates?: {
    siteCount?: number;
    usersCount?: number;
    titles?: string[];
  }
): Promise<MasterVersionsMetadata> {
  const sid = (spreadsheetId || readServerConfig().spreadsheetId || '').trim();
  if (!sid) return createEmptyMasterVersions();

  const current = await getMasterCacheVersions(sid);
  const now = Date.now();
  const next: MasterVersionsMetadata = {
    ...current,
    updatedAt: now
  };

  if (targets.includes('site')) {
    next.site = now;
    if (typeof metadataUpdates?.siteCount === 'number') {
      next.siteCount = metadataUpdates.siteCount;
    }
  }
  if (targets.includes('users')) {
    next.users = now;
    if (typeof metadataUpdates?.usersCount === 'number') {
      next.usersCount = metadataUpdates.usersCount;
    }
  }
  if (targets.includes('sheetTitles')) {
    next.sheetTitles = now;
    if (Array.isArray(metadataUpdates?.titles)) {
      next.titles = metadataUpdates.titles;
      next.titlesCount = metadataUpdates.titles.length;
    }
  }
  if (targets.includes('archiveMeta')) {
    next.archiveMeta = now;
  }

  masterVersionsBySpreadsheet.set(sid, next);
  void setSharedServerCache(getMasterVersionsCacheKey(sid), next, PERMANENT_MASTER_TTL_MS);
  return next;
}

/**
 * Seeds the lightweight password-redacted Users cache (RAM + Firestore) whenever authRoutes reads live Users.
 * Plaintext passwords are NEVER persisted to Firestore.
 */
export function seedMasterUsersPublicCacheFromRows(
  spreadsheetId: string,
  fullRows: any[][],
  updatedAt = Date.now()
): void {
  if (!spreadsheetId || !Array.isArray(fullRows) || fullRows.length < 2) return;
  const safeUsersRows = redactUsersPasswordColumn(fullRows);
  publicUsersRamBySpreadsheet.set(spreadsheetId, { rows: safeUsersRows, updatedAt });
  void setSharedServerCache(
    getMasterUsersPublicCacheKey(spreadsheetId),
    { rows: safeUsersRows, updatedAt },
    PERMANENT_MASTER_TTL_MS
  );
  const existingMeta = masterVersionsBySpreadsheet.get(spreadsheetId);
  if (existingMeta && existingMeta.usersCount === 0) {
    existingMeta.usersCount = countNonEmptyDataRows(safeUsersRows);
    if (!existingMeta.users) existingMeta.users = updatedAt;
  }
}

/**
 * Returns password-redacted Users rows from L1 RAM or L2 Firestore (0 Google Sheets calls)
 * for /api/auth/verify-session cold-start hydration. Returns null on cache miss.
 */
export async function getSharedPublicUsersRows(
  spreadsheetId: string
): Promise<any[][] | null> {
  if (!spreadsheetId) return null;
  const ram = publicUsersRamBySpreadsheet.get(spreadsheetId);
  if (ram && Array.isArray(ram.rows) && ram.rows.length >= 2) {
    return ram.rows;
  }
  const shared = await getSharedServerCache<{ rows?: any[][]; updatedAt?: number }>(
    getMasterUsersPublicCacheKey(spreadsheetId)
  );
  if (shared?.data && Array.isArray(shared.data.rows) && shared.data.rows.length >= 2) {
    publicUsersRamBySpreadsheet.set(spreadsheetId, {
      rows: shared.data.rows,
      updatedAt: shared.data.updatedAt || shared.updatedAt || Date.now()
    });
    return shared.data.rows;
  }
  return null;
}

/**
 * Invalidates server-side Users public cache and bumps browser version stamp when Users changes.
 * Operational tables are synced directly from browser -> Google Sheets (0 Vercel CPU),
 * so operational invalidations are lightweight no-ops.
 */
export function invalidateServerSyncCache(
  spreadsheetId?: string,
  tables?: SyncTableKey[],
  options?: { includeMaster?: boolean; includeTitles?: boolean }
): void {
  const includeMaster = Boolean(options?.includeMaster);
  const includeTitles = Boolean(options?.includeTitles) || includeMaster;
  const shouldClearUsers =
    includeMaster || (Array.isArray(tables) && tables.includes('users'));
  const shouldBumpSite =
    includeMaster || (Array.isArray(tables) && tables.includes('site'));

  if (!shouldClearUsers && !shouldBumpSite && !includeTitles) {
    return;
  }

  const targetSids = new Set<string>();
  if (spreadsheetId && spreadsheetId.trim()) {
    targetSids.add(spreadsheetId.trim());
  } else {
    for (const sid of publicUsersRamBySpreadsheet.keys()) targetSids.add(sid);
    for (const sid of masterVersionsBySpreadsheet.keys()) targetSids.add(sid);
    const configSid = readServerConfig().spreadsheetId;
    if (configSid) targetSids.add(configSid);
  }

  const targetsToBump: MasterCacheTarget[] = [];
  if (shouldBumpSite) targetsToBump.push('site');
  if (shouldClearUsers) targetsToBump.push('users');
  if (includeTitles) targetsToBump.push('sheetTitles');

  for (const sid of targetSids) {
    if (shouldClearUsers) {
      publicUsersRamBySpreadsheet.delete(sid);
      void deleteSharedServerCache(getMasterUsersPublicCacheKey(sid));
    }
    if (targetsToBump.length > 0) {
      void bumpMasterCacheVersion(sid, targetsToBump);
    }
  }
}

async function fetchLiveSheetTitlesFromGoogle(
  token: string,
  spreadsheetId: string
): Promise<string[] | null> {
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
  return titles.length > 0 ? titles : null;
}

function buildMasterStatusResponse(meta: MasterVersionsMetadata, spreadsheetId: string) {
  const hasPublicUsersRam = publicUsersRamBySpreadsheet.has(spreadsheetId);
  return {
    site: {
      cached: meta.site > 0 || meta.siteCount > 0,
      source: meta.site > 0 ? ('firestore' as const) : ('none' as const),
      count: meta.siteCount,
      updatedAt: meta.site || null,
      version: meta.site
    },
    users: {
      cached: meta.users > 0 || meta.usersCount > 0 || hasPublicUsersRam,
      source: hasPublicUsersRam ? ('ram' as const) : meta.users > 0 ? ('firestore' as const) : ('none' as const),
      count: meta.usersCount || (hasPublicUsersRam ? countNonEmptyDataRows(publicUsersRamBySpreadsheet.get(spreadsheetId)?.rows) : 0),
      updatedAt: meta.users || publicUsersRamBySpreadsheet.get(spreadsheetId)?.updatedAt || null,
      version: meta.users
    },
    sheetTitles: {
      cached: meta.sheetTitles > 0 || meta.titles.length > 0,
      source: meta.sheetTitles > 0 ? ('firestore' as const) : ('none' as const),
      count: meta.titles.length || meta.titlesCount,
      titles: meta.titles,
      updatedAt: meta.sheetTitles || null,
      version: meta.sheetTitles
    }
  };
}

/**
 * GET /api/sync/tables
 * Legacy compatibility fallback only (active browser clients now sync directly with Google Sheets
 * for 0 ms Vercel Fluid Active CPU). Returns HTTP 410 so any cached older client bundle falls back
 * immediately to direct Google Sheets values:batchGet without burning Vercel CPU.
 */
syncRouter.get('/tables', requireFirebaseAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(410).json({
    success: false,
    directBrowserSyncPreferred: true,
    error: 'Sinkronisasi diarahkan langsung ke Google Sheets untuk efisiensi CPU server.'
  });
});

/**
 * POST /api/sync/invalidate
 * Lightweight compatibility endpoint (only bumps Users/Site version if explicitly requested).
 */
syncRouter.post('/invalidate', requireFirebaseAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawSid = typeof req.body?.spreadsheetId === 'string' ? req.body.spreadsheetId.trim() : '';
  const spreadsheetId = rawSid && VALID_SPREADSHEET_ID_RE.test(rawSid) ? rawSid : undefined;
  const rawTables: unknown = req.body?.tables;
  const tables = Array.isArray(rawTables)
    ? rawTables.filter((t): t is SyncTableKey =>
        ['pengajuan', 'laporan', 'users', 'site', 'activity', 'resetDeviceLog'].includes(t as SyncTableKey)
      )
    : undefined;

  if (tables && (tables.includes('users') || tables.includes('site'))) {
    invalidateServerSyncCache(spreadsheetId, tables);
    if (tables.includes('users')) {
      invalidateUsersSheetCache();
    }
  }
  return res.json({ success: true });
});

/**
 * GET /api/sync/admin/master-cache-status
 * Strictly Administrator-only. Returns lightweight version/count metadata (0 Google Sheets calls, 0 gzip CPU).
 */
syncRouter.get(
  '/admin/master-cache-status',
  requireFirebaseAuth,
  requireRole(Role.ADMINISTRATOR),
  async (req, res) => {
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

      const meta = await getMasterCacheVersions(spreadsheetId);
      return res.json({
        success: true,
        spreadsheetId,
        masterCache: buildMasterStatusResponse(meta, spreadsheetId)
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: error?.message || 'Gagal memuat status cache master server.'
      });
    }
  }
);

/**
 * POST /api/sync/admin/refresh-master
 * Strictly Administrator-only.
 * - Refreshes live Users / Role cache on server and bumps lightweight master version stamps (< 1 KB)
 *   so all browsers automatically refresh SiteID, Users, and/or SheetTitles directly from Google Sheets
 *   without routing heavy sync payloads through Vercel Functions.
 */
syncRouter.post(
  '/admin/refresh-master',
  requireFirebaseAuth,
  requireRole(Role.ADMINISTRATOR),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate, max-age=0');
    try {
      const rawSid = typeof req.body?.spreadsheetId === 'string' ? req.body.spreadsheetId.trim() : '';
      const configSid = readServerConfig().spreadsheetId;
      const spreadsheetId =
        rawSid && VALID_SPREADSHEET_ID_RE.test(rawSid) ? rawSid : configSid;

      if (!spreadsheetId) {
        return res.status(503).json({
          success: false,
          error: 'Spreadsheet ID belum dikonfigurasi di server.'
        });
      }

      const validTargets: MasterCacheTarget[] = ['site', 'users', 'sheetTitles'];
      const rawTargets: unknown = req.body?.targets;
      const targets: MasterCacheTarget[] =
        Array.isArray(rawTargets) && rawTargets.length > 0
          ? Array.from(
              new Set(
                rawTargets.filter((t): t is MasterCacheTarget =>
                  validTargets.includes(t as MasterCacheTarget)
                )
              )
            )
          : validTargets;

      if (targets.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Target refresh cache master tidak valid.'
        });
      }

      const tokenRes = await getServerAccessToken();
      if (!tokenRes.token) {
        return res.status(503).json({
          success: false,
          error: 'Google Auth server belum siap untuk menyegarkan cache master.'
        });
      }

      const currentMeta = await getMasterCacheVersions(spreadsheetId);
      let titles: string[] | null = currentMeta.titles.length > 0 ? currentMeta.titles : null;
      const metaUpdates: { siteCount?: number; usersCount?: number; titles?: string[] } = {};

      if (targets.includes('sheetTitles') || !titles) {
        const freshTitles = await fetchLiveSheetTitlesFromGoogle(tokenRes.token, spreadsheetId);
        if (freshTitles && freshTitles.length > 0) {
          titles = freshTitles;
          if (targets.includes('sheetTitles')) {
            metaUpdates.titles = freshTitles;
          }
        } else if (targets.includes('sheetTitles')) {
          return res.status(502).json({
            success: false,
            error: 'Gagal membaca daftar nama tab dari Google Sheets.'
          });
        }
      }

      const findTab = (candidates: string[], fallback?: string): string | undefined => {
        if (titles && titles.length > 0) {
          const hit = titles.find((t) => candidates.includes(normalizeTitle(t)));
          if (hit) return hit;
        }
        return fallback;
      };

      const rangesToFetch: Array<{ key: 'site' | 'users'; range: string }> = [];
      if (targets.includes('site')) {
        const siteTab = findTab(['siteid', 'site'], 'SiteID');
        if (siteTab) {
          // Only read Column A of SiteID for lightweight count verification on Vercel (saves CPU & bandwidth!)
          rangesToFetch.push({ key: 'site', range: `${formatA1SheetRange(siteTab)}!A:A` });
        }
      }
      if (targets.includes('users')) {
        const usersTab = findTab(['users'], 'Users');
        if (usersTab) {
          rangesToFetch.push({ key: 'users', range: formatA1SheetRange(usersTab) });
        }
      }

      if (rangesToFetch.length > 0) {
        const query = rangesToFetch.map((e) => `ranges=${encodeURIComponent(e.range)}`).join('&');
        const batchRes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${query}`,
          {
            cache: 'no-store',
            headers: { Authorization: `Bearer ${tokenRes.token}` },
            signal: AbortSignal.timeout(30_000)
          }
        );
        if (!batchRes.ok) {
          const errTxt = await batchRes.text().catch(() => '');
          return res.status(batchRes.status === 429 ? 429 : 502).json({
            success: false,
            error: `Gagal membaca data master dari Google Sheets (HTTP ${batchRes.status}): ${errTxt.slice(0, 140)}`
          });
        }
        const batchJson = await batchRes.json();
        const valueRanges: Array<{ values?: any[][] }> = Array.isArray(batchJson?.valueRanges)
          ? batchJson.valueRanges
          : [];

        const now = Date.now();
        rangesToFetch.forEach((entry, idx) => {
          const rows = Array.isArray(valueRanges[idx]?.values) ? valueRanges[idx].values! : [];
          if (entry.key === 'site') {
            metaUpdates.siteCount = countNonEmptyDataRows(rows);
          } else if (entry.key === 'users') {
            metaUpdates.usersCount = countNonEmptyDataRows(rows);
            invalidateUsersSheetCache();
            invalidateServerRoleCache();
            if (rows.length >= 2) {
              seedUsersSheetCacheFromRows(spreadsheetId, rows, now);
              seedServerRoleCacheFromUsersRows(rows, now, {
                spreadsheetId,
                forcePersistShared: true
              });
              seedMasterUsersPublicCacheFromRows(spreadsheetId, rows, now);
            }
          }
        });
      }

      const updatedMeta = await bumpMasterCacheVersion(spreadsheetId, targets, metaUpdates);

      return res.json({
        success: true,
        spreadsheetId,
        refreshedTargets: targets,
        masterCache: buildMasterStatusResponse(updatedMeta, spreadsheetId),
        masterCacheVersions: {
          site: updatedMeta.site,
          users: updatedMeta.users,
          sheetTitles: updatedMeta.sheetTitles,
          archiveMeta: updatedMeta.archiveMeta
        },
        message: `Versi cache master (${targets.join(', ')}) berhasil diperbarui. Seluruh browser pengguna otomatis menyegarkan data langsung dari Google Sheets.`
      });
    } catch (error: any) {
      const status = Number(error?.status) || 500;
      console.error('[sync/admin/refresh-master] Error:', error?.message || error);
      return res.status(status).json({
        success: false,
        error: error?.message || 'Gagal menyegarkan cache master dari Google Sheets.'
      });
    }
  }
);
