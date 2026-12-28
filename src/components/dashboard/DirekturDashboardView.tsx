/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import type { ArchiveRollupSummary } from '../../types';
import {
  Clock,
  CheckCircle2,
  ClipboardCheck,
  ShieldCheck,
  CalendarCheck,
  ShieldAlert,
  TrendingUp
} from 'lucide-react';

export interface DirekturDashboardStatsData {
  pendingBudgetReview: number;
  pendingReportReview: number;
  totalApprovalTasks: number;
  pengajuanCount: number;
  menungguTransferCount: number;
  menungguTransferNominal: number;
  prosesLaporanCount: number;
  closedCount: number;
  totalPengajuan: number;
  totalTransferred: number;
  totalClosed: number;
  todayTransferredCount: number;
  todayTransferredTotal: number;
  todayAllActivitiesCount: number;
}

export interface DirekturDashboardViewProps {
  stats: DirekturDashboardStatsData;
  userMurniMonitoringStats: {
    totalUnreportedCount: number;
    blockedCount: number;
  };
  opBiasaCount: number;
  direkturGroupTab: 'APPROVAL' | 'MONITORING';
  updateDirekturTab: (newTab: 'APPROVAL' | 'MONITORING') => void;
  activeFilter: string;
  handleCardClick: (key: string) => void;
  onSelectFilter?: (filterKey: string) => void;
  onOpenTransferList?: () => void;
  onOpenActivities?: () => void;
  onOpenUserUidMonitoring?: () => void;
  onOpenResponseTimeTable?: () => void;
  onOpenUserUidMonitoringModal: () => void;
  onOpenResponseTimeModal: () => void;
  formatIDR: (num: any) => string;
  renderVehicleFuelAnalysisCard: (cardId: string, extraClassName?: string) => React.ReactNode;
  archiveSummary?: ArchiveRollupSummary | null;
}

