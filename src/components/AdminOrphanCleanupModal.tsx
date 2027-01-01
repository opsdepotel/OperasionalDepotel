import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Database,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  X
} from 'lucide-react';
import type {
  OrphanCleanupExecuteResult,
  OrphanCleanupOptions,
  OrphanCleanupPreviewResult
} from '../types';
import { executeOrphanCleanup, previewOrphanCleanup } from '../lib/orphanCleanupClient';

interface AdminOrphanCleanupModalProps {
  isOpen: boolean;
  onClose: () => void;
  spreadsheetId?: string | null;
  formatIDR: (num: any) => string;
  onCleanupCompleted?: (result: OrphanCleanupExecuteResult) => void;
}

const DEFAULT_OPTIONS: OrphanCleanupOptions = {
  cleanLaporanOrphansSafe: true,
  includeBalanceImpactingLaporanOrphans: false,
  cleanItemReviewHistoryOrphans: true,
  cleanKategoriLaporanOrphans: true,
  compactEmptyRows: true,
  cleanExactDuplicates: true,
  trimTrailingEmptyRows: true
};

export const AdminOrphanCleanupModal: React.FC<AdminOrphanCleanupModalProps> = ({
  isOpen,
  onClose,
  spreadsheetId,
  formatIDR,
  onCleanupCompleted
}) => {
  const [options, setOptions] = useState<OrphanCleanupOptions>(DEFAULT_OPTIONS);
  const [preview, setPreview] = useState<OrphanCleanupPreviewResult | null>(null);
  const [executeResult, setExecuteResult] = useState<OrphanCleanupExecuteResult | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [showSamples, setShowSamples] = useState(false);
  const [activeSampleTab, setActiveSampleTab] = useState<'laporanSafe' | 'history' | 'kategori' | 'duplicates'>('laporanSafe');

  const runPreviewScan = useCallback(
    async (targetOptions: OrphanCleanupOptions) => {
      setIsScanning(true);
      setErrorMsg(null);
      setConfirmChecked(false);
      try {
        const res = await previewOrphanCleanup(targetOptions, spreadsheetId);
        setPreview(res);
      } catch (err: any) {
        setErrorMsg(err?.message || 'Gagal memindai data live Google Sheets.');
      } finally {
        setIsScanning(false);
      }
    },
    [spreadsheetId]
  );

  useEffect(() => {
    if (!isOpen) return;
    setOptions(DEFAULT_OPTIONS);
    setExecuteResult(null);
    setErrorMsg(null);
    setConfirmChecked(false);
    setShowSamples(false);
    void runPreviewScan(DEFAULT_OPTIONS);
  }, [isOpen, runPreviewScan]);

  if (!isOpen) return null;

  const handleToggleOption = (key: keyof OrphanCleanupOptions, checked: boolean) => {
    const next: OrphanCleanupOptions = { ...options, [key]: checked };
    setOptions(next);
    setExecuteResult(null);
    setConfirmChecked(false);
    void runPreviewScan(next);
  };

  const hasChangesToExecute = Boolean(
    preview && (preview.totals.totalRowsToRemove > 0 || (preview.totals.trailingEmptyRowsToTrim || 0) > 0)
  );

  const handleExecute = async () => {
    if (!hasChangesToExecute || !confirmChecked) return;
    setIsExecuting(true);
    setErrorMsg(null);
    try {
      const result = await executeOrphanCleanup(options, spreadsheetId);
      setExecuteResult(result);
      setConfirmChecked(false);
      if (onCleanupCompleted) {
        onCleanupCompleted(result);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal mengeksekusi pembersihan orphan data.');
    } finally {
      setIsExecuting(false);
    }
  };

  const totalOrphanHistoryAndKategori =
    (preview?.totals.itemReviewHistoryOrphans || 0) + (preview?.totals.kategoriLaporanOrphans || 0);

  const hasSamples =
    (preview?.samples.laporanSafe.length || 0) > 0 ||
    (preview?.samples.itemReviewHistory.length || 0) > 0 ||
    (preview?.samples.kategoriLaporan.length || 0) > 0 ||
    (preview?.samples.exactDuplicates.length || 0) > 0;

  const modalContent = (
    <div
      className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-orphan-cleanup-modal-title"
    >
      <div className="bg-white rounded-3xl max-w-7xl w-full shadow-2xl border border-slate-200 overflow-hidden my-auto max-h-[92vh] flex flex-col">
        {/* Header */}
        <div className="bg-gradient-to-r from-slate-900 via-rose-950 to-slate-900 text-white px-5 py-4 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center shrink-0">
              <Trash2 className="w-5 h-5 text-rose-300" />
            </div>
            <div className="min-w-0">
              <h3
                id="admin-orphan-cleanup-modal-title"
                className="text-sm sm:text-base font-display font-bold text-white flex items-center gap-2 flex-wrap"
              >
                <span>Pembersihan Orphan Data &amp; Baris Kosong</span>
                <span className="text-[9px] font-bold bg-rose-500/25 text-rose-200 px-2 py-0.5 rounded-md border border-rose-400/30 uppercase tracking-wider">
                  Mode Atomik · Hemat Kuota API
                </span>
              </h3>
              <p className="text-[11px] text-slate-300 mt-0.5 truncate">
                Verifikasi berantai Pengajuan &rarr; Laporan &rarr; History &amp; Kategori, duplikat identik, pemadatan baris kosong di tengah, &amp; pangkas baris kosong di bawah.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isExecuting}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors cursor-pointer disabled:opacity-40 shrink-0"
            aria-label="Tutup modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="p-4 sm:p-5 overflow-y-auto space-y-4 flex-1 bg-slate-50/60">
          {/* Error Banner */}
          {errorMsg && (
            <div className="p-3.5 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-bold">Proses Dibatalkan / Gagal</p>
                <p className="text-rose-700 leading-relaxed">{errorMsg}</p>
              </div>
            </div>
          )}

          {/* Execution Result View */}
          {executeResult ? (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-start gap-3">
                <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <h4 className="font-display font-bold text-emerald-900 text-sm">
                    Pembersihan &amp; Pemadatan Selesai Aman
                  </h4>
                  <p className="text-xs text-emerald-800 mt-0.5 leading-relaxed">
                    Berhasil membersihkan <span className="font-bold">{executeResult.totalOrphansRemoved.toLocaleString('id-ID')}</span> baris orphan,{' '}
                    <span className="font-bold">{executeResult.totalEmptyRowsRemoved.toLocaleString('id-ID')}</span> baris kosong di tengah,{' '}
                    <span className="font-bold">{executeResult.totalExactDuplicatesRemoved.toLocaleString('id-ID')}</span> duplikat identik
                    {(executeResult.totalTrailingEmptyRowsTrimmed || 0) > 0 && (
                      <>
                        , serta memangkas{' '}
                        <span className="font-bold">
                          {executeResult.totalTrailingEmptyRowsTrimmed.toLocaleString('id-ID')}
                        </span>{' '}
                        baris kosong di bawah (hemat &plusmn;
                        <span className="font-bold">{(executeResult.totalCellsFreed || 0).toLocaleString('id-ID')}</span> sel)
                      </>
                    )}{' '}
                    pada <span className="font-bold">{executeResult.modifiedTabCount}</span> tab ({executeResult.totalWriteRequestsUsed} write request API · {executeResult.executedAt}).
                    Cache server telah disegarkan otomatis.
                  </p>
                </div>
              </div>

              <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-700">Ringkasan Hasil Per-Tab</span>
                  <span className="text-[10px] font-semibold text-slate-500">Dieksekusi oleh: {executeResult.executedBy}</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50/70 text-[10px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                        <th className="px-3.5 py-2 font-bold">Tab Sheet</th>
                        <th className="px-2.5 py-2 font-bold text-right">Orphan</th>
                        <th className="px-2.5 py-2 font-bold text-right">Kosong Tengah</th>
                        <th className="px-2.5 py-2 font-bold text-right">Duplikat</th>
                        <th className="px-2.5 py-2 font-bold text-right">Pangkas Bawah</th>
                        <th className="px-2.5 py-2 font-bold text-right">Sisa Data</th>
                        <th className="px-3.5 py-2 font-bold text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {executeResult.tabs.map((t) => (
                        <tr key={t.key} className="hover:bg-slate-50/80">
                          <td className="px-3.5 py-2 font-mono font-semibold text-slate-800">{t.tabTitle}</td>
                          <td className="px-2.5 py-2 text-right font-semibold text-rose-600">
                            {t.removedOrphans.toLocaleString('id-ID')}
                          </td>
                          <td className="px-2.5 py-2 text-right font-semibold text-indigo-600">
                            {t.removedEmptyRows.toLocaleString('id-ID')}
                          </td>
                          <td className="px-2.5 py-2 text-right font-semibold text-amber-600">
                            {t.removedExactDuplicates.toLocaleString('id-ID')}
                          </td>
                          <td className="px-2.5 py-2 text-right font-semibold text-teal-700">
                            {(t.trimmedTrailingEmptyRows || 0).toLocaleString('id-ID')}
                          </td>
                          <td className="px-2.5 py-2 text-right font-semibold text-slate-700">
                            {t.remainingDataRows.toLocaleString('id-ID')}
                          </td>
                          <td className="px-3.5 py-2 text-center">
                            {t.modified ? (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                                Selesai ({t.writeRequestsUsed} req)
                              </span>
                            ) : (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-100 text-slate-500 text-[10px] font-semibold">
                                Tidak Berubah
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : isScanning && !preview ? (
            <div className="py-14 flex flex-col items-center justify-center gap-3 text-slate-600">
              <Loader2 className="w-8 h-8 animate-spin text-rose-600" />
              <div className="text-center">
                <p className="text-sm font-bold text-slate-800">Memindai Data Live Google Sheets...</p>
                <p className="text-xs text-slate-500 mt-0.5">
                  Memeriksa referensi Pengajuan, Laporan, ItemReviewHistory, KategoriLaporan, duplikat identik, baris kosong di tengah, dan baris kosong berlebih di bawah 6 tab operasional.
                </p>
              </div>
            </div>
          ) : preview ? (
            <>
              {/* Top Status Bar */}
              <div className="bg-white rounded-2xl border border-slate-200 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs text-slate-600 flex-wrap">
                  <Database className="w-4 h-4 text-indigo-600 shrink-0" />
                  <span>
                    Referensi Valid: <strong className="text-slate-900">{preview.pengajuanValidUidCount.toLocaleString('id-ID')}</strong> UID Pengajuan &middot;{' '}
                    <strong className="text-slate-900">{preview.laporanValidItemCount.toLocaleString('id-ID')}</strong> Item Laporan
                  </span>
                  {preview.totals.estimatedWriteRequests > 0 && (
                    <span className="text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded-md">
                      Estimasi: {preview.totals.estimatedWriteRequests} write API
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] text-slate-400 font-medium">Dipindai: {preview.scannedAt}</span>
                  <button
                    type="button"
                    onClick={() => void runPreviewScan(options)}
                    disabled={isScanning || isExecuting}
                    className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isScanning ? 'animate-spin' : ''}`} />
                    <span>Pindai Ulang</span>
                  </button>
                </div>
              </div>

              {/* KPI Summary Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
                <div className="bg-white rounded-2xl border border-slate-200 p-3.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Laporan Orphan (Aman)</p>
                  <p className="text-xl font-display font-extrabold text-slate-900 mt-1">
                    {preview.totals.laporanOrphanSafe.toLocaleString('id-ID')}
                  </p>
                  <p className="text-[10px] text-slate-500 mt-0.5">Belum APPROVED ganda / Rp 0</p>
                </div>

                <div
                  className={`rounded-2xl border p-3.5 ${
                    preview.totals.laporanOrphanBalanceImpacting > 0
                      ? 'bg-amber-50/90 border-amber-300'
                      : 'bg-white border-slate-200'
                  }`}
                >
                  <p className="text-[10px] font-bold uppercase tracking-wider text-amber-700">
                    Laporan Berdampak Saldo
                  </p>
                  <p className="text-xl font-display font-extrabold text-amber-900 mt-1">
                    {preview.totals.laporanOrphanBalanceImpacting.toLocaleString('id-ID')}
                  </p>
                  <p className="text-[10px] text-amber-800 font-semibold mt-0.5 truncate">
                    {preview.totals.laporanOrphanBalanceImpacting > 0
                      ? formatIDR(preview.totals.laporanOrphanBalanceImpactingNominal)
                      : 'Tidak berdampak saldo'}
                  </p>
                </div>

                <div className="bg-white rounded-2xl border border-slate-200 p-3.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">History &amp; Kategori Orphan</p>
                  <p className="text-xl font-display font-extrabold text-rose-600 mt-1">
                    {totalOrphanHistoryAndKategori.toLocaleString('id-ID')}
                  </p>
                  <p className="text-[10px] text-slate-500 mt-0.5">
                    History: {preview.totals.itemReviewHistoryOrphans} &middot; Kategori: {preview.totals.kategoriLaporanOrphans}
                  </p>
                </div>

                <div className="bg-white rounded-2xl border border-slate-200 p-3.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Kosong Tengah &amp; Duplikat</p>
                  <p className="text-xl font-display font-extrabold text-indigo-700 mt-1">
                    {(preview.totals.emptyMiddleRows + preview.totals.exactDuplicateRows).toLocaleString('id-ID')}
                  </p>
                  <p className="text-[10px] text-slate-500 mt-0.5">
                    Kosong: {preview.totals.emptyMiddleRows} &middot; Duplikat: {preview.totals.exactDuplicateRows}
                  </p>
                </div>

                <div
                  className={`rounded-2xl border p-3.5 col-span-2 sm:col-span-1 ${
                    (preview.totals.trailingEmptyRowsExcess || 0) > 0
                      ? 'bg-teal-50/70 border-teal-200'
                      : 'bg-white border-slate-200'
                  }`}
                >
                  <p className="text-[10px] font-bold uppercase tracking-wider text-teal-700">Kosong di Bawah (Trim)</p>
                  <p className="text-xl font-display font-extrabold text-teal-900 mt-1">
                    {(preview.totals.trailingEmptyRowsExcess || 0).toLocaleString('id-ID')}
                  </p>
                  <p className="text-[10px] text-teal-800 mt-0.5 truncate">
                    {(preview.totals.trailingEmptyRowsExcess || 0) > 0
                      ? `Hemat ±${(preview.totals.estimatedCellsFreed || 0).toLocaleString('id-ID')} sel · buffer 200`
                      : 'Grid bawah sudah ramping'}
                  </p>
                </div>
              </div>

              {/* Balance-Impacting Laporan Orphan Alert & Explicit Opt-In */}
              {preview.totals.laporanOrphanBalanceImpacting > 0 && (
                <div className="p-4 rounded-2xl bg-amber-50 border border-amber-300 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                    <div className="space-y-1 text-xs text-amber-950">
                      <p className="font-bold">
                        Perhatian: Ditemukan {preview.totals.laporanOrphanBalanceImpacting} Item Laporan Orphan Berdampak Saldo ({formatIDR(preview.totals.laporanOrphanBalanceImpactingNominal)})
                      </p>
                      <p className="text-amber-900 leading-relaxed">
                        Item ini berstatus <strong>APPROVED</strong> penuh (Manager &amp; Finance) namun UID Pengajuannya tidak ditemukan di tab Pengajuan.
                        Menghapus item ini akan mengubah perhitungan <strong>Total Laporan Disetujui / Saldo Operasional</strong>.
                        Secara bawaan item ini <strong>TIDAK</strong> akan dihapus kecuali Anda mencentang persetujuan khusus di bawah.
                      </p>
                    </div>
                  </div>

                  {preview.samples.laporanBalanceImpacting.length > 0 && (
                    <div className="bg-white rounded-xl border border-amber-200 overflow-x-auto max-h-44 overflow-y-auto">
                      <table className="w-full text-left border-collapse text-[11px]">
                        <thead className="sticky top-0 bg-amber-100/80 text-amber-900">
                          <tr>
                            <th className="px-2.5 py-1.5 font-bold">Baris</th>
                            <th className="px-2.5 py-1.5 font-bold">ItemUID</th>
                            <th className="px-2.5 py-1.5 font-bold">UID Pengajuan</th>
                            <th className="px-2.5 py-1.5 font-bold">Tanggal</th>
                            <th className="px-2.5 py-1.5 font-bold text-right">Nominal</th>
                            <th className="px-2.5 py-1.5 font-bold">Keterangan</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-amber-100">
                          {preview.samples.laporanBalanceImpacting.map((s) => (
                            <tr key={`${s.rowNumber}-${s.itemId}`}>
                              <td className="px-2.5 py-1.5 font-mono text-slate-600">#{s.rowNumber}</td>
                              <td className="px-2.5 py-1.5 font-mono font-semibold text-slate-800">{s.itemId}</td>
                              <td className="px-2.5 py-1.5 font-mono text-rose-700 font-semibold">{s.requestId}</td>
                              <td className="px-2.5 py-1.5 text-slate-600 whitespace-nowrap">{s.tanggal || '-'}</td>
                              <td className="px-2.5 py-1.5 text-right font-bold text-amber-900 whitespace-nowrap">
                                {formatIDR(s.nominal)}
                              </td>
                              <td className="px-2.5 py-1.5 text-slate-600 max-w-[200px] truncate">{s.keterangan || '-'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <label className="flex items-start gap-2.5 p-2.5 rounded-xl bg-white/90 border border-amber-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={options.includeBalanceImpactingLaporanOrphans}
                      onChange={(e) =>
                        handleToggleOption('includeBalanceImpactingLaporanOrphans', e.target.checked)
                      }
                      disabled={isScanning || isExecuting}
                      className="mt-0.5 rounded border-amber-400 text-rose-600 focus:ring-rose-500"
                    />
                    <span className="text-xs font-semibold text-amber-950">
                      Sertakan penghapusan {preview.totals.laporanOrphanBalanceImpacting} item Laporan orphan berdampak saldo ini (saya memahami saldo operasional akan ikut berubah).
                    </span>
                  </label>
                </div>
              )}

              {/* Partial Rows / Duplicate Info Warnings */}
              {preview.warnings.filter((w) => !w.includes('APPROVED ganda')).length > 0 && (
                <div className="p-3.5 rounded-2xl bg-sky-50 border border-sky-200 space-y-1.5 text-xs text-sky-900">
                  <div className="flex items-center gap-2 font-bold text-sky-900">
                    <ShieldCheck className="w-4 h-4 text-sky-600 shrink-0" />
                    <span>Catatan Pengaman &amp; Integritas Data</span>
                  </div>
                  <ul className="list-disc pl-5 space-y-1 text-[11px] text-sky-800">
                    {preview.warnings
                      .filter((w) => !w.includes('APPROVED ganda'))
                      .map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                  </ul>
                </div>
              )}

              {/* Cleanup Options Checkboxes */}
              <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2.5">
                <p className="text-xs font-bold text-slate-800">Cakupan Pembersihan yang Dipilih</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <label className="flex items-start gap-2.5 p-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={options.cleanLaporanOrphansSafe}
                      onChange={(e) => handleToggleOption('cleanLaporanOrphansSafe', e.target.checked)}
                      disabled={isScanning || isExecuting}
                      className="mt-0.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                    />
                    <div className="text-xs">
                      <span className="font-bold text-slate-800 block">
                        Hapus Laporan Orphan Aman ({preview.totals.laporanOrphanSafe})
                      </span>
                      <span className="text-[11px] text-slate-500">
                        UID Pengajuan tidak ada di tab Pengajuan &amp; tidak berdampak saldo.
                      </span>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={options.cleanItemReviewHistoryOrphans}
                      onChange={(e) => handleToggleOption('cleanItemReviewHistoryOrphans', e.target.checked)}
                      disabled={isScanning || isExecuting}
                      className="mt-0.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                    />
                    <div className="text-xs">
                      <span className="font-bold text-slate-800 block">
                        Hapus ItemReviewHistory Orphan ({preview.totals.itemReviewHistoryOrphans})
                      </span>
                      <span className="text-[11px] text-slate-500">
                        Riwayat review tanpa Pengajuan maupun item Laporan yang valid.
                      </span>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={options.cleanKategoriLaporanOrphans}
                      onChange={(e) => handleToggleOption('cleanKategoriLaporanOrphans', e.target.checked)}
                      disabled={isScanning || isExecuting}
                      className="mt-0.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                    />
                    <div className="text-xs">
                      <span className="font-bold text-slate-800 block">
                        Hapus KategoriLaporan Orphan ({preview.totals.kategoriLaporanOrphans})
                      </span>
                      <span className="text-[11px] text-slate-500">
                        Klasifikasi kategori yang ItemID-nya sudah tidak ada di tab Laporan.
                      </span>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={options.compactEmptyRows}
                      onChange={(e) => handleToggleOption('compactEmptyRows', e.target.checked)}
                      disabled={isScanning || isExecuting}
                      className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    <div className="text-xs">
                      <span className="font-bold text-slate-800 block">
                        Padatkan Baris Kosong di Tengah ({preview.totals.emptyMiddleRows.toLocaleString('id-ID')})
                      </span>
                      <span className="text-[11px] text-slate-500">
                        Hanya menghapus baris yang 100% kosong di semua kolom (lintas 6 tab operasional).
                      </span>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={options.cleanExactDuplicates}
                      onChange={(e) => handleToggleOption('cleanExactDuplicates', e.target.checked)}
                      disabled={isScanning || isExecuting}
                      className="mt-0.5 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
                    />
                    <div className="text-xs">
                      <span className="font-bold text-slate-800 block">
                        Bersihkan Baris Duplikat 100% Identik ({preview.totals.exactDuplicateRows.toLocaleString('id-ID')})
                      </span>
                      <span className="text-[11px] text-slate-500">
                        Menghapus salinan ganda yang ID utama dan seluruh isi kolomnya persis sama (mempertahankan 1 baris asli).
                      </span>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-2.5 rounded-xl border border-teal-200 bg-teal-50/40 hover:bg-teal-50/80 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={options.trimTrailingEmptyRows}
                      onChange={(e) => handleToggleOption('trimTrailingEmptyRows', e.target.checked)}
                      disabled={isScanning || isExecuting}
                      className="mt-0.5 rounded border-teal-400 text-teal-600 focus:ring-teal-500"
                    />
                    <div className="text-xs">
                      <span className="font-bold text-teal-950 block">
                        Pangkas Baris Kosong di Bawah ({(preview.totals.trailingEmptyRowsExcess || 0).toLocaleString('id-ID')})
                      </span>
                      <span className="text-[11px] text-teal-800">
                        Menghapus kerangka baris kosong berlebih di bawah data (sisakan 200 baris buffer aman/tab &middot; hemat &plusmn;
                        {(preview.totals.estimatedCellsFreed || 0).toLocaleString('id-ID')} sel).
                      </span>
                    </div>
                  </label>
                </div>
              </div>

              {/* Per-Tab Breakdown Table */}
              <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-800">Rincian Per-Tab Operasional</span>
                  <span className="text-[10px] font-semibold text-slate-500">
                    Header Baris 1 terlindungi &middot; Penghapusan baris atomik tanpa menimpa baris valid
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50/70 text-[10px] uppercase tracking-wider text-slate-500 border-b border-slate-200">
                        <th className="px-3.5 py-2 font-bold">Tab Sheet</th>
                        <th className="px-2 py-2 font-bold text-right">Data Valid</th>
                        <th className="px-2 py-2 font-bold text-right">Orphan</th>
                        <th className="px-2 py-2 font-bold text-right">Kosong Tengah</th>
                        <th className="px-2 py-2 font-bold text-right">Duplikat</th>
                        <th className="px-2 py-2 font-bold text-right">Parsial</th>
                        <th className="px-2 py-2 font-bold text-right">Kosong Bawah</th>
                        <th className="px-2 py-2 font-bold text-right">Dihapus</th>
                        <th className="px-3.5 py-2 font-bold text-right">Sisa Data</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {preview.tabs.map((tab) => {
                        const totalOrphanInTab = tab.orphanSafeRows + tab.orphanBalanceImpactingRows;
                        const trimExcess = tab.trailingEmptyRowsExcess || 0;
                        const trimPlanned = tab.trailingEmptyRowsToTrim || 0;
                        return (
                          <tr key={tab.key} className={!tab.exists ? 'opacity-50' : 'hover:bg-slate-50/80'}>
                            <td className="px-3.5 py-2 font-mono font-semibold text-slate-800">
                              {tab.tabTitle}
                              {!tab.exists && (
                                <span className="ml-1.5 text-[9px] font-sans text-slate-400">(tidak ada)</span>
                              )}
                            </td>
                            <td className="px-2 py-2 text-right text-slate-700 font-medium">
                              {tab.validDataRowsBefore.toLocaleString('id-ID')}
                            </td>
                            <td className="px-2 py-2 text-right">
                              <span
                                className={
                                  totalOrphanInTab > 0 ? 'font-bold text-rose-600' : 'text-slate-400'
                                }
                              >
                                {totalOrphanInTab.toLocaleString('id-ID')}
                              </span>
                            </td>
                            <td className="px-2 py-2 text-right">
                              <span
                                className={
                                  tab.emptyMiddleRows > 0 ? 'font-bold text-indigo-600' : 'text-slate-400'
                                }
                              >
                                {tab.emptyMiddleRows.toLocaleString('id-ID')}
                              </span>
                            </td>
                            <td className="px-2 py-2 text-right">
                              <span
                                className={
                                  tab.exactDuplicateRows > 0 ? 'font-bold text-amber-600' : 'text-slate-400'
                                }
                              >
                                {tab.exactDuplicateRows.toLocaleString('id-ID')}
                              </span>
                            </td>
                            <td className="px-2 py-2 text-right">
                              <span
                                className={
                                  tab.partialWarningRows > 0 ? 'font-bold text-sky-600' : 'text-slate-400'
                                }
                              >
                                {tab.partialWarningRows.toLocaleString('id-ID')}
                              </span>
                            </td>
                            <td className="px-2 py-2 text-right">
                              {trimExcess > 0 ? (
                                <span
                                  className={
                                    trimPlanned > 0
                                      ? 'inline-flex items-center px-2 py-0.5 rounded-md bg-teal-100 text-teal-800 font-bold text-[11px]'
                                      : 'font-semibold text-teal-600'
                                  }
                                  title={`Grid saat ini: ${(tab.gridRowCountBefore || 0).toLocaleString('id-ID')} baris × ${tab.gridColumnCount || 0} kolom`}
                                >
                                  {trimPlanned > 0 ? `-${trimPlanned.toLocaleString('id-ID')}` : trimExcess.toLocaleString('id-ID')}
                                </span>
                              ) : (
                                <span className="text-slate-400">0</span>
                              )}
                            </td>
                            <td className="px-2 py-2 text-right">
                              {tab.rowsToRemoveWithCurrentOptions > 0 ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-rose-100 text-rose-700 font-bold text-[11px]">
                                  -{tab.rowsToRemoveWithCurrentOptions.toLocaleString('id-ID')}
                                </span>
                              ) : (
                                <span className="text-slate-400">0</span>
                              )}
                            </td>
                            <td className="px-3.5 py-2 text-right font-semibold text-slate-800">
                              {tab.rowsRemainingAfter.toLocaleString('id-ID')}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Collapsible Row Samples */}
              {hasSamples && (
                <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowSamples((v) => !v)}
                    className="w-full px-4 py-2.5 flex items-center justify-between text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    <span>Lihat Sampel Baris Orphan &amp; Duplikat yang Terdeteksi (Maks. 25)</span>
                    {showSamples ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                  </button>
                  {showSamples && (
                    <div className="border-t border-slate-200 p-3 space-y-2.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button
                          type="button"
                          onClick={() => setActiveSampleTab('laporanSafe')}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
                            activeSampleTab === 'laporanSafe'
                              ? 'bg-rose-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                        >
                          Laporan Aman ({preview.samples.laporanSafe.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveSampleTab('history')}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
                            activeSampleTab === 'history'
                              ? 'bg-rose-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                        >
                          ItemReviewHistory ({preview.samples.itemReviewHistory.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveSampleTab('kategori')}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
                            activeSampleTab === 'kategori'
                              ? 'bg-rose-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                        >
                          KategoriLaporan ({preview.samples.kategoriLaporan.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveSampleTab('duplicates')}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
                            activeSampleTab === 'duplicates'
                              ? 'bg-amber-600 text-white'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                        >
                          Duplikat Identik ({preview.samples.exactDuplicates.length})
                        </button>
                      </div>

                      <div className="overflow-x-auto max-h-48 overflow-y-auto border border-slate-200 rounded-xl">
                        {activeSampleTab === 'laporanSafe' ? (
                          preview.samples.laporanSafe.length === 0 ? (
                            <p className="p-3 text-xs text-slate-500 text-center">Tidak ada sampel Laporan orphan aman.</p>
                          ) : (
                            <table className="w-full text-left border-collapse text-[11px]">
                              <thead className="sticky top-0 bg-slate-50 text-slate-600 border-b border-slate-200">
                                <tr>
                                  <th className="px-2.5 py-1.5 font-bold">Baris</th>
                                  <th className="px-2.5 py-1.5 font-bold">ItemUID</th>
                                  <th className="px-2.5 py-1.5 font-bold">UID Pengajuan</th>
                                  <th className="px-2.5 py-1.5 font-bold text-right">Nominal</th>
                                  <th className="px-2.5 py-1.5 font-bold">Status M/F</th>
                                  <th className="px-2.5 py-1.5 font-bold">Keterangan</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {preview.samples.laporanSafe.map((s) => (
                                  <tr key={`${s.rowNumber}-${s.itemId}`}>
                                    <td className="px-2.5 py-1.5 font-mono text-slate-500">#{s.rowNumber}</td>
                                    <td className="px-2.5 py-1.5 font-mono font-semibold text-slate-800">{s.itemId}</td>
                                    <td className="px-2.5 py-1.5 font-mono text-rose-700 font-semibold">{s.requestId}</td>
                                    <td className="px-2.5 py-1.5 text-right whitespace-nowrap">{formatIDR(s.nominal)}</td>
                                    <td className="px-2.5 py-1.5 text-slate-600 whitespace-nowrap">
                                      {s.statusManager}/{s.statusAdmin}
                                    </td>
                                    <td className="px-2.5 py-1.5 text-slate-600 max-w-[180px] truncate">{s.keterangan || '-'}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )
                        ) : (
                          (() => {
                            const rows =
                              activeSampleTab === 'history'
                                ? preview.samples.itemReviewHistory
                                : activeSampleTab === 'kategori'
                                ? preview.samples.kategoriLaporan
                                : preview.samples.exactDuplicates;
                            if (rows.length === 0) {
                              return (
                                <p className="p-3 text-xs text-slate-500 text-center">
                                  Tidak ada sampel pada kategori ini.
                                </p>
                              );
                            }
                            return (
                              <table className="w-full text-left border-collapse text-[11px]">
                                <thead className="sticky top-0 bg-slate-50 text-slate-600 border-b border-slate-200">
                                  <tr>
                                    <th className="px-2.5 py-1.5 font-bold">Baris</th>
                                    <th className="px-2.5 py-1.5 font-bold">ID Baris</th>
                                    <th className="px-2.5 py-1.5 font-bold">Referensi</th>
                                    <th className="px-2.5 py-1.5 font-bold">Ringkasan</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                  {rows.map((r) => (
                                    <tr key={`${r.tabTitle || activeSampleTab}-${r.rowNumber}-${r.primaryId}`}>
                                      <td className="px-2.5 py-1.5 font-mono text-slate-500 whitespace-nowrap">
                                        {r.tabTitle ? `${r.tabTitle} #${r.rowNumber}` : `#${r.rowNumber}`}
                                      </td>
                                      <td className="px-2.5 py-1.5 font-mono font-semibold text-slate-800">{r.primaryId}</td>
                                      <td className="px-2.5 py-1.5 font-mono text-rose-700 font-semibold">{r.refId}</td>
                                      <td className="px-2.5 py-1.5 text-slate-600">{r.summary}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            );
                          })()
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Clean State or Final Confirmation */}
              {!hasChangesToExecute ? (
                <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center gap-3 text-emerald-800 text-xs">
                  <Sparkles className="w-5 h-5 text-emerald-600 shrink-0" />
                  <div>
                    <p className="font-bold">Database Sudah Bersih &amp; Ramping!</p>
                    <p className="text-emerald-700 mt-0.5">
                      Tidak ditemukan orphan data, duplikat identik, baris kosong di tengah, maupun baris kosong berlebih di bawah sheet sesuai opsi yang dipilih.
                    </p>
                  </div>
                </div>
              ) : (
                <label className="flex items-start gap-2.5 p-3.5 rounded-2xl bg-rose-50/80 border border-rose-200 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={confirmChecked}
                    onChange={(e) => setConfirmChecked(e.target.checked)}
                    disabled={isScanning || isExecuting}
                    className="mt-0.5 rounded border-rose-400 text-rose-600 focus:ring-rose-500"
                  />
                  <span className="text-xs text-rose-950 leading-relaxed">
                    Saya telah memeriksa rincian di atas dan menyetujui{' '}
                    {preview.totals.totalRowsToRemove > 0 && (
                      <>
                        pembersihan <strong>{preview.totals.totalRowsToRemove.toLocaleString('id-ID')} baris data/tengah</strong>
                      </>
                    )}
                    {preview.totals.totalRowsToRemove > 0 && (preview.totals.trailingEmptyRowsToTrim || 0) > 0 && ' serta '}
                    {(preview.totals.trailingEmptyRowsToTrim || 0) > 0 && (
                      <>
                        pemangkasan{' '}
                        <strong>{(preview.totals.trailingEmptyRowsToTrim || 0).toLocaleString('id-ID')} baris kosong di bawah</strong>{' '}
                        (sisakan 200 baris buffer/tab, hemat &plusmn;{(preview.totals.estimatedCellsFreed || 0).toLocaleString('id-ID')} sel)
                      </>
                    )}{' '}
                    pada <strong>{preview.totals.tabsToModify} tab</strong> secara langsung di Google Sheets (estimasi{' '}
                    <strong>{preview.totals.estimatedWriteRequests} write API</strong> atomik tanpa menimpa baris valid).
                  </span>
                </label>
              )}
            </>
          ) : null}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-white border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="text-[11px] text-slate-500 font-medium">
            {executeResult
              ? 'Anda dapat menutup modal ini atau memindai ulang.'
              : preview
              ? [
                  `Baris data/tengah: ${preview.totals.totalRowsToRemove.toLocaleString('id-ID')}`,
                  (preview.totals.trailingEmptyRowsToTrim || 0) > 0
                    ? `Pangkas bawah: ${(preview.totals.trailingEmptyRowsToTrim || 0).toLocaleString('id-ID')} baris`
                    : null
                ]
                  .filter(Boolean)
                  .join(' · ')
              : 'Menunggu hasil pemindaian...'}
          </div>
          <div className="flex items-center gap-2">
            {executeResult ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setExecuteResult(null);
                    void runPreviewScan(options);
                  }}
                  className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Pindai Ulang
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
                >
                  Tutup
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isExecuting}
                  className="px-3.5 py-2 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  Batal
                </button>
                <button
                  type="button"
                  onClick={() => void handleExecute()}
                  disabled={
                    isScanning ||
                    isExecuting ||
                    !hasChangesToExecute ||
                    !confirmChecked
                  }
                  className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed shadow-sm"
                  id="btn-execute-orphan-cleanup"
                >
                  {isExecuting ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Membersihkan Secara Atomik...</span>
                    </>
                  ) : (
                    <>
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Eksekusi Pembersihan</span>
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
};
