/**
 * Server-side Google Sheets synchronization service for the `KategoriLaporan` tab.
 *
 * Columns:
 *   A: KategoriID
 *   B: ItemID
 *   C: RequestUID
 *   D: Tanggal
 *   E: Keterangan
 *   F: Nominal
 *   G: Kategori
 *   H: Sumber      (AUTO_BBM | AI_FOTO | TEKS_LAPIS_1 | BELAJAR_MANUAL | MANUAL)
 *   I: Status      (SESUAI | SELISIH | PERLU_CEK)
 *   J: UpdatedAt
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import {
  CATEGORY_MAP,
  SPECIAL_CATEGORY_LABELS,
  classifyTextWithRules,
  compileCategoryRules,
  getExpenseCategoryLabel,
  normalizeExpenseCategoryCode
} from '../lib/expenseCategoryRules.js';
import {
  KategoriLearningModel,
  buildKategoriLearningModel,
  formatFewShotManualPromptBlock,
  predictLayerAExact,
  predictLayerBTokenSimilarity,
  selectFewShotManualExamples
} from '../lib/kategoriLearningEngine.js';
import type { NonBbmVerificationEvaluation } from '../lib/nonBbmReceiptVerificationLogic.js';
import type { KategoriLaporanRow, UsageReportItem } from '../types.js';
import {
  deleteSharedServerCache,
  getSharedServerCache,
  scheduleThrottledSharedServerCache,
  setSharedServerCache
} from './firestoreServerCache.js';

export const KATEGORI_LAPORAN_SHEET = 'KategoriLaporan';
export const KATEGORI_LAPORAN_HEADERS = [
  'KategoriID',
  'ItemID',
  'RequestUID',
  'Tanggal',
  'Keterangan',
  'Nominal',
  'Kategori',
  'Sumber',
  'Status',
  'UpdatedAt'
];

const KATEGORI_ENSURED_TTL_MS = 24 * 60 * 60 * 1000;
const KATEGORI_ENSURED_TMP_FILE = path.join(os.tmpdir(), 'dioms_kategori_ensured_v1.json');
const ensuredSheetsMap = new Map<string, number>();
let ensuredTmpLoaded = false;
const sheetLocks = new Map<string, Promise<unknown>>();
const LAYER1_RULES = compileCategoryRules();

// Server-side 2-tier cache for KategoriLaporan rows:
// L1 RAM (15 min) -> L2 Shared Firestore Cache (15 min, anti cold-start, async gzip-compressed) -> L3 Google Sheets.
// Updated immediately in-place on any sync/manual edit/delete so sync delay stays zero.
const KATEGORI_ROWS_CACHE_TTL_MS = 15 * 60 * 1000;
const KATEGORI_ROWS_SHARED_CACHE_TTL_MS = 15 * 60 * 1000;
const kategoriRowsMemoryCache = new Map<string, { rows: KategoriLaporanRow[]; cachedAt: number }>();
const learningModelCache = new Map<
  string,
  { rowsRef: KategoriLaporanRow[]; model: KategoriLearningModel }
>();
const inFlightKategoriListReads = new Map<string, Promise<KategoriLaporanRow[]>>();
const kategoriSheetIdCache = new Map<string, number>();
const inFlightKategoriMetaReads = new Map<
  string,
  Promise<{ exists: boolean; sheetId?: number }>
>();
const inFlightCompactTasks = new Set<string>();
const KATEGORI_META_SHARED_TTL_MS = 24 * 60 * 60 * 1000;

interface SharedKategoriMeta {
  ensuredAt?: number;
  sheetId?: number;
}

function getKategoriSharedCacheKey(spreadsheetId: string): string {
  return `kategori_rows_${spreadsheetId.trim()}`;
}

function getKategoriMetaSharedCacheKey(spreadsheetId: string): string {
  return `kategori_meta_${spreadsheetId.trim()}`;
}

export function invalidateKategoriRowsCache(spreadsheetId?: string): void {
  if (!spreadsheetId) {
    const keys = Array.from(kategoriRowsMemoryCache.keys());
    kategoriRowsMemoryCache.clear();
    learningModelCache.clear();
    for (const sid of keys) {
      void deleteSharedServerCache(getKategoriSharedCacheKey(sid));
    }
    return;
  }
  kategoriRowsMemoryCache.delete(spreadsheetId);
  learningModelCache.delete(spreadsheetId);
  void deleteSharedServerCache(getKategoriSharedCacheKey(spreadsheetId));
}

function setKategoriRowsCache(
  spreadsheetId: string,
  rows: KategoriLaporanRow[],
  options?: { skipSharedWrite?: boolean; immediateSharedWrite?: boolean }
): void {
  if (!spreadsheetId) return;
  const copy = rows.slice();
  kategoriRowsMemoryCache.set(spreadsheetId, {
    rows: copy,
    cachedAt: Date.now()
  });
  if (!options?.skipSharedWrite) {
    const cacheKey = getKategoriSharedCacheKey(spreadsheetId);
    if (options?.immediateSharedWrite) {
      void setSharedServerCache(cacheKey, copy, KATEGORI_ROWS_SHARED_CACHE_TTL_MS);
    } else {
      scheduleThrottledSharedServerCache(
        cacheKey,
        () => kategoriRowsMemoryCache.get(spreadsheetId)?.rows ?? null,
        KATEGORI_ROWS_SHARED_CACHE_TTL_MS,
        10_000
      );
    }
  }
}

/**
 * Returns the compiled 3-layer adaptive learning model built from Admin/Finance `MANUAL` rows.
 * Reuses the cached KategoriLaporan rows (L1 RAM -> L2 Firestore) with zero extra Sheets reads,
 * and recompiles instantly whenever `setKategoriRowsCache` writes a new rows reference.
 */
export async function getKategoriLearningModel(
  spreadsheetId: string
): Promise<KategoriLearningModel | null> {
  if (!spreadsheetId) return null;
  try {
    const memEntry = kategoriRowsMemoryCache.get(spreadsheetId);
    let rowsRef: KategoriLaporanRow[];
    if (memEntry && Date.now() - memEntry.cachedAt < KATEGORI_ROWS_CACHE_TTL_MS) {
      rowsRef = memEntry.rows;
    } else {
      await listKategoriLaporanRows(spreadsheetId);
      const populated = kategoriRowsMemoryCache.get(spreadsheetId);
      rowsRef = populated ? populated.rows : [];
    }
    const cachedModel = learningModelCache.get(spreadsheetId);
    if (cachedModel && cachedModel.rowsRef === rowsRef) {
      return cachedModel.model;
    }
    const model = buildKategoriLearningModel(rowsRef);
    learningModelCache.set(spreadsheetId, { rowsRef, model });
    return model;
  } catch (err: any) {
    console.warn(
      '[KategoriLaporan] Learning model load warning (non-blocking):',
      err?.message || err
    );
    return null;
  }
}

/**
 * Layer C helper: builds a concise dynamic few-shot instruction block from `MANUAL` history
 * to inject into Gemini's Non-BBM receipt classification prompt. Never throws.
 */
export async function getFewShotKategoriPromptBlock(
  spreadsheetId: string,
  queryText: string,
  maxExamples = 8
): Promise<string> {
  if (!spreadsheetId) return '';
  try {
    const model = await getKategoriLearningModel(spreadsheetId);
    if (!model || model.examples.length === 0) return '';
    const examples = selectFewShotManualExamples(model, queryText, maxExamples);
    return formatFewShotManualPromptBlock(examples);
  } catch (err: any) {
    console.warn(
      '[KategoriLaporan] Few-shot prompt builder warning (non-blocking):',
      err?.message || err
    );
    return '';
  }
}