export const DirekturDashboardView: React.FC<DirekturDashboardViewProps> = ({
  stats,
  userMurniMonitoringStats,
  opBiasaCount,
  direkturGroupTab,
  updateDirekturTab,
  activeFilter,
  handleCardClick,
  onSelectFilter,
  onOpenTransferList,
  onOpenActivities,
  onOpenUserUidMonitoring,
  onOpenResponseTimeTable,
  onOpenUserUidMonitoringModal,
  onOpenResponseTimeModal,
  formatIDR,
  renderVehicleFuelAnalysisCard,
  archiveSummary = null
}) => {
  const [reconciliationMode, setReconciliationMode] = useState<'CUMULATIVE' | 'ACTIVE'>('CUMULATIVE');
  const {
    pendingBudgetReview,
    pendingReportReview,
    totalApprovalTasks,
    pengajuanCount,
    menungguTransferCount,
    menungguTransferNominal,
    prosesLaporanCount,
    closedCount,
    totalPengajuan,
    totalTransferred,
    totalClosed,
    todayTransferredCount,
    todayTransferredTotal,
    todayAllActivitiesCount
  } = stats;

  return (
    <>
      {/* DIREKTUR TAB SWITCHER */}
      <div className="bg-slate-100 p-1.5 rounded-2xl flex items-center gap-1.5 border border-slate-200/80 shadow-xs">
        <button
          type="button"
          onClick={() => {
            updateDirekturTab('APPROVAL');
            if (onSelectFilter && (activeFilter === 'DIREKTUR_APPROVAL' || activeFilter === 'DIREKTUR_RECONCILIATION')) {
              onSelectFilter('ALL');
            }
          }}
          className={`flex-1 py-2.5 px-3 rounded-xl font-display font-black text-xs transition-all cursor-pointer flex items-center justify-center gap-2 ${
            direkturGroupTab === 'APPROVAL'
              ? 'bg-purple-600 text-white shadow-md'
              : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/60'
          }`}
        >
          <ClipboardCheck className="w-4 h-4" />
          <span>APPROVAL</span>
          {totalApprovalTasks > 0 && (
            <span
              className={`px-2 py-0.5 text-[10px] rounded-full font-bold ${
                direkturGroupTab === 'APPROVAL' ? 'bg-purple-800 text-purple-100' : 'bg-purple-600 text-white'
              }`}
            >
              {totalApprovalTasks}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => {
            updateDirekturTab('MONITORING');
            if (onSelectFilter && (activeFilter === 'DIREKTUR_APPROVAL' || activeFilter === 'DIREKTUR_RECONCILIATION')) {
              onSelectFilter('ALL');
            }
          }}
          className={`flex-1 py-2.5 px-3 rounded-xl font-display font-black text-xs transition-all cursor-pointer flex items-center justify-center gap-2 ${
            direkturGroupTab === 'MONITORING'
              ? 'bg-indigo-600 text-white shadow-md'
              : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/60'
          }`}
        >
          <ShieldCheck className="w-4 h-4" />
          <span>MONITORING</span>
        </button>
      </div>

      {/* KELOMPOK APPROVAL TAB CONTENT */}
      {direkturGroupTab === 'APPROVAL' && (
        <div className="space-y-4">
          {/* Urgent Task Card untuk Direktur */}
          {totalApprovalTasks > 0 ? (
            <div className="bg-purple-50 border border-purple-200 rounded-2xl p-4 flex items-start gap-3.5 shadow-sm">
              <div className="w-10 h-10 rounded-xl bg-purple-100 flex items-center justify-center text-purple-700 shrink-0">
                <ClipboardCheck className="w-5.5 h-5.5" />
              </div>
              <div>
                <h3 className="font-display font-bold text-purple-900 text-xs tracking-wide uppercase">
                  TUGAS PERSETUJUAN DIREKTUR ({totalApprovalTasks})
                </h3>
                <p className="text-xs text-purple-700 font-medium mt-0.5">
                  Ada {pendingBudgetReview} pengajuan anggaran baru dan {pendingReportReview} laporan operasional yang membutuhkan tinjauan Anda.
                </p>
              </div>
            </div>
          ) : (
            <div className="bg-emerald-50 border border-emerald-100 rounded-2xl p-4 flex items-start gap-3.5 shadow-sm">
              <div className="w-10 h-10 rounded-xl bg-emerald-100 flex items-center justify-center text-emerald-700 shrink-0">
                <CheckCircle2 className="w-5.5 h-5.5" />
              </div>
              <div>
                <h3 className="font-display font-bold text-emerald-900 text-xs tracking-wide uppercase">
                  SEMUA TINJAUAN DIREKTUR BERES
                </h3>
                <p className="text-xs text-emerald-700 font-medium mt-0.5">
                  Tidak ada tugas persetujuan anggaran atau review laporan bawahan langsung yang tertunda.
                </p>
              </div>
            </div>
          )}

          {/* 2 Kartu Akses Approval & Review Direktur */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div
              onClick={() => handleCardClick('DIREKTUR_APPROVAL')}
              className={`p-4.5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-purple-300 hover:shadow-md flex flex-col justify-between min-h-[130px] ${
                activeFilter === 'DIREKTUR_APPROVAL'
                  ? 'border-purple-500 bg-purple-50/30 ring-2 ring-purple-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <div>
                <p className="text-[10px] font-bold text-purple-600 uppercase tracking-widest flex items-center gap-1">
                  <span>ALUR PERSETUJUAN DIREKTUR</span>
                </p>
                <h4 className="font-display font-black text-slate-800 text-xs mt-1">Approval Pengajuan Anggaran</h4>
              </div>
              <div>
                <div className="flex items-end justify-between mt-2">
                  <span className="text-2xl font-display font-bold text-slate-900">
                    {pendingBudgetReview} <span className="text-xs text-slate-400 font-normal">UID</span>
                  </span>
                  <span className="text-[9px] font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-md uppercase tracking-wider border border-amber-200/60">
                    Persetujuan (Aksi)
                  </span>
                </div>
                <p className="text-[9px] text-slate-400 mt-1 font-medium">Pengajuan anggaran dari bawahan hirarki Direktur</p>
              </div>
            </div>

            <div
              onClick={() => handleCardClick('DIREKTUR_RECONCILIATION')}
              className={`p-4.5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-purple-300 hover:shadow-md flex flex-col justify-between min-h-[130px] ${
                activeFilter === 'DIREKTUR_RECONCILIATION'
                  ? 'border-purple-500 bg-purple-50/30 ring-2 ring-purple-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <div>
                <p className="text-[10px] font-bold text-purple-600 uppercase tracking-widest flex items-center gap-1">
                  <span>ALUR REKONSILIASI DIREKTUR</span>
                </p>
                <h4 className="font-display font-black text-slate-800 text-xs mt-1">Review Penggunaan Anggaran</h4>
              </div>
              <div>
                <div className="flex items-end justify-between mt-2">
                  <span className="text-2xl font-display font-bold text-slate-900">
                    {pendingReportReview} <span className="text-xs text-slate-400 font-normal">UID</span>
                  </span>
                  <span className="text-[9px] font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded-md uppercase tracking-wider border border-purple-200/60">
                    Review Laporan (Aksi)
                  </span>
                </div>
                <p className="text-[9px] text-slate-400 mt-1 font-medium">Laporan nota &amp; dana talangan dari bawahan hirarki Direktur</p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* KELOMPOK MONITORING TAB CONTENT */}
      {direkturGroupTab === 'MONITORING' && (
        <div className="space-y-4">
          {/* Banner Direktur */}
          <div className="bg-gradient-to-r from-purple-900 via-indigo-900 to-slate-900 text-white p-5 rounded-2xl shadow-lg border border-purple-800/50">
            <div className="flex items-center justify-between">
              <div>
                <span className="text-[10px] font-bold tracking-widest text-purple-300 uppercase bg-purple-950/80 px-2.5 py-1 rounded-lg border border-purple-700/50">
                  Ringkasan Eksekutif Direktur
                </span>
                <h2 className="text-base font-display font-bold mt-2 text-white">Monitoring Operasional Anggaran</h2>
                <p className="text-[11px] text-purple-200 mt-0.5">
                  Tinjauan &amp; review status UID pengajuan anggaran seluruh operasional perusahaan.
                </p>
              </div>
              <div className="hidden sm:flex w-11 h-11 rounded-2xl bg-purple-500/20 border border-purple-400/30 items-center justify-center shrink-0">
                <ShieldCheck className="w-6 h-6 text-purple-300" />
              </div>
            </div>
          </div>

          {/* 4 Core Cards Grid */}
          <div className="grid grid-cols-2 gap-3.5">
            {/* Card 1: PENGAJUAN */}
            <div
              onClick={() => handleCardClick('PENDING')}
              className={`p-4 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-purple-300 hover:shadow-md ${
                activeFilter === 'PENDING'
                  ? 'border-purple-500 bg-purple-50/30 ring-2 ring-purple-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">PENGAJUAN</p>
              <div className="flex items-end justify-between mt-2">
                <span className="text-2xl sm:text-3xl font-display font-bold text-slate-900">
                  {pengajuanCount} <span className="text-xs text-slate-400 font-normal">UID</span>
                </span>
                <span className="text-[9px] font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-md uppercase tracking-wider border border-amber-200/60">
                  Tinjauan
                </span>
              </div>
              <p className="text-[10px] text-slate-400 mt-2 font-medium">Menunggu persetujuan Manager</p>
            </div>

            {/* Card 2: MENUNGGU TRANSFER */}
            <div
              onClick={() => handleCardClick('APPROVED')}
              className={`p-4 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-purple-300 hover:shadow-md ${
                activeFilter === 'APPROVED'
                  ? 'border-purple-500 bg-purple-50/30 ring-2 ring-purple-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">MENUNGGU TRANSFER</p>
              <div className="flex items-end justify-between mt-2">
                <span className="text-2xl sm:text-3xl font-display font-bold text-slate-900">
                  {menungguTransferCount} <span className="text-xs text-slate-400 font-normal">UID</span>
                </span>
                <span className="text-[9px] font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-md uppercase tracking-wider border border-blue-200/60">
                  Transfer
                </span>
              </div>
              <div className="mt-2 pt-2 border-t border-slate-100/80 flex items-center justify-between">
                <span className="text-[10px] text-slate-400 font-medium">Total Nominal:</span>
                <span className="text-xs font-bold text-slate-800 font-mono">
                  Rp {menungguTransferNominal.toLocaleString('id-ID')}
                </span>
              </div>
              <p className="text-[10px] text-slate-400 mt-1 font-medium">Disetujui, antrean pencairan Finance</p>
            </div>

            {/* Card 3: PROSES LAPORAN */}
            <div
              onClick={() => handleCardClick('REPORTING')}
              className={`p-4 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-purple-300 hover:shadow-md ${
                activeFilter === 'REPORTING'
                  ? 'border-purple-500 bg-purple-50/30 ring-2 ring-purple-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">PROSES LAPORAN</p>
              <div className="flex items-end justify-between mt-2">
                <span className="text-2xl sm:text-3xl font-display font-bold text-slate-900">
                  {prosesLaporanCount} <span className="text-xs text-slate-400 font-normal">UID</span>
                </span>
                <span className="text-[9px] font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded-md uppercase tracking-wider border border-purple-200/60">
                  Penggunaan
                </span>
              </div>
              <p className="text-[10px] text-slate-400 mt-2 font-medium">Pengisian &amp; verifikasi laporan</p>
            </div>

            {/* Card 4: CLOSED */}
            <div
              onClick={() => handleCardClick('CLOSED')}
              className={`p-4 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-purple-300 hover:shadow-md ${
                activeFilter === 'CLOSED'
                  ? 'border-purple-500 bg-purple-50/30 ring-2 ring-purple-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">CLOSED</p>
              <div className="flex items-end justify-between mt-2">
                <span className="text-2xl sm:text-3xl font-display font-bold text-slate-900">
                  {closedCount} <span className="text-xs text-slate-400 font-normal">UID</span>
                </span>
                <span className="text-[9px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md uppercase tracking-wider border border-emerald-200/60">
                  Selesai
                </span>
              </div>
              <p className="text-[10px] text-slate-400 mt-2 font-medium">Laporan lengkap &amp; ter-closing</p>
            </div>
          </div>

          {/* Kartu DAFTAR TRANSFER - DIREKTUR MONITORING */}
          {onOpenTransferList && (
            <div
              onClick={onOpenTransferList}
              id="direktur-transfer-list-card"
              className={`p-5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-purple-300 hover:shadow-md group ${
                activeFilter === 'TRANSFER_LIST'
                  ? 'border-purple-500 bg-purple-50/30 ring-2 ring-purple-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">DAFTAR TRANSFER</p>
                  <h4 className="font-display font-black text-slate-800 text-xs mt-1 group-hover:text-purple-700 transition-colors">
                    List Transfer UID
                  </h4>
                </div>
                <span className="text-[9px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-md uppercase tracking-wider">
                  Eksekutif
                </span>
              </div>

              <div className="flex items-end justify-between mt-3">
                <div>
                  <span className="text-3xl font-display font-bold text-slate-900 block">
                    {todayTransferredCount} <span className="text-xs text-slate-400 font-normal">UID Hari Ini</span>
                  </span>
                  <p className="text-[11px] font-bold text-purple-700 mt-0.5">
                    Total: {formatIDR(todayTransferredTotal)}
                  </p>
                </div>
              </div>

              <p className="text-[10px] text-slate-400 mt-2.5 font-medium border-t border-slate-100 pt-2">
                Lihat daftar pengajuan UID yang telah ditransfer dana oleh Finance beserta rincian bukti transfer.
              </p>
            </div>
          )}

          {/* Kartu Activity User - DIREKTUR */}
          <div
            onClick={onOpenActivities}
            className="bg-white border border-purple-200/80 rounded-2xl p-5 shadow-sm hover:border-purple-400 hover:shadow-md transition-all cursor-pointer flex items-center justify-between bg-gradient-to-r from-purple-50/40 via-white to-indigo-50/30"
            id="direktur-activity-card"
          >
            <div>
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] font-bold text-purple-700 tracking-widest uppercase">ACTIVITY USER (SEMUA USER)</p>
                <span className="text-[9px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-md uppercase tracking-wider">
                  Eksekutif
                </span>
              </div>
              <div className="flex items-baseline gap-1 mt-2">
                <span className="text-3xl font-display font-bold text-slate-900">{todayAllActivitiesCount}</span>
                <span className="text-xs text-slate-500 font-medium">Log Kegiatan Hari Ini</span>
              </div>
              <p className="text-[9px] text-slate-400 mt-1 font-medium">
                Klik untuk melihat log kegiatan seluruh user (Filter Divisi, User &amp; Tanggal)
              </p>
            </div>
            <div className="w-12 h-12 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center shrink-0 shadow-sm">
              <CalendarCheck className="w-6 h-6" />
            </div>
          </div>

          {/* Card: Monitoring UID User Murni - DIREKTUR */}
          <div
            onClick={onOpenUserUidMonitoring || onOpenUserUidMonitoringModal}
            id="direktur-user-uid-monitoring-card"
            className="bg-white border border-purple-200/80 rounded-2xl p-5 shadow-sm hover:border-purple-400 hover:shadow-md transition-all cursor-pointer flex items-center justify-between bg-gradient-to-r from-purple-50/40 via-white to-indigo-50/30"
          >
            <div>
              <div className="flex items-center gap-1.5">
                <p className="text-[10px] font-bold text-purple-700 tracking-widest uppercase">MONITORING OPERASIONAL USER</p>
                <span
                  className={`text-[9px] font-bold px-2 py-0.5 rounded-md uppercase tracking-wider ${
                    userMurniMonitoringStats.blockedCount > 0
                      ? 'bg-rose-50 text-rose-700 border border-rose-200'
                      : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  }`}
                >
                  {userMurniMonitoringStats.blockedCount > 0 ? `${userMurniMonitoringStats.blockedCount} Dibatasi` : 'Normal'}
                </span>
              </div>
              <div className="flex items-baseline gap-1 mt-1">
                <span className="text-2xl font-display font-bold text-slate-900">
                  {userMurniMonitoringStats.totalUnreportedCount}
                </span>
                <span className="text-xs text-slate-500 font-medium">UID Belum Dilaporkan</span>
              </div>
              <p className="text-[10px] text-rose-600 font-medium mt-0.5">
                {userMurniMonitoringStats.blockedCount} User Murni memiliki &ge; 1 UID belum dilaporkan (pengajuan diblokir)
              </p>
            </div>
            <div className="w-12 h-12 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center shrink-0 shadow-sm">
              <ShieldAlert className="w-6 h-6" />
            </div>
          </div>

          {/* Kartu Pintasan: Tabel Response Waktu Pengajuan & Transfer - DIREKTUR MONITORING */}
          <div
            id="direktur-response-time-shortcut-card"
            onClick={() => {
              if (onOpenResponseTimeTable) {
                onOpenResponseTimeTable();
              } else {
                onOpenResponseTimeModal();
              }
            }}
            className="p-5 rounded-2xl border border-teal-200 bg-gradient-to-br from-teal-50/90 via-white to-emerald-50/60 shadow-md hover:shadow-lg hover:border-teal-400 transition-all cursor-pointer group flex items-center justify-between gap-4 select-none"
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (onOpenResponseTimeTable) {
                  onOpenResponseTimeTable();
                } else {
                  onOpenResponseTimeModal();
                }
              }
            }}
            title="Klik untuk membuka Tabel Response Waktu Pengajuan & Transfer (SLA)"
          >
            <div className="flex items-center gap-3.5">
              <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-teal-600 to-emerald-700 text-white flex items-center justify-center shrink-0 shadow-md shadow-teal-200 group-hover:scale-105 transition-transform">
                <Clock className="w-6 h-6 text-white" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="font-display font-bold text-slate-900 text-sm group-hover:text-teal-600 transition-colors">
                    Tabel Response Waktu Pengajuan &amp; Transfer
                  </h3>
                  <span className="text-[9px] font-bold bg-teal-100 text-teal-800 px-2 py-0.5 rounded-full border border-teal-200 flex items-center gap-1">
                    <TrendingUp className="w-3 h-3 text-teal-600" />
                    SLA Timeline
                  </span>
                  <span className="text-[9px] font-medium bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full border border-slate-200">
                    {opBiasaCount} UID (OP-)
                  </span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span className="hidden sm:inline-block text-xs font-semibold text-teal-700 group-hover:text-teal-900 transition-colors">
                Buka Tabel
              </span>
              <div className="w-8 h-8 rounded-xl bg-teal-50 text-teal-600 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
                &rarr;
              </div>
            </div>
          </div>

          {/* Kartu Analisis Pemakaian BBM Kendaraan & Backup Genset - DIREKTUR MONITORING */}
          {renderVehicleFuelAnalysisCard('direktur-vehicle-fuel-analysis-card')}

          {/* Total Financial Summary Card */}
          {(() => {
            const hasFinancialArchive = Boolean(archiveSummary && archiveSummary.financialBatchCount > 0);
            const isCumulative = hasFinancialArchive && reconciliationMode === 'CUMULATIVE';
            const displayPengajuan = isCumulative
              ? totalPengajuan + (archiveSummary!.archivedTotalPengajuan || 0)
              : totalPengajuan;
            const displayTransferred = isCumulative
              ? totalTransferred - (archiveSummary!.totalCarryForwardAmount || 0) + (archiveSummary!.archivedTotalTransferred || 0)
              : totalTransferred;
            const displayClosed = isCumulative
              ? totalClosed + (archiveSummary!.archivedTotalClosed || 0)
              : totalClosed;
            const displaySelisih = displayTransferred - displayClosed;

            return (
              <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                      IKHTISAR REKONSILIASI KEUANGAN
                    </p>
                    {hasFinancialArchive && (
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        {isCumulative
                          ? `Akumulasi Aktif + ${archiveSummary!.financialBatchCount} Batch Arsip (${(archiveSummary!.archivedClosedCount + archiveSummary!.archivedCancelledCount).toLocaleString('id-ID')} UID)`
                          : 'Menampilkan transaksi aktif pada database berjalan'}
                      </p>
                    )}
                  </div>
                  {hasFinancialArchive && (
                    <div className="inline-flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200/80 text-[10px] font-bold">
                      <button
                        type="button"
                        onClick={() => setReconciliationMode('CUMULATIVE')}
                        className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                          reconciliationMode === 'CUMULATIVE'
                            ? 'bg-white text-indigo-700 shadow-2xs'
                            : 'text-slate-500 hover:text-slate-800'
                        }`}
                      >
                        Semua Periode
                      </button>
                      <button
                        type="button"
                        onClick={() => setReconciliationMode('ACTIVE')}
                        className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                          reconciliationMode === 'ACTIVE'
                            ? 'bg-white text-indigo-700 shadow-2xs'
                            : 'text-slate-500 hover:text-slate-800'
                        }`}
                      >
                        Periode Aktif
                      </button>
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-4 pt-2 border-t border-slate-100">
                  <div>
                    <span className="text-[9px] text-slate-400 block font-semibold uppercase tracking-wider">Total Pengajuan</span>
                    <span className="text-base font-extrabold font-display text-slate-800 mt-0.5 block">
                      {formatIDR(displayPengajuan)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[9px] text-slate-400 block font-semibold uppercase tracking-wider">Total Dana Ditransfer</span>
                    <span className="text-base font-extrabold font-display text-indigo-600 mt-0.5 block">
                      {formatIDR(displayTransferred)}
                    </span>
                  </div>
                  <div className="col-span-2 grid grid-cols-2 gap-4 pt-3 border-t border-slate-100">
                    <div>
                      <span className="text-[9px] text-slate-400 block font-semibold uppercase tracking-wider">
                        Total Closing Terverifikasi
                      </span>
                      <span className="text-base font-extrabold font-display text-emerald-600 mt-0.5 block">
                        {formatIDR(displayClosed)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[9px] text-slate-400 block font-semibold uppercase tracking-wider">
                        Selisih Belum Closing
                      </span>
                      <span className="text-base font-extrabold font-display text-amber-600 mt-0.5 block">
                        {formatIDR(displaySelisih)}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            );
          })()}
        </div>
      )}
    </>
  );
};
