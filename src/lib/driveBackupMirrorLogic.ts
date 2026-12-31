/**
 * Pure 1-on-1 Mirror Backup & Safety Guard Logic
 * Shared cleanly across server backup routes and automated unit tests.
 *
 * Design:
 * - Maintains ONE fixed mirror Google Sheet (`[BACKUP] <MasterName>`) paired 1-on-1
 *   with the Master Spreadsheet, and ONE backup Google Drive folder paired 1-on-1
 *   with the Master Photos folder.
 * - Preserves the fixed Backup Spreadsheet File ID so Google Sheets Version History
 *   retains daily snapshots automatically without cluttering the Drive folder.
 * - Enforces an Anti-Wipe / Anti-Mass-Shrink Safety Guard before overwriting mirror tabs.
 */

export const GOOGLE_SHEETS_MIME = 'application/vnd.google-apps.spreadsheet';
export const MIRROR_METADATA_PREFIX = 'DIOMS_MIRROR_META:';

const CRITICAL_TABS_NORMALIZED = new Set([
  'pengajuan',
  'laporan',
  'users',
  'activity',
  'itemreviewhistory',
]);

export interface DriveFileBasic {
  id: string;
  name: string;
  mimeType?: string;
  webViewLink?: string;
  modifiedTime?: string;
  description?: string;
}

export interface MirrorSafetyViolation {
  tabName: string;
  masterRows: number;
  backupRows: number;
  dropPercent: number;
  reason: string;
}

export interface MirrorSafetyGuardResult {
  safe: boolean;
  violations: MirrorSafetyViolation[];
  summary: string;
}

export interface PersistedMirrorBackupMeta {
  version: 1;
  timestamp: string;
  wibDate: string;
  mode: 'SCHEDULED' | 'MANUAL';
  status: 'SUCCESS' | 'PARTIAL' | 'SAFETY_BLOCKED';
  copiedPhotos: number;
  alreadyPresentPhotos: number;
  failedPhotos: number;
  remainingPhotos: number;
  syncedTabs: number;
  replacedLinks: number;
  safetySummary?: string;
}

/**
 * Strictly validates Google Drive / Spreadsheet File IDs to prevent query injection.
 */
export function isValidGoogleDriveId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  return /^[a-zA-Z0-9_-]{10,120}$/.test(trimmed);
}

/**
 * Deterministic fixed title for the single 1-on-1 mirror backup spreadsheet.
 */
export function getMirrorBackupSpreadsheetTitle(masterName: string): string {
  const clean = String(masterName || 'Operasional Perusahaan DB')
    .replace(/^\[BACKUP\]\s*/i, '')
    .trim();
  return `[BACKUP] ${clean || 'Operasional Perusahaan DB'}`;
}

/**
 * Escapes and quotes a Google Sheets tab title for A1 notation (`'Tab''s Name'`).
 */