function loadEnsuredSheetsFromTmp(): void {
  if (ensuredTmpLoaded) return;
  ensuredTmpLoaded = true;
  try {
    if (!fs.existsSync(KATEGORI_ENSURED_TMP_FILE)) return;
    const raw = fs.readFileSync(KATEGORI_ENSURED_TMP_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    const now = Date.now();
    for (const [sid, ts] of Object.entries(parsed)) {
      if (typeof ts === 'number' && now - ts < KATEGORI_ENSURED_TTL_MS) {
        ensuredSheetsMap.set(sid, ts);
      }
    }
  } catch {}
}

function persistEnsuredSheetsToTmp(): void {
  try {
    const now = Date.now();
    const out: Record<string, number> = {};
    for (const [sid, ts] of ensuredSheetsMap.entries()) {
      if (now - ts < KATEGORI_ENSURED_TTL_MS) {
        out[sid] = ts;
      }
    }
    fs.writeFileSync(KATEGORI_ENSURED_TMP_FILE, JSON.stringify(out), 'utf-8');
  } catch {}
}

export function isKategoriSheetMarkedEnsured(spreadsheetId: string): boolean {
  if (!spreadsheetId) return false;
  loadEnsuredSheetsFromTmp();
  const ts = ensuredSheetsMap.get(spreadsheetId);
  if (!ts) return false;
  if (Date.now() - ts >= KATEGORI_ENSURED_TTL_MS) {
    ensuredSheetsMap.delete(spreadsheetId);
    return false;
  }
  return true;
}

function markKategoriSheetEnsured(spreadsheetId: string, sheetId?: number): void {
  if (!spreadsheetId) return;
  loadEnsuredSheetsFromTmp();
  const now = Date.now();
  ensuredSheetsMap.set(spreadsheetId, now);
  if (typeof sheetId === 'number' && Number.isFinite(sheetId)) {
    kategoriSheetIdCache.set(spreadsheetId, sheetId);
  }
  persistEnsuredSheetsToTmp();
  const knownSheetId =
    typeof sheetId === 'number' && Number.isFinite(sheetId)
      ? sheetId
      : kategoriSheetIdCache.get(spreadsheetId);
  void setSharedServerCache<SharedKategoriMeta>(
    getKategoriMetaSharedCacheKey(spreadsheetId),
    {
      ensuredAt: now,
      ...(typeof knownSheetId === 'number' ? { sheetId: knownSheetId } : {})
    },
    KATEGORI_META_SHARED_TTL_MS
  );
}

function unmarkKategoriSheetEnsured(spreadsheetId: string): void {
  if (!spreadsheetId) return;
  ensuredSheetsMap.delete(spreadsheetId);
  kategoriSheetIdCache.delete(spreadsheetId);
  persistEnsuredSheetsToTmp();
  void deleteSharedServerCache(getKategoriMetaSharedCacheKey(spreadsheetId));
}

export function resetKategoriEnsuredCacheForTests(): void {
  ensuredSheetsMap.clear();
  ensuredTmpLoaded = true;
  kategoriRowsMemoryCache.clear();
  learningModelCache.clear();
  kategoriSheetIdCache.clear();
  inFlightKategoriMetaReads.clear();
  inFlightCompactTasks.clear();
  try {
    if (fs.existsSync(KATEGORI_ENSURED_TMP_FILE)) {
      fs.unlinkSync(KATEGORI_ENSURED_TMP_FILE);
    }
  } catch {}
}

function withSpreadsheetLock<T>(spreadsheetId: string, task: () => Promise<T>): Promise<T> {
  const prev = sheetLocks.get(spreadsheetId) || Promise.resolve();
  const next = prev.then(task, task);
  const cleanup = next.then(
    () => {
      if (sheetLocks.get(spreadsheetId) === cleanup) {
        sheetLocks.delete(spreadsheetId);
      }
    },
    () => {
      if (sheetLocks.get(spreadsheetId) === cleanup) {
        sheetLocks.delete(spreadsheetId);
      }
    }
  );
  sheetLocks.set(spreadsheetId, cleanup);
  return next;
}

function nowJakartaTimestamp(): string {
  try {
    const now = new Date();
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
    for (const p of parts) {
      map[p.type] = p.value;
    }
    const hh = map.hour === '24' ? '00' : map.hour || '00';
    return `${map.year}-${map.month}-${map.day} ${hh}:${map.minute}:${map.second}`;
  } catch {
    return new Date().toISOString().replace('T', ' ').slice(0, 19);
  }
}

function makeKategoriId(): string {
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `KAT-${Date.now()}-${rand}`;
}

function normalizeDateYmd(raw?: string): string {
  const str = String(raw || '').trim();
  if (!str) return '';
  const ymd = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (ymd) return ymd[1];
  const dmy = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  return str.slice(0, 20);
}

function isBbmItemPrefixOrFlag(item: UsageReportItem): boolean {
  const reqUpper = String(item.requestId || '').trim().toUpperCase();
  return (
    item.isBBM === true ||
    reqUpper.startsWith('BBMDS') ||
    reqUpper.startsWith('BBM_DURENSAWIT') ||
    reqUpper.startsWith('TFDS')
  );
}

export function buildKategoriRowsForBbmItem(item: UsageReportItem): KategoriLaporanRow[] {
  const nominal = Math.max(0, Math.round(Number(item.nominal) || 0));
  const updatedAt = nowJakartaTimestamp();
  const ket =
    String(item.keterangan || '').trim() ||
    (item.isGenset ? 'Pengisian BBM Genset' : 'Pengisian BBM Kendaraan');

  return [
    {
      kategoriId: makeKategoriId(),
      itemId: String(item.id || '').trim(),
      requestUid: String(item.requestId || '').trim(),
      tanggal: normalizeDateYmd(item.tanggalPenggunaan),
      keterangan: ket.slice(0, 500),
      nominal,
      kategori: CATEGORY_MAP.BBM.label,
      sumber: 'AUTO_BBM',
      status: 'SESUAI',
      updatedAt
    }
  ];
}

export function buildKategoriRowsFromLayer1Fallback(
  item: UsageReportItem,
  learningModel?: KategoriLearningModel | null
): KategoriLaporanRow[] {
  if (isBbmItemPrefixOrFlag(item)) {
    return buildKategoriRowsForBbmItem(item);
  }

  const nominal = Math.max(0, Math.round(Number(item.nominal) || 0));
  const updatedAt = nowJakartaTimestamp();
  const ket = String(item.keterangan || '').trim();

  let kategori: string = SPECIAL_CATEGORY_LABELS.BELUM_TERKATEGORI;
  let sumber: KategoriLaporanRow['sumber'] = 'TEKS_LAPIS_1';
  let status: KategoriLaporanRow['status'] = 'PERLU_CEK';
  let finalKet = ket || '-';

  // Priority 1 (Layer A): Exact normalized phrase memory learned from Admin/Finance MANUAL edits
  const layerAPred = ket ? predictLayerAExact(ket, learningModel) : null;
  if (layerAPred) {
    kategori = layerAPred.label;
    sumber = 'BELAJAR_MANUAL';
    status = 'SESUAI';
  } else {
    // Priority 2 (Layer 1 deterministic keyword rules)
    const match = classifyTextWithRules(ket, LAYER1_RULES);
    if (match.status === 'TUNGGAL' && match.categories.length === 1) {
      kategori = CATEGORY_MAP[match.categories[0]].label;
      sumber = 'TEKS_LAPIS_1';
      status = 'SESUAI';
    } else if (match.status === 'CAMPURAN' && match.categories.length >= 2) {
      // Never collapse mixed descriptions via Layer B; keep flagged for split review
      const labels = match.categories.map(c => CATEGORY_MAP[c].label).join(', ');
      kategori = SPECIAL_CATEGORY_LABELS.CAMPURAN_PERLU_CEK;
      finalKet = ket ? `[${labels}] ${ket}` : `[${labels}]`;
      sumber = 'TEKS_LAPIS_1';
      status = 'PERLU_CEK';
    } else {
      // Priority 3 (Layer B): Token & bigram statistical similarity from MANUAL history
      const layerBPred = ket ? predictLayerBTokenSimilarity(ket, learningModel) : null;
      if (layerBPred) {
        kategori = layerBPred.label;
        sumber = 'BELAJAR_MANUAL';
        status = 'SESUAI';
      }
    }
  }

  return [
    {
      kategoriId: makeKategoriId(),
      itemId: String(item.id || '').trim(),
      requestUid: String(item.requestId || '').trim(),
      tanggal: normalizeDateYmd(item.tanggalPenggunaan),
      keterangan: finalKet.slice(0, 500),
      nominal,
      kategori,
      sumber,
      status,
      updatedAt
    }
  ];
}

export function buildKategoriRowsFromNonBbmEvaluation(
  item: UsageReportItem,
  evaluation: NonBbmVerificationEvaluation,
  learningModel?: KategoriLearningModel | null
): KategoriLaporanRow[] {
  if (isBbmItemPrefixOrFlag(item)) {
    return buildKategoriRowsForBbmItem(item);
  }

  const validSubItems = Array.isArray(evaluation?.items)
    ? evaluation.items.filter(it => !it.isPartialEdge && (Number(it.nominal) || 0) > 0)
    : [];

  if (validSubItems.length === 0) {
    return buildKategoriRowsFromLayer1Fallback(item, learningModel);
  }

  const nominalInput = Math.max(0, Math.round(Number(item.nominal) || 0));
  const totalNota = validSubItems.reduce(
    (sum, sub) => sum + Math.max(0, Math.round(Number(sub.nominal) || 0)),
    0
  );
  const diff = nominalInput - totalNota;
  const hasMismatch = nominalInput > 0 && Math.abs(diff) > 100;
  const itemStatus: KategoriLaporanRow['status'] = hasMismatch ? 'SELISIH' : 'SESUAI';
  const updatedAt = nowJakartaTimestamp();
  const baseKet = String(item.keterangan || '').trim();
  const fallbackTanggal = normalizeDateYmd(item.tanggalPenggunaan);

  const rows: KategoriLaporanRow[] = validSubItems.map(sub => {
    const subNominal = Math.max(0, Math.round(Number(sub.nominal) || 0));
    const subKetRaw = String(sub.jenis || '').trim();
    const isGenericJenis = !subKetRaw || /^bon\s*\/?\s*nota$/i.test(subKetRaw);
    const subText = `${subKetRaw} ${sub.catatan || ''}`.trim();

    // Resolve category:
    // 1. Toll receipts always map to TOLL
    // 2. Strong company-wide Layer A manual policy (>=2 corrections, >=85% agreement) for single non-toll receipt
    // 3. Explicit AI category -> Layer A -> Layer 1 text rules -> Layer B token similarity
    let code = sub.isToll ? 'TOLL' : normalizeExpenseCategoryCode(sub.kategori);
    if (!sub.isToll && validSubItems.length === 1 && learningModel && baseKet) {
      const strongPolicy = predictLayerAExact(baseKet, learningModel, {
        minSupportCount: 2,
        minDominance: 0.85
      });
      if (strongPolicy && strongPolicy.code !== 'LAINNYA') {
        code = strongPolicy.code;
      }
    }

    if (!code || code === 'LAINNYA') {
      const layerASub =
        (subText ? predictLayerAExact(subText, learningModel) : null) ||
        (validSubItems.length === 1 && baseKet
          ? predictLayerAExact(baseKet, learningModel)
          : null);
      if (layerASub && layerASub.code !== 'LAINNYA') {
        code = layerASub.code;
      } else {
        const subMatch = classifyTextWithRules(subText, LAYER1_RULES);
        if (subMatch.categories.length === 1) {
          code = subMatch.categories[0];
        } else if (validSubItems.length === 1 && baseKet) {
          const parentMatch = classifyTextWithRules(baseKet, LAYER1_RULES);
          if (parentMatch.categories.length === 1) {
            code = parentMatch.categories[0];
          }
        }
      }
    }

    if (!code || code === 'LAINNYA') {
      const layerBSub =
        (subText ? predictLayerBTokenSimilarity(subText, learningModel) : null) ||
        (validSubItems.length === 1 && baseKet
          ? predictLayerBTokenSimilarity(baseKet, learningModel)
          : null);
      if (layerBSub) {
        code = layerBSub.code;
      }
    }

    const kategoriLabel = getExpenseCategoryLabel(code || 'LAINNYA');
    const rowKet = isGenericJenis
      ? baseKet || subKetRaw || 'Nota pengeluaran'
      : baseKet && validSubItems.length === 1 && !subKetRaw.toLowerCase().includes(baseKet.toLowerCase())
      ? `${subKetRaw} — ${baseKet}`
      : subKetRaw;

    return {
      kategoriId: makeKategoriId(),
      itemId: String(item.id || '').trim(),
      requestUid: String(item.requestId || '').trim(),
      tanggal: normalizeDateYmd(sub.tanggal) || fallbackTanggal,
      keterangan: rowKet.slice(0, 500),
      nominal: subNominal,
      kategori: kategoriLabel,
      sumber: 'AI_FOTO',
      status: itemStatus,
      updatedAt
    };
  });

  // Keep sum of rows matched to Laporan.Nominal when AI missed part of a frame
  if (nominalInput > 0 && diff > 100) {
    rows.push({
      kategoriId: makeKategoriId(),
      itemId: String(item.id || '').trim(),
      requestUid: String(item.requestId || '').trim(),
      tanggal: fallbackTanggal,
      keterangan: `Selisih nota belum terbaca AI (${baseKet || '-'})`.slice(0, 500),
      nominal: diff,
      kategori: SPECIAL_CATEGORY_LABELS.SELISIH_PERLU_CEK,
      sumber: 'AI_FOTO',
      status: 'SELISIH',
      updatedAt
    });
  }

  return rows;
}

async function fetchKategoriSpreadsheetMeta(
  token: string,
  spreadsheetId: string,
  options?: { forceRefresh?: boolean; skipSharedCache?: boolean }
): Promise<{ exists: boolean; sheetId?: number }> {
  const forceRefresh = Boolean(options?.forceRefresh);
  if (!forceRefresh && !options?.skipSharedCache) {
    const shared = await getSharedServerCache<SharedKategoriMeta>(
      getKategoriMetaSharedCacheKey(spreadsheetId)
    );
    if (shared?.data) {
      const hasValidEnsured =
        typeof shared.data.ensuredAt === 'number' &&
        Date.now() - shared.data.ensuredAt < KATEGORI_ENSURED_TTL_MS;
      const hasValidSheetId =
        typeof shared.data.sheetId === 'number' && Number.isFinite(shared.data.sheetId);
      if (hasValidEnsured) {
        loadEnsuredSheetsFromTmp();
        ensuredSheetsMap.set(spreadsheetId, shared.data.ensuredAt!);
        persistEnsuredSheetsToTmp();
      }
      if (hasValidSheetId) {
        kategoriSheetIdCache.set(spreadsheetId, shared.data.sheetId!);
      }
      if (hasValidEnsured || hasValidSheetId) {
        return {
          exists: true,
          ...(hasValidSheetId ? { sheetId: shared.data.sheetId } : {})
        };
      }
    }
  }

  const flightKey = `${spreadsheetId}:${forceRefresh ? 'force' : 'normal'}`;
  const existingFlight = inFlightKategoriMetaReads.get(flightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const fetchPromise = (async (): Promise<{ exists: boolean; sheetId?: number }> => {
    const metaRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=${encodeURIComponent(
        'sheets(properties(sheetId,title))'
      )}`,
      {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000)
      }
    );
    if (!metaRes.ok) {
      const text = await metaRes.text().catch(() => '');
      throw new Error(`Gagal memeriksa metadata Spreadsheet [${metaRes.status}]: ${text.slice(0, 200)}`);
    }
    const metaJson: any = await metaRes.json().catch(() => null);
    const sheets: any[] = Array.isArray(metaJson?.sheets) ? metaJson.sheets : [];
    const targetNorm = KATEGORI_LAPORAN_SHEET.toLowerCase();
    const matched = sheets.find(
      s => String(s?.properties?.title || '').trim().toLowerCase() === targetNorm
    );
    if (!matched) {
      return { exists: false };
    }
    const sheetId =
      typeof matched.properties?.sheetId === 'number' ? matched.properties.sheetId : undefined;
    if (typeof sheetId === 'number') {
      kategoriSheetIdCache.set(spreadsheetId, sheetId);
      const ensuredTs = ensuredSheetsMap.get(spreadsheetId);
      void setSharedServerCache<SharedKategoriMeta>(
        getKategoriMetaSharedCacheKey(spreadsheetId),
        {
          ...(typeof ensuredTs === 'number' ? { ensuredAt: ensuredTs } : {}),
          sheetId
        },
        KATEGORI_META_SHARED_TTL_MS
      );
    }
    return { exists: true, sheetId };
  })();

  inFlightKategoriMetaReads.set(flightKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inFlightKategoriMetaReads.get(flightKey) === fetchPromise) {
      inFlightKategoriMetaReads.delete(flightKey);
    }
  }
}

async function checkSheetExists(token: string, spreadsheetId: string): Promise<boolean> {
  if (isKategoriSheetMarkedEnsured(spreadsheetId)) return true;
  const meta = await fetchKategoriSpreadsheetMeta(token, spreadsheetId);
  return meta.exists;
}

async function putKategoriHeaders(token: string, spreadsheetId: string): Promise<void> {
  const putHeaderRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${KATEGORI_LAPORAN_SHEET}!A1:J1`)}?valueInputOption=RAW`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        range: `${KATEGORI_LAPORAN_SHEET}!A1:J1`,
        majorDimension: 'ROWS',
        values: [KATEGORI_LAPORAN_HEADERS]
      }),
      signal: AbortSignal.timeout(8000)
    }
  );
  if (!putHeaderRes.ok) {
    const errText = await putHeaderRes.text().catch(() => '');
    throw new Error(`Gagal menulis header ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
  }
}

export async function ensureKategoriLaporanSheet(
  token: string,
  spreadsheetId: string
): Promise<void> {
  if (!spreadsheetId) throw new Error('Spreadsheet ID tidak valid.');
  if (isKategoriSheetMarkedEnsured(spreadsheetId)) return;

  let resolvedSheetId = kategoriSheetIdCache.get(spreadsheetId);
  const exists = await checkSheetExists(token, spreadsheetId);
  if (exists && isKategoriSheetMarkedEnsured(spreadsheetId)) {
    return;
  }
  resolvedSheetId = kategoriSheetIdCache.get(spreadsheetId);

  if (!exists) {
    const addRes = await fetch(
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
              addSheet: {
                properties: {
                  title: KATEGORI_LAPORAN_SHEET
                }
              }
            }
          ]
        }),
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!addRes.ok) {
      const errText = await addRes.text().catch(() => '');
      // Ignore race if sheet was already created concurrently
      if (!/already exists/i.test(errText)) {
        throw new Error(`Gagal membuat sheet ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
      }
    } else {
      const addJson: any = await addRes.json().catch(() => null);
      const createdId = addJson?.replies?.[0]?.addSheet?.properties?.sheetId;
      if (typeof createdId === 'number') {
        resolvedSheetId = createdId;
      }
    }
  }

  // Ensure row 1 headers exist
  const headCheckRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${KATEGORI_LAPORAN_SHEET}!A1:J1`)}`,
    {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000)
    }
  );
  const headJson: any = headCheckRes.ok ? await headCheckRes.json() : null;
  const firstRow: any[] = Array.isArray(headJson?.values?.[0]) ? headJson.values[0] : [];

  if (firstRow.length === 0 || String(firstRow[0] || '').trim().toLowerCase() !== 'kategoriid') {
    await putKategoriHeaders(token, spreadsheetId);
  }

  markKategoriSheetEnsured(spreadsheetId, resolvedSheetId);
}

/**
 * Reads KategoriLaporan!A:J directly first (saving 2 API calls on cold starts) and verifies
 * row-1 headers in-band. Falls back to creating the sheet/headers only on HTTP 400 missing-tab errors.
 */
async function fetchKategoriRangeWithLazyEnsure(
  token: string,
  spreadsheetId: string
): Promise<any[][]> {
  const readUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
    `${KATEGORI_LAPORAN_SHEET}!A:J`
  )}?valueRenderOption=UNFORMATTED_VALUE`;

  let res = await fetch(readUrl, {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000)
  });

  if (res.status === 400) {
    unmarkKategoriSheetEnsured(spreadsheetId);
    await ensureKategoriLaporanSheet(token, spreadsheetId);
    res = await fetch(readUrl, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000)
    });
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gagal membaca ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
  }

  const json: any = await res.json();
  const rawValues: any[][] = Array.isArray(json?.values) ? json.values : [];

  if (!isKategoriSheetMarkedEnsured(spreadsheetId)) {
    const firstRow = Array.isArray(rawValues[0]) ? rawValues[0] : [];
    if (firstRow.length === 0 || String(firstRow[0] || '').trim().toLowerCase() !== 'kategoriid') {
      await putKategoriHeaders(token, spreadsheetId);
    }
    markKategoriSheetEnsured(spreadsheetId);
  }

  return rawValues;
}

