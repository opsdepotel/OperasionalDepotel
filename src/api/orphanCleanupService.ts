/**
 * Server-side Orphan Data Cleanup, Exact-Duplicate Recovery & Mid-Sheet Empty Row Compaction Engine.
 *
 * Strictly ADMINISTRATOR-only (enforced by orphanCleanupRoutes.ts).
 *
 * Quota & Data-Safety Architecture:
 * 1. Reads LIVE data directly from Google Sheets in a single `values:batchGet` call.
 * 2. Master Parent Guard: aborts orphan detection if `Pengajuan` is missing, has no header,
 *    or has 0 valid UIDs while child tabs contain non-empty data rows.
 * 3. Cascading referential integrity check:
 *    - Step 1 (`Laporan`): rows with non-empty `RequestUID` not found in `Pengajuan`.
 *      Split into `Safe` vs `BalanceImpacting` (`statusManager === APPROVED && statusAdmin === APPROVED && nominal > 0`).
 *      Balance-impacting rows are NEVER deleted unless explicitly opted in by Administrator.
 *    - Step 2 (`ItemReviewHistory`): rows with non-empty `RequestUID` or `ItemUID` whose `RequestUID`
 *      is NOT in `Pengajuan` AND whose `ItemUID` is NOT in surviving `Laporan` IDs or `Pengajuan` UIDs.
 *      Preserves request-level `APPROVAL_FINANCE` / `APPROVAL_MANAGER` records linked to valid `Pengajuan`.
 *    - Step 3 (`KategoriLaporan`): rows with non-empty `ItemID` not in surviving `Laporan` IDs
 *      (or empty `ItemID` with non-empty `RequestUID` not in `Pengajuan`).
 * 4. Exact-Duplicate Detection (`cleanExactDuplicates`):
 *    - Detects and removes ONLY rows that have a non-empty Primary ID AND are 100% cell-for-cell identical
 *      to an earlier row in the same tab (preserving the first occurrence intact). Automatically recovers
 *      ghost duplicate rows caused by any prior network/quota interruption.
 * 5. Mid-Sheet Empty Row Removal across 7 operational tabs:
 *    - Removes ONLY 100% completely empty rows strictly between Row 2 and the last non-empty row.
 *    - Partial rows (empty primary key column but non-empty value in another column) are STRICTLY PRESERVED.
 * 6. Ultra-Low-Quota Atomic Execution (eliminates HTTP 429 Write Quota exhaustion):
 *    - Primary strategy: Atomic `spreadsheets:batchUpdate` (`deleteDimension` in descending bottom-to-top
 *      contiguous ranges, up to 250 ranges per API call). Deletes scattered orphan/empty/duplicate rows
 *      in a 15,000+ row tab using just 1 write request, without ever touching untouched rows or risking
 *      partial shift-up duplicates!
 *    - Fallback strategy (only for extreme fragmentation > 500 disjoint ranges): Prefix-skipped large-chunk
 *      `values:batchUpdate` (`<= 2500 rows` / `<= 1.5 MB` per write, `valueInputOption=RAW`) starting strictly
 *      at the first shifted row, followed by `:clear` on trailing rows only after all writes succeed.
 *    - Quota-aware 429 backoff (respects `Retry-After` or 10s/25s/45s) + polite inter-write pacing.
 */

import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import { invalidateUsageCache } from './usageRoutes.js';
import { invalidateHistoryCache } from './historyRoutes.js';
import { invalidateKategoriRowsCache } from './kategoriLaporanService.js';
import { invalidateServerSyncCache } from './syncRoutes.js';
import {
  ItemStatus,
  OrphanCleanupExecuteResult,
  OrphanCleanupExecuteTabResult,
  OrphanCleanupOptions,
  OrphanCleanupPreviewResult,
  OrphanCleanupTabKey,
  OrphanLaporanSample,
  OrphanSampleRow,
  OrphanTabCleanupSummary
} from '../types.js';

const DELETE_DIMENSION_MAX_RANGES_PER_BATCH = 250;
const DELETE_DIMENSION_STRATEGY_MAX_RANGES = 500;
const FALLBACK_CHUNK_MAX_ROWS = 2500;
const FALLBACK_CHUNK_MAX_BYTES = 1500 * 1024; // 1.5 MB safely under 10 MB Google Sheets API limit
const INTER_WRITE_DELAY_MS = 350;
const MAX_SAMPLE_ROWS = 25;
export const TRAILING_EMPTY_ROW_BUFFER = 200;
const TRANSIENT_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

const activeOrphanCleanupLocks = new Set<string>();

interface TabDefinition {
  key: OrphanCleanupTabKey;
  canonicalName: string;
  aliases: string[];
  primaryKeyHeaders: string[];
  primaryKeyFallbackIdx: number;
}

const OPERATIONAL_TABS: TabDefinition[] = [
  {
    key: 'pengajuan',
    canonicalName: 'Pengajuan',
    aliases: ['Pengajuan'],
    primaryKeyHeaders: ['uid', 'requestuid', 'id'],
    primaryKeyFallbackIdx: 0
  },
  {
    key: 'laporan',
    canonicalName: 'Laporan',
    aliases: ['Laporan'],
    primaryKeyHeaders: ['itemuid', 'itemid', 'id'],
    primaryKeyFallbackIdx: 0
  },
  {
    key: 'itemReviewHistory',
    canonicalName: 'ItemReviewHistory',
    aliases: ['ItemReviewHistory', 'ItemReviewHistories', 'HistoryReview'],
    primaryKeyHeaders: ['historyid', 'id'],
    primaryKeyFallbackIdx: 0
  },
  {
    key: 'kategoriLaporan',
    canonicalName: 'KategoriLaporan',
    aliases: ['KategoriLaporan'],
    primaryKeyHeaders: ['kategoriid', 'id'],
    primaryKeyFallbackIdx: 0
  },
  {
    key: 'activity',
    canonicalName: 'Activity',
    aliases: ['Activity', 'Activities'],
    primaryKeyHeaders: ['activityid', 'id'],
    primaryKeyFallbackIdx: 0
  },
  {
    key: 'resetDeviceLog',
    canonicalName: 'ResetDeviceLog',
    aliases: ['ResetDeviceLog'],
    primaryKeyHeaders: ['logid', 'id'],
    primaryKeyFallbackIdx: 0
  }
];

interface SheetTabMeta {
  sheetId: number;
  title: string;
  rowCount: number;
  columnCount: number;
}

interface LoadedTabData {
  def: TabDefinition;
  exists: boolean;
  tabTitle: string;
  meta: SheetTabMeta | null;
  rawRows: any[][];
  headerRow: any[];
  colMap: Map<string, number>;
  maxWidthBefore: number;
}

interface SurvivingRowEntry {
  originalRawIdx: number; // 0-based index inside rawRows (>= 1)
  row: any[];
}

interface RowDeleteRange {
  startIndex: number; // 0-based inclusive (>= 1)
  endIndex: number; // 0-based exclusive
}

interface EvaluatedTabPlan {
  def: TabDefinition;
  loaded: LoadedTabData;
  survivingEntries: SurvivingRowEntry[];
  rowIndicesToDelete: number[]; // 0-based indices inside rawRows (>= 1)
  removedOrphanCount: number;
  removedEmptyCount: number;
  removedExactDuplicateCount: number;
  trailingTrimStartIndex: number | null; // 0-based inclusive start index inside original grid (>= rawRows.length + buffer)
  trailingTrimEndIndex: number | null; // 0-based exclusive end index (= meta.rowCount)
  trailingTrimCount: number;
  summary: OrphanTabCleanupSummary;
}

interface FullCleanupAnalysis {
  spreadsheetId: string;
  scannedAt: string;
  pengajuanValidUidCount: number;
  laporanValidItemCount: number;
  options: OrphanCleanupOptions;
  plans: EvaluatedTabPlan[];
  samples: OrphanCleanupPreviewResult['samples'];
  warnings: string[];
}

export function normalizeOrphanCleanupOptions(raw?: Partial<OrphanCleanupOptions> | null): OrphanCleanupOptions {
  return {
    cleanLaporanOrphansSafe: raw?.cleanLaporanOrphansSafe !== false,
    // Balance-impacting Laporan orphans are ALWAYS false unless explicitly set to boolean true
    includeBalanceImpactingLaporanOrphans: raw?.includeBalanceImpactingLaporanOrphans === true,
    cleanItemReviewHistoryOrphans: raw?.cleanItemReviewHistoryOrphans !== false,
    cleanKategoriLaporanOrphans: raw?.cleanKategoriLaporanOrphans !== false,
    compactEmptyRows: raw?.compactEmptyRows !== false,
    cleanExactDuplicates: raw?.cleanExactDuplicates !== false,
    trimTrailingEmptyRows: raw?.trimTrailingEmptyRows !== false
  };
}

/**
 * Pure helper computing excess trailing empty grid rows strictly below `rawRowCount + buffer`.
 * Never touches Header (Row 1) or any row returned by Google Sheets `values:batchGet`.
 */
