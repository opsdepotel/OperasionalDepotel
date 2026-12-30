import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import { requireFirebaseAuth, resolveUserRole } from './authMiddleware.js';
import { UsageReportItem, ItemStatus, Role } from '../types.js';
import {
  deleteSharedServerCache,
  getSharedServerCache,
  scheduleThrottledSharedServerCache,
  setSharedServerCache
} from './firestoreServerCache.js';

export const usageRouter = express.Router();

interface CachedUsageData {
  all: UsageReportItem[];
  byUid: Map<string, UsageReportItem[]>;
  byId: Map<string, UsageReportItem>;
  timestamp: number;
  spreadsheetId: string;
}

interface SerializedUsageSnapshot {
  all: UsageReportItem[];
  rowNumberByIdPairs?: Array<[string, number]>;
}

let cache: CachedUsageData | null = null;
let lastUsageSpreadsheetId = '';
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes TTL (aligned with KategoriLaporan & History caches; invalidated immediately on mutations)
const SHARED_LAPORAN_HEADER_INDICES_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours shared header index cache
const FORCE_REFRESH_COOLDOWN_MS = 10 * 1000; // 10 seconds cooldown to protect Google Sheets quota & Vercel CPU
const inFlightUsageFetches = new Map<string, Promise<CachedUsageData>>();

// Shared server-side Laporan row-number (1-based) & header column-index caches (OPTIMASI-3: AI-DIRECT-WRITE)
const LAPORAN_ROW_INDEX_TTL_MS = 10 * 60 * 1000;
const LAPORAN_HEADER_INDICES_TTL_MS = 30 * 60 * 1000;
const MAX_USAGE_PATCH_ITEMS = 500;
const laporanRowNumberCache = new Map<string, { byItemId: Map<string, number>; cachedAt: number }>();
const laporanHeaderIndicesCache = new Map<
  string,
  { bbmColIdx: number; noTransColIdx: number; cachedAt: number }
>();
const LAPORAN_HEADERS_TMP_FILE = path.join(os.tmpdir(), 'dioms_laporan_headers_v2.json');
const LEGACY_LAPORAN_HEADERS_TMP_FILE = path.join(os.tmpdir(), 'dioms_laporan_headers_v1.json');

// Core Laporan columns A..M (indices 0..12: ItemUID..Timestamp) must NEVER be written as AI verification columns.
export const MIN_VALID_LAPORAN_AI_COL_IDX = 13;

export function isSafeLaporanAiHeaderIndices(bbmColIdx: number, noTransColIdx: number): boolean {
  return (
    Number.isInteger(bbmColIdx) &&
    Number.isInteger(noTransColIdx) &&
    bbmColIdx >= MIN_VALID_LAPORAN_AI_COL_IDX &&
    noTransColIdx >= MIN_VALID_LAPORAN_AI_COL_IDX &&
    bbmColIdx !== noTransColIdx
  );
}

function getUsageSharedCacheKey(spreadsheetId?: string): string {
  const sid = (spreadsheetId || lastUsageSpreadsheetId || readServerConfig().spreadsheetId || 'default').trim();
  return `usage_snapshot_${sid}`;
}

function getLaporanHeaderSharedCacheKey(spreadsheetId?: string): string {
  const sid = (spreadsheetId || lastUsageSpreadsheetId || readServerConfig().spreadsheetId || 'default').trim();
  return `laporan_hdr_idx_v2_${sid}`;
}

function getLegacyLaporanHeaderSharedCacheKey(spreadsheetId?: string): string {
  const sid = (spreadsheetId || lastUsageSpreadsheetId || readServerConfig().spreadsheetId || 'default').trim();
  return `laporan_hdr_idx_${sid}`;
}

function hydrateUsageFromSnapshot(
  spreadsheetId: string,
  snapshot: SerializedUsageSnapshot,
  timestamp: number
): CachedUsageData {
  const items = Array.isArray(snapshot.all) ? snapshot.all : [];
  const byUid = new Map<string, UsageReportItem[]>();
  const byId = new Map<string, UsageReportItem>();
  for (const item of items) {
    if (!item || !item.id || !item.requestId) continue;
    const idUpper = item.id.trim().toUpperCase();
    const uidUpper = item.requestId.trim().toUpperCase();
    byId.set(idUpper, item);
    const list = byUid.get(uidUpper) || [];
    list.push(item);
    byUid.set(uidUpper, list);
  }
  if (Array.isArray(snapshot.rowNumberByIdPairs) && snapshot.rowNumberByIdPairs.length > 0) {
    const byItemId = new Map<string, number>();
    for (const pair of snapshot.rowNumberByIdPairs) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'number' && pair[1] >= 2) {
        byItemId.set(pair[0], pair[1]);
      }
    }
    if (byItemId.size > 0) {
      laporanRowNumberCache.set(spreadsheetId, { byItemId, cachedAt: timestamp });
    }
  }
  return {
    all: items,
    byUid,
    byId,
    timestamp,
    spreadsheetId
  };
}

function buildUsageSnapshot(data: CachedUsageData): SerializedUsageSnapshot {
  const rowEntry = laporanRowNumberCache.get(data.spreadsheetId);
  const rowNumberByIdPairs =
    rowEntry && rowEntry.byItemId.size > 0 ? Array.from(rowEntry.byItemId.entries()) : undefined;
  return {
    all: data.all,
    rowNumberByIdPairs
  };
}

function persistUsageSnapshotToSharedCache(
  data: CachedUsageData,
  options?: { immediate?: boolean }
): void {
  const cacheKey = getUsageSharedCacheKey(data.spreadsheetId);
  if (options?.immediate) {
    void setSharedServerCache(cacheKey, buildUsageSnapshot(data), CACHE_TTL_MS);
    return;
  }
  scheduleThrottledSharedServerCache(
    cacheKey,
    () => (cache && cache.spreadsheetId === data.spreadsheetId ? buildUsageSnapshot(cache) : null),
    CACHE_TTL_MS,
    10_000
  );
}

