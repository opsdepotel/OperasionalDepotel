/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { BudgetRequest, UsageReportItem } from '../types';
import {
  STANDARD_EXPENSE_CATEGORIES,
  CATEGORY_MAP,
  ExpenseCategoryCode,
  Layer1MatchStatus,
  Layer1Source,
  compileCategoryRules,
  classifyTextWithRules,
  runLayer1CategorizationTest
} from '../lib/expenseCategoryRules';
import { useBackHandler } from '../hooks/useBackHandler';
import {
  X,
  Tags,
  Search,
  Download,
  CheckCircle2,
  Layers,
  HelpCircle,
  Sparkles,
  Plus,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
  Info
} from 'lucide-react';

interface AdminExpenseCategoryTestModalProps {
  isOpen: boolean;
  onClose: () => void;
  usageItems: UsageReportItem[];
  requests: BudgetRequest[];
  formatIDR: (num: any) => string;
}

type ModalTab = 'SUMMARY' | 'SCHEMA' | 'ITEMS';

const PAGE_SIZE = 50;

const SOURCE_LABEL: Record<Layer1Source, string> = {
  FLAG_BBM: 'Flag / Prefix BBM',
  AI_SAVED: 'AI Tersimpan',
  TEXT_RULE: 'Kata Kunci Teks',
  NONE: 'Belum Terbaca'
};

const SOURCE_BADGE: Record<Layer1Source, string> = {
  FLAG_BBM: 'bg-amber-50 text-amber-800 border-amber-200',
  AI_SAVED: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  TEXT_RULE: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  NONE: 'bg-slate-100 text-slate-600 border-slate-200'
};

