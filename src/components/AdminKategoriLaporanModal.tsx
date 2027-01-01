/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { BudgetRequest, KategoriLaporanRow, UsageReportItem, UserProfile } from '../types';
import {
  STANDARD_EXPENSE_CATEGORIES,
  SPECIAL_CATEGORY_LABELS
} from '../lib/expenseCategoryRules';
import {
  fetchKategoriLaporanRows
} from '../lib/kategoriLaporanClient';
import {
  KategoriEditGroupState,
  KategoriLaporanEditModal
} from './KategoriLaporanEditModal';
import { useBackHandler } from '../hooks/useBackHandler';
import {
  X,
  Search,
  Download,
  RefreshCw,
  Edit3,
  CheckCircle2,
  AlertTriangle,
  HelpCircle,
  Loader2,
  Layers,
  ChevronLeft,
  ChevronRight,
  RotateCcw
} from 'lucide-react';

interface AdminKategoriLaporanModalProps {
  isOpen: boolean;
  onClose: () => void;
  spreadsheetId?: string | null;
  usageItems: UsageReportItem[];
  requests?: BudgetRequest[];
  profiles?: UserProfile[];
  formatIDR: (num: any) => string;
}

const PAGE_SIZE = 50;

const MONTH_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '01', label: 'Januari' },
  { value: '02', label: 'Februari' },
  { value: '03', label: 'Maret' },
  { value: '04', label: 'April' },
  { value: '05', label: 'Mei' },
  { value: '06', label: 'Juni' },
  { value: '07', label: 'Juli' },
  { value: '08', label: 'Agustus' },
  { value: '09', label: 'September' },
  { value: '10', label: 'Oktober' },
  { value: '11', label: 'November' },
  { value: '12', label: 'Desember' }
];

function extractYearMonthFromDate(rawDate?: string | null): { year: string; month: string } | null {
  const str = String(rawDate || '').trim();
  if (!str) return null;

  // ISO or YYYY/MM/DD
  const iso = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (iso) {
    const y = iso[1];
    const m = iso[2].padStart(2, '0');
    if (Number(m) >= 1 && Number(m) <= 12) return { year: y, month: m };
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmy = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (dmy) {
    const m = dmy[2].padStart(2, '0');
    const y = dmy[3];
    if (Number(m) >= 1 && Number(m) <= 12) return { year: y, month: m };
  }

  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return {
      year: String(parsed.getFullYear()),
      month: String(parsed.getMonth() + 1).padStart(2, '0')
    };
  }
  return null;
}

const SUMBER_LABEL: Record<string, string> = {
  AUTO_BBM: 'Auto BBM',
  AI_FOTO: 'AI Foto',
  TEKS_LAPIS_1: 'Teks Lapis 1',
  BELAJAR_MANUAL: 'Belajar Manual',
  MANUAL: 'Manual Admin'
};

const SUMBER_BADGE: Record<string, string> = {
  AUTO_BBM: 'bg-amber-50 text-amber-800 border-amber-200',
  AI_FOTO: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  TEKS_LAPIS_1: 'bg-teal-50 text-teal-800 border-teal-200',
  BELAJAR_MANUAL: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  MANUAL: 'bg-violet-50 text-violet-800 border-violet-200'
};

const STATUS_BADGE: Record<string, string> = {
  SESUAI: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  SELISIH: 'bg-rose-50 text-rose-800 border-rose-200',
  PERLU_CEK: 'bg-amber-50 text-amber-800 border-amber-200'
};

