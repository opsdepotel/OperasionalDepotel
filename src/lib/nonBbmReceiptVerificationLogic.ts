/**
 * Pure Non-BBM Receipt AI Verification Logic (Multi-Receipt & Mixed Printed/Handwritten Support)
 * Shared safely between server (/api/ai/verify-non-bbm-receipt) and client (Administrator Dashboard).
 *
 * CRITICAL ARITHMETIC RULE:
 * AI extracts each individual receipt's nominal into `items[]`.
 * Total amount is ALWAYS summed deterministically in TypeScript (`totalNota`) rather than trusting LLM math.
 */

import { normalizeReceiptDateToYmd } from './bbmReceiptVerificationLogic.js';
import {
  classifyTextWithRules,
  compileCategoryRules,
  normalizeExpenseCategoryCode
} from './expenseCategoryRules.js';

export interface NonBbmReceiptSubItem {
  jenis: string;
  kategori?: string;
  tanggal: string;
  tanggalRaw?: string;
  nominal: number;
  isHandwritten: boolean;
  catatan: string;
  isToll?: boolean;
  isPartialEdge?: boolean;
  tollGate?: string;
  receiptTime?: string;
  receiptRef?: string;
  tollSignature?: string;
  duplicateOfRequestUid?: string;
  duplicateOfItemId?: string;
  duplicateSameRequestUid?: boolean;
}

export interface CrossRequestTollDuplicateMatch {
  itemIndex: number;
  duplicateOfRequestUid: string;
  duplicateOfItemId?: string;
  isSameRequestUid?: boolean;
  duplicateDisplayLabel?: string;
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
  ignoredEdgeItems?: NonBbmReceiptSubItem[];
  summary: string;
  tollSignatures?: string[];
  tollSignaturesJoined?: string;
  hasTollDuplicate?: boolean;
  duplicateTollUids?: string[];
}

export interface NonBbmPersistedDetail {
  totalNota: number;
  nominalInput: number;
  selisih: number;
  receiptCount: number;
  hasHandwritten: boolean;
  items: NonBbmReceiptSubItem[];
  ignoredEdgeItems?: NonBbmReceiptSubItem[];
  modelUsed: string;
  escalated: boolean;
  confidence: number;
  summary: string;
  checkedAt: string;
}