function loadLaporanHeadersFromTmp(
  spreadsheetId: string
): { bbmColIdx: number; noTransColIdx: number; cachedAt: number } | null {
  try {
    if (!fs.existsSync(LAPORAN_HEADERS_TMP_FILE)) return null;
    const raw = fs.readFileSync(LAPORAN_HEADERS_TMP_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const entry = parsed[spreadsheetId];
    if (
      entry &&
      typeof entry.bbmColIdx === 'number' &&
      typeof entry.noTransColIdx === 'number' &&
      typeof entry.cachedAt === 'number' &&
      isSafeLaporanAiHeaderIndices(entry.bbmColIdx, entry.noTransColIdx) &&
      Date.now() - entry.cachedAt < LAPORAN_HEADER_INDICES_TTL_MS
    ) {
      return entry;
    }
  } catch {}
  return null;
}

function persistLaporanHeadersToTmp(): void {
  try {
    const now = Date.now();
    const out: Record<string, { bbmColIdx: number; noTransColIdx: number; cachedAt: number }> = {};
    for (const [sid, entry] of laporanHeaderIndicesCache.entries()) {
      if (now - entry.cachedAt < LAPORAN_HEADER_INDICES_TTL_MS) {
        out[sid] = entry;
      }
    }
    fs.writeFileSync(LAPORAN_HEADERS_TMP_FILE, JSON.stringify(out), 'utf-8');
  } catch {}
}

export function parseRowNumberFromUpdatedRange(updatedRange?: unknown): number {
  if (typeof updatedRange !== 'string' || !updatedRange || updatedRange.length > 200) return -1;
  const match = updatedRange.match(/![A-Z]{1,3}(\d{1,7})(?::[A-Z]{1,3}\d{1,7})?$/i);
  if (!match || !match[1]) return -1;
  const rowNum = parseInt(match[1], 10);
  return Number.isFinite(rowNum) && rowNum >= 2 && rowNum <= 1_000_000 ? rowNum : -1;
}

export function seedLaporanRowAndHeaderCacheFromRows(spreadsheetId: string, rows: any[][]): void {
  if (!spreadsheetId || !Array.isArray(rows) || rows.length === 0) return;
  const now = Date.now();
  const headerRow = Array.isArray(rows[0]) ? rows[0] : [];
  const colMap = buildColumnIndexMap(headerRow);

  const bbmIdx =
    colMap.get('bbmverified') ??
    colMap.get('verifikasibbm') ??
    colMap.get('bbmverification') ??
    -1;
  const noTransIdx =
    colMap.get('notransaksibbm') ??
    colMap.get('notransaksi') ??
    colMap.get('nomortransaksibbm') ??
    -1;

  const safeBbmIdx = bbmIdx >= MIN_VALID_LAPORAN_AI_COL_IDX ? bbmIdx : -1;
  const safeNoTransIdx = noTransIdx >= MIN_VALID_LAPORAN_AI_COL_IDX ? noTransIdx : -1;

  if (safeBbmIdx !== -1 || safeNoTransIdx !== -1) {
    const existingHdr = laporanHeaderIndicesCache.get(spreadsheetId);
    const nextBbm = safeBbmIdx !== -1 ? safeBbmIdx : (existingHdr?.bbmColIdx ?? -1);
    const nextNoTrans = safeNoTransIdx !== -1 ? safeNoTransIdx : (existingHdr?.noTransColIdx ?? -1);
    if (isSafeLaporanAiHeaderIndices(nextBbm, nextNoTrans)) {
      const indicesChanged =
        !existingHdr || existingHdr.bbmColIdx !== nextBbm || existingHdr.noTransColIdx !== nextNoTrans;
      laporanHeaderIndicesCache.set(spreadsheetId, {
        bbmColIdx: nextBbm,
        noTransColIdx: nextNoTrans,
        cachedAt: now
      });
      if (indicesChanged) {
        persistLaporanHeadersToTmp();
        void setSharedServerCache(
          getLaporanHeaderSharedCacheKey(spreadsheetId),
          { bbmColIdx: nextBbm, noTransColIdx: nextNoTrans },
          SHARED_LAPORAN_HEADER_INDICES_TTL_MS
        );
      }
    }
  }

  const itemUidIdx =
    colMap.get('itemuid') ?? colMap.get('itemid') ?? colMap.get('id') ?? 0;

  if (rows.length > 1) {
    const byItemId = new Map<string, number>();
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row)) continue;
      const itemIdUpper = String(row[itemUidIdx] || '').trim().toUpperCase();
      if (itemIdUpper) {
        byItemId.set(itemIdUpper, i + 1); // 1-based Google Sheet row number
      }
    }
    laporanRowNumberCache.set(spreadsheetId, { byItemId, cachedAt: now });
  }
}

export function seedLaporanRowNumbersFromColA(spreadsheetId: string, colARows: any[][]): void {
  if (!spreadsheetId || !Array.isArray(colARows) || colARows.length <= 1) return;
  const now = Date.now();
  const byItemId = new Map<string, number>();
  for (let i = 1; i < colARows.length; i++) {
    const itemIdUpper = String(colARows[i]?.[0] || '').trim().toUpperCase();
    if (itemIdUpper) {
      byItemId.set(itemIdUpper, i + 1);
    }
  }
  laporanRowNumberCache.set(spreadsheetId, { byItemId, cachedAt: now });
}