function escapeCsvCell(val: string | number): string {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatMonthLabel(monthKey: string): string {
  if (monthKey === 'ALL') return 'Semua Bulan';
  if (monthKey === 'UNKNOWN') return 'Tanpa Tanggal';
  const match = monthKey.match(/^(\d{4})-(\d{2})$/);
  if (!match) return monthKey;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const idx = parseInt(match[2], 10) - 1;
  return `${months[idx] || match[2]} ${match[1]}`;
}

export const AdminExpenseCategoryTestModal: React.FC<AdminExpenseCategoryTestModalProps> = ({
  isOpen,
  onClose,
  usageItems,
  requests,
  formatIDR
}) => {
  const [activeTab, setActiveTab] = useState<ModalTab>('SUMMARY');
  const [excludeCancelled, setExcludeCancelled] = useState(true);
  const [monthFilter, setMonthFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | Layer1MatchStatus>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<'ALL' | ExpenseCategoryCode>('ALL');
  const [sourceFilter, setSourceFilter] = useState<'ALL' | Layer1Source>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(1);

  // Temporary in-memory custom keywords (never saved to Google Sheets)
  const [customKeywords, setCustomKeywords] = useState<
    Partial<Record<ExpenseCategoryCode, string[]>>
  >({});
  const [newKeywordCategory, setNewKeywordCategory] = useState<ExpenseCategoryCode>('AKSES');
  const [newKeywordInput, setNewKeywordInput] = useState('');

  // Quick interactive single-sentence tester
  const [sampleSentence, setSampleSentence] = useState('Toll dan parkir area site Bekasi');

  useBackHandler(isOpen, onClose, 'admin-expense-category-test-modal');

  // Reset pagination whenever filters change
  useEffect(() => {
    setPage(1);
  }, [monthFilter, statusFilter, categoryFilter, sourceFilter, searchQuery, excludeCancelled, customKeywords]);

  const summary = useMemo(
    () =>
      runLayer1CategorizationTest(usageItems, requests, {
        excludeCancelledRequests: excludeCancelled,
        customKeywordsByCategory: customKeywords,
        monthFilter
      }),
    [usageItems, requests, excludeCancelled, customKeywords, monthFilter]
  );

  const sampleResult = useMemo(() => {
    const rules = compileCategoryRules(customKeywords);
    return classifyTextWithRules(sampleSentence, rules);
  }, [sampleSentence, customKeywords]);

  const customKeywordCount = useMemo(
    () =>
      Object.values(customKeywords).reduce<number>(
        (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
        0
      ),
    [customKeywords]
  );

  const filteredResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return summary.results.filter(row => {
      if (statusFilter !== 'ALL' && row.status !== statusFilter) return false;
      if (categoryFilter !== 'ALL' && !row.categories.includes(categoryFilter)) return false;
      if (sourceFilter !== 'ALL' && row.source !== sourceFilter) return false;
      if (q) {
        const hay = [
          row.item.id,
          row.item.requestId,
          row.item.keterangan,
          row.requestSiteId,
          row.requestSiteName,
          row.requestUserEmail,
          row.matchedKeywords.map(m => m.keyword).join(' ')
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [summary.results, statusFilter, categoryFilter, sourceFilter, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredResults.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredResults.slice(start, start + PAGE_SIZE);
  }, [filteredResults, safePage]);

  if (!isOpen) return null;

  const pct = (val: number) =>
    summary.totalItems > 0 ? ((val / summary.totalItems) * 100).toFixed(1) : '0.0';

  const handleAddCustomKeyword = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newKeywordInput.trim().toLowerCase();
    if (!cleaned) return;

    const baseCat = CATEGORY_MAP[newKeywordCategory];
    const existingExtras = customKeywords[newKeywordCategory] || [];
    if (baseCat.keywords.includes(cleaned) || existingExtras.includes(cleaned)) {
      setNewKeywordInput('');
      return;
    }

    setCustomKeywords(prev => ({
      ...prev,
      [newKeywordCategory]: [...(prev[newKeywordCategory] || []), cleaned]
    }));
    setNewKeywordInput('');
  };

  const handleRemoveCustomKeyword = (code: ExpenseCategoryCode, keyword: string) => {
    setCustomKeywords(prev => ({
      ...prev,
      [code]: (prev[code] || []).filter(k => k !== keyword)
    }));
  };

  const handleExportCsv = () => {
    const headers = [
      'ItemUID',
      'RequestUID',
      'Tanggal',
      'SiteID',
      'UserEmail',
      'Nominal',
      'StatusLapis1',
      'SumberDeteksi',
      'Kategori',
      'KataKunciCocok',
      'Keterangan'
    ];
    const lines = [headers.join(',')];
    for (const row of filteredResults) {
      lines.push(
        [
          row.item.id,
          row.item.requestId,
          row.item.tanggalPenggunaan || '',
          row.requestSiteId,
          row.requestUserEmail,
          Number(row.item.nominal) || 0,
          row.status,
          SOURCE_LABEL[row.source],
          row.categories.map(c => CATEGORY_MAP[c].label).join(' | '),
          row.matchedKeywords.map(m => `${CATEGORY_MAP[m.category].label}:${m.keyword}`).join(' | '),
          row.item.keterangan || ''
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }

    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `uji-kategori-lapis1-${monthFilter}-${statusFilter}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleClickUnmatchedWord = (word: string) => {
    setStatusFilter('AMBIGU');
    setCategoryFilter('ALL');
    setSourceFilter('ALL');
    setSearchQuery(word);
    setActiveTab('ITEMS');
  };

  const handleClickCategoryBar = (code: ExpenseCategoryCode, mode: 'TUNGGAL' | 'CAMPURAN') => {
    setStatusFilter(mode);
    setCategoryFilter(code);
    setSourceFilter('ALL');
    setSearchQuery('');
    setActiveTab('ITEMS');
  };

  const aiQueueCount = summary.campuranCount + summary.ambiguCount;
  const maxCategoryCount = Math.max(
    1,
    ...summary.categoryRows.map(r => r.singleCount + r.mixedCount)
  );

  const modalContent = (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 w-full h-full overflow-y-auto">
      <div className="bg-white rounded-3xl w-full max-w-7xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[94vh] my-auto">
        {/* Header */}
        <div className="bg-gradient-to-r from-slate-900 via-teal-900 to-emerald-900 text-white p-4 sm:p-5 flex items-start sm:items-center justify-between gap-3 shrink-0">
          <div className="flex items-start sm:items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-400/30 flex items-center justify-center shrink-0">
              <Tags className="w-5 h-5 text-emerald-300" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm sm:text-base font-display font-bold text-white">
                  Skema Kategori Baku — Uji Teks Lapis 1
                </h3>
                <span className="text-[10px] font-bold bg-emerald-500/25 text-emerald-100 px-2 py-0.5 rounded-full border border-emerald-400/40">
                  Mode Baca Saja · 0 Kuota AI
                </span>
              </div>
              <p className="text-[11px] text-teal-100/90 mt-0.5">
                Simulasi pengelompokan instan di browser tanpa mengubah data Google Sheets, Drive, maupun saldo.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-xl bg-white/10 hover:bg-white/20 text-white flex items-center justify-center shrink-0 cursor-pointer transition-colors"
            aria-label="Tutup modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Global Scope Controls + KPI Strip */}
        <div className="p-3 sm:p-4 bg-slate-50 border-b border-slate-200 space-y-3 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2 flex-wrap">
              <select
                value={monthFilter}
                onChange={e => setMonthFilter(e.target.value)}
                className="text-xs font-semibold bg-white border border-slate-300 rounded-xl px-3 py-1.5 text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
              >
                <option value="ALL">Semua Bulan ({summary.availableMonths.length} bulan)</option>
                {summary.availableMonths.map(m => (
                  <option key={m} value={m}>
                    {formatMonthLabel(m)}
                  </option>
                ))}
              </select>

              <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-xl px-2.5 py-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={excludeCancelled}
                  onChange={e => setExcludeCancelled(e.target.checked)}
                  className="rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                />
                <span>Kecualikan UID Batal</span>
              </label>

              {customKeywordCount > 0 && (
                <button
                  type="button"
                  onClick={() => setCustomKeywords({})}
                  className="inline-flex items-center gap-1 text-[11px] font-bold bg-amber-100 text-amber-800 border border-amber-300 rounded-xl px-2.5 py-1.5 hover:bg-amber-200 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset {customKeywordCount} Kata Uji</span>
                </button>
              )}
            </div>

            {/* Tab Switcher */}
            <div className="flex items-center bg-slate-200/80 p-1 rounded-xl gap-1">
              <button
                type="button"
                onClick={() => setActiveTab('SUMMARY')}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  activeTab === 'SUMMARY'
                    ? 'bg-white text-teal-800 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Ringkasan
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('SCHEMA')}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  activeTab === 'SCHEMA'
                    ? 'bg-white text-teal-800 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Skema &amp; Uji Kata
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('ITEMS')}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  activeTab === 'ITEMS'
                    ? 'bg-white text-teal-800 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Daftar ({summary.totalItems.toLocaleString('id-ID')})
              </button>
            </div>
          </div>

          {/* KPI Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            <div className="bg-white rounded-2xl border border-slate-200 p-3">
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                Total Item Diuji
              </p>
              <p className="text-xl font-display font-bold text-slate-900 mt-0.5 tabular-nums">
                {summary.totalItems.toLocaleString('id-ID')}
              </p>
              <p className="text-[10px] text-slate-500 font-medium tabular-nums truncate">
                {formatIDR(summary.totalNominal)}
              </p>
            </div>

            <button
              type="button"
              onClick={() => {
                setStatusFilter('TUNGGAL');
                setCategoryFilter('ALL');
                setActiveTab('ITEMS');
              }}
              className="text-left bg-emerald-50/70 hover:bg-emerald-50 rounded-2xl border border-emerald-200 p-3 transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between gap-1">
                <p className="text-[10px] font-bold text-emerald-700 uppercase tracking-wider">
                  1 Kategori (Hemat AI)
                </p>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              </div>
              <p className="text-xl font-display font-bold text-emerald-900 mt-0.5 tabular-nums">
                {summary.tunggalCount.toLocaleString('id-ID')}{' '}
                <span className="text-xs font-semibold text-emerald-700">
                  ({pct(summary.tunggalCount)}%)
                </span>
              </p>
              <p className="text-[10px] text-emerald-700/80 font-medium tabular-nums truncate">
                {formatIDR(summary.tunggalNominal)}
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setStatusFilter('CAMPURAN');
                setCategoryFilter('ALL');
                setActiveTab('ITEMS');
              }}
              className="text-left bg-indigo-50/70 hover:bg-indigo-50 rounded-2xl border border-indigo-200 p-3 transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between gap-1">
                <p className="text-[10px] font-bold text-indigo-700 uppercase tracking-wider">
                  Campuran (&ge; 2)
                </p>
                <Layers className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
              </div>
              <p className="text-xl font-display font-bold text-indigo-900 mt-0.5 tabular-nums">
                {summary.campuranCount.toLocaleString('id-ID')}{' '}
                <span className="text-xs font-semibold text-indigo-700">
                  ({pct(summary.campuranCount)}%)
                </span>
              </p>
              <p className="text-[10px] text-indigo-700/80 font-medium tabular-nums truncate">
                {formatIDR(summary.campuranNominal)}
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setStatusFilter('AMBIGU');
                setCategoryFilter('ALL');
                setActiveTab('ITEMS');
              }}
              className="text-left bg-amber-50/70 hover:bg-amber-50 rounded-2xl border border-amber-200 p-3 transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between gap-1">
                <p className="text-[10px] font-bold text-amber-700 uppercase tracking-wider">
                  Belum Terbaca
                </p>
                <HelpCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
              </div>
              <p className="text-xl font-display font-bold text-amber-900 mt-0.5 tabular-nums">
                {summary.ambiguCount.toLocaleString('id-ID')}{' '}
                <span className="text-xs font-semibold text-amber-700">
                  ({pct(summary.ambiguCount)}%)
                </span>
              </p>
              <p className="text-[10px] text-amber-700/80 font-medium tabular-nums truncate">
                {formatIDR(summary.ambiguNominal)}
              </p>
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-5">
          {activeTab === 'SUMMARY' && (
            <>
              {/* Efficiency Insight Banner */}
              <div className="p-3.5 rounded-2xl bg-teal-50/80 border border-teal-200 flex items-start gap-3">
                <Sparkles className="w-5 h-5 text-teal-600 shrink-0 mt-0.5" />
                <div className="text-xs text-teal-950 space-y-1">
                  <p className="font-bold">
                    Estimasi Penghematan Kuota AI: {pct(summary.tunggalCount)}% (
                    {summary.tunggalCount.toLocaleString('id-ID')} dari{' '}
                    {summary.totalItems.toLocaleString('id-ID')} item)
                  </p>
                  <p className="text-[11px] text-teal-800/90">
                    Sisa yang benar-benar butuh pemecahan/pembacaan AI Lapis 2 hanya{' '}
                    <span className="font-bold">
                      {aiQueueCount.toLocaleString('id-ID')} item ({pct(aiQueueCount)}%)
                    </span>{' '}
                    — terdiri dari {summary.campuranCount.toLocaleString('id-ID')} item campuran &amp;{' '}
                    {summary.ambiguCount.toLocaleString('id-ID')} item belum terbaca.
                  </p>
                </div>
              </div>

              {/* Source Breakdown */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                {(['FLAG_BBM', 'AI_SAVED', 'TEXT_RULE', 'NONE'] as Layer1Source[]).map(src => (
                  <button
                    key={src}
                    type="button"
                    onClick={() => {
                      setStatusFilter('ALL');
                      setCategoryFilter('ALL');
                      setSourceFilter(src);
                      setActiveTab('ITEMS');
                    }}
                    className={`p-3 rounded-xl border text-left transition-all hover:shadow-sm cursor-pointer ${SOURCE_BADGE[src]}`}
                  >
                    <p className="text-[10px] font-bold uppercase tracking-wider opacity-80">
                      {SOURCE_LABEL[src]}
                    </p>
                    <p className="text-lg font-display font-bold mt-0.5 tabular-nums">
                      {summary.sourceCounts[src].toLocaleString('id-ID')}
                    </p>
                    <p className="text-[10px] opacity-75 tabular-nums">
                      {pct(summary.sourceCounts[src])}% dari total
                    </p>
                  </button>
                ))}
              </div>

              {/* Distribution by Category */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                    Sebaran Per Kategori Baku
                  </h4>
                  <span className="text-[10px] text-slate-400">
                    Klik angka untuk melihat daftar item
                  </span>
                </div>

                <div className="bg-white border border-slate-200 rounded-2xl divide-y divide-slate-100 overflow-hidden">
                  {summary.categoryRows.map(row => {
                    const catDef = CATEGORY_MAP[row.code];
                    const totalCat = row.singleCount + row.mixedCount;
                    const singleWidth = Math.round((row.singleCount / maxCategoryCount) * 100);
                    const mixedWidth = Math.round((row.mixedCount / maxCategoryCount) * 100);
                    return (
                      <div key={row.code} className="p-3 sm:px-4 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`text-[11px] font-bold px-2 py-0.5 rounded-lg border ${catDef.badgeClass}`}
                            >
                              {row.label}
                            </span>
                            <span className="text-[11px] font-bold text-slate-800 tabular-nums">
                              {totalCat.toLocaleString('id-ID')} item
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-[10px] sm:text-[11px] tabular-nums">
                            <button
                              type="button"
                              onClick={() => handleClickCategoryBar(row.code, 'TUNGGAL')}
                              className="font-semibold text-emerald-700 hover:underline cursor-pointer"
                            >
                              Tunggal: {row.singleCount.toLocaleString('id-ID')} ({formatIDR(row.singleNominal)})
                            </button>
                            {row.mixedCount > 0 && (
                              <button
                                type="button"
                                onClick={() => handleClickCategoryBar(row.code, 'CAMPURAN')}
                                className="font-semibold text-indigo-700 hover:underline cursor-pointer"
                              >
                                + Campuran: {row.mixedCount.toLocaleString('id-ID')}
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="h-2 bg-slate-100 rounded-full overflow-hidden flex">
                          {singleWidth > 0 && (
                            <div
                              className={`${catDef.barClass} h-full`}
                              style={{ width: `${Math.max(1, singleWidth)}%` }}
                            />
                          )}
                          {mixedWidth > 0 && (
                            <div
                              className="bg-indigo-300 h-full"
                              style={{ width: `${Math.max(1, mixedWidth)}%` }}
                            />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Unmatched Frequent Words Insight */}
              <div className="bg-amber-50/50 border border-amber-200 rounded-2xl p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-bold text-amber-900 flex items-center gap-1.5">
                      <Info className="w-4 h-4 text-amber-600 shrink-0" />
                      Kata Paling Sering Muncul di Item Belum Terbaca
                    </h4>
                    <p className="text-[11px] text-amber-800/80 mt-0.5">
                      Klik kata di bawah untuk melihat contoh itemnya, lalu uji menambahkan kata tersebut di tab <strong>Skema &amp; Uji Kata</strong>.
                    </p>
                  </div>
                </div>
                {summary.unmatchedTopWords.length === 0 ? (
                  <p className="text-xs text-emerald-700 font-medium">
                    Semua item pada filter ini sudah memiliki kata kunci kategori yang cocok.
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {summary.unmatchedTopWords.map(entry => (
                      <button
                        key={entry.word}
                        type="button"
                        onClick={() => handleClickUnmatchedWord(entry.word)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white hover:bg-amber-100 border border-amber-200 text-xs font-semibold text-slate-800 transition-colors cursor-pointer"
                      >
                        <span>{entry.word}</span>
                        <span className="text-[10px] font-bold text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded tabular-nums">
                          {entry.count}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {activeTab === 'SCHEMA' && (
            <div className="space-y-4">
              {/* Quick Sentence Tester */}
              <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-2.5">
                <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                  <SlidersHorizontal className="w-3.5 h-3.5 text-teal-600" />
                  Uji Cepat Kalimat Keterangan
                </h4>
                <input
                  type="text"
                  value={sampleSentence}
                  onChange={e => setSampleSentence(e.target.value)}
                  placeholder="Contoh: Bayar tol cikampek dan parkir ruko"
                  className="w-full text-xs bg-white border border-slate-300 rounded-xl px-3.5 py-2.5 text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span
                    className={`font-bold px-2.5 py-1 rounded-lg border ${
                      sampleResult.status === 'TUNGGAL'
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                        : sampleResult.status === 'CAMPURAN'
                        ? 'bg-indigo-100 text-indigo-800 border-indigo-200'
                        : 'bg-amber-100 text-amber-800 border-amber-200'
                    }`}
                  >
                    Status: {sampleResult.status}
                  </span>
                  {sampleResult.categories.map(code => (
                    <span
                      key={code}
                      className={`font-bold px-2 py-0.5 rounded-lg border text-[11px] ${CATEGORY_MAP[code].badgeClass}`}
                    >
                      {CATEGORY_MAP[code].label}
                    </span>
                  ))}
                  {sampleResult.matchedKeywords.length > 0 && (
                    <span className="text-[11px] text-slate-500">
                      Cocok:{' '}
                      {sampleResult.matchedKeywords
                        .map(m => `"${m.keyword}"`)
                        .join(', ')}
                    </span>
                  )}
                </div>
              </div>

              {/* Add Temporary Test Keyword */}
              <form
                onSubmit={handleAddCustomKeyword}
                className="bg-teal-50/60 border border-teal-200 rounded-2xl p-4 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h4 className="text-xs font-bold text-teal-900">
                    Tambah Kata Kunci Simulasi (Sementara di Memori Browser)
                  </h4>
                  <span className="text-[10px] font-medium text-teal-700">
                    Tidak disimpan ke database · otomatis hilang saat modal/halaman ditutup
                  </span>
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <select
                    value={newKeywordCategory}
                    onChange={e => setNewKeywordCategory(e.target.value as ExpenseCategoryCode)}
                    className="text-xs font-semibold bg-white border border-teal-300 rounded-xl px-3 py-2 text-slate-800 sm:w-52"
                  >
                    {STANDARD_EXPENSE_CATEGORIES.map(cat => (
                      <option key={cat.code} value={cat.code}>
                        {cat.label}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={newKeywordInput}
                    onChange={e => setNewKeywordInput(e.target.value)}
                    placeholder="Ketik kata kunci baru, mis. karcis, retribusi desa..."
                    className="flex-1 text-xs bg-white border border-teal-300 rounded-xl px-3.5 py-2 text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold cursor-pointer shrink-0"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Uji Kata</span>
                  </button>
                </div>
              </form>

              {/* Standard Category Reference List */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {STANDARD_EXPENSE_CATEGORIES.map(cat => {
                  const extras = customKeywords[cat.code] || [];
                  const stat = summary.categoryRows.find(r => r.code === cat.code);
                  return (
                    <div
                      key={cat.code}
                      className="bg-white border border-slate-200 rounded-2xl p-3.5 space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <span
                            className={`inline-block text-[11px] font-bold px-2 py-0.5 rounded-lg border ${cat.badgeClass}`}
                          >
                            {cat.label}
                          </span>
                          <p className="text-[11px] text-slate-500 mt-1">{cat.description}</p>
                        </div>
                        <span className="text-[10px] font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded-md tabular-nums shrink-0">
                          {((stat?.singleCount || 0) + (stat?.mixedCount || 0)).toLocaleString('id-ID')} item
                        </span>
                      </div>

                      <div className="flex flex-wrap gap-1 pt-1">
                        {cat.keywords.map(kw => (
                          <span
                            key={kw}
                            className="text-[10px] font-medium bg-slate-50 text-slate-700 border border-slate-200 px-1.5 py-0.5 rounded-md"
                          >
                            {kw}
                          </span>
                        ))}
                        {extras.map(kw => (
                          <button
                            key={kw}
                            type="button"
                            onClick={() => handleRemoveCustomKeyword(cat.code, kw)}
                            className="inline-flex items-center gap-1 text-[10px] font-bold bg-teal-100 text-teal-800 border border-teal-300 px-1.5 py-0.5 rounded-md cursor-pointer hover:bg-rose-100 hover:text-rose-800 hover:border-rose-300"
                            title="Klik untuk menghapus kata uji"
                          >
                            <span>+ {kw}</span>
                            <span>&times;</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {activeTab === 'ITEMS' && (
            <div className="space-y-3">
              {/* Filter Bar */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 min-w-[200px]">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    placeholder="Cari keterangan, ItemUID, UID, site, email..."
                    className="w-full text-xs bg-white border border-slate-300 rounded-xl pl-8 pr-3 py-2 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  />
                </div>

                <select
                  value={statusFilter}
                  onChange={e => setStatusFilter(e.target.value as 'ALL' | Layer1MatchStatus)}
                  className="text-xs font-semibold bg-white border border-slate-300 rounded-xl px-2.5 py-2"
                >
                  <option value="ALL">Semua Status</option>
                  <option value="TUNGGAL">Tunggal (1 Kategori)</option>
                  <option value="CAMPURAN">Campuran (&ge; 2)</option>
                  <option value="AMBIGU">Belum Terbaca</option>
                </select>

                <select
                  value={categoryFilter}
                  onChange={e => setCategoryFilter(e.target.value as 'ALL' | ExpenseCategoryCode)}
                  className="text-xs font-semibold bg-white border border-slate-300 rounded-xl px-2.5 py-2"
                >
                  <option value="ALL">Semua Kategori</option>
                  {STANDARD_EXPENSE_CATEGORIES.map(c => (
                    <option key={c.code} value={c.code}>
                      {c.label}
                    </option>
                  ))}
                </select>

                <select
                  value={sourceFilter}
                  onChange={e => setSourceFilter(e.target.value as 'ALL' | Layer1Source)}
                  className="text-xs font-semibold bg-white border border-slate-300 rounded-xl px-2.5 py-2"
                >
                  <option value="ALL">Semua Sumber</option>
                  <option value="FLAG_BBM">{SOURCE_LABEL.FLAG_BBM}</option>
                  <option value="AI_SAVED">{SOURCE_LABEL.AI_SAVED}</option>
                  <option value="TEXT_RULE">{SOURCE_LABEL.TEXT_RULE}</option>
                  <option value="NONE">{SOURCE_LABEL.NONE}</option>
                </select>

                <button
                  type="button"
                  onClick={handleExportCsv}
                  disabled={filteredResults.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export CSV ({filteredResults.length.toLocaleString('id-ID')})</span>
                </button>
              </div>

              {/* Paginated Table */}
              <div className="border border-slate-200 rounded-2xl overflow-hidden bg-white">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                        <th className="py-2.5 px-3 whitespace-nowrap">Tanggal / UID</th>
                        <th className="py-2.5 px-3 min-w-[220px]">Keterangan &amp; Site</th>
                        <th className="py-2.5 px-3 text-right whitespace-nowrap">Nominal</th>
                        <th className="py-2.5 px-3 whitespace-nowrap">Status &amp; Kategori</th>
                        <th className="py-2.5 px-3 whitespace-nowrap">Sumber / Kata Cocok</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pageItems.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-8 px-4 text-center text-slate-400">
                            Tidak ada item yang sesuai dengan filter saat ini.
                          </td>
                        </tr>
                      ) : (
                        pageItems.map(row => (
                          <tr key={`${row.item.id}-${row.item.requestId}`} className="hover:bg-slate-50/70">
                            <td className="py-2.5 px-3 align-top whitespace-nowrap">
                              <div className="font-semibold text-slate-800">
                                {row.item.tanggalPenggunaan || '-'}
                              </div>
                              <div className="text-[10px] font-mono text-slate-500">
                                {row.item.requestId}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <div className="text-slate-900 font-medium break-words">
                                {row.item.keterangan || (
                                  <span className="italic text-slate-400">(Keterangan kosong)</span>
                                )}
                              </div>
                              <div className="text-[10px] text-slate-500 mt-0.5 truncate max-w-xs">
                                {row.requestSiteId} · {row.requestUserEmail}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 align-top text-right font-mono font-bold text-slate-800 whitespace-nowrap">
                              {formatIDR(row.item.nominal)}
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <div className="flex flex-wrap gap-1">
                                <span
                                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                                    row.status === 'TUNGGAL'
                                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                      : row.status === 'CAMPURAN'
                                      ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                      : 'bg-amber-50 text-amber-700 border-amber-200'
                                  }`}
                                >
                                  {row.status}
                                </span>
                                {row.categories.map(code => (
                                  <span
                                    key={code}
                                    className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${CATEGORY_MAP[code].badgeClass}`}
                                  >
                                    {CATEGORY_MAP[code].label}
                                  </span>
                                ))}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <span
                                className={`inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded border ${SOURCE_BADGE[row.source]}`}
                              >
                                {SOURCE_LABEL[row.source]}
                              </span>
                              {row.matchedKeywords.length > 0 && (
                                <div className="text-[10px] text-slate-500 mt-0.5 break-words max-w-[180px]">
                                  {row.matchedKeywords.map(m => m.keyword).join(', ')}
                                </div>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Pagination */}
                <div className="px-3 py-2.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 text-xs">
                  <span className="text-slate-500 tabular-nums">
                    Menampilkan{' '}
                    {filteredResults.length === 0 ? 0 : (safePage - 1) * PAGE_SIZE + 1}–
                    {Math.min(safePage * PAGE_SIZE, filteredResults.length)} dari{' '}
                    {filteredResults.length.toLocaleString('id-ID')} item
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={safePage <= 1}
                      onClick={() => setPage(p => Math.max(1, p - 1))}
                      className="p-1.5 rounded-lg bg-white border border-slate-300 disabled:opacity-40 cursor-pointer hover:bg-slate-100"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <span className="font-bold text-slate-700 px-1.5 tabular-nums">
                      {safePage} / {totalPages}
                    </span>
                    <button
                      type="button"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                      className="p-1.5 rounded-lg bg-white border border-slate-300 disabled:opacity-40 cursor-pointer hover:bg-slate-100"
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <p className="text-[10px] text-slate-500">
            * Seluruh pengujian berjalan lokal di browser (0 kuota AI, 0 perubahan data Google Sheets).
          </p>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold cursor-pointer shrink-0"
          >
            Tutup
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
};