export function quoteSheetTabName(title: string): string {
  const safe = String(title || '').replace(/'/g, "''");
  return `'${safe}'`;
}

/**
 * Formats a Date into `YYYY-MM-DD` strictly in Asia/Jakarta (WIB, UTC+7).
 */
export function formatWibDateKey(date: Date = new Date()): string {
  const wibMs = date.getTime() + 7 * 60 * 60 * 1000;
  const wib = new Date(wibMs);
  const y = wib.getUTCFullYear();
  const m = String(wib.getUTCMonth() + 1).padStart(2, '0');
  const d = String(wib.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Finds the fixed 1-on-1 mirror spreadsheet from a list of files in the backup folder.
 * Prefers an explicitly configured Backup Spreadsheet ID if present, otherwise matches
 * the exact fixed mirror title `[BACKUP] <MasterName>`.
 */
export function findFixedMirrorSpreadsheet(
  backupFolderFiles: DriveFileBasic[],
  masterName: string,
  configuredBackupSpreadsheetId?: string
): DriveFileBasic | null {
  const spreadsheets = (backupFolderFiles || []).filter(
    (f) => f && f.id && (!f.mimeType || f.mimeType === GOOGLE_SHEETS_MIME)
  );

  if (configuredBackupSpreadsheetId && isValidGoogleDriveId(configuredBackupSpreadsheetId)) {
    const byId = spreadsheets.find((f) => f.id === configuredBackupSpreadsheetId.trim());
    if (byId) return byId;
  }

  const expectedTitle = getMirrorBackupSpreadsheetTitle(masterName).toLowerCase();
  const exactMatches = spreadsheets.filter(
    (f) => String(f.name || '').trim().toLowerCase() === expectedTitle
  );
  if (exactMatches.length === 0) return null;

  // If duplicate exact titles somehow exist, consistently pick the most recently modified
  exactMatches.sort((a, b) =>
    String(b.modifiedTime || '').localeCompare(String(a.modifiedTime || ''))
  );
  return exactMatches[0];
}

/**
 * Builds an O(1) lookup map from Master Drive Photo File ID -> Backup Drive Photo File ID
 * by matching filenames across the source and backup folders.
 */
export function buildPhotoIdReplacementMap(
  sourceFiles: Array<{ id: string; name: string }>,
  backupFilesByName: Map<string, string>
): Map<string, string> {
  const idMap = new Map<string, string>();
  for (const sf of sourceFiles || []) {
    if (!sf?.id || !sf?.name) continue;
    const backupId = backupFilesByName.get(sf.name);
    if (backupId && backupId !== sf.id) {
      idMap.set(sf.id, backupId);
    }
  }
  return idMap;
}

const DRIVE_ID_TOKEN_REGEX = /[a-zA-Z0-9_-]{20,60}/g;

/**
 * Rewrites all Master Google Drive File IDs (both bare FileId columns and URLs)
 * to their corresponding Backup Google Drive File IDs directly in memory (0 extra Sheets API calls).
 */
export function rewriteSheetRowsPhotoLinks(
  rows: any[][],
  idMap: Map<string, string>
): { rows: any[][]; replacementsCount: number } {
  if (!Array.isArray(rows) || rows.length === 0 || idMap.size === 0) {
    return { rows: Array.isArray(rows) ? rows : [], replacementsCount: 0 };
  }

  let replacementsCount = 0;
  const rewritten = rows.map((row) => {
    if (!Array.isArray(row)) return [];
    return row.map((cell) => {
      if (typeof cell !== 'string' || cell.length < 20) return cell;

      // Fast path: exact bare FileId cell
      const trimmed = cell.trim();
      const directHit = idMap.get(trimmed);
      if (directHit) {
        replacementsCount++;
        return directHit;
      }

      // General path: replace embedded FileId tokens inside URLs or composite fields
      let cellChanged = false;
      const nextCell = cell.replace(DRIVE_ID_TOKEN_REGEX, (token) => {
        const mapped = idMap.get(token);
        if (mapped) {
          cellChanged = true;
          replacementsCount++;
          return mapped;
        }
        return token;
      });
      return cellChanged ? nextCell : cell;
    });
  });

  return { rows: rewritten, replacementsCount };
}

const PHOTO_HEADER_HINT_REGEX = /bukti|fileid|file_id|foto|photo|url|link|drive|nota|gambar/i;
const APP_UID_PREFIX_REGEX = /^(?:OP-|OPT-|ACT-|HIST-|BBMDS|BBM_|TFDS|DEV-|LOG-|KAT-)/i;

function isLikelyGoogleDriveFileId(token: string): boolean {
  if (!token || token.length < 24 || token.length > 60) return false;
  if (APP_UID_PREFIX_REGEX.test(token)) return false;
  return /^[a-zA-Z0-9_-]{24,60}$/.test(token);
}

/**
 * Computes an RFC3339 ISO cutoff timestamp for incremental Google Drive `modifiedTime`
 * listing by subtracting a safety overlap buffer (default 48 hours) from the last
 * successful backup timestamp to guard against clock skew and Drive index lag.
 */
export function computeIncrementalBackupCutoffIso(
  lastBackupTimestamp?: string | null,
  safetyBufferHours = 48
): string | null {
  if (!lastBackupTimestamp || typeof lastBackupTimestamp !== 'string') return null;
  const parsedMs = Date.parse(lastBackupTimestamp);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) return null;
  const safeHours = Math.max(1, Math.min(24 * 30, Number(safetyBufferHours) || 48));
  const cutoffMs = Math.max(0, parsedMs - safeHours * 60 * 60 * 1000);
  return new Date(cutoffMs).toISOString();
}

/**
 * Extracts verified historical Master Photo File ID -> Backup Photo File ID mappings
 * directly from the already-fetched Master and existing Mirror Spreadsheet tabs (0 Drive API calls).
 * Strictly inspects only photo/file/link columns matched by unique primary key (column A),
 * and skips any Master ID present in `excludeMasterIds` (e.g. recently modified photos handled
 * authoritatively by the incremental Drive listing).
 */
export function extractHistoricalPhotoIdMap(
  masterRowsByTab: Map<string, any[][]>,
  backupRowsByTab: Map<string, any[][]>,
  excludeMasterIds?: Set<string>
): Map<string, string> {
  const historicalMap = new Map<string, string>();
  const backupByNormTab = new Map<string, any[][]>();
  for (const [bTabTitle, bRows] of backupRowsByTab.entries()) {
    const norm = normalizeTabKey(bTabTitle);
    if (norm && !backupByNormTab.has(norm)) {
      backupByNormTab.set(norm, bRows);
    }
  }

  for (const [tabTitle, masterRows] of masterRowsByTab.entries()) {
    const backupRows =
      backupRowsByTab.get(tabTitle) || backupByNormTab.get(normalizeTabKey(tabTitle));
    if (!Array.isArray(masterRows) || masterRows.length < 2) continue;
    if (!Array.isArray(backupRows) || backupRows.length < 2) continue;

    const masterHeader = Array.isArray(masterRows[0]) ? masterRows[0] : [];
    const backupHeader = Array.isArray(backupRows[0]) ? backupRows[0] : [];

    // Identify photo/link columns that match by header name across Master and Backup
    const photoColumnPairs: Array<{ masterCol: number; backupCol: number }> = [];
    for (let mc = 0; mc < masterHeader.length; mc++) {
      const mName = String(masterHeader[mc] ?? '').trim();
      if (!mName || !PHOTO_HEADER_HINT_REGEX.test(mName)) continue;
      const mNorm = mName.toLowerCase();
      let bc = mc;
      if (String(backupHeader[bc] ?? '').trim().toLowerCase() !== mNorm) {
        bc = backupHeader.findIndex((h) => String(h ?? '').trim().toLowerCase() === mNorm);
      }
      if (bc >= 0) {
        photoColumnPairs.push({ masterCol: mc, backupCol: bc });
      }
    }
    if (photoColumnPairs.length === 0) continue;

    // Index Backup rows strictly by unique column-0 primary key (ignore duplicate/empty keys)
    const backupByKey = new Map<string, any[] | null>();
    for (let r = 1; r < backupRows.length; r++) {
      const row = backupRows[r];
      if (!Array.isArray(row)) continue;
      const key = String(row[0] ?? '').trim();
      if (!key) continue;
      if (backupByKey.has(key)) {
        backupByKey.set(key, null); // Mark ambiguous duplicate key
      } else {
        backupByKey.set(key, row);
      }
    }

    for (let r = 1; r < masterRows.length; r++) {
      const mRow = masterRows[r];
      if (!Array.isArray(mRow)) continue;
      const key = String(mRow[0] ?? '').trim();
      if (!key) continue;
      const bRow = backupByKey.get(key);
      if (!bRow) continue;

      for (const { masterCol, backupCol } of photoColumnPairs) {
        const mVal = mRow[masterCol];
        const bVal = bRow[backupCol];
        if (typeof mVal !== 'string' || typeof bVal !== 'string') continue;
        const mTrim = mVal.trim();
        const bTrim = bVal.trim();
        if (mTrim.length < 24 || bTrim.length < 24 || mTrim === bTrim) continue;

        // Fast path: bare Google Drive File ID cell
        if (isLikelyGoogleDriveFileId(mTrim) && isLikelyGoogleDriveFileId(bTrim)) {
          if (!excludeMasterIds?.has(mTrim) && !historicalMap.has(mTrim)) {
            historicalMap.set(mTrim, bTrim);
          }
          continue;
        }

        // URL / composite cell path: extract tokens and verify identical surrounding template
        const mTokens = (mTrim.match(DRIVE_ID_TOKEN_REGEX) || []).filter(isLikelyGoogleDriveFileId);
        const bTokens = (bTrim.match(DRIVE_ID_TOKEN_REGEX) || []).filter(isLikelyGoogleDriveFileId);
        if (mTokens.length === 0 || mTokens.length !== bTokens.length) continue;

        let mTemplate = mTrim;
        let bTemplate = bTrim;
        for (let i = 0; i < mTokens.length; i++) {
          mTemplate = mTemplate.replace(mTokens[i], `__ID_${i}__`);
          bTemplate = bTemplate.replace(bTokens[i], `__ID_${i}__`);
        }
        if (mTemplate !== bTemplate) continue;

        for (let i = 0; i < mTokens.length; i++) {
          const mTok = mTokens[i];
          const bTok = bTokens[i];
          if (mTok !== bTok && !excludeMasterIds?.has(mTok) && !historicalMap.has(mTok)) {
            historicalMap.set(mTok, bTok);
          }
        }
      }
    }
  }

  return historicalMap;
}

/**
 * Extracts all likely Master Google Drive photo File IDs from photo/link columns across tabs.
 */
export function extractPhotoFileIdsFromSheetRows(
  rowsByTab: Map<string, any[][]>
): Set<string> {
  const foundIds = new Set<string>();
  for (const rows of rowsByTab.values()) {
    if (!Array.isArray(rows) || rows.length < 2) continue;
    const header = Array.isArray(rows[0]) ? rows[0] : [];
    const photoCols: number[] = [];
    for (let c = 0; c < header.length; c++) {
      const hName = String(header[c] ?? '').trim();
      if (hName && PHOTO_HEADER_HINT_REGEX.test(hName)) {
        photoCols.push(c);
      }
    }
    if (photoCols.length === 0) continue;

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!Array.isArray(row)) continue;
      for (const c of photoCols) {
        const val = row[c];
        if (typeof val !== 'string') continue;
        const trimmed = val.trim();
        if (trimmed.length < 24) continue;
        if (isLikelyGoogleDriveFileId(trimmed)) {
          foundIds.add(trimmed);
          continue;
        }
        const tokens = (trimmed.match(DRIVE_ID_TOKEN_REGEX) || []).filter(isLikelyGoogleDriveFileId);
        for (const tok of tokens) {
          foundIds.add(tok);
        }
      }
    }
  }
  return foundIds;
}

