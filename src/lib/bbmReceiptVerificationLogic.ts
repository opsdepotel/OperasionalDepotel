/**
 * Shared deterministic BBM receipt verification & hybrid escalation logic.
 * Pure TypeScript (no DOM or Node-only dependencies) so server and client evaluate identically.
 */

export type BbmVehicleType = 'Mobil' | 'Sepeda Motor' | '';

export interface ExtractedBbmReceiptData {
  isReceiptReadable: boolean;
  confidence: number; // 0 - 100
  nominalNota: number | null; // integer Rupiah on receipt
  tanggalNotaRaw?: string; // verbatim printed date text from receipt (e.g. '08/12/2026', '08 Des 2026')
  tanggalNota: string; // YYYY-MM-DD or ''
  waktuNota?: string; // HH:MM (24-hour) or ''
  platNomorNota: string; // sanitized uppercase alphanumeric e.g. 'B1234XYZ' or ''
  jenisBbm: string; // e.g. 'Pertalite', 'Pertamax', 'Solar', 'Dexlite', etc.
  noTransaksiNota: string; // sanitized receipt transaction number e.g. '045812' or ''
  kodeSpbu?: string; // optional SPBU code e.g. '34.134.08' or ''
  namaSpbu?: string; // optional SPBU / fuel station name e.g. 'SPBU 34.134.08 DUREN SAWIT' or 'SHELL ANTASARI'
  isNonStandardHandwritten?: boolean; // true if receipt is handwritten / non-standard SPBU receipt
  summary: string;
}

export interface BbmVerificationInput {
  nominalInput: number;
  tanggalInput: string; // YYYY-MM-DD
  platNomorInput: string;
  vehicleType: BbmVehicleType;
  isGenset?: boolean;
  isMbpUser?: boolean;
  duplicateOfRequestUid?: string;
  duplicateNoTransaksi?: string;
}

export interface BbmVerificationEvaluation {
  bbmVerified: string;
  isVerified: boolean;
  mismatches: string[];
  unreadableFields: string[];
  nominalMatch: boolean | null;
  tanggalMatch: boolean | null;
  platMatch: boolean | null;
  platChecked: boolean;
  platSkipReason?: string;
  mbpFuelTypeMatch: boolean | null;
  mbpExpectedType?: 'GENSET' | 'PICKUP' | null;
  noTransaksiNota?: string;
  isDuplicateReceipt?: boolean;
  duplicateOfRequestUid?: string;
  isNonStandardHandwritten?: boolean;
  needsEscalation: boolean;
}

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  januari: '01',
  january: '01',
  feb: '02',
  februari: '02',
  february: '02',
  mar: '03',
  maret: '03',
  march: '03',
  apr: '04',
  april: '04',
  mei: '05',
  may: '05',
  jun: '06',
  juni: '06',
  june: '06',
  jul: '07',
  juli: '07',
  july: '07',
  agu: '08',
  agt: '08',
  agustus: '08',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  okt: '10',
  oktober: '10',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  des: '12',
  desember: '12',
  dec: '12',
  december: '12',
};

export function normalizePlatForBbmCheck(raw?: string | null): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Checks whether two YYYY-MM-DD dates have the exact same year with swapped day and month
 * (e.g. "2026-08-12" vs "2026-12-08"). Used strictly to trigger a safer Stage 2 re-read when
 * raw printed date text is missing—never to silently auto-approve a mismatch.
 */
export function isTransposedMonthDay(ymdA?: string | null, ymdB?: string | null): boolean {
  const a = normalizeReceiptDateToYmd(ymdA);
  const b = normalizeReceiptDateToYmd(ymdB);
  if (!a || !b || a === b) return false;
  const ma = a.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const mb = b.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!ma || !mb) return false;
  if (ma[1] !== mb[1]) return false;
  const monthA = parseInt(ma[2], 10);
  const dayA = parseInt(ma[3], 10);
  const monthB = parseInt(mb[2], 10);
  const dayB = parseInt(mb[3], 10);
  return monthA <= 12 && dayA <= 12 && monthA !== dayA && monthA === dayB && dayA === monthB;
}

/**
 * Normalizes common Indonesian SPBU/operational receipt date formats into YYYY-MM-DD.
 * Strictly applies Indonesian DD-MM-YYYY / DD/MM/YYYY / DD.MM.YYYY / DD/MM/YY convention
 * (hari dulu, bulan di tengah, tahun di belakang — NEVER US MM/DD/YYYY).
 * Also accepts ISO 4-digit-year-first (YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD) and text months
 * (e.g. "08 Des 2026", "08/Des/2026", "08 Des '26", "Des 08, 2026").
 * Tolerates optional leading labels/weekdays (e.g. "Tgl: 08/12/2026 14:32 WIB").
 */
