import { apiFetch } from './apiClient';
import {
  getKnownServerArchiveMetaVersion,
  getStoredSpreadsheetId,
  saveKnownServerMasterVersions
} from './googleApi';
import type {
  ArchiveCategoryType,
  ArchiveExecuteResult,
  ArchivePreviewResult,
  ArchiveRollupSummary,
  ArchiveScheduleMode,
  ArchivedActivityRecord,
  ArchivedBudgetRequestRecord,
  ItemReviewHistory,
  UsageReportItem
} from '../types';

// Priority 3: Versioned localStorage cache for ArchiveRollupSummary.
// Keyed by server `archiveMeta` version stamp served via Edge-cached `/api/config` (0 ms Vercel Fluid CPU).
// Opening the app no longer hits `/api/archive/summary` until an Admin executes a new archive batch!
const ARCHIVE_SUMMARY_STORAGE_PREFIX = 'op_archive_summary_v2_';
const SUMMARY_FALLBACK_TTL_MS = 24 * 60 * 60 * 1000; // 24h safety refresh when server archiveMeta version is 0

interface PersistedArchiveSummaryEntry {
  key: string;
  version: number;
  ts: number;
  data: ArchiveRollupSummary;
}

const ARCHIVED_ACTIVITIES_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedArchivedActivitiesEntry {
  ts: number;
  result: { data: ArchivedActivityRecord[]; totalMatched: number; archiveFileCount: number };
}

let cachedSummary: PersistedArchiveSummaryEntry | null = null;
let summaryConfirmedInSession = false;
let inFlightSummary: Promise<ArchiveRollupSummary | null> | null = null;
const archivedActivitiesQueryCache = new Map<string, CachedArchivedActivitiesEntry>();
const archivedActivitiesInFlight = new Map<
  string,
  Promise<{ data: ArchivedActivityRecord[]; totalMatched: number; archiveFileCount: number }>
>();

function getStorageKey(key: string): string {
  return `${ARCHIVE_SUMMARY_STORAGE_PREFIX}${key}`;
}

function readPersistedSummary(key: string): PersistedArchiveSummaryEntry | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(getStorageKey(key));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.data &&
      typeof parsed.data === 'object' &&
      typeof parsed.ts === 'number'
    ) {
      return {
        key,
        version: Number(parsed.version || 0) || 0,
        ts: parsed.ts,
        data: parsed.data as ArchiveRollupSummary
      };
    }
  } catch {}
  return null;
}

function writePersistedSummary(entry: PersistedArchiveSummaryEntry): void {
  cachedSummary = entry;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(getStorageKey(entry.key), JSON.stringify(entry));
    }
  } catch {}
}

export function clearArchiveClientCache(spreadsheetId?: string): void {
  cachedSummary = null;
  summaryConfirmedInSession = false;
  archivedActivitiesQueryCache.clear();
  try {
    if (typeof localStorage !== 'undefined') {
      if (spreadsheetId) {
        localStorage.removeItem(getStorageKey(spreadsheetId.trim()));
      } else {
        const keysToRemove: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(ARCHIVE_SUMMARY_STORAGE_PREFIX)) {
            keysToRemove.push(k);
          }
        }
        for (const k of keysToRemove) {
          localStorage.removeItem(k);
        }
      }
    }
  } catch {}
}

export function getCachedArchiveSummarySync(spreadsheetId?: string): ArchiveRollupSummary | null {
  const key = (spreadsheetId || getStoredSpreadsheetId() || '').trim();
  if (key && cachedSummary && cachedSummary.key === key) {
    return cachedSummary.data;
  }
  if (!key && cachedSummary) {
    return cachedSummary.data;
  }
  if (key) {
    const persisted = readPersistedSummary(key);
    if (persisted) {
      cachedSummary = persisted;
      return persisted.data;
    }
  }
  const defaultPersisted = readPersistedSummary('default');
  if (defaultPersisted) {
    if (!cachedSummary) cachedSummary = defaultPersisted;
    return defaultPersisted.data;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(ARCHIVE_SUMMARY_STORAGE_PREFIX)) {
          const suffix = k.slice(ARCHIVE_SUMMARY_STORAGE_PREFIX.length);
          const found = readPersistedSummary(suffix);
          if (found) {
            if (!cachedSummary) cachedSummary = found;
            return found.data;
          }
        }
      }
    }
  } catch {}
  return null;
}

export function hasNonFinancialArchivesCached(spreadsheetId?: string): boolean | null {
  const sid = (spreadsheetId || getStoredSpreadsheetId() || '').trim();
  const summary = getCachedArchiveSummarySync(sid);
  if (!summary) return null;
  if ((Number(summary.nonFinancialBatchCount) || 0) > 0) return true;
  if ((Number(summary.archivedActivityCount) || 0) > 0) return true;
  if (Array.isArray(summary.batches) && summary.batches.some((b) => b.type === 'NON_FINANCIAL')) {
    return true;
  }
  // Only return definitive `false` when confirmed in the current session or version-verified against server > 0;
  // avoids stale localStorage entries blocking on-demand archive activity checks.
  const serverVersion = getKnownServerArchiveMetaVersion(sid);
  const cachedVersion = cachedSummary?.version || 0;
  if (summaryConfirmedInSession || (serverVersion > 0 && cachedVersion >= serverVersion)) {
    return false;
  }
  return null;
}

