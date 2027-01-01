/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { ArchiveRollupSummary, BudgetRequest, UsageReportItem, RequestStatus, UserActivity, UserProfile, ItemReviewHistory, Role } from '../../types';
import {
  isBbmRequest as isBbmRequestUtil,
  isSupervisorUser,
  getUnreportedTransferredRequests,
  evaluateUserMurniBlocking,
  getAllUserMurniOverrideSummaries,
  getOverrideTargetCandidates
} from '../../lib/uidMonitoringUtils';
import { classifyNonBbmVerifiedStatus } from '../../lib/nonBbmReceiptVerificationLogic';
import { isBbmItemVerified, resolveActiveBbmUsageItems } from '../../lib/bbmReceiptVerificationLogic';
import { fetchAllBbmUsageItems, getCachedAllBbmUsageItems, SPREADSHEET_ID } from '../../lib/googleApi';
import {
  Clock,
  CheckCircle2,
  AlertCircle,
  ShieldCheck,
  CalendarCheck,
  Fuel,
  Eye,
  ShieldAlert,
  Loader2,
  Trash2,
  RotateCcw,
  BellRing,
  Smartphone,
  TrendingUp,
  Receipt,
  KeyRound,
  Tags,
  Layers,
  Archive
} from 'lucide-react';

const AdminDatabaseToolsCard = lazy(() =>
  import('../AdminDatabaseToolsCard').then(m => ({ default: m.AdminDatabaseToolsCard }))
);
const AdminOnlineUsersCard = lazy(() =>
  import('../AdminOnlineUsersCard').then(m => ({ default: m.AdminOnlineUsersCard }))
);
const AdminExpenseCategoryTestModal = lazy(() =>
  import('../AdminExpenseCategoryTestModal').then(m => ({ default: m.AdminExpenseCategoryTestModal }))
);
const AdminKategoriLaporanModal = lazy(() =>
  import('../AdminKategoriLaporanModal').then(m => ({ default: m.AdminKategoriLaporanModal }))
);
const AdminArchiveModal = lazy(() =>
  import('../AdminArchiveModal').then(m => ({ default: m.AdminArchiveModal }))
);
const AdminOrphanCleanupModal = lazy(() =>
  import('../AdminOrphanCleanupModal').then(m => ({ default: m.AdminOrphanCleanupModal }))
);

const isBbmUsageItemCommon = (item: UsageReportItem) =>
  item.requestId.startsWith('BBMDS') ||
  item.requestId.startsWith('BBM_DurenSawit') ||
  item.requestId.startsWith('TFDS');

export interface AdminDashboardStatsData {
  totalUsers: number;
  staffCount: number;
  managerCount: number;
  financeCount: number;
  direkturCount: number;
  adminCount: number;
  mobileBindingCount: number;
  activeSubsUsersCount: number;
  todayBbmCount: number;
  todayBbmTotal: number;
  opBiasaCount: number;
  todayStr: string;
}

export interface AdminDashboardCardsProps {
  stats: AdminDashboardStatsData;
  userMurniMonitoringStats: {
    totalUnreportedCount: number;
    blockedCount: number;
  };
  requests: BudgetRequest[];
  usageItems: UsageReportItem[];
  activities: UserActivity[];
  email: string;
  token?: string | null;
  spreadsheetId?: string | null;
  driveFolderId?: string | null;
  onConfigUpdated?: (newSheetId: string, newFolderId: string) => void;
  onManageUsers?: () => void;
  onOpenUserDashboardPreview?: () => void;
  onOpenResponseTimeTable?: () => void;
  onOpenSharedReceipt?: () => void;
  onOpenUserUidMonitoring?: () => void;
  onOpenPushTest?: () => void;
  hasManualActivityHandler: boolean;
  hasPurgeOrphanHandler: boolean;
  onOpenBbmListModal?: () => void;
  onOpenBbmModal?: () => void;
  onOpenBackupVerification?: (initialTab?: 'BBM' | 'BACKUP') => void;
  onOpenNonBbmVerification?: () => void;
  syncedBbmItems?: UsageReportItem[] | null;
  onBbmItemsSynced?: (items: UsageReportItem[]) => void;
  onOpenActivities?: () => void;
  onOpenResponseTimeModal: () => void;
  onOpenUserUidMonitoringModal: () => void;
  onOpenManualActivityModal: () => void;
  onOpenReopenUidModal: () => void;
  profiles?: UserProfile[];
  histories?: ItemReviewHistory[];
  onOpenTransferOverrideModal?: () => void;
  isPurging: boolean;
  showPurgeConfirm: boolean;
  purgeMsg: string | null;
  onSetShowPurgeConfirm: (val: boolean) => void;
  onSetPurgeMsg: (val: string | null) => void;
  onHandlePurgeOrphan: () => void;
  formatIDR: (num: any) => string;
  renderVehicleFuelAnalysisCard: (cardId: string, extraClassName?: string) => React.ReactNode;
  archiveSummary?: ArchiveRollupSummary | null;
  onArchiveCompleted?: (updatedSummary: ArchiveRollupSummary) => void;
  onOrphanCleanupCompleted?: () => void;
}