/**
 * Returns unique source photo File IDs from an Archive spreadsheet that are not yet resolved
 * in `resolvedPhotoIdMap` (so only genuinely missing IDs ever trigger a lightweight Drive lookup).
 */
export function collectUnresolvedArchivePhotoIds(
  archiveRowsByTab: Map<string, any[][]>,
  resolvedPhotoIdMap: Map<string, string>
): string[] {
  const allSrcIds = extractPhotoFileIdsFromSheetRows(archiveRowsByTab);
  const unresolved: string[] = [];
  for (const id of allSrcIds) {
    if (!resolvedPhotoIdMap.has(id)) {
      unresolved.push(id);
    }
  }
  return unresolved;
}

const BACKUP_SOURCE_PHOTO_DESC_REGEX = /dari\s+berkas\s+([a-zA-Z0-9_-]{20,60})/i;

/**
 * Extracts the original Master Google Drive File ID recorded in a Backup photo's Drive `description`
 * (`Salinan cadangan [media] dari berkas <masterId>`).
 */
export function parseSourcePhotoIdFromBackupDescription(description?: string | null): string | null {
  if (!description || typeof description !== 'string') return null;
  const match = description.match(BACKUP_SOURCE_PHOTO_DESC_REGEX);
  const candidate = match?.[1]?.trim() || '';
  return isLikelyGoogleDriveFileId(candidate) ? candidate : null;
}

