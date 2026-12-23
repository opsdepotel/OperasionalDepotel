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
 *   H: Sumber      (AUTO_BBM | AI_FOTO | TEKS_LAPIS_1 | MANUAL)
 *   I: Status      (SESUAI | SELISIH | PERLU_CEK)
 *   J: UpdatedAt
 */

import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import {
  CATEGORY_MAP,
  SPECIAL_CATEGORY_LABELS,
  classifyTextWithRules,
  compileCategoryRules,
  getExpenseCategoryLabel,
  normalizeExpenseCategoryCode
} from '../lib/expenseCategoryRules.js';
import type { NonBbmVerificationEvaluation } from '../lib/nonBbmReceiptVerificationLogic.js';
import type { KategoriLaporanRow, UsageReportItem } from '../types.js';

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

const ensuredSheetsSet = new Set<string>();
const sheetLocks = new Map<string, Promise<unknown>>();
const LAYER1_RULES = compileCategoryRules();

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

export function buildKategoriRowsFromLayer1Fallback(item: UsageReportItem): KategoriLaporanRow[] {
  if (isBbmItemPrefixOrFlag(item)) {
    return buildKategoriRowsForBbmItem(item);
  }

  const nominal = Math.max(0, Math.round(Number(item.nominal) || 0));
  const updatedAt = nowJakartaTimestamp();
  const ket = String(item.keterangan || '').trim();
  const match = classifyTextWithRules(ket, LAYER1_RULES);

  let kategori: string = SPECIAL_CATEGORY_LABELS.BELUM_TERKATEGORI;
  let status: KategoriLaporanRow['status'] = 'PERLU_CEK';
  let finalKet = ket || '-';

  if (match.status === 'TUNGGAL' && match.categories.length === 1) {
    kategori = CATEGORY_MAP[match.categories[0]].label;
    status = 'SESUAI';
  } else if (match.status === 'CAMPURAN' && match.categories.length >= 2) {
    const labels = match.categories.map(c => CATEGORY_MAP[c].label).join(', ');
    kategori = SPECIAL_CATEGORY_LABELS.CAMPURAN_PERLU_CEK;
    finalKet = ket ? `[${labels}] ${ket}` : `[${labels}]`;
    status = 'PERLU_CEK';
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
      sumber: 'TEKS_LAPIS_1',
      status,
      updatedAt
    }
  ];
}