/**
 * Computes the last non-empty 1-indexed row across columns A:J (minimum 1 for header),
 * optionally excluding row numbers that were just cleared in the current operation.
 */
export function computeLastNonEmptyRowExcluding(
  rawValues: any[][],
  excludedRowNums?: Set<number>
): number {
  let lastRow = 1;
  if (!Array.isArray(rawValues)) return lastRow;
  for (let i = 0; i < rawValues.length; i++) {
    const rowNum = i + 1;
    if (excludedRowNums?.has(rowNum)) continue;
    const row = rawValues[i];
    if (!Array.isArray(row)) continue;
    const hasAnyValue = row.some(cell => String(cell ?? '').trim() !== '');
    if (hasAnyValue) {
      lastRow = rowNum;
    }
  }
  return lastRow;
}

/**
 * Finds 1-indexed row numbers strictly between Row 2 and the last non-empty row
 * where every single cell across A:J is empty/whitespace. Row 1 (header) is never included.
 */
export function findTrulyEmptyRowNums(
  rawValues: any[][],
  excludedRowNums?: Set<number>
): number[] {
  if (!Array.isArray(rawValues) || rawValues.length <= 2) return [];
  const lastDataRow = computeLastNonEmptyRowExcluding(rawValues);
  if (lastDataRow <= 2) return [];

  const emptyRows: number[] = [];
  for (let i = 1; i < lastDataRow - 1; i++) {
    const rowNum = i + 1;
    if (rowNum <= 1) continue;
    if (excludedRowNums?.has(rowNum)) continue;
    const row = rawValues[i];
    const hasAnyValue = Array.isArray(row) && row.some(cell => String(cell ?? '').trim() !== '');
    if (!hasAnyValue) {
      emptyRows.push(rowNum);
    }
  }
  return emptyRows;
}