function normalizeTabKey(name: string): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export interface ArchiveMetaBackupTarget {
  archiveSpreadsheetId: string;
  archiveFileName: string;
  type: 'FINANCIAL' | 'NON_FINANCIAL';
}

const ARCHIVABLE_CRITICAL_TABS_NORMALIZED = new Set([
  'pengajuan',
  'laporan',
  'activity',
  'itemreviewhistory',
]);

/**
 * Extracts unique, valid completed Archive Spreadsheets from Master `ArchiveMeta` rows
 * so Backup Database can automatically mirror every archive file into the Backup Folder.
 */
export function extractArchiveTargetsFromMetaRows(rows?: any[][]): ArchiveMetaBackupTarget[] {
  if (!Array.isArray(rows) || rows.length < 2) return [];
  const header = Array.isArray(rows[0]) ? rows[0].map((h) => normalizeTabKey(String(h ?? ''))) : [];
  const colIdx = (keys: string[], fallback: number): number => {
    for (const k of keys) {
      const i = header.indexOf(k);
      if (i >= 0) return i;
    }
    return fallback;
  };

  const typeCol = colIdx(['type'], 1);
  const idCol = colIdx(['archivespreadsheetid'], 6);
  const nameCol = colIdx(['archivefilename'], 7);
  const statusCol = colIdx(['status'], 18);

  const byId = new Map<string, ArchiveMetaBackupTarget>();
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    const status = String(row[statusCol] ?? 'COMPLETED').trim().toUpperCase();
    if (status && status !== 'COMPLETED') continue;

    const archiveSpreadsheetId = String(row[idCol] ?? '').trim();
    if (!isValidGoogleDriveId(archiveSpreadsheetId)) continue;

    const rawType = String(row[typeCol] ?? '').trim().toUpperCase();
    const type: 'FINANCIAL' | 'NON_FINANCIAL' =
      rawType === 'NON_FINANCIAL' ? 'NON_FINANCIAL' : 'FINANCIAL';
    const archiveFileName =
      String(row[nameCol] ?? '').trim() ||
      (type === 'FINANCIAL' ? 'DIOMS_ARSIP_FINANSIAL' : 'DIOMS_ARSIP_NON_FINANSIAL');

    if (!byId.has(archiveSpreadsheetId)) {
      byId.set(archiveSpreadsheetId, {
        archiveSpreadsheetId,
        archiveFileName,
        type,
      });
    }
  }
  return Array.from(byId.values());
}

