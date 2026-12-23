/**
 * Pure Read-Only Standard Expense Category Schema & Layer 1 Text Classifier.
 * Designed for testing 9,000+ UsageReportItem rows instantaneously in memory
 * with 0 AI quota usage and 0 mutations to Google Sheets / Drive / Firestore.
 */

import { BudgetRequest, RequestStatus, UsageReportItem } from '../types.js';
import { isBbmRequest } from './uidMonitoringUtils.js';

export type ExpenseCategoryCode =
  | 'BBM'
  | 'TOLL'
  | 'PARKIR'
  | 'AKSES'
  | 'KONSUMSI'
  | 'TRANSPORT'
  | 'MATERIAL_ATK'
  | 'UTILITAS'
  | 'SERVIS'
  | 'PENGINAPAN';

export const EXPENSE_CATEGORY_CODES: ExpenseCategoryCode[] = [
  'BBM',
  'TOLL',
  'PARKIR',
  'AKSES',
  'KONSUMSI',
  'TRANSPORT',
  'MATERIAL_ATK',
  'UTILITAS',
  'SERVIS',
  'PENGINAPAN'
];

export const SPECIAL_CATEGORY_LABELS = {
  LAINNYA: 'Lainnya',
  SELISIH_PERLU_CEK: 'Perlu Cek (Selisih)',
  CAMPURAN_PERLU_CEK: 'Campuran (Perlu Cek)',
  BELUM_TERKATEGORI: 'Belum Terkategori'
} as const;

export type Layer1MatchStatus = 'TUNGGAL' | 'CAMPURAN' | 'AMBIGU';

export type Layer1Source = 'FLAG_BBM' | 'AI_SAVED' | 'TEXT_RULE' | 'NONE';

export interface ExpenseCategoryDefinition {
  code: ExpenseCategoryCode;
  label: string;
  description: string;
  colorClass: string;
  badgeClass: string;
  barClass: string;
  keywords: string[];
}