/**
 * Builds atomic Google Sheets deleteDimension requests strictly ordered from bottom to top
 * (descending row indices), merged into contiguous ranges. Row 1 (header) is strictly protected.
 */
export function buildDeleteDimensionRequests(
  sheetId: number,
  rowNums: number[]
): Array<{
  deleteDimension: {
    range: { sheetId: number; dimension: 'ROWS'; startIndex: number; endIndex: number };
  };
}> {
  if (!Number.isInteger(sheetId) || !Array.isArray(rowNums) || rowNums.length === 0) {
    return [];
  }

  const validUniqueDesc = Array.from(
    new Set(
      rowNums
        .map(n => Math.floor(Number(n)))
        .filter(n => Number.isFinite(n) && n >= 2)
    )
  ).sort((a, b) => b - a);

  if (validUniqueDesc.length === 0) return [];

  const requests: Array<{
    deleteDimension: {
      range: { sheetId: number; dimension: 'ROWS'; startIndex: number; endIndex: number };
    };
  }> = [];

  let blockHigh = validUniqueDesc[0];
  let blockLow = validUniqueDesc[0];

  for (let i = 1; i < validUniqueDesc.length; i++) {
    const curr = validUniqueDesc[i];
    if (curr === blockLow - 1) {
      blockLow = curr;
    } else {
      requests.push({
        deleteDimension: {
          range: {
            sheetId,
            dimension: 'ROWS',
            startIndex: blockLow - 1,
            endIndex: blockHigh
          }
        }
      });
      blockHigh = curr;
      blockLow = curr;
    }
  }

  requests.push({
    deleteDimension: {
      range: {
        sheetId,
        dimension: 'ROWS',
        startIndex: blockLow - 1,
        endIndex: blockHigh
      }
    }
  });

  return requests;
}

