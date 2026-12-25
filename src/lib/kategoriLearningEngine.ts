/**
 * 3-Layer Adaptive Learning Engine for Kategori Laporan.
 *
 * Learns continuously from Administrator / Finance `MANUAL` categorizations stored in
 * the `KategoriLaporan` table (already cached in L1 RAM + L2 Firestore -> 0 extra Sheets API calls):
 *
 * - Layer A (Exact / Normalized Phrase Memory):
 *   Normalizes volatile details (currency, dates, site IDs, license plates) and matches exact
 *   canonical descriptions that Admin/Finance previously categorized consistently.
 * - Layer B (Token & Bigram Statistical Similarity):
 *   Learns domain-specific field terms, vendor names, and bigrams from `MANUAL` history
 *   with strict dominance & minimum-evidence thresholds so the system never overfits.
 * - Layer C (Dynamic Few-Shot Prompt Builder):
 *   Selects up to N most relevant `MANUAL` examples to inject into Gemini's Non-BBM receipt
 *   prompt so AI adopts company-specific categorization standards automatically.
 */

import type { KategoriLaporanRow } from '../types.js';
import {
  CATEGORY_MAP,
  ExpenseCategoryCode,
  normalizeExpenseCategoryCode
} from './expenseCategoryRules.js';

export type LearnedCategoryCode = ExpenseCategoryCode | 'LAINNYA';

export interface LearnedPrediction {
  code: LearnedCategoryCode;
  label: string;
  layer: 'LAYER_A_EXACT' | 'LAYER_B_TOKEN';
  confidence: number; // 0 - 100
  supportCount: number;
  dominance: number; // 0 - 1
  matchedPattern: string;
}

export interface FewShotManualExample {
  keterangan: string;
  normalized: string;
  categoryCode: LearnedCategoryCode;
  categoryLabel: string;
  count: number;
  latestMs: number;
}

interface CategoryVoteBucket {
  count: number;
  weightedScore: number;
  latestMs: number;
  sampleText: string;
}

interface PhraseStat {
  normalized: string;
  totalCount: number;
  totalWeight: number;
  latestMs: number;
  byCategory: Map<LearnedCategoryCode, CategoryVoteBucket>;
}

interface TokenStat {
  token: string;
  isBigram: boolean;
  totalCount: number;
  totalWeight: number;
  byCategory: Map<LearnedCategoryCode, { count: number; weightedScore: number }>;
}

export interface KategoriLearningModel {
  manualRowCount: number;
  uniquePhraseCount: number;
  uniqueTokenCount: number;
  phraseStats: Map<string, PhraseStat>;
  tokenStats: Map<string, TokenStat>;
  examples: FewShotManualExample[];
  builtAt: number;
}

const STOPWORDS = new Set<string>([
  'yang', 'dan', 'atau', 'di', 'ke', 'dari', 'untuk', 'pada', 'dengan', 'dalam',
  'oleh', 'per', 'ini', 'itu', 'nya', 'juga', 'sudah', 'belum', 'tidak', 'bukan',
  'biaya', 'pembayaran', 'bayar', 'uang', 'dana', 'beli', 'pembelian', 'belanja',
  'nota', 'bon', 'struk', 'kwitansi', 'kuitansi', 'receipt', 'invoice', 'item',
  'tgl', 'tanggal', 'hari', 'bulan', 'tahun', 'jam', 'waktu',
  'site', 'lokasi', 'area', 'wilayah', 'proyek', 'project', 'operasional',
  'kegiatan', 'lapangan', 'keperluan', 'tambahan', 'lain', 'lainnya', 'pengeluaran',
  'pcs', 'unit', 'buah', 'kali', 'orang', 'org', 'paket', 'set', 'box', 'dus',
  'selisih', 'terbaca', 'manual', 'auto', 'revisi', 'perbaikan', 'talangan', 'pengajuan'
]);