export function setLaporanRowNumberInCache(
  spreadsheetId: string,
  itemId: string,
  rowNumber: number,
  options?: { shiftOnInsert?: boolean }
): void {
  if (!spreadsheetId || !itemId || !Number.isFinite(rowNumber) || rowNumber < 2 || rowNumber > 1_000_000) return;
  const idUpper = itemId.trim().toUpperCase();
  if (!idUpper) return;
  const targetRow = Math.floor(rowNumber);
  const now = Date.now();
  const existing = laporanRowNumberCache.get(spreadsheetId);
  if (existing && now - existing.cachedAt < LAPORAN_ROW_INDEX_TTL_MS) {
    if (options?.shiftOnInsert && !existing.byItemId.has(idUpper)) {
      for (const [k, r] of existing.byItemId.entries()) {
        if (r >= targetRow) {
          existing.byItemId.set(k, r + 1);
        }
      }
    }
    existing.byItemId.set(idUpper, targetRow);
    existing.cachedAt = now;
  } else {
    const byItemId = new Map<string, number>();
    byItemId.set(idUpper, targetRow);
    laporanRowNumberCache.set(spreadsheetId, { byItemId, cachedAt: now });
  }
}

export function clearLaporanRowNumberCache(spreadsheetId?: string): void {
  if (!spreadsheetId) {
    laporanRowNumberCache.clear();
    return;
  }
  laporanRowNumberCache.delete(spreadsheetId);
}

export function removeLaporanRowNumberFromCache(spreadsheetId: string, itemId: string): void {
  if (!spreadsheetId || !itemId) return;
  const existing = laporanRowNumberCache.get(spreadsheetId);
  if (existing) {
    existing.byItemId.delete(itemId.trim().toUpperCase());
  }
}

export function getCachedLaporanRowNumber(spreadsheetId: string, itemId: string): number {
  if (!spreadsheetId || !itemId) return -1;
  const existing = laporanRowNumberCache.get(spreadsheetId);
  if (!existing || Date.now() - existing.cachedAt >= LAPORAN_ROW_INDEX_TTL_MS) {
    return -1;
  }
  return existing.byItemId.get(itemId.trim().toUpperCase()) ?? -1;
}

export function getCachedLaporanHeaderIndices(
  spreadsheetId: string
): { bbmColIdx: number; noTransColIdx: number } | null {
  if (!spreadsheetId) return null;
  let entry = laporanHeaderIndicesCache.get(spreadsheetId);
  if (
    !entry ||
    !isSafeLaporanAiHeaderIndices(entry.bbmColIdx, entry.noTransColIdx) ||
    Date.now() - entry.cachedAt >= LAPORAN_HEADER_INDICES_TTL_MS
  ) {
    const fromTmp = loadLaporanHeadersFromTmp(spreadsheetId);
    if (fromTmp && isSafeLaporanAiHeaderIndices(fromTmp.bbmColIdx, fromTmp.noTransColIdx)) {
      laporanHeaderIndicesCache.set(spreadsheetId, fromTmp);
      entry = fromTmp;
    } else {
      return null;
    }
  }
  return { bbmColIdx: entry.bbmColIdx, noTransColIdx: entry.noTransColIdx };
}

export async function resolveCachedLaporanHeaderIndices(
  spreadsheetId: string
): Promise<{ bbmColIdx: number; noTransColIdx: number } | null> {
  const localHit = getCachedLaporanHeaderIndices(spreadsheetId);
  if (localHit && isSafeLaporanAiHeaderIndices(localHit.bbmColIdx, localHit.noTransColIdx)) {
    return localHit;
  }
  if (!spreadsheetId) return null;

  const shared = await getSharedServerCache<{ bbmColIdx: number; noTransColIdx: number }>(
    getLaporanHeaderSharedCacheKey(spreadsheetId)
  );
  if (
    shared?.data &&
    typeof shared.data.bbmColIdx === 'number' &&
    typeof shared.data.noTransColIdx === 'number' &&
    isSafeLaporanAiHeaderIndices(shared.data.bbmColIdx, shared.data.noTransColIdx)
  ) {
    laporanHeaderIndicesCache.set(spreadsheetId, {
      bbmColIdx: shared.data.bbmColIdx,
      noTransColIdx: shared.data.noTransColIdx,
      cachedAt: Date.now()
    });
    persistLaporanHeadersToTmp();
    return {
      bbmColIdx: shared.data.bbmColIdx,
      noTransColIdx: shared.data.noTransColIdx
    };
  }
  return null;
}

export function setCachedLaporanHeaderIndices(
  spreadsheetId: string,
  bbmColIdx: number,
  noTransColIdx: number
): void {
  if (!spreadsheetId) return;
  if (!isSafeLaporanAiHeaderIndices(bbmColIdx, noTransColIdx)) {
    console.warn(
      `[usageRoutes] Rejected unsafe Laporan AI header indices (bbmColIdx=${bbmColIdx}, noTransColIdx=${noTransColIdx}) to protect core columns A-M.`
    );
    return;
  }
  const existing = laporanHeaderIndicesCache.get(spreadsheetId);
  const changed =
    !existing || existing.bbmColIdx !== bbmColIdx || existing.noTransColIdx !== noTransColIdx;
  laporanHeaderIndicesCache.set(spreadsheetId, {
    bbmColIdx,
    noTransColIdx,
    cachedAt: Date.now()
  });
  if (changed) {
    persistLaporanHeadersToTmp();
    void setSharedServerCache(
      getLaporanHeaderSharedCacheKey(spreadsheetId),
      { bbmColIdx, noTransColIdx },
      SHARED_LAPORAN_HEADER_INDICES_TTL_MS
    );
  }
}

let usageCacheMutationVersion = 0;

export function getUsageCacheMutationVersion(): number {
  return usageCacheMutationVersion;
}

export function bumpUsageCacheMutationVersion(): void {
  usageCacheMutationVersion++;
}

export function getFreshUsageCacheItems(
  spreadsheetId: string,
  maxAgeMs: number
): { items: UsageReportItem[]; mutationVersion: number } | null {
  if (!cache || !spreadsheetId || cache.spreadsheetId !== spreadsheetId) return null;
  if (Date.now() - cache.timestamp >= maxAgeMs) return null;
  return {
    items: cache.all,
    mutationVersion: usageCacheMutationVersion
  };
}