async function getKategoriSheetId(
  token: string,
  spreadsheetId: string,
  options?: { forceRefresh?: boolean }
): Promise<number> {
  if (!options?.forceRefresh) {
    const cached = kategoriSheetIdCache.get(spreadsheetId);
    if (typeof cached === 'number') return cached;
  }

  const meta = await fetchKategoriSpreadsheetMeta(token, spreadsheetId, {
    forceRefresh: options?.forceRefresh,
    skipSharedCache: options?.forceRefresh
  });
  if (typeof meta.sheetId === 'number') {
    return meta.sheetId;
  }

  // In case shared cache had ensuredAt without sheetId yet, query live once
  if (!options?.forceRefresh) {
    const liveMeta = await fetchKategoriSpreadsheetMeta(token, spreadsheetId, {
      forceRefresh: true,
      skipSharedCache: true
    });
    if (typeof liveMeta.sheetId === 'number') {
      return liveMeta.sheetId;
    }
  }

  throw new Error(`Tab ${KATEGORI_LAPORAN_SHEET} tidak ditemukan pada spreadsheet.`);
}

async function deleteKategoriPhysicalRows(
  token: string,
  spreadsheetId: string,
  rowNums: number[]
): Promise<number> {
  const safeRows = Array.from(
    new Set(
      rowNums
        .map(n => Math.floor(Number(n)))
        .filter(n => Number.isFinite(n) && n >= 2)
    )
  );
  if (safeRows.length === 0) return 0;

  const executeBatch = async (forceRefreshSheetId: boolean) => {
    const sheetId = await getKategoriSheetId(token, spreadsheetId, {
      forceRefresh: forceRefreshSheetId
    });
    const requests = buildDeleteDimensionRequests(sheetId, safeRows);
    if (requests.length === 0) return { ok: true, status: 200, text: '' };

    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ requests }),
        signal: AbortSignal.timeout(15000)
      }
    );
    const text = res.ok ? '' : await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, text };
  };

  let result = await executeBatch(false);
  if (!result.ok && (result.status === 400 || result.status === 404)) {
    // Refresh cached sheetId once in case tab was recreated externally
    kategoriSheetIdCache.delete(spreadsheetId);
    void deleteSharedServerCache(getKategoriMetaSharedCacheKey(spreadsheetId));
    result = await executeBatch(true);
  }
  if (!result.ok) {
    throw new Error(`Gagal menghapus baris fisik ${KATEGORI_LAPORAN_SHEET}: ${result.text.slice(0, 200)}`);
  }
  return safeRows.length;
}

const KATEGORI_BATCH_MAX_RANGES = 40;
const KATEGORI_BATCH_MAX_BYTES = 150 * 1024;
const KATEGORI_TRANSIENT_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

async function updateKategoriRowsInPlace(
  token: string,
  spreadsheetId: string,
  updates: Array<{ sheetRowNum: number; row: KategoriLaporanRow }>
): Promise<void> {
  if (updates.length === 0) return;
  const data = updates.map(({ sheetRowNum, row }) => {
    if (sheetRowNum < 2) {
      throw new Error('Pengaman aktif: menolak penimpaan baris header (baris 1).');
    }
    return {
      range: `${KATEGORI_LAPORAN_SHEET}!A${sheetRowNum}:J${sheetRowNum}`,
      majorDimension: 'ROWS',
      values: [rowToValues(row)]
    };
  });

  const chunks: Array<typeof data> = [];
  let currentChunk: typeof data = [];
  let currentBytes = 64;
  for (const item of data) {
    const itemBytes = JSON.stringify(item).length + 2;
    if (
      currentChunk.length > 0 &&
      (currentChunk.length >= KATEGORI_BATCH_MAX_RANGES ||
        currentBytes + itemBytes > KATEGORI_BATCH_MAX_BYTES)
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
            valueInputOption: 'RAW',
            data: chunk
          }),
          signal: AbortSignal.timeout(15000)
        }
      );

    let res = await sendOnce();
    let retryAttempt = 0;
    while (KATEGORI_TRANSIENT_STATUS_CODES.has(res.status) && retryAttempt < 2) {
      const delayMs = retryAttempt === 0 ? 500 : 1200;
      retryAttempt++;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      res = await sendOnce();
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gagal memperbarui baris ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
    }
  }
}

function scheduleSafeBlankRowCompaction(spreadsheetId: string): void {
  if (!spreadsheetId || inFlightCompactTasks.has(spreadsheetId)) return;
  inFlightCompactTasks.add(spreadsheetId);

  void withSpreadsheetLock(spreadsheetId, async () => {
    try {
      const tokenRes = await getServerAccessToken();
      if (!tokenRes.token) return;
      const freshValues = await fetchKategoriRangeWithLazyEnsure(tokenRes.token, spreadsheetId);
      const emptyRows = findTrulyEmptyRowNums(freshValues);
      if (emptyRows.length === 0) return;
      await deleteKategoriPhysicalRows(tokenRes.token, spreadsheetId, emptyRows);
    } catch (err: any) {
      console.warn(
        '[KategoriLaporan] Non-blocking blank row compaction warning:',
        err?.message || err
      );
    } finally {
      inFlightCompactTasks.delete(spreadsheetId);
    }
  });
}

/**
 * Expands KategoriLaporan's row grid count (and column count if needed) via appendDimension
 * when an append call hits Google Sheets' grid limits (HTTP 400).
 */