function parseTimestampMs(raw?: string): number {
  const s = String(raw || '').trim();
  if (!s) return 0;
  const iso = s.includes('T') ? s : s.replace(' ', 'T');
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/**
 * Strips volatile operational tokens (currency amounts, dates, site IDs, license plates,
 * UIDs, and auto-generated brackets) to extract a stable canonical phrase.
 */
export function normalizeLearningText(raw: string): string {
  let s = String(raw || '').toLowerCase();
  if (!s.trim()) return '';

  // Remove bracketed auto-tags such as [Toll, Parkir] or [DANA TALANGAN]
  s = s.replace(/\[[^\]]*\]/g, ' ');
  // Remove UIDs like OP-2026..., OPT-..., BBMDS..., ADJ-..., TFDS...
  s = s.replace(/\b(?:op|opt|adj|bbmds|tfds|kat|hist)-[a-z0-9_-]+\b/g, ' ');
  // Remove ISO / DMY dates
  s = s.replace(/\b\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}\b/g, ' ');
  s = s.replace(/\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\b/g, ' ');
  // Remove Indonesian license plates (e.g. b 1234 abc, d 987 xy)
  s = s.replace(/\b[a-z]{1,2}\s*\d{3,4}\s*[a-z]{1,3}\b/g, ' ');
  // Remove site codes with digits (e.g. jkt012, bks-045, sby_12)
  s = s.replace(/\b[a-z]{2,5}[-_]?\d{2,6}[a-z]?\b/g, ' ');
  // Remove currency expressions (rp 50.000, 50rb, 50k, idr 100000)
  s = s.replace(/\b(?:rp|idr)\.?\s*\d[\d.,]*\s*(?:rb|ribu|k|jt|juta)?\b/g, ' ');
  s = s.replace(/\b\d[\d.,]*\s*(?:rb|ribu|k|jt|juta|liter|ltr|lt|km|ml|gr|kg|pcs|x)\b/g, ' ');
  // Keep letters and spaces only
  s = s.replace(/[^a-z\s]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/**
 * Extracts meaningful unigrams and bigrams from normalized text.
 */
export function extractLearningTokens(normalizedText: string): {
  unigrams: string[];
  bigrams: string[];
} {
  if (!normalizedText) return { unigrams: [], bigrams: [] };
  const rawWords = normalizedText.split(' ').filter(Boolean);
  const meaningful = rawWords.filter(w => w.length >= 3 && !STOPWORDS.has(w));

  const unigrams = Array.from(new Set(meaningful));
  const bigramSet = new Set<string>();
  for (let i = 0; i < meaningful.length - 1; i++) {
    bigramSet.add(`${meaningful[i]} ${meaningful[i + 1]}`);
  }
  return {
    unigrams,
    bigrams: Array.from(bigramSet)
  };
}

function resolveLearnableCategory(rawKategori: string): LearnedCategoryCode | null {
  const trimmed = String(rawKategori || '').trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  // Never learn from unresolved/warning buckets
  if (
    upper.includes('PERLU CEK') ||
    upper.includes('BELUM TERKATEGORI') ||
    upper.includes('CAMPURAN') ||
    upper.includes('SELISIH')
  ) {
    return null;
  }
  return normalizeExpenseCategoryCode(trimmed);
}

function getLabelForCode(code: LearnedCategoryCode): string {
  if (code === 'LAINNYA') return 'Lainnya';
  return CATEGORY_MAP[code]?.label || 'Lainnya';
}

/**
 * Builds the in-memory adaptive learning model from existing `KategoriLaporan` rows.
 * Only rows with `sumber === 'MANUAL'` act as authoritative teachers.
 */
export function buildKategoriLearningModel(
  rows: KategoriLaporanRow[]
): KategoriLearningModel {
  const phraseStats = new Map<string, PhraseStat>();
  const tokenStats = new Map<string, TokenStat>();

  const manualRows = (Array.isArray(rows) ? rows : []).filter(
    r => String(r?.sumber || '').trim().toUpperCase() === 'MANUAL'
  );

  // Compute time range for gentle recency weighting (newer corrections carry up to 1.35x weight)
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = 0;
  for (const r of manualRows) {
    const ms = parseTimestampMs(r.updatedAt) || parseTimestampMs(r.tanggal);
    if (ms > 0) {
      if (ms < minMs) minMs = ms;
      if (ms > maxMs) maxMs = ms;
    }
  }
  const timeSpanMs = maxMs > minMs ? maxMs - minMs : 0;

  let learnedRowCount = 0;

  for (const row of manualRows) {
    const code = resolveLearnableCategory(row.kategori);
    if (!code) continue;

    const rawKet = String(row.keterangan || '').trim();
    if (!rawKet || rawKet === '-' || /^selisih nota/i.test(rawKet)) continue;

    const normalized = normalizeLearningText(rawKet);
    if (!normalized || normalized.length < 3) continue;

    const { unigrams, bigrams } = extractLearningTokens(normalized);
    if (unigrams.length === 0) continue;

    learnedRowCount++;

    const rowMs = parseTimestampMs(row.updatedAt) || parseTimestampMs(row.tanggal);
    const recencyWeight =
      timeSpanMs > 0 && rowMs > 0
        ? 1.0 + 0.35 * Math.max(0, Math.min(1, (rowMs - minMs) / timeSpanMs))
        : 1.0;

    // 1. Update Layer A exact normalized phrase statistics
    let pStat = phraseStats.get(normalized);
    if (!pStat) {
      pStat = {
        normalized,
        totalCount: 0,
        totalWeight: 0,
        latestMs: rowMs,
        byCategory: new Map()
      };
      phraseStats.set(normalized, pStat);
    }
    pStat.totalCount += 1;
    pStat.totalWeight += recencyWeight;
    if (rowMs > pStat.latestMs) pStat.latestMs = rowMs;

    const existingCatBucket = pStat.byCategory.get(code);
    if (existingCatBucket) {
      existingCatBucket.count += 1;
      existingCatBucket.weightedScore += recencyWeight;
      if (rowMs >= existingCatBucket.latestMs) {
        existingCatBucket.latestMs = rowMs;
        existingCatBucket.sampleText = rawKet;
      }
    } else {
      pStat.byCategory.set(code, {
        count: 1,
        weightedScore: recencyWeight,
        latestMs: rowMs,
        sampleText: rawKet
      });
    }

    // 2. Update Layer B token & bigram statistics (exclude LAINNYA from token voting so
    //    catch-all "Lainnya" rows don't dilute specific standard category signals)
    if (code !== 'LAINNYA') {
      const addTokenVote = (token: string, isBigram: boolean) => {
        let tStat = tokenStats.get(token);
        if (!tStat) {
          tStat = {
            token,
            isBigram,
            totalCount: 0,
            totalWeight: 0,
            byCategory: new Map()
          };
          tokenStats.set(token, tStat);
        }
        tStat.totalCount += 1;
        tStat.totalWeight += recencyWeight;
        const catEntry = tStat.byCategory.get(code);
        if (catEntry) {
          catEntry.count += 1;
          catEntry.weightedScore += recencyWeight;
        } else {
          tStat.byCategory.set(code, { count: 1, weightedScore: recencyWeight });
        }
      };

      for (const u of unigrams) addTokenVote(u, false);
      for (const b of bigrams) addTokenVote(b, true);
    }
  }

  // Build deduplicated high-confidence example pool for Layer C (Few-Shot Gemini Prompt)
  const examples: FewShotManualExample[] = [];
  for (const pStat of phraseStats.values()) {
    let bestCode: LearnedCategoryCode | null = null;
    let bestBucket: CategoryVoteBucket | null = null;
    for (const [code, bucket] of pStat.byCategory.entries()) {
      if (!bestBucket || bucket.weightedScore > bestBucket.weightedScore) {
        bestCode = code;
        bestBucket = bucket;
      }
    }
    if (!bestCode || !bestBucket) continue;
    const dominance = pStat.totalWeight > 0 ? bestBucket.weightedScore / pStat.totalWeight : 0;
    if (dominance < 0.75) continue;
    if (bestCode === 'LAINNYA' && bestBucket.count < 2) continue;

    examples.push({
      keterangan: bestBucket.sampleText.slice(0, 90),
      normalized: pStat.normalized,
      categoryCode: bestCode,
      categoryLabel: getLabelForCode(bestCode),
      count: bestBucket.count,
      latestMs: bestBucket.latestMs
    });
  }

  examples.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return b.latestMs - a.latestMs;
  });

  return {
    manualRowCount: learnedRowCount,
    uniquePhraseCount: phraseStats.size,
    uniqueTokenCount: tokenStats.size,
    phraseStats,
    tokenStats,
    examples,
    builtAt: Date.now()
  };
}