export function normalizeReceiptDateToYmd(raw?: string | null): string {
  const original = String(raw || '').trim();
  if (!original) return '';

  // Remove common leading labels & Indonesian/English weekday prefixes without altering numeric order
  const cleaned = original
    .replace(/^(?:(?:tgl|tanggal|date|waktu|hari)\s*[:=\-.]?\s*)+/i, '')
    .replace(/^(?:senin|selasa|rabu|kamis|jumat|jum'at|sabtu|minggu|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)[,.\s]+/i, '')
    .trim();

  const candidates = cleaned && cleaned !== original ? [cleaned, original] : [original];

  for (const str of candidates) {
    // 1. YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD (4-digit year first — unambiguously ISO)
    const isoMatch = str.match(/(?:^|[\s,:(])(\d{4})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{1,2})(?=$|[\sT,;)W]|$)/i);
    if (isoMatch) {
      const y = parseInt(isoMatch[1], 10);
      const m = parseInt(isoMatch[2], 10);
      const d = parseInt(isoMatch[3], 10);
      if (isValidYmd(y, m, d)) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }

    // 2. DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, DD/MM/YY (strictly Indonesian: day first, month second)
    // Rejects SPBU codes like "34.134.08" because month=134 fails isValidYmd.
    const dmyRegex = /(?:^|[\s,:(])(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*'?(\d{2,4})(?=$|[\s,;)W]|(?:\d{2}:\d{2}))/gi;
    let dmyMatch: RegExpExecArray | null;
    while ((dmyMatch = dmyRegex.exec(str)) !== null) {
      const d = parseInt(dmyMatch[1], 10);
      const m = parseInt(dmyMatch[2], 10);
      const yearStr = dmyMatch[3];
      if (yearStr.length !== 2 && yearStr.length !== 4) continue;
      let y = parseInt(yearStr, 10);
      if (yearStr.length === 2) y += 2000;
      if (isValidYmd(y, m, d)) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }

    // 3. DD Mon YYYY / DD-Mon-YY / DD/Mon/YYYY / DD Mon '26 (Indonesian / English month name)
    const textDmyMatch = str.match(/(?:^|[\s,:(])(\d{1,2})[\s\-\/.]+([A-Za-z]{3,9})[\s\-\/.,']+(\d{2,4})(?=$|[\s,;)])/i);
    if (textDmyMatch) {
      const d = parseInt(textDmyMatch[1], 10);
      const monKey = textDmyMatch[2].toLowerCase();
      const monStr = MONTH_MAP[monKey] || MONTH_MAP[monKey.slice(0, 3)];
      const yearStr = textDmyMatch[3];
      if (monStr && (yearStr.length === 2 || yearStr.length === 4)) {
        let y = parseInt(yearStr, 10);
        if (yearStr.length === 2) y += 2000;
        const m = parseInt(monStr, 10);
        if (isValidYmd(y, m, d)) {
          return `${y}-${monStr}-${String(d).padStart(2, '0')}`;
        }
      }
    }

    // 4. Text-month-first format (unambiguous because month is a word, e.g. "Dec 08, 2026" or "Desember 8 2026")
    const textMdyMatch = str.match(/(?:^|[\s,:(])([A-Za-z]{3,9})[\s\-\/.]+(\d{1,2})[\s\-,']+(\d{2,4})(?=$|[\s,;)])/i);
    if (textMdyMatch) {
      const monKey = textMdyMatch[1].toLowerCase();
      const monStr = MONTH_MAP[monKey] || MONTH_MAP[monKey.slice(0, 3)];
      const d = parseInt(textMdyMatch[2], 10);
      const yearStr = textMdyMatch[3];
      if (monStr && (yearStr.length === 2 || yearStr.length === 4)) {
        let y = parseInt(yearStr, 10);
        if (yearStr.length === 2) y += 2000;
        const m = parseInt(monStr, 10);
        if (isValidYmd(y, m, d)) {
          return `${y}-${monStr}-${String(d).padStart(2, '0')}`;
        }
      }
    }
  }

  return '';
}

export function parseReceiptNominal(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return Math.round(raw);
  }
  const str = String(raw).trim();
  if (!str) return null;

  const cleaned = str.replace(/Rp\.?/gi, '').replace(/\s+/g, '').trim();
  if (!cleaned) return null;

  // Handle decimal suffix like 50000.00 or 50.000,00
  let intPart = cleaned;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(cleaned)) {
    intPart = cleaned.split(',')[0].replace(/\./g, '');
  } else if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(cleaned)) {
    intPart = cleaned.split('.')[0].replace(/,/g, '');
  } else if (/^\d+[.,]\d{1,2}$/.test(cleaned)) {
    intPart = cleaned.split(/[.,]/)[0];
  } else {
    intPart = cleaned.replace(/[^0-9]/g, '');
  }

  const parsed = parseInt(intPart, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isPertaliteFuel(jenisBbm?: string | null): boolean {
  const lower = String(jenisBbm || '').toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('pertalite') ||
    lower.includes('pertalit') ||
    lower.includes('ron 90') ||
    lower.includes('ron90')
  );
}

export function isPertaminaDexFuel(jenisBbm?: string | null): boolean {
  const lower = String(jenisBbm || '').toLowerCase().trim();
  if (!lower || lower.includes('dexlite')) return false;
  return (
    lower.includes('pertamina dex') ||
    lower.includes('pertaminadex') ||
    lower.includes('pertadex') ||
    /\bp[\.\-\s]?dex\b/.test(lower) ||
    /\bdex\b/.test(lower)
  );
}

export function isNonPertaliteKnownFuel(jenisBbm?: string | null): boolean {
  const lower = String(jenisBbm || '').toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('pertamax') ||
    lower.includes('solar') ||
    lower.includes('dexlite') ||
    lower.includes('dex') ||
    lower.includes('turbo') ||
    lower.includes('shell') ||
    lower.includes('v-power') ||
    lower.includes('vpower') ||
    lower.includes('super') ||
    lower.includes('revvo') ||
    lower.includes('bp ') ||
    lower.includes('bp92') ||
    lower.includes('ultimate') ||
    lower.includes('ron 92') ||
    lower.includes('ron 95') ||
    lower.includes('ron 98')
  );
}

export function sanitizeNoTransaksiBbm(raw?: string | null): string {
  const str = String(raw || '').trim();
  if (!str) return '';

  // Remove common prefixes across Indonesian SPBU / POS / EDC receipts:
  // "No. Trans:", "Nomor Transaksi:", "ID Transaksi:", "No. Nota:", "Nomor Nota:", "No. Struk:",
  // "No. Bon:", "No. Urut:", "Urut:", "Trans No.", "Transaction ID", "Trx ID", "Receipt No.",
  // "Doc No.", "Bill No.", "Invoice No.", "Inv No.", "Seq No.", "Ref No.", "Reff No.", "Trace No.", "STAN:"
  const stripped = str
    .replace(
      /^(?:(?:no(?:mor)?|id|kode)\.?\s*(?:trans(?:aksi)?|struk|bon|nota|urut|ref(?:erensi|f)?|dok(?:umen)?|doc|bill|inv(?:oice)?|seq|trace|stan)|trans(?:action|aksi)?\s*(?:no\.?|id|#|number)?|receipt\s*(?:no\.?|id|#)?|trx\s*(?:no\.?|id|#)?|(?:doc|bill|inv(?:oice)?|seq|ref(?:f)?|trace|urut)\s*(?:no\.?|id|#)?|stan)\s*[:#\-=.]*\s*/i,
      ''
    )
    .trim();

  // Keep uppercase alphanumeric and internal hyphen/dot/slash, strip spaces
  const cleaned = stripped
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/g, '');

  if (!cleaned) return '';
  const isPureNumeric = /^\d+$/.test(cleaned);
  // Allow 1-2 digit numeric sequential numbers (e.g., morning shift reset "8" or "42"), require >= 2 chars for non-numeric
  if (!isPureNumeric && cleaned.length < 2) return '';
  if (
    [
      'NULL',
      'NONE',
      'UNDEFINED',
      'TIDAKADA',
      'TIDAKTERBACA',
      'NA',
      'N/A',
      'NIHIL',
      'KOSONG',
      '0',
      '00',
      '000',
      '0000',
      '00000',
      '000000',
    ].includes(cleaned)
  ) {
    return '';
  }
  // Reject strings that are only zeroes
  if (/^0+$/.test(cleaned)) return '';
  return cleaned;
}

export function normalizeNoTransaksiForComparison(raw?: string | null): string {
  const sanitized = sanitizeNoTransaksiBbm(raw);
  if (!sanitized) return '';
  const alnum = sanitized.replace(/[^A-Z0-9]/g, '');
  if (!alnum || alnum.length < 3) return '';
  if (['MANUAL', 'MANUALADMIN', 'VERIFIED', 'ADMIN'].includes(alnum)) return '';
  // If purely numeric, strip leading zeros (while keeping at least 3 chars) so "0045812" matches "45812"
  if (/^\d+$/.test(alnum)) {
    const noLeadingZeros = alnum.replace(/^0+/, '');
    if (!noLeadingZeros) return '';
    return noLeadingZeros.length >= 3 ? noLeadingZeros : alnum;
  }
  return alnum;
}

/**
 * Normalizes printed receipt time strings into 24-hour "HH:MM" format.
 * Supports "14:32", "14:32:05", "14.32 WIB", "2026-12-15 14:32:10", "2:32 PM", etc.
 */
export function normalizeReceiptTimeToHm(raw?: string | null): string {
  const str = String(raw || '').trim();
  if (!str) return '';

  // Match HH:MM(:SS)? or HH.MM(.SS)? with optional AM/PM
  const match = str.match(/(?:^|[\sT])(\d{1,2})[:.](\d{2})(?:[:.]\d{2})?(?:\s*(AM|PM))?(?:\s*(?:WIB|WITA|WIT))?(?:\b|$)/i);
  if (!match) return '';

  let hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  const meridiem = (match[3] || '').toUpperCase();

  if (meridiem === 'PM' && hour >= 1 && hour <= 11) {
    hour += 12;
  } else if (meridiem === 'AM' && hour === 12) {
    hour = 0;
  }

  if (Number.isNaN(hour) || Number.isNaN(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return '';
  }

  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function timeHmToMinutes(hm?: string | null): number | null {
  const normalized = normalizeReceiptTimeToHm(hm);
  if (!normalized) return null;
  const [hStr, mStr] = normalized.split(':');
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr, 10);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

const SPBU_FILLER_TOKENS = new Set([
  'PT',
  'CV',
  'UD',
  'TBK',
  'PERSERO',
  'PERTAMINA',
  'PATRA',
  'NIAGA',
  'RETAIL',
  'SPBU',
  'PASTI',
  'PAS',
  'PRIMA',
  'POM',
  'BENSIN',
  'STATION',
  'FUEL',
  'GAS',
  'JL',
  'JLN',
  'JALAN',
  'RAYA',
  'NO',
  'KM',
  'RT',
  'RW',
  'KEL',
  'KEC',
  'KOTA',
  'KAB',
  'KABUPATEN',
  'PROV',
  'INDONESIA',
  'TERIMA',
  'KASIH',
]);

const SPBU_BRAND_TOKENS = new Set([
  'PERTAMINA',
  'SHELL',
  'BP',
  'AKR',
  'VIVO',
  'TOTAL',
  'EXXON',
  'MOBIL',
  'PETRONAS',
]);

/**
 * Extracts normalized numeric SPBU code (e.g. "34.134.08" -> "3413408").
 * Also inspects namaSpbu when kodeSpbu is omitted (e.g. "SPBU 34.134.08 DUREN SAWIT").
 */
export function extractNormalizedSpbuCode(kodeSpbu?: string | null, namaSpbu?: string | null): string {
  const rawKode = String(kodeSpbu || '').trim();
  if (rawKode) {
    // Prefer standard Indonesian SPBU dotted/hyphenated code if present
    const codeMatch = rawKode.match(/\b([1-9]\d)[.\-\s]?(\d{3})[.\-\s]?(\d{2})\b/);
    if (codeMatch) {
      return `${codeMatch[1]}${codeMatch[2]}${codeMatch[3]}`;
    }
    const digitsOnly = rawKode.replace(/[^0-9]/g, '');
    if (digitsOnly.length >= 5 && digitsOnly.length <= 10 && !/^0+$/.test(digitsOnly)) {
      return digitsOnly;
    }
  }

  const rawNama = String(namaSpbu || '').trim();
  if (rawNama) {
    const codeInName = rawNama.match(/\b([1-9]\d)[.\-\s](\d{3})[.\-\s](\d{2})\b/);
    if (codeInName) {
      return `${codeInName[1]}${codeInName[2]}${codeInName[3]}`;
    }
  }

  return '';
}

export function sanitizeSpbuText(raw?: string | null): string {
  const cleaned = String(raw || '')
    .replace(/[|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const upper = cleaned.toUpperCase();
  if (['NULL', 'NONE', 'UNDEFINED', 'N/A', 'NA', 'TIDAK ADA', 'TIDAK TERBACA', '-'].includes(upper)) {
    return '';
  }
  return cleaned.slice(0, 80);
}

export function buildSpbuDisplayLabel(kodeSpbu?: string | null, namaSpbu?: string | null): string {
  const cleanKode = sanitizeSpbuText(kodeSpbu).slice(0, 20);
  const cleanNama = sanitizeSpbuText(namaSpbu);

  if (cleanKode && cleanNama) {
    const kodeDigits = cleanKode.replace(/[^0-9]/g, '');
    const namaDigits = cleanNama.replace(/[^0-9]/g, '');
    if (kodeDigits && namaDigits.includes(kodeDigits)) {
      return cleanNama.slice(0, 56);
    }
    return `${cleanKode} - ${cleanNama}`.slice(0, 56);
  }
  return (cleanKode || cleanNama).slice(0, 56);
}

function tokenizeSpbuNameForComparison(raw?: string | null): {
  allTokens: string[];
  locationTokens: string[];
  brandTokens: string[];
} {
  const clean = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) {
    return { allTokens: [], locationTokens: [], brandTokens: [] };
  }

  const rawTokens = clean.split(' ').filter((t) => t.length >= 2);
  const brandTokens: string[] = [];
  const locationTokens: string[] = [];
  const allTokens: string[] = [];

  for (const token of rawTokens) {
    if (SPBU_BRAND_TOKENS.has(token)) {
      if (!brandTokens.includes(token)) brandTokens.push(token);
      if (!allTokens.includes(token)) allTokens.push(token);
      continue;
    }
    if (SPBU_FILLER_TOKENS.has(token)) continue;
    // Skip standalone short numbers like "12" unless it's a long SPBU code
    if (/^\d+$/.test(token) && token.length < 5) continue;
    if (!locationTokens.includes(token)) locationTokens.push(token);
    if (!allTokens.includes(token)) allTokens.push(token);
  }

  return { allTokens, locationTokens, brandTokens };
}

/**
 * Compares two SPBU station identities.
 * Returns:
 * - true: same station
 * - false: clearly different stations
 * - null: insufficient station metadata on at least one side
 */
export function compareSpbuIdentities(
  a: { spbuCode?: string; spbuLabel?: string },
  b: { spbuCode?: string; spbuLabel?: string }
): boolean | null {
  const codeA = extractNormalizedSpbuCode(a.spbuCode, a.spbuLabel);
  const codeB = extractNormalizedSpbuCode(b.spbuCode, b.spbuLabel);

  // 1. Both have numeric SPBU codes (e.g. Pertamina 3413408 vs 3413412) -> definitive comparison
  if (codeA && codeB) {
    return codeA === codeB;
  }

  const labelA = sanitizeSpbuText(a.spbuLabel || a.spbuCode);
  const labelB = sanitizeSpbuText(b.spbuLabel || b.spbuCode);
  if (!labelA || !labelB) {
    return null;
  }

  const tokA = tokenizeSpbuNameForComparison(labelA);
  const tokB = tokenizeSpbuNameForComparison(labelB);

  // If both identify a specific fuel brand and brands differ (e.g. SHELL vs BP / VIVO / PERTAMINA), clearly different
  if (tokA.brandTokens.length > 0 && tokB.brandTokens.length > 0) {
    const sharesBrand = tokA.brandTokens.some((bt) => tokB.brandTokens.includes(bt));
    if (!sharesBrand) return false;
  }

  // Compare location/specific tokens when both sides have them
  if (tokA.locationTokens.length > 0 && tokB.locationTokens.length > 0) {
    const locMatches = tokA.locationTokens.filter((ta) =>
      tokB.locationTokens.some(
        (tb) => ta === tb || (ta.length >= 4 && tb.length >= 4 && (ta.includes(tb) || tb.includes(ta)))
      )
    );
    if (locMatches.length > 0) {
      return true;
    }
    return false;
  }

  // Fallback normalized alphanumeric string comparison when location tokens couldn't be separated
  const compactA = labelA.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const compactB = labelB.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (compactA.length >= 4 && compactB.length >= 4) {
    if (compactA === compactB || compactA.includes(compactB) || compactB.includes(compactA)) {
      return true;
    }
    // If one side has only a generic brand (e.g. "PERTAMINA") and the other has a Pertamina code, treat as inconclusive
    if (
      (tokA.locationTokens.length === 0 && tokA.brandTokens.length > 0) ||
      (tokB.locationTokens.length === 0 && tokB.brandTokens.length > 0)
    ) {
      return null;
    }
    return false;
  }

  return null;
}

export interface ParsedBbmTransactionSignature {
  raw: string;
  isStructured: boolean;
  noTransaksi: string;
  noTransaksiNorm: string;
  tanggalYmd: string;
  waktuHm: string;
  spbuLabel: string;
  spbuCode: string;
}

/**
 * Builds structured BBM transaction fingerprint stored in NoTransaksiBBM column:
 * Format: BBM|<noTransaksi>|<YYYY-MM-DD>|<HH:MM>|<kode/nama SPBU>
 * Falls back to plain sanitized transaction number only if noTransaksi exists without metadata.
 */
export function buildBbmTransactionSignature(params: {
  noTransaksiNota?: string | null;
  tanggalNota?: string | null;
  tanggalInput?: string | null;
  waktuNota?: string | null;
  kodeSpbu?: string | null;
  namaSpbu?: string | null;
}): string {
  const cleanNoTrans = sanitizeNoTransaksiBbm(params.noTransaksiNota);
  if (!cleanNoTrans) return '';

  const dateYmd =
    normalizeReceiptDateToYmd(params.tanggalNota) || normalizeReceiptDateToYmd(params.tanggalInput);
  const timeHm = normalizeReceiptTimeToHm(params.waktuNota);
  const spbuLabel = buildSpbuDisplayLabel(params.kodeSpbu, params.namaSpbu);

  if (!dateYmd && !timeHm && !spbuLabel) {
    return cleanNoTrans;
  }

  return `BBM|${cleanNoTrans}|${dateYmd}|${timeHm}|${spbuLabel}`;
}

/**
 * Parses either structured ("BBM|noTrans|YYYY-MM-DD|HH:MM|SPBU") or legacy plain NoTransaksiBBM strings.
 * Returns null for empty strings or Toll signatures ("TOL|...").
 */
export function parseBbmTransactionSignature(
  raw?: string | null,
  fallbackDate?: string | null
): ParsedBbmTransactionSignature | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (trimmed.toUpperCase().startsWith('TOL|')) return null;

  if (trimmed.toUpperCase().startsWith('BBM|')) {
    const parts = trimmed.split('|');
    const noTransaksi = sanitizeNoTransaksiBbm(parts[1] || '');
    const noTransaksiNorm = normalizeNoTransaksiForComparison(noTransaksi);
    if (!noTransaksi || !noTransaksiNorm) return null;

    const tanggalYmd =
      normalizeReceiptDateToYmd(parts[2] || '') || normalizeReceiptDateToYmd(fallbackDate);
    const waktuHm = normalizeReceiptTimeToHm(parts[3] || '');
    const spbuLabel = sanitizeSpbuText(parts.slice(4).join(' '));
    const spbuCode = extractNormalizedSpbuCode(spbuLabel, spbuLabel);

    return {
      raw: trimmed,
      isStructured: true,
      noTransaksi,
      noTransaksiNorm,
      tanggalYmd,
      waktuHm,
      spbuLabel,
      spbuCode,
    };
  }

  // Legacy plain transaction number
  const noTransaksi = sanitizeNoTransaksiBbm(trimmed);
  const noTransaksiNorm = normalizeNoTransaksiForComparison(noTransaksi);
  if (!noTransaksi || !noTransaksiNorm) return null;

  return {
    raw: trimmed,
    isStructured: false,
    noTransaksi,
    noTransaksiNorm,
    tanggalYmd: normalizeReceiptDateToYmd(fallbackDate),
    waktuHm: '',
    spbuLabel: '',
    spbuCode: '',
  };
}

/**
 * Formats stored NoTransaksiBBM (structured or legacy) into clean display text for UI badges/tooltips.
 */
export function formatBbmNoTransaksiDisplay(raw?: string | null): {
  noTransaksi: string;
  waktuHm: string;
  spbuLabel: string;
  metaText: string;
  tooltipText: string;
} {
  const parsed = parseBbmTransactionSignature(raw);
  if (!parsed) {
    const clean = String(raw || '').trim();
    return {
      noTransaksi: clean,
      waktuHm: '',
      spbuLabel: '',
      metaText: '',
      tooltipText: clean,
    };
  }

  const metaParts: string[] = [];
  if (parsed.waktuHm) metaParts.push(parsed.waktuHm);
  if (parsed.spbuLabel) metaParts.push(parsed.spbuLabel);
  const metaText = metaParts.join(' • ');
  const tooltipParts = [`No. Trans: ${parsed.noTransaksi}`];
  if (parsed.tanggalYmd) tooltipParts.push(`Tgl: ${parsed.tanggalYmd}`);
  if (parsed.waktuHm) tooltipParts.push(`Jam: ${parsed.waktuHm}`);
  if (parsed.spbuLabel) tooltipParts.push(`SPBU: ${parsed.spbuLabel}`);

  return {
    noTransaksi: parsed.noTransaksi,
    waktuHm: parsed.waktuHm,
    spbuLabel: parsed.spbuLabel,
    metaText,
    tooltipText: tooltipParts.join(' | '),
  };
}

/**
 * Multi-factor BBM duplicate evaluation combining:
 * 1. Transaction number (required)
 * 2. Receipt date (blocks cross-day collisions)
 * 3. Receipt time HH:MM within ±1 minute tolerance (blocks different-hour collisions)
 * 4. SPBU station code/name identity (blocks cross-station collisions)
 * 5. Nominal confirmation fallback when comparing against legacy rows or faded receipts lacking time/SPBU
 */
export function areBbmTransactionsDuplicate(
  target: {
    noTransaksiNota?: string | null;
    tanggalNota?: string | null;
    tanggalInput?: string | null;
    waktuNota?: string | null;
    kodeSpbu?: string | null;
    namaSpbu?: string | null;
    nominalNota?: number | null;
    nominalInput?: number | null;
  },
  candidate: {
    signatureRaw?: string | null;
    rowDate?: string | null;
    rowNominal?: number | null;
  }
): boolean {
  const targetNorm = normalizeNoTransaksiForComparison(target.noTransaksiNota);
  if (!targetNorm) return false;

  const candParsed = parseBbmTransactionSignature(candidate.signatureRaw, candidate.rowDate);
  if (!candParsed || candParsed.noTransaksiNorm !== targetNorm) return false;

  // 1. Date comparison (receipt date preferred, input date as secondary fallback)
  const targetDateNota = normalizeReceiptDateToYmd(target.tanggalNota);
  const targetDateInput = normalizeReceiptDateToYmd(target.tanggalInput);
  const candDateSig = candParsed.tanggalYmd;
  const candDateRow = normalizeReceiptDateToYmd(candidate.rowDate);
  const candDates = [candDateSig, candDateRow].filter(Boolean);
  const targetDates = [targetDateNota, targetDateInput].filter(Boolean);

  let dateMatched = false;
  if (targetDates.length > 0 && candDates.length > 0) {
    // If both have receipt-level dates (AI extracted), compare those directly first
    if (targetDateNota && candDateSig) {
      if (targetDateNota !== candDateSig) return false;
      dateMatched = true;
    } else {
      const anyMatch = targetDates.some((td) => candDates.includes(td));
      if (!anyMatch) return false;
      dateMatched = true;
    }
  }

  // 2. Time comparison (HH:MM with ±1 minute OCR tolerance)
  const targetMin = timeHmToMinutes(target.waktuNota);
  const candMin = timeHmToMinutes(candParsed.waktuHm);
  let timeStatus: boolean | null = null;
  if (targetMin !== null && candMin !== null) {
    const diffMin = Math.abs(targetMin - candMin);
    if (diffMin > 1) return false; // Clearly different transaction time -> NOT duplicate
    timeStatus = true;
  }

  // 3. SPBU station comparison (code & name)
  const targetSpbuCode = extractNormalizedSpbuCode(target.kodeSpbu, target.namaSpbu);
  const targetSpbuLabel = buildSpbuDisplayLabel(target.kodeSpbu, target.namaSpbu);
  const spbuStatus = compareSpbuIdentities(
    { spbuCode: targetSpbuCode, spbuLabel: targetSpbuLabel },
    { spbuCode: candParsed.spbuCode, spbuLabel: candParsed.spbuLabel }
  );
  if (spbuStatus === false) {
    return false; // Clearly different SPBU -> NOT duplicate
  }

  // 4. Nominal check (used as confirmation when time or SPBU metadata is missing/legacy)
  const candNominal = parseReceiptNominal(candidate.rowNominal);
  const targetNominalNota = parseReceiptNominal(target.nominalNota);
  const targetNominalInput = parseReceiptNominal(target.nominalInput);
  const nominalMatches =
    (targetNominalNota !== null && candNominal !== null && Math.abs(candNominal - targetNominalNota) <= 5) ||
    (targetNominalInput !== null && candNominal !== null && Math.abs(candNominal - targetNominalInput) <= 5);

  // Strong confirmation: Same No. Transaksi + Same Date + Same Time + Same SPBU
  if (dateMatched && timeStatus === true && spbuStatus === true) {
    return true;
  }

  // Short sequential numbers (< 6 chars) require strong evidence:
  // either (Date + Time + Nominal) or (Date + SPBU + Nominal) or (Date + Time + SPBU handled above)
  if (targetNorm.length < 6) {
    if (!dateMatched || !nominalMatches) return false;
    return true;
  }

  // For >= 6 char transaction numbers:
  // - If exact time (±1 min) matched on same date and SPBU did not contradict -> duplicate
  if (dateMatched && timeStatus === true) {
    return true;
  }

  // - If SPBU matched on same date and nominal matched -> duplicate
  if (dateMatched && spbuStatus === true && nominalMatches) {
    return true;
  }

  // - Legacy / faded fallback (time & SPBU unavailable on at least one side):
  //   require BOTH same date AND same nominal so two unrelated receipts sharing a number never collide
  if (dateMatched && nominalMatches) {
    return true;
  }

  return false;
}

function joinIndonesianList(parts: string[]): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} & ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`;
}

export function sanitizeExtractedReceiptData(raw: any): ExtractedBbmReceiptData {
  const confidenceRaw = Number(raw?.confidence);
  const normalizedConf = confidenceRaw > 0 && confidenceRaw <= 1 ? confidenceRaw * 100 : confidenceRaw;
  const confidence = Number.isFinite(normalizedConf)
    ? Math.max(0, Math.min(100, Math.round(normalizedConf)))
    : 0;

  const tanggalNotaRaw = String(raw?.tanggalNotaRaw || '').trim().slice(0, 60);
  // Deterministic Indonesian DD-MM-YYYY priority: always parse verbatim raw date first
  // so LLM MM/DD/YYYY flips (e.g. "08/12/2026" -> "2026-08-12") can never corrupt tanggalNota.
  const tanggalNota =
    normalizeReceiptDateToYmd(tanggalNotaRaw) || normalizeReceiptDateToYmd(raw?.tanggalNota);

  return {
    isReceiptReadable: Boolean(raw?.isReceiptReadable),
    confidence,
    nominalNota: parseReceiptNominal(raw?.nominalNota),
    ...(tanggalNotaRaw ? { tanggalNotaRaw } : {}),
    tanggalNota,
    waktuNota: normalizeReceiptTimeToHm(raw?.waktuNota),
    platNomorNota: normalizePlatForBbmCheck(raw?.platNomorNota),
    jenisBbm: String(raw?.jenisBbm || '').trim(),
    noTransaksiNota: sanitizeNoTransaksiBbm(raw?.noTransaksiNota),
    kodeSpbu: sanitizeSpbuText(raw?.kodeSpbu).slice(0, 24),
    namaSpbu: sanitizeSpbuText(raw?.namaSpbu),
    isNonStandardHandwritten: Boolean(raw?.isNonStandardHandwritten),
    summary: String(raw?.summary || '').trim(),
  };
}

/**
 * Deterministic verification rules:
 * - Nota Non-Standard / Tulisan Tangan: jika nota BBM menggunakan tulisan tangan / bon manual (bukan struk cetak mesin SPBU),
 *   langsung ditandai Gagal Verifikasi dengan catatan "Nota tidak standard nota BBM".
 * - Sepeda Motor: nota BBM tidak menampilkan Plat Nomor -> cek Nominal & Tanggal saja.
 * - Mobil: nota BBM menampilkan Plat Nomor saat pengisian BBM Pertalite -> cek Nominal, Tanggal, dan Plat Nomor.
 *   Untuk Mobil non-Pertalite (Pertamax/Solar/Dexlite/dll.): jika plat tidak tercetak pada nota, tidak dianggap mismatch;
 *   jika plat tercetak pada nota dan berbeda dari input, ditandai Plat Nomor tidak sesuai.
 * - BBM Genset (MBP): pengisian jerigen tidak wajib plat nomor pada nota -> cek Nominal & Tanggal saja.
 * - Kendaraan belum teridentifikasi: jika plat tercetak pada nota dan berbeda, ditandai Plat Nomor tidak sesuai;
 *   jika tidak tercetak, tidak memicu false mismatch.
 * - Deteksi Nota Duplikat: jika No. Transaksi pada nota sudah pernah digunakan pada item laporan lain yang aktif,
 *   ditandai "Nota Duplikat (No. Trans: ... sudah dipakai di ...)".
 */
export function evaluateBbmReceiptVerification(
  extracted: ExtractedBbmReceiptData,
  input: BbmVerificationInput
): BbmVerificationEvaluation {
  const nominalInput = Math.round(Number(input.nominalInput) || 0);
  const tanggalInput = normalizeReceiptDateToYmd(input.tanggalInput);
  const platInput = normalizePlatForBbmCheck(input.platNomorInput);

  const nominalNota = extracted.nominalNota;
  const tanggalNota =
    normalizeReceiptDateToYmd(extracted.tanggalNotaRaw) ||
    normalizeReceiptDateToYmd(extracted.tanggalNota);
  const platNota = normalizePlatForBbmCheck(extracted.platNomorNota);
  const noTransaksiNota = sanitizeNoTransaksiBbm(extracted.noTransaksiNota);

  // Non-standard / handwritten receipt check
  if (extracted.isNonStandardHandwritten) {
    return {
      bbmVerified: 'Nota tidak standard nota BBM',
      isVerified: false,
      mismatches: ['Nota tidak standard nota BBM'],
      unreadableFields: [],
      nominalMatch:
        nominalNota !== null && nominalNota > 0 && nominalInput > 0
          ? Math.abs(nominalNota - nominalInput) <= 5
          : null,
      tanggalMatch: tanggalNota && tanggalInput ? tanggalNota === tanggalInput : null,
      platMatch: null,
      platChecked: false,
      mbpFuelTypeMatch: null,
      mbpExpectedType: null,
      noTransaksiNota: '',
      isDuplicateReceipt: false,
      isNonStandardHandwritten: true,
      needsEscalation: extracted.confidence < 80,
    };
  }

  // Completely unreadable image / not a fuel receipt:
  // Only return "Nota tidak terbaca" when neither a valid nominal (> 0) nor a date was extracted.
  // If at least one core field was read (even if faded header/footer caused isReceiptReadable=false),
  // proceed to per-field evaluation so readable receipts are not falsely marked unreadable.
  const hasReadableCoreField = (nominalNota !== null && nominalNota > 0) || Boolean(tanggalNota);
  if (!hasReadableCoreField) {
    return {
      bbmVerified: 'Nota tidak terbaca',
      isVerified: false,
      mismatches: [],
      unreadableFields: ['Nota'],
      nominalMatch: null,
      tanggalMatch: null,
      platMatch: null,
      platChecked: false,
      mbpFuelTypeMatch: null,
      mbpExpectedType: null,
      noTransaksiNota: '',
      isDuplicateReceipt: false,
      isNonStandardHandwritten: false,
      needsEscalation: true,
    };
  }

  const mismatches: string[] = [];
  const unreadableFields: string[] = [];
  let missingPlatOnMobilPertalite = false;
  let mbpFuelMismatchNote = '';
  let mbpFuelTypeMatch: boolean | null = null;
  let mbpExpectedType: 'GENSET' | 'PICKUP' | null = null;
  let needsEscalation = extracted.confidence < 80;

  // 1. Nominal Check (small Rp 5 tolerance for SPBU dispenser decimal rounding)
  let nominalMatch: boolean | null = null;
  if (nominalNota !== null && nominalNota > 0 && nominalInput > 0) {
    nominalMatch = Math.abs(nominalNota - nominalInput) <= 5;
    if (!nominalMatch) {
      mismatches.push('Nominal');
    }
  } else {
    nominalMatch = null;
    unreadableFields.push('Nominal');
    needsEscalation = true;
  }

  // 2. Tanggal Check
  let tanggalMatch: boolean | null = null;
  if (tanggalNota && tanggalInput) {
    tanggalMatch = tanggalNota === tanggalInput;
    if (!tanggalMatch) {
      mismatches.push('Tanggal');
    }
  } else if (!tanggalNota) {
    tanggalMatch = null;
    unreadableFields.push('Tanggal');
    needsEscalation = true;
  }

  // 3. SubDivisi MBP Fuel-Type Check:
  // - PERTAMINA DEX -> BBM Genset (isGenset === true)
  // - Selain PERTAMINA DEX (misal Pertalite, Pertamax, dll.) -> BBM Kendaraan (isGenset === false)
  const pertalite = isPertaliteFuel(extracted.jenisBbm);
  const pertaminaDex = isPertaminaDexFuel(extracted.jenisBbm);

  if (input.isMbpUser && typeof input.isGenset === 'boolean') {
    if (pertaminaDex) {
      mbpExpectedType = 'GENSET';
      if (input.isGenset === true) {
        mbpFuelTypeMatch = true;
      } else {
        mbpFuelTypeMatch = false;
        mbpFuelMismatchNote = 'Jenis BBM tidak sesuai (Pertamina Dex = BBM Genset)';
      }
    } else if (extracted.jenisBbm) {
      mbpExpectedType = 'PICKUP';
      if (input.isGenset === false) {
        mbpFuelTypeMatch = true;
      } else if (pertalite) {
        mbpFuelTypeMatch = false;
        mbpFuelMismatchNote = 'Jenis BBM tidak sesuai (Pertalite = BBM Kendaraan)';
      }
    } else if (!extracted.jenisBbm) {
      // Fuel name unreadable on MBP receipt: escalate to Flash so it tries harder to read Pertalite vs Pertamina Dex
      needsEscalation = true;
    }
  }

  // 3b. Nomor Transaksi Check: jika No. Transaksi belum terbaca, tandai belum terverifikasi agar dapat diverifikasi ulang
  if (!noTransaksiNota) {
    unreadableFields.push('No. Transaksi');
    needsEscalation = true;
  }

  // 4. Plat Nomor Check (Vehicle-type & Fuel-type aware)
  let platChecked = false;
  let platMatch: boolean | null = null;
  let platSkipReason: string | undefined;

  if (input.isGenset === true) {
    // If MBP user selected BBM Genset, receipt normally has no plate;
    // however if receipt unexpectedly shows a printed plate (e.g. Pertalite receipt) and it differs, flag it.
    if (input.isMbpUser && pertalite && platNota) {
      platChecked = true;
      if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
      }
    } else {
      platChecked = false;
      platMatch = null;
      platSkipReason = 'BBM Genset tidak menampilkan plat nomor pada nota';
    }
  } else if (input.isMbpUser && input.isGenset === false && !pertaminaDex) {
    // ROLE USER - SubDivisi MBP memilih BBM Kendaraan dan struk selain PERTAMINA DEX:
    // Tidak memfilter/memaksa plat nomor pada jenis Mobil & plat nomor mobil di struk, melainkan merujuk ke plat nomor di riwayat aktivitas.
    if (platNota) {
      platChecked = true;
      if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
      }
    } else {
      platChecked = false;
      platMatch = null;
      platSkipReason =
        input.vehicleType === 'Sepeda Motor'
          ? 'Sepeda Motor (nota BBM tidak menampilkan plat nomor)'
          : 'BBM Kendaraan MBP (merujuk plat nomor pada riwayat aktivitas)';
    }
  } else if (input.vehicleType === 'Sepeda Motor') {
    platChecked = false;
    platMatch = null;
    platSkipReason = 'Sepeda Motor (nota BBM tidak menampilkan plat nomor)';
  } else if (input.vehicleType === 'Mobil') {
    const nonPertaliteKnown = isNonPertaliteKnownFuel(extracted.jenisBbm);

    if (pertalite) {
      platChecked = true;
      if (!platNota) {
        platMatch = false;
        missingPlatOnMobilPertalite = true;
        needsEscalation = true;
      } else if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
      }
    } else if (platNota) {
      // Non-Pertalite or unspecified fuel, but receipt DOES print a plate number -> verify it
      platChecked = true;
      if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
      }
    } else if (nonPertaliteKnown) {
      // Mobil filling Pertamax/Solar/Dexlite/Pertamina Dex without plate on receipt -> valid
      platChecked = false;
      platMatch = null;
      platSkipReason = `Mobil non-Pertalite (${extracted.jenisBbm}) tidak wajib plat nomor pada nota`;
    } else {
      // Mobil with unknown fuel type and no plate detected: ask Flash to double-check fuel/plate,
      // but do not falsely fail if still non-Pertalite after escalation.
      platChecked = false;
      platMatch = null;
      platSkipReason = 'Jenis BBM bukan Pertalite / plat nomor tidak tercantum di nota';
      needsEscalation = true;
    }
  } else {
    // Unknown vehicle type: verify plate only if receipt clearly prints one
    if (platNota) {
      platChecked = true;
      if (platInput && platNota === platInput) {
        platMatch = true;
      } else {
        platMatch = false;
        mismatches.push('Plat Nomor');
      }
    } else {
      platChecked = false;
      platMatch = null;
      platSkipReason = 'Jenis kendaraan belum tercatat & plat tidak tercetak pada nota';
    }
  }

  // 5. Duplicate Transaction Number Check (multi-factor: No. Transaksi + Tanggal + Waktu + SPBU)
  const duplicateOfRequestUid = String(input.duplicateOfRequestUid || '').trim();
  const duplicateNoTransaksi = sanitizeNoTransaksiBbm(input.duplicateNoTransaksi || noTransaksiNota);
  const isDuplicateReceipt = Boolean(duplicateOfRequestUid && duplicateNoTransaksi);
  const duplicateContextParts: string[] = [`No. Trans: ${duplicateNoTransaksi}`];
  const waktuLabel = normalizeReceiptTimeToHm(extracted.waktuNota);
  const spbuLabel = buildSpbuDisplayLabel(extracted.kodeSpbu, extracted.namaSpbu);
  if (waktuLabel) duplicateContextParts.push(`Jam: ${waktuLabel}`);
  if (spbuLabel) duplicateContextParts.push(`SPBU: ${spbuLabel}`);
  const duplicateReceiptNote = isDuplicateReceipt
    ? `Nota Duplikat (${duplicateContextParts.join(', ')} sudah dipakai di ${duplicateOfRequestUid})`
    : '';

  // Build final BBMVerified string
  if (
    mismatches.length === 0 &&
    unreadableFields.length === 0 &&
    !missingPlatOnMobilPertalite &&
    !mbpFuelMismatchNote &&
    !duplicateReceiptNote
  ) {
    return {
      bbmVerified: 'Verified',
      isVerified: true,
      mismatches: [],
      unreadableFields: [],
      nominalMatch,
      tanggalMatch,
      platMatch,
      platChecked,
      platSkipReason,
      mbpFuelTypeMatch,
      mbpExpectedType,
      noTransaksiNota,
      isDuplicateReceipt: false,
      needsEscalation,
    };
  }

  const segments: string[] = [];
  if (duplicateReceiptNote) {
    segments.push(duplicateReceiptNote);
  }
  if (mismatches.length > 0) {
    segments.push(`${joinIndonesianList(mismatches)} tidak sesuai`);
  }
  if (mbpFuelMismatchNote) {
    segments.push(mbpFuelMismatchNote);
  }
  if (missingPlatOnMobilPertalite) {
    segments.push('Plat Nomor tidak tercantum di nota Pertalite');
  }
  if (unreadableFields.length > 0) {
    segments.push(`${joinIndonesianList(unreadableFields)} tidak terbaca`);
  }

  const allMismatches = [...mismatches];
  if (duplicateReceiptNote) allMismatches.push('Nota Duplikat');
  if (mbpFuelMismatchNote) allMismatches.push('Jenis BBM');
  if (missingPlatOnMobilPertalite) allMismatches.push('Plat Nomor');

  return {
    bbmVerified: segments.join('; '),
    isVerified: false,
    mismatches: allMismatches,
    unreadableFields,
    nominalMatch,
    tanggalMatch,
    platMatch,
    platChecked,
    platSkipReason,
    mbpFuelTypeMatch,
    mbpExpectedType,
    noTransaksiNota,
    isDuplicateReceipt,
    duplicateOfRequestUid: duplicateOfRequestUid || undefined,
    needsEscalation,
  };
}

export interface BbmVerifiableItemLike {
  id: string;
  requestId: string;
  isBBM?: boolean;
  bbmVerified?: string;
  noTransaksiBBM?: string;
}

export interface BbmParentRequestLike {
  id: string;
  status: string;
}

export function hasBbmNoTransaksi(item: Pick<BbmVerifiableItemLike, 'noTransaksiBBM'>): boolean {
  return Boolean(String(item.noTransaksiBBM || '').trim());
}

export function isBbmItemVerified(
  item: Pick<BbmVerifiableItemLike, 'bbmVerified' | 'noTransaksiBBM'>
): boolean {
  return (
    String(item.bbmVerified || '').trim().toLowerCase() === 'verified' &&
    hasBbmNoTransaksi(item)
  );
}

export function isBbmItemUnverified(
  item: Pick<BbmVerifiableItemLike, 'bbmVerified' | 'noTransaksiBBM'>
): boolean {
  return String(item.bbmVerified || '').trim() === '';
}

export function isBbmItemFailedVerification(
  item: Pick<BbmVerifiableItemLike, 'bbmVerified' | 'noTransaksiBBM'>
): boolean {
  const val = String(item.bbmVerified || '').trim();
  if (!val) return false;
  if (val.toLowerCase() !== 'verified') return true;
  return !hasBbmNoTransaksi(item);
}

export function getBbmFailureDisplayStatus(
  item: Pick<BbmVerifiableItemLike, 'bbmVerified' | 'noTransaksiBBM'>
): string {
  const val = String(item.bbmVerified || '').trim();
  if (!val) return '';
  if (val.toLowerCase() === 'verified' && !hasBbmNoTransaksi(item)) {
    return 'No. Transaksi tidak terbaca';
  }
  return val;
}

/**
 * Single source of truth for resolving active (non-CLOSED, non-CANCELLED) BBM usage items.
 * Deduplicates by uppercase ItemUID (latest row wins, matching /api/laporan) and uses the fresh
 * server BBM snapshot as authoritative when available so stale client caches never cause count drift.
 */
export function resolveActiveBbmUsageItems<T extends BbmVerifiableItemLike>(params: {
  usageItems: T[];
  serverBbmItems?: T[] | null;
  requests: BbmParentRequestLike[];
  localBbmOverrides?: Record<string, string>;
  localNoTransOverrides?: Record<string, string>;
}): T[] {
  const {
    usageItems,
    serverBbmItems,
    requests,
    localBbmOverrides,
    localNoTransOverrides,
  } = params;

  const activeNonClosedReqIds = new Set<string>();
  for (const r of requests) {
    if (!r?.id) continue;
    const st = String(r.status || '').trim().toUpperCase();
    if (st !== 'CLOSED' && st !== 'CANCELLED') {
      activeNonClosedReqIds.add(r.id.trim().toUpperCase());
    }
  }

  const byId = new Map<string, T>();
  const sourceItems = Array.isArray(serverBbmItems) ? serverBbmItems : usageItems;

  for (const item of sourceItems) {
    if (item?.isBBM === true && item.id && item.id.trim()) {
      byId.set(item.id.trim().toUpperCase(), item);
    }
  }

  const result: T[] = [];
  for (const [key, item] of byId.entries()) {
    const reqKey = String(item.requestId || '').trim().toUpperCase();
    if (!reqKey || !activeNonClosedReqIds.has(reqKey)) {
      continue;
    }
    const overrideVal = localBbmOverrides ? localBbmOverrides[key] : undefined;
    const overrideNoTrans = localNoTransOverrides ? localNoTransOverrides[key] : undefined;
    if (overrideVal !== undefined || overrideNoTrans !== undefined) {
      result.push({
        ...item,
        ...(overrideVal !== undefined ? { bbmVerified: overrideVal } : {}),
        ...(overrideNoTrans !== undefined ? { noTransaksiBBM: overrideNoTrans } : {}),
      });
    } else {
      result.push(item);
    }
  }

  return result;
}