export async function getWarmUsageCacheForDuplicateCheck(
  spreadsheetId: string,
  maxAgeMs: number
): Promise<{ items: UsageReportItem[]; mutationVersion: number } | null> {
  const ramHit = getFreshUsageCacheItems(spreadsheetId, maxAgeMs);
  if (ramHit) return ramHit;
  if (!spreadsheetId) return null;

  const shared = await getSharedServerCache<SerializedUsageSnapshot>(
    getUsageSharedCacheKey(spreadsheetId)
  );
  const now = Date.now();
  if (shared?.data && Array.isArray(shared.data.all) && now - shared.updatedAt < maxAgeMs) {
    const hydrated = hydrateUsageFromSnapshot(spreadsheetId, shared.data, shared.updatedAt);
    cache = hydrated;
    lastUsageSpreadsheetId = spreadsheetId;
    usageCacheMutationVersion++;
    return {
      items: hydrated.all,
      mutationVersion: usageCacheMutationVersion
    };
  }

  return null;
}

export function invalidateUsageCache(spreadsheetId?: string): void {
  const targetSid = spreadsheetId || cache?.spreadsheetId || lastUsageSpreadsheetId || undefined;
  usageCacheMutationVersion++;
  cache = null;
  laporanRowNumberCache.clear();
  laporanHeaderIndicesCache.clear();
  try {
    if (fs.existsSync(LAPORAN_HEADERS_TMP_FILE)) {
      fs.unlinkSync(LAPORAN_HEADERS_TMP_FILE);
    }
    if (fs.existsSync(LEGACY_LAPORAN_HEADERS_TMP_FILE)) {
      fs.unlinkSync(LEGACY_LAPORAN_HEADERS_TMP_FILE);
    }
  } catch {}
  void deleteSharedServerCache(getUsageSharedCacheKey(targetSid));
  void deleteSharedServerCache(getLaporanHeaderSharedCacheKey(targetSid));
  void deleteSharedServerCache(getLegacyLaporanHeaderSharedCacheKey(targetSid));
}

export function updateUsageCacheItemInPlace(
  itemId: string,
  updates: {
    spreadsheetId?: string;
    bbmVerified?: string;
    noTransaksiBBM?: string;
    clearNoTransaksi?: boolean;
    nonBbmVerified?: string;
    nonBbmDetail?: string;
  }
): void {
  if (!itemId) return;
  if (!cache || (updates.spreadsheetId && cache.spreadsheetId !== updates.spreadsheetId)) {
    if (updates.spreadsheetId) {
      void deleteSharedServerCache(getUsageSharedCacheKey(updates.spreadsheetId));
    }
    return;
  }
  const targetIdUpper = itemId.trim().toUpperCase();
  if (!targetIdUpper) return;

  const applyUpdates = (item: UsageReportItem) => {
    if (updates.bbmVerified !== undefined) {
      item.bbmVerified = updates.bbmVerified;
    }
    if (updates.clearNoTransaksi) {
      item.noTransaksiBBM = '';
    } else if (updates.noTransaksiBBM !== undefined && updates.noTransaksiBBM !== '') {
      item.noTransaksiBBM = updates.noTransaksiBBM;
    }
    if (updates.nonBbmVerified !== undefined) {
      item.nonBbmVerified = updates.nonBbmVerified;
    }
    if (updates.nonBbmDetail !== undefined) {
      item.nonBbmDetail = updates.nonBbmDetail;
    }
  };

  const indexed = cache.byId.get(targetIdUpper);
  if (indexed) {
    applyUpdates(indexed);
    usageCacheMutationVersion++;
    persistUsageSnapshotToSharedCache(cache);
    return;
  }

  let updatedAny = false;
  for (const item of cache.all) {
    if (item.id.trim().toUpperCase() === targetIdUpper) {
      applyUpdates(item);
      cache.byId.set(targetIdUpper, item);
      updatedAny = true;
    }
  }
  if (updatedAny) {
    usageCacheMutationVersion++;
    persistUsageSnapshotToSharedCache(cache);
  } else if (updates.spreadsheetId) {
    void deleteSharedServerCache(getUsageSharedCacheKey(updates.spreadsheetId));
  }
}

function normalizeUsageItemInput(raw: any): UsageReportItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().slice(0, 160);
  const requestId = String(raw.requestId || '').trim().slice(0, 160);
  if (!id || !requestId) return null;

  const cleanPlat = String(raw.platNomorKendaraan || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 24);

  const bbmVerified = String(
    raw.bbmVerified !== undefined
      ? raw.bbmVerified
      : !raw.isBBM && raw.nonBbmVerified !== undefined
        ? raw.nonBbmVerified
        : ''
  )
    .trim()
    .slice(0, 1000);

  const rawBuktiUrl = String(raw.buktiUrl || '').trim();
  const safeBuktiUrl = /^(?:https?:\/\/|\/|$)/i.test(rawBuktiUrl) ? rawBuktiUrl.slice(0, 2048) : '';

  const validStatuses = new Set<string>(Object.values(ItemStatus));
  const rawMgrStatus = String(raw.statusManager || ItemStatus.PENDING).trim();
  const rawAdmStatus = String(raw.statusAdmin || ItemStatus.PENDING).trim();

  return {
    id,
    requestId,
    tanggalPenggunaan: String(raw.tanggalPenggunaan || '').trim().slice(0, 60),
    nominal: parseNumericServer(raw.nominal),
    keterangan: String(raw.keterangan || '').trim().slice(0, 4000),
    buktiUrl: safeBuktiUrl,
    buktiFileId: String(raw.buktiFileId || '').trim().slice(0, 200),
    statusManager: (validStatuses.has(rawMgrStatus) ? rawMgrStatus : ItemStatus.PENDING) as ItemStatus,
    managerComment: String(raw.managerComment || '').trim().slice(0, 2000),
    statusAdmin: (validStatuses.has(rawAdmStatus) ? rawAdmStatus : ItemStatus.PENDING) as ItemStatus,
    adminComment: String(raw.adminComment || '').trim().slice(0, 2000),
    updatedAt: String(raw.updatedAt || raw.timestamp || '').trim().slice(0, 100),
    timestamp: String(raw.timestamp || raw.updatedAt || '').trim().slice(0, 100),
    isBBM: Boolean(raw.isBBM),
    platNomorKendaraan: cleanPlat,
    isGenset: raw.isGenset === true ? true : raw.isGenset === false ? false : undefined,
    bbmVerified,
    noTransaksiBBM: String(raw.noTransaksiBBM || '').trim().slice(0, 900),
    nonBbmVerified:
      raw.nonBbmVerified !== undefined
        ? String(raw.nonBbmVerified).trim().slice(0, 1000)
        : !raw.isBBM
          ? bbmVerified
          : '',
    nonBbmDetail: raw.nonBbmDetail !== undefined ? String(raw.nonBbmDetail).trim().slice(0, 8000) : ''
  };
}