function escapeCsvCell(val: string | number): string {
  let str = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export const AdminKategoriLaporanModal: React.FC<AdminKategoriLaporanModalProps> = ({
  isOpen,
  onClose,
  spreadsheetId,
  usageItems,
  requests = [],
  profiles = [],
  formatIDR
}) => {
  const [rows, setRows] = useState<KategoriLaporanRow[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [monthFilter, setMonthFilter] = useState<string>('ALL');
  const [yearFilter, setYearFilter] = useState<string>('ALL');
  const [divisiFilter, setDivisiFilter] = useState<string>('ALL');
  const [subDivisiFilter, setSubDivisiFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [sumberFilter, setSumberFilter] = useState<string>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [page, setPage] = useState(1);

  const [editingGroup, setEditingGroup] = useState<KategoriEditGroupState | null>(null);

  useBackHandler(isOpen && !editingGroup, onClose, 'admin-kategori-laporan-modal');

  const loadRows = useCallback(async (forceRefresh = false) => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const data = await fetchKategoriLaporanRows(spreadsheetId || undefined, { forceRefresh });
      setRows(data);
    } catch (err: any) {
      setLoadError(err?.message || 'Gagal memuat sheet KategoriLaporan.');
    } finally {
      setIsLoading(false);
    }
  }, [spreadsheetId]);

  useEffect(() => {
    if (isOpen) {
      void loadRows(false);
    }
  }, [isOpen, loadRows]);

  useEffect(() => {
    setPage(1);
  }, [searchQuery, monthFilter, yearFilter, divisiFilter, subDivisiFilter, statusFilter, sumberFilter, categoryFilter]);

  const usageItemById = useMemo(() => {
    const map = new Map<string, UsageReportItem>();
    for (const it of usageItems) {
      if (it.id) map.set(it.id.trim().toUpperCase(), it);
    }
    return map;
  }, [usageItems]);

  const requestById = useMemo(() => {
    const map = new Map<string, BudgetRequest>();
    for (const req of requests) {
      if (req.id) map.set(req.id.trim().toUpperCase(), req);
    }
    return map;
  }, [requests]);

  const profileByEmail = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const p of profiles) {
      const emailKey = (p.email || '').trim().toLowerCase();
      if (emailKey && !map.has(emailKey)) {
        map.set(emailKey, p);
      }
    }
    return map;
  }, [profiles]);

  const enrichedRows = useMemo(() => {
    return rows.map((row) => {
      const itemKey = (row.itemId || '').trim().toUpperCase();
      const parentItem = usageItemById.get(itemKey);
      const reqKey = (row.requestUid || parentItem?.requestId || '').trim().toUpperCase();
      const parentReq = requestById.get(reqKey);
      const userEmail = (parentReq?.userEmail || '').trim().toLowerCase();
      const profile = userEmail ? profileByEmail.get(userEmail) : undefined;
      const divisi = (profile?.divisi || '').trim();
      const subDivisi = (profile?.subDivisi || '').trim();
      const userName = (profile?.nama || profile?.userId || parentReq?.userEmail || '').trim();
      const effectiveDate = row.tanggal || parentItem?.tanggalPenggunaan || parentReq?.tanggalPemakaian || '';
      const ym = extractYearMonthFromDate(effectiveDate);
      return {
        row,
        year: ym?.year || '',
        month: ym?.month || '',
        divisi,
        subDivisi,
        userName,
        userEmail
      };
    });
  }, [rows, usageItemById, requestById, profileByEmail]);

  const availableYears = useMemo(() => {
    const set = new Set<string>();
    for (const item of enrichedRows) {
      if (item.year) set.add(item.year);
    }
    return Array.from(set).sort((a, b) => b.localeCompare(a));
  }, [enrichedRows]);

  const availableDivisions = useMemo(() => {
    const byUpper = new Map<string, string>();
    for (const p of profiles) {
      const d = (p.divisi || '').trim();
      if (d && !byUpper.has(d.toUpperCase())) byUpper.set(d.toUpperCase(), d);
    }
    for (const item of enrichedRows) {
      if (item.divisi && !byUpper.has(item.divisi.toUpperCase())) {
        byUpper.set(item.divisi.toUpperCase(), item.divisi);
      }
    }
    return Array.from(byUpper.values()).sort((a, b) => a.localeCompare(b));
  }, [profiles, enrichedRows]);

  const availableSubDivisions = useMemo(() => {
    const byUpper = new Map<string, string>();
    const targetDivUpper = divisiFilter !== 'ALL' ? divisiFilter.trim().toUpperCase() : '';
    for (const p of profiles) {
      const d = (p.divisi || '').trim();
      const sd = (p.subDivisi || '').trim();
      if (!sd) continue;
      if (targetDivUpper && d.toUpperCase() !== targetDivUpper) continue;
      if (!byUpper.has(sd.toUpperCase())) byUpper.set(sd.toUpperCase(), sd);
    }
    for (const item of enrichedRows) {
      if (!item.subDivisi) continue;
      if (targetDivUpper && item.divisi.toUpperCase() !== targetDivUpper) continue;
      if (!byUpper.has(item.subDivisi.toUpperCase())) {
        byUpper.set(item.subDivisi.toUpperCase(), item.subDivisi);
      }
    }
    return Array.from(byUpper.values()).sort((a, b) => a.localeCompare(b));
  }, [profiles, enrichedRows, divisiFilter]);

  // Reset SubDivisi filter automatically if it does not exist under newly selected Divisi
  useEffect(() => {
    if (subDivisiFilter === 'ALL') return;
    const stillValid = availableSubDivisions.some(
      (sd) => sd.toUpperCase() === subDivisiFilter.toUpperCase()
    );
    if (!stillValid) {
      setSubDivisiFilter('ALL');
    }
  }, [availableSubDivisions, subDivisiFilter]);

  const availableCategories = useMemo(() => {
    const base = STANDARD_EXPENSE_CATEGORIES.map(c => c.label);
    const extras = [
      SPECIAL_CATEGORY_LABELS.CAMPURAN_PERLU_CEK,
      SPECIAL_CATEGORY_LABELS.SELISIH_PERLU_CEK,
      SPECIAL_CATEGORY_LABELS.BELUM_TERKATEGORI,
      'Lainnya'
    ];
    const fromData = rows.map(r => r.kategori).filter(Boolean);
    return Array.from(new Set([...base, ...extras, ...fromData]));
  }, [rows]);

  // Stage 1: Scope filter (everything except categoryFilter) so category summary cards stay interactive
  const scopeFilteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const targetDivUpper = divisiFilter !== 'ALL' ? divisiFilter.trim().toUpperCase() : '';
    const targetSubDivUpper = subDivisiFilter !== 'ALL' ? subDivisiFilter.trim().toUpperCase() : '';

    return enrichedRows.filter((entry) => {
      const r = entry.row;
      if (yearFilter !== 'ALL' && entry.year !== yearFilter) return false;
      if (monthFilter !== 'ALL' && entry.month !== monthFilter) return false;
      if (targetDivUpper && entry.divisi.toUpperCase() !== targetDivUpper) return false;
      if (targetSubDivUpper && entry.subDivisi.toUpperCase() !== targetSubDivUpper) return false;
      if (statusFilter !== 'ALL' && (r.status || '').toUpperCase() !== statusFilter) return false;
      if (sumberFilter !== 'ALL' && (r.sumber || '').toUpperCase() !== sumberFilter) return false;
      if (q) {
        const hay = `${r.itemId} ${r.requestUid} ${r.keterangan} ${r.kategori} ${r.tanggal} ${entry.divisi} ${entry.subDivisi} ${entry.userName} ${entry.userEmail}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [enrichedRows, yearFilter, monthFilter, divisiFilter, subDivisiFilter, statusFilter, sumberFilter, searchQuery]);

  // Stage 2: Apply categoryFilter
  const filteredEntries = useMemo(() => {
    if (categoryFilter === 'ALL') return scopeFilteredEntries;
    return scopeFilteredEntries.filter((e) => e.row.kategori === categoryFilter);
  }, [scopeFilteredEntries, categoryFilter]);

  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    monthFilter !== 'ALL' ||
    yearFilter !== 'ALL' ||
    divisiFilter !== 'ALL' ||
    subDivisiFilter !== 'ALL' ||
    statusFilter !== 'ALL' ||
    sumberFilter !== 'ALL' ||
    categoryFilter !== 'ALL';

  const handleResetFilters = () => {
    setSearchQuery('');
    setMonthFilter('ALL');
    setYearFilter('ALL');
    setDivisiFilter('ALL');
    setSubDivisiFilter('ALL');
    setStatusFilter('ALL');
    setSumberFilter('ALL');
    setCategoryFilter('ALL');
  };

  const summary = useMemo(() => {
    const uniqueItems = new Set<string>();
    const categoryTotals = new Map<string, { kategori: string; count: number; total: number }>();
    let totalNominal = 0;
    let sesuaiCount = 0;
    let selisihCount = 0;
    let perluCekCount = 0;

    for (const { row: r } of filteredEntries) {
      if (r.itemId) uniqueItems.add(r.itemId.trim().toUpperCase());
      const nom = Number(r.nominal) || 0;
      totalNominal += nom;

      const st = (r.status || '').toUpperCase();
      if (st === 'SESUAI') sesuaiCount++;
      else if (st === 'SELISIH') selisihCount++;
      else perluCekCount++;
    }

    for (const { row: r } of scopeFilteredEntries) {
      const nom = Number(r.nominal) || 0;
      const catKey = r.kategori || SPECIAL_CATEGORY_LABELS.BELUM_TERKATEGORI;
      const prev = categoryTotals.get(catKey) || { kategori: catKey, count: 0, total: 0 };
      prev.count += 1;
      prev.total += nom;
      categoryTotals.set(catKey, prev);
    }

    const breakdown = Array.from(categoryTotals.values()).sort((a, b) => b.total - a.total);
    return {
      totalRows: filteredEntries.length,
      allRowsCount: rows.length,
      uniqueItemCount: uniqueItems.size,
      totalNominal,
      sesuaiCount,
      selisihCount,
      perluCekCount,
      breakdown
    };
  }, [filteredEntries, scopeFilteredEntries, rows.length]);

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedEntries = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredEntries.slice(start, start + PAGE_SIZE);
  }, [filteredEntries, safePage]);

  const openEditForItem = (row: KategoriLaporanRow) => {
    const targetUpper = (row.itemId || '').trim().toUpperCase();
    const siblingRows = rows.filter(r => (r.itemId || '').trim().toUpperCase() === targetUpper);
    const parentItem = usageItemById.get(targetUpper);
    const sumCurrent = siblingRows.reduce((s, r) => s + (Number(r.nominal) || 0), 0);
    const expectedNominal = Number(parentItem?.nominal) || sumCurrent;

    setEditingGroup({
      itemId: row.itemId,
      requestUid: row.requestUid,
      tanggal: row.tanggal || parentItem?.tanggalPenggunaan || '',
      expectedNominal,
      originalKeterangan: parentItem?.keterangan || row.keterangan || '',
      entries: siblingRows.map((r, idx) => ({
        key: `${r.kategoriId || idx}-${Math.random().toString(36).slice(2, 7)}`,
        keterangan: r.keterangan || '',
        kategori: r.kategori || STANDARD_EXPENSE_CATEGORIES[0].label,
        nominal: String(Math.max(0, Math.round(Number(r.nominal) || 0)))
      }))
    });
  };

  const handleExportCsv = () => {
    const headers = [
      'KategoriID',
      'ItemID',
      'RequestUID',
      'Tanggal',
      'User',
      'Divisi',
      'SubDivisi',
      'Keterangan',
      'Nominal',
      'Kategori',
      'Sumber',
      'Status',
      'UpdatedAt'
    ];
    const lines = [
      headers.map(escapeCsvCell).join(','),
      ...filteredEntries.map(({ row: r, userName, divisi, subDivisi }) =>
        [
          r.kategoriId,
          r.itemId,
          r.requestUid,
          r.tanggal,
          userName,
          divisi,
          subDivisi,
          r.keterangan,
          r.nominal,
          r.kategori,
          r.sumber,
          r.status,
          r.updatedAt
        ]
          .map(escapeCsvCell)
          .join(',')
      )
    ];
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `KategoriLaporan_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (!isOpen) return null;

  const modalContent = (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-3 sm:p-5 w-full h-full overflow-y-auto">
      <div className="bg-white w-full max-w-7xl max-h-[94vh] rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden my-auto">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 bg-gradient-to-r from-indigo-900 via-slate-900 to-slate-800 text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/25 border border-indigo-400/40 flex items-center justify-center shrink-0">
              <Layers className="w-5 h-5 text-indigo-200" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="font-display font-bold text-sm sm:text-base truncate">
                  Rekap Sheet KategoriLaporan (Item Baru)
                </h2>
                <span className="text-[10px] font-bold bg-emerald-500/20 text-emerald-200 border border-emerald-400/40 px-2 py-0.5 rounded-md">
                  Live Sheet
                </span>
              </div>
              <p className="text-[11px] text-slate-300 mt-0.5 truncate">
                Pemecahan multi-kategori per nota pada item laporan baru tanpa mengubah sheet Laporan lama.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadRows(true)}
              disabled={isLoading}
              className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              title="Muat ulang dari Google Sheets"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filteredEntries.length === 0}
              className="px-3 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Export CSV</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-xl hover:bg-white/10 text-slate-300 hover:text-white cursor-pointer"
              aria-label="Tutup"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 bg-slate-50/70">
          {loadError && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600" />
                <span>{loadError}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadRows()}
                className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-bold text-[11px] cursor-pointer"
              >
                Coba Lagi
              </button>
            </div>
          )}

          {/* KPI Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Total Baris Tercatat
              </p>
              <p className="text-xl font-display font-bold text-slate-900 mt-1 tabular-nums">
                {summary.totalRows.toLocaleString('id-ID')}
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">
                Dari {summary.uniqueItemCount.toLocaleString('id-ID')} ItemID unik
                {hasActiveFilters && summary.allRowsCount !== summary.totalRows
                  ? ` (total ${summary.allRowsCount.toLocaleString('id-ID')})`
                  : ''}
              </p>
            </div>

            <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Total Nominal
              </p>
              <p className="text-lg sm:text-xl font-display font-bold text-indigo-700 mt-1 tabular-nums truncate">
                {formatIDR(summary.totalNominal)}
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">Akumulasi rincian kategori</p>
            </div>

            <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Status Sesuai
              </p>
              <p className="text-xl font-display font-bold text-emerald-700 mt-1 tabular-nums flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                {summary.sesuaiCount.toLocaleString('id-ID')}
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">Nominal cocok &amp; terkategori</p>
            </div>

            <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Selisih / Perlu Cek
              </p>
              <p className="text-xl font-display font-bold text-amber-700 mt-1 tabular-nums flex items-center gap-1.5">
                <HelpCircle className="w-4 h-4 text-amber-600" />
                {(summary.selisihCount + summary.perluCekCount).toLocaleString('id-ID')}
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">
                {summary.selisihCount} Selisih · {summary.perluCekCount} Perlu Cek
              </p>
            </div>
          </div>

          {/* Category Breakdown */}
          {summary.breakdown.length > 0 && (
            <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold text-slate-800">
                  Ringkasan per Kategori (Klik untuk filter)
                </h3>
                {categoryFilter !== 'ALL' && (
                  <button
                    type="button"
                    onClick={() => setCategoryFilter('ALL')}
                    className="text-[11px] font-semibold text-indigo-600 hover:underline cursor-pointer"
                  >
                    Tampilkan Semua
                  </button>
                )}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2">
                {summary.breakdown.map(cat => {
                  const isActive = categoryFilter === cat.kategori;
                  return (
                    <button
                      key={cat.kategori}
                      type="button"
                      onClick={() =>
                        setCategoryFilter(prev => (prev === cat.kategori ? 'ALL' : cat.kategori))
                      }
                      className={`text-left p-2.5 rounded-xl border transition-all cursor-pointer ${
                        isActive
                          ? 'border-indigo-500 bg-indigo-50/80 ring-1 ring-indigo-300'
                          : 'border-slate-200 bg-slate-50/60 hover:border-slate-300 hover:bg-white'
                      }`}
                    >
                      <div className="text-[11px] font-bold text-slate-800 truncate">
                        {cat.kategori}
                      </div>
                      <div className="text-xs font-bold text-indigo-700 mt-0.5 tabular-nums truncate">
                        {formatIDR(cat.total)}
                      </div>
                      <div className="text-[10px] text-slate-500">{cat.count} baris</div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Filters */}
          <div className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs space-y-2.5">
            {/* Row 1: Bulan, Tahun, Divisi, SubDivisi */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="space-y-1">
                <label
                  htmlFor="kategori-filter-bulan"
                  className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block"
                >
                  Bulan
                </label>
                <select
                  id="kategori-filter-bulan"
                  value={monthFilter}
                  onChange={e => setMonthFilter(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 bg-white text-slate-800 focus:outline-none focus:border-indigo-500"
                >
                  <option value="ALL">Semua Bulan</option>
                  {MONTH_OPTIONS.map(m => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="kategori-filter-tahun"
                  className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block"
                >
                  Tahun
                </label>
                <select
                  id="kategori-filter-tahun"
                  value={yearFilter}
                  onChange={e => setYearFilter(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 bg-white text-slate-800 focus:outline-none focus:border-indigo-500"
                >
                  <option value="ALL">Semua Tahun</option>
                  {availableYears.map(yr => (
                    <option key={yr} value={yr}>
                      {yr}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="kategori-filter-divisi"
                  className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block"
                >
                  Divisi
                </label>
                <select
                  id="kategori-filter-divisi"
                  value={divisiFilter}
                  onChange={e => setDivisiFilter(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 bg-white text-slate-800 focus:outline-none focus:border-indigo-500"
                >
                  <option value="ALL">Semua Divisi ({availableDivisions.length})</option>
                  {availableDivisions.map(div => (
                    <option key={div} value={div}>
                      {div}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="kategori-filter-subdivisi"
                  className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block"
                >
                  SubDivisi
                </label>
                <select
                  id="kategori-filter-subdivisi"
                  value={subDivisiFilter}
                  onChange={e => setSubDivisiFilter(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 bg-white text-slate-800 focus:outline-none focus:border-indigo-500"
                >
                  <option value="ALL">Semua SubDivisi ({availableSubDivisions.length})</option>
                  {availableSubDivisions.map(sd => (
                    <option key={sd} value={sd}>
                      {sd}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Row 2: Pencarian, Status, Sumber, Kategori, Reset */}
            <div className="flex flex-col sm:flex-row gap-2.5">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  placeholder="Cari ItemID, UID, user, divisi, keterangan, kategori..."
                  className="w-full pl-9 pr-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:border-indigo-500"
                />
              </div>

              <select
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value)}
                className="px-3 py-2 text-xs rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-indigo-500"
              >
                <option value="ALL">Semua Status</option>
                <option value="SESUAI">Sesuai</option>
                <option value="SELISIH">Selisih</option>
                <option value="PERLU_CEK">Perlu Cek</option>
              </select>

              <select
                value={sumberFilter}
                onChange={e => setSumberFilter(e.target.value)}
                className="px-3 py-2 text-xs rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-indigo-500"
              >
                <option value="ALL">Semua Sumber</option>
                <option value="AI_FOTO">AI Foto</option>
                <option value="AUTO_BBM">Auto BBM</option>
                <option value="BELAJAR_MANUAL">Belajar Manual</option>
                <option value="TEKS_LAPIS_1">Teks Lapis 1</option>
                <option value="MANUAL">Manual Admin</option>
              </select>

              <select
                value={categoryFilter}
                onChange={e => setCategoryFilter(e.target.value)}
                className="px-3 py-2 text-xs rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-indigo-500"
              >
                <option value="ALL">Semua Kategori</option>
                {availableCategories.map(cat => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="px-3 py-2 text-xs font-bold rounded-xl border border-slate-200 bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                  title="Reset semua filter"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </div>

          {/* Data Table */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
            {isLoading && rows.length === 0 ? (
              <div className="p-10 flex flex-col items-center justify-center text-slate-500 gap-2">
                <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
                <span className="text-xs font-medium">Memuat data dari sheet KategoriLaporan...</span>
              </div>
            ) : filteredEntries.length === 0 ? (
              <div className="p-10 text-center space-y-1.5">
                <p className="text-sm font-bold text-slate-700">
                  {hasActiveFilters
                    ? 'Tidak ada data yang cocok dengan filter'
                    : 'Belum ada data KategoriLaporan'}
                </p>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  {hasActiveFilters
                    ? 'Coba ubah pilihan Bulan, Tahun, Divisi, SubDivisi, atau klik tombol Reset untuk melihat semua baris.'
                    : 'Sheet KategoriLaporan otomatis terisi setiap kali ada Item Laporan baru yang disimpan (BBM, Pengajuan/Laporan Non-BBM, atau Dana Talangan baru).'}
                </p>
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-100/80 border-b border-slate-200 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                        <th className="py-2.5 px-3">Tanggal</th>
                        <th className="py-2.5 px-3">UID / ItemID</th>
                        <th className="py-2.5 px-3">Divisi / SubDivisi</th>
                        <th className="py-2.5 px-3">Keterangan</th>
                        <th className="py-2.5 px-3">Kategori</th>
                        <th className="py-2.5 px-3">Sumber</th>
                        <th className="py-2.5 px-3">Status</th>
                        <th className="py-2.5 px-3 text-right">Nominal</th>
                        <th className="py-2.5 px-3 text-center">Aksi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pagedEntries.map(({ row, divisi, subDivisi, userName }) => (
                        <tr key={row.kategoriId} className="hover:bg-slate-50/80">
                          <td className="py-2.5 px-3 whitespace-nowrap text-slate-600 tabular-nums">
                            {row.tanggal || '-'}
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="font-mono font-bold text-[11px] text-slate-800">
                              {row.requestUid || '-'}
                            </div>
                            <div className="font-mono text-[10px] text-slate-400">
                              {row.itemId}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className="font-semibold text-[11px] text-slate-800">
                              {divisi || '-'}
                              {subDivisi ? (
                                <span className="text-indigo-700 font-bold"> / {subDivisi}</span>
                              ) : null}
                            </div>
                            {userName && (
                              <div className="text-[10px] text-slate-400 truncate max-w-[150px]" title={userName}>
                                {userName}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 max-w-xs">
                            <div className="text-slate-700 line-clamp-2" title={row.keterangan}>
                              {row.keterangan || '-'}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span className="inline-block px-2 py-0.5 rounded-md bg-slate-100 text-slate-800 border border-slate-200 font-semibold text-[11px]">
                              {row.kategori}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span
                              className={`inline-block px-2 py-0.5 rounded-md border text-[10px] font-bold ${
                                SUMBER_BADGE[row.sumber] || 'bg-slate-100 text-slate-700 border-slate-200'
                              }`}
                            >
                              {SUMBER_LABEL[row.sumber] || row.sumber}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span
                              className={`inline-block px-2 py-0.5 rounded-md border text-[10px] font-bold ${
                                STATUS_BADGE[row.status] || 'bg-slate-100 text-slate-700 border-slate-200'
                              }`}
                            >
                              {row.status}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-right font-bold text-slate-900 whitespace-nowrap tabular-nums">
                            {formatIDR(row.nominal)}
                          </td>
                          <td className="py-2.5 px-3 text-center whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => openEditForItem(row)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-[11px] font-bold cursor-pointer"
                              title="Edit atau pecah kategori untuk ItemID ini"
                            >
                              <Edit3 className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Pagination */}
                <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between text-xs text-slate-600">
                  <span>
                    Menampilkan {((safePage - 1) * PAGE_SIZE + 1).toLocaleString('id-ID')}–
                    {Math.min(safePage * PAGE_SIZE, filteredEntries.length).toLocaleString('id-ID')} dari{' '}
                    {filteredEntries.length.toLocaleString('id-ID')} baris
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setPage(p => Math.max(1, p - 1))}
                      disabled={safePage <= 1}
                      className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                    >
                      <ChevronLeft className="w-4 h-4" />
                    </button>
                    <span className="px-2 font-semibold tabular-nums">
                      {safePage} / {totalPages}
                    </span>
                    <button
                      type="button"
                      onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                      disabled={safePage >= totalPages}
                      className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                    >
                      <ChevronRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      <KategoriLaporanEditModal
        editingGroup={editingGroup}
        spreadsheetId={spreadsheetId}
        formatIDR={formatIDR}
        onClose={() => setEditingGroup(null)}
        onSaved={(savedItemId, updatedRows) => {
          const targetUpper = savedItemId.trim().toUpperCase();
          setRows(prev => [
            ...prev.filter(r => (r.itemId || '').trim().toUpperCase() !== targetUpper),
            ...updatedRows
          ]);
        }}
      />
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
};