function sumArchivedRowsByNormalizedTab(rows?: any[][]): Record<string, number> {
  const totals: Record<string, number> = {};
  if (!Array.isArray(rows) || rows.length < 2) return totals;
  const header = Array.isArray(rows[0]) ? rows[0].map((h) => normalizeTabKey(String(h ?? ''))) : [];
  const colIdx = (keys: string[], fallback: number): number => {
    for (const k of keys) {
      const i = header.indexOf(k);
      if (i >= 0) return i;
    }
    return fallback;
  };

  const idCol = colIdx(['archivespreadsheetid'], 6);
  const countsCol = colIdx(['rowcountsjson'], 9);
  const statusCol = colIdx(['status'], 18);

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    const status = String(row[statusCol] ?? 'COMPLETED').trim().toUpperCase();
    if (status && status !== 'COMPLETED') continue;
    const archiveId = String(row[idCol] ?? '').trim();
    if (!isValidGoogleDriveId(archiveId)) continue;

    const rawJson = String(row[countsCol] ?? '').trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') {
        for (const [tabName, countVal] of Object.entries(parsed)) {
          const norm = normalizeTabKey(tabName);
          if (!ARCHIVABLE_CRITICAL_TABS_NORMALIZED.has(norm)) continue;
          const n = Math.max(0, Math.floor(Number(countVal) || 0));
          if (n > 0) {
            totals[norm] = (totals[norm] || 0) + n;
          }
        }
      }
    } catch {
      // Ignore malformed JSON rows
    }
  }
  return totals;
}

/**
 * Computes verified per-tab row shrinkage allowance caused strictly by NEW completed
 * archive batches recorded in Master `ArchiveMeta` since the previous Backup Mirror run.
 * Never grants allowance to `Users`.
 */
export function computeArchivedRowAllowanceByTab(
  masterArchiveMetaRows?: any[][],
  backupArchiveMetaRows?: any[][]
): Record<string, number> {
  const masterSums = sumArchivedRowsByNormalizedTab(masterArchiveMetaRows);
  const backupSums = sumArchivedRowsByNormalizedTab(backupArchiveMetaRows);
  const allowance: Record<string, number> = {};
  for (const norm of ARCHIVABLE_CRITICAL_TABS_NORMALIZED) {
    const delta = Math.max(0, (masterSums[norm] || 0) - (backupSums[norm] || 0));
    if (delta > 0) {
      allowance[norm] = delta;
    }
  }
  return allowance;
}