export function computeTrailingEmptyTrimMetrics(params: {
  exists: boolean;
  hasValidHeader: boolean;
  gridRowCount: number;
  gridColumnCount: number;
  rawRowCount: number;
  bufferRows?: number;
}): {
  gridRowCountBefore: number;
  gridColumnCount: number;
  trailingEmptyRowsExcess: number;
  trimStartIndex: number | null;
  trimEndIndex: number | null;
  estimatedCellsFreed: number;
} {
  const gridRowCountBefore = Math.max(0, Math.floor(Number(params.gridRowCount) || 0));
  const gridColumnCount = Math.max(0, Math.floor(Number(params.gridColumnCount) || 0));
  if (!params.exists || !params.hasValidHeader || gridRowCountBefore <= 1) {
    return {
      gridRowCountBefore,
      gridColumnCount,
      trailingEmptyRowsExcess: 0,
      trimStartIndex: null,
      trimEndIndex: null,
      estimatedCellsFreed: 0
    };
  }

  const buffer = Math.max(0, Math.floor(params.bufferRows ?? TRAILING_EMPTY_ROW_BUFFER));
  const occupiedFloor = Math.max(1, Math.floor(Number(params.rawRowCount) || 0));
  const trimStartIndex = occupiedFloor + buffer;
  if (gridRowCountBefore <= trimStartIndex) {
    return {
      gridRowCountBefore,
      gridColumnCount,
      trailingEmptyRowsExcess: 0,
      trimStartIndex: null,
      trimEndIndex: null,
      estimatedCellsFreed: 0
    };
  }

  const trailingEmptyRowsExcess = gridRowCountBefore - trimStartIndex;
  return {
    gridRowCountBefore,
    gridColumnCount,
    trailingEmptyRowsExcess,
    trimStartIndex,
    trimEndIndex: gridRowCountBefore,
    estimatedCellsFreed: trailingEmptyRowsExcess * gridColumnCount
  };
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

function getCell(row: any[], colMap: Map<string, number>, keys: string[], fallbackIdx: number): string {
  for (const k of keys) {
    const idx = colMap.get(k);
    if (idx !== undefined && idx < row.length) {
      return String(row[idx] ?? '').trim();
    }
  }
  if (fallbackIdx >= 0 && fallbackIdx < row.length) {
    return String(row[fallbackIdx] ?? '').trim();
  }
  return '';
}

function parseNumeric(val: unknown): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const raw = String(val ?? '').trim();
  if (!raw) return 0;
  const direct = Number(raw);
  if (Number.isFinite(direct)) return direct;
  const cleaned = raw.replace(/[^0-9,.-]/g, '');
  if (!cleaned) return 0;
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(cleaned)) {
    const num = Number(cleaned.replace(/\./g, '').replace(',', '.'));
    return Number.isFinite(num) ? num : 0;
  }
  const fallback = Number(cleaned.replace(/,/g, ''));
  return Number.isFinite(fallback) ? fallback : 0;
}

function isCompletelyEmptyRow(row: unknown): boolean {
  if (!Array.isArray(row) || row.length === 0) return true;
  for (let i = 0; i < row.length; i++) {
    const val = row[i];
    if (val !== null && val !== undefined && String(val).trim() !== '') {
      return false;
    }
  }
  return true;
}

/**
 * Builds a canonical signature of all non-trailing-empty cells in a row.
 * Used ONLY together with a non-empty Primary ID to identify 100%-identical duplicate rows.
 */
function buildExactRowSignature(row: any[]): string {
  if (!Array.isArray(row) || row.length === 0) return '';
  let end = row.length;
  while (end > 0 && String(row[end - 1] ?? '').trim() === '') {
    end--;
  }
  if (end === 0) return '';
  const parts = new Array<string>(end);
  for (let i = 0; i < end; i++) {
    parts[i] = String(row[i] ?? '').trim();
  }
  return parts.join('\u001F');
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

function quoteA1SheetTitle(title: string): string {
  if (/^[A-Za-z0-9_]+$/.test(title)) return title;
  return `'${title.replace(/'/g, "''")}'`;
}

function getJakartaTimestamp(): string {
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
    return `${map.year}-${map.month}-${map.day} ${hh}:${map.minute}:${map.second} WIB`;
  } catch {
    return now.toISOString();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  timeoutMs = 30_000,
  maxRetries = 3
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!TRANSIENT_STATUS_CODES.has(res.status) || attempt >= maxRetries) {
      return res;
    }

    let backoffMs: number;
    if (res.status === 429) {
      const retryAfterSec = Number(res.headers.get('retry-after') || '');
      if (Number.isFinite(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 65) {
        backoffMs = Math.ceil(retryAfterSec * 1000) + 500;
      } else {
        // Quota-aware backoff for Google Sheets per-minute write limits: 10s -> 25s -> 45s
        const quotaSchedule = [10_000, 25_000, 45_000];
        backoffMs = (quotaSchedule[attempt] ?? 45_000) + Math.floor(Math.random() * 1000);
      }
    } else {
      backoffMs = 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 300);
    }

    await sleep(backoffMs);
    attempt++;
  }
}

/**
 * Groups 0-based row indices into contiguous half-open `[startIndex, endIndex)` ranges
 * sorted DESCENDING (bottom-to-top) so Google Sheets `deleteDimension` never shifts earlier indices.
 */
function buildDescendingDeleteRanges(rowIndices: number[], maxRowCount: number): RowDeleteRange[] {
  const uniqueAsc = Array.from(
    new Set(rowIndices.filter((idx) => Number.isInteger(idx) && idx >= 1 && idx < maxRowCount))
  ).sort((a, b) => a - b);

  if (uniqueAsc.length === 0) return [];

  const ascRanges: RowDeleteRange[] = [];
  let start = uniqueAsc[0];
  let end = uniqueAsc[0] + 1;

  for (let i = 1; i < uniqueAsc.length; i++) {
    const cur = uniqueAsc[i];
    if (cur === end) {
      end = cur + 1;
    } else {
      ascRanges.push({ startIndex: start, endIndex: end });
      start = cur;
      end = cur + 1;
    }
  }
  ascRanges.push({ startIndex: start, endIndex: end });

  // Reverse so highest row index is deleted FIRST
  return ascRanges.reverse();
}

function estimateWriteRequestsForPlan(
  loaded: LoadedTabData,
  rowIndicesToDelete: number[],
  survivingEntries: SurvivingRowEntry[],
  trailingTrimCount = 0
): number {
  if (!loaded.exists) return 0;
  if (rowIndicesToDelete.length === 0) {
    // Trim-only tabs are combined into 1 shared spreadsheets:batchUpdate call (counted at totals level)
    return 0;
  }

  const maxRowLimit = Math.max(loaded.rawRows.length, loaded.meta?.rowCount || 0);
  const ranges = buildDescendingDeleteRanges(rowIndicesToDelete, maxRowLimit);
  if (ranges.length === 0) return 0;

  if (loaded.meta && ranges.length <= DELETE_DIMENSION_STRATEGY_MAX_RANGES) {
    const totalRanges = ranges.length + (trailingTrimCount > 0 ? 1 : 0);
    return Math.ceil(totalRanges / DELETE_DIMENSION_MAX_RANGES_PER_BATCH);
  }

  // Fallback prefix-skipped chunked rewrite estimate (+1 if trailing trim is needed afterwards)
  let firstChangedIdx = 0;
  while (
    firstChangedIdx < survivingEntries.length &&
    survivingEntries[firstChangedIdx].originalRawIdx === firstChangedIdx + 1
  ) {
    firstChangedIdx++;
  }
  const rowsToWrite = Math.max(0, survivingEntries.length - firstChangedIdx);
  const writeCalls = rowsToWrite > 0 ? Math.ceil(rowsToWrite / FALLBACK_CHUNK_MAX_ROWS) : 0;
  const clearCalls = loaded.rawRows.length >= survivingEntries.length + 2 ? 1 : 0;
  return writeCalls + clearCalls;
}