export function buildKategoriRowsFromNonBbmEvaluation(
  item: UsageReportItem,
  evaluation: NonBbmVerificationEvaluation
): KategoriLaporanRow[] {
  if (isBbmItemPrefixOrFlag(item)) {
    return buildKategoriRowsForBbmItem(item);
  }

  const validSubItems = Array.isArray(evaluation?.items)
    ? evaluation.items.filter(it => !it.isPartialEdge && (Number(it.nominal) || 0) > 0)
    : [];

  if (validSubItems.length === 0) {
    return buildKategoriRowsFromLayer1Fallback(item);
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

    // Resolve category: explicit sub.kategori -> infer from sub-item text -> infer from parent keterangan if single receipt
    let code = sub.isToll ? 'TOLL' : normalizeExpenseCategoryCode(sub.kategori);
    if (!code || code === 'LAINNYA') {
      const subText = `${subKetRaw} ${sub.catatan || ''}`.trim();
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

async function checkSheetExists(token: string, spreadsheetId: string): Promise<boolean> {
  if (ensuredSheetsSet.has(spreadsheetId)) return true;

  const metaRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties.title`,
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
  const metaJson: any = await metaRes.json();
  const titles: string[] = Array.isArray(metaJson?.sheets)
    ? metaJson.sheets.map((s: any) => String(s?.properties?.title || ''))
    : [];
  const exists = titles.includes(KATEGORI_LAPORAN_SHEET);
  if (exists) {
    ensuredSheetsSet.add(spreadsheetId);
  }
  return exists;
}

export async function ensureKategoriLaporanSheet(
  token: string,
  spreadsheetId: string
): Promise<void> {
  if (!spreadsheetId) throw new Error('Spreadsheet ID tidak valid.');
  if (ensuredSheetsSet.has(spreadsheetId)) return;

  const exists = await checkSheetExists(token, spreadsheetId);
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

  ensuredSheetsSet.add(spreadsheetId);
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
  spreadsheetId: string
): Promise<KategoriLaporanRow[]> {
  const tokenRes = await getServerAccessToken();
  if (!tokenRes.token) {
    throw new Error('Token server Google tidak tersedia.');
  }
  const token = tokenRes.token;

  await ensureKategoriLaporanSheet(token, spreadsheetId);

  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${KATEGORI_LAPORAN_SHEET}!A:J`)}?valueRenderOption=UNFORMATTED_VALUE`,
    {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Gagal membaca ${KATEGORI_LAPORAN_SHEET}: ${text.slice(0, 200)}`);
  }

  const json: any = await res.json();
  const parsed = parseValuesToRows(json?.values || []);
  return parsed.map(p => p.data);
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

    await ensureKategoriLaporanSheet(token, spreadsheetId);

    const readRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${KATEGORI_LAPORAN_SHEET}!A:J`)}?valueRenderOption=UNFORMATTED_VALUE`,
      {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!readRes.ok) {
      const errText = await readRes.text().catch(() => '');
      throw new Error(`Gagal membaca ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
    }

    const readJson: any = await readRes.json();
    const existingAll = parseValuesToRows(readJson?.values || []);
    const targetUpper = cleanItemId.toUpperCase();
    const matchingExisting = existingAll.filter(
      entry => entry.data.itemId.toUpperCase() === targetUpper
    );

    if (options?.onlyIfTracked && matchingExisting.length === 0) {
      return { success: true, skipped: true, reason: 'not_tracked', writtenCount: 0 };
    }

    if (
      !options?.forceOverwriteManual &&
      matchingExisting.some(entry => entry.data.sumber.toUpperCase() === 'MANUAL')
    ) {
      return { success: true, skipped: true, reason: 'manual_preserved', writtenCount: 0 };
    }

    if (matchingExisting.length > 0) {
      const rangesToClear = matchingExisting.map(
        entry => `${KATEGORI_LAPORAN_SHEET}!A${entry.sheetRowNum}:J${entry.sheetRowNum}`
      );
      const clearRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchClear`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ ranges: rangesToClear }),
          signal: AbortSignal.timeout(12000)
        }
      );
      if (!clearRes.ok) {
        const errText = await clearRes.text().catch(() => '');
        throw new Error(`Gagal membersihkan baris lama ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
      }
    }

    if (newRows.length === 0) {
      return { success: true, writtenCount: 0 };
    }

    const appendRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${KATEGORI_LAPORAN_SHEET}!A1:J1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          majorDimension: 'ROWS',
          values: newRows.map(rowToValues)
        }),
        signal: AbortSignal.timeout(12000)
      }
    );

    if (!appendRes.ok) {
      const errText = await appendRes.text().catch(() => '');
      throw new Error(`Gagal menambahkan baris ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
    }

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

    const exists = await checkSheetExists(token, spreadsheetId);
    if (!exists) {
      return { success: true, clearedCount: 0 };
    }

    const readRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${KATEGORI_LAPORAN_SHEET}!A:J`)}?valueRenderOption=UNFORMATTED_VALUE`,
      {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(12000)
      }
    );

    if (!readRes.ok) {
      const errText = await readRes.text().catch(() => '');
      throw new Error(`Gagal membaca ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
    }

    const readJson: any = await readRes.json();
    const existingAll = parseValuesToRows(readJson?.values || []);
    const matched = existingAll.filter(entry => {
      if (cleanItemId && entry.data.itemId.toUpperCase() === cleanItemId) return true;
      if (cleanReqUid && entry.data.requestUid.toUpperCase() === cleanReqUid) return true;
      return false;
    });

    if (matched.length === 0) {
      return { success: true, clearedCount: 0 };
    }

    const rangesToClear = matched.map(
      entry => `${KATEGORI_LAPORAN_SHEET}!A${entry.sheetRowNum}:J${entry.sheetRowNum}`
    );
    const clearRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchClear`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ ranges: rangesToClear }),
        signal: AbortSignal.timeout(12000)
      }
    );

    if (!clearRes.ok) {
      const errText = await clearRes.text().catch(() => '');
      throw new Error(`Gagal menghapus baris ${KATEGORI_LAPORAN_SHEET}: ${errText.slice(0, 200)}`);
    }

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
  } else if (options?.evaluation) {
    rows = buildKategoriRowsFromNonBbmEvaluation(item, options.evaluation);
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
        rows = buildKategoriRowsFromNonBbmEvaluation(item, pseudoEval);
      } else {
        rows = buildKategoriRowsFromLayer1Fallback(item);
      }
    } catch {
      rows = buildKategoriRowsFromLayer1Fallback(item);
    }
  } else {
    rows = buildKategoriRowsFromLayer1Fallback(item);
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