/**
 * Evaluates the Anti-Wipe & Anti-Mass-Shrink Safety Guard before overwriting the fixed
 * 1-on-1 Backup Spreadsheet.
 *
 * Blocks overwriting if:
 * 1. Any critical tab (Pengajuan, Laporan, Users, Activity, ItemReviewHistory) had data rows
 *    in Backup (> 1 row) but became empty / header-only in Master (<= 1 row) without verified archive allowance.
 * 2. Any critical tab with >= 10 rows in Backup shrank by more than `maxAllowedShrinkRatio`
 *    (default 20%) in Master beyond verified archived rows recorded in `ArchiveMeta`.
 * 3. Total rows across Master is empty/header-only (<= 1) while Backup has > 5 rows.
 */
export function evaluateMirrorSafetyGuard(
  masterRowCounts: Record<string, number>,
  backupRowCounts: Record<string, number>,
  options?: {
    maxAllowedShrinkRatio?: number;
    minRowsForShrinkCheck?: number;
    archivedRowAllowanceByTab?: Record<string, number>;
  }
): MirrorSafetyGuardResult {
  const maxShrink = options?.maxAllowedShrinkRatio ?? 0.2;
  const minRowsForShrink = options?.minRowsForShrinkCheck ?? 10;
  const archivedAllowanceMap = options?.archivedRowAllowanceByTab || {};
  const violations: MirrorSafetyViolation[] = [];
  let usedArchiveAllowance = false;

  const masterByNorm = new Map<string, { name: string; count: number }>();
  let totalMasterRows = 0;
  for (const [name, count] of Object.entries(masterRowCounts || {})) {
    const safeCount = Math.max(0, Math.floor(Number(count) || 0));
    totalMasterRows += safeCount;
    masterByNorm.set(normalizeTabKey(name), { name, count: safeCount });
  }

  let totalBackupRows = 0;
  for (const [backupTabName, rawBackupCount] of Object.entries(backupRowCounts || {})) {
    const backupCount = Math.max(0, Math.floor(Number(rawBackupCount) || 0));
    totalBackupRows += backupCount;

    const norm = normalizeTabKey(backupTabName);
    if (!CRITICAL_TABS_NORMALIZED.has(norm)) continue;

    const masterEntry = masterByNorm.get(norm);
    const masterCount = masterEntry ? masterEntry.count : 0;
    const archivedAllowance = ARCHIVABLE_CRITICAL_TABS_NORMALIZED.has(norm)
      ? Math.max(0, Math.floor(Number(archivedAllowanceMap[norm]) || 0))
      : 0;
    const effectiveMasterCount = masterCount + archivedAllowance;
    if (archivedAllowance > 0 && masterCount < backupCount) {
      usedArchiveAllowance = true;
    }

    // Rule 1: Critical tab wiped or missing in Master (unless header remains and all rows moved to verified archive)
    const isHeaderPreservedAndArchived = masterCount === 1 && archivedAllowance > 0 && effectiveMasterCount >= Math.floor(backupCount * (1 - maxShrink));
    if (backupCount > 1 && masterCount <= 1 && !isHeaderPreservedAndArchived) {
      violations.push({
        tabName: backupTabName,
        masterRows: masterCount,
        backupRows: backupCount,
        dropPercent: 100,
        reason: `Tab "${backupTabName}" di Master kosong (${masterCount} baris), sedangkan Backup memiliki ${backupCount} baris.`,
      });
      continue;
    }

    // Rule 2: Critical tab shrank drastically (> 20%) beyond verified archived rows
    if (backupCount >= minRowsForShrink) {
      const minSafeMasterRows = Math.floor(backupCount * (1 - maxShrink));
      if (effectiveMasterCount < minSafeMasterRows) {
        const dropPercent = Math.round(((backupCount - effectiveMasterCount) / backupCount) * 100);
        violations.push({
          tabName: backupTabName,
          masterRows: masterCount,
          backupRows: backupCount,
          dropPercent,
          reason: `Tab "${backupTabName}" di Master menyusut ${dropPercent}% (${backupCount} -> ${masterCount} baris${archivedAllowance > 0 ? ` + ${archivedAllowance} baris arsip` : ''}, melebihi batas aman ${Math.round(maxShrink * 100)}%).`,
        });
      }
    }
  }

  // Rule 3: Entire Master workbook appears wiped while Backup holds real data
  if (violations.length === 0 && totalBackupRows > 5 && totalMasterRows <= 1) {
    violations.push({
      tabName: 'SELURUH TAB',
      masterRows: totalMasterRows,
      backupRows: totalBackupRows,
      dropPercent: 100,
      reason: `Seluruh Spreadsheet Master tampak kosong (${totalMasterRows} baris) dibanding Backup (${totalBackupRows} baris).`,
    });
  }

  if (violations.length > 0) {
    return {
      safe: false,
      violations,
      summary: `Safety Guard aktif: penimpaan Spreadsheet Backup dibatalkan karena ${violations.map((v) => v.reason).join(' ')}`,
    };
  }

  return {
    safe: true,
    violations: [],
    summary: usedArchiveAllowance
      ? 'Safety Guard lolos: penyusutan baris tervalidasi sesuai data pengarsipan pada ArchiveMeta.'
      : 'Safety Guard lolos: seluruh tab utama valid dan tidak mengalami penyusutan drastis.',
  };
}

