/**
 * Pure Non-BBM Receipt AI Verification Logic (Multi-Receipt & Mixed Printed/Handwritten Support)
 * Shared safely between server (/api/ai/verify-non-bbm-receipt) and client (Administrator Dashboard).
 *
 * CRITICAL ARITHMETIC RULE:
 * AI extracts each individual receipt's nominal into `items[]`.
 * Total amount is ALWAYS summed deterministically in TypeScript (`totalNota`) rather than trusting LLM math.
 */

export interface NonBbmReceiptSubItem {
  jenis: string;
  tanggal: string;
  nominal: number;
  isHandwritten: boolean;
  catatan: string;
}

export interface ExtractedNonBbmReceiptData {
  isReceiptReadable: boolean;
  confidence: number;
  receiptCount: number;
  hasHandwritten: boolean;
  items: NonBbmReceiptSubItem[];
  summary: string;
}

export interface NonBbmVerificationEvaluation {
  nonBbmVerified: string;
  isMatched: boolean;
  totalNota: number;
  nominalInput: number;
  selisih: number;
  receiptCount: number;
  hasHandwritten: boolean;
  items: NonBbmReceiptSubItem[];
  summary: string;
}

export interface NonBbmPersistedDetail {
  totalNota: number;
  nominalInput: number;
  selisih: number;
  receiptCount: number;
  hasHandwritten: boolean;
  items: NonBbmReceiptSubItem[];
  modelUsed: string;
  escalated: boolean;
  confidence: number;
  summary: string;
  checkedAt: string;
}

/**
 * Safely parses numeric Rupiah values from raw AI output (numbers or formatted strings like "Rp 17.500").
 */
export function parseNonBbmNominal(raw: any): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? Math.round(raw) : 0;
  }
  const str = String(raw ?? '').trim();
  if (!str) return 0;

  let cleaned = str.replace(/[^0-9.,]/g, '');
  if (!cleaned) return 0;

  // Indonesian format: "17.500" or "1.250.000,00"
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(cleaned)) {
    cleaned = cleaned.replace(/\./g, '').replace(/,\d{1,2}$/, '');
  } else if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(cleaned)) {
    cleaned = cleaned.replace(/,/g, '').replace(/\.\d{1,2}$/, '');
  } else {
    cleaned = cleaned.replace(/[.,]\d{1,2}$/, '').replace(/[^0-9]/g, '');
  }

  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

export function sanitizeExtractedNonBbmReceiptData(raw: any): ExtractedNonBbmReceiptData {
  const safe = raw && typeof raw === 'object' ? raw : {};

  const rawItems: any[] = Array.isArray(safe.items) ? safe.items : [];
  const items: NonBbmReceiptSubItem[] = rawItems
    .map((entry: any) => {
      const obj = entry && typeof entry === 'object' ? entry : {};
      const nominal = parseNonBbmNominal(obj.nominal);
      return {
        jenis: String(obj.jenis || '').trim().slice(0, 80) || 'Bon / Nota',
        tanggal: String(obj.tanggal || '').trim().slice(0, 20),
        nominal,
        isHandwritten: Boolean(obj.isHandwritten),
        catatan: String(obj.catatan || '').trim().slice(0, 120),
      };
    })
    .filter((it) => it.nominal > 0);

  const hasHandwritten = Boolean(safe.hasHandwritten) || items.some((it) => it.isHandwritten);
  const parsedCount = Number(safe.receiptCount);
  const receiptCount =
    items.length > 0
      ? Math.max(items.length, Number.isFinite(parsedCount) && parsedCount > 0 ? Math.round(parsedCount) : items.length)
      : 0;

  const rawConf = Number(safe.confidence);
  const normalizedConf = rawConf > 0 && rawConf <= 1 ? rawConf * 100 : rawConf;
  const confidence = Number.isFinite(normalizedConf)
    ? Math.max(0, Math.min(100, Math.round(normalizedConf)))
    : 0;

  // Consider readable if AI marked readable OR at least one valid receipt item with nominal > 0 was extracted
  const isReceiptReadable = Boolean(safe.isReceiptReadable) || items.length > 0;

  return {
    isReceiptReadable,
    confidence,
    receiptCount,
    hasHandwritten,
    items,
    summary: String(safe.summary || '').trim().slice(0, 260),
  };
}