export function upsertUsageCacheItemsInPlace(
  spreadsheetId: string | undefined,
  rawItems: any[]
): boolean {
  if (!cache) return false;
  if (spreadsheetId && cache.spreadsheetId !== spreadsheetId) return false;
  if (!Array.isArray(rawItems) || rawItems.length === 0) return true;
  if (rawItems.length > MAX_USAGE_PATCH_ITEMS) {
    invalidateUsageCache();
    return false;
  }

  for (const rawItem of rawItems) {
    const normalized = normalizeUsageItemInput(rawItem);
    if (!normalized) continue;

    const idUpper = normalized.id.toUpperCase();
    const uidUpper = normalized.requestId.toUpperCase();
    const existing = cache.byId.get(idUpper);

    if (existing) {
      const oldUidUpper = String(existing.requestId || '').trim().toUpperCase();
      if (oldUidUpper && oldUidUpper !== uidUpper) {
        const oldBucket = cache.byUid.get(oldUidUpper);
        if (oldBucket) {
          const filtered = oldBucket.filter((i) => i.id.trim().toUpperCase() !== idUpper);
          if (filtered.length > 0) cache.byUid.set(oldUidUpper, filtered);
          else cache.byUid.delete(oldUidUpper);
        }
        const newBucket = cache.byUid.get(uidUpper) || [];
        newBucket.push(existing);
        cache.byUid.set(uidUpper, newBucket);
      }
      // Preserve existing AI columns when incoming patch payload omits them
      const merged: UsageReportItem = {
        ...existing,
        ...normalized,
        bbmVerified: normalized.bbmVerified || existing.bbmVerified || '',
        noTransaksiBBM: normalized.noTransaksiBBM || existing.noTransaksiBBM || '',
        nonBbmVerified: normalized.nonBbmVerified || existing.nonBbmVerified || '',
        nonBbmDetail: normalized.nonBbmDetail || existing.nonBbmDetail || ''
      };
      Object.assign(existing, merged);
    } else {
      cache.all.push(normalized);
      cache.byId.set(idUpper, normalized);
      const bucket = cache.byUid.get(uidUpper) || [];
      bucket.push(normalized);
      cache.byUid.set(uidUpper, bucket);
    }
  }

  usageCacheMutationVersion++;
  cache.timestamp = Date.now();
  persistUsageSnapshotToSharedCache(cache);
  return true;
}

export function removeUsageCacheItemInPlace(
  spreadsheetId: string | undefined,
  itemId: string
): boolean {
  if (!cache || !itemId) return false;
  if (spreadsheetId && cache.spreadsheetId !== spreadsheetId) return false;

  const idUpper = itemId.trim().toUpperCase();
  if (!idUpper) return false;

  const existing = cache.byId.get(idUpper);
  cache.byId.delete(idUpper);
  cache.all = cache.all.filter((i) => i.id.trim().toUpperCase() !== idUpper);

  if (existing) {
    const uidUpper = String(existing.requestId || '').trim().toUpperCase();
    const bucket = cache.byUid.get(uidUpper);
    if (bucket) {
      const filtered = bucket.filter((i) => i.id.trim().toUpperCase() !== idUpper);
      if (filtered.length > 0) cache.byUid.set(uidUpper, filtered);
      else cache.byUid.delete(uidUpper);
    }
  } else {
    for (const [k, bucket] of cache.byUid.entries()) {
      const filtered = bucket.filter((i) => i.id.trim().toUpperCase() !== idUpper);
      if (filtered.length === 0) cache.byUid.delete(k);
      else if (filtered.length !== bucket.length) cache.byUid.set(k, filtered);
    }
  }

  usageCacheMutationVersion++;
  cache.timestamp = Date.now();
  persistUsageSnapshotToSharedCache(cache);
  return true;
}

const LAPORAN_HEADERS = [
  'itemuid',
  'uid',
  'tanggalpenggunaan',
  'nominal',
  'keterangan',
  'buktiurl',
  'buktifileid',
  'statusmanager',
  'managercomment',
  'statusadmin',
  'admincomment',
  'updatedat',
  'timestamp',
  'isbbm',
  'platnomorkendaraan',
  'isgenset',
  'bbmverified',
  'notransaksibbm'
];

function parseNumericServer(val: any): number {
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

function extractDriveIdFromUrl(url: string): string {
  if (!url) return '';
  const match =
    url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) ||
    url.match(/\/d\/([a-zA-Z0-9_-]+)/) ||
    url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return match && match[1] ? match[1] : '';
}