export const STANDARD_EXPENSE_CATEGORIES: ExpenseCategoryDefinition[] = [
  {
    code: 'BBM',
    label: 'BBM',
    description: 'Pengisian bahan bakar kendaraan operasional & genset',
    colorClass: 'text-amber-700',
    badgeClass: 'bg-amber-100 text-amber-800 border-amber-200',
    barClass: 'bg-amber-500',
    keywords: [
      'bbm',
      'bensin',
      'pertalite',
      'pertamax',
      'pertamax turbo',
      'dexlite',
      'pertadex',
      'solar',
      'biosolar',
      'bio solar',
      'premium',
      'spbu',
      'pertamina',
      'mypertamina',
      'shell',
      'bp akr',
      'vivo',
      'isi minyak',
      'bahan bakar',
      'opt-duren sawit',
      'bbm duren sawit',
      'bbmds'
    ]
  },
  {
    code: 'TOLL',
    label: 'Toll',
    description: 'Biaya jalan tol, gerbang tol, dan top-up kartu e-Toll',
    colorClass: 'text-blue-700',
    badgeClass: 'bg-blue-100 text-blue-800 border-blue-200',
    barClass: 'bg-blue-500',
    keywords: [
      'tol',
      'toll',
      'e-toll',
      'etoll',
      'e toll',
      'gerbang tol',
      'gt tol',
      'jasa marga',
      'jasamarga',
      'top up tol',
      'topup tol',
      'top up e-toll',
      'topup e-toll',
      'flazz',
      'e-money',
      'emoney',
      'brizzi',
      'tapcash',
      'tap cash',
      'kartu tol',
      'jalan tol',
      'struk tol',
      'nota tol'
    ]
  },
  {
    code: 'PARKIR',
    label: 'Parkir',
    description: 'Biaya parkir kendaraan, valet, karcis/tiket parkir',
    colorClass: 'text-cyan-700',
    badgeClass: 'bg-cyan-100 text-cyan-800 border-cyan-200',
    barClass: 'bg-cyan-500',
    keywords: [
      'parkir',
      'parkiran',
      'parking',
      'valet',
      'secure parking',
      'centrepark',
      'centre park',
      'sky parking',
      'tiket parkir',
      'karcis parkir',
      'retribusi parkir',
      'uang parkir'
    ]
  },
  {
    code: 'AKSES',
    label: 'Akses',
    description: 'Uang akses site, izin masuk, koordinasi, portal, retribusi lokasi',
    colorClass: 'text-violet-700',
    badgeClass: 'bg-violet-100 text-violet-800 border-violet-200',
    barClass: 'bg-violet-500',
    keywords: [
      'akses',
      'access',
      'izin masuk',
      'ijin masuk',
      'pass masuk',
      'uang akses',
      'biaya akses',
      'koordinasi',
      'retribusi',
      'portal',
      'perizinan',
      'izin lokasi',
      'ijin lokasi',
      'uang keamanan',
      'keamanan',
      'security',
      'satpam',
      'tiket masuk',
      'karcis masuk',
      'spsi',
      'ormas',
      'karang taruna',
      'warga',
      'rt/rw',
      'izin kerja',
      'ijin kerja',
      'uang masuk',
      'simaksi'
    ]
  },
  {
    code: 'KONSUMSI',
    label: 'Konsumsi',
    description: 'Makan, minum, air mineral, galon, snack & konsumsi tim',
    colorClass: 'text-emerald-700',
    badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200',
    barClass: 'bg-emerald-500',
    keywords: [
      'makan',
      'makanan',
      'minum',
      'minuman',
      'konsumsi',
      'nasi',
      'kopi',
      'teh',
      'snack',
      'sarapan',
      'air mineral',
      'aqua',
      'le minerale',
      'galon',
      'isi ulang air',
      'roti',
      'warung',
      'warteg',
      'kantin',
      'resto',
      'restoran',
      'catering',
      'katering',
      'makan siang',
      'makan malam',
      'uang makan',
      'gula',
      'es teh',
      'mie'
    ]
  },
  {
    code: 'TRANSPORT',
    label: 'Transport & Ekspedisi',
    description: 'Transportasi umum/online, sewa kendaraan, dan ongkir/kurir',
    colorClass: 'text-indigo-700',
    badgeClass: 'bg-indigo-100 text-indigo-800 border-indigo-200',
    barClass: 'bg-indigo-500',
    keywords: [
      'gojek',
      'goride',
      'gocar',
      'gosend',
      'grab',
      'grabcar',
      'grabbike',
      'grabexpress',
      'maxim',
      'indrive',
      'ojol',
      'ojek',
      'taksi',
      'taxi',
      'bluebird',
      'blue bird',
      'kereta',
      'kai',
      'krl',
      'mrt',
      'lrt',
      'transjakarta',
      'bus',
      'damri',
      'travel',
      'pesawat',
      'tiket pesawat',
      'kapal',
      'ferry',
      'penyeberangan',
      'pelabuhan',
      'ongkir',
      'ekspedisi',
      'jne',
      'j&t',
      'jnt',
      'sicepat',
      'anteraja',
      'tiki',
      'pos indonesia',
      'cargo',
      'kargo',
      'kurir',
      'lalamove',
      'deliveree',
      'kirim paket',
      'kirim barang',
      'sewa mobil',
      'sewa motor',
      'rental',
      'angkut',
      'pindahan'
    ]
  },
  {
    code: 'MATERIAL_ATK',
    label: 'Material & ATK',
    description: 'Bahan kerja lapangan, sparepart, perkakas, dan alat tulis kantor',
    colorClass: 'text-orange-700',
    badgeClass: 'bg-orange-100 text-orange-800 border-orange-200',
    barClass: 'bg-orange-500',
    keywords: [
      'material',
      'kabel',
      'konektor',
      'connector',
      'baut',
      'mur',
      'lakban',
      'isolasi',
      'solasi',
      'cable tie',
      'cable ties',
      'tis',
      'pipa',
      'cat',
      'kuas',
      'semen',
      'pasir',
      'bata',
      'paku',
      'triplek',
      'lem',
      'silikon',
      'sealant',
      'kunci',
      'obeng',
      'tang',
      'bor',
      'gerinda',
      'baterai',
      'aki',
      'accue',
      'oli',
      'pelumas',
      'filter',
      'vanbelt',
      'fanbelt',
      'sparepart',
      'spare part',
      'suku cadang',
      'lampu',
      'saklar',
      'stop kontak',
      'mcb',
      'klem',
      'clamp',
      'atk',
      'kertas',
      'hvs',
      'pulpen',
      'bolpoin',
      'spidol',
      'tinta',
      'printer',
      'fotokopi',
      'fotocopy',
      'foto copy',
      'print',
      'jilid',
      'meterai',
      'materai',
      'amplop',
      'staples',
      'gembok',
      'kawat',
      'tali'
    ]
  },
  {
    code: 'UTILITAS',
    label: 'Listrik & Pulsa',
    description: 'Token listrik PLN, pulsa, kuota internet, dan tagihan utilitas',
    colorClass: 'text-yellow-700',
    badgeClass: 'bg-yellow-100 text-yellow-800 border-yellow-200',
    barClass: 'bg-yellow-500',
    keywords: [
      'token',
      'pln',
      'listrik',
      'pulsa',
      'kuota',
      'paket data',
      'internet',
      'wifi',
      'indihome',
      'telkomsel',
      'indosat',
      'smartfren',
      'pdam',
      'voucher data',
      'voucher internet'
    ]
  },
  {
    code: 'SERVIS',
    label: 'Servis & Perbaikan',
    description: 'Bengkel, tambal ban, cuci kendaraan, las, dan perawatan alat',
    colorClass: 'text-rose-700',
    badgeClass: 'bg-rose-100 text-rose-800 border-rose-200',
    barClass: 'bg-rose-500',
    keywords: [
      'service',
      'servis',
      'bengkel',
      'tambal ban',
      'ganti ban',
      'pompa ban',
      'nitrogen',
      'cuci mobil',
      'cuci motor',
      'steam',
      'las',
      'bubut',
      'reparasi',
      'perbaikan',
      'maintenance',
      'kalibrasi',
      'ganti oli',
      'spooring',
      'balancing',
      'velg',
      'knalpot',
      'radiator',
      'accu'
    ]
  },
  {
    code: 'PENGINAPAN',
    label: 'Penginapan',
    description: 'Hotel, penginapan, wisma, homestay, dan kost dinas lapangan',
    colorClass: 'text-teal-700',
    badgeClass: 'bg-teal-100 text-teal-800 border-teal-200',
    barClass: 'bg-teal-500',
    keywords: [
      'hotel',
      'penginapan',
      'losmen',
      'homestay',
      'home stay',
      'kost',
      'kos',
      'wisma',
      'mess',
      'reddoorz',
      'oyo',
      'airbnb',
      'sewa kamar',
      'inap'
    ]
  }
];