export const AdminDashboardCards: React.FC<AdminDashboardCardsProps> = ({
  stats,
  userMurniMonitoringStats,
  requests,
  usageItems,
  activities,
  email,
  token,
  spreadsheetId,
  driveFolderId,
  onConfigUpdated,
  onManageUsers,
  onOpenUserDashboardPreview,
  onOpenResponseTimeTable,
  onOpenSharedReceipt,
  onOpenUserUidMonitoring,
  onOpenPushTest,
  hasManualActivityHandler,
  hasPurgeOrphanHandler,
  onOpenBbmListModal,
  onOpenBbmModal,
  onOpenBackupVerification,
  onOpenNonBbmVerification,
  syncedBbmItems = null,
  onBbmItemsSynced,
  onOpenActivities,
  onOpenResponseTimeModal,
  onOpenUserUidMonitoringModal,
  onOpenManualActivityModal,
  onOpenReopenUidModal,
  profiles = [],
  histories = [],
  onOpenTransferOverrideModal,
  isPurging,
  showPurgeConfirm,
  purgeMsg,
  onSetShowPurgeConfirm,
  onSetPurgeMsg,
  onHandlePurgeOrphan,
  formatIDR,
  renderVehicleFuelAnalysisCard,
  archiveSummary = null,
  onArchiveCompleted,
  onOrphanCleanupCompleted
}) => {
  const {
    totalUsers,
    staffCount,
    managerCount,
    financeCount,
    direkturCount,
    adminCount,
    mobileBindingCount,
    activeSubsUsersCount,
    todayBbmCount,
    todayBbmTotal,
    opBiasaCount,
    todayStr
  } = stats;

  const [isCategoryTestOpen, setIsCategoryTestOpen] = useState(false);
  const [isKategoriLaporanOpen, setIsKategoriLaporanOpen] = useState(false);
  const [isArchiveModalOpen, setIsArchiveModalOpen] = useState(false);
  const [isOrphanCleanupModalOpen, setIsOrphanCleanupModalOpen] = useState(false);
  const [localSyncedBbmItems, setLocalSyncedBbmItems] = useState<UsageReportItem[] | null>(null);

  const effectiveBbmSheetId = spreadsheetId || SPREADSHEET_ID;
  const hasBackupVerification = Boolean(onOpenBackupVerification);
  const effectiveServerBbmItems = onBbmItemsSynced ? syncedBbmItems : localSyncedBbmItems;

  useEffect(() => {
    if (!hasBackupVerification) return;
    let cancelled = false;
    fetchAllBbmUsageItems(effectiveBbmSheetId, false)
      .then(fetched => {
        if (cancelled) return;
        const hasVerifiedCache = getCachedAllBbmUsageItems(effectiveBbmSheetId) !== null;
        if (Array.isArray(fetched) && (hasVerifiedCache || fetched.length > 0)) {
          if (onBbmItemsSynced) {
            onBbmItemsSynced(fetched);
          } else {
            setLocalSyncedBbmItems(fetched);
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hasBackupVerification, effectiveBbmSheetId, onBbmItemsSynced]);

  const backupVerificationSummary = useMemo(() => {
    if (!onOpenBackupVerification) return null;
    const activeBbmItems = resolveActiveBbmUsageItems({
      usageItems,
      serverBbmItems: effectiveServerBbmItems,
      requests
    });
    const pendingBbmCount = activeBbmItems.filter(item => !isBbmItemVerified(item)).length;
    const pendingBackupCount = activities.filter(
      act => act.isBackup === true && act.backupVerified !== true
    ).length;
    return {
      pendingBbmCount,
      pendingBackupCount,
      totalPending: pendingBbmCount + pendingBackupCount
    };
  }, [onOpenBackupVerification, requests, usageItems, effectiveServerBbmItems, activities]);

  const nonBbmVerificationSummary = useMemo(() => {
    if (!onOpenNonBbmVerification) return null;
    const activeNonClosedReqIds = new Set(
      requests
        .filter(
          r =>
            r.status !== RequestStatus.CLOSED &&
            r.status !== RequestStatus.CANCELLED &&
            r.siteId !== 'ADJUSTMENT' &&
            !isBbmRequestUtil(r)
        )
        .map(r => r.id.trim().toUpperCase())
    );
    let mismatchCount = 0;
    let matchedCount = 0;
    let uncheckedCount = 0;
    for (const item of usageItems) {
      if (
        !item.isBBM &&
        !isBbmUsageItemCommon(item) &&
        (item.buktiUrl || item.buktiFileId) &&
        activeNonClosedReqIds.has((item.requestId || '').trim().toUpperCase())
      ) {
        const cat = classifyNonBbmVerifiedStatus(item.bbmVerified || item.nonBbmVerified);
        if (cat === 'UNCHECKED') uncheckedCount++;
        else if (cat === 'MATCHED') matchedCount++;
        else mismatchCount++;
      }
    }
    return { mismatchCount, matchedCount, uncheckedCount };
  }, [onOpenNonBbmVerification, requests, usageItems]);

  return (
    <>
      {/* Banner Administrator */}
      <div className="bg-gradient-to-r from-blue-900 via-indigo-900 to-slate-900 text-white p-5 rounded-2xl shadow-lg border border-blue-800/50">
        <div className="flex items-center justify-between">
          <div>
            <span className="text-[10px] font-bold tracking-widest text-blue-300 uppercase bg-blue-950/80 px-2.5 py-1 rounded-lg border border-blue-700/50">
              System Administrator
            </span>
            <h2 className="text-base font-display font-bold mt-2 text-white">Manajemen Pengguna &amp; Perangkat</h2>
            <p className="text-[11px] text-blue-200 mt-0.5">
              Kelola akun pengguna, reset Device ID mobile, atur role (Staff, Manager, Finance, Direktur, Admin) &amp; divisi.
            </p>
          </div>
          <div className="hidden sm:flex w-11 h-11 rounded-2xl bg-blue-500/20 border border-blue-400/30 items-center justify-center shrink-0">
            <ShieldCheck className="w-6 h-6 text-blue-300" />
          </div>
        </div>
      </div>

      {/* Kartu Real-Time Monitoring User Online (Eksklusif Administrator) */}
      <Suspense fallback={null}>
        <AdminOnlineUsersCard currentAdminEmail={email} />
      </Suspense>

      {/* Primary Action Card: Kelola User */}
      {onManageUsers && (
        <div
          onClick={onManageUsers}
          className="p-5 rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50/80 via-white to-blue-50/50 shadow-md hover:shadow-lg hover:border-indigo-400 transition-all cursor-pointer group flex items-center justify-between gap-4"
          id="admin-manage-users-card"
        >
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-indigo-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-indigo-200 group-hover:scale-105 transition-transform">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <div>
              <h3 className="font-display font-bold text-slate-900 text-sm group-hover:text-indigo-600 transition-colors flex items-center gap-2">
                Kelola User / Pengguna System
              </h3>
              <p className="text-[11px] text-slate-500 font-medium mt-0.5">
                Tambah user baru, edit akun, atasi reset Device ID, ubah role &amp; relasi manager.
              </p>
            </div>
          </div>
          <div className="w-8 h-8 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
            &rarr;
          </div>
        </div>
      )}

      {/* Shortcut Card: Intip Dashboard & Status UID User */}
      {onOpenUserDashboardPreview && (
        <div
          onClick={onOpenUserDashboardPreview}
          className="p-5 rounded-2xl border border-purple-200 bg-gradient-to-br from-purple-50/90 via-white to-indigo-50/60 shadow-md hover:shadow-lg hover:border-purple-400 transition-all cursor-pointer group flex items-center justify-between gap-4"
          id="admin-preview-user-dashboard-card"
        >
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-purple-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-purple-200 group-hover:scale-105 transition-transform">
              <Eye className="w-6 h-6" />
            </div>
            <div>
              <h3 className="font-display font-bold text-slate-900 text-sm group-hover:text-purple-600 transition-colors flex items-center gap-2">
                Pintasan Dashboard &amp; Status UID User
              </h3>
              <p className="text-[11px] text-slate-500 font-medium mt-0.5">
                Pilih akun pengguna untuk melihat statistik, saldo operasional, task &amp; status UID sama seperti user terpilih.
              </p>
            </div>
          </div>
          <div className="w-8 h-8 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
            &rarr;
          </div>
        </div>
      )}

      {/* Administrator Kartu Pintasan: Tabel Response Waktu Pengajuan & Transfer */}
      <div
        id="admin-response-time-shortcut-card"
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
        title="Klik untuk membuka Tabel Response Waktu Pengajuan & Persetujuan (SLA)"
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

      {/* Administrator Kartu Monitoring UID User Murni */}
      {(() => {
        // Compute exact deduplicated summary matching UserUidMonitoringModal (>= 1 UID rule, excluding USER-SUPERVISOR)
        const hasProfiles = profiles.length > 0;
        const uniqueUserMap = new Map<string, UserProfile>();
        let supervisorCount = 0;
        for (const p of profiles) {
          const r = (p.role || '').toUpperCase();
          const emailKey = (p.email || '').trim().toLowerCase();
          if ((r !== Role.USER && r !== 'USER') || !emailKey) continue;
          if (!uniqueUserMap.has(emailKey)) {
            uniqueUserMap.set(emailKey, p);
          }
        }
        let blockedCount = 0;
        let totalUnreportedCount = 0;
        let totalUserMurni = 0;
        if (hasProfiles) {
          for (const [emailKey, p] of uniqueUserMap.entries()) {
            if (isSupervisorUser(p)) {
              supervisorCount++;
              continue;
            }
            totalUserMurni++;
            const unreported = getUnreportedTransferredRequests(emailKey, requests, usageItems);
            const evaluation = evaluateUserMurniBlocking(unreported);
            totalUnreportedCount += evaluation.count;
            if (evaluation.isBlocked) {
              blockedCount++;
            }
          }
        } else {
          blockedCount = userMurniMonitoringStats.blockedCount;
          totalUnreportedCount = userMurniMonitoringStats.totalUnreportedCount;
        }

        return (
          <div
            id="admin-user-uid-monitoring-card"
            className="p-4 sm:p-5 rounded-2xl border border-slate-200 bg-white shadow-sm flex flex-col justify-between"
          >
            <div className="flex items-start gap-3.5">
              <div className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 shadow-sm ${
                blockedCount > 0 ? 'bg-amber-50 text-amber-600' : 'bg-emerald-50 text-emerald-600'
              }`}>
                <ShieldAlert className={`w-6 h-6 ${blockedCount > 0 ? 'text-amber-600' : 'text-emerald-600'}`} />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="font-display font-bold text-slate-900 text-sm">Monitoring UID User Murni</h3>
                  <span
                    className={`text-[9px] font-bold px-2 py-0.5 rounded-full ${
                      blockedCount > 0
                        ? 'bg-rose-100 text-rose-800'
                        : 'bg-emerald-100 text-emerald-800'
                    }`}
                  >
                    {blockedCount > 0 ? `${blockedCount} User Dibatasi` : 'Normal (0 Dibatasi)'}
                  </span>
                  {totalUnreportedCount > 0 && (
                    <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">
                      {totalUnreportedCount} UID Belum Lapor
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 font-medium mt-1">
                  Daftar status UID yang sudah ditransfer &amp; belum dilaporkan untuk User Murni non-Supervisor (&ge; 1 UID membatasi pengajuan &amp; transfer Finance).
                </p>
                {hasProfiles && (
                  <p className="text-[10px] text-slate-400 font-medium mt-1">
                    {totalUserMurni} User Murni dipantau
                    {supervisorCount > 0 ? ` · ${supervisorCount} Supervisor dikecualikan` : ''}
                  </p>
                )}
              </div>
            </div>

            <div className="mt-3.5 pt-3 border-t border-slate-100 flex items-center justify-end">
              <button
                type="button"
                onClick={onOpenUserUidMonitoring || onOpenUserUidMonitoringModal}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 active:scale-95 text-indigo-700 text-xs font-bold transition-all cursor-pointer border border-indigo-200/80 shadow-2xs"
              >
                <span>Buka Form</span>
                <span className="font-bold text-xs">&rarr;</span>
              </button>
            </div>
          </div>
        );
      })()}

      {/* Administrator Kartu Blast Notifikasi */}
      {onOpenPushTest && (
        <div
          id="admin-blast-notification-card"
          onClick={onOpenPushTest}
          className="p-5 rounded-2xl border border-sky-200 bg-gradient-to-br from-sky-50/90 via-white to-indigo-50/50 shadow-md hover:shadow-lg hover:border-sky-400 transition-all cursor-pointer group flex items-center justify-between gap-4 select-none"
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onOpenPushTest();
            }
          }}
          title="Klik untuk membuka Form Blast Notifikasi Pengguna"
        >
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-sky-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-sky-200 group-hover:scale-105 transition-transform">
              <BellRing className="w-6 h-6 animate-pulse" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-display font-bold text-slate-900 text-sm group-hover:text-sky-600 transition-colors">
                  Kartu Blast Notifikasi
                </h3>
                <span className="text-[9px] font-medium bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full border border-emerald-200 flex items-center gap-1">
                  <Smartphone className="w-3 h-3 text-emerald-600" />
                  {activeSubsUsersCount} Akun Terhubung
                </span>
              </div>
              <p className="text-[11px] text-slate-500 font-medium mt-1">
                Kirimkan pesan blast push notifikasi ke satu, beberapa, atau seluruh user pilihan dalam sistem.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="hidden sm:inline-block text-xs font-semibold text-sky-700 group-hover:text-sky-900 transition-colors">
              Buka Form Blast
            </span>
            <div className="w-8 h-8 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
              &rarr;
            </div>
          </div>
        </div>
      )}

      {/* Administrator Kartu Tools Database (Backup & Switch Database) */}
      <Suspense fallback={null}>
        <AdminDatabaseToolsCard
          token={token}
          spreadsheetId={spreadsheetId}
          driveFolderId={driveFolderId}
          adminEmail={email}
          onConfigUpdated={onConfigUpdated}
          onMasterCacheRefreshed={onOrphanCleanupCompleted}
        />
      </Suspense>

      {/* Administrator Kartu Pengarsipan Database (Finansial & Non-Finansial - Eksklusif Role Administrator) */}
      <div
        id="admin-database-archiving-card"
        onClick={() => setIsArchiveModalOpen(true)}
        className="p-5 rounded-2xl border border-emerald-200 bg-gradient-to-br from-emerald-50/85 via-white to-indigo-50/50 shadow-md hover:shadow-lg hover:border-emerald-400 transition-all cursor-pointer group flex items-center justify-between gap-4 select-none"
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setIsArchiveModalOpen(true);
          }
        }}
        title="Buka Manajemen Pengarsipan Database (Finansial & Non-Finansial)"
      >
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-emerald-600 to-teal-700 text-white flex items-center justify-center shrink-0 shadow-md shadow-emerald-200 group-hover:scale-105 transition-transform">
            <Archive className="w-6 h-6" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-display font-bold text-slate-900 text-sm group-hover:text-emerald-700 transition-colors">
                Pengarsipan Database (Finansial &amp; Non-Finansial)
              </h3>
              <span className="text-[9px] font-bold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full border border-emerald-200">
                Khusus Administrator
              </span>
              {archiveSummary && (archiveSummary.financialBatchCount + archiveSummary.nonFinancialBatchCount) > 0 && (
                <span className="text-[9px] font-bold bg-indigo-100 text-indigo-800 px-2 py-0.5 rounded-full border border-indigo-200">
                  {archiveSummary.financialBatchCount} Finansial · {archiveSummary.nonFinancialBatchCount} Non-Finansial
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-500 font-medium mt-0.5">
              Arsipkan log Non-Finansial (&gt;60 hari) dan tutup buku Finansial (CLOSED/CANCELLED &gt;60 hari) dengan verifikasi Zero-Diff &amp; Opsi B Roll-up.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden sm:inline-block text-xs font-semibold text-emerald-700 group-hover:text-emerald-900 transition-colors">
            Kelola Arsip
          </span>
          <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
            &rarr;
          </div>
        </div>
      </div>

      {isArchiveModalOpen && (
        <Suspense fallback={null}>
          <AdminArchiveModal
            isOpen={isArchiveModalOpen}
            onClose={() => setIsArchiveModalOpen(false)}
            spreadsheetId={spreadsheetId}
            initialSummary={archiveSummary}
            formatIDR={formatIDR}
            onArchiveCompleted={onArchiveCompleted}
          />
        </Suspense>
      )}

      {/* Administrator Kartu Manual Activity Report (Input Kegiatan Susulan) */}
      {hasManualActivityHandler && (
        <div
          onClick={onOpenManualActivityModal}
          className="p-5 rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50/90 via-white to-blue-50/60 shadow-md hover:shadow-lg hover:border-indigo-400 transition-all cursor-pointer group flex items-center justify-between gap-4"
          id="admin-manual-activity-report-card"
        >
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-indigo-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-indigo-200 group-hover:scale-105 transition-transform">
              <CalendarCheck className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-display font-bold text-slate-900 text-sm group-hover:text-indigo-600 transition-colors">
                  Manual Activity Report
                </h3>
              </div>
              <p className="text-[11px] text-slate-500 font-medium mt-0.5">
                Input susulan foto &amp; log kegiatan harian untuk staf/pengguna yang berhalangan atau lupa mengambil data di lapangan.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="hidden sm:inline-block text-xs font-semibold text-indigo-700 group-hover:text-indigo-900 transition-colors">
              Buka Form
            </span>
            <div className="w-8 h-8 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
              &rarr;
            </div>
          </div>
        </div>
      )}

      {/* Card: Reopen UID (Mengubah status CLOSED menjadi REPORTING) */}
      <div
        onClick={onOpenReopenUidModal}
        className="p-5 rounded-2xl border border-amber-200 bg-gradient-to-br from-amber-50/90 via-white to-orange-50/50 shadow-md hover:shadow-lg hover:border-amber-400 transition-all cursor-pointer group flex items-center justify-between gap-4"
        id="admin-reopen-uid-card"
      >
        <div className="flex items-center gap-3.5">
          <div className="w-12 h-12 rounded-2xl bg-amber-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-amber-200 group-hover:scale-105 transition-transform">
            <RotateCcw className="w-6 h-6" />
          </div>
          <div>
            <h3 className="font-display font-bold text-slate-900 text-sm group-hover:text-amber-600 transition-colors">
              Reopen UID
            </h3>
            <p className="text-[11px] text-slate-500 font-medium mt-0.5">
              Buka kembali status UID CLOSED menjadi REPORTING khusus UID Pengajuan (prefix OP-).
            </p>
          </div>
        </div>
        <div className="w-8 h-8 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
          &rarr;
        </div>
      </div>

      {/* Card: Pengecualian Transfer Sekali Pakai (Khusus Administrator - Opsi A) */}
      {onOpenTransferOverrideModal && (() => {
        const eligibleBlockedCount = getOverrideTargetCandidates(profiles, requests, usageItems, histories).length;
        const activeOverrideCount = getAllUserMurniOverrideSummaries(profiles, requests, usageItems, histories).filter(
          s => s.overrideInfo.status === 'ACTIVE'
        ).length;
        return (
          <div
            onClick={onOpenTransferOverrideModal}
            className="p-5 rounded-2xl border border-violet-200 bg-gradient-to-br from-violet-50/90 via-white to-indigo-50/60 shadow-md hover:shadow-lg hover:border-violet-400 transition-all cursor-pointer group flex items-center justify-between gap-4"
            id="admin-transfer-override-card"
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenTransferOverrideModal();
              }
            }}
          >
            <div className="flex items-center gap-3.5">
              <div className="w-12 h-12 rounded-2xl bg-violet-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-violet-200 group-hover:scale-105 transition-transform">
                <KeyRound className="w-6 h-6" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="font-display font-bold text-slate-900 text-sm group-hover:text-violet-700 transition-colors">
                    Pengecualian Transfer (Sekali Pakai)
                  </h3>
                  {activeOverrideCount > 0 && (
                    <span className="text-[9px] font-bold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full border border-emerald-200">
                      {activeOverrideCount} Aktif
                    </span>
                  )}
                  {eligibleBlockedCount > 0 && (
                    <span className="text-[9px] font-bold bg-rose-100 text-rose-700 px-2 py-0.5 rounded-full border border-rose-200">
                      {eligibleBlockedCount} Terblokir
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 font-medium mt-0.5">
                  Buka blokir aturan User Murni sekali pakai untuk 1 UID tertentu agar Finance dapat mentransfer (dengan batas waktu opsional).
                </p>
              </div>
            </div>
            <div className="w-8 h-8 rounded-xl bg-violet-50 text-violet-600 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
              &rarr;
            </div>
          </div>
        );
      })()}

      {/* Card: Pembersihan Orphan Data & Baris Kosong di Tengah Sheet */}
      <div
        className="p-4 sm:p-5 rounded-2xl border border-rose-100 bg-white shadow-sm flex flex-col gap-3 transition-all"
        id="admin-orphan-cleanup-card"
      >
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <div>
            <h3 className="font-display font-bold text-slate-800 text-sm flex items-center gap-2 flex-wrap">
              <Trash2 className="w-4 h-4 text-rose-500 shrink-0" />
              <span>Pembersihan Orphan Data &amp; Baris Kosong</span>
              <span className="text-[9px] font-bold bg-rose-50 text-rose-700 px-2 py-0.5 rounded-md border border-rose-200 uppercase tracking-wider">
                Live Sheets · 2-Tahap
              </span>
            </h3>
            <p className="text-[11px] text-slate-500 font-medium mt-0.5 leading-relaxed">
              Pindai &amp; bersihkan orphan pada <span className="font-semibold text-slate-700">Laporan</span>,{' '}
              <span className="font-semibold text-slate-700">ItemReviewHistory</span>, dan{' '}
              <span className="font-semibold text-slate-700">KategoriLaporan</span>, padatkan baris kosong di tengah, serta pangkas baris kosong berlebih di bawah 6 tab operasional (sisakan 200 baris buffer).
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              onSetPurgeMsg(null);
              setIsOrphanCleanupModalOpen(true);
            }}
            className="py-2 px-3.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200/80 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-all cursor-pointer shrink-0 shadow-sm"
            id="btn-admin-bersihkan-orphan-data"
          >
            <Trash2 className="w-4 h-4 text-rose-600" />
            <span>Pindai &amp; Bersihkan</span>
          </button>
        </div>

        {/* Result / notification message */}
        {purgeMsg && (
          <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 text-xs flex items-center justify-between gap-2 animate-fade-in">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span className="font-medium">{purgeMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => onSetPurgeMsg(null)}
              className="text-emerald-600 hover:text-emerald-800 text-xs font-bold px-1.5 py-0.5 rounded cursor-pointer"
            >
              &times;
            </button>
          </div>
        )}
      </div>

      {isOrphanCleanupModalOpen && (
        <Suspense fallback={null}>
          <AdminOrphanCleanupModal
            isOpen={isOrphanCleanupModalOpen}
            onClose={() => setIsOrphanCleanupModalOpen(false)}
            spreadsheetId={spreadsheetId}
            formatIDR={formatIDR}
            onCleanupCompleted={(res) => {
              const dupPart =
                res.totalExactDuplicatesRemoved > 0
                  ? `, ${res.totalExactDuplicatesRemoved.toLocaleString('id-ID')} duplikat identik`
                  : '';
              const trimPart =
                (res.totalTrailingEmptyRowsTrimmed || 0) > 0
                  ? `, serta memangkas ${res.totalTrailingEmptyRowsTrimmed.toLocaleString('id-ID')} baris kosong di bawah (hemat ±${(res.totalCellsFreed || 0).toLocaleString('id-ID')} sel)`
                  : '';
              onSetPurgeMsg(
                `Berhasil membersihkan ${res.totalOrphansRemoved.toLocaleString('id-ID')} baris orphan, ${res.totalEmptyRowsRemoved.toLocaleString('id-ID')} baris kosong di tengah${dupPart}${trimPart} pada ${res.modifiedTabCount} tab (${res.totalWriteRequestsUsed} write API).`
              );
              if (onOrphanCleanupCompleted) {
                onOrphanCleanupCompleted();
              }
            }}
          />
        </Suspense>
      )}

      {/* Stats Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">TOTAL PENGGUNA</p>
          <p className="text-2xl font-display font-bold text-slate-900 mt-1">
            {totalUsers} <span className="text-xs text-slate-400 font-normal">Akun</span>
          </p>
          <p className="text-[10px] text-slate-400 mt-1">Terdaftar dalam database</p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">STAFF &amp; MANAGER</p>
          <div className="flex items-baseline gap-2 mt-1">
            <span className="text-xl font-display font-bold text-indigo-600">
              {staffCount} <span className="text-[10px] text-slate-400">Staff</span>
            </span>
            <span className="text-xl font-display font-bold text-emerald-600">
              {managerCount} <span className="text-[10px] text-slate-400">Manager</span>
            </span>
          </div>
          <p className="text-[10px] text-slate-400 mt-1">Struktur operasional</p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm col-span-2 sm:col-span-1">
          <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">PERANGKAT MOBILE</p>
          <p className="text-2xl font-display font-bold text-purple-600 mt-1">
            {mobileBindingCount} <span className="text-xs text-slate-400 font-normal">Perangkat</span>
          </p>
          <p className="text-[10px] text-slate-400 mt-1">Wajib HP / Device ID terikat</p>
        </div>
      </div>

      {/* Role Distribution Summary */}
      <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-2.5">
        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">SEBARAN ROLE SISTEM</p>
        <div className="grid grid-cols-5 gap-2 pt-2 border-t border-slate-100 text-center">
          <div className="p-2 bg-slate-50 rounded-xl">
            <span className="text-[9px] text-slate-400 font-bold block">STAFF</span>
            <span className="text-sm font-bold text-indigo-600">{staffCount}</span>
          </div>
          <div className="p-2 bg-slate-50 rounded-xl">
            <span className="text-[9px] text-slate-400 font-bold block">MANAGER</span>
            <span className="text-sm font-bold text-emerald-600">{managerCount}</span>
          </div>
          <div className="p-2 bg-slate-50 rounded-xl">
            <span className="text-[9px] text-slate-400 font-bold block">FINANCE</span>
            <span className="text-sm font-bold text-red-600">{financeCount}</span>
          </div>
          <div className="p-2 bg-slate-50 rounded-xl">
            <span className="text-[9px] text-slate-400 font-bold block">DIREKTUR</span>
            <span className="text-sm font-bold text-purple-600">{direkturCount}</span>
          </div>
          <div className="p-2 bg-slate-50 rounded-xl">
            <span className="text-[9px] text-slate-400 font-bold block">ADMIN</span>
            <span className="text-sm font-bold text-blue-600">{adminCount}</span>
          </div>
        </div>
      </div>

      {/* Kartu BBM Duren Sawit (Administrator) */}
      <div
        onClick={onOpenBbmListModal || onOpenBbmModal}
        className="bg-gradient-to-r from-amber-500/10 via-amber-50/80 to-orange-50/80 border border-amber-200/90 rounded-2xl p-4 shadow-sm hover:border-amber-400 hover:shadow-md transition-all cursor-pointer flex items-center justify-between gap-3 group"
        id="administrator-bbm-card"
      >
        <div className="flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0 shadow-md shadow-amber-200/60 group-hover:scale-105 transition-transform">
            <Fuel className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h4 className="font-display font-bold text-xs text-slate-800 group-hover:text-amber-900 transition-colors">
                Pengisian BBM Duren Sawit
              </h4>
              <span className="text-[9px] font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded-md uppercase tracking-wider">
                Seluruh UID
              </span>
            </div>
            <p className="text-[10px] text-slate-500 font-medium mt-0.5">
              Pengisian hari ini ({todayStr}): <span className="font-bold text-slate-800">{todayBbmCount} transaksi ({formatIDR(todayBbmTotal)})</span>. Klik untuk lihat daftar &amp; filter tanggal.
            </p>
          </div>
        </div>
        <div className="w-8 h-8 rounded-xl bg-amber-100/80 text-amber-800 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
          &rarr;
        </div>
      </div>

      {/* Kartu Analisis Pemakaian BBM Kendaraan & Backup Genset (Administrator) */}
      {renderVehicleFuelAnalysisCard('administrator-vehicle-fuel-analysis-card')}

      {/* Kartu Verifikasi Pengisian BBM & Backup Genset (Khusus Administrator) */}
      {onOpenBackupVerification && backupVerificationSummary && (
        <div
          className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm space-y-3"
          id="administrator-backup-verification-card"
        >
          <div className="flex items-center gap-3.5 min-w-0">
            <div
              className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 shadow-sm ${
                backupVerificationSummary.totalPending > 0
                  ? 'bg-emerald-600 text-white'
                  : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
              }`}
            >
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h4 className="font-display font-bold text-xs text-slate-900">
                Verifikasi Pengisian BBM &amp; Backup Genset
              </h4>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Tinjau dan verifikasi laporan pengisian BBM yang belum Verified serta aktivitas Backup Genset.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
            {/* Menu 1: Verifikasi Pengisian BBM */}
            <button
              type="button"
              onClick={() => onOpenBackupVerification('BBM')}
              className="w-full text-left bg-amber-50/50 hover:bg-amber-50 border border-amber-200/80 hover:border-amber-400 rounded-xl px-3.5 py-2.5 transition-all cursor-pointer flex items-center justify-between gap-2.5 group"
              id="administrator-bbm-verification-menu-btn"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                  <Fuel className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="font-display font-bold text-xs text-slate-900 group-hover:text-amber-900 truncate">
                    Verifikasi Pengisian BBM
                  </div>
                  <span
                    className={`inline-block mt-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded tabular-nums ${
                      backupVerificationSummary.pendingBbmCount > 0
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-emerald-100 text-emerald-800'
                    }`}
                  >
                    {backupVerificationSummary.pendingBbmCount > 0
                      ? `${backupVerificationSummary.pendingBbmCount} Belum Verified`
                      : 'Semua Terverifikasi'}
                  </span>
                </div>
              </div>
              <span className="text-amber-700 font-bold text-xs shrink-0 group-hover:translate-x-0.5 transition-transform">
                &rarr;
              </span>
            </button>

            {/* Menu 2: Verifikasi Backup Genset */}
            <button
              type="button"
              onClick={() => onOpenBackupVerification('BACKUP')}
              className="w-full text-left bg-emerald-50/40 hover:bg-emerald-50 border border-emerald-200/80 hover:border-emerald-400 rounded-xl px-3.5 py-2.5 transition-all cursor-pointer flex items-center justify-between gap-2.5 group"
              id="administrator-backup-verification-menu-btn"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="font-display font-bold text-xs text-slate-900 group-hover:text-emerald-900 truncate">
                    Verifikasi Backup Genset
                  </div>
                  <span
                    className={`inline-block mt-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded tabular-nums ${
                      backupVerificationSummary.pendingBackupCount > 0
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-emerald-100 text-emerald-800'
                    }`}
                  >
                    {backupVerificationSummary.pendingBackupCount > 0
                      ? `${backupVerificationSummary.pendingBackupCount} Belum Diverifikasi`
                      : 'Semua Terverifikasi'}
                  </span>
                </div>
              </div>
              <span className="text-emerald-700 font-bold text-xs shrink-0 group-hover:translate-x-0.5 transition-transform">
                &rarr;
              </span>
            </button>
          </div>
        </div>
      )}

      {/* Kartu Percobaan Cek Nota Non-BBM AI (Eksklusif Role Administrator) */}
      {onOpenNonBbmVerification && nonBbmVerificationSummary && (
        <div
          onClick={onOpenNonBbmVerification}
          className="bg-gradient-to-r from-indigo-50/90 via-white to-slate-50 border border-indigo-200/90 hover:border-indigo-400 rounded-2xl p-4 shadow-sm hover:shadow-md transition-all cursor-pointer flex items-center justify-between gap-3 group"
          id="administrator-non-bbm-verification-card"
        >
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-indigo-200/60 group-hover:scale-105 transition-transform">
              <Receipt className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h4 className="font-display font-bold text-xs text-slate-900 group-hover:text-indigo-900 transition-colors">
                  Verifikasi Nota Non-BBM (AI)
                </h4>
                <span className="text-[9px] font-bold text-indigo-800 bg-indigo-100 px-2 py-0.5 rounded-md uppercase tracking-wider">
                  Khusus Administrator
                </span>
              </div>
              <p className="text-[10px] text-slate-500 mt-0.5">
                Pengecekan nominal nota tunggal &amp; campuran (cetak &amp; tulis tangan), tersimpan di kolom BBMVerified.
              </p>
              <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-md tabular-nums ${
                    nonBbmVerificationSummary.mismatchCount > 0
                      ? 'bg-rose-100 text-rose-800'
                      : 'bg-slate-100 text-slate-600'
                  }`}
                >
                  {nonBbmVerificationSummary.mismatchCount} Selisih / Gagal
                </span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 tabular-nums">
                  {nonBbmVerificationSummary.matchedCount} Sesuai
                </span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 tabular-nums">
                  {nonBbmVerificationSummary.uncheckedCount} Belum Dicek
                </span>
              </div>
            </div>
          </div>
          <div className="w-8 h-8 rounded-xl bg-indigo-100/80 text-indigo-800 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
            &rarr;
          </div>
        </div>
      )}

      {/* Kartu Uji Skema Kategori Baku Lapis 1 (Read-Only, 0 Kuota AI) */}
      <div
        onClick={() => setIsCategoryTestOpen(true)}
        className="bg-gradient-to-r from-teal-50/90 via-white to-emerald-50/70 border border-teal-200/90 hover:border-teal-400 rounded-2xl p-4 shadow-sm hover:shadow-md transition-all cursor-pointer flex items-center justify-between gap-3 group"
        id="administrator-category-layer1-test-card"
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setIsCategoryTestOpen(true);
          }
        }}
      >
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-teal-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-teal-200/60 group-hover:scale-105 transition-transform">
            <Tags className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h4 className="font-display font-bold text-xs text-slate-900 group-hover:text-teal-900 transition-colors">
                Uji Skema Kategori Nota (Teks Lapis 1)
              </h4>
              <span className="text-[9px] font-bold text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded-md uppercase tracking-wider">
                Baca Saja · 0 Kuota AI
              </span>
            </div>
            <p className="text-[10px] text-slate-500 mt-0.5">
              Simulasi pengelompokan {usageItems.length.toLocaleString('id-ID')} item laporan ke 10 kategori baku (BBM, Toll, Parkir, Akses, dll.) tanpa mengubah data yang ada.
            </p>
          </div>
        </div>
        <div className="w-8 h-8 rounded-xl bg-teal-100/80 text-teal-800 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
          &rarr;
        </div>
      </div>

      {isCategoryTestOpen && (
        <Suspense fallback={null}>
          <AdminExpenseCategoryTestModal
            isOpen={isCategoryTestOpen}
            onClose={() => setIsCategoryTestOpen(false)}
            usageItems={usageItems}
            requests={requests}
            formatIDR={formatIDR}
          />
        </Suspense>
      )}

      {/* Kartu Rekap Live Sheet KategoriLaporan (Item Baru) */}
      <div
        onClick={() => setIsKategoriLaporanOpen(true)}
        className="bg-gradient-to-r from-indigo-50/90 via-white to-violet-50/70 border border-indigo-200/90 hover:border-indigo-400 rounded-2xl p-4 shadow-sm hover:shadow-md transition-all cursor-pointer flex items-center justify-between gap-3 group"
        id="administrator-kategori-laporan-card"
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setIsKategoriLaporanOpen(true);
          }
        }}
      >
        <div className="flex items-center gap-3.5 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-indigo-200/60 group-hover:scale-105 transition-transform">
            <Layers className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h4 className="font-display font-bold text-xs text-slate-900 group-hover:text-indigo-900 transition-colors">
                Rekap KategoriLaporan (Item Baru)
              </h4>
              <span className="text-[9px] font-bold text-indigo-800 bg-indigo-100 px-2 py-0.5 rounded-md uppercase tracking-wider">
                Sheet Terpisah · On-Demand
              </span>
            </div>
            <p className="text-[10px] text-slate-500 mt-0.5">
              Pantau pemecahan kategori item laporan baru, cek status Selisih / Perlu Cek, export CSV, dan koreksi manual.
            </p>
          </div>
        </div>
        <div className="w-8 h-8 rounded-xl bg-indigo-100/80 text-indigo-800 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform font-bold text-xs">
          &rarr;
        </div>
      </div>

      {isKategoriLaporanOpen && (
        <Suspense fallback={null}>
          <AdminKategoriLaporanModal
            isOpen={isKategoriLaporanOpen}
            onClose={() => setIsKategoriLaporanOpen(false)}
            spreadsheetId={spreadsheetId}
            usageItems={usageItems}
            requests={requests}
            profiles={profiles}
            formatIDR={formatIDR}
          />
        </Suspense>
      )}

      {/* Kartu Activity User (Log Kegiatan) */}
      {onOpenActivities && (
        <div
          onClick={onOpenActivities}
          className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm hover:border-indigo-300 transition-all cursor-pointer flex items-center justify-between"
        >
          <div>
            <p className="text-[10px] font-bold text-slate-400 tracking-widest uppercase">LOG KEGIATAN OPERASIONAL</p>
            <h4 className="font-display font-bold text-xs text-slate-800 mt-1">Lihat Activity Log Seluruh User</h4>
            <p className="text-[10px] text-slate-400 mt-0.5">Monitoring lokasi GPS &amp; abnormal check-in kegiatan lapangan</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
            <CalendarCheck className="w-5 h-5" />
          </div>
        </div>
      )}
    </>
  );
};