function normalizeHeaderKey(h: any): string {
  return String(h ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function buildColumnIndexMap(headerRow?: any[]): Map<string, number> {
  const map = new Map<string, number>();
  if (!Array.isArray(headerRow)) return map;
  headerRow.forEach((h, idx) => {
    const key = normalizeHeaderKey(h);
    if (key && !map.has(key)) map.set(key, idx);
  });
  return map;
}

function getColCell(row: any[], colMap: Map<string, number>, keys: string[], fallbackIdx: number): any {
  for (const key of keys) {
    const idx = colMap.get(key);
    if (idx !== undefined && idx < row.length) {
      return row[idx];
    }
  }
  if (colMap.size === 0 && fallbackIdx >= 0 && fallbackIdx < row.length) {
    return row[fallbackIdx];
  }
  return '';
}

function mapRowToUsageItem(row: any[], colMap: Map<string, number>): UsageReportItem | null {
  if (!row || row.length < 2) return null;
  const id = String(getColCell(row, colMap, ['itemuid', 'itemid', 'id'], 0) || '').trim();
  const requestId = String(getColCell(row, colMap, ['uid', 'requestid', 'requestuid'], 1) || '').trim();
  if (!id || !requestId) return null;

  const rawUrlCell = String(getColCell(row, colMap, ['buktiurl', 'drivefileurl', 'urlbukti'], 5) || '').trim();
  const rawFileIdCell = String(getColCell(row, colMap, ['buktifileid', 'drivefileid', 'fileid'], 6) || '').trim();

  // Defensively handle swapped URL / FileId columns
  let buktiUrl = rawUrlCell;
  let buktiFileId = rawFileIdCell;
  const urlIsHttp = /^https?:\/\//i.test(buktiUrl) || /^data:/i.test(buktiUrl);
  const fileIdIsHttp = /^https?:\/\//i.test(buktiFileId) || /^data:/i.test(buktiFileId);
  if (!urlIsHttp && fileIdIsHttp) {
    buktiUrl = rawFileIdCell;
    buktiFileId = rawUrlCell;
  }

  // If buktiFileId still accidentally holds a URL, extract Drive ID or clear it
  if (/^https?:\/\//i.test(buktiFileId)) {
    const extracted = extractDriveIdFromUrl(buktiFileId);
    if (!buktiUrl) buktiUrl = buktiFileId;
    buktiFileId = extracted;
  }

  // If buktiFileId is empty and buktiUrl is a Google Drive URL, extract Drive ID
  if (!buktiFileId && buktiUrl && /drive\.google\.com|googleusercontent\.com/i.test(buktiUrl)) {
    buktiFileId = extractDriveIdFromUrl(buktiUrl);
  }

  // If buktiUrl is empty but buktiFileId looks like a valid Drive ID, synthesize a viewable Drive link
  if (!buktiUrl && buktiFileId && /^[a-zA-Z0-9_-]{15,}$/.test(buktiFileId)) {
    buktiUrl = `https://drive.google.com/file/d/${buktiFileId}/view`;
  }

  const rawIsBbm = String(getColCell(row, colMap, ['isbbm', 'pengisianbbm'], 13) || '').trim().toUpperCase();
  const isBBM = rawIsBbm === 'TRUE' || rawIsBbm === 'YA' || rawIsBbm === 'YES' || rawIsBbm === '1';
  const platNomorKendaraan = String(
    getColCell(row, colMap, ['platnomorkendaraan', 'platnomor'], 14) || ''
  )
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const rawIsGenset = String(getColCell(row, colMap, ['isgenset'], 15) || '').trim().toUpperCase();
  const isGenset: boolean | undefined =
    rawIsGenset === 'TRUE' || rawIsGenset === 'YA' || rawIsGenset === 'YES' || rawIsGenset === '1'
      ? true
      : rawIsGenset === 'FALSE' || rawIsGenset === 'TIDAK' || rawIsGenset === 'NO' || rawIsGenset === '0'
        ? false
        : undefined;

  const bbmVerified = String(
    getColCell(row, colMap, ['bbmverified', 'verifikasibbm', 'bbmverification'], -1) || ''
  ).trim();
  const noTransaksiBBM = String(
    getColCell(row, colMap, ['notransaksibbm', 'notransaksi', 'nomortransaksibbm'], -1) || ''
  ).trim();
  const nonBbmVerified = String(
    getColCell(row, colMap, ['nonbbmverified', 'verifikasinonbbm'], -1) || ''
  ).trim();
  const nonBbmDetail = String(
    getColCell(row, colMap, ['nonbbmdetail', 'detailnonbbm'], -1) || ''
  ).trim();

  const updatedAt = String(getColCell(row, colMap, ['updatedat'], 11) || '').trim();
  const timestamp = String(getColCell(row, colMap, ['timestamp', 'createdat'], 12) || updatedAt).trim();

  return {
    id,
    requestId,
    tanggalPenggunaan: String(getColCell(row, colMap, ['tanggalpenggunaan', 'tanggalnota', 'tanggal'], 2) || '').trim(),
    nominal: parseNumericServer(getColCell(row, colMap, ['nominal', 'nominalrp', 'jumlah'], 3)),
    keterangan: String(getColCell(row, colMap, ['keterangan'], 4) || '').trim(),
    buktiUrl,
    buktiFileId,
    statusManager: (String(getColCell(row, colMap, ['statusmanager'], 7) || '').trim() as ItemStatus) || ItemStatus.PENDING,
    managerComment: String(getColCell(row, colMap, ['managercomment', 'catatanmanager'], 8) || '').trim(),
    statusAdmin: (String(getColCell(row, colMap, ['statusadmin'], 9) || '').trim() as ItemStatus) || ItemStatus.PENDING,
    adminComment: String(getColCell(row, colMap, ['admincomment', 'catatanadmin'], 10) || '').trim(),
    updatedAt: updatedAt || timestamp,
    timestamp: timestamp || updatedAt,
    isBBM,
    platNomorKendaraan,
    isGenset,
    bbmVerified,
    noTransaksiBBM,
    nonBbmVerified,
    nonBbmDetail
  };
}

async function getOrRefreshUsageCache(spreadsheetId: string, force = false): Promise<CachedUsageData> {
  lastUsageSpreadsheetId = spreadsheetId;
  const now = Date.now();
  if (cache && cache.spreadsheetId === spreadsheetId) {
    const ageMs = now - cache.timestamp;
    if (!force && ageMs < CACHE_TTL_MS) {
      return cache;
    }
    if (force && ageMs < FORCE_REFRESH_COOLDOWN_MS) {
      return cache;
    }
  }

  const forceKey = `${spreadsheetId}:force`;
  const normalKey = `${spreadsheetId}:normal`;
  const existingInFlight = force
    ? inFlightUsageFetches.get(forceKey)
    : (inFlightUsageFetches.get(forceKey) || inFlightUsageFetches.get(normalKey));
  if (existingInFlight) {
    return existingInFlight;
  }

  const flightKey = force ? forceKey : normalKey;
  const fetchPromise = (async (): Promise<CachedUsageData> => {
    if (!force) {
      const shared = await getSharedServerCache<SerializedUsageSnapshot>(
        getUsageSharedCacheKey(spreadsheetId)
      );
      if (shared?.data && Array.isArray(shared.data.all)) {
        const ageMs = Date.now() - shared.updatedAt;
        if (ageMs < CACHE_TTL_MS) {
          const hydrated = hydrateUsageFromSnapshot(spreadsheetId, shared.data, shared.updatedAt);
          cache = hydrated;
          return hydrated;
        }
      }
    }
    return fetchFreshUsageCache(spreadsheetId);
  })().finally(() => {
    inFlightUsageFetches.delete(flightKey);
  });
  inFlightUsageFetches.set(flightKey, fetchPromise);
  return fetchPromise;
}

async function fetchFreshUsageCache(spreadsheetId: string): Promise<CachedUsageData> {
  const tokenRes = await getServerAccessToken();
  const token = tokenRes.token;

  if (!token) {
    throw new Error('Google Auth token tidak tersedia di server.');
  }

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Laporan`;
  const res = await fetch(url, {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${token}` }
  });

  if (!res.ok) {
    let errText = '';
    try {
      const errJson = await res.json();
      errText = errJson.error?.message || JSON.stringify(errJson);
    } catch {
      errText = await res.text();
    }
    throw new Error(`Google Sheets API error [${res.status}]: ${errText}`);
  }

  const data = await res.json();
  const rows: any[][] = data.values || [];
  seedLaporanRowAndHeaderCacheFromRows(spreadsheetId, rows);
  const colMap = buildColumnIndexMap(rows[0]);
  const itemsById = new Map<string, UsageReportItem>();

  // Skip header row; deduplicate by normalized ItemUID (latest row wins if Sheet has duplicate ItemUID)
  for (let i = 1; i < rows.length; i++) {
    const item = mapRowToUsageItem(rows[i], colMap);
    if (item) {
      itemsById.set(item.id.toUpperCase(), item);
    }
  }

  const items: UsageReportItem[] = Array.from(itemsById.values());
  const byUid = new Map<string, UsageReportItem[]>();
  for (const item of items) {
    const uidKey = item.requestId.toUpperCase().trim();
    const list = byUid.get(uidKey) || [];
    list.push(item);
    byUid.set(uidKey, list);
  }

  cache = {
    all: items,
    byUid,
    byId: itemsById,
    timestamp: Date.now(),
    spreadsheetId
  };

  persistUsageSnapshotToSharedCache(cache, { immediate: true });
  return cache;
}