export function formatNonBbmRupiah(val: number): string {
  const rounded = Math.round(Number(val) || 0);
  const absFormatted = Math.abs(rounded)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return rounded < 0 ? `-Rp ${absFormatted}` : `Rp ${absFormatted}`;
}

/**
 * Classifies a Non-BBM item's verification status stored in the shared BBMVerified column.
 */
export function classifyNonBbmVerifiedStatus(raw?: string): 'MATCHED' | 'MISMATCH' | 'UNCHECKED' {
  const status = String(raw || '').trim().toLowerCase();
  if (!status) return 'UNCHECKED';
  if (
    status === 'sesuai' ||
    status.startsWith('sesuai ') ||
    status.startsWith('sesuai(') ||
    status === 'verified' ||
    status === 'manual verified'
  ) {
    return 'MATCHED';
  }
  return 'MISMATCH';
}

/**
 * Parses summary metrics (totalNota, receiptCount, selisih) directly from a persisted BBMVerified string
 * such as "Sesuai (Rp 30.000 | 3 bon)" or "Selisih Nominal (Nota Rp 30.000 vs Input Rp 35.000 | 3 bon)".
 */
export function parseNonBbmSummaryFromBbmVerified(
  raw?: string,
  nominalInputRaw?: number
): { totalNota: number; receiptCount: number; selisih: number } | null {
  const str = String(raw || '').trim();
  if (!str) return null;

  const nominalInput = Math.max(0, Math.round(Number(nominalInputRaw) || 0));
  const bonMatch = str.match(/(\d+)\s*bon\b/i);
  const receiptCount = bonMatch ? Math.max(0, Number(bonMatch[1]) || 0) : 0;

  // Pattern 1: "Selisih Nominal (Nota Rp 30.000 vs Input Rp 35.000 | 3 bon)"
  const selisihMatch = str.match(/Nota\s+Rp\s*([0-9.,]+)/i);
  if (selisihMatch && selisihMatch[1]) {
    const totalNota = parseNonBbmNominal(selisihMatch[1]);
    return {
      totalNota,
      receiptCount,
      selisih: totalNota - nominalInput,
    };
  }

  // Pattern 2: "Sesuai (Rp 30.000 | 3 bon)" or "Terbaca (Rp 30.000 | 3 bon)"
  const sesuaiMatch = str.match(/\(\s*Rp\s*([0-9.,]+)/i);
  if (sesuaiMatch && sesuaiMatch[1]) {
    const totalNota = parseNonBbmNominal(sesuaiMatch[1]);
    return {
      totalNota,
      receiptCount,
      selisih: nominalInput > 0 ? totalNota - nominalInput : 0,
    };
  }

  return null;
}

/**
 * Deterministically sums extracted per-receipt nominals and compares with user input nominal.
 * Small Rp 100 tolerance covers minor rounding differences (e.g. parking/cashier rounding).
 * Formats status cleanly so it is directly informative inside the shared BBMVerified Sheet column.
 */
export function evaluateNonBbmReceiptVerification(
  extracted: ExtractedNonBbmReceiptData,
  nominalInputRaw: number
): NonBbmVerificationEvaluation {
  const nominalInput = Math.max(0, Math.round(Number(nominalInputRaw) || 0));
  const totalNota = extracted.items.reduce((sum, item) => sum + (Number(item.nominal) || 0), 0);
  const selisih = totalNota - nominalInput;
  const bonCount = extracted.items.length;

  if (bonCount === 0 || totalNota <= 0) {
    return {
      nonBbmVerified: 'Nota tidak terbaca',
      isMatched: false,
      totalNota: 0,
      nominalInput,
      selisih: -nominalInput,
      receiptCount: 0,
      hasHandwritten: extracted.hasHandwritten,
      items: [],
      summary: extracted.summary || 'Nominal pada nota tidak dapat terbaca.',
    };
  }

  const totalFmt = formatNonBbmRupiah(totalNota);
  const bonLabel = `${bonCount} bon`;

  // When nominalInput is 0 (e.g. standalone lab photo test without input nominal), report extracted total cleanly
  if (nominalInput <= 0) {
    return {
      nonBbmVerified: `Terbaca (${totalFmt} | ${bonLabel})`,
      isMatched: true,
      totalNota,
      nominalInput: 0,
      selisih: totalNota,
      receiptCount: bonCount,
      hasHandwritten: extracted.hasHandwritten,
      items: extracted.items,
      summary: extracted.summary,
    };
  }

  const isMatched = Math.abs(totalNota - nominalInput) <= 100;
  const statusText = isMatched
    ? `Sesuai (${totalFmt} | ${bonLabel})`
    : `Selisih Nominal (Nota ${totalFmt} vs Input ${formatNonBbmRupiah(nominalInput)} | ${bonLabel})`;

  return {
    nonBbmVerified: statusText,
    isMatched,
    totalNota,
    nominalInput,
    selisih,
    receiptCount: bonCount,
    hasHandwritten: extracted.hasHandwritten,
    items: extracted.items,
    summary: extracted.summary,
  };
}

export function serializeNonBbmDetail(detail: NonBbmPersistedDetail): string {
  try {
    // Keep compact JSON within Google Sheets cell limits
    const compact: NonBbmPersistedDetail = {
      totalNota: Math.round(Number(detail.totalNota) || 0),
      nominalInput: Math.round(Number(detail.nominalInput) || 0),
      selisih: Math.round(Number(detail.selisih) || 0),
      receiptCount: Math.max(0, Math.round(Number(detail.receiptCount) || 0)),
      hasHandwritten: Boolean(detail.hasHandwritten),
      items: Array.isArray(detail.items)
        ? detail.items.slice(0, 20).map((it) => ({
            jenis: String(it.jenis || '').slice(0, 60),
            tanggal: String(it.tanggal || '').slice(0, 16),
            nominal: Math.round(Number(it.nominal) || 0),
            isHandwritten: Boolean(it.isHandwritten),
            catatan: String(it.catatan || '').slice(0, 80),
          }))
        : [],
      modelUsed: String(detail.modelUsed || '').slice(0, 50),
      escalated: Boolean(detail.escalated),
      confidence: Math.max(0, Math.min(100, Math.round(Number(detail.confidence) || 0))),
      summary: String(detail.summary || '').slice(0, 220),
      checkedAt: String(detail.checkedAt || new Date().toISOString()),
    };
    return JSON.stringify(compact);
  } catch {
    return '';
  }
}

export function parseNonBbmDetail(raw?: string): NonBbmPersistedDetail | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      totalNota: Math.round(Number(parsed.totalNota) || 0),
      nominalInput: Math.round(Number(parsed.nominalInput) || 0),
      selisih: Math.round(Number(parsed.selisih) || 0),
      receiptCount: Math.max(0, Math.round(Number(parsed.receiptCount) || 0)),
      hasHandwritten: Boolean(parsed.hasHandwritten),
      items: Array.isArray(parsed.items)
        ? parsed.items.map((it: any) => ({
            jenis: String(it?.jenis || 'Bon / Nota'),
            tanggal: String(it?.tanggal || ''),
            nominal: Math.round(Number(it?.nominal) || 0),
            isHandwritten: Boolean(it?.isHandwritten),
            catatan: String(it?.catatan || ''),
          }))
        : [],
      modelUsed: String(parsed.modelUsed || ''),
      escalated: Boolean(parsed.escalated),
      confidence: Math.max(0, Math.min(100, Math.round(Number(parsed.confidence) || 0))),
      summary: String(parsed.summary || ''),
      checkedAt: String(parsed.checkedAt || ''),
    };
  } catch {
    return null;
  }
}