export function getLatestNonFinancialArchiveCutoffYmd(spreadsheetId?: string): string {
  const sid = (spreadsheetId || getStoredSpreadsheetId() || '').trim();
  const summary = getCachedArchiveSummarySync(sid);
  if (!summary || !Array.isArray(summary.batches)) return '';
  let latest = '';
  for (const batch of summary.batches) {
    if (batch.type !== 'NON_FINANCIAL') continue;
    const raw = String(batch.cutoffDate || '').trim();
    const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
    const ymd = match ? match[1] : '';
    if (ymd && ymd > latest) {
      latest = ymd;
    }
  }
  return latest;
}

function isSummaryEntryFresh(entry: PersistedArchiveSummaryEntry | null, serverVersion: number): boolean {
  if (!entry) return false;
  if (serverVersion > 0) {
    return entry.version >= serverVersion;
  }
  // When no archiveMeta version stamp exists yet on server, reuse localStorage cache for up to 24 hours
  return Date.now() - entry.ts < SUMMARY_FALLBACK_TTL_MS;
}

export async function fetchArchiveSummary(
  spreadsheetId?: string,
  forceRefresh = false
): Promise<ArchiveRollupSummary | null> {
  const key = (spreadsheetId || 'default').trim();
  const serverArchiveVersion = getKnownServerArchiveMetaVersion(spreadsheetId);

  if (!forceRefresh) {
    if (cachedSummary && cachedSummary.key === key && isSummaryEntryFresh(cachedSummary, serverArchiveVersion)) {
      if (serverArchiveVersion > 0) {
        summaryConfirmedInSession = true;
      }
      return cachedSummary.data;
    }
    const persisted = readPersistedSummary(key);
    if (persisted && isSummaryEntryFresh(persisted, serverArchiveVersion)) {
      cachedSummary = persisted;
      if (serverArchiveVersion > 0) {
        summaryConfirmedInSession = true;
      }
      return persisted.data;
    }
    if (inFlightSummary) {
      return inFlightSummary;
    }
  }

  const run = (async () => {
    try {
      const qs = new URLSearchParams();
      if (spreadsheetId) qs.set('spreadsheetId', spreadsheetId);
      if (forceRefresh) qs.set('forceRefresh', 'true');
      const res = await apiFetch(`/api/archive/summary${qs.toString() ? `?${qs.toString()}` : ''}`);
      if (!res.ok) return null;
      const json = await res.json();
      if (json?.success && json.data) {
        const data = json.data as ArchiveRollupSummary;
        summaryConfirmedInSession = true;
        const latestVersion = Math.max(
          serverArchiveVersion,
          getKnownServerArchiveMetaVersion(spreadsheetId || data.spreadsheetId)
        );
        writePersistedSummary({
          key,
          version: latestVersion,
          ts: Date.now(),
          data
        });
        return data;
      }
      return null;
    } catch {
      return null;
    }
  })();

  if (!forceRefresh) {
    inFlightSummary = run;
  }
  try {
    return await run;
  } finally {
    if (inFlightSummary === run) inFlightSummary = null;
  }
}

export async function previewArchive(
  type: ArchiveCategoryType,
  spreadsheetId?: string,
  minAgeDays = 60,
  options?: { mode?: ArchiveScheduleMode; targetYear?: number }
): Promise<ArchivePreviewResult> {
  const res = await apiFetch('/api/archive/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type,
      spreadsheetId,
      minAgeDays,
      mode: options?.mode || 'BIMONTHLY',
      targetYear: options?.targetYear
    })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || `Gagal memuat pratinjau arsip (HTTP ${res.status}).`);
  }
  return json.data as ArchivePreviewResult;
}

export async function executeArchive(
  type: ArchiveCategoryType,
  spreadsheetId?: string,
  minAgeDays = 60,
  options?: { mode?: ArchiveScheduleMode; targetYear?: number }
): Promise<ArchiveExecuteResult> {
  const res = await apiFetch('/api/archive/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type,
      spreadsheetId,
      minAgeDays,
      mode: options?.mode || 'BIMONTHLY',
      targetYear: options?.targetYear
    })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || `Gagal mengeksekusi pengarsipan (HTTP ${res.status}).`);
  }
  const targetKey = (spreadsheetId || json.data?.summary?.spreadsheetId || 'default').trim();
  clearArchiveClientCache(targetKey);
  const data = json.data as ArchiveExecuteResult;
  if (data?.summary) {
    summaryConfirmedInSession = true;
    const bumpedVersion = Date.now();
    const sidForVersion = (spreadsheetId || data.summary.spreadsheetId || '').trim();
    if (sidForVersion) {
      saveKnownServerMasterVersions(sidForVersion, {
        site: 0,
        users: 0,
        sheetTitles: 0,
        archiveMeta: bumpedVersion
      });
    }
    writePersistedSummary({
      key: targetKey,
      version: bumpedVersion,
      ts: bumpedVersion,
      data: data.summary
    });
  }
  return data;
}