async function getSpreadsheetTabsMeta(token: string, spreadsheetId: string): Promise<SheetTabMeta[]> {
  const res = await fetchWithRetry(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId
    )}?fields=sheets.properties(sheetId,title,gridProperties)`,
    {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` }
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gagal membaca metadata spreadsheet [${res.status}]: ${errText.slice(0, 220)}`);
  }
  const json: any = await res.json();
  const sheets: any[] = Array.isArray(json?.sheets) ? json.sheets : [];
  return sheets
    .map((s) => ({
      sheetId: Number(s?.properties?.sheetId ?? 0),
      title: String(s?.properties?.title ?? '').trim(),
      rowCount: Number(s?.properties?.gridProperties?.rowCount ?? 1000),
      columnCount: Number(s?.properties?.gridProperties?.columnCount ?? 26)
    }))
    .filter((t) => Boolean(t.title));
}

async function loadOperationalTabsLive(
  token: string,
  spreadsheetId: string
): Promise<Map<OrphanCleanupTabKey, LoadedTabData>> {
  const tabsMeta = await getSpreadsheetTabsMeta(token, spreadsheetId);
  const byTitleLower = new Map<string, SheetTabMeta>();
  for (const meta of tabsMeta) {
    byTitleLower.set(meta.title.toLowerCase(), meta);
  }

  const resolved: Array<{ def: TabDefinition; meta: SheetTabMeta | null }> = OPERATIONAL_TABS.map((def) => {
    let matched: SheetTabMeta | null = null;
    for (const alias of def.aliases) {
      const hit = byTitleLower.get(alias.toLowerCase());
      if (hit) {
        matched = hit;
        break;
      }
    }
    return { def, meta: matched };
  });

  const existingEntries = resolved.filter((r) => r.meta !== null) as Array<{
    def: TabDefinition;
    meta: SheetTabMeta;
  }>;

  const valueRangesByKey = new Map<OrphanCleanupTabKey, any[][]>();

  if (existingEntries.length > 0) {
    const rangesQs = existingEntries
      .map((entry) => `ranges=${encodeURIComponent(`${quoteA1SheetTitle(entry.meta.title)}!A:ZZ`)}`)
      .join('&');
    const batchRes = await fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values:batchGet?majorDimension=ROWS&${rangesQs}`,
      {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` }
      },
      35_000
    );
    if (!batchRes.ok) {
      const errText = await batchRes.text().catch(() => '');
      throw new Error(`Gagal membaca data live Google Sheets [${batchRes.status}]: ${errText.slice(0, 240)}`);
    }
    const batchJson: any = await batchRes.json();
    const valueRanges: any[] = Array.isArray(batchJson?.valueRanges) ? batchJson.valueRanges : [];
    existingEntries.forEach((entry, idx) => {
      const rows = Array.isArray(valueRanges[idx]?.values) ? valueRanges[idx].values : [];
      valueRangesByKey.set(entry.def.key, rows);
    });
  }

  const result = new Map<OrphanCleanupTabKey, LoadedTabData>();
  for (const entry of resolved) {
    const rawRows = valueRangesByKey.get(entry.def.key) || [];
    const headerRow = rawRows.length > 0 && Array.isArray(rawRows[0]) ? rawRows[0] : [];
    let maxWidthBefore = headerRow.length;
    for (let i = 1; i < rawRows.length; i++) {
      if (Array.isArray(rawRows[i]) && rawRows[i].length > maxWidthBefore) {
        maxWidthBefore = rawRows[i].length;
      }
    }
    result.set(entry.def.key, {
      def: entry.def,
      exists: entry.meta !== null,
      tabTitle: entry.meta ? entry.meta.title : entry.def.canonicalName,
      meta: entry.meta,
      rawRows,
      headerRow,
      colMap: buildHeaderIndexMap(headerRow),
      maxWidthBefore
    });
  }

  return result;
}

function isApprovedItemStatus(rawStatus: string): boolean {
  const s = rawStatus.trim().toUpperCase();
  return s === ItemStatus.APPROVED || s === 'DISETUJUI' || s === 'APPROVED';
}

function analyzeOperationalTabs(
  spreadsheetId: string,
  loadedMap: Map<OrphanCleanupTabKey, LoadedTabData>,
  options: OrphanCleanupOptions
): FullCleanupAnalysis {
  const scannedAt = getJakartaTimestamp();
  const warnings: string[] = [];
  const exactDuplicateSamples: OrphanSampleRow[] = [];

  const pengajuanTab = loadedMap.get('pengajuan')!;
  if (!pengajuanTab.exists) {
    throw new Error('Pengaman aktif: Tab utama "Pengajuan" tidak ditemukan di spreadsheet. Proses dibatalkan.');
  }
  if (pengajuanTab.headerRow.length === 0 || isCompletelyEmptyRow(pengajuanTab.headerRow)) {
    throw new Error('Pengaman aktif: Header Baris 1 pada tab "Pengajuan" kosong. Proses dibatalkan.');
  }

  // 1. Collect all valid Pengajuan UIDs & evaluate Pengajuan middle empty rows / exact duplicates
  const validPengajuanUids = new Set<string>();
  const seenPengajuanSigs = new Set<string>();
  const pengajuanSurviving: SurvivingRowEntry[] = [];
  const pengajuanDeleteIndices: number[] = [];
  let pengajuanEmptyMiddle = 0;
  let pengajuanExactDuplicates = 0;
  let pengajuanPartialWarn = 0;
  let pengajuanValidDataBefore = 0;

  for (let i = 1; i < pengajuanTab.rawRows.length; i++) {
    const row = Array.isArray(pengajuanTab.rawRows[i]) ? pengajuanTab.rawRows[i] : [];
    const rowNumber = i + 1;
    if (isCompletelyEmptyRow(row)) {
      pengajuanEmptyMiddle++;
      if (options.compactEmptyRows) {
        pengajuanDeleteIndices.push(i);
      } else {
        pengajuanSurviving.push({ originalRawIdx: i, row: [] });
      }
      continue;
    }

    pengajuanValidDataBefore++;
    const uid = getCell(row, pengajuanTab.colMap, ['uid', 'requestuid', 'id'], 0);
    if (uid) {
      validPengajuanUids.add(uid.toUpperCase());
      const sig = buildExactRowSignature(row);
      if (sig && seenPengajuanSigs.has(sig)) {
        pengajuanExactDuplicates++;
        if (exactDuplicateSamples.length < MAX_SAMPLE_ROWS) {
          exactDuplicateSamples.push({
            rowNumber,
            primaryId: uid,
            refId: uid,
            tabTitle: pengajuanTab.tabTitle,
            summary: 'Duplikat 100% identik di tab Pengajuan'
          });
        }
        if (options.cleanExactDuplicates) {
          pengajuanDeleteIndices.push(i);
          continue;
        }
      } else if (sig) {
        seenPengajuanSigs.add(sig);
      }
    } else {
      pengajuanPartialWarn++;
    }
    pengajuanSurviving.push({ originalRawIdx: i, row });
  }

  // Master Parent Guard: abort orphan deletion if Pengajuan has 0 valid UIDs while child tabs have data
  const laporanTab = loadedMap.get('laporan')!;
  const historyTab = loadedMap.get('itemReviewHistory')!;
  const kategoriTab = loadedMap.get('kategoriLaporan')!;

  const childHasNonEmptyRows = [laporanTab, historyTab, kategoriTab].some((t) => {
    if (!t.exists || t.rawRows.length <= 1) return false;
    for (let i = 1; i < t.rawRows.length; i++) {
      if (!isCompletelyEmptyRow(t.rawRows[i])) return true;
    }
    return false;
  });

  if (validPengajuanUids.size === 0 && childHasNonEmptyRows) {
    throw new Error(
      'Pengaman aktif: Tab "Pengajuan" memiliki 0 UID valid padahal tab turunan (Laporan/History/Kategori) berisi data. Pembersihan orphan dibatalkan untuk mencegah salah hapus.'
    );
  }

  if (pengajuanPartialWarn > 0) {
    warnings.push(
      `Tab "${pengajuanTab.tabTitle}" memiliki ${pengajuanPartialWarn} baris parsial (kolom UID kosong namun kolom lain terisi). Baris parsial ini TIDAK dihapus dan tetap dipertahankan aman.`
    );
  }

  // 2. Step 1: Analyze Laporan (check RequestUID against Pengajuan)
  const survivingLaporanIds = new Set<string>();
  const seenLaporanSigs = new Set<string>();
  const laporanSurviving: SurvivingRowEntry[] = [];
  const laporanDeleteIndices: number[] = [];
  const laporanSafeSamples: OrphanLaporanSample[] = [];
  const laporanBalanceSamples: OrphanLaporanSample[] = [];
  let laporanEmptyMiddle = 0;
  let laporanExactDuplicates = 0;
  let laporanPartialWarn = 0;
  let laporanValidDataBefore = 0;
  let laporanOrphanSafe = 0;
  let laporanOrphanBalance = 0;
  let laporanOrphanBalanceNominal = 0;
  let laporanRemovedOrphans = 0;

  if (laporanTab.exists && laporanTab.headerRow.length > 0 && !isCompletelyEmptyRow(laporanTab.headerRow)) {
    for (let i = 1; i < laporanTab.rawRows.length; i++) {
      const row = Array.isArray(laporanTab.rawRows[i]) ? laporanTab.rawRows[i] : [];
      const rowNumber = i + 1;
      if (isCompletelyEmptyRow(row)) {
        laporanEmptyMiddle++;
        if (options.compactEmptyRows) {
          laporanDeleteIndices.push(i);
        } else {
          laporanSurviving.push({ originalRawIdx: i, row: [] });
        }
        continue;
      }

      laporanValidDataBefore++;
      const itemId = getCell(row, laporanTab.colMap, ['itemuid', 'itemid', 'id'], 0);
      const requestId = getCell(row, laporanTab.colMap, ['uid', 'requestuid', 'requestid'], 1);

      if (itemId) {
        const sig = buildExactRowSignature(row);
        if (sig && seenLaporanSigs.has(sig)) {
          laporanExactDuplicates++;
          if (exactDuplicateSamples.length < MAX_SAMPLE_ROWS) {
            exactDuplicateSamples.push({
              rowNumber,
              primaryId: itemId,
              refId: requestId || '-',
              tabTitle: laporanTab.tabTitle,
              summary: 'Duplikat 100% identik di tab Laporan'
            });
          }
          if (options.cleanExactDuplicates) {
            laporanDeleteIndices.push(i);
            continue;
          }
        } else if (sig) {
          seenLaporanSigs.add(sig);
        }
      }

      // Partial row guard: if RequestUID is empty while row has other values, preserve strictly!
      if (!requestId) {
        laporanPartialWarn++;
        if (itemId) survivingLaporanIds.add(itemId.toUpperCase());
        laporanSurviving.push({ originalRawIdx: i, row });
        continue;
      }

      const parentExists = validPengajuanUids.has(requestId.toUpperCase());
      if (parentExists) {
        if (itemId) survivingLaporanIds.add(itemId.toUpperCase());
        laporanSurviving.push({ originalRawIdx: i, row });
        continue;
      }

      // Orphan Laporan row (RequestUID not in Pengajuan)
      const tanggal = getCell(row, laporanTab.colMap, ['tanggalpenggunaan', 'tanggal'], 2);
      const nominal = parseNumeric(getCell(row, laporanTab.colMap, ['nominal', 'jumlah'], 3));
      const keterangan = getCell(row, laporanTab.colMap, ['keterangan', 'deskripsi'], 4);
      const statusManager = getCell(row, laporanTab.colMap, ['statusmanager'], 7);
      const statusAdmin = getCell(row, laporanTab.colMap, ['statusadmin'], 9);

      const impactsBalance =
        isApprovedItemStatus(statusManager) && isApprovedItemStatus(statusAdmin) && nominal > 0;

      const sampleEntry: OrphanLaporanSample = {
        rowNumber,
        itemId: itemId || '(tanpa ItemUID)',
        requestId,
        tanggal,
        nominal,
        keterangan: keterangan.slice(0, 120),
        statusManager: statusManager || '-',
        statusAdmin: statusAdmin || '-',
        impactsBalance
      };

      if (impactsBalance) {
        laporanOrphanBalance++;
        laporanOrphanBalanceNominal += nominal;
        if (laporanBalanceSamples.length < MAX_SAMPLE_ROWS) {
          laporanBalanceSamples.push(sampleEntry);
        }
        if (options.includeBalanceImpactingLaporanOrphans) {
          laporanRemovedOrphans++;
          laporanDeleteIndices.push(i);
        } else {
          if (itemId) survivingLaporanIds.add(itemId.toUpperCase());
          laporanSurviving.push({ originalRawIdx: i, row });
        }
      } else {
        laporanOrphanSafe++;
        if (laporanSafeSamples.length < MAX_SAMPLE_ROWS) {
          laporanSafeSamples.push(sampleEntry);
        }
        if (options.cleanLaporanOrphansSafe) {
          laporanRemovedOrphans++;
          laporanDeleteIndices.push(i);
        } else {
          if (itemId) survivingLaporanIds.add(itemId.toUpperCase());
          laporanSurviving.push({ originalRawIdx: i, row });
        }
      }
    }
  }

  if (laporanPartialWarn > 0) {
    warnings.push(
      `Tab "${laporanTab.tabTitle}" memiliki ${laporanPartialWarn} baris parsial (kolom UID Pengajuan kosong namun kolom lain terisi). Baris ini TIDAK dihapus.`
    );
  }
  if (laporanOrphanBalance > 0) {
    warnings.push(
      `Ditemukan ${laporanOrphanBalance} item Laporan orphan berstatus APPROVED ganda (Manager & Finance) dengan total nominal Rp ${Math.round(
        laporanOrphanBalanceNominal
      ).toLocaleString('id-ID')}. Item ini berdampak pada Saldo Operasional dan secara default TIDAK dicentang untuk dihapus.`
    );
  }

  // 3. Step 2: Cascading check for ItemReviewHistory
  const seenHistorySigs = new Set<string>();
  const historySurviving: SurvivingRowEntry[] = [];
  const historyDeleteIndices: number[] = [];
  const historySamples: OrphanSampleRow[] = [];
  let historyEmptyMiddle = 0;
  let historyExactDuplicates = 0;
  let historyPartialWarn = 0;
  let historyValidDataBefore = 0;
  let historyOrphans = 0;
  let historyRemovedOrphans = 0;

  if (historyTab.exists && historyTab.headerRow.length > 0 && !isCompletelyEmptyRow(historyTab.headerRow)) {
    for (let i = 1; i < historyTab.rawRows.length; i++) {
      const row = Array.isArray(historyTab.rawRows[i]) ? historyTab.rawRows[i] : [];
      const rowNumber = i + 1;
      if (isCompletelyEmptyRow(row)) {
        historyEmptyMiddle++;
        if (options.compactEmptyRows) {
          historyDeleteIndices.push(i);
        } else {
          historySurviving.push({ originalRawIdx: i, row: [] });
        }
        continue;
      }

      historyValidDataBefore++;
      const historyId = getCell(row, historyTab.colMap, ['historyid', 'id'], 0);
      const itemUid = getCell(row, historyTab.colMap, ['itemuid', 'itemid'], 1);
      const requestUid = getCell(row, historyTab.colMap, ['requestuid', 'uid', 'requestid'], 2);

      if (historyId) {
        const sig = buildExactRowSignature(row);
        if (sig && seenHistorySigs.has(sig)) {
          historyExactDuplicates++;
          if (exactDuplicateSamples.length < MAX_SAMPLE_ROWS) {
            exactDuplicateSamples.push({
              rowNumber,
              primaryId: historyId,
              refId: requestUid || itemUid || '-',
              tabTitle: historyTab.tabTitle,
              summary: 'Duplikat 100% identik di tab ItemReviewHistory'
            });
          }
          if (options.cleanExactDuplicates) {
            historyDeleteIndices.push(i);
            continue;
          }
        } else if (sig) {
          seenHistorySigs.add(sig);
        }
      }

      // Partial row guard: if both references are missing while other columns have text, keep safe
      if (!requestUid && !itemUid) {
        historyPartialWarn++;
        historySurviving.push({ originalRawIdx: i, row });
        continue;
      }

      const reqUpper = requestUid.toUpperCase();
      const itemUpper = itemUid.toUpperCase();

      // Valid if RequestUID matches Pengajuan OR ItemUID matches surviving Laporan OR ItemUID matches Pengajuan
      const isValidReference =
        (reqUpper !== '' && validPengajuanUids.has(reqUpper)) ||
        (itemUpper !== '' && (survivingLaporanIds.has(itemUpper) || validPengajuanUids.has(itemUpper)));

      if (isValidReference) {
        historySurviving.push({ originalRawIdx: i, row });
        continue;
      }

      historyOrphans++;
      if (historySamples.length < MAX_SAMPLE_ROWS) {
        const actionType = getCell(row, historyTab.colMap, ['actiontype'], 7);
        const actorRole = getCell(row, historyTab.colMap, ['actorrole'], 4);
        const status = getCell(row, historyTab.colMap, ['status'], 8);
        historySamples.push({
          rowNumber,
          primaryId: historyId || '(tanpa HistoryID)',
          refId: requestUid || itemUid,
          summary: [actorRole, actionType, status].filter(Boolean).join(' · ') || 'Riwayat Review'
        });
      }

      if (options.cleanItemReviewHistoryOrphans) {
        historyRemovedOrphans++;
        historyDeleteIndices.push(i);
      } else {
        historySurviving.push({ originalRawIdx: i, row });
      }
    }
  }

  if (historyPartialWarn > 0) {
    warnings.push(
      `Tab "${historyTab.tabTitle}" memiliki ${historyPartialWarn} baris parsial tanpa RequestUID maupun ItemUID. Baris ini TIDAK dihapus.`
    );
  }

  // 4. Step 3: Cascading check for KategoriLaporan
  const seenKategoriSigs = new Set<string>();
  const kategoriSurviving: SurvivingRowEntry[] = [];
  const kategoriDeleteIndices: number[] = [];
  const kategoriSamples: OrphanSampleRow[] = [];
  let kategoriEmptyMiddle = 0;
  let kategoriExactDuplicates = 0;
  let kategoriPartialWarn = 0;
  let kategoriValidDataBefore = 0;
  let kategoriOrphans = 0;
  let kategoriRemovedOrphans = 0;

  if (kategoriTab.exists && kategoriTab.headerRow.length > 0 && !isCompletelyEmptyRow(kategoriTab.headerRow)) {
    for (let i = 1; i < kategoriTab.rawRows.length; i++) {
      const row = Array.isArray(kategoriTab.rawRows[i]) ? kategoriTab.rawRows[i] : [];
      const rowNumber = i + 1;
      if (isCompletelyEmptyRow(row)) {
        kategoriEmptyMiddle++;
        if (options.compactEmptyRows) {
          kategoriDeleteIndices.push(i);
        } else {
          kategoriSurviving.push({ originalRawIdx: i, row: [] });
        }
        continue;
      }

      kategoriValidDataBefore++;
      const kategoriId = getCell(row, kategoriTab.colMap, ['kategoriid', 'id'], 0);
      const itemId = getCell(row, kategoriTab.colMap, ['itemid', 'itemuid'], 1);
      const requestUid = getCell(row, kategoriTab.colMap, ['requestuid', 'uid', 'requestid'], 2);

      if (kategoriId) {
        const sig = buildExactRowSignature(row);
        if (sig && seenKategoriSigs.has(sig)) {
          kategoriExactDuplicates++;
          if (exactDuplicateSamples.length < MAX_SAMPLE_ROWS) {
            exactDuplicateSamples.push({
              rowNumber,
              primaryId: kategoriId,
              refId: itemId || requestUid || '-',
              tabTitle: kategoriTab.tabTitle,
              summary: 'Duplikat 100% identik di tab KategoriLaporan'
            });
          }
          if (options.cleanExactDuplicates) {
            kategoriDeleteIndices.push(i);
            continue;
          }
        } else if (sig) {
          seenKategoriSigs.add(sig);
        }
      }

      if (!itemId && !requestUid) {
        kategoriPartialWarn++;
        kategoriSurviving.push({ originalRawIdx: i, row });
        continue;
      }

      const itemUpper = itemId.toUpperCase();
      const reqUpper = requestUid.toUpperCase();

      const isValidRef =
        (itemUpper !== '' && survivingLaporanIds.has(itemUpper)) ||
        (itemUpper === '' && reqUpper !== '' && validPengajuanUids.has(reqUpper));

      if (isValidRef) {
        kategoriSurviving.push({ originalRawIdx: i, row });
        continue;
      }

      kategoriOrphans++;
      if (kategoriSamples.length < MAX_SAMPLE_ROWS) {
        const kategori = getCell(row, kategoriTab.colMap, ['kategori'], 6);
        const keterangan = getCell(row, kategoriTab.colMap, ['keterangan'], 4);
        kategoriSamples.push({
          rowNumber,
          primaryId: kategoriId || '(tanpa KategoriID)',
          refId: itemId || requestUid,
          summary: [kategori, keterangan.slice(0, 60)].filter(Boolean).join(' · ') || 'Kategori Laporan'
        });
      }

      if (options.cleanKategoriLaporanOrphans) {
        kategoriRemovedOrphans++;
        kategoriDeleteIndices.push(i);
      } else {
        kategoriSurviving.push({ originalRawIdx: i, row });
      }
    }
  }

  if (kategoriPartialWarn > 0) {
    warnings.push(
      `Tab "${kategoriTab.tabTitle}" memiliki ${kategoriPartialWarn} baris parsial tanpa ItemID maupun RequestUID. Baris ini TIDAK dihapus.`
    );
  }

  // Helper for operational non-orphan tabs (empty-row compaction + exact-duplicate cleanup)
  const buildCompactionOnlyPlan = (key: OrphanCleanupTabKey): EvaluatedTabPlan => {
    const loaded = loadedMap.get(key)!;
    const seenSigs = new Set<string>();
    const surviving: SurvivingRowEntry[] = [];
    const deleteIndices: number[] = [];
    let emptyMiddle = 0;
    let exactDups = 0;
    let partialWarn = 0;
    let validDataBefore = 0;

    if (loaded.exists && loaded.headerRow.length > 0 && !isCompletelyEmptyRow(loaded.headerRow)) {
      for (let i = 1; i < loaded.rawRows.length; i++) {
        const row = Array.isArray(loaded.rawRows[i]) ? loaded.rawRows[i] : [];
        const rowNumber = i + 1;
        if (isCompletelyEmptyRow(row)) {
          emptyMiddle++;
          if (options.compactEmptyRows) {
            deleteIndices.push(i);
          } else {
            surviving.push({ originalRawIdx: i, row: [] });
          }
          continue;
        }
        validDataBefore++;
        const primaryVal = getCell(
          row,
          loaded.colMap,
          loaded.def.primaryKeyHeaders,
          loaded.def.primaryKeyFallbackIdx
        );
        if (!primaryVal) {
          partialWarn++;
        } else {
          const sig = buildExactRowSignature(row);
          if (sig && seenSigs.has(sig)) {
            exactDups++;
            if (exactDuplicateSamples.length < MAX_SAMPLE_ROWS) {
              exactDuplicateSamples.push({
                rowNumber,
                primaryId: primaryVal,
                refId: primaryVal,
                tabTitle: loaded.tabTitle,
                summary: `Duplikat 100% identik di tab ${loaded.tabTitle}`
              });
            }
            if (options.cleanExactDuplicates) {
              deleteIndices.push(i);
              continue;
            }
          } else if (sig) {
            seenSigs.add(sig);
          }
        }
        surviving.push({ originalRawIdx: i, row });
      }
    }

    if (partialWarn > 0) {
      warnings.push(
        `Tab "${loaded.tabTitle}" memiliki ${partialWarn} baris dengan kolom ID utama kosong namun kolom lain terisi. Baris ini tetap dipertahankan aman.`
      );
    }

    const removedEmptyCount = options.compactEmptyRows ? emptyMiddle : 0;
    const removedDupCount = options.cleanExactDuplicates ? exactDups : 0;
    const totalRowsBefore = Math.max(0, loaded.rawRows.length - 1);
    const hasValidHeader = loaded.headerRow.length > 0 && !isCompletelyEmptyRow(loaded.headerRow);
    const trimMetrics = computeTrailingEmptyTrimMetrics({
      exists: loaded.exists && loaded.meta !== null,
      hasValidHeader,
      gridRowCount: loaded.meta?.rowCount ?? 0,
      gridColumnCount: loaded.meta?.columnCount ?? 0,
      rawRowCount: loaded.rawRows.length
    });
    const trailingTrimCount = options.trimTrailingEmptyRows ? trimMetrics.trailingEmptyRowsExcess : 0;
    const estWrites = estimateWriteRequestsForPlan(loaded, deleteIndices, surviving, trailingTrimCount);

    return {
      def: loaded.def,
      loaded,
      survivingEntries: surviving,
      rowIndicesToDelete: deleteIndices,
      removedOrphanCount: 0,
      removedEmptyCount,
      removedExactDuplicateCount: removedDupCount,
      trailingTrimStartIndex: trailingTrimCount > 0 ? trimMetrics.trimStartIndex : null,
      trailingTrimEndIndex: trailingTrimCount > 0 ? trimMetrics.trimEndIndex : null,
      trailingTrimCount,
      summary: {
        key: loaded.def.key,
        tabTitle: loaded.tabTitle,
        exists: loaded.exists,
        totalRowsBefore,
        validDataRowsBefore: validDataBefore,
        emptyMiddleRows: emptyMiddle,
        exactDuplicateRows: exactDups,
        orphanSafeRows: 0,
        orphanBalanceImpactingRows: 0,
        orphanBalanceImpactingNominal: 0,
        partialWarningRows: partialWarn,
        gridRowCountBefore: trimMetrics.gridRowCountBefore,
        gridColumnCount: trimMetrics.gridColumnCount,
        trailingEmptyRowsExcess: trimMetrics.trailingEmptyRowsExcess,
        trailingEmptyRowsToTrim: trailingTrimCount,
        estimatedCellsFreed: trailingTrimCount * trimMetrics.gridColumnCount,
        rowsToRemoveWithCurrentOptions: removedEmptyCount + removedDupCount,
        rowsRemainingAfter: surviving.length,
        estimatedWriteRequests: estWrites,
        willModify: loaded.exists && (deleteIndices.length > 0 || trailingTrimCount > 0)
      }
    };
  };

  const buildTrimFields = (loaded: LoadedTabData) => {
    const hasValidHeader = loaded.headerRow.length > 0 && !isCompletelyEmptyRow(loaded.headerRow);
    const m = computeTrailingEmptyTrimMetrics({
      exists: loaded.exists && loaded.meta !== null,
      hasValidHeader,
      gridRowCount: loaded.meta?.rowCount ?? 0,
      gridColumnCount: loaded.meta?.columnCount ?? 0,
      rawRowCount: loaded.rawRows.length
    });
    const toTrim = options.trimTrailingEmptyRows ? m.trailingEmptyRowsExcess : 0;
    return {
      ...m,
      toTrim,
      startIdx: toTrim > 0 ? m.trimStartIndex : null,
      endIdx: toTrim > 0 ? m.trimEndIndex : null,
      cellsFreed: toTrim * m.gridColumnCount
    };
  };

  const pengajuanRemovedEmpty = options.compactEmptyRows ? pengajuanEmptyMiddle : 0;
  const pengajuanRemovedDup = options.cleanExactDuplicates ? pengajuanExactDuplicates : 0;
  const laporanRemovedEmpty = options.compactEmptyRows ? laporanEmptyMiddle : 0;
  const laporanRemovedDup = options.cleanExactDuplicates ? laporanExactDuplicates : 0;
  const historyRemovedEmpty = options.compactEmptyRows ? historyEmptyMiddle : 0;
  const historyRemovedDup = options.cleanExactDuplicates ? historyExactDuplicates : 0;
  const kategoriRemovedEmpty = options.compactEmptyRows ? kategoriEmptyMiddle : 0;
  const kategoriRemovedDup = options.cleanExactDuplicates ? kategoriExactDuplicates : 0;

  const pengajuanTrim = buildTrimFields(pengajuanTab);
  const laporanTrim = buildTrimFields(laporanTab);
  const historyTrim = buildTrimFields(historyTab);
  const kategoriTrim = buildTrimFields(kategoriTab);

  const plans: EvaluatedTabPlan[] = [
    {
      def: pengajuanTab.def,
      loaded: pengajuanTab,
      survivingEntries: pengajuanSurviving,
      rowIndicesToDelete: pengajuanDeleteIndices,
      removedOrphanCount: 0,
      removedEmptyCount: pengajuanRemovedEmpty,
      removedExactDuplicateCount: pengajuanRemovedDup,
      trailingTrimStartIndex: pengajuanTrim.startIdx,
      trailingTrimEndIndex: pengajuanTrim.endIdx,
      trailingTrimCount: pengajuanTrim.toTrim,
      summary: {
        key: 'pengajuan',
        tabTitle: pengajuanTab.tabTitle,
        exists: pengajuanTab.exists,
        totalRowsBefore: Math.max(0, pengajuanTab.rawRows.length - 1),
        validDataRowsBefore: pengajuanValidDataBefore,
        emptyMiddleRows: pengajuanEmptyMiddle,
        exactDuplicateRows: pengajuanExactDuplicates,
        orphanSafeRows: 0,
        orphanBalanceImpactingRows: 0,
        orphanBalanceImpactingNominal: 0,
        partialWarningRows: pengajuanPartialWarn,
        gridRowCountBefore: pengajuanTrim.gridRowCountBefore,
        gridColumnCount: pengajuanTrim.gridColumnCount,
        trailingEmptyRowsExcess: pengajuanTrim.trailingEmptyRowsExcess,
        trailingEmptyRowsToTrim: pengajuanTrim.toTrim,
        estimatedCellsFreed: pengajuanTrim.cellsFreed,
        rowsToRemoveWithCurrentOptions: pengajuanRemovedEmpty + pengajuanRemovedDup,
        rowsRemainingAfter: pengajuanSurviving.length,
        estimatedWriteRequests: estimateWriteRequestsForPlan(
          pengajuanTab,
          pengajuanDeleteIndices,
          pengajuanSurviving,
          pengajuanTrim.toTrim
        ),
        willModify: pengajuanTab.exists && (pengajuanDeleteIndices.length > 0 || pengajuanTrim.toTrim > 0)
      }
    },
    {
      def: laporanTab.def,
      loaded: laporanTab,
      survivingEntries: laporanSurviving,
      rowIndicesToDelete: laporanDeleteIndices,
      removedOrphanCount: laporanRemovedOrphans,
      removedEmptyCount: laporanRemovedEmpty,
      removedExactDuplicateCount: laporanRemovedDup,
      trailingTrimStartIndex: laporanTrim.startIdx,
      trailingTrimEndIndex: laporanTrim.endIdx,
      trailingTrimCount: laporanTrim.toTrim,
      summary: {
        key: 'laporan',
        tabTitle: laporanTab.tabTitle,
        exists: laporanTab.exists,
        totalRowsBefore: Math.max(0, laporanTab.rawRows.length - 1),
        validDataRowsBefore: laporanValidDataBefore,
        emptyMiddleRows: laporanEmptyMiddle,
        exactDuplicateRows: laporanExactDuplicates,
        orphanSafeRows: laporanOrphanSafe,
        orphanBalanceImpactingRows: laporanOrphanBalance,
        orphanBalanceImpactingNominal: laporanOrphanBalanceNominal,
        partialWarningRows: laporanPartialWarn,
        gridRowCountBefore: laporanTrim.gridRowCountBefore,
        gridColumnCount: laporanTrim.gridColumnCount,
        trailingEmptyRowsExcess: laporanTrim.trailingEmptyRowsExcess,
        trailingEmptyRowsToTrim: laporanTrim.toTrim,
        estimatedCellsFreed: laporanTrim.cellsFreed,
        rowsToRemoveWithCurrentOptions:
          laporanRemovedOrphans + laporanRemovedEmpty + laporanRemovedDup,
        rowsRemainingAfter: laporanSurviving.length,
        estimatedWriteRequests: estimateWriteRequestsForPlan(
          laporanTab,
          laporanDeleteIndices,
          laporanSurviving,
          laporanTrim.toTrim
        ),
        willModify: laporanTab.exists && (laporanDeleteIndices.length > 0 || laporanTrim.toTrim > 0)
      }
    },
    {
      def: historyTab.def,
      loaded: historyTab,
      survivingEntries: historySurviving,
      rowIndicesToDelete: historyDeleteIndices,
      removedOrphanCount: historyRemovedOrphans,
      removedEmptyCount: historyRemovedEmpty,
      removedExactDuplicateCount: historyRemovedDup,
      trailingTrimStartIndex: historyTrim.startIdx,
      trailingTrimEndIndex: historyTrim.endIdx,
      trailingTrimCount: historyTrim.toTrim,
      summary: {
        key: 'itemReviewHistory',
        tabTitle: historyTab.tabTitle,
        exists: historyTab.exists,
        totalRowsBefore: Math.max(0, historyTab.rawRows.length - 1),
        validDataRowsBefore: historyValidDataBefore,
        emptyMiddleRows: historyEmptyMiddle,
        exactDuplicateRows: historyExactDuplicates,
        orphanSafeRows: historyOrphans,
        orphanBalanceImpactingRows: 0,
        orphanBalanceImpactingNominal: 0,
        partialWarningRows: historyPartialWarn,
        gridRowCountBefore: historyTrim.gridRowCountBefore,
        gridColumnCount: historyTrim.gridColumnCount,
        trailingEmptyRowsExcess: historyTrim.trailingEmptyRowsExcess,
        trailingEmptyRowsToTrim: historyTrim.toTrim,
        estimatedCellsFreed: historyTrim.cellsFreed,
        rowsToRemoveWithCurrentOptions:
          historyRemovedOrphans + historyRemovedEmpty + historyRemovedDup,
        rowsRemainingAfter: historySurviving.length,
        estimatedWriteRequests: estimateWriteRequestsForPlan(
          historyTab,
          historyDeleteIndices,
          historySurviving,
          historyTrim.toTrim
        ),
        willModify: historyTab.exists && (historyDeleteIndices.length > 0 || historyTrim.toTrim > 0)
      }
    },
    {
      def: kategoriTab.def,
      loaded: kategoriTab,
      survivingEntries: kategoriSurviving,
      rowIndicesToDelete: kategoriDeleteIndices,
      removedOrphanCount: kategoriRemovedOrphans,
      removedEmptyCount: kategoriRemovedEmpty,
      removedExactDuplicateCount: kategoriRemovedDup,
      trailingTrimStartIndex: kategoriTrim.startIdx,
      trailingTrimEndIndex: kategoriTrim.endIdx,
      trailingTrimCount: kategoriTrim.toTrim,
      summary: {
        key: 'kategoriLaporan',
        tabTitle: kategoriTab.tabTitle,
        exists: kategoriTab.exists,
        totalRowsBefore: Math.max(0, kategoriTab.rawRows.length - 1),
        validDataRowsBefore: kategoriValidDataBefore,
        emptyMiddleRows: kategoriEmptyMiddle,
        exactDuplicateRows: kategoriExactDuplicates,
        orphanSafeRows: kategoriOrphans,
        orphanBalanceImpactingRows: 0,
        orphanBalanceImpactingNominal: 0,
        partialWarningRows: kategoriPartialWarn,
        gridRowCountBefore: kategoriTrim.gridRowCountBefore,
        gridColumnCount: kategoriTrim.gridColumnCount,
        trailingEmptyRowsExcess: kategoriTrim.trailingEmptyRowsExcess,
        trailingEmptyRowsToTrim: kategoriTrim.toTrim,
        estimatedCellsFreed: kategoriTrim.cellsFreed,
        rowsToRemoveWithCurrentOptions:
          kategoriRemovedOrphans + kategoriRemovedEmpty + kategoriRemovedDup,
        rowsRemainingAfter: kategoriSurviving.length,
        estimatedWriteRequests: estimateWriteRequestsForPlan(
          kategoriTab,
          kategoriDeleteIndices,
          kategoriSurviving,
          kategoriTrim.toTrim
        ),
        willModify: kategoriTab.exists && (kategoriDeleteIndices.length > 0 || kategoriTrim.toTrim > 0)
      }
    },
    buildCompactionOnlyPlan('activity'),
    buildCompactionOnlyPlan('resetDeviceLog')
  ];

  const totalExactDups = plans.reduce((sum, p) => sum + p.summary.exactDuplicateRows, 0);
  if (totalExactDups > 0) {
    warnings.push(
      `Ditemukan ${totalExactDups} baris duplikat 100% identik (ID utama & seluruh kolom persis sama dengan baris sebelumnya). Pembersihan akan mempertahankan 1 baris asli dan menghapus salinan ganda secara atomik.`
    );
  }

  return {
    spreadsheetId,
    scannedAt,
    pengajuanValidUidCount: validPengajuanUids.size,
    laporanValidItemCount: survivingLaporanIds.size,
    options,
    plans,
    samples: {
      laporanSafe: laporanSafeSamples,
      laporanBalanceImpacting: laporanBalanceSamples,
      itemReviewHistory: historySamples,
      kategoriLaporan: kategoriSamples,
      exactDuplicates: exactDuplicateSamples
    },
    warnings
  };
}

function buildPreviewFromAnalysis(analysis: FullCleanupAnalysis): OrphanCleanupPreviewResult {
  const tabs = analysis.plans.map((p) => p.summary);
  const laporanSummary = tabs.find((t) => t.key === 'laporan');
  const historySummary = tabs.find((t) => t.key === 'itemReviewHistory');
  const kategoriSummary = tabs.find((t) => t.key === 'kategoriLaporan');

  const needsSharedTrailingTrimBatch = analysis.plans.some((p) => {
    if (p.trailingTrimCount <= 0) return false;
    if (p.rowIndicesToDelete.length === 0) return true;
    const maxRowLimit = Math.max(p.loaded.rawRows.length, p.loaded.meta?.rowCount || 0);
    const ranges = buildDescendingDeleteRanges(p.rowIndicesToDelete, maxRowLimit);
    return !p.loaded.meta || ranges.length > DELETE_DIMENSION_STRATEGY_MAX_RANGES;
  });

  const perTabWrites = tabs.reduce((sum, t) => sum + t.estimatedWriteRequests, 0);

  return {
    spreadsheetId: analysis.spreadsheetId,
    scannedAt: analysis.scannedAt,
    pengajuanValidUidCount: analysis.pengajuanValidUidCount,
    laporanValidItemCount: analysis.laporanValidItemCount,
    options: analysis.options,
    tabs,
    totals: {
      emptyMiddleRows: tabs.reduce((sum, t) => sum + t.emptyMiddleRows, 0),
      exactDuplicateRows: tabs.reduce((sum, t) => sum + t.exactDuplicateRows, 0),
      laporanOrphanSafe: laporanSummary?.orphanSafeRows || 0,
      laporanOrphanBalanceImpacting: laporanSummary?.orphanBalanceImpactingRows || 0,
      laporanOrphanBalanceImpactingNominal: laporanSummary?.orphanBalanceImpactingNominal || 0,
      itemReviewHistoryOrphans: historySummary?.orphanSafeRows || 0,
      kategoriLaporanOrphans: kategoriSummary?.orphanSafeRows || 0,
      partialWarningRows: tabs.reduce((sum, t) => sum + t.partialWarningRows, 0),
      trailingEmptyRowsExcess: tabs.reduce((sum, t) => sum + t.trailingEmptyRowsExcess, 0),
      trailingEmptyRowsToTrim: tabs.reduce((sum, t) => sum + t.trailingEmptyRowsToTrim, 0),
      estimatedCellsFreed: tabs.reduce((sum, t) => sum + t.estimatedCellsFreed, 0),
      totalRowsToRemove: tabs.reduce((sum, t) => sum + t.rowsToRemoveWithCurrentOptions, 0),
      tabsToModify: tabs.filter((t) => t.willModify).length,
      estimatedWriteRequests: perTabWrites + (needsSharedTrailingTrimBatch ? 1 : 0)
    },
    samples: analysis.samples,
    warnings: analysis.warnings
  };
}

/**
 * Primary Strategy: Atomic `spreadsheets:batchUpdate` with descending `deleteDimension` ranges.
 * Uses ~1 write request per tab instead of dozens of PUT chunks, and NEVER touches surviving rows.
 */
async function executeAtomicDeleteDimension(
  token: string,
  spreadsheetId: string,
  loaded: LoadedTabData,
  descendingRanges: RowDeleteRange[],
  survivingDataRowsCount: number
): Promise<number> {
  if (!loaded.meta || descendingRanges.length === 0) return 0;

  const totalDeletedRows = descendingRanges.reduce(
    (sum, r) => sum + Math.max(0, r.endIndex - r.startIndex),
    0
  );
  const postDeleteRowCount = Math.max(1, loaded.meta.rowCount - totalDeletedRows);
  const occupiedRowsAfterDelete = 1 + Math.max(0, survivingDataRowsCount);
  const emptyRowsBelowAfterDelete = postDeleteRowCount - occupiedRowsAfterDelete;
  const trailingRowsToAppend =
    emptyRowsBelowAfterDelete < 50
      ? Math.max(100, 200 - Math.max(0, emptyRowsBelowAfterDelete))
      : 0;

  let writeCalls = 0;
  for (let i = 0; i < descendingRanges.length; i += DELETE_DIMENSION_MAX_RANGES_PER_BATCH) {
    const slice = descendingRanges.slice(i, i + DELETE_DIMENSION_MAX_RANGES_PER_BATCH);
    const isLastBatch = i + DELETE_DIMENSION_MAX_RANGES_PER_BATCH >= descendingRanges.length;
    const requests: any[] = slice.map((r) => ({
      deleteDimension: {
        range: {
          sheetId: loaded.meta!.sheetId,
          dimension: 'ROWS',
          startIndex: r.startIndex,
          endIndex: r.endIndex
        }
      }
    }));

    if (isLastBatch && trailingRowsToAppend > 0) {
      requests.push({
        appendDimension: {
          sheetId: loaded.meta!.sheetId,
          dimension: 'ROWS',
          length: trailingRowsToAppend
        }
      });
    }

    if (writeCalls > 0) {
      await sleep(INTER_WRITE_DELAY_MS);
    }

    const res = await fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          requests,
          includeSpreadsheetInResponse: false
        })
      },
      40_000,
      3
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Gagal menghapus baris pada tab "${loaded.tabTitle}" (batch ${writeCalls + 1}) [${res.status}]: ${errText.slice(0, 260)}`
      );
    }
    writeCalls++;
  }

  return writeCalls;
}

