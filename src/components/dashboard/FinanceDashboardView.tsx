/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import type { ArchiveRollupSummary } from '../../types';
import {
  Clock,
  CheckCircle2,
  ArrowRightLeft,
  ShieldCheck,
  CalendarCheck,
  Fuel,
  FileText,
  ShieldAlert,
  TrendingUp
} from 'lucide-react';

export interface FinanceDashboardStatsData {
  pendingFinanceBudgetReview: number;
  pendingFinanceBudgetReviewAmount: number;
  pendingTransfer: number;
  pendingTransferAmount: number;
  pendingAdminReportReview: number;
  totalApprovalTasks: number;
  totalTasks: number;
  totalUserTasks: number;
  closedCount: number;
  financeRejectedCount: number;
  totalTransferred: number;
  totalClosed: number;
  unbalancedUsersCount: number;
  totalAdjustmentNominalNeeded: number;
  todayTransferredCount: number;
  todayTransferredTotal: number;
  todayBbmCount: number;
  todayBbmTotal: number;
  todayAllActivitiesCount: number;
}

export interface FinanceDashboardViewProps {
  stats: FinanceDashboardStatsData;
  userMurniMonitoringStats: {
    totalUnreportedCount: number;
    blockedCount: number;
  };
  opBiasaCount: number;
  currentTab: 'APPROVAL' | 'SUBMISSION';
  handleTabChange: (newTab: 'APPROVAL' | 'SUBMISSION') => void;
  activeFilter: string;
  handleCardClick: (key: string) => void;
  onOpenBbmListModal?: () => void;
  onOpenBbmModal?: () => void;
  onOpenActivities?: () => void;
  onOpenReportsModal?: () => void;
  onOpenAdjustment?: () => void;
  onOpenTransferList?: () => void;
  onOpenUserUidMonitoring?: () => void;
  onOpenResponseTimeTable?: () => void;
  onOpenUserUidMonitoringModal: () => void;
  onOpenResponseTimeModal: () => void;
  formatIDR: (num: any) => string;
  renderVehicleFuelAnalysisCard: (cardId: string, extraClassName?: string) => React.ReactNode;
  renderUserDashboardView: () => React.ReactNode;
  archiveSummary?: ArchiveRollupSummary | null;
}