export const CATEGORY_MAP: Record<ExpenseCategoryCode, ExpenseCategoryDefinition> =
  STANDARD_EXPENSE_CATEGORIES.reduce((acc, cat) => {
    acc[cat.code] = cat;
    return acc;
  }, {} as Record<ExpenseCategoryCode, ExpenseCategoryDefinition>);

const DEFAULT_RULES_CACHE = compileCategoryRules();

export function normalizeExpenseCategoryCode(
  raw?: string | null
): ExpenseCategoryCode | 'LAINNYA' | null {
  const str = String(raw || '').trim();
  if (!str) return null;
  const upper = str.toUpperCase().replace(/[^A-Z0-9]+/g, '_');

  if ((EXPENSE_CATEGORY_CODES as string[]).includes(upper)) {
    return upper as ExpenseCategoryCode;
  }
  if (upper === 'LAINNYA' || upper === 'OTHER') return 'LAINNYA';
  if (upper === 'TOL') return 'TOLL';
  if (upper === 'TRANSPORT_EKSPEDISI') return 'TRANSPORT';
  if (upper === 'MATERIAL_DAN_ATK' || upper === 'MATERIAL' || upper === 'ATK') return 'MATERIAL_ATK';
  if (upper === 'LISTRIK_PULSA' || upper === 'LISTRIK_DAN_PULSA') return 'UTILITAS';
  if (upper === 'SERVIS_PERBAIKAN' || upper === 'SERVIS_DAN_PERBAIKAN') return 'SERVIS';

  const byLabel = STANDARD_EXPENSE_CATEGORIES.find(
    c => c.label.toLowerCase() === str.toLowerCase()
  );
  if (byLabel) return byLabel.code;

  const textRes = classifyTextWithRules(str, DEFAULT_RULES_CACHE);
  if (textRes.categories.length === 1) {
    return textRes.categories[0];
  }
  return null;
}