/**
 * Layer A: Exact normalized phrase match against Admin/Finance `MANUAL` history.
 * High precision: requires >= 75% weighted consensus (no unresolved conflict).
 */
export function predictLayerAExact(
  text: string,
  model: KategoriLearningModel | null | undefined,
  options?: { minSupportCount?: number; minDominance?: number }
): LearnedPrediction | null {
  if (!model || model.uniquePhraseCount === 0) return null;

  const normalized = normalizeLearningText(text);
  if (!normalized || normalized.length < 4) return null;

  const pStat = model.phraseStats.get(normalized);
  if (!pStat || pStat.totalWeight <= 0) return null;

  let bestCode: LearnedCategoryCode | null = null;
  let bestBucket: CategoryVoteBucket | null = null;
  for (const [code, bucket] of pStat.byCategory.entries()) {
    if (!bestBucket || bucket.weightedScore > bestBucket.weightedScore) {
      bestCode = code;
      bestBucket = bucket;
    }
  }
  if (!bestCode || !bestBucket) return null;

  const dominance = bestBucket.weightedScore / pStat.totalWeight;
  const requiredDominance = options?.minDominance ?? 0.75;
  const requiredSupport =
    options?.minSupportCount ?? (bestCode === 'LAINNYA' ? 2 : 1);

  if (bestBucket.count < requiredSupport || dominance < requiredDominance) {
    return null;
  }

  const confidence = Math.min(
    99,
    Math.round(78 + dominance * 15 + Math.min(6, bestBucket.count * 2))
  );

  return {
    code: bestCode,
    label: getLabelForCode(bestCode),
    layer: 'LAYER_A_EXACT',
    confidence,
    supportCount: bestBucket.count,
    dominance,
    matchedPattern: normalized
  };
}

