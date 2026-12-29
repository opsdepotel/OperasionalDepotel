/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback, useMemo, useDeferredValue, lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { useBackHandler } from './hooks/useBackHandler';
import { User } from 'firebase/auth';
import { initAuth, logout, isGoogleTokenExpired, isPersonalGoogleSession } from './lib/firebase';
import { useUserPresenceHeartbeat, markCurrentUserOffline } from './lib/presenceService';
import { fetchServiceAccountToken, isServiceAccountTokenExpired, submitActivityViaServer } from './lib/serviceAccountClient';
import firebaseConfig from '../firebase-applet-config.json';
import {
  canUserDeleteOpUsageItem,
  resolveOpStatusAfterAllItemsDeleted
} from './lib/opItemDeleteLogic';
import {
  getOfflineTalanganRequests,
  removeOfflineTalanganRequest,
  getOfflineUsageItems,
  removeOfflineUsageItem,
  getOfflineBbmRefills,
  removeOfflineBbmRefill,
  dataURLtoFile,
  OfflineTalanganRequest,
  OfflineUsageItem,
  OfflineBbmRefill
} from './lib/offlineReportStorage';
import {
  findOrCreateDatabase,
  findOrCreateFolder,
  fetchAllDatabaseTables,
  FetchAllDatabaseTablesOptions,
  fetchHistoryForUid,
  fetchBudgetRequests,
  fetchBudgetRequestById,
  fetchUsageItems,
  fetchUsageItemsForUid,
  fetchProfiles,
  defaultRequests,
  defaultUsageItems,
  createBudgetRequest,
  updateBudgetRequest,
  createUsageItem,
  updateUsageItem,
  batchUpdateUsageItems,
  deleteUsageItem,
  deleteBudgetRequest,
  saveUserProfile,
  uploadReceiptFile,
  uploadBase64Image,
  fetchSites,
  fetchUserActivities,
  createUserActivity,
  updateUserActivity,
  fetchResetDeviceLogs,
  createResetDeviceLog,
  fetchItemReviewHistories,
  fetchActiveItemReviewHistories,
  createItemReviewHistory,
  createBatchItemReviewHistories,
  purgeOrphanItemReviewHistories,
  generateUniqueUID,
  parseNumericValue,
  formatDivisiSubDivisi,
  mergeUserProfiles,
  SPREADSHEET_ID,
  DRIVE_FOLDER_ID,
  fetchGlobalConfig,
  invalidateClientActiveHistoriesCache,
  invalidateUidReviewHistoryCache,
  invalidateClosedUsageItemsCache,
  updateCachedBbmUsageItemInPlace,
  updateCachedNonBbmUsageItemInPlace,
  fetchAllBbmUsageItems,
  syncDevicePermissionLogIfChanged
} from './lib/googleApi';
import { compressTransferReceiptFile } from './lib/imageCompression';
import { triggerPostSaveBbmVerification } from './lib/bbmReceiptVerifier';
import { triggerPostSaveNonBbmVerification } from './lib/nonBbmReceiptVerifier';
import { triggerKategoriLaporanSyncForItem, triggerKategoriLaporanDelete } from './lib/kategoriLaporanClient';
import { BbmVehicleType } from './lib/bbmReceiptVerificationLogic';
import { summarizeUidReceiptAiChecks } from './lib/userReceiptAiSummary';
import { sanitizePlatNomor, buildKnownPlatIndex } from './lib/platNomorUtils';
import { BudgetRequest, UsageReportItem, UserProfile, Role, RequestStatus, ItemStatus, SiteInfo, UserActivity, ResetDeviceLog, ItemReviewHistory, ArchiveRollupSummary, ArchivedBudgetRequestRecord, formatTimestamp } from './types';
import { fetchArchiveSummary, searchArchivedFinancial, fetchArchivedRequestDetail, clearArchiveClientCache } from './lib/archiveClient';
import { validateDeviceAccessAndBind, requestPersistentStorage, isMobileDevice, generateHardwareFingerprint, isCurrentDeviceValidForUserSync, getBrowserAgnosticHardwareSignature } from './lib/deviceUtils';
import { safeSetItem, safeSetJson } from './lib/storage';
import {
  getStoredSessionToken,
  storeSessionToken,
  clearStoredSession,
  decodeClientSessionPayload,
  verifySessionWithServer,
  LOGGED_IN_USER_KEY
} from './lib/sessionClient';

// Components (eagerly loaded for first paint & auth shell)
import { Header } from './components/Header';
import { FormProgressOverlay } from './components/FormProgressOverlay';
import { AppLoginForm } from './components/AppLoginForm';
import { PwaInstallBanner } from './components/PwaInstallBanner';
import { SharedReceiptRecord, getLatestSharedReceipt, deleteSharedReceipt, clearAllSharedReceipts } from './lib/sharedReceiptStorage';
import type { ManualActivitySubmitData } from './components/AdminManualActivityModal';
import {
  checkUserMurniSubmissionStatus,
  checkUserMurniTransferGuard,
  encodeOverrideExpiryKeterangan
} from './lib/uidMonitoringUtils';
import { checkAllDevicePermissions, DevicePermissionsStatus } from './lib/devicePermissions';
import { subscribeToPushNotifications, triggerPushNotification, parsePushSubscriptions } from './lib/pushNotifications';

// Lazy-loaded dashboard, role-split views & conditional modals (Code Splitting for mobile speed)
const DashboardStats = lazy(() => import('./components/DashboardStats').then(m => ({ default: m.DashboardStats })));
const ZoomableImage = lazy(() => import('./components/ZoomableImage').then(m => ({ default: m.ZoomableImage })));
const OP_TimeLine = lazy(() => import('./components/OP_TimeLine').then(m => ({ default: m.OP_TimeLine })));
const ProfileSetup = lazy(() => import('./components/ProfileSetup').then(m => ({ default: m.ProfileSetup })));
const ProfileSettings = lazy(() => import('./components/ProfileSettings').then(m => ({ default: m.ProfileSettings })));
const BudgetRequestForm = lazy(() => import('./components/BudgetRequestForm').then(m => ({ default: m.BudgetRequestForm })));
const UsageReportForm = lazy(() => import('./components/UsageReportForm').then(m => ({ default: m.UsageReportForm })));
const ReviewBudgetModal = lazy(() => import('./components/ReviewBudgetModal').then(m => ({ default: m.ReviewBudgetModal })));
const TransferModal = lazy(() => import('./components/TransferModal').then(m => ({ default: m.TransferModal })));
const ReviewReportModal = lazy(() => import('./components/ReviewReportModal').then(m => ({ default: m.ReviewReportModal })));
const AdjustmentPanel = lazy(() => import('./components/AdjustmentPanel').then(m => ({ default: m.AdjustmentPanel })));
const TransferListPanel = lazy(() => import('./components/TransferListPanel').then(m => ({ default: m.TransferListPanel })));
const ActivityLogView = lazy(() => import('./components/ActivityLogView').then(m => ({ default: m.ActivityLogView })));
const AdminPushTestCard = lazy(() => import('./components/AdminPushTestCard').then(m => ({ default: m.AdminPushTestCard })));
const BbmRefillModal = lazy(() => import('./components/BbmRefillModal').then(m => ({ default: m.BbmRefillModal })));
const BbmListModal = lazy(() => import('./components/BbmListModal').then(m => ({ default: m.BbmListModal })));
const FinancialReportsModal = lazy(() => import('./components/FinancialReportsModal').then(m => ({ default: m.FinancialReportsModal })));
const ItemHistoryModal = lazy(() => import('./components/ItemHistoryModal').then(m => ({ default: m.ItemHistoryModal })));
const UserDashboardPreviewModal = lazy(() => import('./components/UserDashboardPreviewModal').then(m => ({ default: m.UserDashboardPreviewModal })));
const FinanceSharedReceiptModal = lazy(() => import('./components/FinanceSharedReceiptModal').then(m => ({ default: m.FinanceSharedReceiptModal })));
const DevicePermissionsModal = lazy(() => import('./components/DevicePermissionsModal').then(m => ({ default: m.DevicePermissionsModal })));
const AdminResponseTimeModal = lazy(() => import('./components/AdminResponseTimeModal').then(m => ({ default: m.AdminResponseTimeModal })));
const UserUidMonitoringModal = lazy(() => import('./components/UserUidMonitoringModal').then(m => ({ default: m.UserUidMonitoringModal })));
const AdminVehicleFuelAnalysisModal = lazy(() => import('./components/AdminVehicleFuelAnalysisModal').then(m => ({ default: m.AdminVehicleFuelAnalysisModal })));
const AdminBackupVerificationModal = lazy(() => import('./components/AdminBackupVerificationModal').then(m => ({ default: m.AdminBackupVerificationModal })));
const AdminNonBbmVerificationModal = lazy(() => import('./components/AdminNonBbmVerificationModal').then(m => ({ default: m.AdminNonBbmVerificationModal })));

const ViewSuspenseFallback = (
  <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center text-xs text-slate-400 animate-pulse">
    Memuat tampilan...
  </div>
);

const DashboardStatsSuspenseFallback = (
  <div className="space-y-4 animate-pulse">
    <div className="h-16 bg-slate-100 rounded-2xl border border-slate-200" />
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
      <div className="h-28 bg-white rounded-2xl border border-slate-200" />
      <div className="h-28 bg-white rounded-2xl border border-slate-200" />
      <div className="h-28 bg-white rounded-2xl border border-slate-200 col-span-2 sm:col-span-1" />
    </div>
  </div>
);

// Icons
import {
  Coins, ClipboardList, CheckCircle2, AlertCircle, Clock, Plus, LogIn,
  RefreshCw, FileSpreadsheet, Eye, Search, AlertTriangle, Check, CreditCard,
  Briefcase, MessageSquare, ExternalLink, CheckSquare, XCircle, ArrowRight, Edit2,
  Database, ArrowLeft, ArrowRightLeft, Paperclip, Filter, Fuel, X,
  Settings, LogOut, ShieldCheck, History, UserCheck, ShieldAlert, Share2, UploadCloud,
  ChevronDown, ChevronUp, ChevronLeft, ChevronRight, Smartphone, Archive, Loader2
} from 'lucide-react';

export const isOpBiasaRequest = (req: BudgetRequest) => {
  return req.id.startsWith('OP') && !req.id.startsWith('OPT-') && !req.id.startsWith('BBM') && !req.id.startsWith('ADJ-') && !req.id.startsWith('TFDS');
};

export const isBbmDurenSawitRequest = (req?: BudgetRequest | null) => {
  if (!req) return false;
  return Boolean(
    req.id?.startsWith('BBMDS') ||
    req.id?.startsWith('TFDS') ||
    req.siteId === 'OPT-DUREN SAWIT' ||
    req.siteId === 'BBM DUREN SAWIT' ||
    (req as any).siteName?.toUpperCase().includes('DUREN SAWIT') ||
    req.keterangan?.toUpperCase().includes('DUREN SAWIT')
  );
};

export const isFinanceApprovedOpRequest = (req: BudgetRequest, histories: ItemReviewHistory[]) => {
  if (!isOpBiasaRequest(req)) return true;
  if ([RequestStatus.PENDING_PENGAJUAN_TRANSFER, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.TRANSFERRED, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN, RequestStatus.CLOSED].includes(req.status)) return true;
  if (req.adminComment && req.adminComment.trim().length > 0) return true;

  return histories.some(h => {
    const isMatchingUid = h.requestUid === req.id || h.itemUid === req.id;
    if (!isMatchingUid) return false;
    const actorRoleUpper = (h.actorRole || '').toString().toUpperCase();
    const actionTypeUpper = (h.actionType || '').toString().toUpperCase();
    const statusUpper = (h.status || '').toString().toUpperCase();

    return actionTypeUpper === 'APPROVAL_FINANCE' || (actorRoleUpper === 'FINANCE' && (statusUpper === 'DISETUJUI' || statusUpper === 'APPROVED'));
  });
};

// [LOCKED - DO NOT MODIFY WITHOUT EXPLICIT USER APPROVAL]
// Logika getFinanceApprovedAmount untuk prefix OPT- dan OP- telah dikunci.
export const getFinanceApprovedAmount = (
  req: BudgetRequest,
  histories: ItemReviewHistory[] = [],
  usageItems: UsageReportItem[] = []
): number => {
  const isOpt = req.id.startsWith('OPT-') || req.tipePengajuan === 'DANA_TALANGAN' || (req.keterangan || '').startsWith('[DANA TALANGAN]');

  if (isOpt) {
    // Logika pengajuan ber-prefix OPT- (Operasional Dana Talangan):
    // Nominal getFinanceApprovedAmount diambil dari total nominal database Laporan dengan StatusManager=APPROVED, StatusAdmin=APPROVED
    const approvedLaporanItems = usageItems.filter(item => {
      if (item.requestId !== req.id) return false;
      const mgrApproved = item.statusManager === ItemStatus.APPROVED || (item.statusManager || '').toString().toUpperCase() === 'APPROVED';
      const adminApproved = item.statusAdmin === ItemStatus.APPROVED || (item.statusAdmin || '').toString().toUpperCase() === 'APPROVED';
      return mgrApproved && adminApproved;
    });

    if (approvedLaporanItems.length > 0) {
      return approvedLaporanItems.reduce((sum, item) => sum + (item.nominal || 0), 0);
    }
  }

  // Prioritas Utama (UID prefix OP- / Operasional Biasa): diambil dari nilai Nominal database ItemReviewHistory dengan ActorRole=FINANCE, ActionType=APPROVAL_FINANCE, Status=DISETUJUI
  const finApprovalHistories = histories.filter(h => {
    const isMatchingUid = h.requestUid === req.id || h.itemUid === req.id;
    if (!isMatchingUid) return false;

    const actorRoleUpper = (h.actorRole || '').toString().toUpperCase();
    const actionTypeUpper = (h.actionType || '').toString().toUpperCase();
    const statusUpper = (h.status || '').toString().toUpperCase();

    const isFinanceRole = actorRoleUpper === 'FINANCE';
    const isApprovalFinanceAction = actionTypeUpper === 'APPROVAL_FINANCE';
    const isDisetujuiStatus = statusUpper === 'DISETUJUI';

    return isFinanceRole && isApprovalFinanceAction && isDisetujuiStatus && (h.nominal || 0) > 0;
  });

  if (finApprovalHistories.length > 0) {
    const directReqHist = finApprovalHistories.find(h => h.requestUid === req.id && (h.nominal || 0) > 0);
    if (directReqHist) {
      return directReqHist.nominal;
    }
    const sumNominal = finApprovalHistories.reduce((sum, h) => sum + (h.nominal || 0), 0);
    if (sumNominal > 0) return sumNominal;
  }

  // Fallback jika tidak didapat data dari ItemReviewHistory: ambil nominal dari database Pengajuan [adminActionAmount]
  return req.adminActionAmount || 0;
};

// Logika getTransferBertahap telah dikunci ([LOCKED]). Tidak boleh diubah tanpa persetujuan eksplisit dari pengguna.
export const getTransferBertahap = (
  req: BudgetRequest,
  histories: ItemReviewHistory[] = [],
  usageItems: UsageReportItem[] = []
): boolean => {
  const finApproved = getFinanceApprovedAmount(req, histories, usageItems);
  const transferred = req.adminActionAmount || 0;
  return transferred < finApproved;
};

export const isPendingTransferRequest = (
  req: BudgetRequest,
  histories: ItemReviewHistory[] = [],
  usageItems: UsageReportItem[] = []
): boolean => {
  if (
    req.status === RequestStatus.CANCELLED ||
    req.status === RequestStatus.REJECTED ||
    req.status === RequestStatus.PENDING_APPROVAL
  ) return false;

  // Operasional Biasa (OP-): Jika belum CLOSED dan kondisi getTransferBertahap = TRUE (termasuk status TRANSFER_BERTAHAP maupun REVIEW_ADMIN)
  if (isOpBiasaRequest(req) && req.status !== RequestStatus.CLOSED && getTransferBertahap(req, histories, usageItems)) {
    return true;
  }

  if (req.status === RequestStatus.PENDING_TALANGAN_TRANSFER || req.status === RequestStatus.PENDING_PENGAJUAN_TRANSFER) {
    return true;
  }

  if (req.status === RequestStatus.TRANSFER_BERTAHAP) {
    return getTransferBertahap(req, histories, usageItems);
  }

  if (req.status === RequestStatus.REVIEW_ADMIN) {
    if (isOpBiasaRequest(req) && getTransferBertahap(req, histories, usageItems)) {
      return true;
    }
  }

  if (req.status === RequestStatus.APPROVED || req.status === RequestStatus.PARTIALLY_APPROVED) {
    if (isOpBiasaRequest(req)) {
      return isFinanceApprovedOpRequest(req, histories);
    }
    return true;
  }

  return false;
};

export const isRequestTransferred = (
  req: BudgetRequest | null,
  histories: ItemReviewHistory[] = []
): boolean => {
  if (!req) return false;

  // 1. Cek atribut nominal transfer Finance pada objek pengajuan
  if ((req.adminActionAmount || 0) > 0) return true;

  // 2. Cek status utama pengajuan
  if ([RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN, RequestStatus.CLOSED].includes(req.status)) {
    return true;
  }

  // 3. Cek riwayat persetujuan/transfer dari ItemReviewHistory (Status = TRANSFERRED atau ActionType = APPROVAL_FINANCE)
  return histories.some(h => {
    const isMatchingUid = h.requestUid === req.id || h.itemUid === req.id;
    if (!isMatchingUid) return false;

    const actionTypeUpper = (h.actionType || '').toString().toUpperCase();
    const statusUpper = (h.status || '').toString().toUpperCase();

    // Abort jika log ini adalah aksi REVISI atau status REJECTED/DITOLAK
    if (actionTypeUpper.includes('REVISI') || statusUpper === 'REJECTED' || statusUpper === 'REVISI' || statusUpper === 'DITOLAK') {
      return false;
    }

    const isApprovalFinanceAction = actionTypeUpper === 'APPROVAL_FINANCE';
    const isTransferredStatus = statusUpper === 'TRANSFERRED';

    return isApprovalFinanceAction || isTransferredStatus;
  });
};

// Strict check for ACTUAL fund transfer by Finance (excludes budget-only APPROVAL_FINANCE 'DISETUJUI' logs)
export const hasActualFinanceTransfer = (
  req: BudgetRequest | null,
  histories: ItemReviewHistory[] = []
): boolean => {
  if (!req) return false;

  if ((req.adminActionAmount || 0) > 0) return true;

  if (
    [
      RequestStatus.TRANSFERRED,
      RequestStatus.TRANSFER_BERTAHAP,
      RequestStatus.REPORTING,
      RequestStatus.REVIEW_MANAGER,
      RequestStatus.REVIEW_ADMIN,
      RequestStatus.CLOSED
    ].includes(req.status)
  ) {
    return true;
  }

  return histories.some(h => {
    const isMatchingUid = h.requestUid === req.id || h.itemUid === req.id;
    if (!isMatchingUid) return false;

    const actionTypeUpper = (h.actionType || '').toString().toUpperCase();
    const statusUpper = (h.status || '').toString().toUpperCase();

    if (
      actionTypeUpper.includes('REVISI') ||
      statusUpper === 'REJECTED' ||
      statusUpper === 'REVISI' ||
      statusUpper === 'DITOLAK'
    ) {
      return false;
    }

    return statusUpper === 'TRANSFERRED' || statusUpper === 'TRANSFER_BERTAHAP';
  });
};

export const canUserCancelRequest = (
  req: BudgetRequest | null,
  histories: ItemReviewHistory[] = [],
  usageItems: UsageReportItem[] = []
): boolean => {
  if (!req) return false;

  // Jika sudah CANCELLED atau CLOSED, tidak bisa dibatalkan
  if (req.status === RequestStatus.CANCELLED || req.status === RequestStatus.CLOSED) {
    return false;
  }

  // Jika dana sudah di-transfer oleh Finance, TIDAK BISA dibatalkan
  if (isRequestTransferred(req, histories)) {
    return false;
  }

  // KONDISI 3: Pengajuan berstatus REJECTED (baik oleh MANAGER maupun FINANCE) dan dalam kondisi belum di-Transfer FINANCE
  if (req.status === RequestStatus.REJECTED) {
    return true;
  }

  const isTalangan = req.id.startsWith('OPT-') ||
                     req.tipePengajuan === 'DANA_TALANGAN' ||
                     (req.keterangan || '').startsWith('[DANA TALANGAN]') ||
                     (req as any).category === 'TALANGAN';

  if (isTalangan) {
    // KONDISI 2: Dana Talangan yang tidak ada satu item Talangan yang sudah mendapatkan Review (Approval atau Rejection) Manager
    const reqUsageItems = usageItems.filter(item => item.requestId === req.id);
    const hasManagerItemReview = reqUsageItems.some(item => {
      const statusMgr = (item.statusManager || '').toString().toUpperCase();
      return statusMgr === 'APPROVED' || statusMgr === 'REJECTED' || statusMgr === 'DISETUJUI' || statusMgr === 'DITOLAK';
    });

    if (hasManagerItemReview) {
      return false;
    }

    // Cek juga riwayat persetujuan di ItemReviewHistory untuk Talangan
    const hasApprovalHistory = histories.some(h => {
      if (h.requestUid !== req.id && h.itemUid !== req.id) return false;
      const actionUpper = (h.actionType || '').toString().toUpperCase();
      const roleUpper = (h.actorRole || '').toString().toUpperCase();
      const statusUpper = (h.status || '').toString().toUpperCase();

      return actionUpper === 'APPROVAL_MANAGER' ||
             actionUpper === 'APPROVAL_FINANCE' ||
             actionUpper === 'APPROVAL_DIREKTUR' ||
             (roleUpper === 'MANAGER' && (statusUpper === 'APPROVED' || statusUpper === 'DISETUJUI')) ||
             (roleUpper === 'FINANCE' && (statusUpper === 'APPROVED' || statusUpper === 'DISETUJUI'));
    });

    return !hasApprovalHistory;
  }

  // KONDISI 1: Pengajuan Biasa (OP-) - Boleh dibatalkan JIKA belum pernah ada Approval Manager/Finance
  const hasApprovalHistory = histories.some(h => {
    if (h.requestUid !== req.id && h.itemUid !== req.id) return false;
    const actionUpper = (h.actionType || '').toString().toUpperCase();
    const roleUpper = (h.actorRole || '').toString().toUpperCase();
    const statusUpper = (h.status || '').toString().toUpperCase();

    return actionUpper === 'APPROVAL_MANAGER' ||
           actionUpper === 'APPROVAL_FINANCE' ||
           actionUpper === 'APPROVAL_DIREKTUR' ||
           (roleUpper === 'MANAGER' && (statusUpper === 'APPROVED' || statusUpper === 'DISETUJUI')) ||
           (roleUpper === 'FINANCE' && (statusUpper === 'APPROVED' || statusUpper === 'DISETUJUI'));
  });

  if (hasApprovalHistory) {
    return false;
  }

  // Jika statusnya telah disetujui (APPROVED, PARTIALLY_APPROVED, PENDING_PENGAJUAN_TRANSFER, etc.), tidak bisa dibatalkan
  if ([RequestStatus.APPROVED, RequestStatus.PARTIALLY_APPROVED, RequestStatus.PENDING_PENGAJUAN_TRANSFER, RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN].includes(req.status)) {
    return false;
  }

  return true;
};

export default function App() {
  // Auth state
  const [isAuthChecking, setIsAuthChecking] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);

  // Theme state defaulting to 'theme3' as requested
  const [theme, setTheme] = useState<string>(() => {
    return localStorage.getItem('op_app_theme') || 'theme3';
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    safeSetItem('op_app_theme', theme);
  }, [theme]);

  // Request StorageManager Persistent Storage on initial application load
  useEffect(() => {
    requestPersistentStorage().catch(() => {});
  }, []);

  // App Database Context
  const [spreadsheetId, setSpreadsheetId] = useState<string | null>(() => localStorage.getItem('op_company_sheet_id') || SPREADSHEET_ID);
  const [driveFolderId, setDriveFolderId] = useState<string | null>(() => localStorage.getItem('op_company_folder_id') || DRIVE_FOLDER_ID);
  const [isLoading, setIsLoading] = useState(false);
  const [loadingStep, setLoadingStep] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loginRejectError, setLoginRejectError] = useState<string | null>(null);

  // Sync Global Server Database Config across all users (Optimized for Vercel Hobby serverless quota)
  useEffect(() => {
    let isMounted = true;
    let lastSyncTime = Date.now();

    const syncServerConfig = async (force = false) => {
      const now = Date.now();
      // Throttle: avoid redundant hits if called recently (less than 60s) unless forced on initial load
      if (!force && now - lastSyncTime < 60000) return;
      lastSyncTime = now;

      try {
        const cfg = await fetchGlobalConfig();
        if (isMounted && cfg.spreadsheetId) {
          setSpreadsheetId((prev) => (prev !== cfg.spreadsheetId ? cfg.spreadsheetId : prev));
          setDriveFolderId((prev) => (prev !== cfg.driveFolderId ? cfg.driveFolderId : prev));
        }
      } catch (err) {
        console.warn('Gagal sinkronisasi server database config:', err);
      }
    };

    // 1. Initial check on mount
    syncServerConfig(true);

    // 2. Efficient interval: Check every 30 minutes instead of polling frequently
    const interval = setInterval(() => {
      syncServerConfig();
    }, 30 * 60 * 1000);

    // 3. Smart on-focus revalidation: If user refocuses the app after being away for > 15 minutes
    const handleWindowFocus = () => {
      if (Date.now() - lastSyncTime >= 15 * 60 * 1000) {
        syncServerConfig();
      }
    };
    window.addEventListener('focus', handleWindowFocus);
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastSyncTime >= 15 * 60 * 1000) {
        syncServerConfig();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      isMounted = false;
      clearInterval(interval);
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // Offline Report Queue States
  const [offlineTalanganList, setOfflineTalanganList] = useState<OfflineTalanganRequest[]>([]);
  const [offlineUsageList, setOfflineUsageList] = useState<OfflineUsageItem[]>([]);
  const [offlineBbmList, setOfflineBbmList] = useState<OfflineBbmRefill[]>([]);
  const [isSyncingOfflineReports, setIsSyncingOfflineReports] = useState(false);
  const [offlineReportNotice, setOfflineReportNotice] = useState<string | null>(null);

  const refreshOfflineQueues = async () => {
    try {
      const talangan = await getOfflineTalanganRequests();
      const usage = await getOfflineUsageItems();
      const bbm = await getOfflineBbmRefills();
      setOfflineTalanganList(talangan);
      setOfflineUsageList(usage);
      setOfflineBbmList(bbm);
    } catch (err) {
      console.warn('Gagal memuat antrean offline:', err);
    }
  };

  useEffect(() => {
    refreshOfflineQueues();
  }, []);

  // Verify Server-Signed Session Token on initial application mount
  useEffect(() => {
    let isMounted = true;
    const checkServerSession = async () => {
      const token = getStoredSessionToken();
      const savedUserId = localStorage.getItem(LOGGED_IN_USER_KEY) || sessionStorage.getItem(LOGGED_IN_USER_KEY);
      if (!token && !savedUserId) return;

      try {
        const result = await verifySessionWithServer(spreadsheetId || undefined);
        if (!isMounted) return;

        if (result.success && result.user) {
          const verifiedUser = result.user;
          setUserProfile(verifiedUser);
          setActiveRole(verifiedUser.role);
          setProfiles(prev => {
            const targetEmail = (verifiedUser.email || '').trim().toLowerCase();
            const targetUid = (verifiedUser.userId || '').trim().toLowerCase();
            let replaced = false;
            const next = prev.map(p => {
              const pEmail = (p.email || '').trim().toLowerCase();
              const pUid = (p.userId || '').trim().toLowerCase();
              if ((targetEmail && pEmail === targetEmail) || (targetUid && pUid === targetUid)) {
                replaced = true;
                return verifiedUser;
              }
              return p;
            });
            if (!replaced) {
              next.push(verifiedUser);
            }
            safeSetJson('op_app_cached_profiles', next);
            return next;
          });
          if (result.sessionToken) {
            storeSessionToken(result.sessionToken);
          }
        } else if (!result.isOffline) {
          // If server rejected (tampered token, revoked user, or expired session), clear session safely
          console.warn('[Session] Server rejected session token:', result.error);
          setUserProfile(null);
          clearStoredSession();
          if (result.error) {
            setLoginRejectError(result.error);
          }
        }
      } catch (err) {
        console.warn('[Session] Background session verification error:', err);
      }
    };

    checkServerSession();
    return () => {
      isMounted = false;
    };
  }, [spreadsheetId]);

  // Data arrays
  const [requests, setRequests] = useState<BudgetRequest[]>(() => {
    try {
      const cached = localStorage.getItem('op_app_cached_requests');
      return cached ? JSON.parse(cached) : [];
    } catch {
      return [];
    }
  });
  const [usageItems, setUsageItems] = useState<UsageReportItem[]>(() => {
    try {
      const cached = localStorage.getItem('op_app_cached_usage_items');
      return cached ? JSON.parse(cached) : [];
    } catch {
      return [];
    }
  });
  const [profiles, setProfiles] = useState<UserProfile[]>(() => {
    try {
      const cached = localStorage.getItem('op_app_cached_profiles');
      const cachedProfs = cached ? JSON.parse(cached) : [];
      return mergeUserProfiles(cachedProfs);
    } catch {
      return [];
    }
  });
  const [sites, setSites] = useState<SiteInfo[]>(() => {
    try {
      const cached = localStorage.getItem('op_app_cached_sites');
      return cached ? JSON.parse(cached) : [];
    } catch {
      return [];
    }
  });
  const [activities, setActivities] = useState<UserActivity[]>(() => {
    try {
      const cached = localStorage.getItem('op_app_cached_activities');
      return cached ? JSON.parse(cached) : [];
    } catch {
      return [];
    }
  });
  const [resetDeviceLogs, setResetDeviceLogs] = useState<ResetDeviceLog[]>(() => {
    try {
      const cached = localStorage.getItem('op_app_cached_reset_device_logs');
      return cached ? JSON.parse(cached) : [];
    } catch {
      return [];
    }
  });
  const [itemReviewHistories, setItemReviewHistories] = useState<ItemReviewHistory[]>(() => {
    try {
      const cached = localStorage.getItem('op_app_cached_item_review_histories');
      return cached ? JSON.parse(cached) : [];
    } catch {
      return [];
    }
  });
  const [userProfile, setUserProfile] = useState<UserProfile | null>(() => {
    try {
      const sessionToken = getStoredSessionToken();
      const savedUserId = localStorage.getItem(LOGGED_IN_USER_KEY) || sessionStorage.getItem(LOGGED_IN_USER_KEY);

      if (!sessionToken && !savedUserId) {
        return null;
      }

      // Check client-side expiration if token is present
      if (sessionToken) {
        const payload = decodeClientSessionPayload(sessionToken);
        if (payload && Date.now() > payload.exp) {
          clearStoredSession();
          return null;
        }
      }

      // Pre-load from cache for instant initial rendering while server verification runs
      const cachedProfsStr = localStorage.getItem('op_app_cached_profiles');
      const cachedList = cachedProfsStr ? JSON.parse(cachedProfsStr) : [];
      const candidateProfiles = mergeUserProfiles(cachedList);

      const tokenPayload = sessionToken ? decodeClientSessionPayload(sessionToken) : null;
      const targetIdentifier = tokenPayload
        ? (tokenPayload.userId || tokenPayload.email || savedUserId || '')
        : (savedUserId || '');

      const cleanSavedId = (targetIdentifier || '').trim().toLowerCase();
      if (!cleanSavedId) return null;

      const matched = candidateProfiles.find(
        p => (p.userId || '').trim().toLowerCase() === cleanSavedId || (p.email || '').trim().toLowerCase() === cleanSavedId
      );

      if (matched) {
        const isMobileUser =
          matched.mobile === true ||
          String(matched.mobile).trim().toUpperCase() === 'TRUE' ||
          String(matched.mobile).trim().toUpperCase() === 'YA' ||
          String(matched.mobile).trim() === '1';

        if (isMobileUser) {
          if (!isMobileDevice()) {
            clearStoredSession();
            return null;
          }
          if (matched.deviceId && matched.deviceId.trim()) {
            if (!isCurrentDeviceValidForUserSync(matched)) {
              clearStoredSession();
              return null;
            }
          }
        }
        return matched;
      }
    } catch (e) {
      console.warn('Gagal memuat sesi awal dari storage:', e);
    }
    return null;
  });

  // Simulation Role Override
  const [activeRole, setActiveRole] = useState<Role>(() => userProfile?.role || Role.USER);

  // Navigation / Views
  const [activeView, setActiveView] = useState<'dashboard' | 'new-request' | 'report-usage' | 'setup-profile' | 'adjustment' | 'transfer-list' | 'profile-settings' | 'activities' | 'push-test' | 'response-time'>('dashboard');
  const [selectedRequest, setSelectedRequest] = useState<BudgetRequest | null>(null);
  const [editingRequest, setEditingRequest] = useState<BudgetRequest | null>(null);

  // Review Modals Active
  const [reviewBudgetReq, setReviewBudgetReq] = useState<BudgetRequest | null>(null);
  const [reviewReportReq, setReviewReportReq] = useState<BudgetRequest | null>(null);
  const [isReviewOnlyModal, setIsReviewOnlyModal] = useState<boolean>(false);
  const [transferReq, setTransferReq] = useState<BudgetRequest | null>(null);
  const [closingConfirmReq, setClosingConfirmReq] = useState<BudgetRequest | null>(null);
  const [cancelConfirmReq, setCancelConfirmReq] = useState<BudgetRequest | null>(null);
  const [requestHistoryModalItem, setRequestHistoryModalItem] = useState<UsageReportItem | null>(null);
  const [isBbmModalOpen, setIsBbmModalOpen] = useState(false);
  const [isBbmListModalOpen, setIsBbmListModalOpen] = useState(false);
  const [isVehicleFuelAnalysisModalOpen, setIsVehicleFuelAnalysisModalOpen] = useState(false);
  const [isBackupVerificationModalOpen, setIsBackupVerificationModalOpen] = useState(false);
  const [backupVerificationInitialTab, setBackupVerificationInitialTab] = useState<'BBM' | 'BACKUP'>('BBM');
  const [adminSyncedBbmItems, setAdminSyncedBbmItems] = useState<UsageReportItem[] | null>(null);
  const [isNonBbmVerificationModalOpen, setIsNonBbmVerificationModalOpen] = useState(false);
  const handleCloseVehicleFuelAnalysis = useCallback(() => {
    setIsVehicleFuelAnalysisModalOpen(false);
  }, []);
  const handleCloseBackupVerification = useCallback(() => {
    setIsBackupVerificationModalOpen(false);
  }, []);
  const handleCloseNonBbmVerification = useCallback(() => {
    setIsNonBbmVerificationModalOpen(false);
  }, []);
  const handlePreviewVehicleFuelDoc = useCallback((doc: { url: string; fileId?: string; title: string }) => {
    setPreviewDocument({
      url: doc.url,
      fileId: doc.fileId,
      title: doc.title
    });
  }, []);
  const [isFinancialReportsModalOpen, setIsFinancialReportsModalOpen] = useState(false);
  const [isUserDashboardPreviewModalOpen, setIsUserDashboardPreviewModalOpen] = useState(false);
  const [isDiomsLogoModalOpen, setIsDiomsLogoModalOpen] = useState(false);
  const [previewDocument, setPreviewDocument] = useState<{ url: string; fileId?: string; title: string } | null>(null);

  // Archive Roll-up Summary & View-Only Financial Archive browsing state
  const [archiveSummary, setArchiveSummary] = useState<ArchiveRollupSummary | null>(null);
  const [showArchivedInList, setShowArchivedInList] = useState(false);
  const [archivedRequestsResult, setArchivedRequestsResult] = useState<ArchivedBudgetRequestRecord[]>([]);
  const [isSearchingArchiveList, setIsSearchingArchiveList] = useState(false);
  const [archiveListError, setArchiveListError] = useState<string | null>(null);
  const [archiveListSearchedOnce, setArchiveListSearchedOnce] = useState(false);
  const [activeArchivedDetail, setActiveArchivedDetail] = useState<{
    request: ArchivedBudgetRequestRecord;
    usageItems: UsageReportItem[];
    histories: ItemReviewHistory[];
  } | null>(null);
  const [isLoadingArchivedDetailUid, setIsLoadingArchivedDetailUid] = useState<string | null>(null);

  // Load Archive Roll-up Summary once authenticated or spreadsheetId changes
  useEffect(() => {
    if (!userProfile?.email) {
      setArchiveSummary(null);
      return;
    }
    let active = true;
    fetchArchiveSummary(spreadsheetId || undefined)
      .then((summary) => {
        if (active && summary) setArchiveSummary(summary);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [userProfile?.email, spreadsheetId]);

  const handleOpenArchivedRequestDetail = useCallback(async (archReq: ArchivedBudgetRequestRecord) => {
    if (!archReq?.id) return;
    setIsLoadingArchivedDetailUid(archReq.id);
    setArchiveListError(null);
    try {
      const detail = await fetchArchivedRequestDetail(
        archReq.id,
        spreadsheetId || undefined,
        archReq.archiveSpreadsheetId || undefined
      );
      setSelectedRequest(null);
      setActiveArchivedDetail(detail);
      setActiveView('report-usage');
    } catch (err: any) {
      setArchiveListError(err?.message || `Gagal membuka detail arsip UID ${archReq.id}.`);
    } finally {
      setIsLoadingArchivedDetailUid(null);
    }
  }, [spreadsheetId]);

  // Mobile Device Back Button Navigation Shortcuts
  useBackHandler(activeView !== 'dashboard', () => setActiveView('dashboard'), 'activeView');
  useBackHandler(!!selectedRequest, () => setSelectedRequest(null), 'selectedRequest');
  useBackHandler(!!activeArchivedDetail, () => setActiveArchivedDetail(null), 'activeArchivedDetail');
  useBackHandler(!!reviewBudgetReq, () => setReviewBudgetReq(null), 'reviewBudgetReq');
  useBackHandler(!!reviewReportReq, () => setReviewReportReq(null), 'reviewReportReq');
  useBackHandler(!!transferReq, () => setTransferReq(null), 'transferReq');
  useBackHandler(!!closingConfirmReq, () => setClosingConfirmReq(null), 'closingConfirmReq');
  useBackHandler(!!cancelConfirmReq, () => setCancelConfirmReq(null), 'cancelConfirmReq');
  useBackHandler(isBbmModalOpen, () => setIsBbmModalOpen(false), 'isBbmModalOpen');
  useBackHandler(isBbmListModalOpen, () => setIsBbmListModalOpen(false), 'isBbmListModalOpen');
  useBackHandler(isVehicleFuelAnalysisModalOpen, () => setIsVehicleFuelAnalysisModalOpen(false), 'isVehicleFuelAnalysisModalOpen');
  useBackHandler(isBackupVerificationModalOpen, () => setIsBackupVerificationModalOpen(false), 'isBackupVerificationModalOpen');
  useBackHandler(isNonBbmVerificationModalOpen, () => setIsNonBbmVerificationModalOpen(false), 'isNonBbmVerificationModalOpen');
  useBackHandler(isFinancialReportsModalOpen, () => setIsFinancialReportsModalOpen(false), 'isFinancialReportsModalOpen');
  useBackHandler(isUserDashboardPreviewModalOpen, () => setIsUserDashboardPreviewModalOpen(false), 'isUserDashboardPreviewModalOpen');
  useBackHandler(isDiomsLogoModalOpen, () => setIsDiomsLogoModalOpen(false), 'isDiomsLogoModalOpen');
  useBackHandler(!!previewDocument, () => setPreviewDocument(null), 'previewDocument');

  // High-performance On-Demand History Loader for specific UID (Active or Closed)
  const loadHistoryForUid = useCallback(async (uid?: string | null) => {
    if (!uid) return;
    const cleanUid = uid.trim();
    if (!cleanUid) return;

    try {
      const activeToken = token || '';
      const activeSheetId = spreadsheetId || SPREADSHEET_ID;
      const records = await fetchHistoryForUid(activeToken, activeSheetId, cleanUid);
      if (records && records.length > 0) {
        setItemReviewHistories(prev => {
          const freshById = new Map(records.map(r => [r.id, r]));
          let hasChanges = false;
          const updatedPrev = prev.map(existing => {
            const fresh = freshById.get(existing.id);
            if (!fresh) return existing;
            freshById.delete(existing.id);
            if (
              existing.status !== fresh.status ||
              existing.nominal !== fresh.nominal ||
              existing.catatan !== fresh.catatan ||
              existing.timestamp !== fresh.timestamp ||
              existing.actionType !== fresh.actionType
            ) {
              hasChanges = true;
              return fresh;
            }
            return existing;
          });
          const newRecords = Array.from(freshById.values());
          if (!hasChanges && newRecords.length === 0) return prev;
          const merged = [...newRecords, ...updatedPrev];
          safeSetJson('op_app_cached_item_review_histories', merged, 50);
          return merged;
        });
      }
    } catch (e) {
      console.warn(`[loadHistoryForUid] Gagal memuat riwayat on-demand untuk UID ${cleanUid}:`, e);
    }
  }, [token, spreadsheetId]);

  // Auto-fetch on-demand history when a request or report item is opened
  useEffect(() => {
    const targetUid = selectedRequest?.id || reviewBudgetReq?.id || reviewReportReq?.id || transferReq?.id;
    if (targetUid) {
      loadHistoryForUid(targetUid);
    }
  }, [selectedRequest?.id, reviewBudgetReq?.id, reviewReportReq?.id, transferReq?.id, loadHistoryForUid]);

  useEffect(() => {
    if (requestHistoryModalItem?.requestId) {
      loadHistoryForUid(requestHistoryModalItem.requestId);
    }
  }, [requestHistoryModalItem?.requestId, loadHistoryForUid]);

  // Search/Filter state
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');

  // Reset inline archive search results when returning to dashboard
  useEffect(() => {
    if (statusFilter === 'ALL') {
      setShowArchivedInList(false);
      setArchiveListError(null);
    }
  }, [statusFilter]);

  const handleSearchArchiveList = useCallback(async (overrideQuery?: string) => {
    const q = (overrideQuery !== undefined ? overrideQuery : searchQuery).trim();
    setShowArchivedInList(true);
    setIsSearchingArchiveList(true);
    setArchiveListError(null);
    try {
      const res = await searchArchivedFinancial({
        spreadsheetId: spreadsheetId || undefined,
        query: q || undefined,
        status: statusFilter === 'CLOSED' ? 'CLOSED' : undefined,
        limit: 250
      });
      setArchivedRequestsResult(res.data || []);
      setArchiveListSearchedOnce(true);
    } catch (err: any) {
      setArchiveListError(err?.message || 'Gagal mencari data pada arsip finansial.');
    } finally {
      setIsSearchingArchiveList(false);
    }
  }, [searchQuery, spreadsheetId, statusFilter]);
  const [dashboardTab, setDashboardTab] = useState<'APPROVAL' | 'SUBMISSION'>(() => {
    try {
      const saved = localStorage.getItem('applet_last_dashboard_tab');
      if (saved === 'APPROVAL' || saved === 'SUBMISSION') return saved;
    } catch (e) {
      // ignore
    }
    return 'APPROVAL';
  });

  // Restore dashboardTab when activeRole changes
  useEffect(() => {
    try {
      const savedForRole = localStorage.getItem(`applet_last_dashboard_tab_${activeRole}`);
      if (savedForRole === 'APPROVAL' || savedForRole === 'SUBMISSION') {
        setDashboardTab(prev => prev === savedForRole ? prev : (savedForRole as 'APPROVAL' | 'SUBMISSION'));
      }
    } catch (e) {
      // ignore
    }
  }, [activeRole]);

  const handleSelectDashboardTab = (tab: 'APPROVAL' | 'SUBMISSION') => {
    setDashboardTab(tab);
    safeSetItem('applet_last_dashboard_tab', tab);
    safeSetItem(`applet_last_dashboard_tab_${activeRole}`, tab);
  };
  const [initialIsTalangan, setInitialIsTalangan] = useState(false);
  const [expandedReportReqIds, setExpandedReportReqIds] = useState<Record<string, boolean>>({});
  const [expandedTimelineReqIds, setExpandedTimelineReqIds] = useState<Record<string, boolean>>({});

  // Closed requests filter states
  const [closedUserFilter, setClosedUserFilter] = useState<string>('ALL');
  const [closedDivisiFilter, setClosedDivisiFilter] = useState<string>('ALL');
  const [closedStartDateFilter, setClosedStartDateFilter] = useState<string>('');
  const [closedEndDateFilter, setClosedEndDateFilter] = useState<string>('');
  const [closedPage, setClosedPage] = useState<number>(1);
  const [closedPageSize, setClosedPageSize] = useState<number>(30);
  const [activeListLimit, setActiveListLimit] = useState<number>(25);
  const closedListTopRef = useRef<HTMLDivElement | null>(null);

  // Reset search query when switching role
  useEffect(() => {
    setSearchQuery('');
  }, [activeRole]);

  // Reset search query when switching dashboard filter or tab (preserved strictly for Role.FINANCE)
  useEffect(() => {
    if (activeRole !== Role.FINANCE) {
      setSearchQuery('');
    }
  }, [statusFilter, dashboardTab, activeRole]);

  // Reset pagination to page 1 and progressive list limit whenever filters or role/tab change
  useEffect(() => {
    setClosedPage(1);
    setActiveListLimit(25);
  }, [
    statusFilter,
    deferredSearchQuery,
    closedUserFilter,
    closedDivisiFilter,
    closedStartDateFilter,
    closedEndDateFilter,
    activeRole,
    dashboardTab,
    closedPageSize
  ]);

  // PWA Share Target states for received receipts
  const [pendingSharedRecord, setPendingSharedRecord] = useState<SharedReceiptRecord | null>(null);
  const pendingShareRedirectParamRef = useRef<string | null>(
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('shared_receipt') : null
  );
  const [sharedFilePrefill, setSharedFilePrefill] = useState<{ file: File; recordId?: string } | null>(null);
  const [adjustmentInitialUser, setAdjustmentInitialUser] = useState<UserProfile | null>(null);
  const [shareAccessDeniedModal, setShareAccessDeniedModal] = useState<{
    open: boolean;
    userName: string;
    userRole: string;
  } | null>(null);

  // Device Permissions State (Notification, Geolocation, Camera)
  const [isPermissionsModalOpen, setIsPermissionsModalOpen] = useState(false);
  const [permissionsStatus, setPermissionsStatus] = useState<DevicePermissionsStatus | null>(null);

  // User Murni blocked submission prompt modal
  const [userMurniBlockedModalInfo, setUserMurniBlockedModalInfo] = useState<{
    isOpen: boolean;
    count: number;
    uids: string[];
  }>({ isOpen: false, count: 0, uids: [] });
  useBackHandler(userMurniBlockedModalInfo.isOpen, () => setUserMurniBlockedModalInfo(prev => ({ ...prev, isOpen: false })), 'app_userMurniBlockedModal');

  const handlePermissionsUpdated = useCallback((newStatus: DevicePermissionsStatus) => {
    setPermissionsStatus((prev) => {
      if (
        prev &&
        prev.notification === newStatus.notification &&
        prev.geolocation === newStatus.geolocation &&
        prev.camera === newStatus.camera &&
        prev.allGranted === newStatus.allGranted &&
        prev.hasAnyDenied === newStatus.hasAnyDenied &&
        prev.hasAnyPrompt === newStatus.hasAnyPrompt
      ) {
        return prev;
      }
      return newStatus;
    });
    if (newStatus.allGranted) {
      try {
        sessionStorage.removeItem('op_permissions_modal_dismissed_session');
      } catch {}
    }
  }, []);

  // Monitor device permissions continuously & proactively
  useEffect(() => {
    let isMounted = true;

    const checkStatus = async (autoPrompt = false) => {
      try {
        const current = await checkAllDevicePermissions();
        if (!isMounted) return;

        let shouldOpenModal = false;
        setPermissionsStatus((prev) => {
          // If previous was fully granted, and now revoked, schedule opening modal outside updater
          if (prev && prev.allGranted && !current.allGranted) {
            shouldOpenModal = true;
          }
          if (
            prev &&
            prev.notification === current.notification &&
            prev.geolocation === current.geolocation &&
            prev.camera === current.camera &&
            prev.allGranted === current.allGranted
          ) {
            return prev;
          }
          return current;
        });

        if (shouldOpenModal) {
          setIsPermissionsModalOpen(true);
        }

        // If not all granted on initial load, auto-prompt if not dismissed in this session
        if (!current.allGranted && autoPrompt) {
          const dismissedInSession = sessionStorage.getItem('op_permissions_modal_dismissed_session');
          if (!dismissedInSession) {
            setIsPermissionsModalOpen(true);
          }
        }
      } catch (err) {
        console.warn('Failed to check device permissions:', err);
      }
    };

    // Run check on initial load
    checkStatus(true);

    // Re-check permissions when user refocuses window or returns from mobile browser settings
    const handleFocus = () => {
      checkStatus(false);
    };
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        checkStatus(false);
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      isMounted = false;
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // Silently record Device Permissions & Browser/Device info to `DevicePermissionsLog` sheet
  // ONLY when status or environment actually changed (direct to Google Sheets, 0 Vercel CPU, non-blocking).
  // Excluded for Role.ADMINISTRATOR.
  useEffect(() => {
    if (!token || !spreadsheetId || !userProfile?.email || !permissionsStatus) return;
    const normalizedRole = String(userProfile.role || '').trim().toUpperCase();
    if (userProfile.role === Role.ADMINISTRATOR || normalizedRole === 'ADMINISTRATOR' || normalizedRole === 'ADMIN') {
      return;
    }

    // Short debounce so multi-permission grant actions ("Izinkan Semua") coalesce into a single log row
    const timer = window.setTimeout(() => {
      void syncDevicePermissionLogIfChanged(token, spreadsheetId, userProfile, permissionsStatus);
    }, 1200);

    return () => {
      window.clearTimeout(timer);
    };
  }, [
    token,
    spreadsheetId,
    userProfile?.email,
    userProfile?.nama,
    userProfile?.role,
    userProfile?.divisi,
    userProfile?.subDivisi,
    permissionsStatus?.camera,
    permissionsStatus?.geolocation,
    permissionsStatus?.notification,
    permissionsStatus?.allGranted
  ]);

  // Proactively register Web Push Subscription for active user if notification permission is granted
  // Uses silentBackground deduplication so unchanged subscriptions make 0 server & 0 Google Sheets calls on reload.
  useEffect(() => {
    if (userProfile && userProfile.email && typeof window !== 'undefined' && 'Notification' in window) {
      if (Notification.permission === 'granted') {
        subscribeToPushNotifications(userProfile, { silentBackground: true }).catch((err) => {
          console.warn('[WebPush] Background registration error:', err);
        });
      }
    }
  }, [userProfile?.email]);

  // Lightweight Firebase Firestore real-time presence heartbeat (direct client <-> Firebase, 0 server/Sheets calls)
  useUserPresenceHeartbeat(userProfile, activeRole, activeView);

  // Check for received shared receipts from IndexedDB / Cache fallback (hardened for cold-start & low-memory phones)
  useEffect(() => {
    let isMounted = true;
    let broadcastChannel: BroadcastChannel | null = null;

    const getShareFallbackNotice = (code: string): string => {
      switch (code) {
        case 'err_quota':
          return 'Memori penyimpanan HP hampir penuh sehingga file nota dari BRImo tidak dapat disimpan otomatis. Silakan ketuk "Pilih File Nota BRImo" di bawah untuk memilih bukti transfer dari Galeri/File, atau kosongkan sedikit ruang penyimpanan HP.';
        case 'err_empty':
          return 'File nota yang dikirim dari BRImo terbaca kosong (0 byte). Silakan simpan/screenshot bukti transfer BRImo terlebih dahulu lalu ketuk "Pilih File Nota BRImo" di bawah.';
        case 'err_sw_fallback':
          return 'Layanan penerima share di latar belakang sedang dihentikan sistem HP (RAM penuh). Form Penerima Nota tetap dibuka—silakan ketuk "Pilih File Nota BRImo" di bawah untuk memilih bukti transfer dari Galeri/File.';
        default:
          return 'File nota dari BRImo belum terbaca otomatis oleh penyimpanan perangkat. Silakan ketuk "Pilih File Nota BRImo" di bawah untuk melampirkan bukti transfer secara langsung.';
      }
    };

    const applyResolvedSharedRecord = async (record: SharedReceiptRecord) => {
      if (!isMounted) return;
      if (userProfile) {
        // User IS ALREADY LOGGED IN: Check if userID has Role Finance or Administrator
        if (userProfile.role === Role.FINANCE || userProfile.role === Role.ADMINISTRATOR) {
          setPendingSharedRecord(prev => prev?.id === record.id ? prev : record);
          if (userProfile.role === Role.FINANCE && activeRole !== Role.FINANCE) {
            setActiveRole(Role.FINANCE);
          }
          setDashboardTab(prev => prev === 'APPROVAL' ? prev : 'APPROVAL');
          setStatusFilter(prev => prev === 'APPROVED' ? prev : 'APPROVED');
          setActiveView(prev => prev === 'dashboard' ? prev : 'dashboard');
        } else {
          // User IS LOGGED IN, BUT DOES NOT HAVE ROLE FINANCE OR ADMINISTRATOR -> Cancel process & show notification
          setPendingSharedRecord(prev => prev === null ? prev : null);
          if (!record.id.startsWith('fallback_share_')) {
            await deleteSharedReceipt(record.id);
          }
          setShareAccessDeniedModal({
            open: true,
            userName: userProfile.nama || userProfile.userId || userProfile.email,
            userRole: userProfile.role,
          });
        }
      } else {
        // User IS NOT LOGGED IN YET: Keep record so AppLoginForm prompts to log in as Role Finance
        setPendingSharedRecord(prev => prev?.id === record.id ? prev : record);
      }
    };

    const cleanShareUrlParams = () => {
      try {
        if (typeof window !== 'undefined' && window.location.search.includes('shared_receipt=')) {
          const url = new URL(window.location.href);
          url.searchParams.delete('shared_receipt');
          url.searchParams.delete('rid');
          const nextSearch = url.searchParams.toString();
          window.history.replaceState({}, '', url.pathname + (nextSearch ? `?${nextSearch}` : '') + url.hash);
        }
      } catch {
        // Ignore history API restrictions
      }
    };

    const checkSharedReceipts = async (isTriggeredByEvent = false) => {
      try {
        const urlShareParam =
          typeof window !== 'undefined'
            ? new URLSearchParams(window.location.search).get('shared_receipt')
            : null;
        if (urlShareParam && !pendingShareRedirectParamRef.current) {
          pendingShareRedirectParamRef.current = urlShareParam;
        }
        const activeShareParam = urlShareParam || pendingShareRedirectParamRef.current;
        const isRedirectFromShare = activeShareParam === '1';
        const isShareErrorRedirect = Boolean(activeShareParam && activeShareParam.startsWith('err_'));

        let record = await getLatestSharedReceipt();

        // If opened via share target redirect and no record found yet, poll up to ~4s
        // to handle slower eMMC storage writes on nearly-full / older Android phones
        if (!record && isRedirectFromShare && isMounted) {
          const delays = [150, 250, 350, 500, 700, 900, 1100];
          for (const delay of delays) {
            await new Promise(r => setTimeout(r, delay));
            if (!isMounted) return;
            record = await getLatestSharedReceipt();
            if (record) break;
          }
        }

        if (!isMounted) return;

        if (record) {
          pendingShareRedirectParamRef.current = null;
          cleanShareUrlParams();
          await applyResolvedSharedRecord(record);
          return;
        }

        // If we arrived from a BRImo share redirect but storage failed / was evicted on a full phone,
        // still open the Finance Shared Receipt modal with a clear fallback notice so Finance is never stuck.
        if ((isShareErrorRedirect || isRedirectFromShare) && !isAuthChecking) {
          const code = isShareErrorRedirect && activeShareParam ? activeShareParam : 'err_storage';
          pendingShareRedirectParamRef.current = null;
          cleanShareUrlParams();
          await applyResolvedSharedRecord({
            id: `fallback_share_${Date.now()}`,
            blob: new Blob([], { type: 'image/jpeg' }),
            fileName: 'nota_brimo.jpg',
            mimeType: 'image/jpeg',
            timestamp: Date.now(),
            fallbackNotice: getShareFallbackNotice(code),
          });
          return;
        }

        // Only clear pendingSharedRecord if not an event-triggered focus check (never close an open modal on focus!)
        if (!isTriggeredByEvent) {
          setPendingSharedRecord(prev => {
            if (prev && (prev.id.startsWith('admin_preview_') || prev.id.startsWith('fallback_share_'))) {
              return prev;
            }
            return prev === null ? prev : null;
          });
        }
      } catch (err) {
        console.error('Error checking IndexedDB for shared receipts:', err);
      }
    };

    void checkSharedReceipts(false);

    // Listen for window focus or tab returning visible (new share arriving while app was in background)
    const handleFocus = () => {
      void checkSharedReceipts(true);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkSharedReceipts(true);
      }
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // Listen for immediate Service Worker BroadcastChannel notifications
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        broadcastChannel = new BroadcastChannel('dioms_shared_receipt_channel');
        broadcastChannel.onmessage = (event) => {
          if (event.data?.type === 'NEW_SHARED_RECEIPT') {
            void checkSharedReceipts(true);
          }
        };
      }
    } catch {}

    // Listen for direct Service Worker client.postMessage notifications (broader Android compatibility)
    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'NEW_SHARED_RECEIPT') {
        void checkSharedReceipts(true);
      }
    };
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }

    return () => {
      isMounted = false;
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
      if (broadcastChannel) {
        try {
          broadcastChannel.close();
        } catch {}
      }
    };
  }, [userProfile, activeRole, isAuthChecking]);

  // Trigger loading & initialization
  useEffect(() => {
    let isMounted = true;
    let unsubscribeAuth: (() => void) | undefined;

    const safetyTimer = setTimeout(() => {
      if (isMounted) setIsAuthChecking(false);
    }, 4000);

    initAuth(
      (currentUser, accessToken) => {
        if (!isMounted) return;
        clearTimeout(safetyTimer);
        setUser(currentUser);
        setToken(accessToken);
        setNeedsAuth(false);
        setIsAuthChecking(false);
      },
      () => {
        if (!isMounted) return;
        clearTimeout(safetyTimer);
        setNeedsAuth(true);
        setIsAuthChecking(false);
      }
    )
      .then((unsub) => {
        if (!isMounted) {
          if (typeof unsub === 'function') unsub();
        } else {
          unsubscribeAuth = unsub;
        }
      })
      .catch((err) => {
        console.warn('[initAuth] Error inisialisasi listener auth:', err);
      });

    return () => {
      isMounted = false;
      clearTimeout(safetyTimer);
      if (typeof unsubscribeAuth === 'function') {
        unsubscribeAuth();
      }
    };
  }, []);

  // Periodically ensure Google Service Account token remains valid
  useEffect(() => {
    const handleTokenRefreshed = (e: any) => {
      const newToken = e.detail?.token;
      if (newToken && newToken !== token) {
        setToken(newToken);
      }
    };
    window.addEventListener('google_token_refreshed', handleTokenRefreshed);
    window.addEventListener('google_user_token_updated', handleTokenRefreshed);

    const checkTokenStatus = async () => {
      if (token) {
        const expired = isPersonalGoogleSession()
          ? isGoogleTokenExpired()
          : isServiceAccountTokenExpired();
        if (expired) {
          try {
            const saData = await fetchServiceAccountToken(true);
            if (saData && saData.token) {
              setToken(saData.token);
              return;
            }
          } catch (e) {}
        }
      }
    };

    checkTokenStatus();
    const interval = setInterval(checkTokenStatus, 60000);
    return () => {
      window.removeEventListener('google_token_refreshed', handleTokenRefreshed);
      window.removeEventListener('google_user_token_updated', handleTokenRefreshed);
      clearInterval(interval);
    };
  }, [token]);

  // Guards to prevent silent hourly token rotations or back-to-back login calls from triggering redundant full syncs
  const loadedForUserKeyRef = useRef<string | null>(null);
  const inFlightSyncPromiseRef = useRef<Promise<UserProfile[]> | null>(null);
  const lastSyncCompletedAtRef = useRef<number>(0);
  const lastSyncSheetIdRef = useRef<string | null>(null);
  const lastSitesSyncedAtRef = useRef<number>(0);
  const lastActivitiesSyncedAtRef = useRef<number>(0);
  const lastManualRefreshAtRef = useRef<number>(0);

  // When auth completes for a new session/user, load spreadsheet & data once (silent token rotation does not re-trigger)
  useEffect(() => {
    if (!user) {
      loadedForUserKeyRef.current = null;
      return;
    }
    if (token && user) {
      const userKey = user.uid || user.email || 'authenticated';
      if (loadedForUserKeyRef.current !== userKey) {
        loadedForUserKeyRef.current = userKey;
        initializeDatabaseAndLoad(!!spreadsheetId);
      }
    }
  }, [token, user]);

  // If profile changes, align active role to default user profile role
  useEffect(() => {
    if (userProfile) {
      setActiveRole(prev => prev === userProfile.role ? prev : userProfile.role);
    }
  }, [userProfile]);

  // Users!A1:Z is intentionally refreshed only during login and manual/initial refresh (no focus/visibilitychange polling)

  // Helper to safely format IDR currency for notifications and workflows
  const formatIDRValue = (num: any) => {
    const val = parseNumericValue(num);
    return new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      minimumFractionDigits: 0
    }).format(val);
  };

  const getSiteLabel = (siteId: string) => {
    if (!siteId) return '';
    const found = sites.find(s => s.id === siteId);
    return found ? `${siteId} - ${found.name}` : siteId;
  };

  const getUserDisplayName = (email?: string): string => {
    if (!email) return '-';
    const clean = email.toLowerCase().trim();
    const matched = profiles.find(p => p.email.toLowerCase().trim() === clean);
    return matched?.nama?.trim() || matched?.email?.trim() || email.trim();
  };

  // Cache to prevent duplicate client-side push dispatches within 6s
  const recentPushDispatchesRef = useRef<Map<string, number>>(new Map());

  // Central Push Notification dispatcher with automatic fallback subscriptions from profiles (Google Sheets Column N)
  const sendPushToEmail = async (
    targetEmail: string,
    title: string,
    body: string,
    req?: BudgetRequest | null,
    extra?: Record<string, any>
  ) => {
    if (!targetEmail) return;
    if (req && isBbmDurenSawitRequest(req)) {
      console.log('[WebPush App] Notifikasi dikecualikan untuk BBM Duren Sawit:', req.id);
      return;
    }
    const cleanEmail = targetEmail.toLowerCase().trim();
    const reqId = req?.id;

    // Client-side debounce (drops duplicate dispatch to the same email within 6s)
    const dispatchKey = `${cleanEmail}:${reqId || 'noreq'}:${(title || '').trim()}`;
    const now = Date.now();
    const lastDispatch = recentPushDispatchesRef.current.get(dispatchKey);
    if (lastDispatch && now - lastDispatch < 6000) {
      console.log('[WebPush App] Duplicate push suppressed (client debounce):', dispatchKey);
      return;
    }
    recentPushDispatchesRef.current.set(dispatchKey, now);

    const targetProfile = profiles.find(p => p.email.toLowerCase().trim() === cleanEmail);
    const subs = parsePushSubscriptions(targetProfile?.pushSubscriptions);
    try {
      await triggerPushNotification({
        email: cleanEmail,
        title,
        body,
        requestId: reqId,
        url: reqId ? `/?search=${reqId}` : '/?tab=dashboard',
        subscriptions: subs.length > 0 ? subs : undefined,
        extra
      });
    } catch (e) {
      console.warn('[WebPush App] Gagal mengirim push notifikasi ke', targetEmail, e);
    }
  };

  const sendPushToRole = async (
    targetRole: Role,
    title: string,
    body: string,
    req?: BudgetRequest | null,
    extra?: Record<string, any>,
    excludeEmails: (string | undefined | null)[] = []
  ) => {
    if (req && isBbmDurenSawitRequest(req)) return;
    const normalizedExcludes = new Set(
      excludeEmails
        .filter((e): e is string => Boolean(e && e.trim()))
        .map(e => e.toLowerCase().trim())
    );

    const targetEmails: string[] = Array.from(
      new Set<string>(
        profiles
          .filter(p => p.role === targetRole && p.email)
          .map(p => p.email.toLowerCase().trim())
      )
    ).filter((email: string) => !normalizedExcludes.has(email));

    for (const email of targetEmails) {
      await sendPushToEmail(email, title, body, req, extra);
    }
  };

  const initializeDatabaseAndLoad = async (isSilent: boolean = false) => {
    if (!token || !user) return;

    const showModal = !isSilent && !spreadsheetId;
    if (showModal) {
      setIsLoading(true);
      setLoadingStep('Mencari/Membuat Database Google Sheets...');
    }
    setError(null);

    try {
      let sheetId = spreadsheetId;
      if (!sheetId) {
        if (showModal) setLoadingStep('Mencari/Membuat Database Google Sheets...');
        sheetId = await findOrCreateDatabase(token);
        setSpreadsheetId(sheetId);
      }

      let folderId = driveFolderId;
      if (!folderId) {
        if (showModal) setLoadingStep('Mencari/Membuat Folder Bukti Google Drive...');
        folderId = await findOrCreateFolder(token);
        setDriveFolderId(folderId);
      }

      if (showModal) setLoadingStep('Sinkronisasi Data Operasional...');
      await syncAllData(token, sheetId);
    } catch (err: any) {
      console.error(err);
      const isAuthError = err.message && (
        err.message.includes('401') ||
        err.message.toLowerCase().includes('authentication credentials') ||
        err.message.toLowerCase().includes('invalid_grant') ||
        err.message.toLowerCase().includes('unauthorized') ||
        err.message.toLowerCase().includes('token')
      );

      // Attempt automatic background token renewal via Service Account
      try {
        const saData = await fetchServiceAccountToken();
        if (saData && saData.token && saData.token !== token) {
          setToken(saData.token);
          const sheetId = await findOrCreateDatabase(saData.token);
          setSpreadsheetId(sheetId);
          const folderId = await findOrCreateFolder(saData.token);
          setDriveFolderId(folderId);
          await syncAllData(saData.token, sheetId);
          return;
        }
      } catch (retryErr) {
        console.warn('Auto-retry with fresh Service Account token failed:', retryErr);
      }

      if (isAuthError) {
        console.warn('Google API returned 401 Unauthorized. Sesi token Google expired.');
        await handleGoogleAuthError();
      } else {
        // Fallback to local cached data or default profiles so app remains responsive
        try {
          const cachedReqs = JSON.parse(localStorage.getItem('op_app_cached_requests') || '[]');
          const cachedItems = JSON.parse(localStorage.getItem('op_app_cached_usage_items') || '[]');
          const cachedProfs = JSON.parse(localStorage.getItem('op_app_cached_profiles') || '[]');
          const cachedSites = JSON.parse(localStorage.getItem('op_app_cached_sites') || '[]');
          const cachedActs = JSON.parse(localStorage.getItem('op_app_cached_activities') || '[]');
          const cachedLogs = JSON.parse(localStorage.getItem('op_app_cached_reset_device_logs') || '[]');
          const cachedHist = JSON.parse(localStorage.getItem('op_app_cached_item_review_histories') || '[]');

          const activeProfs = cachedProfs;
          setRequests(cachedReqs.length > 0 ? cachedReqs : defaultRequests);
          setUsageItems(cachedItems.length > 0 ? cachedItems : defaultUsageItems);
          setProfiles(activeProfs);
          if (cachedSites.length > 0) setSites(cachedSites);
          setActivities(cachedActs);
          setResetDeviceLogs(cachedLogs);
          setItemReviewHistories(cachedHist);

          const savedUserId = localStorage.getItem('op_app_logged_in_user_id') || sessionStorage.getItem('op_app_logged_in_user_id');
          if (savedUserId) {
            const matchedUser = activeProfs.find((u: any) => u.userId?.toLowerCase() === savedUserId.toLowerCase() || u.email?.toLowerCase() === savedUserId.toLowerCase());
            if (matchedUser) {
              const isMobileUser =
                matchedUser.mobile === true ||
                String(matchedUser.mobile).trim().toUpperCase() === 'TRUE' ||
                String(matchedUser.mobile).trim().toUpperCase() === 'YA' ||
                String(matchedUser.mobile).trim() === '1';

              if (isMobileUser) {
                if (!isMobileDevice()) {
                  localStorage.removeItem('op_app_logged_in_user_id');
                  sessionStorage.removeItem('op_app_logged_in_user_id');
                  return;
                }
                if (matchedUser.deviceId && matchedUser.deviceId.trim()) {
                  if (!isCurrentDeviceValidForUserSync(matchedUser)) {
                    localStorage.removeItem('op_app_logged_in_user_id');
                    sessionStorage.removeItem('op_app_logged_in_user_id');
                    return;
                  }
                }
              }

              setUserProfile(matchedUser);
              setActiveRole(matchedUser.role);
            }
          }

          setError('Koneksi ke Google API terganggu atau mengalami timeout. Aplikasi berjalan menggunakan Mode Lokal / Offline. Anda dapat menekan tombol "Coba Sinkron Ulang" saat koneksi terhubung.');
          return;
        } catch (restoreErr) {
          console.error('Gagal memuat cache lokal:', restoreErr);
        }
        setError(err.message || 'Gagal menginisialisasi Google Workspace.');
      }
    } finally {
      setIsLoading(false);
      setLoadingStep('');
    }
  };

  const syncAllData = async (
    accessToken: string,
    sheetId: string,
    forceRefreshOrOptions: boolean | FetchAllDatabaseTablesOptions = false
  ): Promise<UserProfile[]> => {
    const isForced =
      typeof forceRefreshOrOptions === 'boolean'
        ? forceRefreshOrOptions
        : Boolean(forceRefreshOrOptions.invalidateServerCache || forceRefreshOrOptions.forceHistoryRefresh);

    // Deduplicate concurrent non-forced syncAllData calls (e.g. initial load + login overlapping)
    if (!isForced && inFlightSyncPromiseRef.current) {
      return inFlightSyncPromiseRef.current;
    }

    const runSync = (async (): Promise<UserProfile[]> => {
      try {
        const {
          requests: allReqs,
          usageItems: allItems,
          profiles: allProfs,
          sites: allSites,
          activities: allActs,
          resetDeviceLogs: allResetLogs,
          itemReviewHistories: allHistories,
          fetchedTables
        } = await fetchAllDatabaseTables(accessToken, sheetId, forceRefreshOrOptions);

      // Pre-index item nominal sums by requestId in O(I) single pass
      const itemNominalSumByReqId = new Map<string, number>();
      for (const item of allItems) {
        if (!item.requestId) continue;
        itemNominalSumByReqId.set(
          item.requestId,
          (itemNominalSumByReqId.get(item.requestId) || 0) + (Number(item.nominal) || 0)
        );
      }

      // Synchronize Dana Talangan requests' JumlahPengajuan with total nominal of their items
      const synchronizedReqs = allReqs.map(req => {
        const isTalangan = req.id.startsWith('OPT-') || 
          req.id.startsWith('BBMDS') || 
          req.id.startsWith('BBM_DurenSawit') || 
          req.tipePengajuan === 'DANA_TALANGAN' || 
          req.keterangan.startsWith('[DANA TALANGAN]');
        
        if (isTalangan) {
          const sumNominal = itemNominalSumByReqId.get(req.id);
          if (sumNominal !== undefined && req.jumlahPengajuan !== sumNominal) {
            return { ...req, jumlahPengajuan: sumNominal };
          }
        }
        return req;
      });

      const mergedProfs = allProfs && allProfs.length > 0 ? allProfs : mergeUserProfiles(profiles);
      const syncNow = Date.now();
      const didFetchSites = !fetchedTables || fetchedTables.site;
      const didFetchActivities = !fetchedTables || fetchedTables.activity;
      const didFetchResetLogs = !fetchedTables || fetchedTables.resetDeviceLog;

      const sortedReqs = synchronizedReqs.sort((a, b) => b.id.localeCompare(a.id));
      setRequests(sortedReqs); // Newest first
      setUsageItems(allItems);
      setAdminSyncedBbmItems(null);
      setProfiles(mergedProfs);
      setItemReviewHistories(allHistories.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()));
      safeSetJson('op_app_cached_requests', sortedReqs, 100);
      safeSetJson('op_app_cached_usage_items', allItems, 150);
      safeSetJson('op_app_cached_profiles', mergedProfs);
      safeSetJson('op_app_cached_item_review_histories', allHistories, 50);

      if (didFetchSites) {
        setSites(allSites);
        safeSetJson('op_app_cached_sites', allSites);
        lastSitesSyncedAtRef.current = syncNow;
      }
      if (didFetchActivities) {
        setActivities(allActs);
        safeSetJson('op_app_cached_activities', allActs, 30);
        lastActivitiesSyncedAtRef.current = syncNow;
      }
      if (didFetchResetLogs) {
        setResetDeviceLogs(allResetLogs.sort((a, b) => b.id.localeCompare(a.id)));
        safeSetJson('op_app_cached_reset_device_logs', allResetLogs, 30);
      }

      if (selectedRequest) {
        const freshReq = sortedReqs.find(r => r.id === selectedRequest.id);
        if (freshReq) {
          setSelectedRequest(freshReq);
        }
      }

      // If the user is already logged in or has a saved session, keep their active session and update with the latest data
      const token = getStoredSessionToken();
      const decoded = token ? decodeClientSessionPayload(token) : null;
      const targetUserId = decoded ? (decoded.userId || decoded.email) : (localStorage.getItem(LOGGED_IN_USER_KEY) || sessionStorage.getItem(LOGGED_IN_USER_KEY));
      const cleanSavedId = (targetUserId || '').trim().toLowerCase();

      let activeLoggedInProfile: UserProfile | null = null;

      setUserProfile(prev => {
        const target = prev || (cleanSavedId ? mergedProfs.find(p => 
          (p.userId && p.userId.trim().toLowerCase() === cleanSavedId) || 
          (p.email && p.email.trim().toLowerCase() === cleanSavedId)
        ) : null);

        if (target) {
          const targetEmail = (target.email || '').trim().toLowerCase();
          const targetUid = (target.userId || '').trim().toLowerCase();
          const updatedProfile = mergedProfs.find(p => 
            (targetEmail && p.email && p.email.trim().toLowerCase() === targetEmail) ||
            (targetUid && p.userId && p.userId.trim().toLowerCase() === targetUid)
          ) || target;

          const isMobileUser =
            updatedProfile.mobile === true ||
            String(updatedProfile.mobile).trim().toUpperCase() === 'TRUE' ||
            String(updatedProfile.mobile).trim().toUpperCase() === 'YA' ||
            String(updatedProfile.mobile).trim() === '1';

          if (isMobileUser) {
            if (!isMobileDevice()) {
              clearStoredSession();
              setLoginRejectError('Akses Ditolak: Akun Anda dikonfigurasi wajib menggunakan perangkat mobile.');
              return null;
            }
            if (updatedProfile.deviceId && updatedProfile.deviceId.trim()) {
              if (!isCurrentDeviceValidForUserSync(updatedProfile)) {
                clearStoredSession();
                setLoginRejectError(`Akses Ditolak: Akun Anda telah terikat pada perangkat lain (ID: ${updatedProfile.deviceId}).`);
                return null;
              }
            }
          }

          setActiveRole(updatedProfile.role);
          activeLoggedInProfile = updatedProfile;
          return updatedProfile;
        }

        return null;
      });

      // Seamless Background Auto-Bind and Auto-Upgrade for active mobile session
      const profToBind = activeLoggedInProfile || userProfile;
      if (profToBind) {
        const isMobileUser =
          profToBind.mobile === true ||
          String(profToBind.mobile).trim().toUpperCase() === 'TRUE' ||
          String(profToBind.mobile).trim().toUpperCase() === 'YA' ||
          String(profToBind.mobile).trim() === '1';

        if (isMobileUser && isMobileDevice()) {
          const currentDevId = (profToBind.deviceId || '').trim();
          const isDevIdEmpty = !currentDevId;
          const isLegacyFormat = currentDevId && !currentDevId.toLowerCase().startsWith('dev-uuid-');

          // Trigger Seamless Background Auto-Bind ONLY when DeviceID in DB is empty OR is legacy format (DEV-MOB-)
          if (isDevIdEmpty || (isLegacyFormat && isCurrentDeviceValidForUserSync(profToBind))) {
            validateDeviceAccessAndBind(
              profToBind,
              async (boundProfile) => {
                try {
                  await saveUserProfile(accessToken, sheetId, boundProfile);
                } catch (e) {
                  console.warn('Seamless Auto-bind/Upgrade deviceId background sync error:', e);
                }
              },
              allProfs
            ).then((res) => {
              if (res.success && res.updatedUser) {
                setUserProfile(res.updatedUser);
                setProfiles(prev => prev.map(p => p.email.toLowerCase() === res.updatedUser!.email.toLowerCase() ? res.updatedUser! : p));
              }
            }).catch(console.warn);
          }
        }
      }

      lastSyncCompletedAtRef.current = Date.now();
      lastSyncSheetIdRef.current = sheetId;
      return mergedProfs;
    } catch (err: any) {
      console.error('syncAllData error:', err);
      throw err;
    } finally {
      inFlightSyncPromiseRef.current = null;
    }
    })();

    inFlightSyncPromiseRef.current = runSync;
    return runSync;
  };

  const MANUAL_REFRESH_COOLDOWN_MS = 8_000;
  const SITE_SOFT_REFRESH_TTL_MS = 20 * 60 * 1000;
  const ACTIVITY_SOFT_REFRESH_TTL_MS = 20 * 60 * 1000;

  type ManualRefreshOptions = {
    bypassCooldown?: boolean;
    forceFull?: boolean;
    overrideSheetId?: string;
  };

  const handleManualRefresh = async (options?: ManualRefreshOptions) => {
    const targetSheetId = options?.overrideSheetId || spreadsheetId;
    if (!token || !targetSheetId) return;

    const now = Date.now();
    const isSheetChanged = Boolean(lastSyncSheetIdRef.current && lastSyncSheetIdRef.current !== targetSheetId);
    const forceFull = Boolean(options?.forceFull || isSheetChanged);
    const bypassCooldown = Boolean(options?.bypassCooldown || forceFull);

    // Anti-double-click cooldown (8s) for routine manual Refresh taps to prevent redundant Sheets bursts
    if (
      !bypassCooldown &&
      lastManualRefreshAtRef.current > 0 &&
      now - lastManualRefreshAtRef.current < MANUAL_REFRESH_COOLDOWN_MS
    ) {
      return;
    }

    lastManualRefreshAtRef.current = now;
    setIsLoading(true);
    setError(null);
    setLoadingStep('Memperbarui Data...');
    try {
      const isAdministrator =
        activeRole === Role.ADMINISTRATOR ||
        (userProfile?.role || '').toString().toUpperCase() === Role.ADMINISTRATOR;

      // Note: Permanent Users master cache is refreshed explicitly via Administrator's
      // "Refresh Cache Master" tool (or automatically on saveUserProfile), so normal dashboard
      // Refresh taps no longer invalidate Users cache for all clients.

      // Clear local client caches so UI reads fresh data without wiping shared server caches for other users
      invalidateClientActiveHistoriesCache();
      invalidateUidReviewHistoryCache();
      invalidateClosedUsageItemsCache();

      const includeSite =
        forceFull ||
        sites.length === 0 ||
        lastSitesSyncedAtRef.current === 0 ||
        now - lastSitesSyncedAtRef.current >= SITE_SOFT_REFRESH_TTL_MS;

      const includeActivity =
        forceFull ||
        activeView === 'activities' ||
        activities.length === 0 ||
        lastActivitiesSyncedAtRef.current === 0 ||
        now - lastActivitiesSyncedAtRef.current >= ACTIVITY_SOFT_REFRESH_TTL_MS;

      const includeResetDeviceLog = forceFull || isAdministrator;

      await syncAllData(token, targetSheetId, {
        invalidateServerCache: forceFull,
        forceHistoryRefresh: forceFull,
        includeSite,
        includeActivity,
        includeResetDeviceLog
      });
    } catch (err: any) {
      lastManualRefreshAtRef.current = 0;
      console.error('handleManualRefresh error:', err);
      const isAuthError = err.message && (
        err.message.includes('401') ||
        err.message.toLowerCase().includes('authentication credentials') ||
        err.message.toLowerCase().includes('invalid_grant') ||
        err.message.toLowerCase().includes('unauthorized') ||
        err.message.toLowerCase().includes('token')
      );
      if (isAuthError) {
        console.warn('Google API returned 401 Unauthorized during refresh. Sesi token Google expired.');
        await handleGoogleAuthError();
      } else {
        const cachedReqs = localStorage.getItem('op_app_cached_requests');
        if (cachedReqs && err.message && err.message.toLowerCase().includes('timeout')) {
          setError('Koneksi ke Google Sheets mengalami timeout. Aplikasi tetap berjalan menggunakan data lokal tersimpan. Anda dapat menekan "Coba Sinkron Ulang" saat koneksi lebih stabil.');
        } else {
          setError(err.message || 'Gagal memperbarui data dari database Google Sheets.');
        }
      }
    } finally {
      setIsLoading(false);
      setLoadingStep('');
    }
  };

  const handleManualRefreshRef = useRef<((options?: ManualRefreshOptions) => Promise<void>) | null>(null);
  handleManualRefreshRef.current = handleManualRefresh;
  const handleSyncFuelAnalysisDatabase = useCallback(async () => {
    if (handleManualRefreshRef.current) {
      await handleManualRefreshRef.current({ bypassCooldown: true });
    }
  }, []);

  const handleGoogleAuthError = async () => {
    console.warn('Google API returned 401 Unauthorized. Mengambil token Service Account baru...');
    try {
      const saData = await fetchServiceAccountToken();
      if (saData && saData.token) {
        setToken(saData.token);
        return;
      }
    } catch (e) {}
    setError('Koneksi database terganggu. Silakan coba sinkronkan ulang.');
  };

  const handleRenewGoogleToken = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const saData = await fetchServiceAccountToken();
      if (saData && saData.token) {
        setToken(saData.token);
        let sId = spreadsheetId;
        if (!sId) {
          sId = await findOrCreateDatabase(saData.token);
          setSpreadsheetId(sId);
        }
        if (!driveFolderId) {
          const fId = await findOrCreateFolder(saData.token);
          setDriveFolderId(fId);
        }
        await syncAllData(saData.token, sId);
        return;
      }
    } catch (err: any) {
      console.error('Gagal memperbarui koneksi:', err);
      setError('Gagal memperbarui koneksi database.');
    } finally {
      setIsLoading(false);
    }
  };

  const syncOfflineReports = async () => {
    if (isSyncingOfflineReports) return;
    const currentToken = token || '';
    const currentSheetId = spreadsheetId || SPREADSHEET_ID;
    if (!currentToken || !currentSheetId) return;

    const pendingTalangan = await getOfflineTalanganRequests();
    const pendingUsage = await getOfflineUsageItems();

    if (pendingTalangan.length === 0 && pendingUsage.length === 0) {
      setOfflineTalanganList([]);
      setOfflineUsageList([]);
      return;
    }

    setIsSyncingOfflineReports(true);
    setOfflineReportNotice('Menyinkronkan Laporan Offline...');
    let syncedCount = 0;

    // 1. Sync Offline Talangan Requests
    for (const tReq of pendingTalangan) {
      try {
        const photoFile = dataURLtoFile(tReq.photoDataUrl, tReq.photoFileName, tReq.photoBlob);
        const folderId = driveFolderId || DRIVE_FOLDER_ID;
        let uploadResult = { viewUrl: '', fileId: '' };
        if (photoFile && folderId) {
          uploadResult = await uploadReceiptFile(currentToken, folderId, photoFile);
        }

        const uid = generateUniqueUID('OPT', tReq.tanggalPemakaian, requests);
        const nowTime = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

        const newRequest: BudgetRequest = {
          id: uid,
          userEmail: tReq.userEmail,
          managerEmail: tReq.managerEmail,
          tanggalPemakaian: tReq.tanggalPemakaian,
          siteId: tReq.siteId,
          jumlahPengajuan: tReq.jumlahPengajuan,
          keterangan: `[DANA TALANGAN] ${tReq.keterangan}`,
          status: RequestStatus.REPORTING,
          managerActionAmount: 0,
          managerComment: '',
          adminActionAmount: 0,
          adminComment: '',
          createdAt: nowTime,
          timestamp: nowTime
        };

        const finalReportItem: UsageReportItem = {
          id: `ITEM-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
          requestId: uid,
          tanggalPenggunaan: tReq.itemTanggal,
          nominal: tReq.itemNominal,
          keterangan: tReq.itemKeterangan,
          buktiUrl: uploadResult.viewUrl,
          buktiFileId: uploadResult.fileId,
          statusManager: ItemStatus.PENDING,
          managerComment: '',
          statusAdmin: ItemStatus.PENDING,
          adminComment: '',
          updatedAt: nowTime,
          timestamp: nowTime
        };

        const historyLog: ItemReviewHistory = {
          id: `HIST-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
          itemUid: finalReportItem.id,
          requestUid: uid,
          timestamp: nowTime,
          actorRole: Role.USER,
          actorEmail: tReq.userEmail,
          actorNama: tReq.userEmail,
          actionType: 'PENGAJUAN_CREATED',
          status: 'PENDING',
          catatan: 'Pengajuan Dana Talangan Offline disinkronkan otomatis',
          tanggalPenggunaan: tReq.itemTanggal,
          nominal: tReq.itemNominal,
          keterangan: tReq.itemKeterangan,
          buktiFileId: uploadResult.fileId,
          buktiUrl: uploadResult.viewUrl
        };

        await createBudgetRequest(currentToken, currentSheetId, newRequest);
        await createUsageItem(currentToken, currentSheetId, finalReportItem);
        await createItemReviewHistory(currentToken, currentSheetId, historyLog);

        if (
          !finalReportItem.isBBM &&
          !isBbmDurenSawitRequest(newRequest) &&
          (finalReportItem.buktiFileId || finalReportItem.buktiUrl || photoFile)
        ) {
          triggerPostSaveNonBbmVerification({
            itemId: finalReportItem.id,
            requestId: finalReportItem.requestId,
            spreadsheetId: currentSheetId,
            syncKategoriLaporan: true,
            file: photoFile,
            fileId: finalReportItem.buktiFileId || undefined,
            imageUrl: finalReportItem.buktiUrl || undefined,
            googleAccessToken: currentToken !== 'mock_demo_token' ? currentToken : undefined,
            nominalInput: Number(finalReportItem.nominal) || 0,
            tanggalInput: finalReportItem.tanggalPenggunaan || '',
            keteranganInput: finalReportItem.keterangan || '',
            onVerified: (verifiedStatus, persistedToSheet, nonBbmDetail, noTransaksiBBM) => {
              handlePostSaveNonBbmVerified(
                finalReportItem,
                verifiedStatus,
                persistedToSheet,
                nonBbmDetail,
                noTransaksiBBM
              );
            },
          });
        } else {
          triggerKategoriLaporanSyncForItem({
            item: finalReportItem,
            spreadsheetId: currentSheetId,
            mode: finalReportItem.isBBM || isBbmDurenSawitRequest(newRequest) ? 'BBM' : 'AUTO',
          });
        }

        await removeOfflineTalanganRequest(tReq.id);
        syncedCount++;
      } catch (err) {
        console.error('Failed to sync offline talangan request:', tReq.id, err);
        break;
      }
    }

    // 2. Sync Offline Usage Items
    const reopenedRequestsMap = new Map<string, {
      req: BudgetRequest;
      itemsCount: number;
      totalNominal: number;
      applicantEmail: string;
      latestItem: UsageReportItem;
    }>();

    for (const uItem of pendingUsage) {
      try {
        const photoFile = dataURLtoFile(uItem.photoDataUrl, uItem.photoFileName, uItem.photoBlob);
        const folderId = driveFolderId || DRIVE_FOLDER_ID;
        let uploadResult = { viewUrl: '', fileId: '' };
        if (photoFile && folderId) {
          uploadResult = await uploadReceiptFile(currentToken, folderId, photoFile);
        }

        const nowTime = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
        const finalReportItem: UsageReportItem = {
          id: `ITEM-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
          requestId: uItem.requestId,
          tanggalPenggunaan: uItem.tanggalPenggunaan,
          nominal: uItem.nominal,
          keterangan: uItem.keterangan,
          buktiUrl: uploadResult.viewUrl,
          buktiFileId: uploadResult.fileId,
          statusManager: ItemStatus.PENDING,
          managerComment: '',
          statusAdmin: ItemStatus.PENDING,
          adminComment: '',
          updatedAt: nowTime,
          timestamp: nowTime
        };

        const historyLog: ItemReviewHistory = {
          id: `HIST-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
          itemUid: finalReportItem.id,
          requestUid: uItem.requestId,
          timestamp: nowTime,
          actorRole: Role.USER,
          actorEmail: uItem.userEmail,
          actorNama: getUserDisplayName(uItem.userEmail) || uItem.userEmail,
          actionType: 'ITEM_CREATED',
          status: 'PENDING',
          catatan: 'Item Laporan Pemakaian Offline disinkronkan otomatis',
          tanggalPenggunaan: uItem.tanggalPenggunaan,
          nominal: uItem.nominal,
          keterangan: uItem.keterangan,
          buktiFileId: uploadResult.fileId,
          buktiUrl: uploadResult.viewUrl
        };

        // Check target request for Auto-Reopen & amount update
        let targetReq = requests.find(r => r.id === uItem.requestId);
        if (!targetReq) {
          try {
            const cached = localStorage.getItem('op_app_cached_requests');
            if (cached) {
              const parsed: BudgetRequest[] = JSON.parse(cached);
              targetReq = parsed.find(r => r.id === uItem.requestId);
            }
          } catch {}
        }

        const isTalangan = targetReq && (
          targetReq.id.startsWith('OPT-') ||
          targetReq.id.startsWith('BBMDS') ||
          targetReq.id.startsWith('BBM_DurenSawit') ||
          targetReq.tipePengajuan === 'DANA_TALANGAN' ||
          targetReq.keterangan.startsWith('[DANA TALANGAN]')
        );

        const shouldReopen = Boolean(targetReq && targetReq.status === RequestStatus.CLOSED);
        let updatedReq: BudgetRequest | null = null;

        if (targetReq) {
          if (isTalangan) {
            const existingTotal = usageItems
              .filter(i => i.requestId === targetReq!.id && i.id !== finalReportItem.id)
              .reduce((sum, item) => sum + (Number(item.nominal) || 0), 0);
            const newTotalNominal = existingTotal + Number(finalReportItem.nominal || 0);

            updatedReq = {
              ...targetReq,
              jumlahPengajuan: newTotalNominal,
              status: shouldReopen ? RequestStatus.REPORTING : targetReq.status
            };
          } else if (shouldReopen) {
            updatedReq = {
              ...targetReq,
              status: RequestStatus.REPORTING
            };
          }
        }

        await createUsageItem(currentToken, currentSheetId, finalReportItem);
        await createItemReviewHistory(currentToken, currentSheetId, historyLog);

        if (updatedReq) {
          await updateBudgetRequest(currentToken, currentSheetId, updatedReq);
          setRequests(prev => prev.map(r => r.id === updatedReq!.id ? updatedReq! : r));
          if (selectedRequest?.id === updatedReq.id) {
            setSelectedRequest(updatedReq);
          }
          try {
            const cached = localStorage.getItem('op_app_cached_requests');
            if (cached) {
              const parsed = JSON.parse(cached);
              const updatedCached = parsed.map((r: any) => r.id === updatedReq!.id ? updatedReq! : r);
              localStorage.setItem('op_app_cached_requests', JSON.stringify(updatedCached));
            }
          } catch {}
        }

        if (shouldReopen && targetReq) {
          const reqToTrack = updatedReq || targetReq;
          const existing = reopenedRequestsMap.get(targetReq.id);
          if (existing) {
            existing.itemsCount += 1;
            existing.totalNominal += Number(finalReportItem.nominal || 0);
            existing.latestItem = finalReportItem;
            existing.req = reqToTrack;
          } else {
            reopenedRequestsMap.set(targetReq.id, {
              req: reqToTrack,
              itemsCount: 1,
              totalNominal: Number(finalReportItem.nominal || 0),
              applicantEmail: uItem.userEmail,
              latestItem: finalReportItem
            });
          }
        }

        await removeOfflineUsageItem(uItem.id);
        syncedCount++;

        const isBbmTargetReq = Boolean(targetReq && isBbmDurenSawitRequest(targetReq));
        if (
          !finalReportItem.isBBM &&
          !isBbmTargetReq &&
          (finalReportItem.buktiFileId || finalReportItem.buktiUrl || photoFile)
        ) {
          triggerPostSaveNonBbmVerification({
            itemId: finalReportItem.id,
            requestId: finalReportItem.requestId,
            spreadsheetId: currentSheetId,
            syncKategoriLaporan: true,
            file: photoFile,
            fileId: finalReportItem.buktiFileId || undefined,
            imageUrl: finalReportItem.buktiUrl || undefined,
            googleAccessToken: currentToken !== 'mock_demo_token' ? currentToken : undefined,
            nominalInput: Number(finalReportItem.nominal) || 0,
            tanggalInput: finalReportItem.tanggalPenggunaan || '',
            keteranganInput: finalReportItem.keterangan || '',
            onVerified: (verifiedStatus, persistedToSheet, nonBbmDetail, noTransaksiBBM) => {
              handlePostSaveNonBbmVerified(
                finalReportItem,
                verifiedStatus,
                persistedToSheet,
                nonBbmDetail,
                noTransaksiBBM
              );
            },
          });
        } else {
          triggerKategoriLaporanSyncForItem({
            item: finalReportItem,
            spreadsheetId: currentSheetId,
            mode: finalReportItem.isBBM || isBbmTargetReq ? 'BBM' : 'AUTO',
          });
        }
      } catch (err) {
        console.error('Failed to sync offline usage item:', uItem.id, err);
        break;
      }
    }

    // 3. Sync Offline BBM Refills
    const pendingBbm = await getOfflineBbmRefills();
    for (const bbmItem of pendingBbm) {
      try {
        const photoFile = dataURLtoFile(bbmItem.photoDataUrl, bbmItem.photoFileName, bbmItem.photoBlob);
        const folderId = driveFolderId || DRIVE_FOLDER_ID;
        let finalReportItem = { ...bbmItem.reportItemPayload };

        if (photoFile && folderId) {
          const uploadRes = await uploadReceiptFile(currentToken, folderId, photoFile);
          finalReportItem.buktiUrl = uploadRes.viewUrl;
          finalReportItem.buktiFileId = uploadRes.fileId;
        }

        const reqPayload = { ...bbmItem.reqPayload };
        if (!reqPayload.timestamp && bbmItem.timestamp) {
          reqPayload.timestamp = formatTimestamp(bbmItem.timestamp);
        }
        if (!finalReportItem.timestamp && bbmItem.timestamp) {
          finalReportItem.timestamp = formatTimestamp(bbmItem.timestamp);
        }

        await createBudgetRequest(currentToken, currentSheetId, reqPayload, { skipLock: true });
        await createUsageItem(currentToken, currentSheetId, finalReportItem);
        triggerKategoriLaporanSyncForItem({
          item: finalReportItem,
          spreadsheetId: currentSheetId,
          mode: 'BBM',
        });
        await removeOfflineBbmRefill(bbmItem.id);
        syncedCount++;
      } catch (err) {
        console.error('Failed to sync offline BBM refill:', bbmItem.id, err);
        break;
      }
    }

    // Process Auto-Reopen notifications & audit logs for Finance
    if (reopenedRequestsMap.size > 0) {
      for (const [reqId, reopenInfo] of reopenedRequestsMap.entries()) {
        try {
          const nowTime = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
          const applicantName = getUserDisplayName(reopenInfo.applicantEmail) || reopenInfo.applicantEmail;
          const siteLabel = getSiteLabel(reopenInfo.req.siteId);
          const totalFormatted = formatIDRValue(reopenInfo.totalNominal);

          // 1. Audit Log in ItemReviewHistory
          const reopenAuditLog: ItemReviewHistory = {
            id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
            itemUid: reopenInfo.latestItem.id,
            requestUid: reqId,
            timestamp: nowTime,
            actorRole: Role.USER,
            actorEmail: reopenInfo.applicantEmail,
            actorNama: applicantName,
            actionType: 'UID_REOPENED',
            status: 'REPORTING',
            catatan: `Sistem Otomatis: Status UID dibuka kembali (Auto-Reopen) ke REPORTING karena ada ${reopenInfo.itemsCount} nota offline susulan sebesar ${totalFormatted} yang baru disinkronkan.`,
            tanggalPenggunaan: reopenInfo.latestItem.tanggalPenggunaan,
            nominal: reopenInfo.totalNominal,
            keterangan: `Auto-Reopen: ${reopenInfo.itemsCount} nota offline disinkronkan`,
            buktiFileId: reopenInfo.latestItem.buktiFileId,
            buktiUrl: reopenInfo.latestItem.buktiUrl
          };
          await createItemReviewHistory(currentToken, currentSheetId, reopenAuditLog);

          // 2. Web Push Notification to Finance
          await sendPushToRole(
            Role.FINANCE,
            `Auto-Reopen UID ${reqId}: Nota Offline Susulan`,
            `Perhatian Finance: Terdapat ${reopenInfo.itemsCount} nota offline susulan (${applicantName} - ${siteLabel}) total ${totalFormatted} yang baru disinkronkan. Status UID telah otomatis dibuka kembali (REPORTING) untuk rekonsiliasi ulang.`,
            reopenInfo.req,
            {
              type: 'AUTO_REOPEN',
              requestId: reqId,
              totalAmount: reopenInfo.totalNominal,
              itemsCount: reopenInfo.itemsCount
            }
          );
        } catch (e) {
          console.warn('Gagal memproses notifikasi auto-reopen untuk', reqId, e);
        }
      }
    }

    await refreshOfflineQueues();
    setIsSyncingOfflineReports(false);

    if (syncedCount > 0) {
      if (reopenedRequestsMap.size > 0) {
        setOfflineReportNotice(`${syncedCount} Laporan disinkronkan. ${reopenedRequestsMap.size} UID otomatis dibuka kembali (REPORTING) & Finance telah dinotifikasi.`);
      } else {
        setOfflineReportNotice(`${syncedCount} Laporan disinkronkan.`);
      }
      await handleManualRefresh({ bypassCooldown: true });
      setTimeout(() => setOfflineReportNotice(null), 5000);
    } else {
      setOfflineReportNotice(null);
    }
  };

  useEffect(() => {
    const handleOnline = () => {
      syncOfflineReports();
    };
    window.addEventListener('online', handleOnline);

    const handleFocus = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine && (offlineTalanganList.length > 0 || offlineUsageList.length > 0 || offlineBbmList.length > 0)) {
        syncOfflineReports();
      }
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleFocus);

    const interval = setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine && token && spreadsheetId && (offlineTalanganList.length > 0 || offlineUsageList.length > 0 || offlineBbmList.length > 0)) {
        syncOfflineReports();
      }
    }, 30000);

    if (typeof navigator !== 'undefined' && navigator.onLine && token && spreadsheetId && (offlineTalanganList.length > 0 || offlineUsageList.length > 0 || offlineBbmList.length > 0)) {
      syncOfflineReports();
    }

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleFocus);
      clearInterval(interval);
    };
  }, [token, spreadsheetId, driveFolderId, offlineTalanganList.length, offlineUsageList.length, offlineBbmList.length]);

  const runGoogleAction = async <T,>(
    action: () => Promise<T>,
    errorMessage: string
  ): Promise<T | null> => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await action();
      return result;
    } catch (err: any) {
      console.error(err);
      const isAuthError = err.message && (
        err.message.includes('401') ||
        err.message.toLowerCase().includes('authentication credentials') ||
        err.message.toLowerCase().includes('invalid_grant') ||
        err.message.toLowerCase().includes('unauthorized') ||
        err.message.toLowerCase().includes('token')
      );
      if (isAuthError) {
        await handleGoogleAuthError();
      } else {
        setError(err.message || errorMessage);
      }
      return null;
    } finally {
      setIsLoading(false);
    }
  };

  const handleLogout = async () => {
    // 0. Mark Firebase real-time presence offline cleanly before clearing local session / Firebase auth
    if (userProfile) {
      await markCurrentUserOffline(userProfile, activeRole, activeView);
    }

    // 1. Clear DIOMS user session (Server-Signed Token & Local identity)
    clearStoredSession();
    setUserProfile(null);
    lastSyncCompletedAtRef.current = 0;
    lastSyncSheetIdRef.current = null;
    lastSitesSyncedAtRef.current = 0;
    lastActivitiesSyncedAtRef.current = 0;
    lastManualRefreshAtRef.current = 0;

    // 2. Clear volatile user-specific state & form memory
    setSelectedRequest(null);
    setEditingRequest(null);
    setPendingSharedRecord(null);
    setLoginRejectError(null);
    setError(null);
    setActiveView('dashboard');

    // 3. Smart Hybrid Logout: If user logged in using personal Google OAuth, sign out from Google as well
    if (isPersonalGoogleSession()) {
      try {
        await logout();
        setUser(null);
        setToken(null);
        // Silently restore company Service Account gateway if configured on server
        initAuth(
          (saUser, saToken) => {
            setUser(saUser);
            setToken(saToken);
            setNeedsAuth(false);
          },
          () => {
            setNeedsAuth(true);
          }
        ).catch(() => {});
      } catch (err) {
        console.warn('[handleLogout] Error signing out personal Google session:', err);
      }
    }
  };

  const handleResetGoogleConnection = async () => {
    await logout();
    clearStoredSession();
    loadedForUserKeyRef.current = null;
    lastSyncCompletedAtRef.current = 0;
    lastSyncSheetIdRef.current = null;
    lastSitesSyncedAtRef.current = 0;
    lastActivitiesSyncedAtRef.current = 0;
    lastManualRefreshAtRef.current = 0;
    setUser(null);
    setToken(null);
    setNeedsAuth(true);
    setSpreadsheetId(null);
    setDriveFolderId(null);
    setRequests([]);
    setUsageItems([]);
    setAdminSyncedBbmItems(null);
    setProfiles([]);
    setUserProfile(null);
    setActiveView('dashboard');
  };

  const handleAppLoginSuccess = async (profile: UserProfile, sessionToken?: string, freshProfilesList?: UserProfile[]) => {
    setUserProfile(profile);
    if (sessionToken) {
      storeSessionToken(sessionToken);
    }
    const identifier = (profile.userId && profile.userId.trim()) || (profile.email && profile.email.trim());
    if (identifier) {
      safeSetItem(LOGGED_IN_USER_KEY, identifier);
      try {
        sessionStorage.setItem(LOGGED_IN_USER_KEY, identifier);
      } catch (e) {}
    }
    setProfiles(prev => {
      const baseList = freshProfilesList && freshProfilesList.length > 0 ? freshProfilesList : prev;
      let replaced = false;
      const next = baseList.map(p => {
        const isMatch =
          (p.email && profile.email && p.email.trim().toLowerCase() === profile.email.trim().toLowerCase()) ||
          (p.userId && profile.userId && p.userId.trim().toLowerCase() === profile.userId.trim().toLowerCase());
        if (isMatch) {
          replaced = true;
          return profile;
        }
        return p;
      });
      if (!replaced) {
        next.push(profile);
      }
      safeSetJson('op_app_cached_profiles', next);
      return next;
    });

    if (pendingSharedRecord) {
      if (profile.role === Role.FINANCE || profile.role === Role.ADMINISTRATOR) {
        setActiveRole(profile.role);
        setDashboardTab('APPROVAL');
        setStatusFilter('APPROVED');
        setActiveView('dashboard');
      } else {
        // User logged in, but does NOT have Role Finance / Administrator! Cancel share process & notify user
        const recordToDelete = pendingSharedRecord;
        setPendingSharedRecord(null);
        if (recordToDelete?.id && !recordToDelete.id.startsWith('fallback_share_')) {
          await deleteSharedReceipt(recordToDelete.id);
        }
        setActiveRole(profile.role);
        setActiveView('dashboard');
        setShareAccessDeniedModal({
          open: true,
          userName: profile.nama || profile.userId || profile.email,
          userRole: profile.role,
        });
      }
    } else {
      setActiveRole(profile.role);
      setActiveView('dashboard');
    }
  };

  const handleAppLoginWithCredentials = async (
    userId: string,
    password: string,
    onFormError: (msg: string) => void
  ) => {
    setError(null);
    setIsLoading(true);
    setLoadingStep('Memverifikasi kredensial ke server...');

    try {
      // 1. Verify credentials securely via backend /api/auth/login
      // Passwords of other users are never sent to or stored in the browser
      let authData: any = null;
      try {
        const authResp = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: userId.trim(),
            password: password.trim(),
            spreadsheetId: spreadsheetId || SPREADSHEET_ID
          })
        });
        authData = await authResp.json().catch(() => null);

        if (!authResp.ok || !authData || !authData.success || !authData.user) {
          const errMsg = authData?.error || 'User ID atau Password salah. Silakan periksa kembali.';
          setLoginRejectError(errMsg);
          onFormError(errMsg);
          return;
        }
      } catch (networkErr: any) {
        console.warn('[Login] Network error connecting to /api/auth/login:', networkErr);
        const errMsg = 'Gagal terhubung ke server login. Silakan periksa koneksi internet Anda atau coba beberapa saat lagi.';
        setLoginRejectError(errMsg);
        onFormError(errMsg);
        return;
      }

      const matched: UserProfile = authData.user;

      // 2. Ensure Google Auth token is available for Drive & Sheets operations
      setLoadingStep('Menyiapkan otentikasi Google...');
      let currentToken = token;
      if (!currentToken) {
        try {
          const saData = await fetchServiceAccountToken();
          if (saData && saData.token) {
            currentToken = saData.token;
            setToken(saData.token);
            setNeedsAuth(false);
          }
        } catch (err: any) {
          console.warn('Service Account fetch token error on login:', err);
        }
      }

      let sheetId = spreadsheetId || SPREADSHEET_ID;
      if (!spreadsheetId) {
        setSpreadsheetId(sheetId);
      }

      // 3. Resolve candidate profiles for multi-device conflict detection (without passwords)
      let cachedProfsList: UserProfile[] = [];
      try {
        const cachedStr = localStorage.getItem('op_app_cached_profiles');
        if (cachedStr) cachedProfsList = JSON.parse(cachedStr);
      } catch {}

      let candidateProfiles = profiles && profiles.length > 0 ? profiles : cachedProfsList;
      if (currentToken && sheetId && candidateProfiles.length === 0) {
        try {
          const fetchedProfs = await fetchProfiles(currentToken, sheetId);
          if (fetchedProfs && fetchedProfs.length > 0) {
            candidateProfiles = fetchedProfs;
            setProfiles(candidateProfiles);
            safeSetJson('op_app_cached_profiles', candidateProfiles);
          }
        } catch (profErr) {
          console.warn('Background profiles fetch on login warning:', profErr);
        }
      }

      // 4. Validate Device Access & Device Binding
      const deviceCheck = await validateDeviceAccessAndBind(
        matched,
        currentToken && sheetId
          ? async (updated) => {
              try {
                await saveUserProfile(currentToken!, sheetId!, updated);
              } catch (e) {
                console.warn('Failed to save updated user profile deviceId to sheet:', e);
              }
            }
          : undefined,
        candidateProfiles
      );

      if (!deviceCheck.success) {
        const errMsg = deviceCheck.errorMessage || 'Akses ditolak.';
        setLoginRejectError(errMsg);
        onFormError(errMsg);
        return;
      }

      const finalUser = deviceCheck.updatedUser || matched;
      const updatedProfs = candidateProfiles.map(p => p.email.toLowerCase() === finalUser.email.toLowerCase() ? finalUser : p);
      if (!updatedProfs.some(p => p.email.toLowerCase() === finalUser.email.toLowerCase())) {
        updatedProfs.push(finalUser);
      }
      setProfiles(updatedProfs);
      safeSetJson('op_app_cached_profiles', updatedProfs);

      // Store verified session token once device validation succeeds so post-login warm cache reads are authenticated
      if (authData?.sessionToken) {
        storeSessionToken(authData.sessionToken);
      }

      let syncedProfiles: UserProfile[] = updatedProfs;
      const isRecentInitialSyncFresh =
        !inFlightSyncPromiseRef.current &&
        lastSyncCompletedAtRef.current > 0 &&
        Date.now() - lastSyncCompletedAtRef.current < 30_000 &&
        lastSyncSheetIdRef.current === sheetId &&
        requests.length > 0 &&
        updatedProfs.length > 0;

      if (currentToken && sheetId) {
        if (isRecentInitialSyncFresh) {
          // OPTIMASI-4 (SINGLE-LOGIN-SYNC): Initial batchGet finished < 30s ago — skip duplicate batchGet on login.
          // Hydrate active histories from warm server RAM cache if pre-login history list was empty.
          if (itemReviewHistories.length === 0) {
            try {
              const warmHistories = await fetchActiveItemReviewHistories(currentToken, sheetId, false);
              if (warmHistories && warmHistories.length > 0) {
                const sortedHist = [...warmHistories].sort(
                  (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
                );
                setItemReviewHistories(sortedHist);
                safeSetJson('op_app_cached_item_review_histories', sortedHist, 50);
              }
            } catch (histErr) {
              console.warn('[SINGLE-LOGIN-SYNC] Warm history hydration skipped:', histErr);
            }
          }
        } else {
          try {
            const freshSyncedProfs = await syncAllData(currentToken, sheetId);
            if (freshSyncedProfs && freshSyncedProfs.length > 0) {
              syncedProfiles = freshSyncedProfs;
            }
          } catch (syncErr) {
            console.warn('Background sync on login encountered an error, continuing locally:', syncErr);
          }
        }
      }

      const freshLoggedUser = syncedProfiles.find(p =>
        (finalUser.email && p.email && p.email.trim().toLowerCase() === finalUser.email.trim().toLowerCase()) ||
        (finalUser.userId && p.userId && p.userId.trim().toLowerCase() === finalUser.userId.trim().toLowerCase())
      );
      const mergedFinalUser: UserProfile = freshLoggedUser
        ? { ...freshLoggedUser, mobile: finalUser.mobile, deviceId: finalUser.deviceId || freshLoggedUser.deviceId }
        : finalUser;

      handleAppLoginSuccess(mergedFinalUser, authData?.sessionToken, syncedProfiles);
    } catch (unexpectedErr: any) {
      console.error('[Login] Uncaught error during login flow:', unexpectedErr);
      const errMsg = unexpectedErr?.message || 'Terjadi kesalahan sistem saat memproses login. Silakan coba beberapa saat lagi.';
      setLoginRejectError(errMsg);
      onFormError(errMsg);
    } finally {
      setIsLoading(false);
      setLoadingStep('');
    }
  };

  // Profile Save
  const handleSaveProfile = async (newProfile: UserProfile) => {
    if (!token || !spreadsheetId) return;
    const success = await runGoogleAction(
      () => saveUserProfile(token, spreadsheetId, newProfile),
      'Gagal menyimpan profil.'
    );
    if (success !== null) {
      setUserProfile(newProfile);
      setActiveRole(newProfile.role);
      setProfiles(prev => {
        const next = prev.map(p => (p.email && p.email.toLowerCase() === newProfile.email.toLowerCase()) || (p.userId && p.userId.toLowerCase() === newProfile.userId.toLowerCase()) ? newProfile : p);
        safeSetJson('op_app_cached_profiles', next);
        return next;
      });
      setActiveView('dashboard');
    }
  };

  // Reset Device ID by Administrator
  const handleResetUserDeviceId = async (targetUser: UserProfile, reason: string) => {
    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';

    const updatedProfile: UserProfile = {
      ...targetUser,
      deviceId: ''
    };

    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const timestampStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    const logEntry: ResetDeviceLog = {
      id: `RDL-${Date.now()}`,
      timestamp: timestampStr,
      adminEmail: userProfile?.email || user?.email || 'admin@company.com',
      adminNama: userProfile?.nama || userProfile?.userId || user?.displayName || 'Administrator',
      targetUserEmail: targetUser.email,
      targetUserNama: targetUser.nama || targetUser.userId || targetUser.email,
      oldDeviceId: targetUser.deviceId || '-',
      keterangan: reason || 'Reset Device ID oleh Administrator'
    };

    const success = await runGoogleAction(
      async () => {
        await saveUserProfile(currentToken, currentSheetId, updatedProfile);
        await createResetDeviceLog(currentToken, currentSheetId, logEntry);
      },
      'Gagal mereset Device ID pengguna.'
    );

    if (success !== null) {
      setProfiles(prev => {
        const next = prev.map(p => p.email.toLowerCase() === targetUser.email.toLowerCase() ? updatedProfile : p);
        safeSetJson('op_app_cached_profiles', next);
        return next;
      });
      setResetDeviceLogs(prev => [logEntry, ...prev]);
      safeSetJson('op_app_cached_reset_device_logs', [logEntry, ...resetDeviceLogs], 50);
      if (userProfile && userProfile.email.toLowerCase() === targetUser.email.toLowerCase()) {
        setUserProfile(updatedProfile);
      }
    }
  };

  // Pembersihan Orphan Data ItemReviewHistory
  const handlePurgeOrphanHistories = async (): Promise<{ purgedCount: number; remainingCount: number } | null> => {
    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';

    const validRequestIds = new Set<string>(requests.map(r => r.id).filter(Boolean));
    const validUsageItemIds = new Set<string>(usageItems.map(i => i.id).filter(Boolean));

    let result: { purgedCount: number; remainingCount: number } | null = null;

    const success = await runGoogleAction(
      async () => {
        result = await purgeOrphanItemReviewHistories(currentToken, currentSheetId, validRequestIds, validUsageItemIds);
      },
      'Gagal melakukan pembersihan orphan data ItemReviewHistory.'
    );

    if (success !== null && result) {
      // Refresh local itemReviewHistories state
      const freshHistories = await fetchItemReviewHistories(currentToken, currentSheetId);
      setItemReviewHistories(freshHistories);
      return result;
    }
    return null;
  };

  // Open Shared Receipt Form (Brimo) for Administrator / Finance
  const handleOpenSharedReceiptForm = async () => {
    try {
      const latest = await getLatestSharedReceipt();
      if (latest) {
        setPendingSharedRecord(latest);
      } else {
        setPendingSharedRecord({
          id: 'admin_preview_' + Date.now(),
          blob: new Blob([], { type: 'image/jpeg' }),
          fileName: 'nota_brimo.jpg',
          mimeType: 'image/jpeg',
          timestamp: Date.now(),
        });
      }
    } catch (err) {
      console.error('Error opening shared receipt form:', err);
      setPendingSharedRecord({
        id: 'admin_preview_' + Date.now(),
        blob: new Blob([], { type: 'image/jpeg' }),
        fileName: 'nota_brimo.jpg',
        mimeType: 'image/jpeg',
        timestamp: Date.now(),
      });
    }
  };

  // Profile Update Password
  const handleUpdatePassword = async (newPassword: string) => {
    if (!userProfile) return false;
    const updatedProfile: UserProfile = {
      ...userProfile,
      password: newPassword
    };

    const currentToken = token || '';
    const currentSheetId = spreadsheetId || '';

    const success = await runGoogleAction(
      () => saveUserProfile(currentToken, currentSheetId, updatedProfile),
      'Gagal memperbarui password.'
    );

    if (success !== null) {
      setUserProfile(updatedProfile);
      setProfiles(prev => {
        const next = prev.map(p => (p.email && p.email.toLowerCase() === updatedProfile.email.toLowerCase()) || (p.userId && p.userId.toLowerCase() === updatedProfile.userId.toLowerCase()) ? updatedProfile : p);
        safeSetJson('op_app_cached_profiles', next);
        return next;
      });
      return true;
    }
    return false;
  };

  // Profile Update Foto Profile
  const handleUpdateProfilePhoto = async (currentProf: UserProfile, photoFile?: File | null): Promise<boolean> => {
    if (!currentProf) return false;
    let fotoUrl = currentProf.fotoProfile || '';
    let fotoFileId = currentProf.fotoProfileFileId || '';

    const currentToken = token || '';
    const currentSheetId = spreadsheetId || '';

    if (photoFile) {
      // User uploaded a photo file -> upload to Google Drive if connected
      if (currentToken && driveFolderId && currentToken !== 'mock_demo_token') {
        try {
          const uploadRes = await uploadReceiptFile(currentToken, driveFolderId, photoFile);
          fotoFileId = uploadRes.fileId;
          // Use direct drive thumbnail URL for reliable image rendering across devices
          fotoUrl = `https://drive.google.com/thumbnail?sz=w1000&id=${uploadRes.fileId}`;
        } catch (err) {
          console.warn('Gagal unggah foto profil ke Google Drive, menggunakan base64 data URL:', err);
          fotoUrl = await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target?.result as string || '');
            reader.readAsDataURL(photoFile);
          });
        }
      } else {
        // Fallback for mock/local mode
        fotoUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = (e) => resolve(e.target?.result as string || '');
          reader.readAsDataURL(photoFile);
        });
        fotoFileId = `mock_profile_${Date.now()}`;
      }
    } else if (photoFile === null) {
      // User requested deletion
      fotoUrl = '';
      fotoFileId = '';
    }

    const updatedProfile: UserProfile = {
      ...currentProf,
      fotoProfile: fotoUrl,
      fotoProfileFileId: fotoFileId
    };

    const success = await runGoogleAction(
      () => saveUserProfile(currentToken, currentSheetId, updatedProfile),
      'Gagal memperbarui foto profil.'
    );

    if (success !== null) {
      setUserProfile(updatedProfile);
      setProfiles(prev => prev.map(p => p.email.toLowerCase() === updatedProfile.email.toLowerCase() ? updatedProfile : p));
      safeSetJson('op_app_cached_profiles', profiles.map(p => p.email.toLowerCase() === updatedProfile.email.toLowerCase() ? updatedProfile : p));

      // Reload database profiles ONLY when profile photo changes
      if (currentToken && currentSheetId) {
        try {
          const freshProfiles = await fetchProfiles(currentToken, currentSheetId);
          if (freshProfiles && freshProfiles.length > 0) {
            const merged = freshProfiles;
            setProfiles(merged);
            safeSetJson('op_app_cached_profiles', merged);
            const freshUser = merged.find(p => p.email.toLowerCase() === updatedProfile.email.toLowerCase());
            if (freshUser) {
              setUserProfile(freshUser);
            }
          }
        } catch (reloadErr) {
          console.warn('Gagal memuat ulang database user setelah update foto profil:', reloadErr);
        }
      }

      return true;
    }
    return false;
  };

  // Workflow Action 1: Create or Revise Budget Request
  const handleAddBudgetRequest = async (
    newRequest: BudgetRequest,
    firstItem?: UsageReportItem,
    itemFile?: File | null
  ) => {
    if (!token || !spreadsheetId) return;
    const isExisting = requests.some(r => r.id === newRequest.id);
    const isReqTalangan = newRequest.id.startsWith('OPT-') || newRequest.keterangan.startsWith('[DANA TALANGAN]');

    let finalReportItem: UsageReportItem | undefined = firstItem;

    const historyLog: ItemReviewHistory = {
      id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
      itemUid: newRequest.id,
      requestUid: newRequest.id,
      timestamp: formatTimestamp(new Date()),
      actorRole: userProfile?.role || activeRole || Role.USER,
      actorEmail: userProfile?.email || newRequest.userEmail,
      actorNama: userProfile?.nama || userProfile?.email || newRequest.userEmail,
      actionType: isExisting ? 'PENGAJUAN_REVISED' : 'PENGAJUAN_CREATED',
      status: isExisting ? 'PENGAJUAN REVISI' : 'SUBMITTED',
      catatan: isExisting 
        ? 'Revisi pengajuan anggaran dikirim ulang oleh pemohon' 
        : (isReqTalangan ? 'Pengajuan Dana Talangan & item pertama dibuat' : 'Pengajuan anggaran baru dibuat oleh pemohon'),
      tanggalPenggunaan: newRequest.tanggalPemakaian,
      nominal: newRequest.jumlahPengajuan,
      keterangan: newRequest.keterangan
    };

    const savedResult = await runGoogleAction(
      async () => {
        // If there is an item file to upload for Dana Talangan first item
        if (itemFile && driveFolderId) {
          const uploadResult = await uploadReceiptFile(token, driveFolderId, itemFile);
          if (finalReportItem) {
            finalReportItem = {
              ...finalReportItem,
              buktiUrl: uploadResult.viewUrl,
              buktiFileId: uploadResult.fileId
            };
          }
        }

        if (isExisting) {
          await updateBudgetRequest(token, spreadsheetId, newRequest);
        } else {
          await createBudgetRequest(token, spreadsheetId, newRequest);
        }

        // Atomically store first item in Laporan sheet for Dana Talangan
        if (finalReportItem && !isExisting) {
          finalReportItem = { ...finalReportItem, requestId: newRequest.id };
          await createUsageItem(token, spreadsheetId, finalReportItem);
        }

        historyLog.itemUid = newRequest.id;
        historyLog.requestUid = newRequest.id;
        await createItemReviewHistory(token, spreadsheetId, historyLog);

        return { savedRequest: { ...newRequest }, savedItem: finalReportItem };
      },
      isExisting 
        ? 'Gagal mengupdate revisi pengajuan.' 
        : (isReqTalangan ? 'Gagal menyimpan Pengajuan & Item Dana Talangan.' : 'Gagal menambahkan pengajuan.')
    );

    if (savedResult !== null) {
      const { savedRequest, savedItem } = savedResult;
      setItemReviewHistories(prev => {
        const next = [historyLog, ...prev];
        safeSetJson('op_app_cached_item_review_histories', next, 50);
        return next;
      });
      setRequests(prev => {
        const next = isExisting
          ? prev.map(r => (r.id === savedRequest.id ? savedRequest : r))
          : [savedRequest, ...prev.filter(r => r.id !== savedRequest.id)].sort((a, b) => b.id.localeCompare(a.id));
        safeSetJson('op_app_cached_requests', next, 100);
        return next;
      });
      setEditingRequest(null);
      if (savedItem) {
        setUsageItems(prev => {
          const next = [...prev.filter(i => i.id !== savedItem.id), savedItem];
          safeSetJson('op_app_cached_usage_items', next, 150);
          return next;
        });

        // Post-Save Background AI Verification for Dana Talangan first item if BBM and not yet verified
        if (savedItem.isBBM && !savedItem.bbmVerified && (savedItem.buktiFileId || savedItem.buktiUrl || itemFile)) {
          const cleanedPlat = sanitizePlatNomor(savedItem.platNomorKendaraan || '');
          let resolvedVehicleType: BbmVehicleType = '';
          if (cleanedPlat && cleanedPlat !== 'GENSET') {
            const knownPlats = buildKnownPlatIndex(activities, userProfile?.email);
            const rec = knownPlats.find(p => p.plat === cleanedPlat);
            if (rec?.vehicleType === 'Mobil' || rec?.vehicleType === 'Sepeda Motor') {
              resolvedVehicleType = rec.vehicleType;
            }
          }
          const isMbpUser =
            (userProfile?.role || activeRole) === Role.USER &&
            (userProfile?.subDivisi || '').trim().toUpperCase() === 'MBP';

          triggerPostSaveBbmVerification({
            itemId: savedItem.id,
            spreadsheetId,
            file: itemFile,
            fileId: savedItem.buktiFileId || undefined,
            imageUrl: savedItem.buktiUrl || undefined,
            googleAccessToken: token || undefined,
            nominalInput: Number(savedItem.nominal) || 0,
            tanggalInput: savedItem.tanggalPenggunaan || '',
            platNomorInput: cleanedPlat,
            vehicleType: resolvedVehicleType,
            isGenset: savedItem.isGenset,
            isMbpUser,
            onVerified: (verifiedStatus, persistedToSheet, noTransaksiBBM) => {
              handlePostSaveBbmVerified(savedItem, verifiedStatus, persistedToSheet, noTransaksiBBM);
            },
          });
          triggerKategoriLaporanSyncForItem({
            item: savedItem,
            spreadsheetId,
            mode: 'BBM',
          });
        } else if (
          !savedItem.isBBM &&
          !isBbmDurenSawitRequest(savedRequest) &&
          (savedItem.buktiFileId || savedItem.buktiUrl || itemFile)
        ) {
          triggerPostSaveNonBbmVerification({
            itemId: savedItem.id,
            requestId: savedItem.requestId,
            spreadsheetId,
            syncKategoriLaporan: true,
            file: itemFile,
            fileId: savedItem.buktiFileId || undefined,
            imageUrl: savedItem.buktiUrl || undefined,
            googleAccessToken: token || undefined,
            nominalInput: Number(savedItem.nominal) || 0,
            tanggalInput: savedItem.tanggalPenggunaan || '',
            keteranganInput: savedItem.keterangan || '',
            onVerified: (verifiedStatus, persistedToSheet, nonBbmDetail, noTransaksiBBM) => {
              handlePostSaveNonBbmVerified(
                savedItem,
                verifiedStatus,
                persistedToSheet,
                nonBbmDetail,
                noTransaksiBBM
              );
            },
          });
        } else {
          triggerKategoriLaporanSyncForItem({
            item: savedItem,
            spreadsheetId,
            mode: savedItem.isBBM || isBbmDurenSawitRequest(savedRequest) ? 'BBM' : 'AUTO',
          });
        }
      }
      if (isReqTalangan) {
        setSelectedRequest(savedRequest);
        setActiveView('report-usage');
      } else {
        setActiveView('dashboard');
      }

      // Trigger Web Push Notification for submission or revision (BBM Duren Sawit excluded)
      if (!isBbmDurenSawitRequest(savedRequest)) {
        const requesterName = userProfile?.nama || userProfile?.email || savedRequest.userEmail;
        const siteLabel = getSiteLabel(savedRequest.siteId);
        const nominalStr = formatIDRValue(savedRequest.jumlahPengajuan);
        
        // Determine supervisor/approver (Direktur if created by Manager/Finance, otherwise managerEmail)
        const isManagerOrFinanceRequester = activeRole === Role.MANAGER || activeRole === Role.FINANCE || userProfile?.role === Role.MANAGER || userProfile?.role === Role.FINANCE;
        const targetApproverEmail = savedRequest.managerEmail || (isManagerOrFinanceRequester ? profiles.find(p => p.role === Role.DIREKTUR)?.email : profiles.find(p => p.role === Role.MANAGER)?.email);

        if (targetApproverEmail) {
          if (isExisting) {
            sendPushToEmail(
              targetApproverEmail,
              `Revisi Pengajuan: UID ${savedRequest.id}`,
              `Pemohon ${requesterName} telah mengirim perbaikan pengajuan anggaran (${siteLabel}) sebesar ${nominalStr}.`,
              savedRequest
            ).catch(console.warn);
          } else {
            sendPushToEmail(
              targetApproverEmail,
              `Pengajuan Baru: UID ${savedRequest.id}`,
              `Pengajuan anggaran baru dari ${requesterName} (${siteLabel}) sebesar ${nominalStr} menunggu persetujuan Anda.`,
              savedRequest
            ).catch(console.warn);
          }
        }
      }
    }
  };

  // Workflow Action: Create Adjustment (Admin Direct Action)
  const handleCreateAdjustment = async (
    targetUserEmail: string,
    amount: number,
    type: string,
    notes: string,
    tanggal: string,
    file: File | null
  ) => {
    if (!token || !spreadsheetId) return;

    const createdResult = await runGoogleAction(
      async () => {
        let finalBuktiUrl = '';
        let finalBuktiFileId = '';

        if (file) {
          const targetFolderId = driveFolderId || DRIVE_FOLDER_ID;
          if (!targetFolderId) {
            throw new Error('ID Folder Google Drive belum terinisialisasi.');
          }
          const uploadResult = await uploadReceiptFile(token, targetFolderId, file);
          finalBuktiUrl = uploadResult.viewUrl;
          finalBuktiFileId = uploadResult.fileId;
        }

        // Find target user managerEmail
        const targetUser = profiles.find(p => p.email.toLowerCase() === targetUserEmail.toLowerCase());
        const targetManagerEmail = targetUser?.managerEmail || '';

        // Generate clean collision-resistant unique ID based on selected date
        const uid = generateUniqueUID('ADJ', tanggal, requests);

        const nowTime = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
        const newRequest: BudgetRequest = {
          id: uid,
          userEmail: targetUserEmail,
          managerEmail: targetManagerEmail,
          tanggalPemakaian: tanggal,
          siteId: 'ADJUSTMENT',
          jumlahPengajuan: amount,
          keterangan: `[ADJUSTMENT] ${type} - ${notes}`,
          status: RequestStatus.CLOSED,
          managerActionAmount: amount,
          managerComment: 'Disetujui otomatis oleh Finance',
          adminActionAmount: amount,
          createdAt: nowTime,
          buktiTransferUrl: finalBuktiUrl || undefined,
          buktiTransferFileId: finalBuktiFileId || undefined,
          adminActionTime: nowTime
        };

        const historyLog: ItemReviewHistory = {
          id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
          itemUid: uid,
          requestUid: uid,
          timestamp: formatTimestamp(new Date()),
          actorRole: Role.FINANCE,
          actorEmail: userProfile?.email || 'finance@depotel.co.id',
          actorNama: userProfile?.nama || userProfile?.email || 'Finance',
          actionType: 'APPROVAL_FINANCE',
          status: 'DISETUJUI',
          catatan: `Adjustment Saldo User (${type}) - ${notes}`,
          tanggalPenggunaan: tanggal,
          nominal: amount,
          keterangan: `[ADJUSTMENT] ${type} - ${notes}`,
          buktiUrl: finalBuktiUrl || undefined,
          buktiFileId: finalBuktiFileId || undefined
        };

        await createBudgetRequest(token, spreadsheetId, newRequest);
        historyLog.itemUid = newRequest.id;
        historyLog.requestUid = newRequest.id;
        await createItemReviewHistory(token, spreadsheetId, historyLog);
        return { newRequest: { ...newRequest }, historyLog };
      },
      'Gagal membuat transaksi Adjustment.'
    );

    if (createdResult !== null) {
      setRequests(prev => {
        const next = [createdResult.newRequest, ...prev.filter(r => r.id !== createdResult.newRequest.id)].sort((a, b) => b.id.localeCompare(a.id));
        safeSetJson('op_app_cached_requests', next, 100);
        return next;
      });
      setItemReviewHistories(prev => {
        const next = [createdResult.historyLog, ...prev];
        safeSetJson('op_app_cached_item_review_histories', next, 50);
        return next;
      });

      if (sharedFilePrefill?.recordId) {
        await deleteSharedReceipt(sharedFilePrefill.recordId);
      }
      await clearAllSharedReceipts();
      setSharedFilePrefill(null);
      setAdjustmentInitialUser(null);

      const nominalStr = formatIDRValue(amount);
      sendPushToEmail(
        targetUserEmail,
        `Penyesuaian Saldo (${type})`,
        `Finance telah mencatat transaksi penyesuaian saldo sebesar ${nominalStr}. Catatan: ${notes}`,
        null,
        { type: 'ADJUSTMENT', amount }
      ).catch(console.warn);

      setActiveView('dashboard');
    }
  };

  // Workflow Action 1.5: Submit BBM Refill (BBM Duren Sawit)
  const handleBbmRefillSubmit = async (
    req: BudgetRequest,
    reportItem: UsageReportItem,
    onProgress?: (msg: string) => void
  ) => {
    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';

    const savedItem = await runGoogleAction<UsageReportItem>(
      async () => {
        let finalReportItem = { ...reportItem };

        // Process uploading base64 photo to Google Drive if connected to Google Drive
        if (reportItem.buktiUrl && reportItem.buktiUrl.startsWith('data:')) {
          onProgress?.('Mengunggah foto nota ke Google Drive...');
          if (currentToken !== 'mock_demo_token' && driveFolderId) {
            try {
              const uploadRes = await uploadBase64Image(
                currentToken,
                driveFolderId,
                reportItem.buktiUrl,
                `NOTA_BBM_${req.id}.jpg`
              );
              finalReportItem.buktiUrl = uploadRes.viewUrl;
              finalReportItem.buktiFileId = uploadRes.fileId;
            } catch (err: any) {
              console.warn('Gagal unggah foto nota ke Google Drive, menggunakan URL fallback:', err);
            }
          }
        }

        onProgress?.('Menyimpan data pengajuan BBM...');
        await createBudgetRequest(currentToken, currentSheetId, req, { skipLock: true });
        onProgress?.('Menyimpan data laporan pemakaian...');
        await createUsageItem(currentToken, currentSheetId, finalReportItem);
        onProgress?.('Menyelesaikan transaksi...');
        return finalReportItem;
      },
      'Gagal menyimpan transaksi BBM Duren Sawit.'
    );

    if (savedItem !== null) {
      setRequests(prev => [req, ...prev]);
      setUsageItems(prev => [...prev, savedItem]);
      triggerKategoriLaporanSyncForItem({
        item: savedItem,
        spreadsheetId: currentSheetId,
        mode: 'BBM',
      });
    } else {
      throw new Error('Gagal menyimpan transaksi BBM Duren Sawit. Silakan periksa koneksi atau coba lagi.');
    }
  };

  // Workflow Action 1.6: Submit Transfer Pengisian BBM Duren Sawit (TFDS-)
  const handleTransferBbmDSSubmit = async (
    transferReq: BudgetRequest,
    photoFile: File | null
  ) => {
    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';

    let proofUrl = '';
    let proofFileId = '';

    if (photoFile) {
      const fileToUpload = (await compressTransferReceiptFile(photoFile)) || photoFile;
      if (currentToken !== 'mock_demo_token' && driveFolderId) {
        try {
          const uploadRes = await uploadReceiptFile(currentToken, driveFolderId, fileToUpload);
          proofUrl = uploadRes.viewUrl;
          proofFileId = uploadRes.fileId;
        } catch (uploadErr) {
          console.warn('Gagal unggah foto bukti transfer ke Google Drive, menggunakan URL data fallback:', uploadErr);
          proofUrl = await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.readAsDataURL(photoFile);
          });
        }
      } else {
        proofUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result as string);
          reader.readAsDataURL(photoFile);
        });
      }
    }

    const finalReq: BudgetRequest = {
      ...transferReq,
      buktiTransferUrl: proofUrl || undefined,
      buktiTransferFileId: proofFileId || undefined
    };

    await runGoogleAction(
      async () => {
        await createBudgetRequest(currentToken, currentSheetId, finalReq, { skipLock: true });
        return true;
      },
      'Gagal menyimpan data Transfer Pengisian BBM Duren Sawit.'
    );

    setRequests(prev => [finalReq, ...prev.filter(r => r.id !== finalReq.id)]);
  };

  // Helper to immediately synchronize a single refreshed BudgetRequest row into local state & cache
  const syncSingleRequestLocalState = (liveReq: BudgetRequest) => {
    setRequests(prev => {
      const exists = prev.some(r => r.id === liveReq.id);
      const next = exists
        ? prev.map(r => (r.id === liveReq.id ? liveReq : r))
        : [liveReq, ...prev];
      safeSetJson('op_app_cached_requests', next, 100);
      return next;
    });
    if (selectedRequest?.id === liveReq.id) {
      setSelectedRequest(liveReq);
    }
    if (transferReq?.id === liveReq.id) {
      setTransferReq(liveReq);
    }
  };

  // Live pre-save guard to prevent stale-cache / concurrent Manager or Finance budget review overwrites
  const verifyLiveBudgetRequestForReview = async (
    targetReq: BudgetRequest,
    isFinanceActor: boolean
  ): Promise<BudgetRequest> => {
    if (!token || !spreadsheetId) {
      throw new Error('Koneksi database tidak aktif. Silakan muat ulang aplikasi.');
    }

    let liveReq: BudgetRequest | null = null;
    try {
      liveReq = await fetchBudgetRequestById(token, spreadsheetId, targetReq.id);
    } catch (err: any) {
      const errMsg = String(err?.message || '');
      const isAuthError =
        errMsg.includes('401') ||
        errMsg.toLowerCase().includes('authentication credentials') ||
        errMsg.toLowerCase().includes('invalid_grant') ||
        errMsg.toLowerCase().includes('unauthorized');
      if (isAuthError) {
        await handleGoogleAuthError();
      }
      throw err;
    }

    if (!liveReq) {
      throw new Error(`Pengajuan UID ${targetReq.id} tidak ditemukan di database (kemungkinan telah dihapus).`);
    }

    const alreadyTransferred =
      (liveReq.adminActionAmount || 0) > 0 ||
      [
        RequestStatus.TRANSFERRED,
        RequestStatus.TRANSFER_BERTAHAP,
        RequestStatus.REPORTING,
        RequestStatus.REVIEW_MANAGER,
        RequestStatus.REVIEW_ADMIN,
        RequestStatus.CLOSED
      ].includes(liveReq.status);

    if (alreadyTransferred) {
      syncSingleRequestLocalState(liveReq);
      const nominalInfo = (liveReq.adminActionAmount || 0) > 0 ? ` (${formatIDR(liveReq.adminActionAmount)})` : '';
      const msg = `Aksi dibatalkan: Pengajuan UID ${liveReq.id} sudah ditransfer oleh Finance${nominalInfo} dengan status ${liveReq.status}. Data di layar telah diperbarui.`;
      setError(msg);
      throw new Error(msg);
    }

    if (liveReq.status === RequestStatus.CANCELLED || liveReq.status === RequestStatus.REJECTED) {
      syncSingleRequestLocalState(liveReq);
      const msg = `Aksi dibatalkan: Pengajuan UID ${liveReq.id} sudah berstatus ${liveReq.status}. Data di layar telah diperbarui.`;
      setError(msg);
      throw new Error(msg);
    }

    if (isFinanceActor) {
      if (liveReq.status === RequestStatus.PENDING_APPROVAL) {
        syncSingleRequestLocalState(liveReq);
        const msg = `Aksi dibatalkan: Pengajuan UID ${liveReq.id} masih menunggu persetujuan atasan (${liveReq.status}). Data di layar telah diperbarui.`;
        setError(msg);
        throw new Error(msg);
      }
      if (
        liveReq.status !== RequestStatus.APPROVED &&
        liveReq.status !== RequestStatus.PARTIALLY_APPROVED
      ) {
        syncSingleRequestLocalState(liveReq);
        const msg = `Aksi dibatalkan: Pengajuan UID ${liveReq.id} sudah diproses sebelumnya (status terbaru: ${liveReq.status}). Data di layar telah diperbarui.`;
        setError(msg);
        throw new Error(msg);
      }
    } else {
      const allowedStatuses =
        activeRole === Role.DIREKTUR
          ? [RequestStatus.PENDING_APPROVAL, RequestStatus.PARTIALLY_APPROVED]
          : [RequestStatus.PENDING_APPROVAL];

      if (!allowedStatuses.includes(liveReq.status)) {
        syncSingleRequestLocalState(liveReq);
        const msg = `Aksi dibatalkan: Pengajuan UID ${liveReq.id} sudah diproses sebelumnya (status terbaru: ${liveReq.status}). Data di layar telah diperbarui.`;
        setError(msg);
        throw new Error(msg);
      }
    }

    return liveReq;
  };

  // Workflow Action 2: Review Budget Request (Manager/Direktur/Finance Action)
  const handleReviewBudget = async (approvedAmount: number, comment: string) => {
    if (!token || !spreadsheetId || !reviewBudgetReq) return;
    const isFinance = activeRole === Role.FINANCE || userProfile?.role === Role.FINANCE;

    // Anti race-condition guard: verify latest status directly from Google Sheets before writing
    const liveReq = await verifyLiveBudgetRequestForReview(reviewBudgetReq, isFinance);
    const isApprovedFull = approvedAmount === liveReq.jumlahPengajuan;

    const updated: BudgetRequest = isFinance ? {
      ...liveReq,
      status: RequestStatus.PENDING_PENGAJUAN_TRANSFER,
      managerActionAmount: approvedAmount > 0 ? approvedAmount : (liveReq.managerActionAmount || liveReq.jumlahPengajuan),
      adminActionAmount: 0,
      adminComment: comment,
    } : {
      ...liveReq,
      status: isApprovedFull ? RequestStatus.APPROVED : RequestStatus.PARTIALLY_APPROVED,
      managerActionAmount: approvedAmount,
      managerComment: comment,
      createdAt: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })
    };

    const historyLog: ItemReviewHistory = {
      id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
      itemUid: liveReq.id,
      requestUid: liveReq.id,
      timestamp: formatTimestamp(new Date()),
      actorRole: userProfile?.role || activeRole || (isFinance ? Role.FINANCE : Role.MANAGER),
      actorEmail: userProfile?.email || liveReq.managerEmail,
      actorNama: userProfile?.nama || userProfile?.email || (isFinance ? 'Finance' : activeRole === Role.DIREKTUR ? 'Direktur' : 'Manager'),
      actionType: isFinance ? 'APPROVAL_FINANCE' : activeRole === Role.DIREKTUR ? 'APPROVAL_DIREKTUR' : 'APPROVAL_MANAGER',
      status: 'DISETUJUI',
      catatan: comment,
      tanggalPenggunaan: liveReq.tanggalPemakaian,
      nominal: approvedAmount,
      keterangan: liveReq.keterangan
    };

    const success = await runGoogleAction(
      async () => {
        await updateBudgetRequest(token, spreadsheetId, updated);
        await createItemReviewHistory(token, spreadsheetId, historyLog);
      },
      'Gagal menyimpan persetujuan anggaran.'
    );
    if (success !== null) {
      setItemReviewHistories(prev => {
        const next = [historyLog, ...prev];
        safeSetJson('op_app_cached_item_review_histories', next, 50);
        return next;
      });
      setRequests(prev => {
        const next = prev.map(r => r.id === updated.id ? updated : r);
        safeSetJson('op_app_cached_requests', next, 100);
        return next;
      });

      // Trigger Web Push Notification to Applicant & Finance (BBM Duren Sawit is excluded)
      if (!isBbmDurenSawitRequest(liveReq)) {
        const actorLabel = userProfile?.nama || userProfile?.role || (isFinance ? 'Finance' : 'Atasan');
        const approvedNominalFormatted = formatIDRValue(approvedAmount);
        const pemohonName = getUserDisplayName(liveReq.userEmail);
        const siteLabel = getSiteLabel(liveReq.siteId);
        const applicantEmail = liveReq.userEmail?.toLowerCase().trim();
        const currentActorEmail = userProfile?.email?.toLowerCase().trim();

        // 1. Notify Applicant (USER) - do not notify self if the actor is also the applicant
        if (applicantEmail && applicantEmail !== currentActorEmail) {
          sendPushToEmail(
            liveReq.userEmail,
            `Pengajuan UID ${liveReq.id} Disetujui`,
            `Pengajuan Anda (${siteLabel}) telah disetujui oleh ${actorLabel} sebesar ${approvedNominalFormatted}. Status: ${updated.status}.`,
            liveReq
          ).catch(console.warn);
        }

        // 2. If approved by Manager/Direktur for operational request, notify FINANCE
        // Exclude current actor (manager) and applicant (so they do not receive a duplicate push intended for Finance)
        if (!isFinance && (activeRole === Role.MANAGER || activeRole === Role.DIREKTUR)) {
          sendPushToRole(
            Role.FINANCE,
            `Anggaran Siap Diproses: UID ${liveReq.id}`,
            `Pengajuan ${siteLabel} (${pemohonName}) telah disetujui ${actorLabel} sebesar ${approvedNominalFormatted} dan siap diproses/ditransfer Finance.`,
            liveReq,
            undefined,
            [currentActorEmail, applicantEmail]
          ).catch(console.warn);
        }
      }

      setReviewBudgetReq(null);
    }
  };

  const handleRejectBudget = async (reason: string) => {
    if (!token || !spreadsheetId || !reviewBudgetReq) return;
    const isFinance = activeRole === Role.FINANCE || userProfile?.role === Role.FINANCE;

    // Anti race-condition guard: verify latest status directly from Google Sheets before rejecting
    const liveReq = await verifyLiveBudgetRequestForReview(reviewBudgetReq, isFinance);

    const updated: BudgetRequest = isFinance ? {
      ...liveReq,
      status: RequestStatus.REJECTED,
      adminComment: reason
    } : {
      ...liveReq,
      status: RequestStatus.REJECTED,
      managerActionAmount: 0,
      managerComment: reason
    };

    const historyLog: ItemReviewHistory = {
      id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
      itemUid: liveReq.id,
      requestUid: liveReq.id,
      timestamp: formatTimestamp(new Date()),
      actorRole: userProfile?.role || activeRole || (isFinance ? Role.FINANCE : Role.MANAGER),
      actorEmail: userProfile?.email || liveReq.managerEmail,
      actorNama: userProfile?.nama || userProfile?.email || (isFinance ? 'Finance' : activeRole === Role.DIREKTUR ? 'Direktur' : 'Manager'),
      actionType: isFinance ? 'REVISI_FINANCE' : activeRole === Role.DIREKTUR ? 'REVISI_DIREKTUR' : 'REVISI_MANAGER',
      status: 'REVISI',
      catatan: reason,
      tanggalPenggunaan: liveReq.tanggalPemakaian,
      nominal: liveReq.jumlahPengajuan,
      keterangan: liveReq.keterangan
    };

    const success = await runGoogleAction(
      async () => {
        await updateBudgetRequest(token, spreadsheetId, updated);
        await createItemReviewHistory(token, spreadsheetId, historyLog);
      },
      'Gagal menolak anggaran.'
    );
    if (success !== null) {
      setItemReviewHistories(prev => {
        const next = [historyLog, ...prev];
        safeSetJson('op_app_cached_item_review_histories', next, 50);
        return next;
      });
      setRequests(prev => {
        const next = prev.map(r => r.id === updated.id ? updated : r);
        safeSetJson('op_app_cached_requests', next, 100);
        return next;
      });

      // Trigger Web Push Notification to Applicant (BBM Duren Sawit is excluded)
      if (liveReq.userEmail && !isBbmDurenSawitRequest(liveReq)) {
        const applicantEmail = liveReq.userEmail.toLowerCase().trim();
        const currentActorEmail = userProfile?.email?.toLowerCase().trim();
        if (applicantEmail !== currentActorEmail) {
          const actorLabel = userProfile?.nama || userProfile?.role || (isFinance ? 'Finance' : 'Atasan');
          const siteLabel = getSiteLabel(liveReq.siteId);
          sendPushToEmail(
            liveReq.userEmail,
            `Pengajuan UID ${liveReq.id} Memerlukan Revisi`,
            `Pengajuan Anda (${siteLabel}) ditinjau oleh ${actorLabel}. Catatan: ${reason || '-'}`,
            liveReq
          ).catch(console.warn);
        }
      }

      setReviewBudgetReq(null);
    }
  };

  // Workflow Action 3: Admin Transfer Funds
  const handleAdminTransfer = async (
    transferredAmount: number,
    buktiUrl: string,
    buktiFileId: string,
    adminComment?: string,
    customAdminActionTime?: string,
    isCloseTransferChecked?: boolean
  ) => {
    if (!token || !spreadsheetId || !transferReq) return;

    // Opsi 1: Anti race-condition & anti double-transfer live guard (berlaku untuk OP- maupun OPT-)
    let activeTransferReq: BudgetRequest = transferReq;
    try {
      const liveTransferReq = await fetchBudgetRequestById(token, spreadsheetId, transferReq.id);
      if (!liveTransferReq) {
        throw new Error(`Pengajuan UID ${transferReq.id} tidak ditemukan di database.`);
      }
      activeTransferReq = liveTransferReq;
    } catch (verifyErr: any) {
      const errMsg = String(verifyErr?.message || '');
      if (errMsg.includes('tidak ditemukan di database')) {
        throw verifyErr;
      }
      const isAuthError =
        errMsg.includes('401') ||
        errMsg.toLowerCase().includes('authentication credentials') ||
        errMsg.toLowerCase().includes('invalid_grant') ||
        errMsg.toLowerCase().includes('unauthorized');
      if (isAuthError) {
        await handleGoogleAuthError();
      }
      throw verifyErr;
    }

    const blockTransferWithSync = (msg: string): never => {
      syncSingleRequestLocalState(activeTransferReq);
      setError(msg);
      throw new Error(msg);
    };

    const isReqTalangan =
      activeTransferReq.id.startsWith('OPT-') ||
      activeTransferReq.id.startsWith('BBMDS') ||
      activeTransferReq.id.startsWith('BBM_DurenSawit') ||
      activeTransferReq.tipePengajuan === 'DANA_TALANGAN' ||
      (activeTransferReq.keterangan || '').startsWith('[DANA TALANGAN]');
    const isPendingTalanganTransfer = activeTransferReq.status === RequestStatus.PENDING_TALANGAN_TRANSFER;
    const prevTransferred = activeTransferReq.adminActionAmount || 0;

    // Opsi 3 (Hilir): Cegah transfer pengajuan baru jika User Murni sudah punya >= 1 UID lain yang ditransfer & belum dilaporkan
    // (Melunasi TRANSFER_BERTAHAP pada UID yang sama tetap diperbolehkan karena target ID dikecualikan)
    if (transferredAmount > 0) {
      const requesterProfile = profiles.find(
        p => (p.email || '').trim().toLowerCase() === (activeTransferReq.userEmail || '').trim().toLowerCase()
      );
      const transferGuard = checkUserMurniTransferGuard(
        requesterProfile,
        activeTransferReq,
        requests,
        usageItems,
        itemReviewHistories
      );
      if (transferGuard.isBlocked) {
        blockTransferWithSync(transferGuard.reason);
      }
    }

    // Opsi 2: Hitung targetTotal secara akurat (tidak menjumlahkan log TRANSFERRED/CLOSED sebelumnya)
    const approvedUsageAmount = usageItems
      .filter(item => {
        if (item.requestId !== activeTransferReq.id) return false;
        const mgrApproved =
          item.statusManager === ItemStatus.APPROVED ||
          (item.statusManager || '').toString().toUpperCase() === 'APPROVED';
        const adminApproved =
          item.statusAdmin === ItemStatus.APPROVED ||
          (item.statusAdmin || '').toString().toUpperCase() === 'APPROVED';
        return mgrApproved && adminApproved;
      })
      .reduce((sum, item) => sum + (item.nominal || 0), 0);

    const finApprovalHistories = itemReviewHistories.filter(h => {
      const isMatchingUid = h.requestUid === activeTransferReq.id || h.itemUid === activeTransferReq.id;
      if (!isMatchingUid) return false;
      const actorRoleUpper = (h.actorRole || '').toString().toUpperCase();
      const actionTypeUpper = (h.actionType || '').toString().toUpperCase();
      const statusUpper = (h.status || '').toString().toUpperCase();
      return (
        actorRoleUpper === 'FINANCE' &&
        actionTypeUpper === 'APPROVAL_FINANCE' &&
        statusUpper === 'DISETUJUI' &&
        (h.nominal || 0) > 0
      );
    });
    let finApprovedNominal = 0;
    if (finApprovalHistories.length > 0) {
      const directReqHist = finApprovalHistories.find(
        h => h.requestUid === activeTransferReq.id && (h.nominal || 0) > 0
      );
      finApprovedNominal = directReqHist
        ? directReqHist.nominal
        : finApprovalHistories.reduce((sum, h) => sum + (h.nominal || 0), 0);
    }

    const targetTotal = isReqTalangan
      ? (approvedUsageAmount > 0 ? approvedUsageAmount : activeTransferReq.managerActionAmount)
      : (finApprovedNominal > 0
          ? finApprovedNominal
          : (activeTransferReq.managerActionAmount > 0
              ? activeTransferReq.managerActionAmount
              : activeTransferReq.jumlahPengajuan));

    // Opsi 1A: Blokir status terminal / belum disetujui (berlaku untuk OP- & OPT-)
    if (
      [
        RequestStatus.PENDING_APPROVAL,
        RequestStatus.CANCELLED,
        RequestStatus.REJECTED,
        RequestStatus.CLOSED
      ].includes(activeTransferReq.status)
    ) {
      const msg =
        activeTransferReq.status === RequestStatus.PENDING_APPROVAL
          ? `Transfer dibatalkan: Pengajuan UID ${activeTransferReq.id} masih berstatus PENDING_APPROVAL (belum disetujui Manager/Atasan). Data di layar telah diperbarui.`
          : activeTransferReq.status === RequestStatus.CLOSED
            ? `Transfer dibatalkan: Pengajuan UID ${activeTransferReq.id} sudah berstatus CLOSED (total ditransfer: ${formatIDR(prevTransferred)}). Data di layar telah diperbarui.`
            : `Transfer dibatalkan: Pengajuan UID ${activeTransferReq.id} sudah berstatus ${activeTransferReq.status}. Data di layar telah diperbarui.`;
      blockTransferWithSync(msg);
    }

    // Opsi 1B: Validasi khusus OPT- (Dana Talangan)
    if (isReqTalangan) {
      if (transferredAmount > 0 && !isPendingTalanganTransfer) {
        blockTransferWithSync(
          `Transfer dibatalkan: Dana Talangan UID ${activeTransferReq.id} saat ini berstatus ${activeTransferReq.status} (bukan PENDING_TALANGAN_TRANSFER). Data di layar telah diperbarui.`
        );
      }
      if (transferredAmount === 0) {
        const isValidInitialActivation =
          activeTransferReq.status === RequestStatus.APPROVED ||
          activeTransferReq.status === RequestStatus.PARTIALLY_APPROVED;
        const isValidFinalClosingOnly =
          isPendingTalanganTransfer && targetTotal > 0 && prevTransferred >= targetTotal;
        if (!isValidInitialActivation && !isValidFinalClosingOnly) {
          blockTransferWithSync(
            `Transfer dibatalkan: Dana Talangan UID ${activeTransferReq.id} sudah diproses dengan status ${activeTransferReq.status}. Data di layar telah diperbarui.`
          );
        }
      }
    } else if (transferredAmount === 0) {
      // Opsi 1C: Validasi closing-only Rp 0 pada OP- agar tidak menimpa status yang sudah TRANSFERRED/REPORTING/REVIEW
      const isValidOpClosingOnly =
        targetTotal > 0 &&
        prevTransferred >= targetTotal &&
        [
          RequestStatus.APPROVED,
          RequestStatus.PARTIALLY_APPROVED,
          RequestStatus.PENDING_PENGAJUAN_TRANSFER,
          RequestStatus.TRANSFER_BERTAHAP
        ].includes(activeTransferReq.status);
      if (!isValidOpClosingOnly) {
        blockTransferWithSync(
          `Transfer dibatalkan: Pengajuan UID ${activeTransferReq.id} sudah berstatus ${activeTransferReq.status} dengan total transfer ${formatIDR(prevTransferred)}. Data di layar telah diperbarui.`
        );
      }
    }

    // Opsi 1D: Blokir Sudah Lunas 100% & Over-Transfer terhadap data live Google Sheets (OP- & OPT-)
    const updatedTotalTransferred = prevTransferred + transferredAmount;
    if (transferredAmount > 0 && targetTotal > 0) {
      const liveRemaining = Math.max(0, targetTotal - prevTransferred);
      if (prevTransferred >= targetTotal) {
        blockTransferWithSync(
          `Transfer dibatalkan: Pengajuan UID ${activeTransferReq.id} sudah LUNAS ditransfer di database (${formatIDR(prevTransferred)} dari ${formatIDR(targetTotal)}, status: ${activeTransferReq.status}). Data di layar telah diperbarui.`
        );
      }
      if (updatedTotalTransferred > targetTotal) {
        blockTransferWithSync(
          `Transfer dibatalkan: Total akumulasi transfer (${formatIDR(prevTransferred)} + ${formatIDR(transferredAmount)} = ${formatIDR(updatedTotalTransferred)}) melebihi nominal disetujui (${formatIDR(targetTotal)}). Sisa maksimal yang dapat ditransfer: ${formatIDR(liveRemaining)}. Data di layar telah diperbarui.`
        );
      }
    }

    const nowActionTime = customAdminActionTime || new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

    // 2. Combine URLs and File IDs from live row
    const existingUrls = activeTransferReq.buktiTransferUrl ? activeTransferReq.buktiTransferUrl.split('||').map(u => u.trim()).filter(Boolean) : [];
    if (buktiUrl) existingUrls.push(buktiUrl);
    const combinedBuktiUrl = existingUrls.join('||');

    const existingFileIds = activeTransferReq.buktiTransferFileId ? activeTransferReq.buktiTransferFileId.split('||').map(f => f.trim()).filter(Boolean) : [];
    if (buktiFileId) existingFileIds.push(buktiFileId);
    const combinedFileId = existingFileIds.join('||');

    // 4. Determine status:
    let nextStatus = RequestStatus.TRANSFERRED;
    if (isReqTalangan) {
      if (targetTotal > 0 && updatedTotalTransferred >= targetTotal) {
        nextStatus = RequestStatus.CLOSED;
      } else if (isPendingTalanganTransfer) {
        nextStatus = RequestStatus.PENDING_TALANGAN_TRANSFER;
      }
    } else {
      if ((targetTotal > 0 && updatedTotalTransferred >= targetTotal) || isCloseTransferChecked) {
        nextStatus = RequestStatus.TRANSFERRED;
      } else {
        nextStatus = RequestStatus.TRANSFER_BERTAHAP;
      }
    }

    const updated: BudgetRequest = {
      ...activeTransferReq,
      status: nextStatus,
      adminActionAmount: updatedTotalTransferred,
      buktiTransferUrl: combinedBuktiUrl,
      buktiTransferFileId: combinedFileId,
      adminComment: adminComment || activeTransferReq.adminComment || '',
      adminActionTime: nowActionTime
    };

    const baseTransferCatatan =
      adminComment ||
      (nextStatus === RequestStatus.CLOSED
        ? 'Closing UID Talangan oleh Finance'
        : `Transfer #${existingUrls.length} sebesar ${formatIDR(transferredAmount)}`);
    const finalTransferCatatan =
      !isReqTalangan && isCloseTransferChecked && !baseTransferCatatan.toUpperCase().includes('[CLOSE TRANSFER]')
        ? `${baseTransferCatatan} [Close Transfer]`
        : baseTransferCatatan;

    const historyLog: ItemReviewHistory = {
      id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
      itemUid: activeTransferReq.id,
      requestUid: activeTransferReq.id,
      timestamp: formatTimestamp(new Date()),
      actorRole: userProfile?.role || activeRole || Role.FINANCE,
      actorEmail: userProfile?.email || '',
      actorNama: userProfile?.nama || userProfile?.email || 'Finance',
      actionType: 'APPROVAL_FINANCE',
      status:
        nextStatus === RequestStatus.CLOSED
          ? 'CLOSED'
          : !isReqTalangan && nextStatus === RequestStatus.TRANSFER_BERTAHAP
            ? 'TRANSFER_BERTAHAP'
            : 'TRANSFERRED',
      catatan: finalTransferCatatan,
      tanggalPenggunaan: activeTransferReq.tanggalPemakaian,
      nominal: transferredAmount,
      keterangan: activeTransferReq.keterangan,
      buktiFileId: buktiFileId,
      buktiUrl: buktiUrl
    };

    // Opsi 3: Eksekusi simpan dengan proteksi kegagalan parsial, sinkronisasi cache langsung, & propagasi error ke TransferModal
    const defaultErrMsg = (isReqTalangan && isPendingTalanganTransfer)
      ? 'Gagal memproses transfer dana talangan.'
      : 'Gagal memproses transfer anggaran.';

    let pengajuanUpdatedInDb = false;
    setIsLoading(true);
    setError(null);
    try {
      await updateBudgetRequest(token, spreadsheetId, updated);
      pengajuanUpdatedInDb = true;

      // Sinkronkan state & local cache segera setelah database Pengajuan berhasil diperbarui
      syncSingleRequestLocalState(updated);

      // Catat ke ItemReviewHistory (dengan 1x retry otomatis bila terjadi gangguan jaringan sesaat)
      try {
        await createItemReviewHistory(token, spreadsheetId, historyLog);
      } catch (firstHistErr: any) {
        const firstErrMsg = String(firstHistErr?.message || '');
        if (firstErrMsg.includes('401') || firstErrMsg.toLowerCase().includes('unauthorized')) {
          throw firstHistErr;
        }
        await new Promise(resolve => setTimeout(resolve, 600));
        await createItemReviewHistory(token, spreadsheetId, historyLog);
      }

      if (sharedFilePrefill?.recordId) {
        await deleteSharedReceipt(sharedFilePrefill.recordId);
      }
      await clearAllSharedReceipts();
      setSharedFilePrefill(null);
      setItemReviewHistories(prev => {
        const next = [historyLog, ...prev];
        safeSetJson('op_app_cached_item_review_histories', next, 50);
        return next;
      });

      // Trigger Web Push Notification to Applicant and Manager (BBM Duren Sawit is excluded)
      if (!isBbmDurenSawitRequest(activeTransferReq)) {
        const transferNominalFormatted = formatIDRValue(transferredAmount);
        const siteLabel = getSiteLabel(activeTransferReq.siteId);
        const pemohonName = getUserDisplayName(activeTransferReq.userEmail);
        const applicantEmail = activeTransferReq.userEmail?.toLowerCase().trim();
        const managerEmail = activeTransferReq.managerEmail?.toLowerCase().trim();
        const currentActorEmail = userProfile?.email?.toLowerCase().trim();

        // 1. Notify Applicant (if not the actor)
        if (applicantEmail && applicantEmail !== currentActorEmail) {
          sendPushToEmail(
            activeTransferReq.userEmail,
            `Dana UID ${activeTransferReq.id} Telah Ditransfer`,
            `Finance telah mentransfer dana sebesar ${transferNominalFormatted} untuk pengajuan ${siteLabel}.`,
            updated
          ).catch(console.warn);
        }

        // 2. Notify Manager (if not the actor and not identical to applicant)
        if (managerEmail && managerEmail !== currentActorEmail && managerEmail !== applicantEmail) {
          sendPushToEmail(
            activeTransferReq.managerEmail,
            `Dana Ditransfer: UID ${activeTransferReq.id}`,
            `Dana pengajuan ${pemohonName} (${siteLabel}) sebesar ${transferNominalFormatted} telah ditransfer oleh Finance.`,
            updated
          ).catch(console.warn);
        }
      }

      setTransferReq(null);
    } catch (saveErr: any) {
      console.error(saveErr);
      const errMsg = String(saveErr?.message || '');
      const isAuthError =
        errMsg.includes('401') ||
        errMsg.toLowerCase().includes('authentication credentials') ||
        errMsg.toLowerCase().includes('invalid_grant') ||
        errMsg.toLowerCase().includes('unauthorized');

      if (pengajuanUpdatedInDb) {
        // Pengajuan SUDAH tersimpan di Google Sheets & sudah disinkronkan ke Local Cache; bersihkan prefill agar tidak dipakai ulang
        try {
          if (sharedFilePrefill?.recordId) {
            await deleteSharedReceipt(sharedFilePrefill.recordId);
          }
          await clearAllSharedReceipts();
        } catch {}
        setSharedFilePrefill(null);

        const partialMsg = `Data transfer UID ${updated.id} (${formatIDR(updatedTotalTransferred)}) SUDAH tersimpan di database Pengajuan dan layar telah disinkronkan, namun pencatatan riwayat gagal karena gangguan jaringan. Mohon JANGAN melakukan transfer ulang.`;
        if (isAuthError) {
          await handleGoogleAuthError();
        } else {
          setError(partialMsg);
        }
        throw new Error(partialMsg);
      } else {
        // Pengajuan belum berubah di database; pastikan local cache sinkron dengan liveTransferReq
        syncSingleRequestLocalState(activeTransferReq);
        const failMsg = errMsg || defaultErrMsg;
        if (isAuthError) {
          await handleGoogleAuthError();
        } else {
          setError(failMsg);
        }
        throw new Error(failMsg);
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleRejectTransfer = async (reason: string) => {
    if (!token || !spreadsheetId || !transferReq) return;

    const updated: BudgetRequest = {
      ...transferReq,
      status: RequestStatus.REJECTED,
      managerComment: reason,
      adminComment: reason
    };

    const historyLog: ItemReviewHistory = {
      id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
      itemUid: transferReq.id,
      requestUid: transferReq.id,
      timestamp: formatTimestamp(new Date()),
      actorRole: userProfile?.role || activeRole || Role.FINANCE,
      actorEmail: userProfile?.email || '',
      actorNama: userProfile?.nama || userProfile?.email || 'Finance',
      actionType: 'REVISI_FINANCE',
      status: 'REVISI',
      catatan: reason,
      tanggalPenggunaan: transferReq.tanggalPemakaian,
      nominal: transferReq.jumlahPengajuan,
      keterangan: transferReq.keterangan
    };

    const success = await runGoogleAction(
      async () => {
        await updateBudgetRequest(token, spreadsheetId, updated);
        await createItemReviewHistory(token, spreadsheetId, historyLog);
      },
      'Gagal meminta revisi pengajuan anggaran.'
    );
    if (success !== null) {
      if (sharedFilePrefill?.recordId) {
        await deleteSharedReceipt(sharedFilePrefill.recordId);
      }
      await clearAllSharedReceipts();
      setSharedFilePrefill(null);
      setItemReviewHistories(prev => {
        const next = [historyLog, ...prev];
        safeSetJson('op_app_cached_item_review_histories', next, 50);
        return next;
      });
      setRequests(prev => {
        const next = prev.map(r => r.id === updated.id ? updated : r);
        safeSetJson('op_app_cached_requests', next, 100);
        return next;
      });

      // Trigger Web Push Notification to Applicant and Manager (BBM Duren Sawit is excluded)
      if (!isBbmDurenSawitRequest(transferReq)) {
        const siteLabel = getSiteLabel(transferReq.siteId);
        const pemohonName = getUserDisplayName(transferReq.userEmail);
        const applicantEmail = transferReq.userEmail?.toLowerCase().trim();
        const managerEmail = transferReq.managerEmail?.toLowerCase().trim();
        const currentActorEmail = userProfile?.email?.toLowerCase().trim();

        // 1. Notify Applicant (if not the actor)
        if (applicantEmail && applicantEmail !== currentActorEmail) {
          sendPushToEmail(
            transferReq.userEmail,
            `Pengajuan UID ${transferReq.id} Memerlukan Revisi Transfer`,
            `Catatan Finance: ${reason || '-'}`,
            transferReq
          ).catch(console.warn);
        }

        // 2. Notify Manager (if not the actor and not identical to applicant)
        if (managerEmail && managerEmail !== currentActorEmail && managerEmail !== applicantEmail) {
          sendPushToEmail(
            transferReq.managerEmail,
            `Revisi Transfer: UID ${transferReq.id}`,
            `Finance meminta revisi pengajuan ${pemohonName} (${siteLabel}). Catatan: ${reason || '-'}`,
            transferReq
          ).catch(console.warn);
        }
      }

      setTransferReq(null);
    }
  };

  // Workflow Action 4: User Usage Reporting Management
  const handleAddUsageItem = async (newItem: UsageReportItem) => {
    const updatedUsageItems = [...usageItems.filter(i => i.id !== newItem.id), newItem];
    setUsageItems(updatedUsageItems);

    const targetReq = requests.find(r => r.id === newItem.requestId) || (selectedRequest?.id === newItem.requestId ? selectedRequest : null);
    const isTalangan = targetReq && (
      targetReq.id.startsWith('OPT-') ||
      targetReq.id.startsWith('BBMDS') ||
      targetReq.id.startsWith('BBM_DurenSawit') ||
      targetReq.tipePengajuan === 'DANA_TALANGAN' ||
      targetReq.keterangan.startsWith('[DANA TALANGAN]')
    );

    let updatedReq: BudgetRequest | null = null;
    if (targetReq) {
      if (isTalangan) {
        const reqItems = updatedUsageItems.filter(i => i.requestId === targetReq.id);
        const totalNominal = reqItems.reduce((sum, item) => sum + (Number(item.nominal) || 0), 0);
        let nextStatus = targetReq.status;
        if (targetReq.status === RequestStatus.TRANSFERRED) {
          nextStatus = RequestStatus.REPORTING;
        } else if (targetReq.status === RequestStatus.REVIEW_ADMIN || targetReq.status === RequestStatus.REVIEW_MANAGER) {
          nextStatus = RequestStatus.REVIEW_MANAGER;
        }
        updatedReq = {
          ...targetReq,
          jumlahPengajuan: totalNominal,
          status: nextStatus
        };
      } else if (
        targetReq.status === RequestStatus.TRANSFERRED ||
        targetReq.status === RequestStatus.TRANSFER_BERTAHAP ||
        targetReq.status === RequestStatus.REPORTING ||
        targetReq.status === RequestStatus.REVIEW_ADMIN ||
        targetReq.status === RequestStatus.REVIEW_MANAGER ||
        targetReq.status === RequestStatus.CLOSED
      ) {
        updatedReq = { ...targetReq, status: RequestStatus.REVIEW_MANAGER };
      }
    }

    if (updatedReq) {
      setSelectedRequest(updatedReq);
      setRequests(prev => prev.map(r => r.id === updatedReq!.id ? updatedReq! : r));
    }

    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const timestampStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    const createHistoryLog: ItemReviewHistory = {
      id: `IRH-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
      itemUid: newItem.id,
      requestUid: newItem.requestId,
      timestamp: timestampStr,
      actorRole: activeRole || userProfile?.role || 'USER',
      actorEmail: userProfile?.email || user?.email || '',
      actorNama: userProfile?.nama || userProfile?.userId || user?.displayName || 'User',
      actionType: 'ITEM_CREATED',
      status: 'PENDING',
      catatan: 'Item laporan baru dibuat oleh user',
      tanggalPenggunaan: newItem.tanggalPenggunaan,
      nominal: newItem.nominal,
      keterangan: newItem.keterangan,
      buktiFileId: newItem.buktiFileId,
      buktiUrl: newItem.buktiUrl
    };

    const success = await runGoogleAction(
      async () => {
        await createUsageItem(currentToken, currentSheetId, newItem);
        if (updatedReq) {
          await updateBudgetRequest(currentToken, currentSheetId, updatedReq);
        }
        await createItemReviewHistory(currentToken, currentSheetId, createHistoryLog);
      },
      'Gagal menambahkan item penggunaan.'
    );

    if (success !== null) {
      setItemReviewHistories(prev => {
        const next = [createHistoryLog, ...prev];
        safeSetJson('op_app_cached_item_review_histories', next, 50);
        return next;
      });
      safeSetJson('op_app_cached_usage_items', updatedUsageItems, 150);
      if (updatedReq) {
        setRequests(prev => {
          const next = prev.map(r => r.id === updatedReq!.id ? updatedReq! : r);
          safeSetJson('op_app_cached_requests', next, 100);
          return next;
        });
      }
    }
  };

  const handleUpdateUsageItem = async (updatedItem: UsageReportItem) => {
    const prevItemBeforeEdit = usageItems.find(i => i.id === updatedItem.id);
    const didChangeReceiptOrNominal =
      !prevItemBeforeEdit ||
      prevItemBeforeEdit.nominal !== updatedItem.nominal ||
      prevItemBeforeEdit.buktiFileId !== updatedItem.buktiFileId ||
      prevItemBeforeEdit.buktiUrl !== updatedItem.buktiUrl ||
      Boolean(prevItemBeforeEdit.isBBM) !== Boolean(updatedItem.isBBM);
    const updatedUsageItems = usageItems.map(i => i.id === updatedItem.id ? updatedItem : i);
    setUsageItems(updatedUsageItems);

    const targetReq = requests.find(r => r.id === updatedItem.requestId) || (selectedRequest?.id === updatedItem.requestId ? selectedRequest : null);
    const isTalangan = targetReq && (
      targetReq.id.startsWith('OPT-') ||
      targetReq.id.startsWith('BBMDS') ||
      targetReq.id.startsWith('BBM_DurenSawit') ||
      targetReq.tipePengajuan === 'DANA_TALANGAN' ||
      targetReq.keterangan.startsWith('[DANA TALANGAN]')
    );

    let updatedReq: BudgetRequest | null = null;
    if (targetReq) {
      if (isTalangan) {
        const reqItems = updatedUsageItems.filter(i => i.requestId === targetReq.id);
        const totalNominal = reqItems.reduce((sum, item) => sum + (Number(item.nominal) || 0), 0);
        let nextStatus = targetReq.status;
        if (targetReq.status === RequestStatus.TRANSFERRED) {
          nextStatus = RequestStatus.REPORTING;
        } else if (targetReq.status === RequestStatus.REVIEW_ADMIN || targetReq.status === RequestStatus.REVIEW_MANAGER) {
          nextStatus = RequestStatus.REVIEW_MANAGER;
        }
        updatedReq = {
          ...targetReq,
          jumlahPengajuan: totalNominal,
          status: nextStatus
        };
      } else if (
        targetReq.status === RequestStatus.TRANSFERRED ||
        targetReq.status === RequestStatus.TRANSFER_BERTAHAP ||
        targetReq.status === RequestStatus.REPORTING ||
        targetReq.status === RequestStatus.REVIEW_ADMIN ||
        targetReq.status === RequestStatus.REVIEW_MANAGER ||
        targetReq.status === RequestStatus.CLOSED
      ) {
        const reqItemsAfterEdit = updatedUsageItems.filter(i => i.requestId === targetReq.id);
        const hasRemainingRejected = reqItemsAfterEdit.some(
          i => i.statusManager === ItemStatus.REJECTED || i.statusAdmin === ItemStatus.REJECTED
        );
        updatedReq = {
          ...targetReq,
          status: hasRemainingRejected ? RequestStatus.REPORTING : RequestStatus.REVIEW_MANAGER
        };
      }
    }

    if (updatedReq) {
      setSelectedRequest(updatedReq);
      setRequests(prev => prev.map(r => r.id === updatedReq!.id ? updatedReq! : r));
    }

    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const timestampStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    const editHistoryLog: ItemReviewHistory = {
      id: `IRH-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
      itemUid: updatedItem.id,
      requestUid: updatedItem.requestId,
      timestamp: timestampStr,
      actorRole: activeRole || userProfile?.role || 'USER',
      actorEmail: userProfile?.email || user?.email || '',
      actorNama: userProfile?.nama || userProfile?.userId || user?.displayName || 'User',
      actionType: 'PERBAIKAN_USER',
      status: 'PERBAIKAN',
      catatan: 'Perbaikan item/bukti nota dilakukan oleh user',
      tanggalPenggunaan: updatedItem.tanggalPenggunaan,
      nominal: updatedItem.nominal,
      keterangan: updatedItem.keterangan,
      buktiFileId: updatedItem.buktiFileId,
      buktiUrl: updatedItem.buktiUrl
    };

    const success = await runGoogleAction(
      async () => {
        await updateUsageItem(currentToken, currentSheetId, updatedItem, {
          preserveAiColumnsIfEmpty: !didChangeReceiptOrNominal
        });
        if (updatedReq) {
          await updateBudgetRequest(currentToken, currentSheetId, updatedReq);
        }
        await createItemReviewHistory(currentToken, currentSheetId, editHistoryLog);
      },
      'Gagal memperbarui item penggunaan.'
    );

    if (success !== null) {
      setItemReviewHistories(prev => {
        const next = [editHistoryLog, ...prev];
        safeSetJson('op_app_cached_item_review_histories', next, 50);
        return next;
      });
      safeSetJson('op_app_cached_usage_items', updatedUsageItems, 150);
      if (updatedItem.isBBM) {
        updateCachedBbmUsageItemInPlace(updatedItem.id, {
          bbmVerified: updatedItem.bbmVerified || '',
          noTransaksiBBM: updatedItem.noTransaksiBBM || ''
        });
      }
      if (updatedReq) {
        setRequests(prev => {
          const next = prev.map(r => r.id === updatedReq!.id ? updatedReq! : r);
          safeSetJson('op_app_cached_requests', next, 100);
          return next;
        });
      }
    }
  };


  const handleDeleteUsageItem = async (itemId: string, deleteAssociatedRequest?: boolean) => {
    const deletedItem = usageItems.find(i => i.id === itemId);
    const targetReqId = deletedItem?.requestId || selectedRequest?.id || '';
    const targetReq = requests.find(r => r.id === targetReqId) || (selectedRequest?.id === targetReqId ? selectedRequest : null);

    const isUserDeleting = (activeRole || userProfile?.role) === Role.USER;
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const timestampStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    const deleteHistoryLog: ItemReviewHistory | null = isUserDeleting
      ? {
          id: `IRH-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
          itemUid: itemId,
          requestUid: targetReqId || itemId,
          timestamp: timestampStr,
          actorRole: Role.USER,
          actorEmail: userProfile?.email || user?.email || '',
          actorNama: userProfile?.nama || userProfile?.userId || user?.displayName || 'User',
          actionType: 'ITEM_DELETED',
          status: 'DELETED',
          catatan: deleteAssociatedRequest && targetReq
            ? 'Item laporan dan UID Dana Talangan terkait dihapus oleh user'
            : 'Item laporan penggunaan dihapus oleh user',
          tanggalPenggunaan: deletedItem?.tanggalPenggunaan || targetReq?.tanggalPemakaian || '',
          nominal: Number(deletedItem?.nominal) || 0,
          keterangan: deletedItem?.keterangan || targetReq?.keterangan || '',
          buktiFileId: deletedItem?.buktiFileId || '',
          buktiUrl: deletedItem?.buktiUrl || ''
        }
      : null;

    if (deleteAssociatedRequest && targetReq) {
      // Guardrail khusus ROLE USER: pastikan UID OPT- belum ditransfer / ditutup dan item belum disetujui final
      if (isUserDeleting) {
        const hasTransferOrClosed =
          (Number(targetReq.adminActionAmount) || 0) > 0 ||
          [
            RequestStatus.PENDING_TALANGAN_TRANSFER,
            RequestStatus.TRANSFERRED,
            RequestStatus.TRANSFER_BERTAHAP,
            RequestStatus.CLOSED
          ].includes(targetReq.status);
        const isDeletedItemRejected =
          deletedItem?.statusManager === ItemStatus.REJECTED ||
          deletedItem?.statusAdmin === ItemStatus.REJECTED;
        const isDeletedItemApprovedWithoutReject =
          !!deletedItem &&
          (deletedItem.statusManager === ItemStatus.APPROVED || deletedItem.statusAdmin === ItemStatus.APPROVED) &&
          !isDeletedItemRejected;

        if (isBbmDurenSawitRequest(targetReq) || hasTransferOrClosed || isDeletedItemApprovedWithoutReject) {
          throw new Error(
            'Transaksi UID Talangan ini tidak dapat dihapus karena sudah disetujui atau telah memasuki tahap transfer Finance.'
          );
        }
      }

      // 1. Perform database deletion in Google Sheets first so failure keeps local state intact
      const currentToken = token || 'mock_demo_token';
      const currentSheetId = spreadsheetId || 'mock_sheet_id';

      const success = await runGoogleAction(
        async () => {
          // Delete item from Laporan sheet
          await deleteUsageItem(currentToken, currentSheetId, itemId);
          // Delete budget request from Pengajuan sheet
          await deleteBudgetRequest(currentToken, currentSheetId, targetReq.id);
          // Record deletion audit trail in ItemReviewHistory for USER role
          if (deleteHistoryLog) {
            await createItemReviewHistory(currentToken, currentSheetId, deleteHistoryLog);
          }
        },
        'Gagal menghapus item laporan dan UID terkait.'
      );

      if (success === null) {
        throw new Error('Gagal menghapus item laporan dan UID terkait dari database.');
      }

      // 2. Update local state, cached storage, and audit trail after successful deletion
      triggerKategoriLaporanDelete({
        itemId,
        requestUid: targetReq.id,
        spreadsheetId: currentSheetId,
      });
      const remainingUsageItems = usageItems.filter(i => i.id !== itemId && i.requestId !== targetReq.id);
      const remainingRequests = requests.filter(r => r.id !== targetReq.id);
      setUsageItems(remainingUsageItems);
      setRequests(remainingRequests);
      safeSetJson('op_app_cached_usage_items', remainingUsageItems, 150);
      safeSetJson('op_app_cached_requests', remainingRequests, 100);

      if (deleteHistoryLog) {
        setItemReviewHistories(prev => {
          const next = [deleteHistoryLog, ...prev];
          safeSetJson('op_app_cached_item_review_histories', next, 50);
          return next;
        });
      }

      if (selectedRequest?.id === targetReq.id) {
        setSelectedRequest(null);
      }
      setActiveView('dashboard');
      return;
    }

    // Guardrail khusus ROLE USER pada UID OP-: hanya boleh hapus item yang belum ada approval Manager/Finance (PENDING) atau berstatus REJECTED
    if (isUserDeleting && targetReq && isOpBiasaRequest(targetReq)) {
      if (targetReq.status === RequestStatus.CLOSED || (deletedItem && !canUserDeleteOpUsageItem(targetReq, deletedItem))) {
        throw new Error(
          'Item laporan UID OP- yang sudah disetujui Manager atau Finance tidak dapat dihapus.'
        );
      }
    }

    const updatedUsageItems = usageItems.filter(i => i.id !== itemId);

    let updatedReq: BudgetRequest | null = null;
    if (targetReq) {
      const isTalangan =
        targetReq.id.startsWith('OPT-') ||
        targetReq.id.startsWith('BBMDS') ||
        targetReq.id.startsWith('BBM_DurenSawit') ||
        targetReq.tipePengajuan === 'DANA_TALANGAN' ||
        targetReq.keterangan.startsWith('[DANA TALANGAN]');

      if (deletedItem && isTalangan) {
        const reqItems = updatedUsageItems.filter(i => i.requestId === targetReq.id);
        const totalNominal = reqItems.reduce((sum, item) => sum + (Number(item.nominal) || 0), 0);
        updatedReq = {
          ...targetReq,
          jumlahPengajuan: totalNominal
        };
      } else if (isUserDeleting && isOpBiasaRequest(targetReq)) {
        const remainingOnlineItems = updatedUsageItems.filter(i => i.requestId === targetReq.id);
        const remainingOfflineItems = offlineUsageList.filter(o => o.requestId === targetReq.id);
        if (
          remainingOnlineItems.length === 0 &&
          remainingOfflineItems.length === 0 &&
          (Number(targetReq.adminActionAmount) || 0) > 0
        ) {
          const isTransferBertahapByDiff = getTransferBertahap(
            targetReq,
            itemReviewHistories,
            updatedUsageItems
          );
          const revertedStatus = resolveOpStatusAfterAllItemsDeleted(
            targetReq,
            itemReviewHistories,
            isTransferBertahapByDiff
          );
          updatedReq = {
            ...targetReq,
            status: revertedStatus
          };
          if (deleteHistoryLog) {
            deleteHistoryLog.catatan = `Item laporan terakhir UID OP- dihapus oleh user; status UID dikembalikan ke ${revertedStatus}`;
          }
        }
      }
    }

    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';

    const success = await runGoogleAction(
      async () => {
        await deleteUsageItem(currentToken, currentSheetId, itemId);
        if (updatedReq) {
          await updateBudgetRequest(currentToken, currentSheetId, updatedReq);
        }
        if (deleteHistoryLog) {
          await createItemReviewHistory(currentToken, currentSheetId, deleteHistoryLog);
        }
      },
      'Gagal menghapus item penggunaan.'
    );
    if (success !== null) {
      triggerKategoriLaporanDelete({
        itemId,
        spreadsheetId: currentSheetId,
      });
      setUsageItems(updatedUsageItems);
      safeSetJson('op_app_cached_usage_items', updatedUsageItems, 150);
      if (deleteHistoryLog) {
        setItemReviewHistories(prev => {
          const next = [deleteHistoryLog, ...prev];
          safeSetJson('op_app_cached_item_review_histories', next, 50);
          return next;
        });
      }
      if (updatedReq) {
        if (selectedRequest?.id === updatedReq.id) {
          setSelectedRequest(updatedReq);
        }
        setRequests(prev => {
          const next = prev.map(r => r.id === updatedReq!.id ? updatedReq! : r);
          safeSetJson('op_app_cached_requests', next, 100);
          return next;
        });
      }
    } else {
      throw new Error('Gagal menghapus item penggunaan dari database.');
    }
  };

  const handleSubmitUsageReport = async (req: BudgetRequest) => {
    if (!token || !spreadsheetId) return;
    const updatedReq: BudgetRequest = {
      ...req,
      status: RequestStatus.REVIEW_MANAGER
    };
    const success = await runGoogleAction(
      () => updateBudgetRequest(token, spreadsheetId, updatedReq),
      'Gagal mengirim laporan penggunaan.'
    );
    if (success !== null) {
      setRequests(prev => {
        const next = prev.map(r => r.id === updatedReq.id ? updatedReq : r);
        safeSetJson('op_app_cached_requests', next, 100);
        return next;
      });

      // Trigger Web Push Notification to Manager / Direct Supervisor
      if (!isBbmDurenSawitRequest(req)) {
        const isManagerOrFinanceRequester = activeRole === Role.MANAGER || activeRole === Role.FINANCE || userProfile?.role === Role.MANAGER || userProfile?.role === Role.FINANCE;
        const targetApproverEmail = req.managerEmail || (isManagerOrFinanceRequester ? profiles.find(p => p.role === Role.DIREKTUR)?.email : profiles.find(p => p.role === Role.MANAGER)?.email);
        
        if (targetApproverEmail) {
          const pemohonName = userProfile?.nama || getUserDisplayName(req.userEmail);
          const siteLabel = getSiteLabel(req.siteId);
          sendPushToEmail(
            targetApproverEmail,
            `Laporan Penggunaan: UID ${req.id}`,
            `Pemohon ${pemohonName} telah menyerahkan laporan pertanggungjawaban anggaran (${siteLabel}) untuk diperiksa.`,
            req
          ).catch(console.warn);
        }
      }

      setSelectedRequest(null);
      setActiveView('dashboard');
    }
  };

  const handleSaveActivity = async (
    activityData: {
      tanggal: string;
      siteId: string;
      siteName: string;
      coordinatesDb: string;
      coordinatesActual: string;
      keterangan: string;
      jenisKendaraan?: string;
      platNomor?: string;
      isBackup?: boolean;
      indikasiFake?: boolean;
      fakeReason?: string;
      gpsAccuracyMeters?: number | null;
      clientCapturedAtMs?: number;
    },
    photoFile?: File
  ) => {
    const rawCoord = (activityData.coordinatesActual || '').trim().toLowerCase();
    const isInvalidGps =
      !rawCoord ||
      rawCoord.includes('tidak') ||
      rawCoord.includes('belum') ||
      rawCoord.includes('gagal') ||
      rawCoord.includes('error');
    if (isInvalidGps) {
      throw new Error('Data koordinat GPS wajib ada untuk menyimpan Log Kegiatan Harian.');
    }

    let activeToken = token;
    let savedActivity: UserActivity;

    if (activeToken === 'mock_demo_token') {
      const mockId = `mock_act_file_${Date.now()}`;
      const todayStr = activityData.tanggal.replace(/-/g, '');
      const randomDigits = Math.floor(1000 + Math.random() * 9000);
      const activityId = `ACT-${todayStr}-${randomDigits}`;
      savedActivity = {
        id: activityId,
        userEmail: userProfile?.email || user?.email || '',
        tanggal: activityData.tanggal,
        createdAt: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
        siteId: activityData.siteId,
        siteName: activityData.siteName,
        coordinatesDb: activityData.coordinatesDb,
        coordinatesActual: activityData.coordinatesActual,
        keterangan: activityData.keterangan,
        buktiUrl: photoFile ? `https://drive.google.com/file/d/${mockId}/view` : '',
        buktiFileId: photoFile ? mockId : undefined,
        indikasiFake: activityData.indikasiFake ?? false,
        fakeReason: activityData.fakeReason || '',
        jenisKendaraan: activityData.jenisKendaraan || '',
        platNomor: (activityData.platNomor || '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
        isBackup: activityData.isBackup
      };
      await createUserActivity('mock_demo_token', spreadsheetId || 'mock_sheet_id', savedActivity);
    } else {
      // Deterministic idempotency key per distinct capture/payload so retries never create duplicate Drive files or Sheet rows
      const actorEmail = (userProfile?.email || user?.email || '').trim().toLowerCase();
      const clientSubmissionId = [
        actorEmail,
        activityData.tanggal,
        activityData.siteId,
        activityData.coordinatesActual,
        (activityData.keterangan || '').slice(0, 60),
        photoFile?.name || '',
        photoFile?.size || 0
      ].join('|');

      // Unified atomic server pipeline: pre-verifies Sheet -> uploads photo -> appends Activity row -> rolls back Drive file on failure
      savedActivity = await submitActivityViaServer(
        {
          tanggal: activityData.tanggal,
          siteId: activityData.siteId,
          siteName: activityData.siteName,
          coordinatesDb: activityData.coordinatesDb,
          coordinatesActual: activityData.coordinatesActual,
          keterangan: activityData.keterangan,
          jenisKendaraan: activityData.jenisKendaraan,
          platNomor: activityData.platNomor,
          isBackup: activityData.isBackup,
          indikasiFake: activityData.indikasiFake,
          fakeReason: activityData.fakeReason,
          gpsAccuracyMeters: activityData.gpsAccuracyMeters,
          clientCapturedAtMs: activityData.clientCapturedAtMs,
          spreadsheetId: spreadsheetId || undefined,
          driveFolderId: driveFolderId || DRIVE_FOLDER_ID,
          clientSubmissionId
        },
        photoFile
      );
    }

    // Update activities state & local cache in-place without redundant full-sheet GET Activity
    setActivities(prev => {
      const exists = prev.some(a => a.id.toUpperCase() === savedActivity.id.toUpperCase());
      const next = exists
        ? prev.map(a => (a.id.toUpperCase() === savedActivity.id.toUpperCase() ? savedActivity : a))
        : [savedActivity, ...prev];
      safeSetJson('op_app_cached_activities', next, 30);
      return next;
    });

    // Seamless Background Auto-Bind check on activity submission
    if (userProfile && activeToken && spreadsheetId) {
      const isMobileUser =
        userProfile.mobile === true ||
        String(userProfile.mobile).trim().toUpperCase() === 'TRUE' ||
        String(userProfile.mobile).trim().toUpperCase() === 'YA' ||
        String(userProfile.mobile).trim() === '1';

      if (isMobileUser && isMobileDevice() && !userProfile.deviceId) {
        validateDeviceAccessAndBind(
          userProfile,
          async (boundProfile) => {
            try {
              await saveUserProfile(activeToken!, spreadsheetId, boundProfile);
            } catch (e) {
              console.warn('Auto-bind on activity submission error:', e);
            }
          },
          profiles
        ).then((res) => {
          if (res.success && res.updatedUser) {
            setUserProfile(res.updatedUser);
            setProfiles(prev => prev.map(p => p.email.toLowerCase() === res.updatedUser!.email.toLowerCase() ? res.updatedUser! : p));
          }
        }).catch(console.warn);
      }
    }
  };

  const handleSaveManualActivity = async (
    manualData: ManualActivitySubmitData,
    photoFile: File
  ) => {
    let activeToken = token;
    if (!activeToken || activeToken === 'mock_demo_token' || isGoogleTokenExpired()) {
      try {
        const saData = await fetchServiceAccountToken();
        if (saData && saData.token) {
          activeToken = saData.token;
          setToken(saData.token);
        }
      } catch (e) {}
    }

    if (!activeToken || !spreadsheetId) {
      throw new Error('Koneksi database tidak aktif. Silakan segarkan aplikasi.');
    }

    let finalBuktiUrl = '';
    let finalBuktiFileId = '';

    if (photoFile) {
      if (activeToken === 'mock_demo_token') {
        const mockId = `mock_act_file_${Date.now()}`;
        finalBuktiUrl = `https://drive.google.com/file/d/${mockId}/view`;
        finalBuktiFileId = mockId;
      } else {
        // Pengaman Kepemilikan Drive: Wajib menggunakan token yang terverifikasi milik tjatur.sadono@gmail.com
        const { resolveStrictDepotelToken, uploadReceiptFileStrictDepotel } = await import('./lib/photoMigration');
        const depotelAuth = await resolveStrictDepotelToken(activeToken);
        if (!depotelAuth.isDepotel || !depotelAuth.token) {
          throw new Error(
            `Pengaman Kepemilikan Drive: Token aktif saat ini terhubung ke '${depotelAuth.email || 'akun lain'}' (bukan 'tjatur.sadono@gmail.com'). Pengunggahan ditolak agar foto tercatat atas nama 'tjatur.sadono@gmail.com'. Silakan klik tombol 'Hubungkan Sesi tjatur.sadono@gmail.com' pada form ini terlebih dahulu.`
          );
        }
        activeToken = depotelAuth.token;
        setToken(depotelAuth.token);

        const uploadResult = await uploadReceiptFileStrictDepotel(
          depotelAuth.token,
          driveFolderId || DRIVE_FOLDER_ID,
          photoFile
        );
        finalBuktiUrl = uploadResult.viewUrl;
        finalBuktiFileId = uploadResult.fileId;
      }
    }

    const todayStr = manualData.tanggal.replace(/-/g, '');
    const randomDigits = Math.floor(1000 + Math.random() * 9000);
    const activityId = `ACT-MANUAL-${todayStr}-${randomDigits}`;

    const adminEmail = userProfile?.email || user?.email || 'admin@depotel.com';
    const createdAtTime = `${manualData.tanggal} ${manualData.jam || '12:00'}`;
    const nowTimestamp = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

    const newActivity: UserActivity = {
      id: activityId,
      userEmail: manualData.userEmail,
      tanggal: manualData.tanggal,
      createdAt: createdAtTime,
      timestamp: nowTimestamp,
      siteId: manualData.siteId,
      siteName: manualData.siteName,
      coordinatesDb: manualData.coordinatesDb,
      coordinatesActual: manualData.coordinatesActual || `[MANUAL ADMIN] ${manualData.coordinatesDb || '-'}`,
      keterangan: `[INPUT SUSULAN ADMIN: ${adminEmail}] ${manualData.keterangan} (Alasan: ${manualData.alasanSusulan})`,
      buktiUrl: finalBuktiUrl,
      buktiFileId: finalBuktiFileId || undefined,
      indikasiFake: false,
      fakeReason: `Manual Activity Report oleh Admin: ${adminEmail} (Alasan: ${manualData.alasanSusulan})`,
      jenisKendaraan: manualData.jenisKendaraan || '',
      platNomor: (manualData.platNomor || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, ''),
      ...(manualData.isBackup !== undefined ? { isBackup: manualData.isBackup } : {})
    };

    try {
      await createUserActivity(activeToken, spreadsheetId, newActivity);
    } catch (err: any) {
      const errStr = (err.message || String(err)).toLowerCase();
      const isAuthError = errStr.includes('401') ||
        errStr.includes('authentication credentials') ||
        errStr.includes('unauthenticated') ||
        errStr.includes('unauthorized') ||
        errStr.includes('invalid_grant');

      let recovered = false;
      if (isAuthError) {
        console.warn('createUserActivity encountered 401 error, fetching fresh token and retrying...');
        const freshSa = await fetchServiceAccountToken(true);
        if (freshSa && freshSa.token) {
          activeToken = freshSa.token;
          setToken(freshSa.token);
          await createUserActivity(freshSa.token, spreadsheetId, newActivity);
          recovered = true;
        }
      }

      if (!recovered) {
        // Prevent orphan Drive file if manual activity sheet append fails
        if (finalBuktiFileId && activeToken && activeToken !== 'mock_demo_token') {
          try {
            await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(finalBuktiFileId)}?supportsAllDrives=true`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${activeToken}` }
            });
          } catch (cleanupErr) {
            console.warn('[handleSaveManualActivity] Rollback delete Drive file failed:', cleanupErr);
          }
        }
        throw err;
      }
    }

    // Update activities state & local cache in-place (avoids redundant full-table GET Activity)
    setActivities(prev => {
      const exists = prev.some(a => a.id.toUpperCase() === newActivity.id.toUpperCase());
      const next = exists
        ? prev.map(a => (a.id.toUpperCase() === newActivity.id.toUpperCase() ? newActivity : a))
        : [newActivity, ...prev];
      safeSetJson('op_app_cached_activities', next, 30);
      return next;
    });
  };

  const handleUpdateActivity = async (updatedActivity: UserActivity) => {
    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';

    // Optimistic UI state & cache update in-place
    setActivities(prev => {
      const next = prev.map(a =>
        a.id.toUpperCase() === updatedActivity.id.toUpperCase() ? { ...a, ...updatedActivity } : a
      );
      safeSetJson('op_app_cached_activities', next, 30);
      return next;
    });

    try {
      await updateUserActivity(currentToken, currentSheetId, updatedActivity);
    } catch (err) {
      console.error('Error updating activity in database:', err);
    }
  };

  // Administrator-only Backup Genset verification handler (writes Column W BackupVerified = TRUE)
  const handleVerifyBackupActivity = async (activity: UserActivity) => {
    if (activeRole !== Role.ADMINISTRATOR) {
      throw new Error('Hanya Administrator yang memiliki izin memverifikasi Backup Genset.');
    }
    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';
    const updatedActivity: UserActivity = { ...activity, backupVerified: true };

    try {
      await updateUserActivity(currentToken, currentSheetId, updatedActivity);
      setActivities(prev => {
        const next = prev.map(a =>
          a.id.toUpperCase() === updatedActivity.id.toUpperCase()
            ? { ...a, backupVerified: true }
            : a
        );
        safeSetJson('op_app_cached_activities', next, 30);
        return next;
      });
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('401') || msg.toLowerCase().includes('authentication credentials') || msg.toLowerCase().includes('unauthorized')) {
        await handleGoogleAuthError();
        throw new Error('Sesi Google kedaluwarsa. Silakan ulangi verifikasi setelah sesi diperbarui.');
      }
      throw err;
    }
  };

  const handleRefreshBackupActivities = async () => {
    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';
    try {
      await syncAllData(currentToken, currentSheetId, {
        invalidateServerCache: false,
        forceHistoryRefresh: false,
        includeSite: false,
        includeActivity: true,
        includeResetDeviceLog: false
      });
    } catch (err) {
      console.warn('[handleRefreshBackupActivities] syncAllData fallback to fetchUserActivities:', err);
      const allActs = await fetchUserActivities(currentToken, currentSheetId);
      setActivities(allActs);
      safeSetJson('op_app_cached_activities', allActs, 30);
    }
  };

  // Administrator-only BBM Verification handler (updates BBMVerified & NoTransaksiBBM columns in Laporan sheet)
  const handleUpdateBbmVerified = async (
    item: UsageReportItem,
    nextBbmVerified: string,
    nextNoTransaksiBBM?: string,
    alreadyPersistedOnServer?: boolean
  ) => {
    if (activeRole !== Role.ADMINISTRATOR) {
      throw new Error('Hanya Administrator yang memiliki izin memverifikasi Pengisian BBM.');
    }
    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';
    const resolvedNoTransaksi =
      nextNoTransaksiBBM !== undefined && nextNoTransaksiBBM !== ''
        ? nextNoTransaksiBBM
        : item.noTransaksiBBM;
    const updatedItem: UsageReportItem = {
      ...item,
      bbmVerified: nextBbmVerified,
      ...(resolvedNoTransaksi ? { noTransaksiBBM: resolvedNoTransaksi } : {})
    };
    const targetIdUpper = updatedItem.id.trim().toUpperCase();

    try {
      if (!alreadyPersistedOnServer) {
        await updateUsageItem(currentToken, currentSheetId, updatedItem);
      }
      setUsageItems(prev => {
        const next = prev.map(u =>
          u.id.trim().toUpperCase() === targetIdUpper
            ? {
                ...u,
                bbmVerified: nextBbmVerified,
                ...(resolvedNoTransaksi ? { noTransaksiBBM: resolvedNoTransaksi } : {})
              }
            : u
        );
        safeSetJson('op_app_cached_usage_items', next, 150);
        return next;
      });
      setAdminSyncedBbmItems(prev => {
        if (!prev) return prev;
        let found = false;
        const next = prev.map(u => {
          if (u.id.trim().toUpperCase() === targetIdUpper) {
            found = true;
            return {
              ...u,
              bbmVerified: nextBbmVerified,
              ...(resolvedNoTransaksi ? { noTransaksiBBM: resolvedNoTransaksi } : {})
            };
          }
          return u;
        });
        return found ? next : [...next, updatedItem];
      });
      updateCachedBbmUsageItemInPlace(updatedItem.id, {
        bbmVerified: nextBbmVerified,
        noTransaksiBBM: resolvedNoTransaksi
      });
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('401') || msg.toLowerCase().includes('authentication credentials') || msg.toLowerCase().includes('unauthorized')) {
        await handleGoogleAuthError();
        throw new Error('Sesi Google kedaluwarsa. Silakan ulangi verifikasi setelah sesi diperbarui.');
      }
      throw err;
    }
  };

  // Post-Save Background AI Verification callback (updates client state & ensures sheet persistence)
  const handlePostSaveBbmVerified = useCallback(
    async (
      item: UsageReportItem,
      nextBbmVerified: string,
      persistedToSheet: boolean,
      nextNoTransaksiBBM?: string
    ) => {
      if (!item?.id || !nextBbmVerified) return;
      const targetIdUpper = item.id.trim().toUpperCase();
      const resolvedNoTransaksi =
        nextNoTransaksiBBM !== undefined && nextNoTransaksiBBM !== ''
          ? nextNoTransaksiBBM
          : item.noTransaksiBBM;

      if (!persistedToSheet && token && spreadsheetId) {
        try {
          await updateUsageItem(token, spreadsheetId, {
            ...item,
            bbmVerified: nextBbmVerified,
            ...(resolvedNoTransaksi ? { noTransaksiBBM: resolvedNoTransaksi } : {}),
          });
        } catch (err) {
          console.warn('[handlePostSaveBbmVerified] Client fallback updateUsageItem failed:', err);
        }
      }

      setUsageItems(prev => {
        const next = prev.map(u =>
          u.id.trim().toUpperCase() === targetIdUpper
            ? {
                ...u,
                bbmVerified: nextBbmVerified,
                ...(resolvedNoTransaksi ? { noTransaksiBBM: resolvedNoTransaksi } : {}),
              }
            : u
        );
        safeSetJson('op_app_cached_usage_items', next, 150);
        return next;
      });
      setAdminSyncedBbmItems(prev => {
        if (!prev) return prev;
        let found = false;
        const next = prev.map(u => {
          if (u.id.trim().toUpperCase() === targetIdUpper) {
            found = true;
            return {
              ...u,
              bbmVerified: nextBbmVerified,
              ...(resolvedNoTransaksi ? { noTransaksiBBM: resolvedNoTransaksi } : {}),
            };
          }
          return u;
        });
        return found
          ? next
          : [
              ...next,
              {
                ...item,
                bbmVerified: nextBbmVerified,
                ...(resolvedNoTransaksi ? { noTransaksiBBM: resolvedNoTransaksi } : {}),
              }
            ];
      });
      updateCachedBbmUsageItemInPlace(item.id, {
        bbmVerified: nextBbmVerified,
        noTransaksiBBM: resolvedNoTransaksi
      });
    },
    [token, spreadsheetId]
  );

  // Non-BBM Receipt AI Verification callbacks (stored in BBMVerified column, surfaced for Approvers & Administrator)
  const handlePostSaveNonBbmVerified = useCallback(
    async (
      item: UsageReportItem,
      nextVerified: string,
      persistedToSheet: boolean,
      nextDetail?: string,
      nextNoTransaksiBBM?: string
    ) => {
      if (!item?.id || !nextVerified) return;
      const targetIdUpper = item.id.trim().toUpperCase();
      const hasNewNoTrx = typeof nextNoTransaksiBBM === 'string' && nextNoTransaksiBBM.trim().length > 0;
      const resolvedNoTransaksi = hasNewNoTrx
        ? nextNoTransaksiBBM!.trim()
        : item.noTransaksiBBM || '';

      if (!persistedToSheet && token && spreadsheetId) {
        try {
          await updateUsageItem(token, spreadsheetId, {
            ...item,
            bbmVerified: nextVerified,
            nonBbmVerified: nextVerified,
            ...(nextDetail !== undefined ? { nonBbmDetail: nextDetail } : {}),
            ...(hasNewNoTrx ? { noTransaksiBBM: resolvedNoTransaksi } : {}),
          });
        } catch (err) {
          console.warn('[handlePostSaveNonBbmVerified] Client fallback updateUsageItem failed:', err);
        }
      }

      setUsageItems(prev => {
        const next = prev.map(u =>
          u.id.trim().toUpperCase() === targetIdUpper
            ? {
                ...u,
                bbmVerified: nextVerified,
                nonBbmVerified: nextVerified,
                ...(nextDetail !== undefined ? { nonBbmDetail: nextDetail } : {}),
                ...(hasNewNoTrx ? { noTransaksiBBM: resolvedNoTransaksi } : {}),
              }
            : u
        );
        safeSetJson('op_app_cached_usage_items', next, 150);
        return next;
      });
      updateCachedNonBbmUsageItemInPlace(item.id, {
        bbmVerified: nextVerified,
        nonBbmVerified: nextVerified,
        nonBbmDetail: nextDetail,
        ...(hasNewNoTrx ? { noTransaksiBBM: resolvedNoTransaksi } : {}),
      });
    },
    [token, spreadsheetId]
  );

  const handleUpdateNonBbmVerified = useCallback(
    async (
      item: UsageReportItem,
      nextVerified: string,
      nextDetail: string,
      alreadyPersistedOnServer?: boolean,
      nextNoTransaksiBBM?: string
    ) => {
      if (activeRole !== Role.ADMINISTRATOR) return;
      const targetIdUpper = item.id.trim().toUpperCase();
      const currentToken = token || 'mock_demo_token';
      const currentSheetId = spreadsheetId || 'mock_sheet_id';
      const hasExplicitNoTrx = typeof nextNoTransaksiBBM === 'string';
      const resolvedNoTransaksi = hasExplicitNoTrx
        ? nextNoTransaksiBBM.trim()
        : item.noTransaksiBBM || '';

      if (!alreadyPersistedOnServer) {
        await updateUsageItem(currentToken, currentSheetId, {
          ...item,
          bbmVerified: nextVerified,
          nonBbmVerified: nextVerified,
          nonBbmDetail: nextDetail,
          noTransaksiBBM: resolvedNoTransaksi,
        });
      }

      setUsageItems(prev => {
        const next = prev.map(u =>
          u.id.trim().toUpperCase() === targetIdUpper
            ? {
                ...u,
                bbmVerified: nextVerified,
                nonBbmVerified: nextVerified,
                nonBbmDetail: nextDetail,
                ...(hasExplicitNoTrx ? { noTransaksiBBM: resolvedNoTransaksi } : {}),
              }
            : u
        );
        safeSetJson('op_app_cached_usage_items', next, 150);
        return next;
      });
      updateCachedNonBbmUsageItemInPlace(item.id, {
        bbmVerified: nextVerified,
        nonBbmVerified: nextVerified,
        nonBbmDetail: nextDetail,
        ...(hasExplicitNoTrx ? { noTransaksiBBM: resolvedNoTransaksi } : {}),
      });
    },
    [activeRole, token, spreadsheetId]
  );

  // Workflow Action 5: Review Usage Items (Manager/Admin Action)
  const handleReviewUsageItems = async (
    itemDecisions: { itemId: string; status: ItemStatus; comment: string }[],
    nextRequestStatus: RequestStatus,
    targetReq?: BudgetRequest
  ) => {
    const reqToUse = targetReq || reviewReportReq || selectedRequest;
    const currentToken = token || 'mock_demo_token';
    const currentSheetId = spreadsheetId || 'mock_sheet_id';

    if (!reqToUse) return;

    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const timestampStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

    const isManager = activeRole === Role.MANAGER || activeRole === Role.DIREKTUR;
    const historyLogs: ItemReviewHistory[] = [];
    const targetItems = usageItems.filter(i => i.requestId === reqToUse.id);

    const reviewResult = await runGoogleAction(async () => {
      const updatedItemsMap = new Map<string, UsageReportItem>();
      const itemsToBatchUpdate: UsageReportItem[] = [];
      for (const dec of itemDecisions) {
        const original = targetItems.find(i => i.id === dec.itemId);
        if (original) {
          const updatedItem: UsageReportItem = {
            ...original,
            statusManager: isManager ? dec.status : original.statusManager,
            managerComment: isManager ? dec.comment : original.managerComment,
            statusAdmin: !isManager ? dec.status : original.statusAdmin,
            adminComment: !isManager ? dec.comment : original.adminComment,
            updatedAt: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })
          };
          itemsToBatchUpdate.push(updatedItem);
          updatedItemsMap.set(updatedItem.id, updatedItem);

          const actionType = isManager
            ? (dec.status === ItemStatus.APPROVED 
                ? (activeRole === Role.DIREKTUR ? 'APPROVAL_DIREKTUR' : 'APPROVAL_MANAGER') 
                : (activeRole === Role.DIREKTUR ? 'REVISI_DIREKTUR' : 'REVISI_MANAGER'))
            : (dec.status === ItemStatus.APPROVED ? 'APPROVAL_FINANCE' : 'REVISI_FINANCE');

          historyLogs.push({
            id: `IRH-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
            itemUid: original.id,
            requestUid: original.requestId,
            timestamp: timestampStr,
            actorRole: activeRole || (isManager ? 'MANAGER' : 'FINANCE'),
            actorEmail: userProfile?.email || user?.email || '',
            actorNama: userProfile?.nama || userProfile?.userId || user?.displayName || (activeRole === Role.DIREKTUR ? 'Direktur' : isManager ? 'Manager' : 'Finance'),
            actionType: actionType as any,
            status: dec.status,
            catatan: dec.comment || (dec.status === ItemStatus.APPROVED ? 'Disetujui' : 'Minta Revisi'),
            tanggalPenggunaan: original.tanggalPenggunaan,
            nominal: original.nominal,
            keterangan: original.keterangan,
            buktiFileId: original.buktiFileId,
            buktiUrl: original.buktiUrl
          });
        }
      }

      const isReqTalangan = reqToUse.id.startsWith('OPT-') || 
                            reqToUse.id.startsWith('BBMDS') || 
                            reqToUse.id.startsWith('BBM_DurenSawit') || 
                            reqToUse.tipePengajuan === 'DANA_TALANGAN' || 
                            reqToUse.keterangan.startsWith('[DANA TALANGAN]');

      let updatedManagerActionAmount = reqToUse.managerActionAmount;
      let updatedManagerComment = reqToUse.managerComment;

      if (isManager) {
        // Calculate total nominal of all items approved by Manager for this request
        const totalApprovedByManager = targetItems.reduce((sum, item) => {
          const dec = itemDecisions.find(d => d.itemId === item.id);
          const finalStatus = dec ? dec.status : item.statusManager;
          return finalStatus === ItemStatus.APPROVED ? sum + (Number(item.nominal) || 0) : sum;
        }, 0);

        if (isReqTalangan) {
          updatedManagerActionAmount = totalApprovedByManager;
          const comments = itemDecisions
            .filter(d => d.comment && d.comment.trim().length > 0)
            .map(d => d.comment.trim());
          if (comments.length > 0) {
            updatedManagerComment = comments.join('; ');
          }
        }
      }

      const updatedReq: BudgetRequest = {
        ...reqToUse,
        status: nextRequestStatus,
        managerActionAmount: updatedManagerActionAmount,
        managerComment: updatedManagerComment
      };

      // Commit Laporan review updates + parent Pengajuan status update together in 1 verify batchGet + 1 values:batchUpdate
      if (itemsToBatchUpdate.length > 0) {
        await batchUpdateUsageItems(currentToken, currentSheetId, itemsToBatchUpdate, {
          reviewOnly: true,
          updatedRequest: updatedReq
        });
      } else {
        await updateBudgetRequest(currentToken, currentSheetId, updatedReq);
      }

      if (historyLogs.length > 0) {
        await createBatchItemReviewHistories(currentToken, currentSheetId, historyLogs);
      }

      return { updatedItemsMap, updatedReq };
    }, 'Gagal memproses review penggunaan.');

    if (reviewResult !== null) {
      const { updatedItemsMap, updatedReq } = reviewResult;
      if (updatedItemsMap.size > 0) {
        setUsageItems(prev => {
          const next = prev.map(item => updatedItemsMap.get(item.id) || item);
          safeSetJson('op_app_cached_usage_items', next, 150);
          return next;
        });
      }
      setRequests(prev => {
        const next = prev.map(r => r.id === updatedReq.id ? updatedReq : r);
        safeSetJson('op_app_cached_requests', next, 100);
        return next;
      });
      if (historyLogs.length > 0) {
        setItemReviewHistories(prev => {
          const next = [...historyLogs, ...prev];
          safeSetJson('op_app_cached_item_review_histories', next, 50);
          return next;
        });
      }
      setReviewReportReq(null);
      setSelectedRequest(null);
      setActiveView('dashboard');

      // Trigger Web Push Notifications for Usage Report Review
      if (!isBbmDurenSawitRequest(reqToUse)) {
        const reviewerLabel = userProfile?.nama || (isManager ? 'Manager' : 'Finance');
        const siteLabel = getSiteLabel(reqToUse.siteId);
        const applicantEmail = reqToUse.userEmail?.toLowerCase().trim();
        const currentActorEmail = userProfile?.email?.toLowerCase().trim();

        // 1. Notify Applicant (if not the reviewer)
        if (applicantEmail && applicantEmail !== currentActorEmail) {
          sendPushToEmail(
            reqToUse.userEmail,
            `Laporan UID ${reqToUse.id} Selesai Ditinjau`,
            `${reviewerLabel} telah meninjau item laporan penggunaan ${siteLabel}. Status: ${nextRequestStatus}.`,
            reqToUse
          ).catch(console.warn);
        }

        // 2. If Dana Talangan approved by Manager and moves to PENDING_TALANGAN_TRANSFER, notify FINANCE
        if (isManager && nextRequestStatus === RequestStatus.PENDING_TALANGAN_TRANSFER) {
          const totalApproved = targetItems.reduce((sum, item) => {
            const dec = itemDecisions.find(d => d.itemId === item.id);
            const finalStatus = dec ? dec.status : item.statusManager;
            return finalStatus === ItemStatus.APPROVED ? sum + (Number(item.nominal) || 0) : sum;
          }, 0);
          const approvedNominalFormatted = formatIDRValue(totalApproved || reqToUse.managerActionAmount);
          const applicantName = getUserDisplayName(reqToUse.userEmail);
          sendPushToRole(
            Role.FINANCE,
            `Dana Talangan Siap Ditransfer: UID ${reqToUse.id}`,
            `Laporan Dana Talangan (${applicantName} - ${siteLabel}) telah disetujui Manager sebesar ${approvedNominalFormatted} dan siap diproses/ditransfer Finance.`,
            reqToUse,
            undefined,
            [currentActorEmail, applicantEmail]
          ).catch(console.warn);
        }
      }

      // Check if Finance approved all items for standard request => open dedicated Form Closing modal
      const allApprovedByFinance = itemDecisions.length > 0 && itemDecisions.every(d => d.status === ItemStatus.APPROVED);
      const isTalangan = reqToUse.id.startsWith('OPT-') || reqToUse.id.startsWith('BBMDS') || reqToUse.id.startsWith('BBM_DurenSawit') || reqToUse.tipePengajuan === 'DANA_TALANGAN' || reqToUse.keterangan.startsWith('[DANA TALANGAN]');

      if (activeRole === Role.FINANCE && allApprovedByFinance && !isTalangan && nextRequestStatus !== RequestStatus.CLOSED) {
        setClosingConfirmReq(updatedReq);
      }
    }
  };


  // Workflow Action 6: Closing Process (Admin Action)
  const handleCloseRequest = async (req: BudgetRequest) => {
    if (!token || !spreadsheetId) return;

    // Anti race-condition guard: verify latest Laporan items from real-time patched server cache before closing
    // (avoids forcing a full-table Laporan re-read + Firestore gzip rewrite on every Closing)
    try {
      const freshItems = await fetchUsageItemsForUid(token, spreadsheetId, req.id, { forceFresh: false });
      if (freshItems.length > 0) {
        const hasUnapprovedItem = freshItems.some(
          i => i.statusManager !== ItemStatus.APPROVED || i.statusAdmin !== ItemStatus.APPROVED
        );
        if (hasUnapprovedItem) {
          setUsageItems(prev => {
            const others = prev.filter(i => i.requestId !== req.id);
            const next = [...others, ...freshItems];
            safeSetJson('op_app_cached_usage_items', next, 150);
            return next;
          });
          setError(`Closing dibatalkan: Ditemukan item laporan baru atau belum disetujui pada UID ${req.id}. Silakan refresh data dan selesaikan review Manager/Finance terlebih dahulu.`);
          return;
        }
      }
    } catch (verifyErr) {
      console.warn('[handleCloseRequest] Gagal memverifikasi item laporan terbaru sebelum closing:', verifyErr);
    }

    const updatedReq: BudgetRequest = {
      ...req,
      status: RequestStatus.CLOSED
    };
    const success = await runGoogleAction(
      () => updateBudgetRequest(token, spreadsheetId, updatedReq),
      'Gagal menutup laporan.'
    );
    if (success !== null) {
      setRequests(prev => {
        const next = prev.map(r => r.id === updatedReq.id ? updatedReq : r);
        safeSetJson('op_app_cached_requests', next, 100);
        return next;
      });
      if (selectedRequest?.id === updatedReq.id) {
        setSelectedRequest(updatedReq);
      }

      // Trigger Web Push Notification to Applicant
      if (!isBbmDurenSawitRequest(req) && req.userEmail) {
        const siteLabel = getSiteLabel(req.siteId);
        sendPushToEmail(
          req.userEmail,
          `Transaksi Selesai: UID ${req.id}`,
          `Pengajuan dan laporan anggaran ${siteLabel} telah diverifikasi dan resmi ditutup (CLOSED) oleh Finance.`,
          req
        ).catch(console.warn);
      }
    }
  };

  // Workflow Action: Administrator Reopen UID (CLOSED -> REPORTING) - Khusus UID Pengajuan (prefix OP-)
  const handleReopenRequest = async (req: BudgetRequest): Promise<boolean> => {
    if (!req.id.startsWith('OP-')) {
      alert('Hanya UID Pengajuan (prefix OP-) yang dapat dibuka kembali (Reopen).');
      return false;
    }
    if (!token || !spreadsheetId) {
      alert('Sesi Google Sheets belum siap. Silakan periksa koneksi.');
      return false;
    }
    const updatedReq: BudgetRequest = {
      ...req,
      status: RequestStatus.REPORTING
    };
    const success = await runGoogleAction(
      () => updateBudgetRequest(token, spreadsheetId, updatedReq),
      'Gagal mengubah status UID menjadi REPORTING.'
    );
    if (success !== null) {
      // Update local state immediately
      setRequests(prev => prev.map(r => r.id === req.id ? updatedReq : r));
      try {
        const cached = localStorage.getItem('op_app_cached_requests');
        if (cached) {
          const parsed = JSON.parse(cached);
          const updated = parsed.map((r: any) => r.id === req.id ? updatedReq : r);
          localStorage.setItem('op_app_cached_requests', JSON.stringify(updated));
        }
      } catch {}

      return true;
    }
    return false;
  };

  // Workflow Action: Administrator Pengecualian Transfer Sekali Pakai (Opsi A - via ItemReviewHistory)
  const handleGrantUserMurniOverride = async (
    targetReq: BudgetRequest,
    reason: string,
    expiresAtMs: number | null
  ): Promise<void> => {
    const profileRole = (userProfile?.role || '').toString().toUpperCase();
    if (activeRole !== Role.ADMINISTRATOR || profileRole !== Role.ADMINISTRATOR) {
      throw new Error('Akses ditolak: Hanya ADMINISTRATOR yang dapat memberikan pengecualian transfer.');
    }
    if (!token || !spreadsheetId) {
      throw new Error('Sesi Google Sheets belum siap. Silakan periksa koneksi.');
    }
    const cleanReason = (reason || '').trim();
    if (cleanReason.length < 5) {
      throw new Error('Alasan pengecualian wajib diisi (minimal 5 karakter).');
    }

    const log: ItemReviewHistory = {
      id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
      itemUid: targetReq.id,
      requestUid: targetReq.id,
      timestamp: formatTimestamp(new Date()),
      actorRole: Role.ADMINISTRATOR,
      actorEmail: userProfile?.email || '',
      actorNama: userProfile?.nama || userProfile?.email || 'Administrator',
      actionType: 'OVERRIDE_TRANSFER_ONCE',
      status: 'ACTIVE',
      catatan: cleanReason,
      tanggalPenggunaan: targetReq.tanggalPemakaian,
      nominal: 0,
      keterangan: encodeOverrideExpiryKeterangan(expiresAtMs, targetReq.keterangan)
    };

    await createItemReviewHistory(token, spreadsheetId, log);
    setItemReviewHistories(prev => {
      const next = [log, ...prev];
      safeSetJson('op_app_cached_item_review_histories', next, 50);
      return next;
    });
  };

  const handleRevokeUserMurniOverride = async (
    targetReq: BudgetRequest,
    reason: string
  ): Promise<void> => {
    const profileRole = (userProfile?.role || '').toString().toUpperCase();
    if (activeRole !== Role.ADMINISTRATOR || profileRole !== Role.ADMINISTRATOR) {
      throw new Error('Akses ditolak: Hanya ADMINISTRATOR yang dapat mencabut pengecualian transfer.');
    }
    if (!token || !spreadsheetId) {
      throw new Error('Sesi Google Sheets belum siap. Silakan periksa koneksi.');
    }

    const log: ItemReviewHistory = {
      id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
      itemUid: targetReq.id,
      requestUid: targetReq.id,
      timestamp: formatTimestamp(new Date()),
      actorRole: Role.ADMINISTRATOR,
      actorEmail: userProfile?.email || '',
      actorNama: userProfile?.nama || userProfile?.email || 'Administrator',
      actionType: 'OVERRIDE_TRANSFER_REVOKED',
      status: 'REVOKED',
      catatan: (reason || '').trim() || 'Pengecualian dicabut oleh Administrator.',
      tanggalPenggunaan: targetReq.tanggalPemakaian,
      nominal: 0,
      keterangan: `Pencabutan izin transfer sekali pakai untuk ${targetReq.id}`
    };

    await createItemReviewHistory(token, spreadsheetId, log);
    setItemReviewHistories(prev => {
      const next = [log, ...prev];
      safeSetJson('op_app_cached_item_review_histories', next, 50);
      return next;
    });
  };

  const handleUpdateTransferDetails = async (
    requestId: string,
    adminComment: string,
    file: File | null
  ) => {
    if (!token || !spreadsheetId) return;
    const targetReq = requests.find(r => r.id === requestId);
    if (!targetReq) return;

    let finalBuktiUrl = targetReq.buktiTransferUrl || '';
    let finalBuktiFileId = targetReq.buktiTransferFileId || '';

    if (file) {
      if (!driveFolderId) {
        throw new Error('ID Folder Google Drive belum terinisialisasi.');
      }
      const uploadResult = await uploadReceiptFile(token, driveFolderId, file);
      const existingUrls = targetReq.buktiTransferUrl ? targetReq.buktiTransferUrl.split('||').map(u => u.trim()).filter(Boolean) : [];
      existingUrls.push(uploadResult.viewUrl);
      finalBuktiUrl = existingUrls.join('||');

      const existingFileIds = targetReq.buktiTransferFileId ? targetReq.buktiTransferFileId.split('||').map(f => f.trim()).filter(Boolean) : [];
      existingFileIds.push(uploadResult.fileId);
      finalBuktiFileId = existingFileIds.join('||');
    }

    const updatedReq: BudgetRequest = {
      ...targetReq,
      adminComment,
      buktiTransferUrl: finalBuktiUrl,
      buktiTransferFileId: finalBuktiFileId,
      adminActionTime: targetReq.adminActionTime || new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })
    };

    const success = await runGoogleAction(
      () => updateBudgetRequest(token, spreadsheetId, updatedReq),
      'Gagal memperbarui data transfer.'
    );
    if (success !== null) {
      setRequests(prev => {
        const next = prev.map(r => r.id === updatedReq.id ? updatedReq : r);
        safeSetJson('op_app_cached_requests', next, 100);
        return next;
      });
      if (selectedRequest?.id === updatedReq.id) {
        setSelectedRequest(updatedReq);
      }
    }
  };

  // Filter manager email list from existing profiles to make it easy for users to choose
  const managerEmails = profiles
    .filter(p => p.role === Role.MANAGER || p.role === Role.DIREKTUR)
    .map(p => p.email);

  const parseIndonesianDate = (dateStr: string): Date | null => {
    if (!dateStr) return null;
    const datePart = dateStr.split(',')[0].trim();
    
    if (datePart.includes('/')) {
      const parts = datePart.split('/');
      if (parts.length === 3) {
        const day = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10) - 1;
        const year = parseInt(parts[2], 10);
        if (!isNaN(day) && !isNaN(month) && !isNaN(year)) {
          return new Date(year, month, day);
        }
      }
    }

    if (datePart.includes('-')) {
      const parts = datePart.split('-');
      if (parts.length === 3) {
        if (parts[0].length === 4) {
          const year = parseInt(parts[0], 10);
          const month = parseInt(parts[1], 10) - 1;
          const day = parseInt(parts[2], 10);
          return new Date(year, month, day);
        } else {
          const day = parseInt(parts[0], 10);
          const month = parseInt(parts[1], 10) - 1;
          const year = parseInt(parts[2], 10);
          return new Date(year, month, day);
        }
      }
    }

    const parsed = Date.parse(dateStr);
    return isNaN(parsed) ? null : new Date(parsed);
  };

  // O(1) indexed lookup maps to eliminate O(N*M) linear scans across large request/laporan lists
  const profilesByEmailMap = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const p of profiles) {
      const rawKey = (p.email || '').toLowerCase();
      if (rawKey && !map.has(rawKey)) {
        map.set(rawKey, p);
      }
      const trimmedKey = (p.email || '').trim().toLowerCase();
      if (trimmedKey && !map.has(trimmedKey)) {
        map.set(trimmedKey, p);
      }
    }
    return map;
  }, [profiles]);

  const usageItemsByRequestIdMap = useMemo(() => {
    const map = new Map<string, UsageReportItem[]>();
    for (const item of usageItems) {
      const existing = map.get(item.requestId);
      if (existing) {
        existing.push(item);
      } else {
        map.set(item.requestId, [item]);
      }
    }
    return map;
  }, [usageItems]);

  const historiesByRequestIdMap = useMemo(() => {
    const map = new Map<string, ItemReviewHistory[]>();
    for (const h of itemReviewHistories) {
      if (h.requestUid) {
        const list = map.get(h.requestUid);
        if (list) list.push(h);
        else map.set(h.requestUid, [h]);
      }
      if (h.itemUid && h.itemUid !== h.requestUid) {
        const list = map.get(h.itemUid);
        if (list) list.push(h);
        else map.set(h.itemUid, [h]);
      }
    }
    return map;
  }, [itemReviewHistories]);

  const getClosingDate = useCallback((req: BudgetRequest): Date | null => {
    const reqItems = usageItemsByRequestIdMap.get(req.id) || [];
    if (reqItems.length > 0) {
      let maxTime = -Infinity;
      for (const item of reqItems) {
        if (!item.updatedAt) continue;
        const d = parseIndonesianDate(item.updatedAt);
        if (d !== null) {
          const t = d.getTime();
          if (t > maxTime) maxTime = t;
        }
      }
      if (maxTime !== -Infinity) {
        return new Date(maxTime);
      }
    }
    return parseIndonesianDate(req.createdAt);
  }, [usageItemsByRequestIdMap]);

  const getRequestCreatedDate = (req: BudgetRequest): Date | null => {
    const dateStr = req.timestamp || req.createdAt;
    if (!dateStr) return null;
    const indonesianDate = parseIndonesianDate(dateStr);
    if (indonesianDate && !isNaN(indonesianDate.getTime())) return indonesianDate;
    const parsed = Date.parse(dateStr);
    return isNaN(parsed) ? null : new Date(parsed);
  };

  const handleCancelBudgetRequest = async (req: BudgetRequest) => {
    if (!token || !spreadsheetId) return;

    if (!canUserCancelRequest(req, itemReviewHistories, usageItems)) {
      if (isRequestTransferred(req, itemReviewHistories)) {
        alert(`Pengajuan UID ${req.id} tidak dapat dibatalkan karena dana telah ditransfer oleh Finance.`);
      } else {
        alert(`Pengajuan UID ${req.id} tidak dapat dibatalkan sesuai dengan aturan pembatalan pengajuan.`);
      }
      setCancelConfirmReq(null);
      return;
    }

    setIsLoading(true);
    setLoadingStep('Membatalkan pengajuan dana...');
    try {
      const updatedReq: BudgetRequest = {
        ...req,
        status: RequestStatus.CANCELLED
      };
      const historyLog: ItemReviewHistory = {
        id: `HIST-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
        itemUid: req.id,
        requestUid: req.id,
        timestamp: formatTimestamp(new Date()),
        actorRole: userProfile?.role || activeRole || Role.USER,
        actorEmail: userProfile?.email || req.userEmail,
        actorNama: userProfile?.nama || userProfile?.email || req.userEmail,
        actionType: 'PERBAIKAN_USER',
        status: 'CANCELLED',
        catatan: 'Pengajuan dibatalkan oleh pemohon',
        tanggalPenggunaan: req.tanggalPemakaian,
        nominal: req.jumlahPengajuan,
        keterangan: req.keterangan
      };

      await updateBudgetRequest(token, spreadsheetId, updatedReq);
      await createItemReviewHistory(token, spreadsheetId, historyLog);
      setItemReviewHistories(prev => [historyLog, ...prev]);
      setRequests(prev => prev.map(r => r.id === req.id ? updatedReq : r));
      setCancelConfirmReq(null);
      triggerKategoriLaporanDelete({
        requestUid: req.id,
        spreadsheetId,
      });

      // Trigger Web Push Notification to Manager
      if (!isBbmDurenSawitRequest(req)) {
        const targetApproverEmail = req.managerEmail || profiles.find(p => p.role === Role.MANAGER)?.email;
        if (targetApproverEmail) {
          const requesterName = userProfile?.nama || getUserDisplayName(req.userEmail);
          const siteLabel = getSiteLabel(req.siteId);
          sendPushToEmail(
            targetApproverEmail,
            `Pengajuan Dibatalkan: UID ${req.id}`,
            `Pemohon ${requesterName} telah membatalkan pengajuan anggaran ${siteLabel}.`,
            req
          ).catch(console.warn);
        }
      }
    } catch (err: any) {
      setError(`Gagal membatalkan pengajuan: ${err.message || err}`);
    } finally {
      setIsLoading(false);
      setLoadingStep('');
    }
  };

  // Filtering Logic for requests list on Dashboard (memoized with O(1) lookups)
  const filteredRequests = useMemo(() => {
    const normalizedSearchQuery = deferredSearchQuery.trim().toLowerCase();
    const isExplicitEmailSearch = normalizedSearchQuery.includes('@');
    const userEmailLower = userProfile?.email?.toLowerCase() || '';
    const userEmailTrimmedLower = userProfile?.email?.trim().toLowerCase() || '';

    const direkturEmails = new Set<string>([
      'margono@depotel.com',
      'direktur@company.com'
    ]);
    if (activeRole === Role.DIREKTUR) {
      for (const p of profiles) {
        if (p.role === Role.DIREKTUR && p.email) {
          direkturEmails.add(p.email.trim().toLowerCase());
        }
      }
      if (userEmailTrimmedLower) direkturEmails.add(userEmailTrimmedLower);
    }

    const closedStart = closedStartDateFilter ? (() => {
      const start = new Date(closedStartDateFilter);
      start.setHours(0, 0, 0, 0);
      return start;
    })() : null;
    const closedEnd = closedEndDateFilter ? (() => {
      const end = new Date(closedEndDateFilter);
      end.setHours(23, 59, 59, 999);
      return end;
    })() : null;

    return requests.filter((r) => {
      // Exclude CANCELLED requests from all main views
      if (r.status === RequestStatus.CANCELLED) return false;

      // Role based scoping
      if (activeRole === Role.USER || ((activeRole === Role.MANAGER || activeRole === Role.FINANCE) && dashboardTab === 'SUBMISSION')) {
        // User only sees their own requests in submission mode
        if ((r.userEmail || '').toLowerCase() !== userEmailLower) return false;
      } else if (activeRole === Role.MANAGER) {
        // Manager sees requests assigned to them
        if (userEmailLower && (r.managerEmail || '').toLowerCase() !== userEmailLower) return false;
      }
      // DIREKTUR, FINANCE & ADMINISTRATOR see all requests across the organization!
      // Finance sees everything in APPROVAL mode!
      if (activeRole === Role.FINANCE && dashboardTab !== 'SUBMISSION') {
        if ((r.status === RequestStatus.REVIEW_ADMIN || r.status === RequestStatus.REPORTING) && statusFilter === 'REPORTING') {
          const reqItems = usageItemsByRequestIdMap.get(r.id) || [];
          const hasAdminPending = reqItems.some(i => i.statusAdmin === ItemStatus.PENDING);
          if (reqItems.length === 0 || !reqItems.every(i => i.statusManager === ItemStatus.APPROVED) || (r.status === RequestStatus.REPORTING && !hasAdminPending)) {
            return false;
          }
        }
      }

      // Text search query (matched against visible fields; explicit email search supported when typing '@')
      if (normalizedSearchQuery) {
        const reqEmail = r.userEmail || '';
        const matchId = (r.id || '').toLowerCase().includes(normalizedSearchQuery);
        const matchDesc = (r.keterangan || '').toLowerCase().includes(normalizedSearchQuery);
        const matchSite = (r.siteId || '').toLowerCase().includes(normalizedSearchQuery);

        const requesterProfile = profilesByEmailMap.get(reqEmail.trim().toLowerCase());
        const visibleRequesterName = requesterProfile?.nama || requesterProfile?.userId || reqEmail;
        const matchName = visibleRequesterName.toLowerCase().includes(normalizedSearchQuery);
        const matchDivisi = requesterProfile?.divisi ? requesterProfile.divisi.toLowerCase().includes(normalizedSearchQuery) : false;
        const matchEmail = isExplicitEmailSearch && reqEmail.toLowerCase().includes(normalizedSearchQuery);

        if (!matchId && !matchDesc && !matchSite && !matchName && !matchDivisi && !matchEmail) return false;
      }

      // DIREKTUR Role UID Filter: APPROVAL group = direct subordinates (MANAGER & FINANCE), MONITORING group = all other UIDs
      if (activeRole === Role.DIREKTUR) {
        if (statusFilter === 'DIREKTUR_APPROVAL' || statusFilter === 'DIREKTUR_RECONCILIATION') {
          const reqManagerEmail = (r.managerEmail || '').trim().toLowerCase();
          const requesterProfile = profilesByEmailMap.get((r.userEmail || '').trim().toLowerCase());
          const profileMgrEmail = (requesterProfile?.managerEmail || '').trim().toLowerCase();

          const isDirectSubordinate = 
            (requesterProfile?.role === Role.MANAGER || requesterProfile?.role === Role.FINANCE) ||
            (reqManagerEmail && (
              direkturEmails.has(reqManagerEmail) || 
              reqManagerEmail.includes('margono') || 
              reqManagerEmail.includes('direktur') || 
              (userEmailTrimmedLower && reqManagerEmail === userEmailTrimmedLower)
            )) ||
            (profileMgrEmail && (
              direkturEmails.has(profileMgrEmail) || 
              profileMgrEmail.includes('margono') || 
              profileMgrEmail.includes('direktur') || 
              (userEmailTrimmedLower && profileMgrEmail === userEmailTrimmedLower)
            ));

          if (!isDirectSubordinate) return false;
        }
      }

      // Status Filter
      if (statusFilter !== 'ALL') {
        if (statusFilter === 'DIREKTUR_APPROVAL') {
          if (r.status !== RequestStatus.PENDING_APPROVAL && r.status !== RequestStatus.PARTIALLY_APPROVED) return false;
        } else if (statusFilter === 'DIREKTUR_RECONCILIATION') {
          if (![RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN, RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP].includes(r.status)) return false;
          const reqItems = usageItemsByRequestIdMap.get(r.id) || [];
          if (reqItems.length === 0) return false;
          if (!reqItems.some(i => i.statusManager === ItemStatus.PENDING)) return false;
        } else if (statusFilter === 'PENDING') {
          if (activeRole === Role.MANAGER && dashboardTab === 'APPROVAL') {
            if (r.status !== RequestStatus.PENDING_APPROVAL) return false;
            if (!isOpBiasaRequest(r)) return false;
          } else if (activeRole === Role.FINANCE && dashboardTab !== 'SUBMISSION') {
            if (!isOpBiasaRequest(r)) return false;
            if (r.status !== RequestStatus.APPROVED && r.status !== RequestStatus.PARTIALLY_APPROVED) return false;
            const reqHistories = historiesByRequestIdMap.get(r.id) || [];
            if (isFinanceApprovedOpRequest(r, reqHistories)) return false;
          } else {
            const reqHistories = historiesByRequestIdMap.get(r.id) || [];
            const isPendingManager = r.status === RequestStatus.PENDING_APPROVAL;
            const isPendingFinance = isOpBiasaRequest(r) && (r.status === RequestStatus.APPROVED || r.status === RequestStatus.PARTIALLY_APPROVED) && !isFinanceApprovedOpRequest(r, reqHistories);
            if (!isPendingManager && !isPendingFinance) return false;
          }
        } else if (statusFilter === 'APPROVED') {
          const reqHistories = historiesByRequestIdMap.get(r.id) || [];
          const reqUsageItems = usageItemsByRequestIdMap.get(r.id) || [];
          if (!isPendingTransferRequest(r, reqHistories, reqUsageItems)) return false;
        } else if (statusFilter === 'TRANSFERRED') {
          if (r.status !== RequestStatus.TRANSFERRED && r.status !== RequestStatus.TRANSFER_BERTAHAP) return false;
        } else if (statusFilter === 'REPORTING') {
          // For USER or SUBMISSION tab, "Proses Laporan" displays requests currently in reporting / review process
          if (activeRole === Role.USER || dashboardTab === 'SUBMISSION') {
            if (r.status !== RequestStatus.REPORTING &&
                r.status !== RequestStatus.REVIEW_MANAGER &&
                r.status !== RequestStatus.REVIEW_ADMIN &&
                r.status !== RequestStatus.TRANSFERRED &&
                r.status !== RequestStatus.TRANSFER_BERTAHAP) return false;
          } else if (activeRole === Role.MANAGER) {
            if (![RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN, RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP].includes(r.status)) return false;
            const reqItems = usageItemsByRequestIdMap.get(r.id) || [];
            if (reqItems.length === 0) return false;
            return reqItems.some(i => i.statusManager === ItemStatus.PENDING);
          } else if (activeRole === Role.FINANCE) {
            if (r.status !== RequestStatus.REVIEW_ADMIN && r.status !== RequestStatus.REPORTING) return false;
            const reqItems = usageItemsByRequestIdMap.get(r.id) || [];
            if (reqItems.length === 0) return false;
            if (reqItems.some(i => i.statusAdmin === ItemStatus.REJECTED)) return false;
            const managerApproved = reqItems.every(i => i.statusManager === ItemStatus.APPROVED);
            if (!managerApproved) return false;
            if (r.status === RequestStatus.REPORTING && !reqItems.some(i => i.statusAdmin === ItemStatus.PENDING)) return false;
          } else if (activeRole === Role.DIREKTUR) {
            if (![RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN].includes(r.status)) return false;
          } else {
            if (r.status !== RequestStatus.REPORTING && r.status !== RequestStatus.REVIEW_MANAGER && r.status !== RequestStatus.REVIEW_ADMIN) return false;
          }
        } else if (statusFilter === 'CLOSED') {
          if (r.status !== RequestStatus.CLOSED) return false;
          if (activeRole === Role.DIREKTUR) {
            if (isBbmDurenSawitRequest(r)) return false;
          } else {
            if (r.id.startsWith('BBMDS') || r.id.startsWith('BBM_DurenSawit')) return false;
          }

          // User filter
          if (closedUserFilter !== 'ALL') {
            if (r.userEmail.toLowerCase() !== closedUserFilter.toLowerCase()) return false;
          }

          // Division filter
          if (closedDivisiFilter !== 'ALL') {
            const reqProfile = profilesByEmailMap.get(r.userEmail.toLowerCase());
            const divisi = reqProfile?.divisi || '';
            if (divisi.toLowerCase() !== closedDivisiFilter.toLowerCase()) return false;
          }

          // Closing date range filter
          if (closedStart || closedEnd) {
            const closingDate = getClosingDate(r);
            if (closingDate) {
              if (closedStart && closingDate < closedStart) return false;
              if (closedEnd && closingDate > closedEnd) return false;
            } else {
              return false;
            }
          }
        } else if (statusFilter === 'REJECTED') {
          const isReqRejected = r.status === RequestStatus.REJECTED;
          const reqItems = usageItemsByRequestIdMap.get(r.id) || [];
          const hasAdminRejectedItems = reqItems.some(i => i.statusAdmin === ItemStatus.REJECTED);
          if (!isReqRejected && !hasAdminRejectedItems) return false;
        }
      }

      return true;
    });
  }, [
    requests,
    activeRole,
    dashboardTab,
    userProfile?.email,
    statusFilter,
    deferredSearchQuery,
    profiles,
    profilesByEmailMap,
    usageItemsByRequestIdMap,
    historiesByRequestIdMap,
    closedUserFilter,
    closedDivisiFilter,
    closedStartDateFilter,
    closedEndDateFilter,
    getClosingDate
  ]);

  const sortedRequests = useMemo(() => {
    if (activeRole === Role.FINANCE && (statusFilter === 'APPROVED' || statusFilter === RequestStatus.APPROVED)) {
      return [...filteredRequests].sort((a, b) => {
        const timeA = getRequestCreatedDate(a)?.getTime() || 0;
        const timeB = getRequestCreatedDate(b)?.getTime() || 0;
        if (timeA !== timeB) {
          return timeA - timeB; // Oldest at the top
        }
        return a.id.localeCompare(b.id, undefined, { numeric: true });
      });
    }
    return filteredRequests;
  }, [filteredRequests, activeRole, statusFilter]);

  // Memoized dropdown options for Finance Closed Archive filters (avoids recalculating on every keystroke)
  const { closedUserOptions, closedDivisiOptions } = useMemo(() => {
    if (statusFilter !== 'CLOSED' || activeRole !== Role.FINANCE) {
      return { closedUserOptions: [] as { email: string; name: string }[], closedDivisiOptions: [] as string[] };
    }
    const emailSet = new Set<string>();
    const divisiSet = new Set<string>();
    for (const r of requests) {
      if (r.status !== RequestStatus.CLOSED || r.id.startsWith('BBMDS') || r.id.startsWith('BBM_DurenSawit')) {
        continue;
      }
      if (r.userEmail) {
        emailSet.add(r.userEmail);
      }
      const p = profilesByEmailMap.get((r.userEmail || '').toLowerCase());
      if (p?.divisi) {
        divisiSet.add(p.divisi);
      }
    }
    const closedUsers = Array.from(emailSet).map(emailStr => {
      const p = profilesByEmailMap.get(emailStr.toLowerCase());
      return { email: emailStr, name: p?.nama || emailStr };
    });
    return {
      closedUserOptions: closedUsers,
      closedDivisiOptions: Array.from(divisiSet)
    };
  }, [statusFilter, activeRole, requests, profilesByEmailMap]);

  // Pagination slice for CLOSED list & progressive render slice for non-CLOSED lists (smooth mobile scroll)
  const isClosedListPaginated = statusFilter === 'CLOSED';
  const isFinanceActiveOnlyList =
    activeRole === Role.FINANCE &&
    dashboardTab !== 'SUBMISSION' &&
    (statusFilter === 'PENDING' || statusFilter === 'REPORTING' || statusFilter === 'APPROVED');
  const totalClosedCount = sortedRequests.length;
  const totalClosedPages = isClosedListPaginated ? Math.max(1, Math.ceil(totalClosedCount / closedPageSize)) : 1;
  const safeClosedPage = Math.min(closedPage, totalClosedPages);
  const displayedRequests = useMemo(() => {
    if (isClosedListPaginated) {
      const startIdx = (safeClosedPage - 1) * closedPageSize;
      return sortedRequests.slice(startIdx, startIdx + closedPageSize);
    }
    return sortedRequests.slice(0, activeListLimit);
  }, [isClosedListPaginated, sortedRequests, safeClosedPage, closedPageSize, activeListLimit]);
  const remainingActiveRequestsCount = isClosedListPaginated
    ? 0
    : Math.max(0, sortedRequests.length - displayedRequests.length);

  const getStatusBadgeStyles = (status: RequestStatus) => {
    switch (status) {
      case RequestStatus.PENDING_APPROVAL:
        return 'bg-amber-50 text-amber-600 border border-amber-150';
      case RequestStatus.APPROVED:
      case RequestStatus.PARTIALLY_APPROVED:
        return 'bg-blue-50 text-blue-600 border border-blue-150';
      case RequestStatus.REJECTED:
        return 'bg-amber-50 text-amber-700 border border-amber-200';
      case RequestStatus.TRANSFERRED:
        return 'bg-emerald-50 text-emerald-600 border border-emerald-150';
      case RequestStatus.REPORTING:
        return 'bg-purple-50 text-purple-600 border border-purple-150';
      case RequestStatus.REVIEW_MANAGER:
        return 'bg-indigo-50 text-indigo-600 border border-indigo-150';
      case RequestStatus.REVIEW_ADMIN:
        return 'bg-cyan-50 text-cyan-600 border border-cyan-150';
      case RequestStatus.PENDING_TALANGAN_TRANSFER:
        return 'bg-pink-50 text-pink-600 border border-pink-150 animate-pulse';
      case RequestStatus.PENDING_PENGAJUAN_TRANSFER:
        return 'bg-blue-50 text-blue-600 border border-blue-150 animate-pulse';
      case RequestStatus.TRANSFER_BERTAHAP:
        return 'bg-amber-50 text-amber-700 border border-amber-200 animate-pulse';
      case RequestStatus.CLOSED:
        return 'bg-slate-100 text-slate-500 border border-slate-200';
      case RequestStatus.CANCELLED:
        return 'bg-slate-100 text-slate-400 border border-slate-200 line-through';
      default:
        return 'bg-slate-50 text-slate-600 border border-slate-150';
    }
  };

  const getStatusTextColor = (status: RequestStatus) => {
    switch (status) {
      case RequestStatus.PENDING_APPROVAL:
        return 'text-amber-600';
      case RequestStatus.APPROVED:
      case RequestStatus.PARTIALLY_APPROVED:
        return 'text-blue-600';
      case RequestStatus.REJECTED:
        return 'text-amber-700';
      case RequestStatus.TRANSFERRED:
        return 'text-emerald-600';
      case RequestStatus.REPORTING:
        return 'text-purple-600';
      case RequestStatus.REVIEW_MANAGER:
        return 'text-indigo-600';
      case RequestStatus.REVIEW_ADMIN:
        return 'text-cyan-600';
      case RequestStatus.PENDING_TALANGAN_TRANSFER:
        return 'text-pink-600 animate-pulse';
      case RequestStatus.PENDING_PENGAJUAN_TRANSFER:
        return 'text-blue-600 animate-pulse';
      case RequestStatus.TRANSFER_BERTAHAP:
        return 'text-amber-700 font-bold animate-pulse';
      case RequestStatus.CLOSED:
        return 'text-slate-500';
      case RequestStatus.CANCELLED:
        return 'text-slate-400 line-through';
      default:
        return 'text-slate-600';
    }
  };

  const getLeftBorderColor = (status: RequestStatus) => {
    switch (status) {
      case RequestStatus.PENDING_APPROVAL:
        return 'border-l-amber-500';
      case RequestStatus.APPROVED:
      case RequestStatus.PARTIALLY_APPROVED:
        return 'border-l-blue-500';
      case RequestStatus.REJECTED:
        return 'border-l-amber-500';
      case RequestStatus.TRANSFERRED:
        return 'border-l-emerald-500';
      case RequestStatus.REPORTING:
        return 'border-l-purple-500';
      case RequestStatus.REVIEW_MANAGER:
        return 'border-l-indigo-500';
      case RequestStatus.REVIEW_ADMIN:
        return 'border-l-cyan-500';
      case RequestStatus.PENDING_TALANGAN_TRANSFER:
        return 'border-l-pink-500';
      case RequestStatus.PENDING_PENGAJUAN_TRANSFER:
        return 'border-l-blue-500';
      case RequestStatus.TRANSFER_BERTAHAP:
        return 'border-l-amber-500';
      case RequestStatus.CLOSED:
        return 'border-l-slate-400';
      default:
        return 'border-l-slate-300';
    }
  };

  const parseHistoryTimestampMs = (rawTime?: string | null, historyId?: string): number => {
    if (rawTime && rawTime !== '-') {
      const trimmed = String(rawTime).trim();
      if (/^\d{4}[-\/]\d{1,2}[-\/]\d{1,2}/.test(trimmed)) {
        const d = new Date(trimmed.replace(/\//g, '-').replace(' ', 'T'));
        if (!isNaN(d.getTime())) return d.getTime();
      }
      const idMatch = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:[,\s]+(\d{1,2})[\.:](\d{1,2})(?:[\.:](\d{1,2}))?)?/);
      if (idMatch) {
        const [, day, month, year, hour = '0', min = '0', sec = '0'] = idMatch;
        const d = new Date(
          parseInt(year, 10),
          parseInt(month, 10) - 1,
          parseInt(day, 10),
          parseInt(hour, 10),
          parseInt(min, 10),
          parseInt(sec, 10)
        );
        if (!isNaN(d.getTime())) return d.getTime();
      }
      const parsed = new Date(trimmed);
      if (!isNaN(parsed.getTime())) return parsed.getTime();
    }
    if (historyId) {
      const histEpochMatch = historyId.match(/^HIST-(\d{13})/);
      if (histEpochMatch) return Number(histEpochMatch[1]) || 0;
    }
    return 0;
  };

  const getRejectorTitle = (req: BudgetRequest, defaultSupervisorTitle: string): string => {
    const reqIdUpper = (req.id || '').trim().toUpperCase();
    const reqItemIds = new Set(
      (usageItemsByRequestIdMap.get(req.id) || []).map(i => (i.id || '').trim().toUpperCase())
    );

    const reqRejectionLogs = itemReviewHistories.filter(h => {
      const hReqUid = (h.requestUid || '').trim().toUpperCase();
      const hItemUid = (h.itemUid || '').trim().toUpperCase();
      const matchesReq = hReqUid === reqIdUpper || hItemUid === reqIdUpper;
      const isReqLevel = !hItemUid || hItemUid === reqIdUpper || hItemUid === hReqUid || !reqItemIds.has(hItemUid);
      if (!matchesReq || !isReqLevel) return false;

      const act = (h.actionType || '').toString().trim().toUpperCase();
      const st = (h.status || '').toString().trim().toUpperCase();
      return (
        (act.includes('REVISI') || act.includes('REJECT') || st === 'REVISI' || st === 'REJECTED') &&
        !act.includes('ITEM')
      );
    });

    if (reqRejectionLogs.length > 0) {
      let latestLog: ItemReviewHistory = reqRejectionLogs[0];
      let latestMs = parseHistoryTimestampMs(latestLog.timestamp, latestLog.id);
      let latestIdEpoch = Number((latestLog.id || '').match(/^HIST-(\d{13})/)?.[1] || 0);

      for (let i = 1; i < reqRejectionLogs.length; i++) {
        const candidate = reqRejectionLogs[i];
        const candidateMs = parseHistoryTimestampMs(candidate.timestamp, candidate.id);
        const candidateIdEpoch = Number((candidate.id || '').match(/^HIST-(\d{13})/)?.[1] || 0);
        if (
          candidateMs > latestMs ||
          (candidateMs === latestMs && candidateIdEpoch > latestIdEpoch)
        ) {
          latestLog = candidate;
          latestMs = candidateMs;
          latestIdEpoch = candidateIdEpoch;
        }
      }

      const act = (latestLog.actionType || '').toString().trim().toUpperCase();
      const role = (latestLog.actorRole || '').toString().trim().toUpperCase();
      if (act === 'REVISI_FINANCE' || role === 'FINANCE') return 'Finance';
      if (act === 'REVISI_DIREKTUR' || role === 'DIREKTUR') return 'Direktur';
      if (act === 'REVISI_MANAGER' || role === 'MANAGER') return 'Manager';
    }

    const adminCommentTrim = (req.adminComment || '').trim();
    const managerCommentTrim = (req.managerComment || '').trim();
    if (
      adminCommentTrim.length > 0 &&
      (!managerCommentTrim || adminCommentTrim === managerCommentTrim || (req.managerActionAmount || 0) > 0)
    ) {
      return 'Finance';
    }

    return defaultSupervisorTitle;
  };

  const getStatusLabel = (status: RequestStatus, userEmail?: string, req?: BudgetRequest) => {
    let requesterProfile = userEmail ? profiles.find(p => p.email.trim().toLowerCase() === userEmail.trim().toLowerCase()) : null;
    if (!requesterProfile && userProfile) {
      if (activeRole === Role.MANAGER || activeRole === Role.FINANCE) {
        if (dashboardTab === 'SUBMISSION') {
          requesterProfile = userProfile;
        }
      }
    }
    const isRequesterManagerOrFinance = requesterProfile ? (requesterProfile.role === Role.MANAGER || requesterProfile.role === Role.FINANCE) : false;
    const supervisorTitle = isRequesterManagerOrFinance ? 'Direktur' : 'Manager';

    switch (status) {
      case RequestStatus.PENDING_APPROVAL: return `Menunggu Review ${supervisorTitle}`;
      case RequestStatus.APPROVED: return `Disetujui oleh ${supervisorTitle}`;
      case RequestStatus.PARTIALLY_APPROVED: return `Disetujui Sebagian oleh ${supervisorTitle}`;
      case RequestStatus.REJECTED: {
        const rejectorTitle = req ? getRejectorTitle(req, supervisorTitle) : supervisorTitle;
        return `Diminta Revisi ${rejectorTitle}`;
      }
      case RequestStatus.TRANSFERRED: return 'Dana Ditransfer Finance';
      case RequestStatus.REPORTING: return 'Pelaporan Penggunaan';
      case RequestStatus.REVIEW_MANAGER: return `Review Laporan (${supervisorTitle})`;
      case RequestStatus.REVIEW_ADMIN: return 'Review Laporan (Finance)';
      case RequestStatus.PENDING_TALANGAN_TRANSFER: return 'Menunggu Transfer Dana Talangan';
      case RequestStatus.PENDING_PENGAJUAN_TRANSFER: return 'Menunggu Transfer Anggaran';
      case RequestStatus.TRANSFER_BERTAHAP: return 'TRANSFER BERTAHAP';
      case RequestStatus.CLOSED: return 'Closing';
      case RequestStatus.CANCELLED: return 'Dibatalkan (Cancelled)';
      default: return status;
    }
  };

  const formatIDR = (num: any) => {
    const val = parseNumericValue(num);
    return new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      minimumFractionDigits: 0
    }).format(val);
  };

  // Render Database Connecting block ONLY while initial auth checking is active
  if (isAuthChecking) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="w-full max-w-sm bg-white rounded-3xl border border-slate-200 shadow-xl p-6 text-center space-y-6 animate-slide-up">
          {/* Logo illustration */}
          <div className="flex items-center justify-center mx-auto py-1">
            <img
              src="/DIOMS-1.png"
              alt="DIOMS Logo"
              className="h-14 w-auto object-contain"
              referrerPolicy="no-referrer"
            />
          </div>

          <div className="space-y-1.5">
            <h1 className="font-display font-black text-slate-800 text-sm sm:text-base tracking-tight leading-snug">
              Depotel Integrated Operation Monitoring System
            </h1>
            <p className="text-xs text-slate-500 font-medium">
              Menghubungkan ke Database Operasional...
            </p>
          </div>

          <div className="py-4 flex flex-col items-center justify-center gap-2">
            <RefreshCw className="w-6 h-6 animate-spin text-amber-600" />
            <span className="text-xs text-slate-400 font-medium">Memuat konfigurasi server...</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800 flex flex-col font-sans">
      <PwaInstallBanner />
      <Header
        userProfile={userProfile}
        role={activeRole}
        onRoleChange={setActiveRole}
        onLogout={handleLogout}
        spreadsheetId={spreadsheetId}
        onRefresh={() => { void handleManualRefresh(); }}
        isRefreshing={isLoading}
        onOpenSettings={() => setActiveView('profile-settings')}
        activeView={activeView}
        onOpenDiomsLogo={() => setIsDiomsLogoModalOpen(true)}
        token={token}
        permissionsStatus={permissionsStatus}
        onOpenPermissions={() => setIsPermissionsModalOpen(true)}
      />

      {/* Main Container */}
      <main className={`flex-1 p-4 mx-auto w-full space-y-4 ${
        activeView === 'response-time'
          ? 'max-w-7xl'
          : activeView === 'user-uid-monitoring'
            ? 'max-w-4xl'
            : activeView === 'dashboard' && statusFilter === 'CLOSED'
              ? 'max-w-3xl'
              : activeView === 'adjustment'
                ? 'max-w-2xl'
                : 'max-w-md'
      }`}>
        {/* Error / Offline Banner */}
        {error && (
          <div className={`rounded-2xl p-4 text-xs flex flex-col gap-3 animate-slide-up shadow-sm border ${
            error.toLowerCase().includes('offline') || error.toLowerCase().includes('luring')
              ? 'bg-blue-50 border-blue-200 text-blue-900'
              : 'bg-red-50 border-red-150 text-red-700'
          }`}>
            <div className="flex items-start gap-2.5">
              <AlertCircle className={`w-4.5 h-4.5 shrink-0 mt-0.5 ${
                error.toLowerCase().includes('offline') || error.toLowerCase().includes('luring')
                  ? 'text-blue-600'
                  : 'text-red-500'
              }`} />
              <div className="flex-1">
                <p className="font-bold text-slate-800">
                  {error.toLowerCase().includes('offline') || error.toLowerCase().includes('luring')
                    ? 'Mode Luring (Offline Cache)'
                    : 'Terjadi Kendala Koneksi'}
                </p>
                <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">{error}</p>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2 pt-1">
              <button
                onClick={() => { void handleManualRefresh({ bypassCooldown: true }); }}
                disabled={isLoading}
                className="flex-1 py-2 px-3 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-xl text-xs transition-all flex items-center justify-center gap-1.5 shadow-sm cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                <span>Coba Sinkron Ulang</span>
              </button>
              <button
                onClick={() => setError(null)}
                className="py-2 px-3 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 font-medium rounded-xl text-xs transition-all cursor-pointer"
              >
                Tutup Peringatan
              </button>
            </div>
          </div>
        )}

        {/* Offline Reports Sync Banner */}
        {(offlineTalanganList.length > 0 || offlineUsageList.length > 0 || offlineBbmList.length > 0) && userProfile && (
          <div className="mb-4 bg-amber-50/95 border border-amber-300 rounded-2xl p-3.5 shadow-xs flex items-center justify-between gap-3 text-xs animate-slide-up">
            <div className="flex items-start gap-2.5 text-amber-950 min-w-0">
              <RefreshCw className={`w-4 h-4 text-amber-600 shrink-0 mt-0.5 ${isSyncingOfflineReports ? 'animate-spin' : ''}`} />
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="font-bold text-amber-900">
                    Laporan Belum Disinkronkan ({offlineTalanganList.length + offlineUsageList.length + offlineBbmList.length})
                  </p>
                  <span className={`inline-flex items-center gap-1 text-[9px] font-bold px-2 py-0.5 rounded-full ${
                    typeof navigator !== 'undefined' && navigator.onLine
                      ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                      : 'bg-amber-200/80 text-amber-900 border border-amber-300'
                  }`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${typeof navigator !== 'undefined' && navigator.onLine ? 'bg-emerald-500' : 'bg-amber-600'}`} />
                    {typeof navigator !== 'undefined' && navigator.onLine ? 'Koneksi Tersedia' : 'Menunggu Jaringan'}
                  </span>
                </div>
                <p className="text-[11px] text-amber-800 mt-0.5 leading-relaxed">
                  {typeof navigator !== 'undefined' && navigator.onLine
                    ? 'Koneksi internet terdeteksi. Sistem akan menyinkronkan otomatis atau klik tombol untuk sinkronkan manual sekarang.'
                    : 'Tersimpan aman di perangkat (BELUM DISINKRONKAN). Sambungkan ke jaringan internet untuk sinkronisasi otomatis.'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={syncOfflineReports}
              disabled={isSyncingOfflineReports}
              className="px-3 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl text-xs transition-all shadow-xs disabled:opacity-50 cursor-pointer shrink-0 flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isSyncingOfflineReports ? 'animate-spin' : ''}`} />
              <span>{isSyncingOfflineReports ? 'Menyinkronkan...' : 'Sinkronkan Sekarang'}</span>
            </button>
          </div>
        )}

        {/* View Routing */}
        {!userProfile ? (
          <AppLoginForm
            profiles={profiles}
            onLoginSuccess={handleAppLoginSuccess}
            isLoading={isLoading}
            onResetGoogle={handleResetGoogleConnection}
            onLoginWithCredentials={handleAppLoginWithCredentials}
            externalError={loginRejectError}
            onClearExternalError={() => setLoginRejectError(null)}
            hasSharedReceipt={!!pendingSharedRecord}
            permissionsStatus={permissionsStatus}
            onOpenPermissions={() => setIsPermissionsModalOpen(true)}
          />
        ) : activeView === 'setup-profile' ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <ProfileSetup
              profiles={profiles}
              requests={requests}
              resetDeviceLogs={resetDeviceLogs}
              onSave={handleSaveProfile}
              onResetDeviceId={handleResetUserDeviceId}
              onPurgeOrphanHistories={handlePurgeOrphanHistories}
              onClose={() => setActiveView('dashboard')}
            />
          </Suspense>
        ) : activeView === 'profile-settings' && userProfile ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <ProfileSettings
              userProfile={userProfile}
              onUpdatePassword={handleUpdatePassword}
              onUpdateProfilePhoto={handleUpdateProfilePhoto}
              onClose={() => setActiveView('dashboard')}
              theme={theme}
              onThemeChange={setTheme}
              token={token}
              driveFolderId={driveFolderId}
              permissionsStatus={permissionsStatus}
              onPermissionsUpdated={handlePermissionsUpdated}
              onOpenPermissionsModal={() => setIsPermissionsModalOpen(true)}
            />
          </Suspense>
        ) : activeView === 'new-request' && userProfile ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <BudgetRequestForm
              userEmail={userProfile.email}
              managerEmail={userProfile.managerEmail}
              defaultSiteId=""
              onSubmit={handleAddBudgetRequest}
              onClose={() => {
                setEditingRequest(null);
                setActiveView('dashboard');
              }}
              initialIsTalangan={initialIsTalangan}
              sites={sites}
              initialRequest={editingRequest || undefined}
              userProfile={userProfile}
              requests={requests}
              usageItems={usageItems}
              activities={activities}
              onRefreshOfflineQueues={refreshOfflineQueues}
              profiles={profiles}
            />
          </Suspense>
        ) : activeView === 'report-usage' && (selectedRequest || activeArchivedDetail) ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <UsageReportForm
              request={activeArchivedDetail ? activeArchivedDetail.request : selectedRequest!}
              items={activeArchivedDetail ? activeArchivedDetail.usageItems : usageItems}
              googleToken={token || ''}
              driveFolderId={driveFolderId || ''}
              onAddItem={handleAddUsageItem}
              onUpdateItem={handleUpdateUsageItem}
              onDeleteItem={handleDeleteUsageItem}
              onSubmitReport={handleSubmitUsageReport}
              onSubmitReview={handleReviewUsageItems}
              onClose={() => {
                setSelectedRequest(null);
                setActiveArchivedDetail(null);
                setActiveView('dashboard');
              }}
              role={activeRole}
              onAuthError={handleGoogleAuthError}
              sites={sites}
              activities={activities}
              profiles={profiles}
              requests={requests}
              histories={activeArchivedDetail ? activeArchivedDetail.histories : itemReviewHistories}
              onPreviewDocument={setPreviewDocument}
              userProfile={userProfile}
              offlineUsageItems={activeArchivedDetail ? [] : offlineUsageList}
              onRefreshOfflineQueues={refreshOfflineQueues}
              onSyncOffline={syncOfflineReports}
              isSyncingOffline={isSyncingOfflineReports}
              onPostSaveBbmVerified={handlePostSaveBbmVerified}
              onPostSaveNonBbmVerified={handlePostSaveNonBbmVerified}
              readOnlyArchive={!!activeArchivedDetail}
              archiveFileName={activeArchivedDetail?.request?.archiveFileName}
              archiveCutoffDate={activeArchivedDetail?.request?.archiveCutoffDate}
            />
          </Suspense>
        ) : activeView === 'adjustment' && userProfile ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <AdjustmentPanel
              profiles={profiles}
              requests={requests}
              usageItems={usageItems}
              histories={itemReviewHistories}
              googleToken={token!}
              driveFolderId={driveFolderId || ''}
              onCreateAdjustment={handleCreateAdjustment}
              onClose={async () => {
                setActiveView('dashboard');
                setAdjustmentInitialUser(null);
                if (sharedFilePrefill?.recordId) {
                  const rec = await getLatestSharedReceipt();
                  if (rec) {
                    setPendingSharedRecord(rec);
                  }
                  setSharedFilePrefill(null);
                }
              }}
              onAuthError={handleGoogleAuthError}
              initialUserEmail={adjustmentInitialUser?.email}
              initialFile={sharedFilePrefill?.file}
              externalSearchQuery={activeRole === Role.FINANCE ? searchQuery : undefined}
              onExternalSearchQueryChange={activeRole === Role.FINANCE ? setSearchQuery : undefined}
            />
          </Suspense>
        ) : activeView === 'transfer-list' && userProfile ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <TransferListPanel
              profiles={profiles}
              requests={requests}
              usageItems={usageItems}
              sites={sites}
              googleToken={token!}
              driveFolderId={driveFolderId || ''}
              histories={itemReviewHistories}
              userProfile={userProfile}
              activeRole={activeRole}
              onClose={() => setActiveView('dashboard')}
              onPreviewDocument={setPreviewDocument}
              onUpdateTransfer={handleUpdateTransferDetails}
              onAuthError={handleGoogleAuthError}
              externalSearchQuery={activeRole === Role.FINANCE ? searchQuery : undefined}
              onExternalSearchQueryChange={activeRole === Role.FINANCE ? setSearchQuery : undefined}
            />
          </Suspense>
        ) : activeView === 'activities' && userProfile ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <ActivityLogView
              activities={activities}
              sites={sites}
              userEmail={userProfile.email}
              userProfile={userProfile}
              profiles={profiles}
              role={activeRole}
              onSaveActivity={handleSaveActivity}
              onUpdateActivity={handleUpdateActivity}
              onSaveManualActivity={handleSaveManualActivity}
              onBack={() => setActiveView('dashboard')}
              spreadsheetId={spreadsheetId}
              archiveSummary={archiveSummary}
            />
          </Suspense>
        ) : activeView === 'push-test' && userProfile ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <AdminPushTestCard
              profiles={profiles}
              currentAdminEmail={userProfile.email}
              onBack={() => setActiveView('dashboard')}
            />
          </Suspense>
        ) : activeView === 'response-time' && userProfile ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <AdminResponseTimeModal
              isOpen={true}
              isFullPageView={true}
              onClose={() => setActiveView('dashboard')}
              requests={requests}
              usageItems={usageItems}
              histories={itemReviewHistories}
              profiles={profiles}
              externalSearchQuery={activeRole === Role.FINANCE ? searchQuery : undefined}
              onExternalSearchQueryChange={activeRole === Role.FINANCE ? setSearchQuery : undefined}
            />
          </Suspense>
        ) : activeView === 'user-uid-monitoring' && userProfile ? (
          <Suspense fallback={ViewSuspenseFallback}>
            <UserUidMonitoringModal
              isOpen={true}
              profiles={profiles}
              requests={requests}
              usageItems={usageItems}
              currentRole={activeRole}
              currentUserEmail={userProfile.email}
              onClose={() => setActiveView('dashboard')}
              externalSearchQuery={activeRole === Role.FINANCE ? searchQuery : undefined}
              onExternalSearchQueryChange={activeRole === Role.FINANCE ? setSearchQuery : undefined}
            />
          </Suspense>
        ) : (
          /* Dashboard Main Section */
          <div className="space-y-4 animate-slide-up">
            {statusFilter === 'ALL' ? (
              <>
                {/* Quick Profile/Role indicator banner */}
                <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm flex items-center justify-between gap-3 overflow-hidden">
                  <div className="flex items-center gap-3 min-w-0">
                    <button
                      type="button"
                      onClick={() => setActiveView('profile-settings')}
                      title={`Pengaturan Profil (${userProfile?.nama || userProfile?.email || 'User'}). Klik untuk Pengaturan Profil.`}
                      className="relative w-10 h-10 rounded-xl bg-slate-100 border border-slate-200 text-slate-700 flex items-center justify-center font-bold font-display text-sm overflow-hidden shrink-0 transition-all cursor-pointer hover:bg-slate-200 focus:outline-none shadow-xs"
                    >
                      {userProfile?.fotoProfile ? (
                        <img
                          src={userProfile.fotoProfile}
                          alt={userProfile.nama || 'Profile'}
                          className="w-full h-full rounded-xl object-cover"
                          referrerPolicy="no-referrer"
                          onError={(e) => {
                            e.currentTarget.style.display = 'none';
                          }}
                        />
                      ) : userProfile?.nama ? (
                        <span>{userProfile.nama.charAt(0).toUpperCase()}</span>
                      ) : userProfile?.userId ? (
                        <span>{userProfile.userId.charAt(0).toUpperCase()}</span>
                      ) : user?.photoURL ? (
                        <img src={user.photoURL} alt="Profile" className="w-10 h-10 rounded-xl object-cover" referrerPolicy="no-referrer" />
                      ) : (
                        userProfile?.email?.charAt(0).toUpperCase() || 'U'
                      )}
                    </button>
                    <div className="min-w-0">
                      <h2 className="font-display font-bold text-slate-800 text-xs truncate max-w-[130px] sm:max-w-[180px]">
                        {userProfile?.nama || userProfile?.userId || userProfile?.email}
                      </h2>
                      <p className="text-[10px] text-slate-400 font-semibold flex items-center gap-1 mt-0.5 truncate">
                        {activeRole === Role.USER ? (
                          <span>
                            Divisi : {formatDivisiSubDivisi(userProfile?.divisi, userProfile?.subDivisi)}
                          </span>
                        ) : (
                          <>
                            Role: <span className="text-indigo-600 font-bold">{activeRole}</span>
                            {userProfile && userProfile.divisi && activeRole !== Role.DIREKTUR && (
                              <span>
                                | Divisi : {formatDivisiSubDivisi(userProfile.divisi, userProfile.subDivisi)}
                              </span>
                            )}
                          </>
                        )}
                      </p>
                    </div>
                  </div>

                  {/* Action Controls in Profile Bar */}
                  <div className="flex items-center gap-1 shrink-0">
                    {/* Settings / Profile Button */}
                    <button
                      onClick={() => setActiveView('profile-settings')}
                      className={`relative p-2 rounded-xl transition-all cursor-pointer ${
                        activeView === 'profile-settings'
                          ? 'text-indigo-600 bg-indigo-50 font-bold'
                          : 'text-slate-400 hover:text-slate-600 hover:bg-slate-50'
                      }`}
                      title="Pengaturan Profil & Sandi"
                    >
                      <Settings className="w-4 h-4" />
                      {permissionsStatus && !permissionsStatus.allGranted && (
                        <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-amber-500 ring-2 ring-white" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Core Stats Section */}
                <Suspense fallback={DashboardStatsSuspenseFallback}>
                  <DashboardStats
                    role={activeRole}
                    email={userProfile?.email || ''}
                    requests={requests}
                    usageItems={usageItems}
                    sites={sites}
                    activeFilter={statusFilter}
                    onSelectFilter={setStatusFilter}
                    onManageUsers={() => setActiveView('setup-profile')}
                    onOpenUserDashboardPreview={() => setIsUserDashboardPreviewModalOpen(true)}
                    onOpenPushTest={() => setActiveView('push-test')}
                    onOpenSharedReceipt={handleOpenSharedReceiptForm}
                    onOpenAdjustment={() => setActiveView('adjustment')}
                    onOpenTransferList={() => setActiveView('transfer-list')}
                    onOpenResponseTimeTable={() => setActiveView('response-time')}
                    onOpenReportsModal={() => setIsFinancialReportsModalOpen(true)}
                    onOpenUserUidMonitoring={() => setActiveView('user-uid-monitoring')}
                    profiles={profiles}
                    activities={activities}
                    onOpenActivities={() => setActiveView('activities')}
                    userProfile={userProfile}
                    onOpenBbmModal={() => setIsBbmModalOpen(true)}
                    onOpenBbmListModal={() => setIsBbmListModalOpen(true)}
                    onOpenVehicleFuelAnalysis={
                      activeRole === Role.ADMINISTRATOR ||
                      activeRole === Role.DIREKTUR ||
                      activeRole === Role.FINANCE ||
                      activeRole === Role.MANAGER
                        ? () => setIsVehicleFuelAnalysisModalOpen(true)
                        : undefined
                    }
                    onOpenBackupVerification={
                      activeRole === Role.ADMINISTRATOR
                        ? (initialTab?: 'BBM' | 'BACKUP') => {
                            setBackupVerificationInitialTab(initialTab || 'BBM');
                            setIsBackupVerificationModalOpen(true);
                          }
                        : undefined
                    }
                    onOpenNonBbmVerification={
                      activeRole === Role.ADMINISTRATOR
                        ? () => setIsNonBbmVerificationModalOpen(true)
                        : undefined
                    }
                    syncedBbmItems={activeRole === Role.ADMINISTRATOR ? adminSyncedBbmItems : null}
                    onBbmItemsSynced={activeRole === Role.ADMINISTRATOR ? setAdminSyncedBbmItems : undefined}
                    histories={itemReviewHistories}
                    activeTab={dashboardTab}
                    onSelectTab={handleSelectDashboardTab}
                    onPurgeOrphanHistories={handlePurgeOrphanHistories}
                    onReopenRequest={handleReopenRequest}
                    onGrantTransferOverride={
                      activeRole === Role.ADMINISTRATOR &&
                      (userProfile?.role || '').toString().toUpperCase() === Role.ADMINISTRATOR
                        ? handleGrantUserMurniOverride
                        : undefined
                    }
                    onRevokeTransferOverride={
                      activeRole === Role.ADMINISTRATOR &&
                      (userProfile?.role || '').toString().toUpperCase() === Role.ADMINISTRATOR
                        ? handleRevokeUserMurniOverride
                        : undefined
                    }
                    onSaveManualActivity={handleSaveManualActivity}
                    token={token}
                    spreadsheetId={spreadsheetId}
                    driveFolderId={driveFolderId}
                    onConfigUpdated={(newSheetId, newFolderId) => {
                      setSpreadsheetId(newSheetId);
                      setDriveFolderId(newFolderId);
                      if (token) {
                        handleManualRefresh({
                          bypassCooldown: true,
                          forceFull: true,
                          overrideSheetId: newSheetId
                        }).catch(() => {});
                      }
                    }}
                    archiveSummary={archiveSummary}
                    onArchiveCompleted={(summary) => {
                      setArchiveSummary(summary);
                      clearArchiveClientCache();
                      setArchivedRequestsResult([]);
                      setArchiveListSearchedOnce(false);
                      if (token) {
                        handleManualRefresh({
                          bypassCooldown: true,
                          forceFull: true
                        }).catch(() => {});
                      }
                    }}
                    onOrphanCleanupCompleted={() => {
                      if (token) {
                        handleManualRefresh({
                          bypassCooldown: true,
                          forceFull: true
                        }).catch(() => {});
                      }
                    }}
                  />
                </Suspense>
              </>
            ) : (
              <>
                {/* Back button and title */}
                <div className="flex items-center justify-between bg-white border border-slate-200 rounded-2xl p-4 shadow-sm gap-2">
                  <button
                    onClick={() => setStatusFilter('ALL')}
                    className="flex items-center gap-2 text-xs font-bold text-slate-500 hover:text-indigo-600 transition-all cursor-pointer shrink-0"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>Kembali ke Dashboard</span>
                  </button>
                </div>



                {/* Request Listing Container */}
                {!reviewBudgetReq && !reviewReportReq && !transferReq && (
                  <div className="space-y-3 pt-2 bg-white border border-slate-200 rounded-2xl p-5 shadow-sm">
                    <div className="flex items-center justify-between pb-2 border-b border-slate-100 flex-wrap gap-2">
                      <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                        Daftar Pengajuan: <span className="text-indigo-600 font-bold">
                          {statusFilter === 'PENDING' && activeRole === Role.MANAGER && dashboardTab === 'APPROVAL' ? 'Alur Persetujuan (Menunggu Approval Manager)' :
                           statusFilter === 'PENDING' ? 'Menunggu Approval (Review Manager / Finance)' :
                           statusFilter === 'APPROVED' ? 'Telah Disetujui Finance (Menunggu Transfer)' :
                           statusFilter === 'DIREKTUR_APPROVAL' ? 'Alur Persetujuan Direktur (Tinjau Anggaran)' :
                           statusFilter === 'DIREKTUR_RECONCILIATION' ? 'Alur Rekonsiliasi Direktur (Review Penggunaan Anggaran)' :
                           statusFilter === 'TRANSFERRED' ? 'Belum Dilaporkan (Telah Ditransfer)' :
                           statusFilter === 'REPORTING' && (activeRole === Role.USER || activeRole === Role.MANAGER || (activeRole === Role.FINANCE && dashboardTab === 'SUBMISSION')) ? 'Proses Laporan (Pengisian & Review Laporan)' :
                           statusFilter === 'REPORTING' && activeRole === Role.FINANCE ? 'Review Finansial' :
                           statusFilter === 'REPORTING' && activeRole === Role.DIREKTUR ? 'Proses Laporan Operasional' :
                           statusFilter === 'CLOSED' ? 'Arsip / UID Selesai (Closed)' :
                           statusFilter === 'REJECTED' && activeRole === Role.FINANCE && dashboardTab !== 'SUBMISSION' ? 'Pengajuan Rejected (Revisi Finance)' :
                           getStatusLabel(statusFilter as RequestStatus, filteredRequests[0]?.userEmail || userProfile?.email) || statusFilter}
                        </span>
                      </h3>
                    </div>

                    {/* Filtering & Search Bar */}
                    <div className="space-y-2">
                      <div className="relative">
                        <input
                          type="text"
                          placeholder="Cari UID, nama pemohon, lokasi, keterangan..."
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          className="w-full pl-9 pr-9 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-indigo-500 focus:bg-white focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none"
                        />
                        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5 pointer-events-none" />
                        {searchQuery && (
                          <button
                            type="button"
                            onClick={() => setSearchQuery('')}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5 cursor-pointer"
                            aria-label="Hapus pencarian"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>

                      {!isFinanceActiveOnlyList && (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <button
                              type="button"
                              onClick={() => handleSearchArchiveList(searchQuery)}
                              disabled={isSearchingArchiveList}
                              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[11px] font-bold border transition-all cursor-pointer disabled:opacity-60 ${
                                showArchivedInList
                                  ? 'bg-amber-600 text-white border-amber-600 shadow-2xs'
                                  : 'bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-200'
                              }`}
                            >
                              {isSearchingArchiveList ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Archive className="w-3.5 h-3.5" />
                              )}
                              <span>
                                {showArchivedInList
                                  ? (searchQuery.trim() ? 'Cari Ulang di Arsip (View Only)' : 'Muat Ulang Data Arsip (View Only)')
                                  : 'Cari di Data Arsip (View Only)'}
                              </span>
                              {(archiveSummary?.totalArchivedFinancialUids || 0) > 0 && (
                                <span className={`px-1.5 py-0.5 rounded text-[9px] font-mono ${
                                  showArchivedInList ? 'bg-amber-700 text-amber-100' : 'bg-amber-200/70 text-amber-900'
                                }`}>
                                  {archiveSummary?.totalArchivedFinancialUids} UID
                                </span>
                              )}
                            </button>
                            {showArchivedInList && (
                              <button
                                type="button"
                                onClick={() => setShowArchivedInList(false)}
                                className="text-[11px] font-bold text-slate-500 hover:text-slate-800 px-2 py-1 rounded-lg hover:bg-slate-100 cursor-pointer"
                              >
                                Tutup Arsip
                              </button>
                            )}
                          </div>
                          {archiveSummary && archiveSummary.financialBatchCount > 0 && (
                            <span className="text-[10px] text-slate-500 font-medium">
                              {archiveSummary.financialBatchCount} file arsip finansial tersedia
                            </span>
                          )}
                        </div>
                      )}

                      {statusFilter === 'CLOSED' && activeRole === Role.FINANCE && (
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-3 mt-2 animate-slide-up">
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1.5">
                              <Filter className="w-3.5 h-3.5 text-indigo-500" />
                              Filter Arsip Selesai
                            </span>
                            {(closedUserFilter !== 'ALL' || closedDivisiFilter !== 'ALL' || closedStartDateFilter || closedEndDateFilter) && (
                              <button
                                onClick={() => {
                                  setClosedUserFilter('ALL');
                                  setClosedDivisiFilter('ALL');
                                  setClosedStartDateFilter('');
                                  setClosedEndDateFilter('');
                                }}
                                className="text-[9px] text-indigo-600 hover:text-indigo-800 font-bold transition-colors cursor-pointer bg-transparent border-none p-0"
                              >
                                Bersihkan Filter
                              </button>
                            )}
                          </div>

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            {/* User Filter */}
                            <div className="space-y-1 min-w-0">
                              <label className="block text-[9px] font-bold text-slate-400 uppercase">Pemohon (User)</label>
                              <select
                                value={closedUserFilter}
                                onChange={(e) => setClosedUserFilter(e.target.value)}
                                className="w-full min-w-0 text-[11px] bg-white border border-slate-200 rounded-lg p-2 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none text-slate-700"
                              >
                                <option value="ALL">Semua Pemohon</option>
                                {closedUserOptions.map(({ email, name }) => (
                                  <option key={email} value={email}>
                                    {name} ({email})
                                  </option>
                                ))}
                              </select>
                            </div>

                            {/* Divisi Filter */}
                            <div className="space-y-1 min-w-0">
                              <label className="block text-[9px] font-bold text-slate-400 uppercase">Divisi</label>
                              <select
                                value={closedDivisiFilter}
                                onChange={(e) => setClosedDivisiFilter(e.target.value)}
                                className="w-full min-w-0 text-[11px] bg-white border border-slate-200 rounded-lg p-2 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none text-slate-700"
                              >
                                <option value="ALL">Semua Divisi</option>
                                {closedDivisiOptions.map(divisiStr => (
                                  <option key={divisiStr} value={divisiStr}>
                                    {divisiStr}
                                  </option>
                                ))}
                              </select>
                            </div>

                            {/* Date Range Filter */}
                            <div className="space-y-1 min-w-0 md:col-span-2">
                              <label className="block text-[9px] font-bold text-slate-400 uppercase">Tanggal Closing (Rentang)</label>
                              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                                <input
                                  type="date"
                                  value={closedStartDateFilter}
                                  onChange={(e) => setClosedStartDateFilter(e.target.value)}
                                  className="w-full min-w-0 flex-1 text-[11px] bg-white border border-slate-200 rounded-lg p-1.5 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none text-slate-700"
                                />
                                <span className="text-[10px] text-slate-400 font-bold text-center shrink-0">s/d</span>
                                <input
                                  type="date"
                                  value={closedEndDateFilter}
                                  onChange={(e) => setClosedEndDateFilter(e.target.value)}
                                  className="w-full min-w-0 flex-1 text-[11px] bg-white border border-slate-200 rounded-lg p-1.5 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/30 transition-all outline-none text-slate-700"
                                />
                              </div>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Action buttons for USER role and MANAGER/FINANCE (SUBMISSION mode only) */}
                      {(() => {
                        const currentUserMurniStatus = activeRole === Role.USER 
                          ? checkUserMurniSubmissionStatus(userProfile, requests, usageItems)
                          : {
                              isBlocked: false,
                              isBlockedByCount: false,
                              isBlockedByQueue: false,
                              count: 0,
                              queuedCount: 0,
                              blockingCount: 0,
                              unreportedUids: [] as BudgetRequest[],
                              queuedUids: [] as BudgetRequest[],
                              blockingUids: [] as BudgetRequest[],
                              blockReasonShort: ''
                            };

                        return (activeRole === Role.USER || ((activeRole === Role.MANAGER || activeRole === Role.FINANCE) && dashboardTab === 'SUBMISSION')) && statusFilter !== RequestStatus.APPROVED && statusFilter !== 'REPORTING' && statusFilter !== RequestStatus.CLOSED && statusFilter !== 'CLOSED' && statusFilter !== 'TRANSFERRED' && statusFilter !== RequestStatus.TRANSFERRED && (
                          <div className="space-y-2 pt-1">
                            {/* Peringatan Pembatasan Pengajuan (Role USER Murni: hanya >= 1 UID TRANSFERRED belum dilaporkan) */}
                            {currentUserMurniStatus.isBlocked && (
                              <div className="bg-rose-50 border border-rose-300 rounded-2xl p-3 text-xs text-rose-900 space-y-1.5 shadow-2xs animate-slide-up">
                                <div className="flex items-start gap-2">
                                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                                  <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span className="font-bold text-rose-950 font-display">
                                        Pengajuan Baru Dibatasi
                                      </span>
                                      <span className="bg-rose-200 text-rose-800 text-[10px] font-extrabold px-1.5 py-0.5 rounded font-mono">
                                        {currentUserMurniStatus.count} UID Belum Lapor
                                      </span>
                                    </div>
                                    <p className="text-[11px] text-rose-800 mt-0.5 leading-relaxed">
                                      Anda memiliki <strong>{currentUserMurniStatus.count} UID</strong> berstatus <strong>TRANSFERRED</strong> yang belum dilaporkan sama sekali. Sesuai aturan sistem, pengajuan baru (OP- maupun OPT-) diblokir sampai laporan nota diselesaikan.
                                    </p>
                                  </div>
                                </div>
                              </div>
                            )}

                            <div className="flex gap-2">
                              <button
                                onClick={() => {
                                  if (!userProfile?.managerEmail && activeRole === Role.USER) {
                                    alert('Email Manager Anda belum dikonfigurasi oleh Finance. Silakan hubungi Finance Anda.');
                                  } else if (currentUserMurniStatus.isBlocked) {
                                    setUserMurniBlockedModalInfo({
                                      isOpen: true,
                                      count: currentUserMurniStatus.blockingCount,
                                      uids: currentUserMurniStatus.blockingUids.map(u => u.id)
                                    });
                                  } else {
                                    setEditingRequest(null);
                                    setInitialIsTalangan(false);
                                    setActiveView('new-request');
                                  }
                                }}
                                className={`flex-1 py-2 px-3 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5 shadow-sm transition-all cursor-pointer ${
                                  currentUserMurniStatus.isBlocked
                                    ? 'bg-indigo-600/70 hover:bg-indigo-600/80 border border-indigo-400/40'
                                    : 'bg-indigo-600 hover:bg-indigo-700'
                                }`}
                              >
                                <Plus className="w-3.5 h-3.5" />
                                <span>Ajukan Anggaran</span>
                              </button>
                              <button
                                onClick={() => {
                                  if (!userProfile?.managerEmail && activeRole === Role.USER) {
                                    alert('Email Manager Anda belum dikonfigurasi oleh Finance. Silakan hubungi Finance Anda.');
                                  } else if (currentUserMurniStatus.isBlocked) {
                                    setUserMurniBlockedModalInfo({
                                      isOpen: true,
                                      count: currentUserMurniStatus.blockingCount,
                                      uids: currentUserMurniStatus.blockingUids.map(u => u.id)
                                    });
                                  } else {
                                    setEditingRequest(null);
                                    setInitialIsTalangan(true);
                                    setActiveView('new-request');
                                  }
                                }}
                                className={`flex-1 py-2 px-3 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5 shadow-sm transition-all cursor-pointer ${
                                  currentUserMurniStatus.isBlocked
                                    ? 'bg-slate-800/80 hover:bg-slate-800/90'
                                    : 'bg-slate-900 hover:bg-slate-800'
                                }`}
                              >
                                <ArrowRightLeft className="w-3.5 h-3.5 text-indigo-400" />
                                <span>Laporan Dana Talangan</span>
                              </button>
                            </div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Pagination Info & Top Controls for UID CLOSED */}
                    {isClosedListPaginated && totalClosedCount > 0 && (
                      <div
                        ref={closedListTopRef}
                        className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-[11px] text-slate-600"
                      >
                        <div className="flex items-center gap-2 flex-wrap">
                          <span>
                            Menampilkan{' '}
                            <strong className="text-slate-800">
                              {(safeClosedPage - 1) * closedPageSize + 1}–{Math.min(safeClosedPage * closedPageSize, totalClosedCount)}
                            </strong>{' '}
                            dari <strong className="text-indigo-700">{totalClosedCount.toLocaleString('id-ID')}</strong> UID Closed
                          </span>
                          <select
                            value={closedPageSize}
                            onChange={(e) => setClosedPageSize(Number(e.target.value))}
                            className="bg-white border border-slate-200 rounded-lg px-2 py-1 text-[10px] font-semibold text-slate-700 outline-none focus:border-indigo-500 cursor-pointer"
                            title="Jumlah UID per halaman"
                          >
                            <option value={30}>30 / halaman</option>
                            <option value={50}>50 / halaman</option>
                            <option value={100}>100 / halaman</option>
                          </select>
                        </div>

                        {totalClosedPages > 1 && (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={safeClosedPage <= 1}
                              onClick={() => setClosedPage(1)}
                              className="px-2 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed font-bold text-[10px] cursor-pointer"
                              title="Halaman Pertama"
                            >
                              Awal
                            </button>
                            <button
                              type="button"
                              disabled={safeClosedPage <= 1}
                              onClick={() => setClosedPage(p => Math.max(1, p - 1))}
                              className="p-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                              title="Halaman Sebelumnya"
                            >
                              <ChevronLeft className="w-3.5 h-3.5" />
                            </button>
                            <span className="px-2 font-bold text-[10px] text-slate-700">
                              Hal {safeClosedPage} / {totalClosedPages}
                            </span>
                            <button
                              type="button"
                              disabled={safeClosedPage >= totalClosedPages}
                              onClick={() => setClosedPage(p => Math.min(totalClosedPages, p + 1))}
                              className="p-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                              title="Halaman Berikutnya"
                            >
                              <ChevronRight className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={safeClosedPage >= totalClosedPages}
                              onClick={() => setClosedPage(totalClosedPages)}
                              className="px-2 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed font-bold text-[10px] cursor-pointer"
                              title="Halaman Terakhir"
                            >
                              Akhir
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Request Cards Grid */}
                    {displayedRequests.length === 0 ? (
                      <div className="bg-slate-50 border border-slate-150 rounded-2xl py-10 px-4 text-center text-slate-400 text-xs font-medium space-y-2.5">
                        <ClipboardList className="w-10 h-10 text-slate-300 mx-auto" />
                        <div>
                          <p>Tidak ditemukan pengajuan dana pada data aktif.</p>
                          <p className="text-[10px] text-slate-400 mt-1">
                            {isFinanceActiveOnlyList
                              ? 'Sesuaikan kata kunci pencarian.'
                              : 'Sesuaikan filter status, kata kunci, atau cek di Data Arsip (UID >60 hari).'}
                          </p>
                        </div>
                        {!isFinanceActiveOnlyList && (
                          <button
                            type="button"
                            onClick={() => handleSearchArchiveList(searchQuery)}
                            disabled={isSearchingArchiveList}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shadow-sm transition-all cursor-pointer disabled:opacity-60"
                          >
                            {isSearchingArchiveList ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Archive className="w-3.5 h-3.5" />}
                            <span>Cari di Data Arsip (View Only)</span>
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {displayedRequests.map((req) => {
                          const reqItems = usageItemsByRequestIdMap.get(req.id) || [];
                          const reqHistories = historiesByRequestIdMap.get(req.id) || [];
                          const rejectedItems = reqItems.filter(i => i.statusManager === ItemStatus.REJECTED || i.statusAdmin === ItemStatus.REJECTED);
                          const hasRejectedItems = rejectedItems.length > 0;
                          const isFullyApprovedByAdmin = reqItems.length > 0 && reqItems.every(i => i.statusAdmin === ItemStatus.APPROVED);
                          const isReqTalangan = req.id.startsWith('OPT-') || req.keterangan.startsWith('[DANA TALANGAN]');

                          const ditransferAmount = [
                            RequestStatus.PENDING_APPROVAL,
                            RequestStatus.APPROVED,
                            RequestStatus.PARTIALLY_APPROVED,
                            RequestStatus.PENDING_TALANGAN_TRANSFER,
                            RequestStatus.PENDING_PENGAJUAN_TRANSFER,
                            RequestStatus.REJECTED
                          ].includes(req.status)
                            ? 0
                            : req.adminActionAmount;

                          const approvedUsageAmount = reqItems
                            .filter(item => item.statusManager === ItemStatus.APPROVED && item.statusAdmin === ItemStatus.APPROVED)
                            .reduce((sum, item) => sum + item.nominal, 0);

                          const saldoUID = ditransferAmount - approvedUsageAmount;

                          const requesterProfile = profilesByEmailMap.get(req.userEmail.toLowerCase());
                          const requesterName = requesterProfile?.nama || requesterProfile?.userId || req.userEmail;

                          return (
                            <div
                              key={req.id}
                              className={`bg-white border-l-4 ${getLeftBorderColor(req.status)} border border-slate-200 rounded-2xl p-4 shadow-sm space-y-3 hover:border-slate-300 hover:shadow-md transition-all relative`}
                            >
                              {/* Header card info */}
                              <div>
                                <div className="flex items-center justify-between gap-2 flex-wrap">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="text-[9px] font-mono text-slate-400 font-bold">{req.id}</span>
                                    {/* Indikator / Badge Notifikasi Baru Removed for cleaner UI */}
                                  </div>
                                  <span className={`text-[9px] font-mono font-bold bg-slate-100 border border-slate-200 px-2 py-0.5 rounded ${getStatusTextColor(req.status)}`}>
                                    {getStatusLabel(req.status, req.userEmail, req)}
                                  </span>
                                </div>
                                <h4 className="text-xs font-bold text-slate-800 mt-1 whitespace-pre-wrap">{req.keterangan}</h4>
                                <div className="text-[10px] text-slate-500 font-medium space-y-1 mt-1">
                                  {/* SiteID & Tanggal Penggunaan: sejajar vertikal rata kiri */}
                                  <div className="flex flex-col items-start gap-0.5">
                                    <span>Site: <strong>{req.siteId}</strong></span>
                                    <span>Tgl Penggunaan: <strong className="text-indigo-600">{req.tanggalPemakaian}</strong></span>
                                  </div>

                                  {/* Pemohon & Divisi: sejajar horisontal di bawah Tanggal Penggunaan */}
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span>Pemohon: <strong>{requesterName}</strong></span>
                                    {requesterProfile?.divisi && (
                                      <>
                                        <span>•</span>
                                        <span>Divisi: <strong>{requesterProfile.divisi}</strong></span>
                                      </>
                                    )}
                                    {req.status === RequestStatus.CLOSED && (
                                      <>
                                        <span>•</span>
                                        <span className="bg-emerald-50 text-emerald-700 px-1.5 py-0.5 rounded border border-emerald-100 text-[9px] font-bold">
                                          Closed: {getClosingDate(req) ? getClosingDate(req)!.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : req.createdAt.split(',')[0]}
                                        </span>
                                      </>
                                    )}
                                  </div>
                                </div>
                              </div>

                              {/* Middle info with budget values */}
                              <div className="bg-slate-50 p-2.5 rounded-xl text-[10px] text-slate-500 grid grid-cols-3 gap-2 border border-slate-100">
                                <div>
                                  <span className="block text-[8px] font-bold text-slate-400 uppercase">Diajukan</span>
                                  <span className="font-semibold text-slate-700">
                                    {formatIDR(req.jumlahPengajuan)}
                                  </span>
                                </div>
                                <div>
                                  <span className="block text-[8px] font-bold text-slate-400 uppercase">Disetujui</span>
                                  <span className="font-semibold text-emerald-600">
                                    {(() => {
                                      const isOp = isOpBiasaRequest(req) || req.id.startsWith('OP-');
                                      const finApproved = getFinanceApprovedAmount(req, reqHistories, reqItems);
                                      const hasFinApproval = reqHistories.some(h => (h.requestUid === req.id || h.itemUid === req.id) && h.actionType === 'APPROVAL_FINANCE') ||
                                        !!req.adminComment ||
                                        [RequestStatus.PENDING_PENGAJUAN_TRANSFER, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.TRANSFERRED, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN, RequestStatus.CLOSED].includes(req.status);

                                      if (isOp) {
                                        if (!hasFinApproval) return '-';
                                        return formatIDR(finApproved);
                                      }

                                      if (req.status === RequestStatus.PENDING_APPROVAL || req.status === RequestStatus.REJECTED) {
                                        return '-';
                                      }
                                      return formatIDR(finApproved);
                                    })()}
                                  </span>
                                </div>
                                <div>
                                  <span className="block text-[8px] font-bold text-slate-400 uppercase">Ditransfer</span>
                                  <span className="font-semibold text-indigo-600">
                                    {(req.adminActionAmount && req.adminActionAmount > 0)
                                      ? formatIDR(req.adminActionAmount)
                                      : '-'}
                                  </span>
                                </div>
                              </div>

                              {(req.status === RequestStatus.TRANSFER_BERTAHAP || (getTransferBertahap(req, reqHistories, reqItems) && (req.adminActionAmount || 0) > 0)) && (
                                <div className="text-left">
                                  <span className="text-[9px] font-bold text-cyan-700 bg-cyan-50 px-2.5 py-1 rounded-md uppercase tracking-wider border border-cyan-200/60 inline-block">
                                    Transfer Bertahap
                                  </span>
                                </div>
                              )}

                              {req.buktiTransferUrl && (() => {
                                const urls = req.buktiTransferUrl.split('||').map(u => u.trim()).filter(Boolean);
                                const fileIds = (req.buktiTransferFileId || '').split('||').map(f => f.trim()).filter(Boolean);
                                if (urls.length === 0) return null;

                                if (urls.length === 1) {
                                  return (
                                    <button 
                                      type="button"
                                      onClick={() => setPreviewDocument({
                                        url: urls[0],
                                        fileId: fileIds[0] || undefined,
                                        title: `Bukti Transfer (UID: ${req.id})`
                                      })}
                                      className="w-full flex items-center gap-1.5 text-[10px] font-bold text-indigo-600 bg-indigo-50/50 hover:bg-indigo-100/70 p-2 rounded-xl border border-indigo-100/80 transition-colors cursor-pointer text-left"
                                    >
                                      <Paperclip className="w-3.5 h-3.5 shrink-0 text-indigo-500" />
                                      <span>Bukti Transfer</span>
                                    </button>
                                  );
                                }

                                return (
                                  <div className="space-y-1">
                                    <span className="text-[8px] font-bold text-slate-400 uppercase tracking-wider block">
                                      Bukti Transfer ({urls.length} Resi):
                                    </span>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                      {urls.map((url, idx) => (
                                        <button 
                                          key={idx}
                                          type="button"
                                          onClick={() => setPreviewDocument({
                                            url: url,
                                            fileId: fileIds[idx] || undefined,
                                            title: `Bukti Transfer #${idx + 1} (UID: ${req.id})`
                                          })}
                                          className="flex items-center justify-between text-[10px] font-bold text-indigo-600 bg-indigo-50/50 hover:bg-indigo-100/70 p-2 rounded-xl border border-indigo-100/80 transition-colors cursor-pointer text-left truncate"
                                        >
                                          <div className="flex items-center gap-1.5 truncate">
                                            <Paperclip className="w-3.5 h-3.5 shrink-0 text-indigo-500" />
                                            <span className="truncate">Resi #${idx + 1}</span>
                                          </div>
                                          <Eye className="w-3 h-3 text-indigo-500 shrink-0 ml-1" />
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                );
                              })()}

                              {/* Clickable Timeline Pengajuan rata kiri vertikal di atas Catatan Manager */}
                              <div className="space-y-1.5 text-left">
                                <button
                                  type="button"
                                  onClick={() => setExpandedTimelineReqIds(prev => ({ ...prev, [req.id]: !prev[req.id] }))}
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold rounded-xl text-[10px] transition-all cursor-pointer border border-indigo-200/80 shrink-0 shadow-2xs"
                                  title="Lihat Timeline Pengajuan"
                                >
                                  <Clock className="w-3.5 h-3.5 text-indigo-600" />
                                  <span>Timeline Pengajuan</span>
                                  {expandedTimelineReqIds[req.id] ? (
                                    <ChevronUp className="w-3.5 h-3.5 text-indigo-600" />
                                  ) : (
                                    <ChevronDown className="w-3.5 h-3.5 text-indigo-600" />
                                  )}
                                </button>

                                {expandedTimelineReqIds[req.id] && (
                                  <Suspense
                                    fallback={
                                      <div className="my-1.5 p-3 rounded-xl bg-slate-50 border border-slate-200 text-[10px] text-slate-400 text-center animate-pulse">
                                        Memuat timeline...
                                      </div>
                                    }
                                  >
                                    <OP_TimeLine
                                      request={req}
                                      histories={itemReviewHistories}
                                      usageItems={usageItems}
                                      profiles={profiles}
                                      theme="light"
                                      className="animate-fade-in my-1.5"
                                    />
                                  </Suspense>
                                )}
                              </div>

                              {((req.managerComment && req.status !== RequestStatus.REJECTED) || req.adminComment) && (
                                <div className="bg-slate-50/80 p-2.5 rounded-xl border border-slate-100 space-y-1.5 text-[10px] text-slate-600">
                                  {req.managerComment && req.status !== RequestStatus.REJECTED && (
                                    <div className="flex items-start gap-1.5">
                                      <span className="font-semibold text-slate-500 shrink-0">
                                        {(() => {
                                          const p = profilesByEmailMap.get((req.userEmail || '').trim().toLowerCase());
                                          return (p?.role === Role.MANAGER || p?.role === Role.FINANCE) ? 'Catatan Direktur:' : 'Catatan Manager:';
                                        })()}
                                      </span>
                                      <span className="italic text-slate-700">{req.managerComment}</span>
                                    </div>
                                  )}
                                  {req.adminComment && (
                                    <div className="flex items-start gap-1.5">
                                      <span className="font-semibold text-slate-500 shrink-0">Catatan Finance:</span>
                                      <span className="italic text-slate-700">{req.adminComment}</span>
                                    </div>
                                  )}
                                </div>
                              )}

                              {/* Expanded Report Items List for Dana Talangan */}
                              {(req.status === RequestStatus.PENDING_TALANGAN_TRANSFER || isReqTalangan) && expandedReportReqIds[req.id] && (
                                <div className="bg-indigo-50/30 rounded-xl p-3.5 border border-indigo-100/80 space-y-2.5 animate-slide-up mt-2">
                                  <div className="flex items-center justify-between border-b border-indigo-100 pb-1.5 mb-1.5">
                                    <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wider">Item Laporan Penggunaan</span>
                                    <span className="text-[9px] bg-indigo-100 text-indigo-800 font-bold px-2 py-0.5 rounded-md">
                                      {reqItems.length} Item
                                    </span>
                                  </div>
                                  {reqItems.length === 0 ? (
                                    <p className="text-[10px] text-slate-400 italic text-center py-2">Tidak ada item laporan ditemukan.</p>
                                  ) : (
                                    <div className="space-y-2 max-h-[300px] overflow-y-auto pr-1">
                                      {reqItems.map((item, idx) => (
                                        <div key={item.id} className="bg-white border border-slate-100 rounded-xl p-3 space-y-2 shadow-xs">
                                          <div className="flex items-start justify-between gap-2">
                                            <div className="space-y-0.5">
                                              <span className="text-[8px] text-slate-400 font-bold block">ITEM #{idx + 1}</span>
                                              <h5 className="text-[11px] font-bold text-slate-800 leading-tight">{item.keterangan}</h5>
                                              <p className="text-[9px] text-slate-500 font-medium mt-0.5">
                                                Tanggal: {item.tanggalPenggunaan} • Nominal: <strong className="text-slate-700">{formatIDR(item.nominal)}</strong>
                                              </p>
                                            </div>
                                            {item.buktiUrl && (
                                              <button
                                                type="button"
                                                onClick={() => setPreviewDocument({
                                                  url: item.buktiUrl,
                                                  fileId: item.buktiFileId || undefined,
                                                  title: `Bukti Nota: ${item.keterangan}`
                                                })}
                                                className="p-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-600 rounded-lg text-[9px] font-bold shrink-0 flex items-center gap-1 transition-all cursor-pointer"
                                              >
                                                <Paperclip className="w-3 h-3" />
                                                <span>Nota</span>
                                              </button>
                                            )}
                                          </div>

                                          {/* Persetujuan Manager & Finance per item Dana Talangan */}
                                          <div className="pt-2 border-t border-slate-100 space-y-1 text-[10px]">
                                            <span className="text-[8px] font-bold text-slate-400 uppercase tracking-wider block">
                                              Status Persetujuan Item:
                                            </span>
                                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                              {/* Manager Approval */}
                                              <div className={`p-1.5 rounded-lg border text-[9.5px] space-y-0.5 ${
                                                item.statusManager === ItemStatus.APPROVED
                                                  ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                                                  : item.statusManager === ItemStatus.REJECTED
                                                  ? 'bg-rose-50/70 border-rose-200 text-rose-900'
                                                  : 'bg-amber-50/70 border-amber-200 text-amber-900'
                                              }`}>
                                                <div className="flex items-center justify-between gap-1">
                                                  <span className="font-bold text-slate-700 flex items-center gap-1">
                                                    <UserCheck className="w-3 h-3 text-slate-500" />
                                                    Manager:
                                                  </span>
                                                  <span className={`px-1.5 py-0.2 rounded text-[8.5px] font-bold uppercase tracking-wider border flex items-center gap-1 ${
                                                    item.statusManager === ItemStatus.APPROVED
                                                      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                                      : item.statusManager === ItemStatus.REJECTED
                                                      ? 'bg-rose-600 text-white border-rose-700 animate-pulse'
                                                      : 'bg-amber-100 text-amber-800 border-amber-300'
                                                  }`}>
                                                    {item.statusManager === ItemStatus.APPROVED ? (
                                                      <>
                                                        <CheckCircle2 className="w-2.5 h-2.5 shrink-0 text-emerald-600" />
                                                        <span>Disetujui</span>
                                                      </>
                                                    ) : item.statusManager === ItemStatus.REJECTED ? (
                                                      <>
                                                        <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-white" />
                                                        <span>Revisi</span>
                                                      </>
                                                    ) : (
                                                      'Menunggu'
                                                    )}
                                                  </span>
                                                </div>
                                                {item.managerComment && (
                                                  <p className="text-[9px] italic text-slate-600 bg-white/80 p-1 rounded border border-slate-200/60 leading-tight">
                                                    <span className="font-bold not-italic text-slate-500">Catatan:</span> "{item.managerComment}"
                                                  </p>
                                                )}
                                              </div>

                                              {/* Finance Approval */}
                                              <div className={`p-1.5 rounded-lg border text-[9.5px] space-y-0.5 ${
                                                item.statusAdmin === ItemStatus.APPROVED
                                                  ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                                                  : item.statusAdmin === ItemStatus.REJECTED
                                                  ? 'bg-rose-50/70 border-rose-200 text-rose-900'
                                                  : 'bg-amber-50/70 border-amber-200 text-amber-900'
                                              }`}>
                                                <div className="flex items-center justify-between gap-1">
                                                  <span className="font-bold text-slate-700 flex items-center gap-1">
                                                    <ShieldCheck className="w-3 h-3 text-slate-500" />
                                                    Finance:
                                                  </span>
                                                  <span className={`px-1.5 py-0.2 rounded text-[8.5px] font-bold uppercase tracking-wider border flex items-center gap-1 ${
                                                    item.statusAdmin === ItemStatus.APPROVED
                                                      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                                      : item.statusAdmin === ItemStatus.REJECTED
                                                      ? 'bg-rose-600 text-white border-rose-700 animate-pulse'
                                                      : 'bg-amber-100 text-amber-800 border-amber-300'
                                                  }`}>
                                                    {item.statusAdmin === ItemStatus.APPROVED ? (
                                                      <>
                                                        <CheckCircle2 className="w-2.5 h-2.5 shrink-0 text-emerald-600" />
                                                        <span>Disetujui</span>
                                                      </>
                                                    ) : item.statusAdmin === ItemStatus.REJECTED ? (
                                                      <>
                                                        <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-white" />
                                                        <span>Revisi</span>
                                                      </>
                                                    ) : (
                                                      'Menunggu'
                                                    )}
                                                  </span>
                                                </div>
                                                {item.adminComment && (
                                                  <p className="text-[9px] italic text-slate-600 bg-white/80 p-1 rounded border border-slate-200/60 leading-tight">
                                                    <span className="font-bold not-italic text-slate-500">Catatan:</span> "{item.adminComment}"
                                                  </p>
                                                )}
                                              </div>
                                            </div>
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}

                              {/* Comments if any */}
                              {req.status === RequestStatus.REJECTED && (
                                <div className="bg-amber-50 text-amber-800 p-2.5 rounded-xl text-[10px] border border-amber-200 space-y-2">
                                  {req.managerComment && (
                                    <p>
                                      <strong>
                                        {(() => {
                                          const p = profilesByEmailMap.get((req.userEmail || '').trim().toLowerCase());
                                          return (p?.role === Role.MANAGER || p?.role === Role.FINANCE) ? 'Catatan Revisi Direktur:' : 'Catatan Revisi Manager:';
                                        })()}
                                      </strong> {req.managerComment}
                                    </p>
                                  )}
                                  <div className="flex items-center justify-between pt-1 border-t border-amber-200/60">
                                    <span className="text-[9px] text-amber-700 font-medium">Riwayat Approval & Revisi:</span>
                                    <button
                                      type="button"
                                      onClick={() => setRequestHistoryModalItem({
                                        id: req.id,
                                        requestId: req.id,
                                        tanggalPenggunaan: req.tanggalPemakaian,
                                        nominal: req.jumlahPengajuan,
                                        keterangan: req.keterangan,
                                        buktiUrl: req.buktiTransferUrl || '',
                                        buktiFileId: req.buktiTransferFileId || '',
                                        statusManager: req.status === RequestStatus.APPROVED ? ItemStatus.APPROVED : req.status === RequestStatus.REJECTED ? ItemStatus.REJECTED : ItemStatus.PENDING,
                                        managerComment: req.managerComment || '',
                                        statusAdmin: req.adminActionAmount > 0 ? ItemStatus.APPROVED : ItemStatus.PENDING,
                                        adminComment: req.adminComment || '',
                                        updatedAt: req.createdAt
                                      })}
                                      className="px-2.5 py-1 bg-white hover:bg-amber-100 text-amber-900 font-bold rounded-lg text-[10px] transition-all flex items-center gap-1 cursor-pointer border border-amber-300 shrink-0 shadow-xs"
                                    >
                                      <History className="w-3.5 h-3.5 text-indigo-600" />
                                      <span>Riwayat</span>
                                    </button>
                                  </div>
                                </div>
                              )}

                              {/* Item Review Perbaikan Warning Banner */}
                              {hasRejectedItems && (
                                <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 space-y-2 text-xs text-rose-900 shadow-xs">
                                  <div className="flex items-center gap-2 font-bold text-rose-700">
                                    <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                                    <span>Perhatian: Ada {rejectedItems.length} item laporan yang perlu perbaikan / revisi!</span>
                                  </div>
                                  <div className="space-y-1.5 pl-0.5">
                                    {rejectedItems.map(item => (
                                      <div key={item.id} className="text-[11px] bg-white p-2.5 rounded-lg border border-rose-150 space-y-1 shadow-2xs">
                                        <div className="flex items-start justify-between gap-2 font-semibold text-slate-800">
                                          <span>• {item.keterangan}</span>
                                          <span className="text-[10px] font-bold text-rose-600 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded shrink-0">
                                            {formatIDR(item.nominal)}
                                          </span>
                                        </div>
                                        {item.statusManager === ItemStatus.REJECTED && item.managerComment && (
                                          <p className="text-[10px] text-rose-700 font-medium leading-tight">
                                            <strong className="text-slate-600">
                                              {(() => {
                                                const p = profilesByEmailMap.get((req.userEmail || '').trim().toLowerCase());
                                                return (p?.role === Role.MANAGER || p?.role === Role.FINANCE) ? 'Catatan Direktur:' : 'Catatan Manager:';
                                              })()}
                                            </strong> "{item.managerComment}"
                                          </p>
                                        )}
                                        {item.statusAdmin === ItemStatus.REJECTED && item.adminComment && (
                                          <p className="text-[10px] text-rose-700 font-medium leading-tight">
                                            <strong className="text-slate-600">Catatan Finance:</strong> "{item.adminComment}"
                                          </p>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                              {/* USER-only Read-Only AI Receipt Verification Summary (BBM & Non-BBM) on Active UID Card */}
                              {activeRole === Role.USER &&
                                reqItems.length > 0 &&
                                req.status !== RequestStatus.CLOSED &&
                                req.status !== RequestStatus.CANCELLED && (() => {
                                  const aiSummary = summarizeUidReceiptAiChecks(reqItems);
                                  if (aiSummary.overallState === 'EMPTY') return null;

                                  if (aiSummary.overallState === 'ALL_MATCHED') {
                                    return (
                                      <div className="flex items-center justify-between gap-2 bg-emerald-50/80 border border-emerald-200/80 rounded-xl px-3 py-2 text-[11px] text-emerald-800">
                                        <div className="flex items-center gap-1.5 font-bold">
                                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                          <span>Hasil Cek AI Nota: {aiSummary.matchedCount}/{aiSummary.totalItems} item sesuai</span>
                                        </div>
                                        <span className="text-[9px] font-bold uppercase tracking-wide text-emerald-700 bg-white/80 border border-emerald-200 px-1.5 py-0.5 rounded shrink-0">
                                          BBM &amp; Non-BBM
                                        </span>
                                      </div>
                                    );
                                  }

                                  if (aiSummary.overallState === 'PENDING_ONLY') {
                                    return (
                                      <div className="flex items-center justify-between gap-2 bg-slate-50 border border-slate-200/80 rounded-xl px-3 py-2 text-[11px] text-slate-600">
                                        <div className="flex items-center gap-1.5 font-semibold">
                                          <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                          <span>
                                            Hasil Cek AI Nota:{' '}
                                            {aiSummary.matchedCount > 0 ? (
                                              <>
                                                <strong className="text-emerald-700">{aiSummary.matchedCount} sesuai</strong> •{' '}
                                              </>
                                            ) : null}
                                            <span>{aiSummary.uncheckedCount} menunggu cek AI</span>
                                          </span>
                                        </div>
                                      </div>
                                    );
                                  }

                                  return (
                                    <div
                                      className={`rounded-xl p-3 space-y-2 text-xs shadow-2xs border ${
                                        aiSummary.hasDuplicate
                                          ? 'bg-rose-50/85 border-rose-200 text-rose-900'
                                          : 'bg-amber-50/85 border-amber-200 text-amber-950'
                                      }`}
                                    >
                                      <div className="flex items-center justify-between gap-2 flex-wrap">
                                        <div
                                          className={`flex items-center gap-1.5 font-bold text-[11px] ${
                                            aiSummary.hasDuplicate ? 'text-rose-700' : 'text-amber-800'
                                          }`}
                                        >
                                          <ShieldAlert
                                            className={`w-4 h-4 shrink-0 ${
                                              aiSummary.hasDuplicate ? 'text-rose-600' : 'text-amber-600'
                                            }`}
                                          />
                                          <span>
                                            Hasil Cek AI Nota: {aiSummary.issueCount} dari {aiSummary.totalItems} item perlu perhatian
                                          </span>
                                        </div>
                                        {(aiSummary.matchedCount > 0 || aiSummary.uncheckedCount > 0) && (
                                          <span className="text-[10px] font-semibold text-slate-600 bg-white/80 px-2 py-0.5 rounded-md border border-slate-200/80">
                                            {aiSummary.matchedCount > 0 ? `${aiSummary.matchedCount} sesuai` : ''}
                                            {aiSummary.matchedCount > 0 && aiSummary.uncheckedCount > 0 ? ' • ' : ''}
                                            {aiSummary.uncheckedCount > 0 ? `${aiSummary.uncheckedCount} belum dicek` : ''}
                                          </span>
                                        )}
                                      </div>

                                      <div className="space-y-1.5">
                                        {aiSummary.issues.map((issue) => (
                                          <div
                                            key={issue.item.id}
                                            className={`text-[11px] bg-white p-2 rounded-lg border space-y-1 shadow-2xs ${
                                              issue.isDuplicate ? 'border-rose-200' : 'border-amber-200/80'
                                            }`}
                                          >
                                            <div className="flex items-start justify-between gap-2">
                                              <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                                                <span
                                                  className={`text-[9px] font-bold px-1.5 py-0.2 rounded uppercase border shrink-0 ${
                                                    issue.isBbm
                                                      ? 'bg-amber-50 text-amber-800 border-amber-200'
                                                      : 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                                  }`}
                                                >
                                                  {issue.isBbm ? 'BBM' : 'Non-BBM'}
                                                </span>
                                                <span className="font-semibold text-slate-800 truncate">
                                                  {issue.item.keterangan || 'Item Laporan'}
                                                </span>
                                              </div>
                                              <span className="text-[10px] font-bold text-slate-700 shrink-0">
                                                {formatIDR(issue.item.nominal)}
                                              </span>
                                            </div>
                                            <p
                                              className={`text-[10px] font-semibold leading-snug break-words ${
                                                issue.isDuplicate ? 'text-rose-700' : 'text-amber-800'
                                              }`}
                                            >
                                              {issue.displayLabel}
                                            </p>
                                          </div>
                                        ))}
                                      </div>

                                      <p
                                        className={`text-[10px] leading-snug ${
                                          aiSummary.hasDuplicate ? 'text-rose-700' : 'text-amber-800'
                                        }`}
                                      >
                                        Silakan periksa kembali foto bukti atau kesesuaian nominal pada menu laporan agar proses review berjalan lancar.
                                      </p>
                                    </div>
                                  );
                                })()}

                              {/* Action buttons on card based on role & status */}
                              <div className="flex items-center justify-between pt-2 border-t border-slate-50 text-xs">
                                <div className="flex flex-col items-start gap-1">
                                  <span className="text-[9px] font-mono text-slate-400">
                                    {req.createdAt ? `Dibuat: ${req.createdAt}` : ''}
                                  </span>

                                  {req.status !== RequestStatus.REJECTED && (
                                    <button
                                      type="button"
                                      onClick={() => setRequestHistoryModalItem({
                                        id: req.id,
                                        requestId: req.id,
                                        tanggalPenggunaan: req.tanggalPemakaian,
                                        nominal: req.jumlahPengajuan,
                                        keterangan: req.keterangan,
                                        buktiUrl: req.buktiTransferUrl || '',
                                        buktiFileId: req.buktiTransferFileId || '',
                                        statusManager: req.status === RequestStatus.APPROVED ? ItemStatus.APPROVED : req.status === RequestStatus.REJECTED ? ItemStatus.REJECTED : ItemStatus.PENDING,
                                        managerComment: req.managerComment || '',
                                        statusAdmin: req.adminActionAmount > 0 ? ItemStatus.APPROVED : ItemStatus.PENDING,
                                        adminComment: req.adminComment || '',
                                        updatedAt: req.createdAt
                                      })}
                                      className="px-2 py-0.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-lg text-[10px] transition-all flex items-center gap-1 cursor-pointer border border-slate-200/80 shrink-0"
                                      title="Lihat Riwayat Approval & Revisi Pengajuan"
                                    >
                                      <History className="w-3 h-3 text-indigo-600" />
                                      <span>Riwayat</span>
                                    </button>
                                  )}
                                </div>

                                <div className="flex items-center gap-1.5">
                                  {/* USER ACTIONS */}
                                  {activeRole === Role.USER && (
                                    <>
                                      {([RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN].includes(req.status) || (req.status === RequestStatus.PENDING_APPROVAL && (req.id.startsWith('OPT-') || req.keterangan.startsWith('[DANA TALANGAN]')))) && (
                                        <button
                                          onClick={() => {
                                            setSelectedRequest(req);
                                            setActiveView('report-usage');
                                          }}
                                          className={`px-3 py-1.5 font-bold rounded-xl transition-all cursor-pointer ${
                                            hasRejectedItems
                                              ? 'bg-rose-600 hover:bg-rose-700 text-white shadow-sm shadow-rose-200'
                                              : 'bg-indigo-50 hover:bg-indigo-100 text-indigo-600'
                                          }`}
                                        >
                                          {hasRejectedItems
                                            ? 'Perbaiki Laporan'
                                            : [RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN].includes(req.status)
                                              ? 'Lihat Laporan (Dalam Review)'
                                              : 'Laporkan Penggunaan'
                                          }
                                        </button>
                                      )}

                                      {req.status === RequestStatus.PENDING_TALANGAN_TRANSFER && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setExpandedReportReqIds(prev => ({
                                              ...prev,
                                              [req.id]: !prev[req.id]
                                            }));
                                          }}
                                          className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-600 font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer"
                                        >
                                          <ClipboardList className="w-3.5 h-3.5 text-indigo-500" />
                                          <span>{expandedReportReqIds[req.id] ? 'Sembunyikan Item Laporan' : 'Lihat Item Laporan'}</span>
                                        </button>
                                      )}

                                      {req.status === RequestStatus.CLOSED && (
                                        <button
                                          onClick={() => {
                                            setSelectedRequest(req);
                                            setActiveView('report-usage');
                                          }}
                                          className="px-3 py-1.5 border border-slate-150 hover:bg-slate-50 text-slate-600 font-bold rounded-xl transition-all"
                                        >
                                          Lihat Rincian Laporan
                                        </button>
                                      )}

                                      {req.status === RequestStatus.REJECTED && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setEditingRequest(req);
                                            setActiveView('new-request');
                                          }}
                                          className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer shadow-xs shadow-amber-100"
                                        >
                                          <Edit2 className="w-3.5 h-3.5" />
                                          <span>Revisi</span>
                                        </button>
                                      )}

                                      {canUserCancelRequest(req, itemReviewHistories, usageItems) && (
                                        <button
                                          type="button"
                                          onClick={() => setCancelConfirmReq(req)}
                                          className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer border border-rose-200/60"
                                        >
                                          <XCircle className="w-3.5 h-3.5" />
                                          <span>Batalkan</span>
                                        </button>
                                      )}
                                    </>
                                  )}

                                  {/* MANAGER ACTIONS */}
                                  {activeRole === Role.MANAGER && (
                                    <>
                                      {dashboardTab !== 'SUBMISSION' &&
                                        req.status === RequestStatus.PENDING_APPROVAL &&
                                        !hasActualFinanceTransfer(req, itemReviewHistories) && (
                                        <div className="flex gap-1.5 flex-wrap">
                                          {(req.id.startsWith('OPT-') || req.keterangan.startsWith('[DANA TALANGAN]')) ? (
                                            <button
                                              onClick={() => setReviewReportReq(req)}
                                              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl transition-all shadow-sm cursor-pointer"
                                            >
                                              Tinjau Item Talangan
                                            </button>
                                          ) : (
                                            <button
                                              onClick={() => setReviewBudgetReq(req)}
                                              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl transition-all shadow-sm cursor-pointer"
                                            >
                                              Tinjau Anggaran
                                            </button>
                                          )}
                                        </div>
                                      )}

                                      {([RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN, RequestStatus.REPORTING, RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.PENDING_TALANGAN_TRANSFER].includes(req.status) || (req.status === RequestStatus.PENDING_APPROVAL && (req.id.startsWith('OPT-') || req.keterangan.startsWith('[DANA TALANGAN]') || req.category === 'TALANGAN'))) && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setSelectedRequest(req);
                                            setActiveView('report-usage');
                                          }}
                                          className={`px-3 py-1.5 font-bold rounded-xl transition-all cursor-pointer shadow-sm ${
                                            hasRejectedItems
                                              ? 'bg-rose-600 hover:bg-rose-700 text-white shadow-rose-200'
                                              : 'bg-indigo-600 hover:bg-indigo-700 text-white'
                                          }`}
                                        >
                                          {hasRejectedItems
                                            ? 'Perbaiki Laporan'
                                             : 'Lihat Laporan'}
                                        </button>
                                      )}

                                      {req.status === RequestStatus.PENDING_TALANGAN_TRANSFER && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setExpandedReportReqIds(prev => ({
                                              ...prev,
                                              [req.id]: !prev[req.id]
                                            }));
                                          }}
                                          className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-600 font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer"
                                        >
                                          <ClipboardList className="w-3.5 h-3.5 text-indigo-500" />
                                          <span>{expandedReportReqIds[req.id] ? 'Sembunyikan Item Laporan' : 'Lihat Item Laporan'}</span>
                                        </button>
                                      )}

                                      {req.status === RequestStatus.CLOSED && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setSelectedRequest(req);
                                            setActiveView('report-usage');
                                          }}
                                          className="px-3 py-1.5 border border-slate-150 hover:bg-slate-50 text-slate-600 font-bold rounded-xl transition-all cursor-pointer"
                                        >
                                          Rincian Laporan
                                        </button>
                                      )}

                                      {req.status === RequestStatus.REJECTED && (dashboardTab === 'SUBMISSION' || req.userEmail.toLowerCase() === (userProfile?.email || '').toLowerCase()) && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setEditingRequest(req);
                                            setActiveView('new-request');
                                          }}
                                          className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer shadow-xs shadow-amber-100"
                                        >
                                          <Edit2 className="w-3.5 h-3.5" />
                                          <span>Revisi</span>
                                        </button>
                                      )}

                                      {(dashboardTab === 'SUBMISSION' || req.userEmail.toLowerCase() === (userProfile?.email || '').toLowerCase()) && canUserCancelRequest(req, itemReviewHistories, usageItems) && (
                                        <button
                                          type="button"
                                          onClick={() => setCancelConfirmReq(req)}
                                          className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer border border-rose-200/60"
                                        >
                                          <XCircle className="w-3.5 h-3.5" />
                                          <span>Batalkan</span>
                                        </button>
                                      )}
                                    </>
                                  )}

                                  {/* DIREKTUR ACTIONS */}
                                  {activeRole === Role.DIREKTUR && (
                                    <>
                                      {/* Approval functionality only enabled under DIREKTUR_APPROVAL card */}
                                      {statusFilter === 'DIREKTUR_APPROVAL' &&
                                        !hasActualFinanceTransfer(req, itemReviewHistories) && (
                                        <div className="flex gap-1.5 flex-wrap">
                                          {(req.id.startsWith('OPT-') || req.keterangan.startsWith('[DANA TALANGAN]')) ? (
                                            <button
                                              onClick={() => setReviewReportReq(req)}
                                              className="px-3 py-1.5 bg-purple-700 hover:bg-purple-800 text-white font-bold rounded-xl transition-all shadow-sm cursor-pointer"
                                            >
                                              Tinjau Item Talangan
                                            </button>
                                          ) : (
                                            <button
                                              onClick={() => setReviewBudgetReq(req)}
                                              className="px-3 py-1.5 bg-purple-700 hover:bg-purple-800 text-white font-bold rounded-xl transition-all shadow-sm cursor-pointer"
                                            >
                                              Tinjau Anggaran
                                            </button>
                                          )}
                                        </div>
                                      )}

                                      {/* Reconciliation functionality only enabled under DIREKTUR_RECONCILIATION card */}
                                      {statusFilter === 'DIREKTUR_RECONCILIATION' && (
                                        <button
                                          type="button"
                                          onClick={() => setReviewReportReq(req)}
                                          className="px-3 py-1.5 bg-purple-700 hover:bg-purple-800 text-white font-bold rounded-xl transition-all shadow-sm cursor-pointer"
                                        >
                                          {(req.id.startsWith('OPT-') || req.keterangan.startsWith('[DANA TALANGAN]')) ? 'Tinjau Item Talangan' : 'Tinjau Laporan Nota'}
                                        </button>
                                      )}

                                      {/* View Only mode for Ringkasan Eksekutif Direktur cards and all other filters */}
                                      {statusFilter !== 'DIREKTUR_APPROVAL' && statusFilter !== 'DIREKTUR_RECONCILIATION' && (
                                        <>
                                          {/* Do not show Rincian Laporan for OP prefix pending transfer OR status TRANSFERRED (Dana Ditransfer Finance) */}
                                          {!((statusFilter === 'APPROVED' || req.status === RequestStatus.APPROVED || req.status === RequestStatus.PARTIALLY_APPROVED) && req.id.startsWith('OP') && !req.id.startsWith('OPT-')) &&
                                           req.status !== RequestStatus.TRANSFERRED &&
                                           statusFilter !== 'TRANSFERRED' && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setSelectedRequest(req);
                                                setActiveView('report-usage');
                                              }}
                                              className="px-3 py-1.5 border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 font-bold rounded-xl transition-all cursor-pointer flex items-center gap-1.5 text-xs shadow-xs"
                                            >
                                              <Eye className="w-3.5 h-3.5 text-slate-500" />
                                              <span>Rincian Laporan</span>
                                            </button>
                                          )}
                                        </>
                                      )}
                                    </>
                                  )}

                                  {/* FINANCE ACTIONS */}
                                  {activeRole === Role.FINANCE && (
                                    <>
                                      {dashboardTab === 'SUBMISSION' ? (
                                        <>
                                          {([RequestStatus.TRANSFERRED, RequestStatus.TRANSFER_BERTAHAP, RequestStatus.REPORTING, RequestStatus.REVIEW_MANAGER, RequestStatus.REVIEW_ADMIN].includes(req.status)) && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setSelectedRequest(req);
                                                setActiveView('report-usage');
                                              }}
                                              className={`px-3 py-1.5 font-bold rounded-xl transition-all cursor-pointer shadow-sm ${
                                                hasRejectedItems
                                                  ? 'bg-rose-600 hover:bg-rose-700 text-white shadow-rose-200'
                                                  : 'bg-indigo-600 hover:bg-indigo-700 text-white'
                                              }`}
                                            >
                                              {hasRejectedItems ? 'Perbaiki Laporan' : 'Lihat Laporan'}
                                            </button>
                                          )}

                                          {(req.status === RequestStatus.PENDING_TALANGAN_TRANSFER || isReqTalangan) && reqItems.length > 0 && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setExpandedReportReqIds(prev => ({
                                                  ...prev,
                                                  [req.id]: !prev[req.id]
                                                }));
                                              }}
                                              className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-600 font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer"
                                            >
                                              <ClipboardList className="w-3.5 h-3.5 text-indigo-500" />
                                              <span>{expandedReportReqIds[req.id] ? 'Sembunyikan Item Laporan' : 'Lihat Item Laporan'}</span>
                                            </button>
                                          )}

                                          {req.status === RequestStatus.CLOSED && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setSelectedRequest(req);
                                                setActiveView('report-usage');
                                              }}
                                              className="px-3 py-1.5 border border-slate-150 hover:bg-slate-50 text-slate-600 font-bold rounded-xl transition-all cursor-pointer"
                                            >
                                              Rincian Laporan
                                            </button>
                                          )}

                                          {req.status === RequestStatus.REJECTED && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setEditingRequest(req);
                                                setActiveView('new-request');
                                              }}
                                              className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer shadow-xs shadow-amber-100"
                                            >
                                              <Edit2 className="w-3.5 h-3.5" />
                                              <span>Revisi</span>
                                            </button>
                                          )}

                                          {canUserCancelRequest(req, itemReviewHistories, usageItems) && (
                                            <button
                                              type="button"
                                              onClick={() => setCancelConfirmReq(req)}
                                              className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer border border-rose-200/60"
                                            >
                                              <XCircle className="w-3.5 h-3.5" />
                                              <span>Batalkan</span>
                                            </button>
                                          )}
                                        </>
                                      ) : (
                                        <>
                                          {(req.status === RequestStatus.APPROVED || 
                                             req.status === RequestStatus.PARTIALLY_APPROVED) && (
                                            isOpBiasaRequest(req) && !isFinanceApprovedOpRequest(req, reqHistories) ? (
                                              <button
                                                type="button"
                                                onClick={() => setReviewBudgetReq(req)}
                                                className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl transition-all shadow-sm cursor-pointer"
                                              >
                                                Tinjau Anggaran (Finance)
                                              </button>
                                            ) : (
                                              <div className="flex flex-col items-end gap-1.5">
                                                {reqItems.length > 0 && (
                                                  <button
                                                    type="button"
                                                    onClick={() => {
                                                      setIsReviewOnlyModal(true);
                                                      setReviewReportReq(req);
                                                    }}
                                                    className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold rounded-xl transition-all border border-indigo-200/80 flex items-center gap-1.5 cursor-pointer text-xs shadow-xs"
                                                  >
                                                    <ClipboardList className="w-3.5 h-3.5 text-indigo-600" />
                                                    <span>Tinjau Item Laporan</span>
                                                  </button>
                                                )}
                                                <button
                                                  type="button"
                                                  onClick={() => setTransferReq(req)}
                                                  className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl transition-all shadow-sm cursor-pointer"
                                                >
                                                  Proses Transfer
                                                </button>
                                              </div>
                                            )
                                          )}

                                          {(req.status === RequestStatus.PENDING_TALANGAN_TRANSFER || req.status === RequestStatus.PENDING_PENGAJUAN_TRANSFER || req.status === RequestStatus.TRANSFER_BERTAHAP || (isOpBiasaRequest(req) && req.status !== RequestStatus.CLOSED && req.status !== RequestStatus.APPROVED && req.status !== RequestStatus.PARTIALLY_APPROVED && req.status !== RequestStatus.PENDING_APPROVAL && req.status !== RequestStatus.REJECTED && req.status !== RequestStatus.CANCELLED && getTransferBertahap(req, reqHistories, reqItems))) && (
                                            <div className="flex flex-col items-end gap-1.5">
                                              {reqItems.length > 0 && (
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    setIsReviewOnlyModal(true);
                                                    setReviewReportReq(req);
                                                  }}
                                                  className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold rounded-xl transition-all border border-indigo-200/80 flex items-center gap-1.5 cursor-pointer text-xs shadow-xs"
                                                >
                                                  <ClipboardList className="w-3.5 h-3.5 text-indigo-600" />
                                                  <span>Tinjau Item Laporan</span>
                                                </button>
                                              )}
                                              <button
                                                type="button"
                                                onClick={() => setTransferReq(req)}
                                                className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl transition-all shadow-sm cursor-pointer"
                                              >
                                                Proses Transfer
                                              </button>
                                            </div>
                                          )}

                                          {(req.status === RequestStatus.REVIEW_ADMIN || (req.status === RequestStatus.REPORTING && reqItems.length > 0 && reqItems.every(i => i.statusManager === ItemStatus.APPROVED) && !reqItems.some(i => i.statusAdmin === ItemStatus.REJECTED) && reqItems.some(i => i.statusAdmin === ItemStatus.PENDING))) && (
                                            <button
                                              onClick={() => setReviewReportReq(req)}
                                              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl transition-all shadow-sm cursor-pointer"
                                            >
                                              {(req.id.startsWith('OPT-') || req.keterangan.startsWith('[DANA TALANGAN]')) ? 'Review Item Talangan' : 'Tinjau Item Laporan'}
                                            </button>
                                          )}

                                          {req.status === RequestStatus.CLOSED && (
                                            <button
                                              onClick={() => {
                                                setSelectedRequest(req);
                                                setActiveView('report-usage');
                                              }}
                                              className="px-3 py-1.5 border border-slate-150 hover:bg-slate-50 text-slate-600 font-bold rounded-xl transition-all cursor-pointer"
                                            >
                                              Rincian Laporan
                                            </button>
                                          )}

                                          {req.status === RequestStatus.REJECTED && (dashboardTab === 'SUBMISSION' || req.userEmail.toLowerCase() === (userProfile?.email || '').toLowerCase()) && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setEditingRequest(req);
                                                setActiveView('new-request');
                                              }}
                                              className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer shadow-xs shadow-amber-100"
                                            >
                                              <Edit2 className="w-3.5 h-3.5" />
                                              <span>Revisi</span>
                                            </button>
                                          )}

                                          {(dashboardTab === 'SUBMISSION' || req.userEmail.toLowerCase() === (userProfile?.email || '').toLowerCase()) && canUserCancelRequest(req, itemReviewHistories, usageItems) && (
                                            <button
                                              type="button"
                                              onClick={() => setCancelConfirmReq(req)}
                                              className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 font-bold rounded-xl transition-all flex items-center gap-1.5 cursor-pointer border border-rose-200/60"
                                            >
                                              <XCircle className="w-3.5 h-3.5" />
                                              <span>Batalkan</span>
                                            </button>
                                          )}
                                        </>
                                      )}
                                    </>
                                  )}

                                  {/* ADMINISTRATOR ACTIONS */}
                                  {activeRole === Role.ADMINISTRATOR && (
                                    <button
                                      onClick={() => {
                                        setSelectedRequest(req);
                                        setActiveView('report-usage');
                                      }}
                                      className="px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold rounded-xl transition-all border border-blue-200/60 flex items-center gap-1.5 cursor-pointer"
                                    >
                                      <Eye className="w-3.5 h-3.5 text-blue-600" />
                                      <span>Lihat Rincian</span>
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          );
                        })}

                        {/* Progressive Load More Bar for non-CLOSED lists */}
                        {!isClosedListPaginated && remainingActiveRequestsCount > 0 && (
                          <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2.5 text-[11px] text-slate-600 mt-3">
                            <span>
                              Menampilkan <strong className="text-slate-800">{displayedRequests.length}</strong> dari{' '}
                              <strong className="text-indigo-700">{sortedRequests.length.toLocaleString('id-ID')}</strong> UID
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setActiveListLimit(prev => prev + 25)}
                                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-[10px] transition-colors cursor-pointer shadow-xs"
                              >
                                Tampilkan {Math.min(25, remainingActiveRequestsCount)} Lainnya (sisa {remainingActiveRequestsCount})
                              </button>
                              {remainingActiveRequestsCount > 25 && (
                                <button
                                  type="button"
                                  onClick={() => setActiveListLimit(sortedRequests.length)}
                                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 font-bold text-[10px] transition-colors cursor-pointer"
                                >
                                  Semua
                                </button>
                              )}
                            </div>
                          </div>
                        )}

                        {/* Bottom Pagination Bar for UID CLOSED */}
                        {isClosedListPaginated && totalClosedPages > 1 && (
                          <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2.5 text-[11px] text-slate-600 mt-3">
                            <span>
                              Halaman <strong className="text-slate-800">{safeClosedPage}</strong> dari{' '}
                              <strong className="text-indigo-700">{totalClosedPages}</strong> ({totalClosedCount.toLocaleString('id-ID')} UID)
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={safeClosedPage <= 1}
                                onClick={() => {
                                  setClosedPage(p => Math.max(1, p - 1));
                                  closedListTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                                }}
                                className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed font-bold text-[10px] flex items-center gap-1 cursor-pointer"
                              >
                                <ChevronLeft className="w-3.5 h-3.5" />
                                <span>Sebelumnya</span>
                              </button>
                              <button
                                type="button"
                                disabled={safeClosedPage >= totalClosedPages}
                                onClick={() => {
                                  setClosedPage(p => Math.min(totalClosedPages, p + 1));
                                  closedListTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                                }}
                                className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed font-bold text-[10px] flex items-center gap-1 cursor-pointer"
                              >
                                <span>Berikutnya</span>
                                <ChevronRight className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* View-Only Archived Financial UIDs Section */}
                    {!isFinanceActiveOnlyList && showArchivedInList && (
                      <div className="mt-4 pt-4 border-t-2 border-dashed border-amber-200 space-y-3">
                        <div className="flex items-center justify-between gap-2 flex-wrap bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-2.5">
                          <div className="flex items-center gap-2 min-w-0">
                            <Archive className="w-4 h-4 text-amber-600 shrink-0" />
                            <div>
                              <h4 className="text-xs font-extrabold text-amber-950 uppercase tracking-wide">
                                Data Arsip Finansial (View Only)
                              </h4>
                              <p className="text-[10px] text-amber-800">
                                {isSearchingArchiveList
                                  ? 'Mencari UID di file arsip...'
                                  : `Menampilkan ${archivedRequestsResult.length} UID arsip (CLOSED / CANCELLED >60 hari) sesuai hak akses Anda.`}
                              </p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleSearchArchiveList(searchQuery)}
                            disabled={isSearchingArchiveList}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white hover:bg-amber-100 border border-amber-300 text-amber-900 text-[10px] font-bold cursor-pointer disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3 h-3 ${isSearchingArchiveList ? 'animate-spin' : ''}`} />
                            <span>Refresh Arsip</span>
                          </button>
                        </div>

                        {archiveListError && (
                          <div className="rounded-xl bg-rose-50 border border-rose-200 p-3 text-xs text-rose-800 font-medium">
                            {archiveListError}
                          </div>
                        )}

                        {isSearchingArchiveList ? (
                          <div className="bg-white border border-amber-200 rounded-2xl py-8 text-center space-y-2">
                            <Loader2 className="w-6 h-6 text-amber-600 animate-spin mx-auto" />
                            <p className="text-xs text-slate-600 font-semibold">Membaca Spreadsheet Arsip...</p>
                          </div>
                        ) : archiveListSearchedOnce && archivedRequestsResult.length === 0 ? (
                          <div className="bg-slate-50 border border-slate-200 rounded-2xl py-8 px-4 text-center text-xs text-slate-500">
                            Tidak ditemukan UID arsip yang cocok dengan kata kunci <span className="font-bold text-slate-700">{searchQuery.trim() || '(semua)'}</span>.
                          </div>
                        ) : (
                          <div className="space-y-2.5">
                            {archivedRequestsResult.map((archReq) => {
                              const requesterProfile = profilesByEmailMap.get((archReq.userEmail || '').toLowerCase());
                              const requesterName = requesterProfile?.nama || requesterProfile?.userId || archReq.userEmail;
                              const isLoadingThis = isLoadingArchivedDetailUid === archReq.id;

                              return (
                                <div
                                  key={`${archReq.archiveSpreadsheetId || 'arch'}-${archReq.id}`}
                                  className="bg-amber-50/30 border border-amber-200 border-l-4 border-l-amber-500 rounded-2xl p-4 shadow-2xs space-y-2.5"
                                >
                                  <div className="flex items-center justify-between gap-2 flex-wrap">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span className="text-[9px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300 px-1.5 py-0.5 rounded uppercase inline-flex items-center gap-1">
                                        <Archive className="w-2.5 h-2.5" />
                                        ARSIP (VIEW ONLY)
                                      </span>
                                      <span className="text-[10px] font-mono font-bold text-slate-700">{archReq.id}</span>
                                    </div>
                                    <span className={`text-[9px] font-mono font-bold px-2 py-0.5 rounded border ${
                                      archReq.status === RequestStatus.CANCELLED
                                        ? 'bg-rose-50 text-rose-700 border-rose-200'
                                        : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    }`}>
                                      {archReq.status}
                                    </span>
                                  </div>

                                  <div className="space-y-1">
                                    <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
                                      <span className="font-bold text-slate-800">{requesterName}</span>
                                      <span className="text-[10px] font-mono text-slate-500">
                                        {archReq.tanggalPemakaian || archReq.createdAt || '-'}
                                      </span>
                                    </div>
                                    <p className="text-[11px] font-semibold text-indigo-700 font-mono">
                                      Site: {archReq.siteId || '-'}
                                    </p>
                                    <p className="text-xs text-slate-700 leading-relaxed line-clamp-2">
                                      {archReq.keterangan || '-'}
                                    </p>
                                  </div>

                                  <div className="grid grid-cols-2 gap-2 bg-white border border-amber-100 rounded-xl p-2.5 text-[11px]">
                                    <div>
                                      <span className="text-[9px] font-bold text-slate-400 uppercase block">Pengajuan</span>
                                      <span className="font-mono font-bold text-slate-800">{formatIDR(archReq.jumlahPengajuan || 0)}</span>
                                    </div>
                                    <div>
                                      <span className="text-[9px] font-bold text-slate-400 uppercase block">Ditransfer Finance</span>
                                      <span className="font-mono font-bold text-emerald-700">{formatIDR(archReq.adminActionAmount || 0)}</span>
                                    </div>
                                  </div>

                                  <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
                                    <span className="text-[10px] font-mono text-amber-800 truncate max-w-[240px]" title={archReq.archiveFileName}>
                                      {archReq.archiveFileName || 'Spreadsheet Arsip'}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => handleOpenArchivedRequestDetail(archReq)}
                                      disabled={isLoadingThis}
                                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold transition-all cursor-pointer disabled:opacity-60"
                                    >
                                      {isLoadingThis ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <Eye className="w-3.5 h-3.5 text-amber-300" />
                                      )}
                                      <span>{isLoadingThis ? 'Memuat Detail...' : 'Lihat Detail & Nota (Arsip)'}</span>
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </main>

      {/* Document/Photo Preview Popup Modal */}
      {previewDocument && createPortal(
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-[100000] flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white w-full max-w-2xl rounded-3xl shadow-2xl p-5 space-y-4 animate-scale-up relative border border-slate-100 flex flex-col max-h-[90vh] my-auto">
            {/* Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-xs font-bold text-slate-400 uppercase tracking-widest">PREVIEW DOKUMEN / FOTO</h3>
                <h4 className="text-sm font-bold text-slate-800 mt-0.5">{previewDocument.title}</h4>
              </div>
              <button
                type="button"
                onClick={() => setPreviewDocument(null)}
                className="w-8 h-8 rounded-xl hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center transition-all cursor-pointer border border-slate-100"
              >
                <span className="text-base font-bold">✕</span>
              </button>
            </div>

            {/* Document/Image display area */}
            <div className="flex-1 bg-slate-50 rounded-2xl border border-slate-200 overflow-hidden flex flex-col items-center justify-center min-h-[350px] relative p-1.5">
              <Suspense
                fallback={
                  <div className="p-8 text-xs text-slate-400 animate-pulse">
                    Memuat pratinjau gambar...
                  </div>
                }
              >
                {previewDocument.fileId ? (
                  <ZoomableImage
                    src={`https://drive.google.com/thumbnail?sz=w1000&id=${previewDocument.fileId}`}
                    alt="Pratinjau Dokumen"
                    maxHeightClass="max-h-[50vh]"
                    onError={(e) => {
                      e.currentTarget.style.display = 'none';
                      const fallback = document.getElementById('app-preview-fallback');
                      if (fallback) fallback.classList.remove('hidden');
                    }}
                  />
                ) : previewDocument.url ? (
                  <ZoomableImage
                    src={previewDocument.url}
                    alt="Pratinjau Dokumen"
                    maxHeightClass="max-h-[50vh]"
                    onError={(e) => {
                      e.currentTarget.style.display = 'none';
                      const fallback = document.getElementById('app-preview-fallback');
                      if (fallback) fallback.classList.remove('hidden');
                    }}
                  />
                ) : null}
              </Suspense>

              {/* Fallback block */}
              <div
                id="app-preview-fallback"
                className={`flex flex-col items-center justify-center text-center p-6 text-slate-500 space-y-3 ${previewDocument.fileId || previewDocument.url ? 'hidden absolute inset-0 bg-slate-50 flex' : ''}`}
              >
                <Paperclip className="w-12 h-12 text-slate-300" />
                <p className="text-xs font-bold text-slate-700">Dokumen Lampiran Terbuka</p>
                <p className="text-[10px] text-slate-400 max-w-[280px]">Pratinjau langsung tidak dapat ditampilkan (kemungkinan format non-gambar seperti PDF, atau adanya batasan hak akses berkas). Silakan buka tautan dokumen asli di bawah ini.</p>
              </div>
            </div>

            {/* Footer */}
            <div className="pt-3 border-t border-slate-100 flex gap-3">
              <button
                type="button"
                onClick={() => setPreviewDocument(null)}
                className="flex-1 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold rounded-xl text-xs transition-all cursor-pointer text-center"
              >
                Tutup Preview
              </button>
              {previewDocument.url && (
                <a
                  href={previewDocument.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1.5 transition-all shadow-md shadow-indigo-100 text-center"
                >
                  <ExternalLink className="w-4 h-4" />
                  <span>Buka Dokumen Asli</span>
                </a>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
      {/* Modal BbmRefillModal */}
      {isBbmModalOpen && userProfile && (
        <Suspense fallback={null}>
          <BbmRefillModal
            userEmail={userProfile.email}
            managerEmail={userProfile.managerEmail}
            defaultSiteId={userProfile.divisi || 'DUREN-SAWIT'}
            sites={sites}
            userProfile={userProfile}
            onSubmit={handleBbmRefillSubmit}
            onClose={() => setIsBbmModalOpen(false)}
            requests={requests}
          />
        </Suspense>
      )}

      {/* Modal BbmListModal */}
      {isBbmListModalOpen && (
        <Suspense fallback={null}>
          <BbmListModal
            isOpen={isBbmListModalOpen}
            onClose={() => setIsBbmListModalOpen(false)}
            requests={requests}
            usageItems={usageItems}
            profiles={profiles}
            activities={activities}
            role={activeRole}
            userEmail={userProfile?.email}
            userProfile={userProfile}
            onSubmitTransferBbmDS={handleTransferBbmDSSubmit}
            onUpdateActivity={handleUpdateActivity}
            onOpenBbmRefillModal={(() => {
              const activeEmail = (userProfile?.email || '').trim().toLowerCase();
              const activeUid = (userProfile?.userId || '').trim().toLowerCase();
              const matchedProfile = profiles.find(p => 
                (activeEmail && p.email && p.email.trim().toLowerCase() === activeEmail) ||
                (activeUid && p.userId && p.userId.trim().toLowerCase() === activeUid)
              ) || userProfile;

              const isPrivileged = [
                Role.MANAGER, Role.FINANCE, Role.DIREKTUR, Role.ADMINISTRATOR
              ].includes(activeRole) || [
                Role.MANAGER, Role.FINANCE, Role.DIREKTUR, Role.ADMINISTRATOR
              ].includes(matchedProfile?.role as Role);

              const rawAkses = matchedProfile?.aksesBBM !== undefined ? matchedProfile.aksesBBM : userProfile?.aksesBBM;
              const bbmStr = String(rawAkses ?? '').trim().toUpperCase();
              const hasAccess = isPrivileged || rawAkses === true || [
                'TRUE', 'YA', '1', 'BENAR', 'YES', 'Y', 'AKTIF', 'ACTIVE', 'CENTANG', 'V', '✓'
              ].includes(bbmStr);

              return hasAccess ? () => setIsBbmModalOpen(true) : undefined;
            })()}
            onPreviewDocument={(rawUrl) => {
              const match = rawUrl.match(/\/d\/([a-zA-Z0-9_-]+)/) || rawUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
              if (match && match[1]) {
                setPreviewDocument({ url: rawUrl, fileId: match[1], title: 'Nota Pengisian BBM Duren Sawit' });
              } else {
                setPreviewDocument({ url: rawUrl, title: 'Nota Pengisian BBM Duren Sawit' });
              }
            }}
          />
        </Suspense>
      )}

      {/* Modal Analisis Pemakaian BBM Kendaraan & Backup Genset (Administrator, Direktur, Finance, Manager) */}
      {(activeRole === Role.ADMINISTRATOR ||
        activeRole === Role.DIREKTUR ||
        activeRole === Role.FINANCE ||
        activeRole === Role.MANAGER) && isVehicleFuelAnalysisModalOpen && (
        <Suspense fallback={null}>
          <AdminVehicleFuelAnalysisModal
            isOpen={isVehicleFuelAnalysisModalOpen}
            onClose={handleCloseVehicleFuelAnalysis}
            requests={requests}
            usageItems={usageItems}
            activities={activities}
            profiles={profiles}
            spreadsheetId={spreadsheetId}
            onSyncDatabase={handleSyncFuelAnalysisDatabase}
            onPreviewDocument={handlePreviewVehicleFuelDoc}
          />
        </Suspense>
      )}

      {/* Modal Verifikasi Pengisian BBM & Backup Genset (Khusus Role Administrator) */}
      {activeRole === Role.ADMINISTRATOR && isBackupVerificationModalOpen && (
        <Suspense fallback={null}>
          <AdminBackupVerificationModal
            isOpen={isBackupVerificationModalOpen}
            onClose={handleCloseBackupVerification}
            initialTab={backupVerificationInitialTab}
            activities={activities}
            profiles={profiles}
            requests={requests}
            usageItems={usageItems}
            syncedBbmItems={adminSyncedBbmItems}
            onBbmItemsSynced={setAdminSyncedBbmItems}
            spreadsheetId={spreadsheetId}
            googleToken={token || ''}
            onVerifyActivity={handleVerifyBackupActivity}
            onUpdateBbmVerified={handleUpdateBbmVerified}
            onRefresh={handleRefreshBackupActivities}
            onPreviewDocument={handlePreviewVehicleFuelDoc}
          />
        </Suspense>
      )}

      {/* Modal Percobaan Cek Nota Non-BBM AI (Eksklusif Role Administrator) */}
      {activeRole === Role.ADMINISTRATOR && isNonBbmVerificationModalOpen && (
        <Suspense fallback={null}>
          <AdminNonBbmVerificationModal
            isOpen={isNonBbmVerificationModalOpen}
            onClose={handleCloseNonBbmVerification}
            profiles={profiles}
            requests={requests}
            usageItems={usageItems}
            spreadsheetId={spreadsheetId}
            googleToken={token || ''}
            onUpdateNonBbmVerified={handleUpdateNonBbmVerified}
            onPreviewDocument={handlePreviewVehicleFuelDoc}
          />
        </Suspense>
      )}

      {/* Modal Laporan Keuangan Finance */}
      {isFinancialReportsModalOpen && (
        <Suspense fallback={null}>
          <FinancialReportsModal
            isOpen={isFinancialReportsModalOpen}
            onClose={() => setIsFinancialReportsModalOpen(false)}
            requests={requests}
            usageItems={usageItems}
            profiles={profiles}
            role={activeRole}
            spreadsheetId={spreadsheetId}
            archiveSummary={archiveSummary}
          />
        </Suspense>
      )}

      {/* Modal Pratinjau Dashboard User Administrator */}
      {isUserDashboardPreviewModalOpen && (
        <Suspense fallback={null}>
          <UserDashboardPreviewModal
            isOpen={isUserDashboardPreviewModalOpen}
            onClose={() => setIsUserDashboardPreviewModalOpen(false)}
            profiles={profiles}
            requests={requests}
            usageItems={usageItems}
            activities={activities}
            histories={itemReviewHistories}
            sites={sites}
            googleToken={token || ''}
          />
        </Suspense>
      )}

      {/* Modal Popup Preview Logo DIOMS */}
      {isDiomsLogoModalOpen && (
        <div 
          className="fixed inset-0 z-50 bg-slate-900/15 backdrop-blur-[2px] flex items-center justify-center p-4 overflow-y-auto animate-in fade-in duration-200"
          onClick={() => setIsDiomsLogoModalOpen(false)}
        >
          <div 
            className="relative bg-white rounded-2xl p-4 md:p-6 max-w-3xl w-full max-h-[90vh] flex flex-col items-center justify-center shadow-2xl overflow-hidden my-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setIsDiomsLogoModalOpen(false)}
              className="absolute top-3 right-3 w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center transition-colors font-bold z-10 shadow-sm"
              title="Tutup"
            >
              <X className="w-4 h-4" />
            </button>
            <div className="w-full flex flex-col items-center justify-center p-2">
              <img
                src="/DIOMS-1.png"
                alt="DIOMS Logo"
                className="max-h-[75vh] w-auto max-w-full object-contain rounded-xl"
                referrerPolicy="no-referrer"
              />
            </div>
          </div>
        </div>
      )}

      {/* Root Action Modals */}
      {reviewBudgetReq && (
        <Suspense fallback={null}>
          <ReviewBudgetModal
            request={reviewBudgetReq}
            requesterName={profiles.find(p => p.email.toLowerCase() === reviewBudgetReq.userEmail.toLowerCase())?.nama || reviewBudgetReq.userEmail}
            profiles={profiles}
            sites={sites}
            histories={itemReviewHistories}
            allRequests={requests}
            usageItems={usageItems}
            role={activeRole}
            onApprove={handleReviewBudget}
            onReject={handleRejectBudget}
            onClose={() => setReviewBudgetReq(null)}
          />
        </Suspense>
      )}

      {requestHistoryModalItem && (
        <Suspense fallback={null}>
          <ItemHistoryModal
            item={requestHistoryModalItem}
            histories={itemReviewHistories}
            googleToken={token || ''}
            spreadsheetId={SPREADSHEET_ID}
            onClose={() => setRequestHistoryModalItem(null)}
            onPreviewDocument={setPreviewDocument}
          />
        </Suspense>
      )}

      {reviewReportReq && (
        <Suspense fallback={null}>
          <ReviewReportModal
            request={reviewReportReq}
            requesterName={profiles.find(p => p.email.toLowerCase() === reviewReportReq.userEmail.toLowerCase())?.nama || reviewReportReq.userEmail}
            items={usageItems}
            role={activeRole}
            onSubmitReview={handleReviewUsageItems}
            onClose={() => {
              setReviewReportReq(null);
              setIsReviewOnlyModal(false);
            }}
            onPreviewDocument={setPreviewDocument}
            activities={activities}
            profiles={profiles}
            requests={requests}
            histories={itemReviewHistories}
            isReviewOnly={isReviewOnlyModal}
          />
        </Suspense>
      )}

      {pendingSharedRecord && userProfile && (
        <Suspense
          fallback={
            <div
              data-finance-shared-receipt-modal="true"
              className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4"
            >
              <div className="bg-white rounded-2xl px-6 py-5 shadow-2xl border border-slate-200 flex items-center gap-3 text-slate-700 text-xs font-bold">
                <RefreshCw className="w-4 h-4 animate-spin text-indigo-600 shrink-0" />
                <span>Memuat Form Penerima Nota BRImo...</span>
              </div>
            </div>
          }
        >
          <FinanceSharedReceiptModal
            activeRole={activeRole}
            sharedRecord={pendingSharedRecord}
            requests={requests}
            histories={itemReviewHistories}
            usageItems={usageItems}
            profiles={profiles}
            userEmail={userProfile?.email}
            userProfile={userProfile}
            onSubmitTransferBbmDS={handleTransferBbmDSSubmit}
            onSwitchToFinanceRole={() => {
              setActiveRole(Role.FINANCE);
              setDashboardTab('APPROVAL');
              setStatusFilter('APPROVED');
              setActiveView('dashboard');
            }}
            onSelectCandidate={(candidateReq, file) => {
              setSharedFilePrefill({ file, recordId: pendingSharedRecord?.id });
              setTransferReq(candidateReq);
              setPendingSharedRecord(null);
            }}
            onSelectAdjustmentUser={(user, file) => {
              setSharedFilePrefill({ file, recordId: pendingSharedRecord?.id });
              setAdjustmentInitialUser(user);
              setActiveRole(Role.FINANCE);
              setActiveView('adjustment');
              setPendingSharedRecord(null);
            }}
            onClose={async () => {
              if (
                pendingSharedRecord?.id &&
                !pendingSharedRecord.id.startsWith('admin_preview_') &&
                !pendingSharedRecord.id.startsWith('fallback_share_')
              ) {
                await deleteSharedReceipt(pendingSharedRecord.id);
              }
              await clearAllSharedReceipts();
              setPendingSharedRecord(null);
            }}
          />
        </Suspense>
      )}

      {shareAccessDeniedModal?.open && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto animate-fade-in">
          <div className="bg-white rounded-2xl max-w-md w-full shadow-2xl border border-slate-200 overflow-hidden my-auto p-5 space-y-4">
            <div className="flex items-center gap-3 text-red-600">
              <div className="w-10 h-10 rounded-xl bg-red-50 border border-red-200 flex items-center justify-center shrink-0">
                <ShieldAlert className="w-5 h-5 text-red-600" />
              </div>
              <div>
                <h3 className="font-bold text-slate-900 text-sm">Akses Ditolak - Share Bukti Transfer</h3>
                <p className="text-[11px] text-slate-500">Khusus Pengguna dengan Role Finance</p>
              </div>
            </div>

            <div className="bg-slate-50 rounded-xl p-3 border border-slate-200 text-xs space-y-1.5">
              <div className="flex justify-between items-center text-slate-600">
                <span className="text-[11px] font-medium">User ID / Akun:</span>
                <span className="font-bold text-slate-800">{shareAccessDeniedModal.userName}</span>
              </div>
              <div className="flex justify-between items-center text-slate-600">
                <span className="text-[11px] font-medium">Role Akun Anda:</span>
                <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-bold text-[10px]">
                  {shareAccessDeniedModal.userRole}
                </span>
              </div>
            </div>

            <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-3 text-xs leading-relaxed space-y-1">
              <p className="font-semibold text-red-900">⚠️ Proses Share Dibatalkan</p>
              <p className="text-[11px] text-red-700">
                Bukti transfer yang dikirim via Share hanya dapat diproses oleh pengguna dengan <strong>Role Finance</strong>. Karena akun Anda (<strong>{shareAccessDeniedModal.userName}</strong>) tidak memiliki kewenangan Role Finance, pemrosesan resi ini dibatalkan secara otomatis.
              </p>
            </div>

            <button
              onClick={() => setShareAccessDeniedModal(null)}
              className="w-full py-2.5 px-4 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-xl text-xs transition-all cursor-pointer shadow-sm"
            >
              Mengerti &amp; Tutup
            </button>
          </div>
        </div>
      )}

      {transferReq && (
        <Suspense fallback={null}>
          <TransferModal
            request={transferReq}
            requesterName={profiles.find(p => p.email.toLowerCase() === transferReq.userEmail.toLowerCase())?.nama || transferReq.userEmail}
            profiles={profiles}
            onTransfer={handleAdminTransfer}
            onReject={handleRejectTransfer}
            histories={itemReviewHistories}
            usageItems={usageItems}
            allRequests={requests}
            onPreviewDocument={setPreviewDocument}
            onClose={async () => {
              setTransferReq(null);
              if (sharedFilePrefill?.recordId) {
                const rec = await getLatestSharedReceipt();
                if (rec) {
                  setPendingSharedRecord(rec);
                }
                setSharedFilePrefill(null);
              }
            }}
            googleToken={token!}
            driveFolderId={driveFolderId}
            onAuthError={handleGoogleAuthError}
            approvedUsageAmount={
              usageItems
                .filter(item => item.requestId === transferReq.id && item.statusAdmin === ItemStatus.APPROVED)
                .reduce((sum, item) => sum + item.nominal, 0)
            }
            initialFile={sharedFilePrefill?.file}
          />
        </Suspense>
      )}

      {closingConfirmReq && (() => {
        const reqItems = usageItems.filter(i => i.requestId === closingConfirmReq.id);
        const approvedUsage = reqItems
          .filter(i => i.statusAdmin === ItemStatus.APPROVED)
          .reduce((sum, i) => sum + i.nominal, 0);
        const totalTransfer = parseNumericValue(closingConfirmReq.adminActionAmount || closingConfirmReq.jumlahPengajuan);
        const selisih = approvedUsage - totalTransfer;

        return (
          <div className="fixed inset-0 bg-slate-900/20 backdrop-blur-[2px] flex items-center justify-center p-4 z-[100] animate-fade-in overflow-y-auto">
            <div className="bg-white rounded-3xl p-6 max-w-lg w-full shadow-2xl border border-slate-100 space-y-4 animate-scale-up my-auto">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center justify-center text-emerald-600 shrink-0">
                  <ShieldCheck className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-800">Form Closing Laporan Keuangan</h3>
                  <p className="text-[11px] text-slate-500 font-medium">
                    UID: <span className="font-mono font-bold text-slate-700">{closingConfirmReq.id}</span> | Pemohon: <span className="font-semibold text-slate-700">{closingConfirmReq.userEmail}</span>
                  </p>
                </div>
              </div>

              <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-150 space-y-2 text-xs">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Ringkasan Rekonsiliasi Finansial</span>
                <div className="grid grid-cols-3 gap-2">
                  <div className="bg-white p-2.5 rounded-xl border border-slate-150">
                    <span className="text-[9px] text-slate-400 block font-semibold uppercase">Total Transfer</span>
                    <span className="font-bold text-slate-800 text-xs font-display">{formatIDR(totalTransfer)}</span>
                  </div>
                  <div className="bg-white p-2.5 rounded-xl border border-slate-150">
                    <span className="text-[9px] text-slate-400 block font-semibold uppercase">Laporan Disetujui</span>
                    <span className="font-bold text-emerald-600 text-xs font-display">{formatIDR(approvedUsage)}</span>
                  </div>
                  <div className="bg-white p-2.5 rounded-xl border border-slate-150">
                    <span className="text-[9px] text-slate-400 block font-semibold uppercase">Rekonsiliasi</span>
                    <span className={`font-bold text-xs font-display ${selisih === 0 ? 'text-emerald-600' : selisih > 0 ? 'text-amber-600' : 'text-blue-600'}`}>
                      {selisih === 0 ? 'Pas / Clear' : selisih > 0 ? `+${formatIDR(selisih)}` : formatIDR(selisih)}
                    </span>
                  </div>
                </div>
              </div>

              <p className="text-xs text-slate-500 leading-relaxed bg-amber-50/50 p-3 rounded-xl border border-amber-100 text-amber-800">
                <strong>Perhatian:</strong> Seluruh item laporan telah disetujui Finance. Melakukan Closing akan secara permanen menyelesaikan UID ini dan menyimpan riwayat transaksi secara final.
              </p>

              <div className="flex gap-3 pt-1">
                <button
                  onClick={() => setClosingConfirmReq(null)}
                  className="flex-1 py-2.5 px-4 border border-slate-150 hover:bg-slate-50 text-slate-600 font-bold text-xs rounded-xl transition-all cursor-pointer"
                >
                  Batal
                </button>
                <button
                  onClick={async () => {
                    const req = closingConfirmReq;
                    setClosingConfirmReq(null);
                    await handleCloseRequest(req);
                  }}
                  className="flex-1 py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl transition-all shadow-md shadow-emerald-100 flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <ShieldCheck className="w-4 h-4" />
                  <span>Selesaikan & Form Closing</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {cancelConfirmReq && (
        <div className="fixed inset-0 bg-slate-900/20 backdrop-blur-[2px] flex items-center justify-center p-4 z-[100] animate-fade-in overflow-y-auto">
          <div className="bg-white rounded-3xl p-6 max-w-md w-full shadow-2xl border border-slate-100 space-y-4 animate-scale-up my-auto">
            {!canUserCancelRequest(cancelConfirmReq, itemReviewHistories, usageItems) ? (
              <>
                <div className="w-12 h-12 rounded-2xl bg-amber-50 border border-amber-100 flex items-center justify-center text-amber-600">
                  <ShieldAlert className="w-6 h-6" />
                </div>
                <div className="space-y-1.5">
                  <h3 className="text-sm font-bold text-slate-800">Pengajuan Tidak Dapat Dibatalkan</h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Pengajuan anggaran <strong>UID {cancelConfirmReq.id}</strong> tidak dapat dibatalkan karena {isRequestTransferred(cancelConfirmReq, itemReviewHistories) ? `dana telah ditransfer oleh Finance (${formatIDR(cancelConfirmReq.adminActionAmount || cancelConfirmReq.jumlahPengajuan)})` : 'telah mendapatkan Review / Approval dari Manager / Finance'}.
                  </p>
                </div>
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => setCancelConfirmReq(null)}
                    className="w-full py-2.5 px-4 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-xl text-xs transition-all cursor-pointer shadow-sm"
                  >
                    Tutup
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="w-12 h-12 rounded-2xl bg-rose-50 flex items-center justify-center text-rose-600">
                  <XCircle className="w-6 h-6" />
                </div>
                <div className="space-y-1.5">
              <h3 className="text-sm font-bold text-slate-800">Batalkan Pengajuan UID {cancelConfirmReq.id}?</h3>
              <p className="text-xs text-slate-500 leading-relaxed">
                Apakah Anda yakin ingin membatalkan pengajuan dana ini? Status pengajuan akan diubah secara permanen menjadi <strong>CANCELLED</strong> dan dikecualikan dari seluruh proses operasional aplikasi.
              </p>
              <div className="bg-slate-50 p-3 rounded-xl text-xs space-y-1 border border-slate-100 mt-2">
                <p className="text-slate-700 font-medium">Keterangan: <strong>{cancelConfirmReq.keterangan}</strong></p>
                <p className="text-slate-700 font-medium">Nominal: <strong className="text-indigo-600">{formatIDR(cancelConfirmReq.jumlahPengajuan)}</strong></p>
                {cancelConfirmReq.managerComment && (
                  <p className="text-amber-700 font-medium text-[11px] pt-1">
                    {(() => {
                      const p = profiles.find(prof => prof.email.trim().toLowerCase() === (cancelConfirmReq?.userEmail || '').trim().toLowerCase());
                      return (p?.role === Role.MANAGER || p?.role === Role.FINANCE) ? 'Catatan Revisi Direktur:' : 'Catatan Revisi Manager:';
                    })()} "{cancelConfirmReq.managerComment}"
                  </p>
                )}
              </div>
            </div>
            <div className="flex gap-3 pt-2">
              <button
                type="button"
                onClick={() => setCancelConfirmReq(null)}
                className="flex-1 py-2.5 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs transition-all cursor-pointer"
              >
                Kembali
              </button>
              <button
                type="button"
                onClick={() => handleCancelBudgetRequest(cancelConfirmReq)}
                className="flex-1 py-2.5 px-4 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl text-xs transition-all cursor-pointer shadow-sm"
              >
                Ya, Batalkan
              </button>
            </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Device Permissions Modal (Notifikasi, Lokasi/GPS, Kamera) */}
      {/* Modal Peringatan Pemblokiran User Murni (>= 1 UID Belum Dilaporkan) */}
      {userMurniBlockedModalInfo.isOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-200 text-center space-y-4 animate-scale-up">
            <div className="w-14 h-14 rounded-2xl bg-rose-100 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto">
              <ShieldAlert className="w-7 h-7" />
            </div>
            <div>
              <h3 className="font-display font-bold text-base text-slate-900">
                Pengajuan Tidak Dapat Diproses
              </h3>
              <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                Anda masih memiliki <strong>{userMurniBlockedModalInfo.count} UID</strong> berstatus <strong>TRANSFERRED</strong> yang belum Anda laporkan sama sekali (0 nota).
              </p>
            </div>

            <div className="bg-rose-50 border border-rose-200 rounded-2xl p-3.5 text-left space-y-1.5">
              <span className="text-[10px] font-bold text-rose-700 uppercase tracking-wider block">
                Daftar UID Belum Dilaporkan:
              </span>
              <div className="flex flex-wrap gap-1.5">
                {userMurniBlockedModalInfo.uids.map(uid => (
                  <span key={uid} className="font-mono text-xs font-bold bg-white text-rose-800 border border-rose-300 px-2 py-0.5 rounded-lg shadow-2xs">
                    {uid}
                  </span>
                ))}
              </div>
            </div>

            <p className="text-[11px] text-slate-500 leading-relaxed font-medium">
              Sesuai aturan sistem, User Murni tidak dapat membuat pengajuan baru (OP- maupun OPT-) jika memiliki minimal 1 UID (&ge; 1 UID) berstatus TRANSFERRED yang belum dilaporkan. Harap unggah nota pemakaian untuk UID di atas terlebih dahulu.
            </p>

            <button
              type="button"
              onClick={() => setUserMurniBlockedModalInfo({ isOpen: false, count: 0, uids: [] })}
              className="w-full py-2.5 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl shadow-sm transition-all cursor-pointer"
            >
              Saya Mengerti &amp; Tutup
            </button>
          </div>
        </div>
      )}

      {isPermissionsModalOpen && (
        <Suspense fallback={null}>
          <DevicePermissionsModal
            isOpen={isPermissionsModalOpen}
            onClose={() => {
              setIsPermissionsModalOpen(false);
              try {
                sessionStorage.setItem('op_permissions_modal_dismissed_session', 'true');
              } catch {}
            }}
            onPermissionsUpdated={handlePermissionsUpdated}
            userProfile={userProfile}
          />
        </Suspense>
      )}

      {/* Global Loading Overlay (Transparansi Penuh, Spinner + Label Singkat, Non-Destructive) */}
      <FormProgressOverlay
        isOpen={Boolean(isLoading && loadingStep)}
        title="Memproses Data"
        step={loadingStep}
        isFixed={true}
      />
    </div>
  );
}
