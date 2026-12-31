/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  X,
  Database,
  Landmark,
  Activity,
  History,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  RefreshCw,
  ExternalLink,
  ShieldCheck,
  ArrowRight,
  Info,
  Calendar,
  CalendarClock,
  Shield
} from 'lucide-react';
import type {
  ArchiveCategoryType,
  ArchivePreviewResult,
  ArchiveRollupSummary,
  ArchiveScheduleMode
} from '../types';
import {
  executeArchive,
  fetchArchiveSummary,
  previewArchive
} from '../lib/archiveClient';

interface AdminArchiveModalProps {
  isOpen: boolean;
  onClose: () => void;
  spreadsheetId?: string | null;
  initialSummary?: ArchiveRollupSummary | null;
  formatIDR: (num: any) => string;
  onArchiveCompleted?: (updatedSummary: ArchiveRollupSummary) => void;
}

type ModalTab = 'NON_FINANCIAL' | 'FINANCIAL' | 'HISTORY';

function getDefaultAnnualTargetYear(): number {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1; // 1..12
  // In January, closing usually targets the year that just ended; in Feb-Dec, defaults to current year
  return m === 1 ? y - 1 : y;
}

export const AdminArchiveModal: React.FC<AdminArchiveModalProps> = ({
  isOpen,
  onClose,
  spreadsheetId,
  initialSummary = null,
  formatIDR,
  onArchiveCompleted
}) => {
  const currentYear = useMemo(() => new Date().getFullYear(), []);
  const yearOptions = useMemo(() => {
    const start = Math.max(2024, currentYear - 4);
    const list: number[] = [];
    for (let y = currentYear; y >= start; y--) list.push(y);
    return list;
  }, [currentYear]);

  const [activeTab, setActiveTab] = useState<ModalTab>('NON_FINANCIAL');
  const [scheduleMode, setScheduleMode] = useState<ArchiveScheduleMode>('BIMONTHLY');
  const [targetYear, setTargetYear] = useState<number>(() => getDefaultAnnualTargetYear());

  const [summary, setSummary] = useState<ArchiveRollupSummary | null>(initialSummary);
  const [isLoadingSummary, setIsLoadingSummary] = useState(false);

  const [previewByKey, setPreviewByKey] = useState<Record<string, ArchivePreviewResult>>({});
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setConfirmChecked(false);
    let cancelled = false;
    setIsLoadingSummary(true);
    fetchArchiveSummary(spreadsheetId || undefined, true)
      .then(res => {
        if (!cancelled && res) setSummary(res);
      })
      .finally(() => {
        if (!cancelled) setIsLoadingSummary(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, spreadsheetId]);

  if (!isOpen) return null;

  const currentType: ArchiveCategoryType | null =
    activeTab === 'NON_FINANCIAL' || activeTab === 'FINANCIAL' ? activeTab : null;
  const previewKey = currentType
    ? `${currentType}:${scheduleMode}:${scheduleMode === 'ANNUAL' ? targetYear : '60'}`
    : '';
  const currentPreview = previewKey ? previewByKey[previewKey] || null : null;

  const handleChangeMode = (nextMode: ArchiveScheduleMode) => {
    setScheduleMode(nextMode);
    setConfirmChecked(false);
    setErrorMsg(null);
    setSuccessMsg(null);
  };

  const handleChangeTargetYear = (nextYear: number) => {
    setTargetYear(nextYear);
    setConfirmChecked(false);
    setErrorMsg(null);
    setSuccessMsg(null);
  };

  const handleRunPreview = async (type: ArchiveCategoryType) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setConfirmChecked(false);
    setIsPreviewing(true);
    try {
      const result = await previewArchive(type, spreadsheetId || undefined, 60, {
        mode: scheduleMode,
        targetYear: scheduleMode === 'ANNUAL' ? targetYear : undefined
      });
      const key = `${type}:${scheduleMode}:${scheduleMode === 'ANNUAL' ? targetYear : '60'}`;
      setPreviewByKey(prev => ({ ...prev, [key]: result }));
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal membuat pratinjau pengarsipan.');
    } finally {
      setIsPreviewing(false);
    }
  };

  const handleExecuteArchive = async (type: ArchiveCategoryType) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsExecuting(true);
    try {
      const result = await executeArchive(type, spreadsheetId || undefined, 60, {
        mode: scheduleMode,
        targetYear: scheduleMode === 'ANNUAL' ? targetYear : undefined
      });
      setSummary(result.summary);
      setPreviewByKey(prev => {
        const next = { ...prev };
        Object.keys(next).forEach(k => {
          if (k.startsWith(`${type}:`)) delete next[k];
        });
        return next;
      });
      setConfirmChecked(false);
      const label = type === 'FINANCIAL' ? 'Finansial (Tutup Buku)' : 'Non-Finansial';
      const modeLabel =
        scheduleMode === 'ANNUAL' ? `Tahunan ${targetYear}` : '2 Bulanan (>60 Hari)';
      const fileNames =
        result.batches && result.batches.length > 0
          ? result.batches.map(b => b.archiveFileName).join(', ')
          : result.batch.archiveFileName;
      setSuccessMsg(
        `Pengarsipan ${label} mode ${modeLabel} berhasil diselesaikan (${fileNames}). Data aktif telah dipadatkan dan ringkasan kumulatif diperbarui.`
      );
      if (onArchiveCompleted) {
        onArchiveCompleted(result.summary);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal mengeksekusi pengarsipan database.');
    } finally {
      setIsExecuting(false);
    }
  };

  const canExecuteCurrent =
    Boolean(currentPreview) &&
    currentPreview!.totalRowsToArchive > 0 &&
    (currentType !== 'FINANCIAL' ||
      (Boolean(currentPreview!.zeroDiffVerified) && (currentPreview!.rowCounts.pengajuan || 0) > 0)) &&
    confirmChecked &&
    !isExecuting &&
    !isPreviewing;

  const renderModeSelector = (accent: 'indigo' | 'emerald') => {
    const activeBorder =
      accent === 'emerald'
        ? 'border-emerald-500 bg-emerald-50/70 text-emerald-950 ring-1 ring-emerald-500/30'
        : 'border-indigo-500 bg-indigo-50/70 text-indigo-950 ring-1 ring-indigo-500/30';
    const activeIcon = accent === 'emerald' ? 'text-emerald-600' : 'text-indigo-600';

    return (
      <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/90 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
            Pilih Jenis Pengarsipan
          </span>
          <span className="text-[10px] text-slate-500">
            File arsip selalu dipisahkan otomatis per <strong>tahun data</strong>
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <button
            type="button"
            disabled={isPreviewing || isExecuting}
            onClick={() => handleChangeMode('BIMONTHLY')}
            className={`text-left p-3 rounded-xl border transition-all cursor-pointer disabled:opacity-50 ${
              scheduleMode === 'BIMONTHLY'
                ? activeBorder
                : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
            }`}
          >
            <div className="flex items-center gap-2">
              <CalendarClock
                className={`w-4 h-4 shrink-0 ${
                  scheduleMode === 'BIMONTHLY' ? activeIcon : 'text-slate-400'
                }`}
              />
              <span className="text-xs font-bold">Pengarsipan 2 Bulanan (&gt;60 Hari)</span>
            </div>
            <p className="text-[11px] opacity-80 mt-1 leading-snug">
              Arsipkan data berusia &gt;60 hari secara berkala agar database aktif tetap ramping sepanjang tahun.
            </p>
          </button>

          <button
            type="button"
            disabled={isPreviewing || isExecuting}
            onClick={() => handleChangeMode('ANNUAL')}
            className={`text-left p-3 rounded-xl border transition-all cursor-pointer disabled:opacity-50 ${
              scheduleMode === 'ANNUAL'
                ? activeBorder
                : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
            }`}
          >
            <div className="flex items-center gap-2">
              <Calendar
                className={`w-4 h-4 shrink-0 ${
                  scheduleMode === 'ANNUAL' ? activeIcon : 'text-slate-400'
                }`}
              />
              <span className="text-xs font-bold">Pengarsipan Tahunan (Tutup Buku 31 Des)</span>
            </div>
            <p className="text-[11px] opacity-80 mt-1 leading-snug">
              Arsipkan seluruh data tahun terpilih (01 Jan – 31 Des) agar tahun baru mulai bersih dengan data aktif &amp; Carry-Forward.
            </p>
          </button>
        </div>

        {scheduleMode === 'ANNUAL' && (
          <div className="flex items-center justify-between gap-3 flex-wrap pt-2 border-t border-slate-200/80">
            <div className="text-xs text-slate-700">
              <span className="font-semibold">Periode Tutup Buku Tahunan:</span>{' '}
              <span className="font-mono text-slate-900 font-bold">
                01 Jan {targetYear} s.d. 31 Des {targetYear}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <label
                htmlFor="archive-target-year"
                className="text-[11px] font-bold text-slate-600 uppercase tracking-wide"
              >
                Tahun Buku:
              </label>
              <select
                id="archive-target-year"
                value={targetYear}
                disabled={isPreviewing || isExecuting}
                onChange={e => handleChangeTargetYear(Number(e.target.value))}
                className="px-3 py-1.5 text-xs font-bold font-mono bg-white border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
              >
                {yearOptions.map(y => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderTargetFilesBox = (preview: ArchivePreviewResult, accent: 'indigo' | 'emerald') => {
    const files = preview.targetFiles && preview.targetFiles.length > 0 ? preview.targetFiles : null;
    const textAccent = accent === 'emerald' ? 'text-emerald-700' : 'text-indigo-700';

    return (
      <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 text-xs text-slate-700 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className="text-slate-500">
              {preview.mode === 'ANNUAL' ? 'Periode Tutup Buku:' : 'Batas Tanggal Cut-off:'}
            </span>{' '}
            <strong className="font-mono text-slate-900">
              {preview.mode === 'ANNUAL' && preview.targetYear
                ? `${preview.targetYear}-01-01 s.d. ${preview.cutoffDate}`
                : preview.cutoffDate}
            </strong>
          </div>
          <div>
            <span className="text-slate-500">File Arsip Tujuan:</span>{' '}
            <strong className={`font-mono ${textAccent}`}>{preview.targetFileName}</strong>
          </div>
        </div>

        {files && files.length > 0 && (
          <div className="pt-2 border-t border-slate-200/80 space-y-1.5">
            {files.map(tf => (
              <div
                key={tf.year}
                className="flex items-center justify-between gap-2 flex-wrap bg-white px-3 py-1.5 rounded-xl border border-slate-200/80"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-mono">
                    {tf.year}
                  </span>
                  <span className={`font-mono font-bold text-[11px] truncate ${textAccent}`}>
                    {tf.fileName}
                  </span>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                      tf.existingArchiveSpreadsheetId
                        ? 'bg-sky-100 text-sky-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {tf.existingArchiveSpreadsheetId ? 'Update File Arsip' : 'Buat File Baru'}
                  </span>
                </div>
                <span className="text-[11px] font-semibold text-slate-600 tabular-nums">
                  {tf.totalRows.toLocaleString('id-ID')} baris
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  return createPortal(
    <div className="fixed inset-0 z-[100] bg-slate-900/65 backdrop-blur-sm flex items-center justify-center p-2.5 sm:p-4 animate-in fade-in duration-150">
      <div className="bg-white rounded-3xl w-full max-w-4xl max-h-[92vh] shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
        {/* Header */}
        <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white px-5 py-4 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/25 border border-indigo-400/30 flex items-center justify-center shrink-0">
              <Archive className="w-5 h-5 text-indigo-200" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm sm:text-base font-display font-bold text-white truncate">
                  Manajemen Arsip Database
                </h3>
                <span className="text-[9px] font-bold bg-amber-400/20 text-amber-200 px-2 py-0.5 rounded-md border border-amber-300/30 uppercase tracking-wider">
                  Khusus Administrator
                </span>
              </div>
              <p className="text-[11px] text-slate-300 mt-0.5">
                Mode 2 Bulanan (&gt;60 hari) &amp; Tahunan (Tutup Buku 31 Des) · File arsip otomatis terpisah per tahun transaksi
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isExecuting}
            className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors cursor-pointer shrink-0 disabled:opacity-40"
            title="Tutup"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="bg-slate-50 border-b border-slate-200 px-4 sm:px-5 pt-3 flex items-center gap-2 overflow-x-auto shrink-0">
          <button
            type="button"
            onClick={() => {
              setActiveTab('NON_FINANCIAL');
              setErrorMsg(null);
              setSuccessMsg(null);
              setConfirmChecked(false);
            }}
            className={`px-3.5 py-2.5 text-xs font-bold rounded-t-xl border-b-2 flex items-center gap-2 transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'NON_FINANCIAL'
                ? 'border-indigo-600 text-indigo-700 bg-white'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Activity className="w-4 h-4" />
            <span>Arsip Non-Finansial</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveTab('FINANCIAL');
              setErrorMsg(null);
              setSuccessMsg(null);
              setConfirmChecked(false);
            }}
            className={`px-3.5 py-2.5 text-xs font-bold rounded-t-xl border-b-2 flex items-center gap-2 transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'FINANCIAL'
                ? 'border-emerald-600 text-emerald-700 bg-white'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Landmark className="w-4 h-4" />
            <span>Arsip Finansial / Tutup Buku</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveTab('HISTORY');
              setErrorMsg(null);
              setSuccessMsg(null);
            }}
            className={`px-3.5 py-2.5 text-xs font-bold rounded-t-xl border-b-2 flex items-center gap-2 transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'HISTORY'
                ? 'border-slate-800 text-slate-900 bg-white'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <History className="w-4 h-4" />
            <span>Riwayat Batch Arsip</span>
            {summary && summary.batches.length > 0 && (
              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-extrabold bg-slate-200 text-slate-700">
                {summary.batches.length}
              </span>
            )}
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-5 overflow-y-auto space-y-4 flex-1">
          {errorMsg && (
            <div className="p-3.5 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="font-medium leading-relaxed">{errorMsg}</div>
            </div>
          )}

          {successMsg && (
            <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <div className="font-medium leading-relaxed">{successMsg}</div>
            </div>
          )}

          {/* TAB 1: NON-FINANCIAL */}
          {activeTab === 'NON_FINANCIAL' && (
            <div className="space-y-4">
              {renderModeSelector('indigo')}

              <div className="p-4 rounded-2xl bg-indigo-50/70 border border-indigo-200/80 space-y-2">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="flex-1 min-w-[240px]">
                    <h4 className="text-xs font-display font-bold text-indigo-950 uppercase tracking-wide flex items-center gap-1.5">
                      <Database className="w-4 h-4 text-indigo-600" />
                      {scheduleMode === 'ANNUAL'
                        ? `Kriteria Arsip Non-Finansial Tahunan (${targetYear})`
                        : 'Kriteria Arsip Non-Finansial 2 Bulanan (>60 Hari)'}
                    </h4>
                    <p className="text-xs text-slate-700 mt-1 leading-relaxed">
                      {scheduleMode === 'ANNUAL' ? (
                        <>
                          Memindahkan seluruh baris <span className="font-semibold">Activity</span> dan{' '}
                          <span className="font-semibold">ResetDeviceLog</span> sepanjang tahun{' '}
                          <strong>{targetYear}</strong> ke file arsip{' '}
                          <strong className="font-mono">DIOMS_ARSIP_NON_FINANSIAL_{targetYear}</strong>.
                        </>
                      ) : (
                        <>
                          Memindahkan baris <span className="font-semibold">Activity</span> dan{' '}
                          <span className="font-semibold">ResetDeviceLog</span> yang berusia{' '}
                          <strong>lebih dari 60 hari</strong> ke file arsip tahunan sesuai tahun tanggal kegiatan.
                        </>
                      )}{' '}
                      <strong>Activity yang terkait dengan Laporan UID Aktif</strong> (berdasarkan tanggal laporan &amp;
                      plat BBM) <strong>otomatis dipertahankan</strong> agar review Manager &amp; Finance tidak terkendala.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRunPreview('NON_FINANCIAL')}
                    disabled={isPreviewing || isExecuting}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-sm transition-all cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    {isPreviewing ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Memindai Data...</span>
                      </>
                    ) : (
                      <>
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>
                          {scheduleMode === 'ANNUAL'
                            ? `Pratinjau Data Tahun ${targetYear}`
                            : 'Pratinjau Data (>60 Hari)'}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {currentPreview && (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="p-3.5 rounded-2xl border border-slate-200 bg-white">
                      <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        Tab Activity {currentPreview.mode === 'ANNUAL' ? `(${currentPreview.targetYear})` : '(>60 Hari)'}
                      </span>
                      <div className="text-xl font-display font-bold text-indigo-700 mt-1">
                        {(currentPreview.rowCounts.activity || 0).toLocaleString('id-ID')}{' '}
                        <span className="text-xs font-normal text-slate-400">baris diarsipkan</span>
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        Tetap aktif: {(currentPreview.remainingRowCounts.activity || 0).toLocaleString('id-ID')} baris
                      </p>
                      {(currentPreview.protectedActivityCount || 0) > 0 && (
                        <div className="mt-2 inline-flex items-center gap-1.5 text-[10px] font-bold text-sky-800 bg-sky-50 border border-sky-200 px-2.5 py-1 rounded-lg">
                          <Shield className="w-3 h-3 text-sky-600 shrink-0" />
                          <span>
                            {(currentPreview.protectedActivityCount || 0).toLocaleString('id-ID')} baris dilindungi (terkait UID Aktif)
                          </span>
                        </div>
                      )}
                    </div>
                    <div className="p-3.5 rounded-2xl border border-slate-200 bg-white">
                      <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        ResetDeviceLog {currentPreview.mode === 'ANNUAL' ? `(${currentPreview.targetYear})` : '(>60 Hari)'}
                      </span>
                      <div className="text-xl font-display font-bold text-indigo-700 mt-1">
                        {(currentPreview.rowCounts.resetDeviceLog || 0).toLocaleString('id-ID')}{' '}
                        <span className="text-xs font-normal text-slate-400">baris diarsipkan</span>
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        Tetap aktif: {(currentPreview.remainingRowCounts.resetDeviceLog || 0).toLocaleString('id-ID')} baris
                      </p>
                    </div>
                  </div>

                  {renderTargetFilesBox(currentPreview, 'indigo')}

                  {currentPreview.warnings && currentPreview.warnings.length > 0 && (
                    <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-800 text-xs space-y-1.5">
                      {currentPreview.warnings.map((w, i) => (
                        <div key={i} className="flex items-start gap-2">
                          <Info className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          <span>{w}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {currentPreview.totalRowsToArchive > 0 && (
                    <div className="p-4 rounded-2xl border border-indigo-200 bg-white space-y-3">
                      <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={confirmChecked}
                          onChange={e => setConfirmChecked(e.target.checked)}
                          className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <span>
                          Saya konfirmasi pemindahan{' '}
                          <strong>{currentPreview.totalRowsToArchive.toLocaleString('id-ID')}</strong> baris Non-Finansial (
                          {currentPreview.mode === 'ANNUAL'
                            ? `Tahunan ${currentPreview.targetYear}`
                            : '2 Bulanan >60 hari'}
                          ) ke arsip <strong>{currentPreview.targetFileName}</strong>. Activity terkait UID aktif tetap
                          dipertahankan dan data arsip tetap dapat dilihat (View Only) melalui Activity Log.
                        </span>
                      </label>

                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => handleExecuteArchive('NON_FINANCIAL')}
                          disabled={!canExecuteCurrent}
                          className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-md transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {isExecuting ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" />
                              <span>Menyalin, Memverifikasi &amp; Memadatkan...</span>
                            </>
                          ) : (
                            <>
                              <Archive className="w-4 h-4" />
                              <span>
                                {currentPreview.mode === 'ANNUAL'
                                  ? `Eksekusi Arsip Tahunan ${currentPreview.targetYear}`
                                  : 'Eksekusi Arsip Non-Finansial'}
                              </span>
                              <ArrowRight className="w-3.5 h-3.5" />
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* TAB 2: FINANCIAL */}
          {activeTab === 'FINANCIAL' && (
            <div className="space-y-4">
              {renderModeSelector('emerald')}

              <div className="p-4 rounded-2xl bg-emerald-50/70 border border-emerald-200/80 space-y-2">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="flex-1 min-w-[240px]">
                    <h4 className="text-xs font-display font-bold text-emerald-950 uppercase tracking-wide flex items-center gap-1.5">
                      <Landmark className="w-4 h-4 text-emerald-600" />
                      {scheduleMode === 'ANNUAL'
                        ? `Kriteria Tutup Buku Finansial Tahunan (${targetYear})`
                        : 'Kriteria Arsip Finansial 2 Bulanan (>60 Hari)'}
                    </h4>
                    <p className="text-xs text-slate-700 mt-1 leading-relaxed">
                      {scheduleMode === 'ANNUAL' ? (
                        <>
                          Memindahkan seluruh UID berstatus <strong>CLOSED</strong> atau <strong>CANCELLED</strong> pada tahun{' '}
                          <strong>{targetYear}</strong> beserta rincian (<span className="font-semibold">Pengajuan</span>,{' '}
                          <span className="font-semibold">Laporan</span>, <span className="font-semibold">ItemReviewHistory</span>,{' '}
                          <span className="font-semibold">KategoriLaporan</span>) ke{' '}
                          <strong className="font-mono">DIOMS_ARSIP_FINANSIAL_{targetYear}</strong>.
                        </>
                      ) : (
                        <>
                          Memindahkan UID berstatus <strong>CLOSED</strong> atau <strong>CANCELLED</strong> yang berusia{' '}
                          <strong>lebih dari 60 hari</strong> beserta seluruh rinciannya ke file arsip tahunan sesuai tahun transaksi.
                        </>
                      )}{' '}
                      Seluruh Carry-Forward (<code>ADJ-CF-*</code>) <strong>dikonsolidasi otomatis menjadi 1 baris per user</strong>{' '}
                      di awal sheet dengan <strong>Verifikasi Zero-Diff (Selisih = Rp 0)</strong>.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRunPreview('FINANCIAL')}
                    disabled={isPreviewing || isExecuting}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-sm transition-all cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    {isPreviewing ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Memindai &amp; Verifikasi Saldo...</span>
                      </>
                    ) : (
                      <>
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>
                          {scheduleMode === 'ANNUAL'
                            ? `Pratinjau & Verifikasi Tahun ${targetYear}`
                            : 'Pratinjau & Verifikasi Saldo (>60 Hari)'}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {currentPreview && (
                <div className="space-y-4">
                  {/* Zero-Diff Verification Banner */}
                  <div
                    className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 flex-wrap ${
                      currentPreview.zeroDiffVerified
                        ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                        : 'bg-rose-50 border-rose-300 text-rose-900'
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      {currentPreview.zeroDiffVerified ? (
                        <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0" />
                      ) : (
                        <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0" />
                      )}
                      <div>
                        <div className="text-xs font-bold">
                          {currentPreview.zeroDiffVerified
                            ? 'VERIFIKASI ZERO-DIFF LOLOS — Selisih Saldo Per-User, Global & Roll-up = Rp 0'
                            : 'VERIFIKASI ZERO-DIFF GAGAL — Eksekusi Diblokir Otomatis'}
                        </div>
                        <div className="text-[11px] opacity-85 mt-0.5">
                          Selisih Global Sebelum: <strong>{formatIDR(currentPreview.globalSelisihBefore || 0)}</strong>{' '}
                          &rarr; Sesudah: <strong>{formatIDR(currentPreview.globalSelisihAfter || 0)}</strong>
                        </div>
                      </div>
                    </div>
                    <span
                      className={`text-[10px] font-extrabold px-2.5 py-1 rounded-full uppercase ${
                        currentPreview.zeroDiffVerified
                          ? 'bg-emerald-200/80 text-emerald-900'
                          : 'bg-rose-200/80 text-rose-900'
                      }`}
                    >
                      {currentPreview.zeroDiffVerified ? 'Aman Dieksekusi' : 'Diblokir'}
                    </span>
                  </div>

                  {/* Row counts grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="p-3 rounded-2xl border border-slate-200 bg-white">
                      <span className="text-[10px] font-bold text-slate-400 uppercase">Pengajuan (UID)</span>
                      <div className="text-lg font-display font-bold text-slate-900 mt-1">
                        {(currentPreview.rowCounts.pengajuan || 0).toLocaleString('id-ID')}
                      </div>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        {currentPreview.archivedClosedCount || 0} CLOSED · {currentPreview.archivedCancelledCount || 0} CANCELLED
                      </p>
                    </div>
                    <div className="p-3 rounded-2xl border border-slate-200 bg-white">
                      <span className="text-[10px] font-bold text-slate-400 uppercase">Item Laporan</span>
                      <div className="text-lg font-display font-bold text-slate-900 mt-1">
                        {(currentPreview.rowCounts.laporan || 0).toLocaleString('id-ID')}
                      </div>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        Sisa aktif: {(currentPreview.remainingRowCounts.laporan || 0).toLocaleString('id-ID')}
                      </p>
                    </div>
                    <div className="p-3 rounded-2xl border border-slate-200 bg-white">
                      <span className="text-[10px] font-bold text-slate-400 uppercase">ItemReviewHistory</span>
                      <div className="text-lg font-display font-bold text-slate-900 mt-1">
                        {(currentPreview.rowCounts.itemReviewHistory || 0).toLocaleString('id-ID')}
                      </div>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        Sisa aktif: {(currentPreview.remainingRowCounts.itemReviewHistory || 0).toLocaleString('id-ID')}
                      </p>
                    </div>
                    <div className="p-3 rounded-2xl border border-slate-200 bg-white">
                      <span className="text-[10px] font-bold text-slate-400 uppercase">KategoriLaporan</span>
                      <div className="text-lg font-display font-bold text-slate-900 mt-1">
                        {(currentPreview.rowCounts.kategoriLaporan || 0).toLocaleString('id-ID')}
                      </div>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        Sisa aktif: {(currentPreview.remainingRowCounts.kategoriLaporan || 0).toLocaleString('id-ID')}
                      </p>
                    </div>
                  </div>

                  {renderTargetFilesBox(currentPreview, 'emerald')}

                  {/* Opsi B Roll-up & Consolidated Carry-Forward financial numbers */}
                  <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-2.5">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                        Ringkasan Akumulasi Arsip &amp; Konsolidasi Carry-Forward
                      </span>
                      {(currentPreview.existingCarryForwardRowCount || 0) > 0 && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">
                          {currentPreview.existingCarryForwardRowCount} baris ADJ-CF-* lama digabung &rarr;{' '}
                          {currentPreview.consolidatedCarryForwardCount || 0} baris tunggal/akun
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-200/80">
                      <div>
                        <span className="text-[10px] text-slate-500 block">Transfer Diarsipkan</span>
                        <span className="text-sm font-bold text-slate-900">
                          {formatIDR(currentPreview.archivedTotalTransferred || 0)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500 block">Closing Terverifikasi Diarsipkan</span>
                        <span className="text-sm font-bold text-emerald-700">
                          {formatIDR(currentPreview.archivedTotalClosed || 0)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500 block">
                          Carry-Forward Aktif ({currentPreview.consolidatedCarryForwardCount ?? currentPreview.carryForwardItems?.length ?? 0} Akun)
                        </span>
                        <span className="text-sm font-bold text-amber-700">
                          {formatIDR(
                            currentPreview.consolidatedCarryForwardTotal ?? currentPreview.carryForwardTotal ?? 0
                          )}
                        </span>
                        <span className="text-[10px] text-slate-500 block">
                          Delta batch ini: {formatIDR(currentPreview.carryForwardTotal || 0)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Carry-Forward breakdown table */}
                  {currentPreview.carryForwardItems && currentPreview.carryForwardItems.length > 0 && (
                    <div className="rounded-2xl border border-slate-200 overflow-hidden">
                      <div className="bg-slate-100/80 px-3.5 py-2 text-[11px] font-bold text-slate-700 flex items-center justify-between flex-wrap gap-2">
                        <span>Rincian Konsolidasi Carry-Forward Saldo (Maks. 1 Baris ADJ-CF-* per User)</span>
                        <span className="text-slate-500 font-normal">
                          {currentPreview.consolidatedCarryForwardCount ?? currentPreview.carryForwardItems.length} baris aktif di awal periode
                        </span>
                      </div>
                      <div className="max-h-48 overflow-y-auto">
                        <table className="w-full text-xs">
                          <thead className="bg-slate-50 text-[10px] text-slate-500 uppercase sticky top-0">
                            <tr>
                              <th className="text-left px-3 py-2">Email User</th>
                              <th className="text-right px-3 py-2">CF Lama</th>
                              <th className="text-right px-3 py-2">Transfer Arsip</th>
                              <th className="text-right px-3 py-2">Laporan Arsip</th>
                              <th className="text-right px-3 py-2">Delta Batch</th>
                              <th className="text-right px-3 py-2">CF Baru (1 Baris)</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {currentPreview.carryForwardItems.map(item => {
                              const finalCf = item.consolidatedBalance ?? item.deltaBalance;
                              const isSettled = Math.abs(finalCf) <= 0.01;
                              return (
                                <tr key={item.userEmail} className="hover:bg-slate-50/70">
                                  <td className="px-3 py-1.5 font-medium text-slate-800">{item.userEmail}</td>
                                  <td className="px-3 py-1.5 text-right tabular-nums text-slate-500">
                                    {formatIDR(item.previousCarryForward || 0)}
                                  </td>
                                  <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">
                                    {formatIDR(item.archivedTransferred)}
                                  </td>
                                  <td className="px-3 py-1.5 text-right tabular-nums text-emerald-700">
                                    {formatIDR(item.archivedApprovedUsage)}
                                  </td>
                                  <td className="px-3 py-1.5 text-right tabular-nums text-slate-700">
                                    {formatIDR(item.deltaBalance)}
                                  </td>
                                  <td className="px-3 py-1.5 text-right tabular-nums font-bold">
                                    {isSettled ? (
                                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                                        Rp 0 (Impas)
                                      </span>
                                    ) : (
                                      <span className="text-amber-700">{formatIDR(finalCf)}</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {currentPreview.warnings && currentPreview.warnings.length > 0 && (
                    <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-800 text-xs space-y-1.5">
                      {currentPreview.warnings.map((w, i) => (
                        <div key={i} className="flex items-start gap-2">
                          <Info className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          <span>{w}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {(currentPreview.rowCounts.pengajuan || 0) > 0 && currentPreview.zeroDiffVerified && (
                    <div className="p-4 rounded-2xl border border-emerald-200 bg-white space-y-3">
                      <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={confirmChecked}
                          onChange={e => setConfirmChecked(e.target.checked)}
                          className="mt-0.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                        />
                        <span>
                          Saya telah memeriksa hasil Verifikasi Zero-Diff (Selisih = Rp 0) dan menyetujui pengarsipan{' '}
                          <strong>{(currentPreview.rowCounts.pengajuan || 0).toLocaleString('id-ID')} UID</strong> (
                          {currentPreview.mode === 'ANNUAL'
                            ? `Tutup Buku Tahunan ${currentPreview.targetYear}`
                            : '2 Bulanan >60 hari'}
                          ) beserta konsolidasi Carry-Forward tunggal ke <strong>{currentPreview.targetFileName}</strong>.
                        </span>
                      </label>

                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => handleExecuteArchive('FINANCIAL')}
                          disabled={!canExecuteCurrent}
                          className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-md transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {isExecuting ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" />
                              <span>Menyalin, Memverifikasi &amp; Tutup Buku...</span>
                            </>
                          ) : (
                            <>
                              <Landmark className="w-4 h-4" />
                              <span>
                                {currentPreview.mode === 'ANNUAL'
                                  ? `Eksekusi Tutup Buku Tahunan ${currentPreview.targetYear}`
                                  : 'Eksekusi Arsip Finansial'}
                              </span>
                              <ArrowRight className="w-3.5 h-3.5" />
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: HISTORY */}
          {activeTab === 'HISTORY' && (
            <div className="space-y-4">
              {summary && summary.financialBatchCount > 0 && (
                <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-2">
                  <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                    Total Akumulasi Arsip Finansial Tersimpan (Opsi B Roll-up)
                  </p>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
                    <div>
                      <span className="text-[10px] text-slate-500 block">UID Diarsipkan</span>
                      <span className="text-sm font-bold text-slate-900">
                        {(summary.archivedClosedCount + summary.archivedCancelledCount).toLocaleString('id-ID')} UID
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-500 block">Transfer Arsip</span>
                      <span className="text-sm font-bold text-slate-900">
                        {formatIDR(summary.archivedTotalTransferred)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-500 block">Closing Arsip</span>
                      <span className="text-sm font-bold text-emerald-700">
                        {formatIDR(summary.archivedTotalClosed)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-500 block">Total Carry-Forward Aktif</span>
                      <span className="text-sm font-bold text-amber-700">
                        {formatIDR(summary.totalCarryForwardAmount)}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {isLoadingSummary ? (
                <div className="py-10 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-indigo-600" />
                  <span>Memuat riwayat batch arsip...</span>
                </div>
              ) : !summary || summary.batches.length === 0 ? (
                <div className="py-12 text-center border border-dashed border-slate-200 rounded-2xl text-xs text-slate-500">
                  Belum ada proses pengarsipan yang pernah dijalankan pada database ini.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {summary.batches.map(batch => {
                    const totalRows =
                      (batch.rowCounts.pengajuan || 0) +
                      (batch.rowCounts.laporan || 0) +
                      (batch.rowCounts.itemReviewHistory || 0) +
                      (batch.rowCounts.kategoriLaporan || 0) +
                      (batch.rowCounts.activity || 0) +
                      (batch.rowCounts.resetDeviceLog || 0);
                    const isAnnualBatch = batch.minAgeDays === 0 || (batch.notes || '').includes('[TAHUNAN');
                    return (
                      <div
                        key={batch.archiveId}
                        className="p-3.5 rounded-2xl border border-slate-200 bg-white flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span
                              className={`text-[10px] font-extrabold px-2 py-0.5 rounded-md uppercase ${
                                batch.type === 'FINANCIAL'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : 'bg-indigo-100 text-indigo-800'
                              }`}
                            >
                              {batch.type === 'FINANCIAL' ? 'Finansial' : 'Non-Finansial'}
                            </span>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-md uppercase ${
                                isAnnualBatch
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-slate-100 text-slate-700'
                              }`}
                            >
                              {isAnnualBatch ? 'Tahunan' : '2-Bulanan'}
                            </span>
                            <span className="text-xs font-bold text-slate-900 font-mono">
                              {batch.archiveFileName}
                            </span>
                            <span className="text-[10px] text-slate-400 font-mono">{batch.archiveId}</span>
                          </div>
                          <p className="text-[11px] text-slate-600">
                            {batch.notes || `${totalRows.toLocaleString('id-ID')} baris diarsipkan`}
                          </p>
                          <p className="text-[10px] text-slate-400">
                            Cut-off: <strong>{batch.cutoffDate}</strong> · Dieksekusi {batch.executedAt} oleh{' '}
                            <strong>{batch.executedBy}</strong>
                          </p>
                        </div>

                        {batch.archiveWebUrl && /^https?:\/\//i.test(batch.archiveWebUrl) && (
                          <a
                            href={batch.archiveWebUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold inline-flex items-center gap-1.5 shrink-0 transition-colors"
                          >
                            <span>Buka Sheet</span>
                            <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