/**
 * Layer B: Token & Bigram similarity prediction from Admin/Finance `MANUAL` history.
 * Used when Layer 1 text rules cannot resolve the description (`AMBIGU`).
 * Enforces strict evidence & margin guards to prevent false generalizations.
 */
export function predictLayerBTokenSimilarity(
  text: string,
  model: KategoriLearningModel | null | undefined
): LearnedPrediction | null {
  if (!model || model.manualRowCount < 2 || model.uniqueTokenCount === 0) return null;

  const normalized = normalizeLearningText(text);
  if (!normalized) return null;

  const { unigrams, bigrams } = extractLearningTokens(normalized);
  if (unigrams.length === 0 && bigrams.length === 0) return null;

  const scoresByCategory = new Map<ExpenseCategoryCode, number>();
  const evidenceCountByCategory = new Map<ExpenseCategoryCode, number>();
  const matchedTokensByCategory = new Map<ExpenseCategoryCode, string[]>();

  const scoreFeature = (token: string, isBigram: boolean) => {
    const tStat = model.tokenStats.get(token);
    if (!tStat || tStat.totalWeight <= 0) return;
    // Require at least 2 occurrences for unigrams so one-off incidental words don't overfit;
    // bigrams are much more specific so 1 consistent manual occurrence can contribute cautiously.
    if (!isBigram && tStat.totalCount < 2) return;

    // Specificity (purity) of this token toward a category
    const idf = Math.log(1 + model.manualRowCount / (1 + tStat.totalCount)) + 0.5;
    const featureMultiplier = isBigram ? 2.2 : 1.0;

    for (const [rawCode, catStat] of tStat.byCategory.entries()) {
      if (rawCode === 'LAINNYA') continue;
      const purity = catStat.weightedScore / tStat.totalWeight;
      if (purity < 0.65) continue;

      const contribution =
        featureMultiplier *
        idf *
        purity *
        Math.log2(1 + catStat.count);

      scoresByCategory.set(rawCode, (scoresByCategory.get(rawCode) || 0) + contribution);
      evidenceCountByCategory.set(
        rawCode,
        Math.max(evidenceCountByCategory.get(rawCode) || 0, catStat.count)
      );
      const list = matchedTokensByCategory.get(rawCode) || [];
      if (list.length < 4) list.push(token);
      matchedTokensByCategory.set(rawCode, list);
    }
  };

  for (const b of bigrams) scoreFeature(b, true);
  for (const u of unigrams) scoreFeature(u, false);

  if (scoresByCategory.size === 0) return null;

  const ranked = Array.from(scoresByCategory.entries()).sort((a, b) => b[1] - a[1]);
  const [topCode, topScore] = ranked[0];
  const runnerUpScore = ranked.length > 1 ? ranked[1][1] : 0;
  const totalScore = ranked.reduce((sum, [, sc]) => sum + sc, 0);

  if (totalScore <= 0 || topScore < 1.35) return null;

  const dominance = topScore / totalScore;
  const marginRatio = runnerUpScore > 0 ? topScore / runnerUpScore : 99;
  const maxSupport = evidenceCountByCategory.get(topCode) || 0;

  // Strict safety gates so ambiguous/weak signals stay PERLU_CEK instead of wrong guesses
  if (maxSupport < 2 || dominance < 0.72 || marginRatio < 2.0) {
    return null;
  }

  const confidence = Math.min(
    94,
    Math.round(55 + dominance * 25 + Math.min(14, topScore * 3))
  );
  if (confidence < 72) return null;

  return {
    code: topCode,
    label: getLabelForCode(topCode),
    layer: 'LAYER_B_TOKEN',
    confidence,
    supportCount: maxSupport,
    dominance,
    matchedPattern: (matchedTokensByCategory.get(topCode) || []).join(', ')
  };
}