export const FinanceDashboardView: React.FC<FinanceDashboardViewProps> = ({
  stats,
  userMurniMonitoringStats,
  opBiasaCount,
  currentTab,
  handleTabChange,
  activeFilter,
  handleCardClick,
  onOpenBbmListModal,
  onOpenBbmModal,
  onOpenActivities,
  onOpenReportsModal,
  onOpenAdjustment,
  onOpenTransferList,
  onOpenUserUidMonitoring,
  onOpenResponseTimeTable,
  onOpenUserUidMonitoringModal,
  onOpenResponseTimeModal,
  formatIDR,
  renderVehicleFuelAnalysisCard,
  renderUserDashboardView,
  archiveSummary = null
}) => {
  const [reconciliationMode, setReconciliationMode] = useState<'CUMULATIVE' | 'ACTIVE'>('CUMULATIVE');
  const {
    pendingFinanceBudgetReview,
    pendingFinanceBudgetReviewAmount,
    pendingTransfer,
    pendingTransferAmount,
    pendingAdminReportReview,
    totalApprovalTasks,
    totalTasks,
    totalUserTasks,
    closedCount,
    financeRejectedCount,
    totalTransferred,
    totalClosed,
    unbalancedUsersCount,
    totalAdjustmentNominalNeeded,
    todayTransferredCount,
    todayTransferredTotal,
    todayBbmCount,
    todayBbmTotal,
    todayAllActivitiesCount
  } = stats;

  const renderAdminBbmCard = () => (
    <div
      onClick={onOpenBbmListModal || onOpenBbmModal}
      className="p-5 rounded-2xl border border-amber-200/90 bg-gradient-to-br from-amber-50/80 via-white to-orange-50/40 shadow-sm transition-all cursor-pointer hover:border-amber-400 hover:shadow-md active:scale-[0.99] group flex flex-col justify-between"
      id="admin-bbm-card"
    >
      <div className="flex items-center justify-between">
        <p className="text-[10px] font-bold text-amber-800 uppercase tracking-widest flex items-center gap-1">
          <Fuel className="w-3.5 h-3.5 text-amber-600 shrink-0" />
          <span>BBM DUREN SAWIT</span>
        </p>
        <span className="text-[9px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-md uppercase tracking-wider">
          Hari Ini
        </span>
      </div>

      <div className="flex items-end justify-between mt-2">
        <div>
          <span className="text-3xl font-display font-bold text-slate-900">
            {todayBbmCount} <span className="text-xs text-slate-400 font-normal">Isi</span>
          </span>
          <p className="text-[10px] font-bold text-amber-700 mt-0.5">{formatIDR(todayBbmTotal)}</p>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Dual Tab Switcher for FINANCE */}
      <div className="bg-slate-100/90 p-1.5 rounded-2xl border border-slate-200/80 flex items-center gap-1.5 shadow-xs">
        <button
          type="button"
          onClick={() => handleTabChange('APPROVAL')}
          className={`flex-1 py-2.5 px-3 rounded-xl font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer ${
            currentTab === 'APPROVAL'
              ? 'bg-white text-indigo-700 shadow-sm border border-slate-200/60'
              : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'
          }`}
        >
          <ShieldCheck className={`w-4 h-4 ${currentTab === 'APPROVAL' ? 'text-indigo-600' : 'text-slate-400'}`} />
          <span>APPROVAL</span>
          {totalApprovalTasks > 0 && (
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold ${
                currentTab === 'APPROVAL' ? 'bg-indigo-100 text-indigo-700' : 'bg-rose-100 text-rose-700'
              }`}
            >
              {totalApprovalTasks}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => handleTabChange('SUBMISSION')}
          className={`flex-1 py-2.5 px-3 rounded-xl font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer ${
            currentTab === 'SUBMISSION'
              ? 'bg-white text-indigo-700 shadow-sm border border-slate-200/60'
              : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'
          }`}
        >
          <FileText className={`w-4 h-4 ${currentTab === 'SUBMISSION' ? 'text-indigo-600' : 'text-slate-400'}`} />
          <span>PENGAJUAN</span>
          {totalUserTasks > 0 && (
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold ${
                currentTab === 'SUBMISSION' ? 'bg-indigo-100 text-indigo-700' : 'bg-amber-100 text-amber-700'
              }`}
            >
              {totalUserTasks}
            </span>
          )}
        </button>
      </div>

      {currentTab === 'APPROVAL' ? (
        <div className="space-y-4">
          {/* Urgent Task Card */}
          {totalTasks > 0 ? (
            <div className="bg-red-50 border border-red-100 rounded-2xl p-4 flex items-start gap-3.5 shadow-sm">
              <div className="w-10 h-10 rounded-xl bg-red-100 flex items-center justify-center text-red-700 shrink-0">
                <ArrowRightLeft className="w-5.5 h-5.5" />
              </div>
              <div>
                <h3 className="font-display font-bold text-red-900 text-xs tracking-wide uppercase">
                  TUGAS FINANCE ({totalTasks})
                </h3>
                <p className="text-xs text-red-700 font-medium mt-0.5">
                  Ada {pendingFinanceBudgetReview} pengajuan anggaran menunggu Tinjauan Finance, {pendingTransfer} pengajuan menunggu Transfer Dana, dan {pendingAdminReportReview} laporan operasional menunggu Tinjauan Finansial Anda.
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
                  OPERASIONAL LANCAR
                </h3>
                <p className="text-xs text-emerald-700 font-medium mt-0.5">
                  Semua dana terproses dan review selesai. Finansial perusahaan dalam keadaan rapi.
                </p>
              </div>
            </div>
          )}

          {/* Stats Cards Grid for Finance */}
          <div className="grid grid-cols-2 gap-4">
            <div
              onClick={() => handleCardClick('PENDING')}
              className={`p-5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-indigo-300 hover:shadow-md ${
                activeFilter === 'PENDING'
                  ? 'border-indigo-500 bg-indigo-50/20 ring-2 ring-indigo-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">REVIEW PENGAJUAN</p>
              <div className="mt-2">
                <span className="text-3xl font-display font-bold text-slate-900">
                  {pendingFinanceBudgetReview} <span className="text-xs text-slate-400 font-normal">UID</span>
                </span>
                <p className="text-xs font-bold text-indigo-700 mt-1">{formatIDR(pendingFinanceBudgetReviewAmount)}</p>
              </div>
              <p className="text-[9px] text-slate-400 mt-2 font-medium">Pengajuan Anggaran yang perlu persetujuan</p>
            </div>

            <div
              onClick={() => handleCardClick('APPROVED')}
              className={`p-5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-indigo-300 hover:shadow-md ${
                activeFilter === 'APPROVED'
                  ? 'border-indigo-500 bg-indigo-50/20 ring-2 ring-indigo-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">BELUM DITRANSFER</p>
              <div className="mt-2">
                <span className="text-3xl font-display font-bold text-slate-900">
                  {pendingTransfer} <span className="text-xs text-slate-400 font-normal">UID</span>
                </span>
                <p className="text-xs font-bold text-amber-700 mt-1">{formatIDR(pendingTransferAmount)}</p>
              </div>
              <p className="text-[9px] text-slate-400 mt-2 font-medium">Pengajuan siap diproses transfer dana</p>
            </div>

            <div
              onClick={() => handleCardClick('REPORTING')}
              className={`p-5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-indigo-300 hover:shadow-md ${
                activeFilter === 'REPORTING'
                  ? 'border-indigo-500 bg-indigo-50/20 ring-2 ring-indigo-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">REVIEW FINANSIAL</p>
              <div className="flex items-end justify-between mt-2">
                <span className="text-3xl font-display font-bold text-slate-900">
                  {pendingAdminReportReview} <span className="text-xs text-slate-400 font-normal">UID</span>
                </span>
                <span className="text-[9px] font-bold text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-md uppercase tracking-wider">
                  Review
                </span>
              </div>
            </div>

            <div
              onClick={() => handleCardClick('CLOSED')}
              className={`p-5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-indigo-300 hover:shadow-md ${
                activeFilter === 'CLOSED'
                  ? 'border-indigo-500 bg-indigo-50/20 ring-2 ring-indigo-500/20'
                  : 'bg-white border-slate-200'
              }`}
            >
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">UID CLOSED</p>
              <div className="flex items-end justify-between mt-2">
                <span className="text-3xl font-display font-bold text-slate-900">
                  {closedCount} <span className="text-xs text-slate-400 font-normal">UID</span>
                </span>
                <span className="text-[9px] font-bold text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-md uppercase tracking-wider">
                  Arsip / Selesai
                </span>
              </div>
            </div>

            <div
              onClick={() => handleCardClick('REJECTED')}
              className={`p-5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-rose-300 hover:shadow-md ${
                activeFilter === 'REJECTED'
                  ? 'border-rose-500 bg-rose-50/20 ring-2 ring-rose-500/20'
                  : 'bg-white border-slate-200'
              }`}
              id="finance-rejected-card"
            >
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">PENGAJUAN REJECTED</p>
              <div className="flex items-end justify-between mt-2">
                <span className="text-3xl font-display font-bold text-rose-600">
                  {financeRejectedCount} <span className="text-xs text-slate-400 font-normal">UID</span>
                </span>
                <span className="text-[9px] font-bold text-rose-600 bg-rose-50 px-2 py-0.5 rounded-md uppercase tracking-wider">
                  Revisi Finance
                </span>
              </div>
              <p className="text-[9px] text-slate-400 mt-2 font-medium">Berisi UID yang pengajuannya di-reject oleh Finance</p>
            </div>

            {renderAdminBbmCard()}

            {onOpenActivities && (
              <div
                onClick={onOpenActivities}
                id="finance-activity-card"
                className="p-5 rounded-2xl border border-indigo-200/90 bg-gradient-to-br from-indigo-50/70 via-white to-sky-50/40 shadow-sm transition-all cursor-pointer hover:border-indigo-400 hover:shadow-md active:scale-[0.99] group flex flex-col justify-between"
              >
                <div className="flex items-center justify-between">
                  <p className="text-[10px] font-bold text-indigo-800 uppercase tracking-widest flex items-center gap-1">
                    <CalendarCheck className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                    <span>LOG KEGIATAN OPERASIONAL</span>
                  </p>
                  <span className="text-[9px] font-bold text-indigo-700 bg-indigo-100 px-2 py-0.5 rounded-md uppercase tracking-wider">
                    Hari Ini
                  </span>
                </div>

                <div className="flex items-end justify-between mt-2">
                  <div>
                    <span className="text-3xl font-display font-bold text-slate-900">
                      {todayAllActivitiesCount} <span className="text-xs text-slate-400 font-normal">Log</span>
                    </span>
                    <p className="text-[10px] font-bold text-indigo-600 mt-0.5">Lihat Aktivitas &amp; Foto Lapangan &rarr;</p>
                  </div>
                </div>
              </div>
            )}

            {onOpenReportsModal && (
              <div
                onClick={onOpenReportsModal}
                id="finance-reports-card"
                className="p-5 rounded-2xl border border-indigo-200/90 bg-gradient-to-br from-indigo-50/70 via-white to-purple-50/40 shadow-sm transition-all cursor-pointer hover:border-indigo-400 hover:shadow-md col-span-2 group flex items-center justify-between"
              >
                <div>
                  <div className="flex items-center gap-1.5">
                    <p className="text-[10px] font-bold text-indigo-700 uppercase tracking-widest">REKAP &amp; DAFTAR LAPORAN</p>
                    <span className="text-[9px] font-bold text-indigo-700 bg-indigo-100 px-2 py-0.5 rounded-md uppercase tracking-wider">
                      Cetak PDF
                    </span>
                  </div>
                  <h4 className="font-display font-black text-slate-800 text-sm mt-1 group-hover:text-indigo-600 transition-colors">
                    LAPORAN
                  </h4>
                </div>
                <div className="w-11 h-11 rounded-2xl bg-indigo-600 text-white flex items-center justify-center shrink-0 shadow-sm group-hover:scale-105 transition-transform">
                  <FileText className="w-5.5 h-5.5" />
                </div>
              </div>
            )}

            {onOpenAdjustment && (
              <div
                onClick={onOpenAdjustment}
                className={`p-5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-indigo-400 hover:shadow-md col-span-2 group ${
                  activeFilter === 'ADJUSTMENT'
                    ? 'border-indigo-500 bg-indigo-50/20 ring-2 ring-indigo-500/20'
                    : 'bg-white border-slate-200'
                }`}
              >
                <div className="flex items-start justify-between">
                  <div>
                    <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">PROSES PENYESUAIAN</p>
                    <h4 className="font-display font-black text-slate-800 text-xs mt-1 group-hover:text-indigo-600 transition-colors">
                      Adjustment Saldo User
                    </h4>
                  </div>
                  <span className="text-[9px] font-bold text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-md uppercase tracking-wider">
                    Finance Direct
                  </span>
                </div>
                <div className="flex items-end justify-between mt-3">
                  <div>
                    <span className="text-3xl font-display font-bold text-slate-900">
                      {unbalancedUsersCount} <span className="text-xs text-slate-400 font-normal">User</span>
                    </span>
                    <div className="text-[11px] font-bold text-indigo-600 font-mono mt-1">
                      Total Nominal Adjustment: {formatIDR(totalAdjustmentNominalNeeded)}
                    </div>
                  </div>
                  {unbalancedUsersCount > 0 ? (
                    <span className="text-[9px] font-bold text-rose-600 bg-rose-50 px-2 py-0.5 rounded-md uppercase tracking-wider">
                      Perlu Balance
                    </span>
                  ) : (
                    <span className="text-[9px] font-bold text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-md uppercase tracking-wider">
                      All Balanced
                    </span>
                  )}
                </div>
                <p className="text-[10px] text-slate-400 mt-2 font-medium">
                  Sesuaikan sisa saldo operasional (lebih/kurang) masing-masing user menjadi Rp 0 secara instan dengan bukti potongan/transfer.
                </p>
              </div>
            )}

            {onOpenTransferList && (
              <div
                onClick={onOpenTransferList}
                id="finance-transfer-list-card"
                className={`p-5 rounded-2xl border shadow-sm transition-all cursor-pointer hover:border-indigo-400 hover:shadow-md col-span-2 group ${
                  activeFilter === 'TRANSFER_LIST'
                    ? 'border-indigo-500 bg-indigo-50/20 ring-2 ring-indigo-500/20'
                    : 'bg-white border-slate-200'
                }`}
              >
                <div className="flex items-start justify-between">
                  <div>
                    <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">DAFTAR TRANSFER</p>
                    <h4 className="font-display font-black text-slate-800 text-xs mt-1 group-hover:text-indigo-600 transition-colors">
                      List Transfer UID
                    </h4>
                  </div>
                  <span className="text-[9px] font-bold text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-md uppercase tracking-wider">
                    Finance Direct
                  </span>
                </div>

                <div className="flex items-end justify-between mt-3">
                  <div>
                    <span className="text-3xl font-display font-bold text-slate-900 block">
                      {todayTransferredCount} <span className="text-xs text-slate-400 font-normal">UID Hari Ini</span>
                    </span>
                    <p className="text-[11px] font-bold text-indigo-600 mt-0.5">
                      Total: {formatIDR(todayTransferredTotal)}
                    </p>
                  </div>
                </div>

                <p className="text-[10px] text-slate-400 mt-2.5 font-medium border-t border-slate-100 pt-2">
                  Lihat daftar pengajuan UID yang telah ditransfer dana oleh Finance beserta rincian bukti transfer.
                </p>
              </div>
            )}

            {/* Kartu Monitoring UID User Murni - FINANCE */}
            <div
              onClick={onOpenUserUidMonitoring || onOpenUserUidMonitoringModal}
              id="finance-user-uid-monitoring-card"
              className="p-5 rounded-2xl border border-slate-200 bg-white shadow-sm transition-all cursor-pointer hover:border-indigo-400 hover:shadow-md col-span-2 group"
            >
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">KONTROL &amp; PENGAWASAN</p>
                  <h4 className="font-display font-black text-slate-800 text-xs mt-1 group-hover:text-indigo-600 transition-colors">
                    Monitoring UID User Murni
                  </h4>
                </div>
                <span
                  className={`text-[9px] font-bold px-2 py-0.5 rounded-md uppercase tracking-wider ${
                    userMurniMonitoringStats.blockedCount > 0
                      ? 'bg-rose-50 text-rose-700 border border-rose-200'
                      : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  }`}
                >
                  {userMurniMonitoringStats.blockedCount > 0
                    ? `${userMurniMonitoringStats.blockedCount} User Dibatasi`
                    : 'All Clear'}
                </span>
              </div>

              <div className="flex items-end justify-between mt-3">
                <div>
                  <span className="text-3xl font-display font-bold text-slate-900 block">
                    {userMurniMonitoringStats.totalUnreportedCount}{' '}
                    <span className="text-xs text-slate-400 font-normal">UID Belum Lapor</span>
                  </span>
                  <p className="text-[11px] font-bold text-rose-600 mt-0.5">
                    {userMurniMonitoringStats.blockedCount} User Murni memiliki &ge; 1 UID belum dilaporkan
                  </p>
                </div>
                <div className="w-11 h-11 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0 shadow-sm group-hover:scale-105 transition-transform">
                  <ShieldAlert className="w-5.5 h-5.5" />
                </div>
              </div>

              <p className="text-[10px] text-slate-400 mt-2.5 font-medium border-t border-slate-100 pt-2">
                Klik untuk membuka form Daftar User Murni, status UID yang sudah ditransfer dan pembatasan pengajuan baru.
              </p>
            </div>

            {renderVehicleFuelAnalysisCard('finance-vehicle-fuel-analysis-card', 'col-span-2')}

            {/* Kartu Pintasan: Tabel Response Waktu Pengajuan & Transfer - FINANCE */}
            <div
              id="finance-response-time-shortcut-card"
              onClick={() => {
                if (onOpenResponseTimeTable) {
                  onOpenResponseTimeTable();
                } else {
                  onOpenResponseTimeModal();
                }
              }}
              className="p-5 rounded-2xl border border-teal-200 bg-gradient-to-br from-teal-50/90 via-white to-emerald-50/60 shadow-md hover:shadow-lg hover:border-teal-400 transition-all cursor-pointer group flex items-center justify-between gap-4 select-none col-span-2"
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

            {(() => {
              const hasFinancialArchive = Boolean(archiveSummary && archiveSummary.financialBatchCount > 0);
              const isCumulative = hasFinancialArchive && reconciliationMode === 'CUMULATIVE';
              const displayTransferred = isCumulative
                ? totalTransferred - (archiveSummary!.totalCarryForwardAmount || 0) + (archiveSummary!.archivedTotalTransferred || 0)
                : totalTransferred;
              const displayClosed = isCumulative
                ? totalClosed + (archiveSummary!.archivedTotalClosed || 0)
                : totalClosed;
              const displaySelisih = displayTransferred - displayClosed;

              return (
                <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm col-span-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap mb-3">
                    <div>
                      <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                        TOTAL REKONSILIASI KEUANGAN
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
                  <div className="grid grid-cols-2 gap-4 pt-3 border-t border-slate-100">
                    <div>
                      <span className="text-[10px] text-slate-400 block font-semibold uppercase tracking-wider">
                        Total Dana Ditransfer
                      </span>
                      <span className="text-sm font-bold font-display text-slate-850">{formatIDR(displayTransferred)}</span>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-400 block font-semibold uppercase tracking-wider">
                        Total Closing Terverifikasi
                      </span>
                      <span className="text-sm font-bold font-display text-emerald-600">{formatIDR(displayClosed)}</span>
                    </div>
                    <div className="col-span-2 pt-3 border-t border-slate-100 mt-1">
                      <span className="text-[9px] text-slate-400 block font-bold uppercase tracking-wider">
                        Selisih Operasional Belum Dilaporkan / Di Tangan Karyawan
                      </span>
                      <span className="text-base font-extrabold font-display text-amber-600 block mt-0.5">
                        {formatIDR(displaySelisih)}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      ) : (
        renderUserDashboardView()
      )}
    </>
  );
};