export async function searchArchivedFinancial(params: {
  spreadsheetId?: string;
  query?: string;
  uid?: string;
  status?: string;
  userEmail?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
}): Promise<{ data: ArchivedBudgetRequestRecord[]; totalMatched: number; archiveFileCount: number }> {
  const qs = new URLSearchParams();
  if (params.spreadsheetId) qs.set('spreadsheetId', params.spreadsheetId);
  if (params.query) qs.set('query', params.query);
  if (params.uid) qs.set('uid', params.uid);
  if (params.status) qs.set('status', params.status);
  if (params.userEmail) qs.set('userEmail', params.userEmail);
  if (params.startDate) qs.set('startDate', params.startDate);
  if (params.endDate) qs.set('endDate', params.endDate);
  if (params.limit) qs.set('limit', String(params.limit));

  const res = await apiFetch(`/api/archive/financial${qs.toString() ? `?${qs.toString()}` : ''}`);
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || `Gagal mencari arsip finansial (HTTP ${res.status}).`);
  }
  return {
    data: Array.isArray(json.data) ? json.data : [],
    totalMatched: Number(json.totalMatched) || 0,
    archiveFileCount: Number(json.archiveFileCount) || 0
  };
}

export async function fetchArchivedRequestDetail(
  uid: string,
  spreadsheetId?: string,
  archiveSpreadsheetId?: string
): Promise<{
  request: ArchivedBudgetRequestRecord;
  usageItems: UsageReportItem[];
  histories: ItemReviewHistory[];
}> {
  const qs = new URLSearchParams();
  if (spreadsheetId) qs.set('spreadsheetId', spreadsheetId);
  if (archiveSpreadsheetId) qs.set('archiveSpreadsheetId', archiveSpreadsheetId);

  const res = await apiFetch(
    `/api/archive/financial/${encodeURIComponent(uid)}${qs.toString() ? `?${qs.toString()}` : ''}`
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success || !json.data) {
    throw new Error(json?.error || `Gagal memuat detail arsip UID ${uid} (HTTP ${res.status}).`);
  }
  return json.data;
}

export async function fetchArchivedActivities(params: {
  spreadsheetId?: string;
  startDate?: string;
  endDate?: string;
  userEmail?: string;
  divisi?: string;
  platNomor?: string;
  isBackupOnly?: boolean;
  query?: string;
  limit?: number;
  bypassCache?: boolean;
}): Promise<{ data: ArchivedActivityRecord[]; totalMatched: number; archiveFileCount: number }> {
  const qs = new URLSearchParams();
  const effectiveSid = (params.spreadsheetId || getStoredSpreadsheetId() || '').trim();
  if (effectiveSid) qs.set('spreadsheetId', effectiveSid);
  if (params.startDate) qs.set('startDate', params.startDate);
  if (params.endDate) qs.set('endDate', params.endDate);
  if (params.userEmail) qs.set('userEmail', params.userEmail);
  if (params.divisi) qs.set('divisi', params.divisi);
  if (params.platNomor) qs.set('platNomor', params.platNomor);
  if (params.isBackupOnly) qs.set('isBackupOnly', 'true');
  if (params.query) qs.set('query', params.query);
  if (params.limit) qs.set('limit', String(params.limit));

  const queryKey = qs.toString();
  if (!params.bypassCache) {
    const cached = archivedActivitiesQueryCache.get(queryKey);
    if (cached && Date.now() - cached.ts < ARCHIVED_ACTIVITIES_CACHE_TTL_MS) {
      return cached.result;
    }
    const existingFlight = archivedActivitiesInFlight.get(queryKey);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const run = (async () => {
    const res = await apiFetch(`/api/archive/activities${queryKey ? `?${queryKey}` : ''}`);
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || `Gagal memuat arsip kegiatan harian (HTTP ${res.status}).`);
    }
    const result = {
      data: Array.isArray(json.data) ? json.data : [],
      totalMatched: Number(json.totalMatched) || 0,
      archiveFileCount: Number(json.archiveFileCount) || 0
    };
    archivedActivitiesQueryCache.set(queryKey, { ts: Date.now(), result });
    return result;
  })();

  if (!params.bypassCache) {
    archivedActivitiesInFlight.set(queryKey, run);
  }
  try {
    return await run;
  } finally {
    if (archivedActivitiesInFlight.get(queryKey) === run) {
      archivedActivitiesInFlight.delete(queryKey);
    }
  }
}
