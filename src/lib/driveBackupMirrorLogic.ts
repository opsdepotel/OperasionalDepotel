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

function normalizeTabKey(name: string): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Evaluates the Anti-Wipe & Anti-Mass-Shrink Safety Guard before overwriting the fixed
 * 1-on-1 Backup Spreadsheet.
 *
 * Blocks overwriting if:
 * 1. Any critical tab (Pengajuan, Laporan, Users, Activity, ItemReviewHistory) had data rows
 *    in Backup (> 1 row) but became empty / header-only in Master (<= 1 row).
 * 2. Any critical tab with >= 10 rows in Backup shrank by more than `maxAllowedShrinkRatio`
 *    (default 20%) in Master.
 * 3. Total rows across Master is empty/header-only (<= 1) while Backup has > 5 rows.
 */
export function evaluateMirrorSafetyGuard(
  masterRowCounts: Record<string, number>,
  backupRowCounts: Record<string, number>,
  options?: { maxAllowedShrinkRatio?: number; minRowsForShrinkCheck?: number }
): MirrorSafetyGuardResult {
  const maxShrink = options?.maxAllowedShrinkRatio ?? 0.2;
  const minRowsForShrink = options?.minRowsForShrinkCheck ?? 10;
  const violations: MirrorSafetyViolation[] = [];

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

    // Rule 1: Critical tab wiped or missing in Master
    if (backupCount > 1 && masterCount <= 1) {
      violations.push({
        tabName: backupTabName,
        masterRows: masterCount,
        backupRows: backupCount,
        dropPercent: 100,
        reason: `Tab "${backupTabName}" di Master kosong (${masterCount} baris), sedangkan Backup memiliki ${backupCount} baris.`,
      });
      continue;
    }

    // Rule 2: Critical tab shrank drastically (> 20%)
    if (backupCount >= minRowsForShrink) {
      const minSafeMasterRows = Math.floor(backupCount * (1 - maxShrink));
      if (masterCount < minSafeMasterRows) {
        const dropPercent = Math.round(((backupCount - masterCount) / backupCount) * 100);
        violations.push({
          tabName: backupTabName,
          masterRows: masterCount,
          backupRows: backupCount,
          dropPercent,
          reason: `Tab "${backupTabName}" di Master menyusut ${dropPercent}% (${backupCount} -> ${masterCount} baris, melebihi batas aman ${Math.round(maxShrink * 100)}%).`,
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
    summary: 'Safety Guard lolos: seluruh tab utama valid dan tidak mengalami penyusutan drastis.',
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