/**
 * Fallback Strategy (extreme fragmentation > 500 disjoint ranges):
 * Prefix-skipped large-chunk `values:batchUpdate` (`<= 2500 rows` / `<= 1.5 MB` per write, `RAW`)
 * starting strictly at the first changed row (>= Row 2), followed by `:clear` on trailing rows.
 */
async function executePrefixSkippedChunkedRewrite(
  token: string,
  spreadsheetId: string,
  plan: EvaluatedTabPlan
): Promise<number> {
  const { loaded, survivingEntries } = plan;
  if (!loaded.exists) return 0;
  if (loaded.headerRow.length === 0 || isCompletelyEmptyRow(loaded.headerRow)) {
    throw new Error(`Pengaman aktif: Header Baris 1 pada tab "${loaded.tabTitle}" kosong. Compaction dibatalkan.`);
  }

  const previousTotalRowCount = loaded.rawRows.length;
  if (previousTotalRowCount <= 1) return 0;

  // Prefix-skip: find first surviving row whose position actually shifted
  let firstChangedIdx = 0;
  while (
    firstChangedIdx < survivingEntries.length &&
    survivingEntries[firstChangedIdx].originalRawIdx === firstChangedIdx + 1
  ) {
    firstChangedIdx++;
  }

  const quotedTab = quoteA1SheetTitle(loaded.tabTitle);
  const maxWidth = Math.max(
    loaded.maxWidthBefore,
    loaded.headerRow.length,
    survivingEntries.reduce((m, e) => Math.max(m, e.row.length), 0),
    1
  );
  const lastColLetter = colIndexToLetter(maxWidth - 1);

  let writeCalls = 0;
  let currentStartRow = firstChangedIdx + 2;
  let idx = firstChangedIdx;

  while (idx < survivingEntries.length) {
    const chunk: any[][] = [];
    let bytes = 64;
    while (idx < survivingEntries.length) {
      const rawRow = survivingEntries[idx].row;
      const normalized = new Array(maxWidth);
      for (let c = 0; c < maxWidth; c++) {
        const val = rawRow[c];
        normalized[c] = val === undefined || val === null ? '' : val;
      }
      const rowBytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8') + 2;
      if (
        chunk.length > 0 &&
        (chunk.length >= FALLBACK_CHUNK_MAX_ROWS || bytes + rowBytes > FALLBACK_CHUNK_MAX_BYTES)
      ) {
        break;
      }
      chunk.push(normalized);
      bytes += rowBytes;
      idx++;
    }

    if (writeCalls > 0) {
      await sleep(INTER_WRITE_DELAY_MS);
    }

    const endRow = currentStartRow + chunk.length - 1;
    const range = `${quotedTab}!A${currentStartRow}:${lastColLetter}${endRow}`;
    const putRes = await fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          valueInputOption: 'RAW',
          data: [
            {
              range,
              majorDimension: 'ROWS',
              values: chunk
            }
          ]
        })
      },
      40_000,
      3
    );

    if (!putRes.ok) {
      const errText = await putRes.text().catch(() => '');
      throw new Error(
        `Gagal menulis ulang data tab "${loaded.tabTitle}" (${range}) [${putRes.status}]: ${errText.slice(0, 260)}`
      );
    }
    writeCalls++;
    currentStartRow = endRow + 1;
  }

  // ONLY after all writes succeed, clear leftover trailing rows strictly at row >= 2
  const clearStartRow = survivingEntries.length + 2;
  if (previousTotalRowCount >= clearStartRow) {
    if (writeCalls > 0) {
      await sleep(INTER_WRITE_DELAY_MS);
    }
    const gridColLimit = Math.max(1, loaded.meta?.columnCount || maxWidth);
    const clearColIdx = Math.min(Math.max(maxWidth, gridColLimit), gridColLimit) - 1;
    const clearColLetter = colIndexToLetter(Math.max(0, clearColIdx));
    const clearRange = `${quotedTab}!A${clearStartRow}:${clearColLetter}${previousTotalRowCount}`;
    const clearRes = await fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${encodeURIComponent(clearRange)}:clear`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({})
      },
      30_000,
      3
    );
    if (!clearRes.ok) {
      const errText = await clearRes.text().catch(() => '');
      throw new Error(
        `Gagal membersihkan sisa baris akhir tab "${loaded.tabTitle}" (${clearRange}) [${clearRes.status}]: ${errText.slice(0, 240)}`
      );
    }
    writeCalls++;
  }

  return writeCalls;
}

async function applyTabCleanupPlanSafely(
  token: string,
  spreadsheetId: string,
  plan: EvaluatedTabPlan
): Promise<{
  writeRequestsUsed: number;
  strategy: 'NONE' | 'DELETE_DIMENSION' | 'CHUNKED_REWRITE';
  trimmedTrailingInSameBatch: boolean;
}> {
  const { loaded, rowIndicesToDelete, trailingTrimStartIndex, trailingTrimEndIndex, trailingTrimCount } = plan;
  if (!loaded.exists || rowIndicesToDelete.length === 0) {
    return { writeRequestsUsed: 0, strategy: 'NONE', trimmedTrailingInSameBatch: false };
  }
  if (loaded.headerRow.length === 0 || isCompletelyEmptyRow(loaded.headerRow)) {
    throw new Error(`Pengaman aktif: Header Baris 1 pada tab "${loaded.tabTitle}" kosong. Pembersihan dibatalkan.`);
  }

  const maxRowLimit = Math.min(loaded.rawRows.length, loaded.meta?.rowCount || loaded.rawRows.length);
  const descendingRanges = buildDescendingDeleteRanges(rowIndicesToDelete, maxRowLimit);
  if (descendingRanges.length === 0) {
    return { writeRequestsUsed: 0, strategy: 'NONE', trimmedTrailingInSameBatch: false };
  }

  // Primary Strategy: Atomic bottom-up deleteDimension (1 write request per <=250 contiguous ranges)
  if (loaded.meta && descendingRanges.length <= DELETE_DIMENSION_STRATEGY_MAX_RANGES) {
    const combinedRanges: RowDeleteRange[] = [];
    let trimmedTrailingInSameBatch = false;
    if (
      trailingTrimCount > 0 &&
      trailingTrimStartIndex !== null &&
      trailingTrimEndIndex !== null &&
      trailingTrimStartIndex >= loaded.rawRows.length &&
      trailingTrimEndIndex > trailingTrimStartIndex
    ) {
      // Highest indices first (bottom-to-top) so trailing trim never shifts rowIndicesToDelete
      combinedRanges.push({
        startIndex: trailingTrimStartIndex,
        endIndex: trailingTrimEndIndex
      });
      trimmedTrailingInSameBatch = true;
    }
    combinedRanges.push(...descendingRanges);

    const writes = await executeAtomicDeleteDimension(
      token,
      spreadsheetId,
      loaded,
      combinedRanges,
      plan.survivingEntries.length
    );
    return {
      writeRequestsUsed: writes,
      strategy: 'DELETE_DIMENSION',
      trimmedTrailingInSameBatch
    };
  }

  // Fallback Strategy: Prefix-skipped large-chunk RAW rewrite + tail clear (trailing trim runs in shared batch after)
  const writes = await executePrefixSkippedChunkedRewrite(token, spreadsheetId, plan);
  return { writeRequestsUsed: writes, strategy: 'CHUNKED_REWRITE', trimmedTrailingInSameBatch: false };
}

/**
 * Executes trailing empty grid row trims across multiple tabs in ONE single `spreadsheets:batchUpdate` API call.
 */
async function executeBatchedTrailingEmptyTrim(
  token: string,
  spreadsheetId: string,
  trimItems: Array<{
    sheetId: number;
    tabTitle: string;
    startIndex: number;
    endIndex: number;
  }>
): Promise<number> {
  if (trimItems.length === 0) return 0;

  const requests = trimItems.map((item) => ({
    deleteDimension: {
      range: {
        sheetId: item.sheetId,
        dimension: 'ROWS',
        startIndex: item.startIndex,
        endIndex: item.endIndex
      }
    }
  }));

  const res = await fetchWithRetry(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        requests,
        includeSpreadsheetInResponse: false
      })
    },
    40_000,
    3
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const tabNames = trimItems.map((t) => t.tabTitle).join(', ');
    throw new Error(
      `Gagal memangkas baris kosong di bawah tab (${tabNames}) [${res.status}]: ${errText.slice(0, 260)}`
    );
  }

  return 1;
}

async function acquireServerToken(): Promise<string> {
  const auth = await getServerAccessToken();
  if (!auth?.token) {
    throw new Error(auth?.error || 'Token autentikasi Google server tidak tersedia.');
  }
  return auth.token;
}

export async function previewOrphanCleanupOperation(
  rawOptions?: Partial<OrphanCleanupOptions> | null,
  explicitSpreadsheetId?: string
): Promise<OrphanCleanupPreviewResult> {
  const spreadsheetId = (explicitSpreadsheetId || readServerConfig().spreadsheetId || '').trim();
  if (!spreadsheetId) {
    throw new Error('Spreadsheet ID tidak tersedia di konfigurasi server.');
  }
  const options = normalizeOrphanCleanupOptions(rawOptions);
  const token = await acquireServerToken();
  const loadedMap = await loadOperationalTabsLive(token, spreadsheetId);
  const analysis = analyzeOperationalTabs(spreadsheetId, loadedMap, options);
  return buildPreviewFromAnalysis(analysis);
}

export async function executeOrphanCleanupOperation(
  actorEmail: string,
  rawOptions?: Partial<OrphanCleanupOptions> | null,
  explicitSpreadsheetId?: string
): Promise<OrphanCleanupExecuteResult> {
  const spreadsheetId = (explicitSpreadsheetId || readServerConfig().spreadsheetId || '').trim();
  if (!spreadsheetId) {
    throw new Error('Spreadsheet ID tidak tersedia di konfigurasi server.');
  }

  if (activeOrphanCleanupLocks.has(spreadsheetId)) {
    throw new Error(
      'Proses pembersihan orphan/baris kosong sedang berjalan pada spreadsheet ini. Mohon tunggu hingga selesai.'
    );
  }

  activeOrphanCleanupLocks.add(spreadsheetId);
  try {
    const options = normalizeOrphanCleanupOptions(rawOptions);
    const token = await acquireServerToken();

    // Fresh live re-scan right before execution (prevents acting on stale preview state)
    const loadedMap = await loadOperationalTabsLive(token, spreadsheetId);
    const analysis = analyzeOperationalTabs(spreadsheetId, loadedMap, options);

    const tabResults: OrphanCleanupExecuteTabResult[] = [];
    const deferredTrailingTrims: Array<{
      tabResultIdx: number;
      sheetId: number;
      tabTitle: string;
      startIndex: number;
      endIndex: number;
      rowsToTrim: number;
      colCount: number;
    }> = [];

    let totalOrphansRemoved = 0;
    let totalEmptyRowsRemoved = 0;
    let totalExactDuplicatesRemoved = 0;
    let totalTrailingEmptyRowsTrimmed = 0;
    let totalCellsFreed = 0;
    let totalWriteRequestsUsed = 0;
    let modifiedTabCount = 0;

    let laporanModified = false;
    let historyOrPengajuanModified = false;
    let kategoriModified = false;
    let anyDataRowModified = false;

    for (const plan of analysis.plans) {
      if (!plan.summary.willModify) {
        tabResults.push({
          key: plan.def.key,
          tabTitle: plan.loaded.tabTitle,
          modified: false,
          removedOrphans: 0,
          removedEmptyRows: 0,
          removedExactDuplicates: 0,
          trimmedTrailingEmptyRows: 0,
          freedCells: 0,
          remainingDataRows: plan.survivingEntries.length,
          writeRequestsUsed: 0,
          strategy: 'NONE'
        });
        continue;
      }

      if (plan.rowIndicesToDelete.length > 0 && totalWriteRequestsUsed > 0) {
        await sleep(INTER_WRITE_DELAY_MS);
      }

      const applied = await applyTabCleanupPlanSafely(token, spreadsheetId, plan);
      const colCount = plan.loaded.meta?.columnCount || 0;
      let trimmedInTab = 0;
      let freedInTab = 0;

      if (applied.trimmedTrailingInSameBatch) {
        trimmedInTab = plan.trailingTrimCount;
        freedInTab = trimmedInTab * colCount;
      } else if (plan.trailingTrimCount > 0 && plan.loaded.meta) {
        // Compute safe post-cleanup trim start index:
        // - If CHUNKED_REWRITE ran, occupied rows = 1 + survivingEntries.length and grid is still meta.rowCount.
        // - If NONE ran (trim-only tab), occupied rows = rawRows.length and grid is meta.rowCount.
        const occupiedRows =
          applied.strategy === 'CHUNKED_REWRITE'
            ? 1 + plan.survivingEntries.length
            : Math.max(1, plan.loaded.rawRows.length);
        const startIndex = occupiedRows + TRAILING_EMPTY_ROW_BUFFER;
        const endIndex = plan.loaded.meta.rowCount;
        if (endIndex > startIndex) {
          deferredTrailingTrims.push({
            tabResultIdx: tabResults.length,
            sheetId: plan.loaded.meta.sheetId,
            tabTitle: plan.loaded.tabTitle,
            startIndex,
            endIndex,
            rowsToTrim: endIndex - startIndex,
            colCount
          });
        }
      }

      const hadDataRowChanges = applied.strategy !== 'NONE';
      if (hadDataRowChanges) {
        anyDataRowModified = true;
        totalOrphansRemoved += plan.removedOrphanCount;
        totalEmptyRowsRemoved += plan.removedEmptyCount;
        totalExactDuplicatesRemoved += plan.removedExactDuplicateCount;
        totalWriteRequestsUsed += applied.writeRequestsUsed;

        if (plan.def.key === 'laporan') laporanModified = true;
        if (plan.def.key === 'itemReviewHistory' || plan.def.key === 'pengajuan') {
          historyOrPengajuanModified = true;
        }
        if (plan.def.key === 'kategoriLaporan') kategoriModified = true;
      }

      if (trimmedInTab > 0) {
        totalTrailingEmptyRowsTrimmed += trimmedInTab;
        totalCellsFreed += freedInTab;
      }

      tabResults.push({
        key: plan.def.key,
        tabTitle: plan.loaded.tabTitle,
        modified: hadDataRowChanges || trimmedInTab > 0,
        removedOrphans: hadDataRowChanges ? plan.removedOrphanCount : 0,
        removedEmptyRows: hadDataRowChanges ? plan.removedEmptyCount : 0,
        removedExactDuplicates: hadDataRowChanges ? plan.removedExactDuplicateCount : 0,
        trimmedTrailingEmptyRows: trimmedInTab,
        freedCells: freedInTab,
        remainingDataRows: plan.survivingEntries.length,
        writeRequestsUsed: applied.writeRequestsUsed,
        strategy: applied.strategy
      });
    }

    // Execute all trim-only and post-rewrite trailing empty row trims in 1 single batchUpdate call
    if (deferredTrailingTrims.length > 0) {
      if (totalWriteRequestsUsed > 0) {
        await sleep(INTER_WRITE_DELAY_MS);
      }
      const trimWrites = await executeBatchedTrailingEmptyTrim(
        token,
        spreadsheetId,
        deferredTrailingTrims
      );
      totalWriteRequestsUsed += trimWrites;

      for (const item of deferredTrailingTrims) {
        const entry = tabResults[item.tabResultIdx];
        if (!entry) continue;
        const freed = item.rowsToTrim * item.colCount;
        entry.modified = true;
        entry.trimmedTrailingEmptyRows = item.rowsToTrim;
        entry.freedCells = freed;
        if (entry.strategy === 'NONE') {
          entry.strategy = 'DELETE_DIMENSION';
        }
        if (entry.writeRequestsUsed === 0) {
          entry.writeRequestsUsed = 1;
        }
        totalTrailingEmptyRowsTrimmed += item.rowsToTrim;
        totalCellsFreed += freed;
      }
    }

    modifiedTabCount = tabResults.filter((t) => t.modified).length;

    // Invalidate relevant server RAM & Firestore caches immediately so all clients read fresh compacted data
    if (laporanModified) {
      invalidateUsageCache(spreadsheetId);
    }
    if (historyOrPengajuanModified) {
      invalidateHistoryCache(spreadsheetId);
    }
    if (kategoriModified) {
      invalidateKategoriRowsCache(spreadsheetId);
    }
    if (anyDataRowModified) {
      invalidateServerSyncCache(spreadsheetId);
    }

    return {
      success: true,
      spreadsheetId,
      executedAt: getJakartaTimestamp(),
      executedBy: (actorEmail || 'administrator').trim(),
      options,
      totalOrphansRemoved,
      totalEmptyRowsRemoved,
      totalExactDuplicatesRemoved,
      totalTrailingEmptyRowsTrimmed,
      totalCellsFreed,
      totalRowsRemoved:
        totalOrphansRemoved + totalEmptyRowsRemoved + totalExactDuplicatesRemoved,
      totalWriteRequestsUsed,
      modifiedTabCount,
      tabs: tabResults,
      warnings: analysis.warnings
    };
  } finally {
    activeOrphanCleanupLocks.delete(spreadsheetId);
  }
}