/**
 * GET /api/laporan?uid=OP-... OR /api/laporan?plat=B1234ABC OR /api/laporan?allBbm=true&excludeGenset=true
 * Returns usage report items for a specific UID, all BBM usage items for a specific plate, or all BBM usage items across all plates.
 */
usageRouter.get('/', requireFirebaseAuth, async (req, res) => {
  try {
    const spreadsheetId = (req.query.spreadsheetId as string) || readServerConfig().spreadsheetId;
    const forceRefresh = req.query.forceRefresh === 'true' || req.headers['cache-control'] === 'no-cache';
    const targetUid = typeof req.query.uid === 'string' ? req.query.uid.trim() : '';
    const targetPlatRaw = typeof req.query.plat === 'string' ? req.query.plat.trim() : '';
    const targetPlat = targetPlatRaw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const allBbm = String(req.query.allBbm || '').trim().toLowerCase() === 'true';
    const allNonBbm = String(req.query.allNonBbm || '').trim().toLowerCase() === 'true';
    const excludeGenset = String(req.query.excludeGenset || '').trim().toLowerCase() === 'true';
    const rawIsGensetParam = typeof req.query.isGenset === 'string' ? req.query.isGenset.trim().toLowerCase() : '';
    const filterIsGenset: boolean | undefined =
      rawIsGensetParam === 'true' ? true : rawIsGensetParam === 'false' ? false : undefined;

    if (!targetUid && !targetPlat && !allBbm && !allNonBbm) {
      return res.status(400).json({
        success: false,
        error: 'Parameter "uid", "plat", "allBbm=true", atau "allNonBbm=true" diperlukan untuk pemuatan on-demand.'
      });
    }

    if (!forceRefresh) {
      res.setHeader('Cache-Control', 'private, max-age=15, stale-while-revalidate=30');
    } else {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    }

    const usageCache = await getOrRefreshUsageCache(spreadsheetId, forceRefresh);

    if (allNonBbm) {
      const nonBbmRecords = usageCache.all.filter(item => !item.isBBM);
      return res.json({
        success: true,
        allNonBbm: true,
        count: nonBbmRecords.length,
        data: nonBbmRecords
      });
    }

    if (allBbm) {
      const bbmRecords = usageCache.all.filter(item => {
        if (!item.isBBM) return false;
        if (excludeGenset && item.isGenset === true) return false;
        if (filterIsGenset !== undefined && Boolean(item.isGenset) !== filterIsGenset) return false;
        return true;
      });
      return res.json({
        success: true,
        allBbm: true,
        excludeGenset,
        count: bbmRecords.length,
        data: bbmRecords
      });
    }

    if (targetPlat) {
      const bbmRecords = usageCache.all.filter(item => {
        if (!item.isBBM) return false;
        const itemPlat = String(item.platNomorKendaraan || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (itemPlat !== targetPlat) return false;
        if (filterIsGenset !== undefined && Boolean(item.isGenset) !== filterIsGenset) return false;
        return true;
      });
      return res.json({
        success: true,
        plat: targetPlat,
        isGenset: filterIsGenset,
        count: bbmRecords.length,
        data: bbmRecords
      });
    }

    const records = usageCache.byUid.get(targetUid.toUpperCase()) || [];

    return res.json({
      success: true,
      uid: targetUid,
      count: records.length,
      data: records
    });
  } catch (error: any) {
    console.error('[UsageRouter] Error in /api/laporan:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Gagal memuat item laporan on-demand dari server.'
    });
  }
});