/**
 * Serializes compact backup metadata into the fixed Backup Spreadsheet's Drive `description`
 * field so status persists across Cloud Run scale-to-zero restarts with 0 extra sheets/files.
 */
export function serializeMirrorMetadataToDescription(meta: PersistedMirrorBackupMeta): string {
  const compact: PersistedMirrorBackupMeta = {
    version: 1,
    timestamp: String(meta.timestamp || new Date().toISOString()),
    wibDate: String(meta.wibDate || formatWibDateKey()),
    mode: meta.mode === 'SCHEDULED' ? 'SCHEDULED' : 'MANUAL',
    status:
      meta.status === 'SAFETY_BLOCKED'
        ? 'SAFETY_BLOCKED'
        : meta.status === 'PARTIAL'
          ? 'PARTIAL'
          : 'SUCCESS',
    copiedPhotos: Math.max(0, Math.round(Number(meta.copiedPhotos) || 0)),
    alreadyPresentPhotos: Math.max(0, Math.round(Number(meta.alreadyPresentPhotos) || 0)),
    failedPhotos: Math.max(0, Math.round(Number(meta.failedPhotos) || 0)),
    remainingPhotos: Math.max(0, Math.round(Number(meta.remainingPhotos) || 0)),
    syncedTabs: Math.max(0, Math.round(Number(meta.syncedTabs) || 0)),
    replacedLinks: Math.max(0, Math.round(Number(meta.replacedLinks) || 0)),
    ...(meta.safetySummary ? { safetySummary: String(meta.safetySummary).slice(0, 260) } : {}),
  };
  return `${MIRROR_METADATA_PREFIX}${JSON.stringify(compact)}`;
}

/**
 * Parses persisted mirror backup metadata from the Backup Spreadsheet's Drive `description`.
 */
export function parseMirrorMetadataFromDescription(
  description?: string | null
): PersistedMirrorBackupMeta | null {
  if (!description || typeof description !== 'string') return null;
  const idx = description.indexOf(MIRROR_METADATA_PREFIX);
  if (idx === -1) return null;
  const jsonPart = description.slice(idx + MIRROR_METADATA_PREFIX.length).trim();
  if (!jsonPart.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(jsonPart);
    if (!parsed || typeof parsed !== 'object' || !parsed.timestamp) return null;
    return {
      version: 1,
      timestamp: String(parsed.timestamp),
      wibDate: String(parsed.wibDate || ''),
      mode: parsed.mode === 'SCHEDULED' ? 'SCHEDULED' : 'MANUAL',
      status:
        parsed.status === 'SAFETY_BLOCKED'
          ? 'SAFETY_BLOCKED'
          : parsed.status === 'PARTIAL'
            ? 'PARTIAL'
            : 'SUCCESS',
      copiedPhotos: Math.max(0, Math.round(Number(parsed.copiedPhotos) || 0)),
      alreadyPresentPhotos: Math.max(0, Math.round(Number(parsed.alreadyPresentPhotos) || 0)),
      failedPhotos: Math.max(0, Math.round(Number(parsed.failedPhotos) || 0)),
      remainingPhotos: Math.max(0, Math.round(Number(parsed.remainingPhotos) || 0)),
      syncedTabs: Math.max(0, Math.round(Number(parsed.syncedTabs) || 0)),
      replacedLinks: Math.max(0, Math.round(Number(parsed.replacedLinks) || 0)),
      ...(parsed.safetySummary ? { safetySummary: String(parsed.safetySummary) } : {}),
    };
  } catch {
    return null;
  }
}