/**
 * Layer C: Selects up to `maxExamples` most relevant Admin/Finance `MANUAL` examples
 * for dynamic few-shot injection into Gemini's Non-BBM receipt classification prompt.
 */
export function selectFewShotManualExamples(
  model: KategoriLearningModel | null | undefined,
  queryText: string,
  maxExamples = 8
): FewShotManualExample[] {
  if (!model || model.examples.length === 0 || maxExamples <= 0) return [];

  const normalizedQuery = normalizeLearningText(queryText);
  const queryTokens = new Set([
    ...extractLearningTokens(normalizedQuery).unigrams,
    ...extractLearningTokens(normalizedQuery).bigrams
  ]);

  // Score each example by lexical overlap with current receipt description + popularity
  const scored = model.examples.map(ex => {
    const exTokens = extractLearningTokens(ex.normalized);
    let overlap = 0;
    if (normalizedQuery && ex.normalized === normalizedQuery) {
      overlap += 10;
    }
    for (const b of exTokens.bigrams) {
      if (queryTokens.has(b)) overlap += 3;
    }
    for (const u of exTokens.unigrams) {
      if (queryTokens.has(u)) overlap += 1;
    }
    return { ex, overlap };
  });

  scored.sort((a, b) => {
    if (b.overlap !== a.overlap) return b.overlap - a.overlap;
    if (b.ex.count !== a.ex.count) return b.ex.count - a.ex.count;
    return b.ex.latestMs - a.ex.latestMs;
  });

  const selected: FewShotManualExample[] = [];
  const usedNormalized = new Set<string>();
  const categoryUsage = new Map<string, number>();

  // First pass: include any direct lexical matches (up to half the budget or all strong matches)
  for (const item of scored) {
    if (selected.length >= maxExamples) break;
    if (item.overlap <= 0) break;
    if (usedNormalized.has(item.ex.normalized)) continue;
    selected.push(item.ex);
    usedNormalized.add(item.ex.normalized);
    categoryUsage.set(
      item.ex.categoryCode,
      (categoryUsage.get(item.ex.categoryCode) || 0) + 1
    );
  }

  // Second pass: fill remaining slots with diverse top company standards (max 2 per category)
  for (const item of scored) {
    if (selected.length >= maxExamples) break;
    if (usedNormalized.has(item.ex.normalized)) continue;
    const catUsed = categoryUsage.get(item.ex.categoryCode) || 0;
    if (catUsed >= 2 && model.examples.length > maxExamples) continue;
    selected.push(item.ex);
    usedNormalized.add(item.ex.normalized);
    categoryUsage.set(item.ex.categoryCode, catUsed + 1);
  }

  return selected;
}

/**
 * Formats selected few-shot examples into a concise, token-efficient instruction block
 * ready to append to Gemini's Non-BBM receipt verification prompt.
 */
export function formatFewShotManualPromptBlock(
  examples: FewShotManualExample[]
): string {
  if (!Array.isArray(examples) || examples.length === 0) return '';
  const lines = examples.map(ex => {
    const cleanText = ex.keterangan.replace(/[\r\n"`]+/g, ' ').replace(/\s+/g, ' ').trim();
    return `   - "${cleanText}" => ${ex.categoryCode}`;
  });
  return `\n   - **Standar Khusus Perusahaan (hasil koreksi resmi Administrator/Finance — prioritaskan pola ini jika bon/keterangan serupa):**\n${lines.join('\n')}`;
}
