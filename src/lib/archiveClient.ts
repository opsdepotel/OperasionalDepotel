import { apiFetch } from './apiClient';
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

const SUMMARY_CLIENT_TTL_MS = 2 * 60 * 1000;
let cachedSummary: { key: string; data: ArchiveRollupSummary; ts: number } | null = null;
let inFlightSummary: Promise<ArchiveRollupSummary | null> | null = null;

export function clearArchiveClientCache(): void {
  cachedSummary = null;
}

export async function fetchArchiveSummary(
  spreadsheetId?: string,
  forceRefresh = false
): Promise<ArchiveRollupSummary | null> {
  const key = (spreadsheetId || 'default').trim();
  if (!forceRefresh && cachedSummary && cachedSummary.key === key && Date.now() - cachedSummary.ts < SUMMARY_CLIENT_TTL_MS) {
    return cachedSummary.data;
  }
  if (!forceRefresh && inFlightSummary) {
    return inFlightSummary;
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
        cachedSummary = { key, data: json.data as ArchiveRollupSummary, ts: Date.now() };
        return json.data as ArchiveRollupSummary;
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
  clearArchiveClientCache();
  const data = json.data as ArchiveExecuteResult;
  if (data?.summary) {
    cachedSummary = {
      key: (spreadsheetId || data.summary.spreadsheetId || 'default').trim(),
      data: data.summary,
      ts: Date.now()
    };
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
  query?: string;
  limit?: number;
}): Promise<{ data: ArchivedActivityRecord[]; totalMatched: number; archiveFileCount: number }> {
  const qs = new URLSearchParams();
  if (params.spreadsheetId) qs.set('spreadsheetId', params.spreadsheetId);
  if (params.startDate) qs.set('startDate', params.startDate);
  if (params.endDate) qs.set('endDate', params.endDate);
  if (params.userEmail) qs.set('userEmail', params.userEmail);
  if (params.divisi) qs.set('divisi', params.divisi);
  if (params.query) qs.set('query', params.query);
  if (params.limit) qs.set('limit', String(params.limit));

  const res = await apiFetch(`/api/archive/activities${qs.toString() ? `?${qs.toString()}` : ''}`);
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || `Gagal memuat arsip kegiatan harian (HTTP ${res.status}).`);
  }
  return {
    data: Array.isArray(json.data) ? json.data : [],
    totalMatched: Number(json.totalMatched) || 0,
    archiveFileCount: Number(json.archiveFileCount) || 0
  };
}