export interface ParsedTollSignature {
  raw: string;
  ymd: string;
  time: string;
  hhmm: string;
  nominal: number;
  gate: string;
  ref: string;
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

function normalizeTollDateToCompactYmd(raw?: string): string {
  const ymd = normalizeReceiptDateToYmd(raw);
  if (!ymd) return '';
  const year = Number(ymd.slice(0, 4));
  if (year < 2020 || year > 2099) return '';
  return ymd.replace(/-/g, '');
}

function normalizeTollTimeTokens(raw?: string): { timeToken: string; hhmm: string } {
  const s = String(raw || '').trim();
  if (!s) return { timeToken: '', hhmm: '' };
  const m = s.match(/(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?/);
  if (!m) return { timeToken: '', hhmm: '' };
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = m[3] !== undefined ? Number(m[3]) : null;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return { timeToken: '', hhmm: '' };
  if (ss !== null && (ss < 0 || ss > 59)) return { timeToken: '', hhmm: '' };

  const hhStr = String(hh).padStart(2, '0');
  const mmStr = String(mm).padStart(2, '0');
  const hhmm = `${hhStr}${mmStr}`;
  const timeToken = ss !== null ? `${hhmm}${String(ss).padStart(2, '0')}` : hhmm;
  return { timeToken, hhmm };
}

function normalizeTollGateToken(tollGate?: string, jenis?: string): string {
  const raw = String(tollGate || '').trim() || String(jenis || '').trim();
  if (!raw) return '';
  const stripped = raw
    .toUpperCase()
    .replace(
      /\b(STRUK|KARCIS|NOTA|BON|KUITANSI|GERBANG|RAMP|TOLL|TOL|JASA\s*MARGA|JASAMARGA|ASTRA\s*INFRA|ASTRA|HUTAMA\s*KARYA|E-?TOLL|MANDIRI|FLAZZ|BRIZZI|TAPCASH|FLO|GOL(?:ONGAN)?[\s\-]*[1-5IVX]+|GT)\b/g,
      ' '
    )
    .replace(/[^A-Z0-9]/g, '')
    .trim();
  return stripped.slice(0, 18);
}

function normalizeTollRefToken(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const stripped = s
    .toUpperCase()
    .replace(/^(?:NO(?:MOR)?\.?\s*)?(?:RESI|REF(?:ERENSI|F)?|TRX|GARDU|KARTU|CARD|TRACE|STAN|SEQ|CN|SN)\s*[:#\-=.]*\s*/i, '')
    .replace(/[^A-Z0-9]/g, '')
    .trim();
  if (!stripped || /^0+$/.test(stripped) || stripped.length < 2) return '';
  return stripped.slice(0, 16);
}

export function isPrintedTollReceiptSubItem(item: NonBbmReceiptSubItem): boolean {
  if (!item || item.isHandwritten) return false;
  if (item.isToll) return true;
  const hay = `${item.jenis || ''} ${item.tollGate || ''}`.toLowerCase();
  return /\b(tol|toll|jasamarga|jasa\s*marga|gerbang\s*tol|e-?toll|etoll)\b/i.test(hay);
}

export function buildTollReceiptSignature(item: NonBbmReceiptSubItem): string {
  if (!isPrintedTollReceiptSubItem(item)) return '';
  const nominal = Math.round(Number(item.nominal) || 0);
  if (nominal <= 0) return '';

  const ymd = normalizeTollDateToCompactYmd(item.tanggal);
  const { timeToken } = normalizeTollTimeTokens(item.receiptTime);
  if (!ymd || !timeToken) return '';

  const gate = normalizeTollGateToken(item.tollGate, item.jenis) || '-';
  const ref = normalizeTollRefToken(item.receiptRef) || '-';
  return `TOL|${ymd}|${timeToken}|${nominal}|${gate}|${ref}`;
}

export function parseTollSignaturesFromStored(raw?: string): ParsedTollSignature[] {
  const str = String(raw || '').trim();
  if (!str) return [];
  const parts = str.split(/[;\n]+/).map((p) => p.trim()).filter(Boolean);
  const parsed: ParsedTollSignature[] = [];

  for (const part of parts) {
    if (!part.toUpperCase().startsWith('TOL|')) continue;
    const segs = part.split('|');
    if (segs.length < 4) continue;
    const ymd = String(segs[1] || '').replace(/[^0-9]/g, '');
    const time = String(segs[2] || '').replace(/[^0-9]/g, '');
    const nominal = Math.round(Number(segs[3]) || 0);
    const gate = String(segs[4] || '-').trim().toUpperCase() || '-';
    const ref = String(segs[5] || '-').trim().toUpperCase() || '-';
    if (ymd.length !== 8 || (time.length !== 4 && time.length !== 6) || nominal <= 0) continue;
    parsed.push({
      raw: part,
      ymd,
      time,
      hhmm: time.slice(0, 4),
      nominal,
      gate,
      ref,
    });
  }

  return parsed;
}

export function areTollSignaturesDuplicate(a: ParsedTollSignature, b: ParsedTollSignature): boolean {
  if (a.ymd !== b.ymd || a.nominal !== b.nominal || a.hhmm !== b.hhmm) {
    return false;
  }

  const bothHaveSeconds = a.time.length === 6 && b.time.length === 6;
  if (bothHaveSeconds && a.time !== b.time) {
    return false;
  }

  const hasRefA = a.ref !== '-' && a.ref.length >= 3;
  const hasRefB = b.ref !== '-' && b.ref.length >= 3;
  const refMatches = hasRefA && hasRefB && (a.ref.includes(b.ref) || b.ref.includes(a.ref));
  if (hasRefA && hasRefB && !refMatches) {
    return false;
  }

  const hasGateA = a.gate !== '-' && a.gate.length >= 2;
  const hasGateB = b.gate !== '-' && b.gate.length >= 2;
  const gateMatches = hasGateA && hasGateB && (a.gate.includes(b.gate) || b.gate.includes(a.gate));
  if (hasGateA && hasGateB && !gateMatches) {
    return false;
  }

  if (!bothHaveSeconds && !gateMatches && !refMatches) {
    return false;
  }

  return true;
}

export function collectTollSignaturesFromItems(items: NonBbmReceiptSubItem[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const it of items || []) {
    const sig = it.tollSignature || buildTollReceiptSignature(it);
    if (sig && !seen.has(sig)) {
      seen.add(sig);
      unique.push(sig);
    }
  }
  return unique;
}

const SUB_ITEM_CATEGORY_RULES = compileCategoryRules();

export function sanitizeExtractedNonBbmReceiptData(raw: any): ExtractedNonBbmReceiptData {
  const safe = raw && typeof raw === 'object' ? raw : {};

  const rawItems: any[] = Array.isArray(safe.items) ? safe.items : [];
  const items: NonBbmReceiptSubItem[] = rawItems
    .map((entry: any) => {
      const obj = entry && typeof entry === 'object' ? entry : {};
      const nominal = parseNonBbmNominal(obj.nominal);
      const jenis = String(obj.jenis || '').trim().slice(0, 80) || 'Bon / Nota';
      const tanggalRaw = String(obj.tanggalRaw || '').trim().slice(0, 40);
      // Deterministic Indonesian DD-MM-YYYY priority: parse verbatim tanggalRaw before LLM-converted tanggal
      const tanggal =
        normalizeReceiptDateToYmd(tanggalRaw) ||
        normalizeReceiptDateToYmd(obj.tanggal) ||
        String(obj.tanggal || '').trim().slice(0, 20);
      const isHandwritten = Boolean(obj.isHandwritten);
      const catatan = String(obj.catatan || '').trim().slice(0, 120);
      const isToll =
        Boolean(obj.isToll) ||
        (!isHandwritten && /\b(tol|toll|jasamarga|jasa\s*marga|gerbang\s*tol|e-?toll|etoll)\b/i.test(jenis));
      const isPartialEdge = Boolean(obj.isPartialEdge);
      const tollGate = String(obj.tollGate || '').trim().slice(0, 50);
      const receiptTime = String(obj.receiptTime || '').trim().slice(0, 16);
      const receiptRef = String(obj.receiptRef || '').trim().slice(0, 30);

      let kategori: string | undefined = isToll
        ? 'TOLL'
        : normalizeExpenseCategoryCode(obj.kategori) || undefined;
      if (!kategori || kategori === 'LAINNYA') {
        const inferred = classifyTextWithRules(`${jenis} ${catatan}`, SUB_ITEM_CATEGORY_RULES);
        if (inferred.categories.length === 1) {
          kategori = inferred.categories[0];
        } else if (!kategori) {
          kategori = 'LAINNYA';
        }
      }

      const subItem: NonBbmReceiptSubItem = {
        jenis,
        ...(kategori ? { kategori } : {}),
        tanggal,
        ...(tanggalRaw ? { tanggalRaw } : {}),
        nominal,
        isHandwritten,
        catatan,
        ...(isToll ? { isToll: true } : {}),
        ...(isPartialEdge ? { isPartialEdge: true } : {}),
        ...(tollGate ? { tollGate } : {}),
        ...(receiptTime ? { receiptTime } : {}),
        ...(receiptRef ? { receiptRef } : {}),
      };

      const sig = String(obj.tollSignature || '').trim() || buildTollReceiptSignature(subItem);
      if (sig) {
        subItem.tollSignature = sig;
      }
      if (obj.duplicateOfRequestUid) {
        subItem.duplicateOfRequestUid = String(obj.duplicateOfRequestUid).trim().slice(0, 80);
      }
      if (obj.duplicateOfItemId) {
        subItem.duplicateOfItemId = String(obj.duplicateOfItemId).trim().slice(0, 60);
      }
      if (obj.duplicateSameRequestUid) {
        subItem.duplicateSameRequestUid = true;
      }

      return subItem;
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

export function isNonBbmTollDuplicateStatus(raw?: string): boolean {
  return String(raw || '').trim().toLowerCase().startsWith('duplikat nota tol');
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
  const bonMatch = str.match(/\|\s*(\d+)\s*bon\b/i) || str.match(/(\d+)\s*bon\b/i);
  const receiptCount = bonMatch ? Math.max(0, Number(bonMatch[1]) || 0) : 0;

  // Pattern 1: "Selisih Nominal (Nota Rp 30.000 vs Input Rp 35.000 | 3 bon)" or "Duplikat Nota Tol ... • Nota Rp 30.000 ..."
  const selisihMatch = str.match(/Nota\s+Rp\s*([0-9.,]+)/i);
  if (selisihMatch && selisihMatch[1]) {
    const totalNota = parseNonBbmNominal(selisihMatch[1]);
    return {
      totalNota,
      receiptCount,
      selisih: nominalInput > 0 ? totalNota - nominalInput : 0,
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

  // Filter out accidental partial/edge-cropped receipts that intruded into the photo frame
  // ONLY when intact main receipts exist and excluding them matches (or brings total closer to) nominalInput.
  // If adding the edge receipt is actually required to match nominalInput, keep it so claimed slips remain audited.
  const allItems = Array.isArray(extracted.items) ? extracted.items : [];
  const mainItems = allItems.filter((it) => !it.isPartialEdge);
  const edgeItems = allItems.filter((it) => Boolean(it.isPartialEdge));

  let effectiveItems = allItems;
  let ignoredEdgeItems: NonBbmReceiptSubItem[] = [];

  if (edgeItems.length > 0 && mainItems.length > 0) {
    const mainTotal = mainItems.reduce((sum, item) => sum + (Number(item.nominal) || 0), 0);
    const allTotal = allItems.reduce((sum, item) => sum + (Number(item.nominal) || 0), 0);

    if (nominalInput > 0) {
      const mainDiff = Math.abs(mainTotal - nominalInput);
      const allDiff = Math.abs(allTotal - nominalInput);
      if (mainDiff <= 100 || (allDiff > 100 && mainDiff < allDiff)) {
        effectiveItems = mainItems;
        ignoredEdgeItems = edgeItems;
      }
    } else {
      effectiveItems = mainItems;
      ignoredEdgeItems = edgeItems;
    }
  }

  const totalNota = effectiveItems.reduce((sum, item) => sum + (Number(item.nominal) || 0), 0);
  const selisih = totalNota - nominalInput;
  const bonCount = effectiveItems.length;
  const effectiveHasHandwritten = effectiveItems.some((it) => it.isHandwritten);

  const tollSignatures = collectTollSignaturesFromItems(effectiveItems);
  const tollSignaturesJoined = tollSignatures.join(';');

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
      ...(ignoredEdgeItems.length > 0 ? { ignoredEdgeItems } : {}),
      summary: extracted.summary || 'Nominal pada nota tidak dapat terbaca.',
      tollSignatures: [],
      tollSignaturesJoined: '',
    };
  }

  const totalFmt = formatNonBbmRupiah(totalNota);
  const bonLabel = `${bonCount} bon`;

  // Detect intra-photo duplicate toll slips (e.g., identical slip copied twice in the same collage)
  const parsedOwnSigs: Array<{ idx: number; parsed: ParsedTollSignature }> = [];
  let intraDuplicateCount = 0;
  const markedItems = effectiveItems.map((item, idx) => {
    const sigStr = item.tollSignature || buildTollReceiptSignature(item);
    const parsedList = sigStr ? parseTollSignaturesFromStored(sigStr) : [];
    const parsedSig = parsedList[0];
    if (parsedSig) {
      const matchedEarlier = parsedOwnSigs.find((prev) => areTollSignaturesDuplicate(prev.parsed, parsedSig));
      if (matchedEarlier) {
        intraDuplicateCount++;
        return {
          ...item,
          tollSignature: sigStr,
          duplicateOfRequestUid: 'FOTO_SAMA',
        };
      }
      parsedOwnSigs.push({ idx, parsed: parsedSig });
      return { ...item, tollSignature: sigStr };
    }
    return item;
  });

  if (intraDuplicateCount > 0) {
    const mismatchNote =
      nominalInput > 0 && Math.abs(totalNota - nominalInput) > 100
        ? `Selisih Nota ${totalFmt} vs Input ${formatNonBbmRupiah(nominalInput)}`
        : nominalInput > 0
          ? `Nota ${totalFmt} vs Input ${formatNonBbmRupiah(nominalInput)}`
          : `Nota ${totalFmt}`;
    return {
      nonBbmVerified: `Duplikat Nota Tol (${intraDuplicateCount} bon ganda dalam 1 foto) • ${mismatchNote} | ${bonLabel}`,
      isMatched: false,
      totalNota,
      nominalInput,
      selisih,
      receiptCount: bonCount,
      hasHandwritten: effectiveHasHandwritten,
      items: markedItems,
      ...(ignoredEdgeItems.length > 0 ? { ignoredEdgeItems } : {}),
      summary: extracted.summary,
      tollSignatures,
      tollSignaturesJoined,
      hasTollDuplicate: true,
      duplicateTollUids: ['FOTO_SAMA'],
    };
  }

  // When nominalInput is 0 (e.g. standalone photo test without input nominal), report extracted total cleanly
  if (nominalInput <= 0) {
    return {
      nonBbmVerified: `Terbaca (${totalFmt} | ${bonLabel})`,
      isMatched: true,
      totalNota,
      nominalInput: 0,
      selisih: totalNota,
      receiptCount: bonCount,
      hasHandwritten: effectiveHasHandwritten,
      items: markedItems,
      ...(ignoredEdgeItems.length > 0 ? { ignoredEdgeItems } : {}),
      summary: extracted.summary,
      tollSignatures,
      tollSignaturesJoined,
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
    hasHandwritten: effectiveHasHandwritten,
    items: markedItems,
    ...(ignoredEdgeItems.length > 0 ? { ignoredEdgeItems } : {}),
    summary: extracted.summary,
    tollSignatures,
    tollSignaturesJoined,
  };
}

export function applyCrossRequestTollDuplicatesToEvaluation(
  evaluation: NonBbmVerificationEvaluation,
  duplicateMatches: CrossRequestTollDuplicateMatch[]
): NonBbmVerificationEvaluation {
  if (!duplicateMatches || duplicateMatches.length === 0) {
    return evaluation;
  }

  const dupByIndex = new Map<number, CrossRequestTollDuplicateMatch>();
  const uniqueLabels: string[] = [];
  const seenLabel = new Set<string>();
  let allSameRequestUid = true;

  for (const m of duplicateMatches) {
    if (!dupByIndex.has(m.itemIndex)) {
      dupByIndex.set(m.itemIndex, m);
    }
    if (!m.isSameRequestUid) {
      allSameRequestUid = false;
    }
    const displayLabel = String(
      m.duplicateDisplayLabel ||
        (m.isSameRequestUid && m.duplicateOfItemId
          ? `item lain di UID ini [${m.duplicateOfItemId}]`
          : m.duplicateOfRequestUid || '')
    ).trim();
    if (displayLabel && !seenLabel.has(displayLabel.toUpperCase())) {
      seenLabel.add(displayLabel.toUpperCase());
      uniqueLabels.push(displayLabel);
    }
  }

  const updatedItems = evaluation.items.map((it, idx) => {
    const match = dupByIndex.get(idx);
    if (!match) return it;
    return {
      ...it,
      duplicateOfRequestUid:
        match.isSameRequestUid && match.duplicateDisplayLabel
          ? match.duplicateDisplayLabel
          : match.duplicateOfRequestUid,
      ...(match.duplicateOfItemId ? { duplicateOfItemId: match.duplicateOfItemId } : {}),
      ...(match.isSameRequestUid ? { duplicateSameRequestUid: true } : {}),
    };
  });

  const dupCount = dupByIndex.size;
  const targetLabel =
    uniqueLabels.length <= 2
      ? uniqueLabels.join(', ')
      : `${uniqueLabels.slice(0, 2).join(', ')} (+${uniqueLabels.length - 2})`;
  const totalFmt = formatNonBbmRupiah(evaluation.totalNota);
  const bonLabel = `${evaluation.receiptCount} bon`;
  const hasNominalMismatch =
    evaluation.nominalInput > 0 && Math.abs(evaluation.totalNota - evaluation.nominalInput) > 100;
  const nominalPart =
    evaluation.nominalInput > 0
      ? hasNominalMismatch
        ? `Selisih Nota ${totalFmt} vs Input ${formatNonBbmRupiah(evaluation.nominalInput)}`
        : `Nota ${totalFmt} vs Input ${formatNonBbmRupiah(evaluation.nominalInput)}`
      : `Nota ${totalFmt}`;

  const duplicateReasonText = allSameRequestUid
    ? `${dupCount} bon juga tercatat di item lain pada UID ini • ${targetLabel}`
    : `${dupCount} bon dipakai di ${targetLabel}`;

  return {
    ...evaluation,
    nonBbmVerified: `Duplikat Nota Tol (${duplicateReasonText}) • ${nominalPart} | ${bonLabel}`,
    isMatched: false,
    items: updatedItems,
    hasTollDuplicate: true,
    duplicateTollUids: uniqueLabels,
  };
}

export function serializeNonBbmDetail(detail: NonBbmPersistedDetail): string {
  try {
    const serializeSubItem = (it: NonBbmReceiptSubItem): NonBbmReceiptSubItem => ({
      jenis: String(it.jenis || '').slice(0, 60),
      tanggal: String(it.tanggal || '').slice(0, 16),
      nominal: Math.round(Number(it.nominal) || 0),
      isHandwritten: Boolean(it.isHandwritten),
      catatan: String(it.catatan || '').slice(0, 80),
      ...(it.isToll ? { isToll: true } : {}),
      ...(it.isPartialEdge ? { isPartialEdge: true } : {}),
      ...(it.tollGate ? { tollGate: String(it.tollGate).slice(0, 40) } : {}),
      ...(it.receiptTime ? { receiptTime: String(it.receiptTime).slice(0, 12) } : {}),
      ...(it.receiptRef ? { receiptRef: String(it.receiptRef).slice(0, 24) } : {}),
      ...(it.tollSignature ? { tollSignature: String(it.tollSignature).slice(0, 72) } : {}),
      ...(it.duplicateOfRequestUid
        ? { duplicateOfRequestUid: String(it.duplicateOfRequestUid).slice(0, 80) }
        : {}),
      ...(it.duplicateOfItemId
        ? { duplicateOfItemId: String(it.duplicateOfItemId).slice(0, 60) }
        : {}),
      ...(it.duplicateSameRequestUid ? { duplicateSameRequestUid: true } : {}),
    });

    const compactIgnored = Array.isArray(detail.ignoredEdgeItems)
      ? detail.ignoredEdgeItems.slice(0, 5).map(serializeSubItem)
      : [];

    // Keep compact JSON within Google Sheets cell limits
    const compact: NonBbmPersistedDetail = {
      totalNota: Math.round(Number(detail.totalNota) || 0),
      nominalInput: Math.round(Number(detail.nominalInput) || 0),
      selisih: Math.round(Number(detail.selisih) || 0),
      receiptCount: Math.max(0, Math.round(Number(detail.receiptCount) || 0)),
      hasHandwritten: Boolean(detail.hasHandwritten),
      items: Array.isArray(detail.items) ? detail.items.slice(0, 20).map(serializeSubItem) : [],
      ...(compactIgnored.length > 0 ? { ignoredEdgeItems: compactIgnored } : {}),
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
    const parseSubItem = (it: any): NonBbmReceiptSubItem => ({
      jenis: String(it?.jenis || 'Bon / Nota'),
      tanggal: String(it?.tanggal || ''),
      nominal: Math.round(Number(it?.nominal) || 0),
      isHandwritten: Boolean(it?.isHandwritten),
      catatan: String(it?.catatan || ''),
      ...(it?.isToll ? { isToll: true } : {}),
      ...(it?.isPartialEdge ? { isPartialEdge: true } : {}),
      ...(it?.tollGate ? { tollGate: String(it.tollGate) } : {}),
      ...(it?.receiptTime ? { receiptTime: String(it.receiptTime) } : {}),
      ...(it?.receiptRef ? { receiptRef: String(it.receiptRef) } : {}),
      ...(it?.tollSignature ? { tollSignature: String(it.tollSignature) } : {}),
      ...(it?.duplicateOfRequestUid
        ? { duplicateOfRequestUid: String(it.duplicateOfRequestUid) }
        : {}),
      ...(it?.duplicateOfItemId
        ? { duplicateOfItemId: String(it.duplicateOfItemId) }
        : {}),
      ...(it?.duplicateSameRequestUid ? { duplicateSameRequestUid: true } : {}),
    });

    const parsedIgnored = Array.isArray(parsed.ignoredEdgeItems)
      ? parsed.ignoredEdgeItems.map(parseSubItem)
      : [];

    return {
      totalNota: Math.round(Number(parsed.totalNota) || 0),
      nominalInput: Math.round(Number(parsed.nominalInput) || 0),
      selisih: Math.round(Number(parsed.selisih) || 0),
      receiptCount: Math.max(0, Math.round(Number(parsed.receiptCount) || 0)),
      hasHandwritten: Boolean(parsed.hasHandwritten),
      items: Array.isArray(parsed.items) ? parsed.items.map(parseSubItem) : [],
      ...(parsedIgnored.length > 0 ? { ignoredEdgeItems: parsedIgnored } : {}),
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