async function expandKategoriSheetGridRows(
  token: string,
  spreadsheetId: string,
  rowsToAdd = 500,
  minColumns = KATEGORI_LAPORAN_HEADERS.length
): Promise<boolean> {
  try {
    const metaRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=${encodeURIComponent(
        'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))'
      )}`,
      {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000)
      }
    );
    if (!metaRes.ok) return false;
    const meta: any = await metaRes.json().catch(() => null);
    const sheets: any[] = Array.isArray(meta?.sheets) ? meta.sheets : [];
    const targetNorm = KATEGORI_LAPORAN_SHEET.toLowerCase();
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
        body: JSON.stringify({ requests: batchRequests }),
        signal: AbortSignal.timeout(10000)
      }
    );
    return batchRes.ok;
  } catch {
    return false;
  }
}

const MIN_KATEGORI_TRAILING_EMPTY_ROWS = 50;
const TARGET_KATEGORI_TRAILING_EMPTY_ROWS = 200;
const KATEGORI_GRID_CACHE_TTL_MS = 10 * 60 * 1000;
const kategoriGridRowCountCache = new Map<string, { rowCount: number; checkedAt: number }>();
const inFlightKategoriBufferChecks = new Map<string, Promise<void>>();

function parseEndRow1BasedFromUpdatedRangeKategori(updatedRange?: string): number {
  if (typeof updatedRange !== 'string' || !updatedRange) return 0;
  const rangePart = updatedRange.includes('!') ? updatedRange.split('!').pop() || '' : updatedRange;
  const parts = rangePart.split(':');
  const endPart = parts[parts.length - 1] || '';
  const match = endPart.match(/[A-Z]+(\d+)/i);
  if (!match || !match[1]) return 0;
  const rowNum = parseInt(match[1], 10);
  return Number.isFinite(rowNum) && rowNum >= 1 ? rowNum : 0;
}

async function ensureKategoriTrailingEmptyRows(
  token: string,
  spreadsheetId: string,
  lastWrittenRow1Based: number,
  rowsJustInserted = 0
): Promise<void> {
  if (!token || !spreadsheetId || !Number.isFinite(lastWrittenRow1Based) || lastWrittenRow1Based < 1) {
    return;
  }
  const now = Date.now();
  const cached = kategoriGridRowCountCache.get(spreadsheetId);
  if (cached && now - cached.checkedAt < KATEGORI_GRID_CACHE_TTL_MS) {
    const estimatedRowCount = Math.max(cached.rowCount + Math.max(0, rowsJustInserted), lastWrittenRow1Based);
    cached.rowCount = estimatedRowCount;
    if (estimatedRowCount - lastWrittenRow1Based >= MIN_KATEGORI_TRAILING_EMPTY_ROWS) {
      return;
    }
  }

  const existingFlight = inFlightKategoriBufferChecks.get(spreadsheetId);
  if (existingFlight) {
    return existingFlight;
  }

  const checkPromise = (async () => {
    try {
      const metaRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=${encodeURIComponent(
          'sheets(properties(sheetId,title,gridProperties(rowCount)))'
        )}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10000)
        }
      );
      if (!metaRes.ok) return;
      const meta: any = await metaRes.json().catch(() => null);
      const sheets: any[] = Array.isArray(meta?.sheets) ? meta.sheets : [];
      const matched = sheets.find(
        s => String(s?.properties?.title || '').trim().toLowerCase() === KATEGORI_LAPORAN_SHEET.toLowerCase()
      );
      if (!matched || typeof matched.properties?.sheetId !== 'number') return;

      const currentRowCount = Math.max(0, Number(matched.properties?.gridProperties?.rowCount || 0));
      const emptyRowsBelow = currentRowCount - lastWrittenRow1Based;
      if (emptyRowsBelow >= MIN_KATEGORI_TRAILING_EMPTY_ROWS) {
        kategoriGridRowCountCache.set(spreadsheetId, { rowCount: currentRowCount, checkedAt: Date.now() });
        return;
      }

      const rowsToAdd = Math.max(100, TARGET_KATEGORI_TRAILING_EMPTY_ROWS - Math.max(0, emptyRowsBelow));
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
          }),
          signal: AbortSignal.timeout(10000)
        }
      );
      if (batchRes.ok) {
        kategoriGridRowCountCache.set(spreadsheetId, {
          rowCount: currentRowCount + rowsToAdd,
          checkedAt: Date.now()
        });
      }
    } catch {
      // Non-fatal: data is already written
    }
  })().finally(() => {
    if (inFlightKategoriBufferChecks.get(spreadsheetId) === checkPromise) {
      inFlightKategoriBufferChecks.delete(spreadsheetId);
    }
  });

  inFlightKategoriBufferChecks.set(spreadsheetId, checkPromise);
  await checkPromise;
}

/**
 * Appends rows strictly AFTER the last non-empty row (anchorRow) using insertDataOption=INSERT_ROWS
 * so new rows always land cleanly at the bottom without splitting at cleared gaps or overwriting data.
 * Automatically expands sheet row capacity (+500 rows) on HTTP 400 grid limit errors,
 * and maintains a cached 200-row empty buffer below the last data row.
 */
async function appendKategoriRowsSafe(
  token: string,
  spreadsheetId: string,
  newRows: KategoriLaporanRow[],
  anchorRow: number
): Promise<Response> {
  const safeAnchor = Math.max(1, Math.floor(anchorRow || 1));
  const targetRange = `${KATEGORI_LAPORAN_SHEET}!A${safeAnchor}`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
    targetRange
  )}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const values = newRows.map(rowToValues);
  const doAppend = () =>
    fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        majorDimension: 'ROWS',
        values
      }),
      signal: AbortSignal.timeout(12000)
    });

  let appendRes = await doAppend();
  if (!appendRes.ok && appendRes.status === 400) {
    let errText = '';
    try {
      errText = await appendRes.clone().text();
    } catch {}
    if (/exceeds grid limits|grid limits|max rows|max columns|out of bounds/i.test(errText)) {
      const expanded = await expandKategoriSheetGridRows(
        token,
        spreadsheetId,
        Math.max(500, newRows.length + TARGET_KATEGORI_TRAILING_EMPTY_ROWS),
        KATEGORI_LAPORAN_HEADERS.length
      );
      if (expanded) {
        kategoriGridRowCountCache.delete(spreadsheetId);
        appendRes = await doAppend();
      }
    }
  }

  if (appendRes.ok && newRows.length > 0) {
    let writtenEndRow = safeAnchor + newRows.length;
    try {
      const clonedJson: any = await appendRes.clone().json().catch(() => null);
      const parsedEndRow = parseEndRow1BasedFromUpdatedRangeKategori(clonedJson?.updates?.updatedRange);
      if (parsedEndRow >= 1) {
        writtenEndRow = parsedEndRow;
      }
    } catch {}
    void ensureKategoriTrailingEmptyRows(token, spreadsheetId, writtenEndRow, newRows.length);
  }
  return appendRes;
}

function rowToValues(row: KategoriLaporanRow): Array<string | number> {
  return [
    row.kategoriId,
    row.itemId,
    row.requestUid,
    row.tanggal,
    row.keterangan,
    Math.max(0, Math.round(Number(row.nominal) || 0)),
    row.kategori,
    row.sumber,
    row.status,
    row.updatedAt
  ];
}

function parseValuesToRows(values: any[][]): Array<{ sheetRowNum: number; data: KategoriLaporanRow }> {
  if (!Array.isArray(values) || values.length <= 1) return [];
  const headerRow = Array.isArray(values[0]) ? values[0] : [];
  const colIdx = new Map<string, number>();
  headerRow.forEach((h, i) => {
    const norm = String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (norm && !colIdx.has(norm)) colIdx.set(norm, i);
  });

  const idxOf = (keys: string[], fallback: number) => {
    for (const k of keys) {
      const idx = colIdx.get(k);
      if (idx !== undefined) return idx;
    }
    return fallback;
  };

  const cKatId = idxOf(['kategoriid'], 0);
  const cItemId = idxOf(['itemid', 'itemuid'], 1);
  const cReqUid = idxOf(['requestuid', 'uid'], 2);
  const cTanggal = idxOf(['tanggal', 'tanggalpenggunaan'], 3);
  const cKet = idxOf(['keterangan'], 4);
  const cNominal = idxOf(['nominal'], 5);
  const cKategori = idxOf(['kategori'], 6);
  const cSumber = idxOf(['sumber'], 7);
  const cStatus = idxOf(['status'], 8);
  const cUpdatedAt = idxOf(['updatedat'], 9);

  const parsed: Array<{ sheetRowNum: number; data: KategoriLaporanRow }> = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    if (!Array.isArray(r) || r.length === 0) continue;
    const itemId = String(r[cItemId] || '').trim();
    const kategoriId = String(r[cKatId] || '').trim();
    if (!itemId && !kategoriId) continue;

    parsed.push({
      sheetRowNum: i + 1,
      data: {
        kategoriId: kategoriId || `KAT-ROW-${i + 1}`,
        itemId,
        requestUid: String(r[cReqUid] || '').trim(),
        tanggal: String(r[cTanggal] || '').trim(),
        keterangan: String(r[cKet] || '').trim(),
        nominal: Math.max(0, Math.round(Number(r[cNominal]) || 0)),
        kategori: String(r[cKategori] || '').trim(),
        sumber: String(r[cSumber] || '').trim(),
        status: String(r[cStatus] || '').trim(),
        updatedAt: String(r[cUpdatedAt] || '').trim()
      }
    });
  }
  return parsed;
}

export async function listKategoriLaporanRows(
  spreadsheetId: string,
  options?: { forceRefresh?: boolean }
): Promise<KategoriLaporanRow[]> {
  if (!spreadsheetId) return [];
  const forceRefresh = Boolean(options?.forceRefresh);
  if (!forceRefresh) {
    const cached = kategoriRowsMemoryCache.get(spreadsheetId);
    if (cached && Date.now() - cached.cachedAt < KATEGORI_ROWS_CACHE_TTL_MS) {
      return cached.rows.slice();
    }
    const existingFlight = inFlightKategoriListReads.get(spreadsheetId);
    if (existingFlight) {
      const shared = await existingFlight;
      return shared.slice();
    }
  }

  const readTask = (async () => {
    // L2: Check shared Firestore cache on RAM cold-start when not force-refreshing
    if (!forceRefresh) {
      const shared = await getSharedServerCache<KategoriLaporanRow[]>(
        getKategoriSharedCacheKey(spreadsheetId)
      );
      if (shared && Array.isArray(shared.data)) {
        setKategoriRowsCache(spreadsheetId, shared.data, { skipSharedWrite: true });
        return shared.data;
      }
    }

    // L3: Fetch from Google Sheets and populate both RAM & shared Firestore cache
    const tokenRes = await getServerAccessToken();
    if (!tokenRes.token) {
      throw new Error('Token server Google tidak tersedia.');
    }
    const rawValues = await fetchKategoriRangeWithLazyEnsure(tokenRes.token, spreadsheetId);
    const parsed = parseValuesToRows(rawValues);
    const rows = parsed.map(p => p.data);
    setKategoriRowsCache(spreadsheetId, rows, { immediateSharedWrite: true });

    // Automatically compact pre-existing truly empty interior rows inside the write lock
    // (re-reads fresh sheet inside lock so concurrent writes can never be touched).
    if (findTrulyEmptyRowNums(rawValues).length > 0) {
      scheduleSafeBlankRowCompaction(spreadsheetId);
    }

    return rows;
  })();

  if (!forceRefresh) {
    inFlightKategoriListReads.set(spreadsheetId, readTask);
  }
  try {
    const rows = await readTask;
    return rows.slice();
  } finally {
    if (inFlightKategoriListReads.get(spreadsheetId) === readTask) {
      inFlightKategoriListReads.delete(spreadsheetId);
    }
  }
}

export async function replaceKategoriLaporanRowsForItem(
  spreadsheetId: string,
  itemId: string,
  newRows: KategoriLaporanRow[],
  options?: {
    onlyIfTracked?: boolean;
    forceOverwriteManual?: boolean;
  }
): Promise<{
  success: boolean;
  skipped?: boolean;
  reason?: string;
  writtenCount: number;
}> {
  const cleanItemId = String(itemId || '').trim();
  if (!spreadsheetId || !cleanItemId) {
    return { success: false, skipped: true, reason: 'invalid_params', writtenCount: 0 };
  }

  return withSpreadsheetLock(spreadsheetId, async () => {
    const tokenRes = await getServerAccessToken();
    if (!tokenRes.token) {
      throw new Error('Token server Google tidak tersedia.');
    }
    const token = tokenRes.token;

    const rawValues = await fetchKategoriRangeWithLazyEnsure(token, spreadsheetId);
    const existingAll = parseValuesToRows(rawValues);
    const targetUpper = cleanItemId.toUpperCase();
    const matchingExisting = existingAll
      .filter(entry => entry.data.itemId.toUpperCase() === targetUpper && entry.sheetRowNum >= 2)
      .sort((a, b) => a.sheetRowNum - b.sheetRowNum);

    if (options?.onlyIfTracked && matchingExisting.length === 0) {
      setKategoriRowsCache(spreadsheetId, existingAll.map(e => e.data));
      return { success: true, skipped: true, reason: 'not_tracked', writtenCount: 0 };
    }

    if (
      !options?.forceOverwriteManual &&
      matchingExisting.some(entry => entry.data.sumber.toUpperCase() === 'MANUAL')
    ) {
      setKategoriRowsCache(spreadsheetId, existingAll.map(e => e.data));
      return { success: true, skipped: true, reason: 'manual_preserved', writtenCount: 0 };
    }

    const remainingRows = existingAll
      .filter(entry => entry.data.itemId.toUpperCase() !== targetUpper)
      .map(entry => entry.data);

    const existingEmptyRows = findTrulyEmptyRowNums(rawValues);

    // Case 1: Deleting all rows for this item (physical descending deleteDimension)
    if (newRows.length === 0) {
      const rowsToDelete = [
        ...matchingExisting.map(e => e.sheetRowNum),
        ...existingEmptyRows
      ];
      if (rowsToDelete.length > 0) {
        await deleteKategoriPhysicalRows(token, spreadsheetId, rowsToDelete);
      }
      setKategoriRowsCache(spreadsheetId, remainingRows);
      return { success: true, writtenCount: 0 };
    }

    // Case 2: Exact same row count -> safe in-place batchUpdate (no clear, no delete, no row shift)
    if (matchingExisting.length > 0 && newRows.length === matchingExisting.length) {
      await updateKategoriRowsInPlace(
        token,
        spreadsheetId,
        matchingExisting.map((entry, idx) => ({
          sheetRowNum: entry.sheetRowNum,
          row: newRows[idx]
        }))
      );

      // Compact pre-existing empty interior rows after in-place update succeeds (non-blocking)
      if (existingEmptyRows.length > 0) {
        try {
          await deleteKategoriPhysicalRows(token, spreadsheetId, existingEmptyRows);
        } catch (compactErr: any) {
          console.warn(
            '[KategoriLaporan] Non-blocking compaction after in-place update warning:',
            compactErr?.message || compactErr
          );
        }
      }

      setKategoriRowsCache(spreadsheetId, [...remainingRows, ...newRows]);
      return { success: true, writtenCount: newRows.length };
    }

    // Case 3: New item OR row count changed -> WRITE FIRST (append strictly below last non-empty row),
    // then atomically DELETE old rows + any pre-existing empty interior rows in descending order.
    const anchorRow = computeLastNonEmptyRowExcluding(rawValues);
    const appendRes = await appendKategoriRowsSafe(token, spreadsheetId, newRows, anchorRow);

    if (!appendRes.ok) {
      const errText = await appendRes.text().catch(() => '');
      throw new Error(`Gagal menambahkan baris ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
    }

    const oldRowNums = matchingExisting.map(e => e.sheetRowNum);
    const rowsToDeleteAfterWrite = [...oldRowNums, ...existingEmptyRows];
    if (rowsToDeleteAfterWrite.length > 0) {
      if (oldRowNums.length > 0) {
        await deleteKategoriPhysicalRows(token, spreadsheetId, rowsToDeleteAfterWrite);
      } else {
        // Pure insert: compaction of old empty rows is best-effort and non-blocking
        try {
          await deleteKategoriPhysicalRows(token, spreadsheetId, existingEmptyRows);
        } catch (compactErr: any) {
          console.warn(
            '[KategoriLaporan] Non-blocking compaction after insert warning:',
            compactErr?.message || compactErr
          );
        }
      }
    }

    setKategoriRowsCache(spreadsheetId, [...remainingRows, ...newRows]);
    return { success: true, writtenCount: newRows.length };
  });
}