/**
 * POST /api/laporan/patch
 * Patches the server in-memory Laporan cache and row-number index in-place (OPTIMASI-1 & OPTIMASI-3).
 */
usageRouter.post('/patch', requireFirebaseAuth, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawSheetId = typeof body.spreadsheetId === 'string' ? body.spreadsheetId.trim() : '';
    const spreadsheetId =
      rawSheetId && /^[a-zA-Z0-9_-]{10,128}$/.test(rawSheetId)
        ? rawSheetId
        : readServerConfig().spreadsheetId;
    const action = typeof body.action === 'string' ? body.action.trim() : '';

    if (!req.user!.role) {
      req.user!.role = await resolveUserRole(req.user!.email);
    }
    const userRole = req.user!.role;

    const hasUnauthorizedApprovalEscalation = (rawItems: any[]): boolean => {
      if (userRole !== Role.USER) return false;
      for (const raw of rawItems) {
        if (!raw || typeof raw !== 'object') continue;
        const idUpper = String(raw.id || '').trim().toUpperCase();
        const existing = cache && cache.spreadsheetId === spreadsheetId ? cache.byId.get(idUpper) : undefined;
        const nextMgr = String(raw.statusManager || '').trim().toUpperCase();
        const nextAdm = String(raw.statusAdmin || '').trim().toUpperCase();
        if (existing) {
          if (nextMgr === ItemStatus.APPROVED && existing.statusManager !== ItemStatus.APPROVED) return true;
          if (nextAdm === ItemStatus.APPROVED && existing.statusAdmin !== ItemStatus.APPROVED) return true;
        } else {
          if (nextMgr === ItemStatus.APPROVED || nextAdm === ItemStatus.APPROVED) return true;
        }
      }
      return false;
    };

    if (action === 'upsert' && body.item && typeof body.item === 'object') {
      if (hasUnauthorizedApprovalEscalation([body.item])) {
        invalidateUsageCache();
        return res.status(403).json({
          success: false,
          error: 'Tidak diizinkan memperbarui status persetujuan item laporan.'
        });
      }
      const itemId = String(body.item.id || '').trim();
      const parsedRowNum =
        typeof body.rowNumber === 'number' &&
        Number.isFinite(body.rowNumber) &&
        body.rowNumber >= 2 &&
        body.rowNumber <= 1_000_000
          ? Math.floor(body.rowNumber)
          : parseRowNumberFromUpdatedRange(body.updatedRange);
      if (itemId && parsedRowNum >= 2) {
        setLaporanRowNumberInCache(spreadsheetId, itemId, parsedRowNum, {
          shiftOnInsert: Boolean(body.updatedRange)
        });
      }
      const patched = upsertUsageCacheItemsInPlace(spreadsheetId, [body.item]);
      if (!patched) {
        void deleteSharedServerCache(getUsageSharedCacheKey(spreadsheetId));
      }
      return res.json({ success: true, patched, rowCached: parsedRowNum >= 2 });
    }

    if (action === 'batch_upsert' && Array.isArray(body.items)) {
      if (body.items.length > MAX_USAGE_PATCH_ITEMS) {
        invalidateUsageCache(spreadsheetId);
        return res.json({ success: true, patched: false, invalidated: true });
      }
      if (hasUnauthorizedApprovalEscalation(body.items)) {
        invalidateUsageCache(spreadsheetId);
        return res.status(403).json({
          success: false,
          error: 'Tidak diizinkan memperbarui status persetujuan item laporan.'
        });
      }
      const patched = upsertUsageCacheItemsInPlace(spreadsheetId, body.items);
      if (!patched) {
        void deleteSharedServerCache(getUsageSharedCacheKey(spreadsheetId));
      }
      return res.json({ success: true, patched });
    }

    if (action === 'delete') {
      const itemId = String(body.itemId || body.item?.id || '').trim();
      if (itemId) {
        removeLaporanRowNumberFromCache(spreadsheetId, itemId);
      }
      const patched = removeUsageCacheItemInPlace(spreadsheetId, itemId);
      if (!patched) {
        void deleteSharedServerCache(getUsageSharedCacheKey(spreadsheetId));
      }
      return res.json({ success: true, patched });
    }

    invalidateUsageCache(spreadsheetId);
    return res.json({ success: true, patched: false, invalidated: true });
  } catch (err: any) {
    console.warn('[UsageRouter] /api/laporan/patch fallback to invalidate:', err?.message || err);
    invalidateUsageCache();
    return res.json({ success: true, patched: false, invalidated: true });
  }
});

/**
 * POST /api/laporan/invalidate
 * Invalidates the in-memory Laporan cache so subsequent on-demand calls re-fetch fresh data.
 */
usageRouter.post('/invalidate', requireFirebaseAuth, (req, res) => {
  const spreadsheetId =
    (typeof req.body?.spreadsheetId === 'string' && req.body.spreadsheetId.trim()) ||
    (typeof req.query?.spreadsheetId === 'string' && req.query.spreadsheetId.trim()) ||
    undefined;
  invalidateUsageCache(spreadsheetId);
  return res.json({
    success: true,
    message: 'Usage cache invalidated successfully.'
  });
});