export function getExpenseCategoryLabel(codeOrRaw?: string | null): string {
  const code = normalizeExpenseCategoryCode(codeOrRaw);
  if (code && code !== 'LAINNYA') {
    return CATEGORY_MAP[code].label;
  }
  if (code === 'LAINNYA') {
    return SPECIAL_CATEGORY_LABELS.LAINNYA;
  }
  const trimmed = String(codeOrRaw || '').trim();
  return trimmed || SPECIAL_CATEGORY_LABELS.LAINNYA;
}

export interface CompiledCategoryRule {
  code: ExpenseCategoryCode;
  label: string;
  keywords: string[];
  patterns: Array<{ keyword: string; regex: RegExp }>;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildKeywordRegex(rawKeyword: string): RegExp {
  const normalized = rawKeyword.trim().toLowerCase().replace(/\s+/g, '\\s+');
  const escaped = normalized
    .split('\\s+')
    .map(part => escapeRegex(part))
    .join('\\s+');
  // Word-like boundary that treats letters & digits as word characters,
  // so "tol" matches "tol/parkir", "e-tol", "tol." but NOT "botol" or "tolak".
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
}

export function compileCategoryRules(
  customKeywordsByCategory?: Partial<Record<ExpenseCategoryCode, string[]>>
): CompiledCategoryRule[] {
  return STANDARD_EXPENSE_CATEGORIES.map(cat => {
    const extras = (customKeywordsByCategory?.[cat.code] || [])
      .map(k => k.trim().toLowerCase())
      .filter(Boolean);
    const mergedSet = new Set<string>([...cat.keywords.map(k => k.toLowerCase()), ...extras]);
    const keywords = Array.from(mergedSet);
    return {
      code: cat.code,
      label: cat.label,
      keywords,
      patterns: keywords.map(keyword => ({
        keyword,
        regex: buildKeywordRegex(keyword)
      }))
    };
  });
}

export interface TextMatchDetail {
  categories: ExpenseCategoryCode[];
  matchedKeywords: Array<{ category: ExpenseCategoryCode; keyword: string }>;
  status: Layer1MatchStatus;
}

/**
 * Classifies a raw text string using compiled Layer 1 keyword rules.
 */
export function classifyTextWithRules(
  rawText: string,
  rules: CompiledCategoryRule[]
): TextMatchDetail {
  const text = String(rawText || '').trim().toLowerCase();
  if (!text) {
    return { categories: [], matchedKeywords: [], status: 'AMBIGU' };
  }

  const matchedCategories: ExpenseCategoryCode[] = [];
  const matchedKeywords: Array<{ category: ExpenseCategoryCode; keyword: string }> = [];

  for (const rule of rules) {
    let foundForCategory = false;
    for (const p of rule.patterns) {
      if (p.regex.test(text)) {
        matchedKeywords.push({ category: rule.code, keyword: p.keyword });
        if (!foundForCategory) {
          matchedCategories.push(rule.code);
          foundForCategory = true;
        }
        // Keep max 2 matched keywords per category for concise inspection
        if (matchedKeywords.filter(m => m.category === rule.code).length >= 2) {
          break;
        }
      }
    }
  }

  const status: Layer1MatchStatus =
    matchedCategories.length === 1
      ? 'TUNGGAL'
      : matchedCategories.length >= 2
      ? 'CAMPURAN'
      : 'AMBIGU';

  return { categories: matchedCategories, matchedKeywords, status };
}

function isBbmUsageItemPrefix(item: UsageReportItem): boolean {
  const reqId = String(item.requestId || '');
  return (
    reqId.startsWith('BBMDS') ||
    reqId.startsWith('BBM_DurenSawit') ||
    reqId.startsWith('TFDS')
  );
}

/**
 * Attempts to read previously persisted AI breakdown (`item.nonBbmDetail`)
 * without invoking any AI call.
 */
function extractCategoriesFromSavedAiDetail(
  item: UsageReportItem,
  rules: CompiledCategoryRule[]
): { categories: ExpenseCategoryCode[]; matchedKeywords: Array<{ category: ExpenseCategoryCode; keyword: string }> } | null {
  const rawDetail = item.nonBbmDetail;
  if (!rawDetail || typeof rawDetail !== 'string') return null;

  try {
    const parsed = JSON.parse(rawDetail);
    const subItems = Array.isArray(parsed?.items) ? parsed.items : [];
    if (subItems.length === 0) return null;

    const categorySet = new Set<ExpenseCategoryCode>();
    const matchedKeywords: Array<{ category: ExpenseCategoryCode; keyword: string }> = [];

    for (const sub of subItems) {
      if (sub?.isPartialEdge) continue;
      if (sub?.isToll === true) {
        categorySet.add('TOLL');
        matchedKeywords.push({ category: 'TOLL', keyword: 'ai:isToll' });
        continue;
      }
      const labelText = [sub?.jenis, sub?.catatan].filter(Boolean).join(' ');
      if (!labelText) continue;
      const res = classifyTextWithRules(labelText, rules);
      for (const c of res.categories) {
        categorySet.add(c);
      }
      for (const kw of res.matchedKeywords) {
        if (matchedKeywords.length < 6) {
          matchedKeywords.push({ category: kw.category, keyword: `ai:${kw.keyword}` });
        }
      }
    }

    if (categorySet.size === 0) return null;
    return {
      categories: Array.from(categorySet),
      matchedKeywords
    };
  } catch {
    return null;
  }
}

export interface ClassifiedUsageItem {
  item: UsageReportItem;
  requestSiteId: string;
  requestSiteName: string;
  requestUserEmail: string;
  monthKey: string; // YYYY-MM or 'UNKNOWN'
  status: Layer1MatchStatus;
  source: Layer1Source;
  categories: ExpenseCategoryCode[];
  primaryCategory: ExpenseCategoryCode | null;
  matchedKeywords: Array<{ category: ExpenseCategoryCode; keyword: string }>;
}

export interface CategorySummaryRow {
  code: ExpenseCategoryCode;
  label: string;
  singleCount: number;
  singleNominal: number;
  mixedCount: number;
  mixedNominal: number;
}

export interface UnmatchedWordStat {
  word: string;
  count: number;
}

export interface Layer1ClassificationSummary {
  totalItems: number;
  totalNominal: number;
  tunggalCount: number;
  tunggalNominal: number;
  campuranCount: number;
  campuranNominal: number;
  ambiguCount: number;
  ambiguNominal: number;
  sourceCounts: Record<Layer1Source, number>;
  categoryRows: CategorySummaryRow[];
  unmatchedTopWords: UnmatchedWordStat[];
  availableMonths: string[];
  results: ClassifiedUsageItem[];
}

function extractMonthKey(item: UsageReportItem): string {
  const candidates = [item.tanggalPenggunaan, item.timestamp, item.updatedAt];
  for (const raw of candidates) {
    if (!raw) continue;
    const str = String(raw).trim();
    const ymdMatch = str.match(/^(\d{4})-(\d{2})/);
    if (ymdMatch) return `${ymdMatch[1]}-${ymdMatch[2]}`;
    const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (dmyMatch) {
      return `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}`;
    }
  }
  return 'UNKNOWN';
}

const STOPWORDS = new Set([
  'dan', 'yang', 'untuk', 'dengan', 'dari', 'pada', 'ke', 'di', 'ini', 'itu',
  'atau', 'juga', 'ada', 'sudah', 'belum', 'bisa', 'tidak', 'lagi', 'jadi',
  'sama', 'oleh', 'per', 'via', 'tgl', 'tanggal', 'bulan', 'tahun', 'hari',
  'rp', 'idr', 'total', 'jumlah', 'nominal', 'harga', 'biaya', 'uang', 'bayar',
  'pembayaran', 'nota', 'struk', 'kuitansi', 'kwitansi', 'bukti', 'terlampir',
  'lampiran', 'ops', 'operasional', 'kegiatan', 'pekerjaan', 'kerja', 'site',
  'lokasi', 'area', 'proyek', 'project', 'tim', 'team', 'pak', 'bu', 'mas',
  'beli', 'pembelian', 'pengeluaran', 'kebutuhan', 'keperluan', 'tambahan',
  'lain', 'lainnya', 'dll', 'dsb', 'etc', 'qty', 'pcs', 'unit', 'item',
  'jakarta', 'bekasi', 'tangerang', 'bogor', 'depok', 'bandung', 'surabaya',
  'barat', 'timur', 'selatan', 'utara', 'pusat', 'kota', 'kab', 'jalan', 'jln',
  'pt', 'cv', 'tbk', 'no', 'id', 'uid', 'ref', 'trx'
]);

/**
 * Runs complete read-only Layer 1 categorization across all provided UsageReportItems.
 */
export function runLayer1CategorizationTest(
  usageItems: UsageReportItem[],
  requests: BudgetRequest[],
  options?: {
    excludeCancelledRequests?: boolean;
    customKeywordsByCategory?: Partial<Record<ExpenseCategoryCode, string[]>>;
    monthFilter?: string; // 'ALL' or 'YYYY-MM'
  }
): Layer1ClassificationSummary {
  const excludeCancelled = options?.excludeCancelledRequests !== false;
  const monthFilter = options?.monthFilter || 'ALL';
  const rules = compileCategoryRules(options?.customKeywordsByCategory);

  const requestMap = new Map<string, BudgetRequest>();
  for (const r of requests) {
    if (r.id) {
      requestMap.set(r.id.trim().toUpperCase(), r);
    }
  }

  const availableMonthSet = new Set<string>();
  const results: ClassifiedUsageItem[] = [];

  let totalNominal = 0;
  let tunggalCount = 0;
  let tunggalNominal = 0;
  let campuranCount = 0;
  let campuranNominal = 0;
  let ambiguCount = 0;
  let ambiguNominal = 0;

  const sourceCounts: Record<Layer1Source, number> = {
    FLAG_BBM: 0,
    AI_SAVED: 0,
    TEXT_RULE: 0,
    NONE: 0
  };

  const categoryStatsMap = new Map<ExpenseCategoryCode, CategorySummaryRow>();
  for (const cat of STANDARD_EXPENSE_CATEGORIES) {
    categoryStatsMap.set(cat.code, {
      code: cat.code,
      label: cat.label,
      singleCount: 0,
      singleNominal: 0,
      mixedCount: 0,
      mixedNominal: 0
    });
  }

  const unmatchedWordFreq = new Map<string, number>();

  for (const item of usageItems) {
    const reqKey = (item.requestId || '').trim().toUpperCase();
    const parentReq = requestMap.get(reqKey);

    if (excludeCancelled && parentReq?.status === RequestStatus.CANCELLED) {
      continue;
    }

    const monthKey = extractMonthKey(item);
    if (monthKey !== 'UNKNOWN') {
      availableMonthSet.add(monthKey);
    }
    if (monthFilter !== 'ALL' && monthKey !== monthFilter) {
      continue;
    }

    const nominal = Number(item.nominal) || 0;
    const isParentBbm = parentReq ? isBbmRequest(parentReq) : false;
    const isExplicitBbm = item.isBBM === true || isBbmUsageItemPrefix(item) || isParentBbm;

    let status: Layer1MatchStatus = 'AMBIGU';
    let source: Layer1Source = 'NONE';
    let categories: ExpenseCategoryCode[] = [];
    let matchedKeywords: Array<{ category: ExpenseCategoryCode; keyword: string }> = [];

    if (isExplicitBbm) {
      // Check if user also wrote another category in keterangan (e.g., "BBM + Toll")
      const extraTextCheck = classifyTextWithRules(item.keterangan || '', rules);
      const otherCats = extraTextCheck.categories.filter(c => c !== 'BBM');
      if (otherCats.length > 0) {
        categories = ['BBM', ...otherCats];
        matchedKeywords = [
          { category: 'BBM', keyword: 'flag:isBBM' },
          ...extraTextCheck.matchedKeywords.filter(k => k.category !== 'BBM')
        ];
        status = 'CAMPURAN';
        source = 'FLAG_BBM';
      } else {
        categories = ['BBM'];
        matchedKeywords = [
          {
            category: 'BBM',
            keyword: item.isBBM ? 'flag:isBBM' : 'prefix:BBM'
          }
        ];
        status = 'TUNGGAL';
        source = 'FLAG_BBM';
      }
    } else {
      // Try previously saved AI breakdown first (0 extra AI quota)
      const savedAi = extractCategoriesFromSavedAiDetail(item, rules);
      const textRes = classifyTextWithRules(item.keterangan || '', rules);

      if (savedAi && savedAi.categories.length > 0) {
        categories = savedAi.categories;
        matchedKeywords = savedAi.matchedKeywords;
        status = categories.length === 1 ? 'TUNGGAL' : 'CAMPURAN';
        source = 'AI_SAVED';
      } else if (textRes.categories.length > 0) {
        categories = textRes.categories;
        matchedKeywords = textRes.matchedKeywords;
        status = textRes.status;
        source = 'TEXT_RULE';
      } else {
        categories = [];
        matchedKeywords = [];
        status = 'AMBIGU';
        source = 'NONE';
      }
    }

    totalNominal += nominal;
    sourceCounts[source]++;

    if (status === 'TUNGGAL') {
      tunggalCount++;
      tunggalNominal += nominal;
      const cStat = categoryStatsMap.get(categories[0]);
      if (cStat) {
        cStat.singleCount++;
        cStat.singleNominal += nominal;
      }
    } else if (status === 'CAMPURAN') {
      campuranCount++;
      campuranNominal += nominal;
      for (const code of categories) {
        const cStat = categoryStatsMap.get(code);
        if (cStat) {
          cStat.mixedCount++;
          cStat.mixedNominal += nominal;
        }
      }
    } else {
      ambiguCount++;
      ambiguNominal += nominal;
      const rawWords = String(item.keterangan || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/);
      const seenInItem = new Set<string>();
      for (const w of rawWords) {
        if (w.length < 3 || /^\d+$/.test(w) || STOPWORDS.has(w) || seenInItem.has(w)) {
          continue;
        }
        seenInItem.add(w);
        unmatchedWordFreq.set(w, (unmatchedWordFreq.get(w) || 0) + 1);
      }
    }

    results.push({
      item,
      requestSiteId: parentReq?.siteId || '-',
      requestSiteName: (parentReq as any)?.siteName || parentReq?.siteId || '-',
      requestUserEmail: parentReq?.userEmail || '-',
      monthKey,
      status,
      source,
      categories,
      primaryCategory: categories.length === 1 ? categories[0] : null,
      matchedKeywords
    });
  }

  const categoryRows = Array.from(categoryStatsMap.values()).sort(
    (a, b) => (b.singleCount + b.mixedCount) - (a.singleCount + a.mixedCount)
  );

  const unmatchedTopWords = Array.from(unmatchedWordFreq.entries())
    .map(([word, count]) => ({ word, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 25);

  const availableMonths = Array.from(availableMonthSet).sort((a, b) => b.localeCompare(a));

  return {
    totalItems: results.length,
    totalNominal,
    tunggalCount,
    tunggalNominal,
    campuranCount,
    campuranNominal,
    ambiguCount,
    ambiguNominal,
    sourceCounts,
    categoryRows,
    unmatchedTopWords,
    availableMonths,
    results
  };
}