export async function deleteKategoriLaporanRows(
  spreadsheetId: string,
  params: { itemId?: string; requestUid?: string }
): Promise<{ success: boolean; clearedCount: number }> {
  const cleanItemId = String(params.itemId || '').trim().toUpperCase();
  const cleanReqUid = String(params.requestUid || '').trim().toUpperCase();
  if (!spreadsheetId || (!cleanItemId && !cleanReqUid)) {
    return { success: false, clearedCount: 0 };
  }

  return withSpreadsheetLock(spreadsheetId, async () => {
    const tokenRes = await getServerAccessToken();
    if (!tokenRes.token) {
      throw new Error('Token server Google tidak tersedia.');
    }
    const token = tokenRes.token;

    const readRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${KATEGORI_LAPORAN_SHEET}!A:J`)}?valueRenderOption=UNFORMATTED_VALUE`,
      {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(12000)
      }
    );

    if (readRes.status === 400) {
      // Sheet tab does not exist yet — nothing to delete
      unmarkKategoriSheetEnsured(spreadsheetId);
      kategoriSheetIdCache.delete(spreadsheetId);
      setKategoriRowsCache(spreadsheetId, []);
      return { success: true, clearedCount: 0 };
    }

    if (!readRes.ok) {
      const errText = await readRes.text().catch(() => '');
      throw new Error(`Gagal membaca ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
    }

    markKategoriSheetEnsured(spreadsheetId);
    const readJson: any = await readRes.json();
    const rawValues: any[][] = Array.isArray(readJson?.values) ? readJson.values : [];
    const existingAll = parseValuesToRows(rawValues);
    const matched = existingAll.filter(entry => {
      if (entry.sheetRowNum < 2) return false;
      if (cleanItemId && entry.data.itemId.toUpperCase() === cleanItemId) return true;
      if (cleanReqUid && entry.data.requestUid.toUpperCase() === cleanReqUid) return true;
      return false;
    });

    const matchedRowSet = new Set<number>(matched.map(entry => entry.sheetRowNum));
    const existingEmptyRows = findTrulyEmptyRowNums(rawValues, matchedRowSet);
    const rowsToDelete = [...matchedRowSet, ...existingEmptyRows];

    if (rowsToDelete.length === 0) {
      setKategoriRowsCache(spreadsheetId, existingAll.map(e => e.data));
      return { success: true, clearedCount: 0 };
    }

    await deleteKategoriPhysicalRows(token, spreadsheetId, rowsToDelete);

    const remainingRows = existingAll
      .filter(entry => {
        if (cleanItemId && entry.data.itemId.toUpperCase() === cleanItemId) return false;
        if (cleanReqUid && entry.data.requestUid.toUpperCase() === cleanReqUid) return false;
        return true;
      })
      .map(entry => entry.data);
    setKategoriRowsCache(spreadsheetId, remainingRows);

    return { success: true, clearedCount: matched.length };
  });
}

export async function syncKategoriLaporanForUsageItem(
  spreadsheetId: string,
  item: UsageReportItem,
  options?: {
    mode?: 'AUTO' | 'BBM' | 'LAYER1_FALLBACK';
    evaluation?: NonBbmVerificationEvaluation | null;
    onlyIfTracked?: boolean;
    forceOverwriteManual?: boolean;
  }
): Promise<{
  success: boolean;
  skipped?: boolean;
  reason?: string;
  writtenCount: number;
  rows: KategoriLaporanRow[];
}> {
  const mode = options?.mode || 'AUTO';
  let rows: KategoriLaporanRow[];

  if (mode === 'BBM' || isBbmItemPrefixOrFlag(item)) {
    rows = buildKategoriRowsForBbmItem(item);
  } else {
    const learningModel = await getKategoriLearningModel(spreadsheetId);
    if (options?.evaluation) {
      rows = buildKategoriRowsFromNonBbmEvaluation(item, options.evaluation, learningModel);
    } else if (item.nonBbmDetail) {
      try {
        const parsed = JSON.parse(item.nonBbmDetail);
        if (Array.isArray(parsed?.items) && parsed.items.length > 0) {
          const pseudoEval: NonBbmVerificationEvaluation = {
            nonBbmVerified: item.nonBbmVerified || item.bbmVerified || '',
            isMatched: Number(parsed?.selisih || 0) === 0,
            totalNota: Number(parsed?.totalNota || 0),
            nominalInput: Number(item.nominal || parsed?.nominalInput || 0),
            selisih: Number(parsed?.selisih || 0),
            receiptCount: parsed.items.length,
            hasHandwritten: Boolean(parsed?.hasHandwritten),
            items: parsed.items,
            summary: String(parsed?.summary || '')
          };
          rows = buildKategoriRowsFromNonBbmEvaluation(item, pseudoEval, learningModel);
        } else {
          rows = buildKategoriRowsFromLayer1Fallback(item, learningModel);
        }
      } catch {
        rows = buildKategoriRowsFromLayer1Fallback(item, learningModel);
      }
    } else {
      rows = buildKategoriRowsFromLayer1Fallback(item, learningModel);
    }
  }

  const res = await replaceKategoriLaporanRowsForItem(
    spreadsheetId,
    item.id,
    rows,
    {
      onlyIfTracked: options?.onlyIfTracked,
      forceOverwriteManual: options?.forceOverwriteManual
    }
  );

  return {
    ...res,
    rows
  };
}

export function buildManualKategoriRows(
  item: { id: string; requestId: string; tanggalPenggunaan?: string; nominal?: number },
  entries: Array<{ keterangan: string; nominal: number; kategori: string }>,
  sumber: 'MANUAL' | 'AI_FOTO' = 'MANUAL'
): KategoriLaporanRow[] {
  const updatedAt = nowJakartaTimestamp();
  const baseTanggal = normalizeDateYmd(item.tanggalPenggunaan);
  const cleanEntries = entries
    .map(e => ({
      keterangan: String(e.keterangan || '').trim().slice(0, 500) || '-',
      nominal: Math.max(0, Math.round(Number(e.nominal) || 0)),
      kategori: getExpenseCategoryLabel(e.kategori)
    }))
    .filter(e => e.nominal > 0);

  const sum = cleanEntries.reduce((s, e) => s + e.nominal, 0);
  const expected = Math.max(0, Math.round(Number(item.nominal) || 0));
  const status: KategoriLaporanRow['status'] =
    expected > 0 && Math.abs(sum - expected) > 100 ? 'SELISIH' : 'SESUAI';

  return cleanEntries.map(e => ({
    kategoriId: makeKategoriId(),
    itemId: String(item.id || '').trim(),
    requestUid: String(item.requestId || '').trim(),
    tanggal: baseTanggal,
    keterangan: e.keterangan,
    nominal: e.nominal,
    kategori: e.kategori,
    sumber,
    status,
    updatedAt
  }));
}
