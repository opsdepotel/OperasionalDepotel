import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  Database,
  HardDriveDownload,
  ArrowRightLeft,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
  RefreshCw,
  Loader2,
  Copy,
  Check,
  FolderOpen,
  FileSpreadsheet,
  ShieldCheck,
  AlertTriangle,
  Info,
  X,
  Server,
  FileText,
  Clock,
  ShieldAlert,
  Image as ImageIcon,
  Link2,
  Eye,
  Layers,
  Users,
  MapPin
} from 'lucide-react';
import { useBackHandler } from '../hooks/useBackHandler';
import { AdminBackupCard } from './AdminBackupCard';
import { AdminPhotoMigrationCard } from './AdminPhotoMigrationCard';
import {
  getBackupHistory,
  formatBackupTimestamp,
  fetchBackupMirrorStatus,
  BackupHistoryItem,
  BackupMirrorStatusResponse,
  BACKUP_TARGET_FOLDER_ID
} from '../lib/driveBackup';
import {
  SPREADSHEET_ID,
  DRIVE_FOLDER_ID,
  fetchGlobalConfig,
  updateGlobalConfig,
  GlobalAppConfigResponse,
  fetchAdminMasterCacheStatus,
  refreshAdminMasterCache,
  MasterCacheStatusSummary,
  MasterCacheTarget
} from '../lib/googleApi';

interface AdminDatabaseToolsCardProps {
  token?: string | null;
  spreadsheetId?: string | null;
  driveFolderId?: string | null;
  adminEmail?: string;
  onConfigUpdated?: (newSheetId: string, newFolderId: string) => void;
  onMasterCacheRefreshed?: () => void;
}

export const AdminDatabaseToolsCard: React.FC<AdminDatabaseToolsCardProps> = ({
  token,
  spreadsheetId,
  driveFolderId,
  adminEmail = 'admin@depotel.co.id',
  onConfigUpdated,
  onMasterCacheRefreshed
}) => {
  // Modal States
  const [isBackupModalOpen, setIsBackupModalOpen] = useState(false);
  const [isSwitchModalOpen, setIsSwitchModalOpen] = useState(false);
  const [isPhotoMigrationModalOpen, setIsPhotoMigrationModalOpen] = useState(false);
  const [isStatusInfoModalOpen, setIsStatusInfoModalOpen] = useState(false);
  const [isLastBackupDetailModalOpen, setIsLastBackupDetailModalOpen] = useState(false);
  const [isMasterCacheModalOpen, setIsMasterCacheModalOpen] = useState(false);

  // Permanent Master Cache States (SiteID, Users, Nama Tab)
  const [masterCacheStatus, setMasterCacheStatus] = useState<MasterCacheStatusSummary | null>(null);
  const [isLoadingMasterCache, setIsLoadingMasterCache] = useState(false);
  const [refreshingMasterTarget, setRefreshingMasterTarget] = useState<'all' | MasterCacheTarget | null>(null);
  const [masterCacheMsg, setMasterCacheMsg] = useState<string | null>(null);
  const [masterCacheErr, setMasterCacheErr] = useState<string | null>(null);

  useBackHandler(
    isLastBackupDetailModalOpen,
    () => setIsLastBackupDetailModalOpen(false),
    'admin-last-backup-detail-modal'
  );

  useBackHandler(
    isMasterCacheModalOpen,
    () => {
      if (!refreshingMasterTarget) setIsMasterCacheModalOpen(false);
    },
    'admin-master-cache-modal'
  );

  // Server Config State
  const [serverConfig, setServerConfig] = useState<GlobalAppConfigResponse | null>(null);
  const [isLoadingConfig, setIsLoadingConfig] = useState(false);

  // Server Backup Mirror Status (untuk memantau hasil backup otomatis semalam langsung di Dashboard)
  const [mirrorStatus, setMirrorStatus] = useState<BackupMirrorStatusResponse | null>(null);
  const [isLoadingMirrorStatus, setIsLoadingMirrorStatus] = useState(false);

  // Switch Database Form States
  const [newSheetId, setNewSheetId] = useState('');
  const [newFolderId, setNewFolderId] = useState('');
  const [history, setHistory] = useState<BackupHistoryItem[]>([]);
  const [selectedBackupItem, setSelectedBackupItem] = useState<BackupHistoryItem | null>(null);

  // Status & Modal States
  const [isConfirmModalOpen, setIsConfirmModalOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switchSuccess, setSwitchSuccess] = useState<string | null>(null);
  const [copiedSheetId, setCopiedSheetId] = useState(false);
  const [copiedFolderId, setCopiedFolderId] = useState(false);

  const currentActiveSheet = serverConfig?.spreadsheetId || spreadsheetId || SPREADSHEET_ID;
  const currentActiveFolder = serverConfig?.driveFolderId || driveFolderId || DRIVE_FOLDER_ID;

  // Fetch active server config and backup history
  const loadConfig = async () => {
    setIsLoadingConfig(true);
    try {
      const cfg = await fetchGlobalConfig();
      setServerConfig(cfg);
    } catch (err) {
      console.warn('Gagal memuat konfigurasi server:', err);
    } finally {
      setIsLoadingConfig(false);
    }
  };

  const loadMirrorStatus = async (forceRefresh = false, targetSheetId?: string) => {
    setIsLoadingMirrorStatus(true);
    try {
      const status = await fetchBackupMirrorStatus({
        targetFolderId: BACKUP_TARGET_FOLDER_ID,
        spreadsheetId: targetSheetId || currentActiveSheet,
        forceRefresh
      });
      if (status) {
        setMirrorStatus(status);
      }
    } catch (err) {
      console.warn('Gagal memuat status hasil backup terakhir:', err);
    } finally {
      setIsLoadingMirrorStatus(false);
    }
  };

  const loadMasterCacheStatus = async (targetSheetId?: string) => {
    setIsLoadingMasterCache(true);
    setMasterCacheErr(null);
    try {
      const res = await fetchAdminMasterCacheStatus(targetSheetId || currentActiveSheet);
      setMasterCacheStatus(res.masterCache);
    } catch (err: any) {
      setMasterCacheErr(err?.message || 'Gagal memuat status cache master dari server.');
    } finally {
      setIsLoadingMasterCache(false);
    }
  };

  const handleOpenMasterCacheModal = () => {
    setMasterCacheMsg(null);
    setMasterCacheErr(null);
    setIsMasterCacheModalOpen(true);
    void loadMasterCacheStatus(currentActiveSheet);
  };

  const handleRefreshMasterCache = async (target: 'all' | MasterCacheTarget) => {
    setRefreshingMasterTarget(target);
    setMasterCacheMsg(null);
    setMasterCacheErr(null);
    try {
      const targets: MasterCacheTarget[] =
        target === 'all' ? ['site', 'users', 'sheetTitles'] : [target];
      const res = await refreshAdminMasterCache(targets, currentActiveSheet);
      setMasterCacheStatus(res.masterCache);
      const labelMap: Record<MasterCacheTarget, string> = {
        site: 'SiteID',
        users: 'Users',
        sheetTitles: 'Struktur Nama Tab'
      };
      const refreshedLabels = targets.map((t) => labelMap[t]).join(', ');
      setMasterCacheMsg(
        `Cache permanen ${refreshedLabels} berhasil diperbarui dari Google Sheets dan langsung aktif untuk seluruh pengguna.`
      );
      if (onMasterCacheRefreshed) {
        onMasterCacheRefreshed();
      }
    } catch (err: any) {
      setMasterCacheErr(err?.message || 'Gagal menyegarkan cache master dari Google Sheets.');
    } finally {
      setRefreshingMasterTarget(null);
    }
  };

  useEffect(() => {
    loadConfig();
    setHistory(getBackupHistory());
  }, []);

  useEffect(() => {
    void loadMirrorStatus(false, currentActiveSheet);
  }, [currentActiveSheet]);

  const handleCopySheetId = () => {
    navigator.clipboard.writeText(currentActiveSheet);
    setCopiedSheetId(true);
    setTimeout(() => setCopiedSheetId(false), 2000);
  };

  const handleCopyFolderId = () => {
    navigator.clipboard.writeText(currentActiveFolder);
    setCopiedFolderId(true);
    setTimeout(() => setCopiedFolderId(false), 2000);
  };

  const handleSelectBackupHistory = (item: BackupHistoryItem) => {
    setSelectedBackupItem(item);
    if (item.copiedSheetId) {
      setNewSheetId(item.copiedSheetId);
    }
    if (item.backupFolderId) {
      setNewFolderId(item.backupFolderId);
    }
    setSwitchError(null);
  };

  const handleOpenConfirmModal = () => {
    setSwitchError(null);
    setSwitchSuccess(null);

    const targetSheet = newSheetId.trim();
    const targetFolder = newFolderId.trim() || currentActiveFolder;

    if (!targetSheet) {
      setSwitchError('ID Google Sheet Baru wajib diisi atau dipilih dari riwayat backup.');
      return;
    }

    if (targetSheet === currentActiveSheet && targetFolder === currentActiveFolder) {
      setSwitchError('ID Google Sheet dan Folder yang dimasukkan sama dengan database aktif saat ini.');
      return;
    }

    setIsConfirmModalOpen(true);
  };

  const handleExecuteSwitch = async () => {
    const targetSheet = newSheetId.trim();
    const targetFolder = newFolderId.trim() || currentActiveFolder;

    if (!token) {
      setSwitchError('Sesi Google Auth tidak ditemukan. Silakan login ulang.');
      setIsConfirmModalOpen(false);
      return;
    }

    setIsSubmitting(true);
    setSwitchError(null);

    try {
      // Execute global update (includes schema check on target Google Sheet)
      const res = await updateGlobalConfig(token, targetSheet, targetFolder, adminEmail);

      setServerConfig(res);
      setSwitchSuccess(
        `Database Utama berhasil dialihkan secara GLOBAL! Seluruh pengguna kini terhubung ke ID Google Sheet: ${res.spreadsheetId}`
      );
      setIsConfirmModalOpen(false);

      // Notify parent App component to update local states
      if (onConfigUpdated) {
        onConfigUpdated(res.spreadsheetId, res.driveFolderId);
      }
    } catch (err: any) {
      console.error('Error switching database:', err);
      setSwitchError(err.message || 'Gagal mengalihkan Database Utama secara terpusat.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResetToDefault = () => {
    setNewSheetId(SPREADSHEET_ID);
    setNewFolderId(DRIVE_FOLDER_ID);
    setSelectedBackupItem(null);
    setSwitchError(null);
  };

  return (
    <div
      className="p-5 rounded-2xl border border-slate-200/80 bg-gradient-to-br from-slate-50/90 via-white to-emerald-50/30 shadow-md hover:shadow-lg transition-all w-full"
      id="admin-tools-database-card"
    >
      {/* Header Container */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-md shadow-emerald-200">
            <Database className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-display font-bold text-slate-900 text-base">
                Tools Database
              </h3>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Kelola cadangan data Google Drive & pengalihan database aktif secara terpusat.
            </p>
          </div>
        </div>

        {/* Clickable Badge Navigation (disusun vertikal rata kanan) */}
        <div className="flex flex-col items-end gap-2 shrink-0 sm:ml-auto">
          <button
            type="button"
            onClick={() => setIsBackupModalOpen(true)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer border border-emerald-300/80 bg-emerald-50 text-emerald-800 hover:bg-emerald-600 hover:text-white hover:border-emerald-600 shadow-2xs"
            id="badge-tools-db-backup"
          >
            <HardDriveDownload className="w-3.5 h-3.5" />
            <span>Backup Database</span>
          </button>

          <button
            type="button"
            onClick={() => setIsSwitchModalOpen(true)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer border border-emerald-300/80 bg-emerald-50 text-emerald-800 hover:bg-emerald-600 hover:text-white hover:border-emerald-600 shadow-2xs"
            id="badge-tools-db-switch"
          >
            <ArrowRightLeft className="w-3.5 h-3.5" />
            <span>Switch Database</span>
          </button>

          <button
            type="button"
            onClick={() => setIsPhotoMigrationModalOpen(true)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer border border-indigo-300/80 bg-indigo-50 text-indigo-800 hover:bg-indigo-600 hover:text-white hover:border-indigo-600 shadow-2xs"
            id="badge-tools-db-photo-migration"
          >
            <ImageIcon className="w-3.5 h-3.5" />
            <span>Migrasi Foto</span>
          </button>

          <button
            type="button"
            onClick={handleOpenMasterCacheModal}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer border border-teal-300/80 bg-teal-50 text-teal-800 hover:bg-teal-600 hover:text-white hover:border-teal-600 shadow-2xs"
            id="badge-tools-db-master-cache"
          >
            <Layers className="w-3.5 h-3.5" />
            <span>Refresh Cache Master</span>
          </button>

          <button
            type="button"
            onClick={() => setIsStatusInfoModalOpen(true)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer border border-blue-300/80 bg-blue-50 text-blue-800 hover:bg-blue-600 hover:text-white hover:border-blue-600 shadow-2xs"
            id="badge-tools-db-status-ref"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Referensi Status UID</span>
          </button>
        </div>
      </div>

      {/* Ringkasan Ringkas Hasil Backup Terakhir (hanya tanggal & waktu + tombol Lihat Detail) */}
      <div className="mt-4 pt-3.5 border-t border-slate-200/80" id="admin-dashboard-last-backup-summary">
        {isLoadingMirrorStatus && !mirrorStatus ? (
          <div className="flex items-center gap-2 text-xs text-slate-500 py-1.5">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
            <span>Memuat tanggal backup terakhir...</span>
          </div>
        ) : mirrorStatus?.lastBackup ? (
          (() => {
            const lb = mirrorStatus.lastBackup;
            const isBlocked = lb.status === 'SAFETY_BLOCKED';
            const isPartial = lb.status === 'PARTIAL' || lb.remainingPhotos > 0 || lb.failedPhotos > 0;

            return (
              <div
                className={`px-3.5 py-2.5 rounded-xl border transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 ${
                  isBlocked
                    ? 'bg-rose-50/70 border-rose-200'
                    : isPartial
                      ? 'bg-amber-50/70 border-amber-200'
                      : 'bg-emerald-50/50 border-emerald-200/80'
                }`}
              >
                <div className="flex items-center gap-2 flex-wrap min-w-0">
                  {isBlocked ? (
                    <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0" />
                  ) : isPartial ? (
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  )}
                  <span className="text-xs font-bold text-slate-800">
                    Hasil Backup Terakhir:
                  </span>
                  <span className="text-xs font-semibold text-slate-700 inline-flex items-center gap-1">
                    <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <span>{formatBackupTimestamp(lb.timestamp)}</span>
                  </span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-auto">
                  <button
                    type="button"
                    onClick={() => void loadMirrorStatus(true)}
                    disabled={isLoadingMirrorStatus}
                    className="p-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-200 text-slate-600 transition-colors cursor-pointer disabled:opacity-50"
                    title="Segarkan hasil backup terakhir"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isLoadingMirrorStatus ? 'animate-spin' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsLastBackupDetailModalOpen(true)}
                    id="btn-last-backup-detail"
                    className="px-3 py-1.5 rounded-lg bg-white hover:bg-emerald-600 hover:text-white border border-emerald-200/90 text-emerald-800 text-[11px] font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer shadow-2xs"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>Lihat Detail</span>
                  </button>
                </div>
              </div>
            );
          })()
        ) : (
          <div className="flex items-center justify-between gap-2 bg-slate-50 border border-slate-200/80 rounded-xl px-3.5 py-2.5 text-xs text-slate-600">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-slate-400 shrink-0" />
              <span>
                Belum ada catatan hasil backup terakhir dari server.
              </span>
            </div>
            <button
              type="button"
              onClick={() => void loadMirrorStatus(true)}
              disabled={isLoadingMirrorStatus}
              className="p-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-200 text-slate-600 shrink-0 cursor-pointer disabled:opacity-50"
              title="Muat ulang status backup"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingMirrorStatus ? 'animate-spin' : ''}`} />
            </button>
          </div>
        )}
      </div>

      {/* Modal Panel Migrasi Foto (dipicu dari tombol Migrasi Foto di bawah Switch Database) */}
      <AdminPhotoMigrationCard
        token={token}
        adminEmail={adminEmail}
        isOpen={isPhotoMigrationModalOpen}
        onClose={() => setIsPhotoMigrationModalOpen(false)}
        hideCardPreview={true}
      />

      {/* Form Modal Backup Database */}
      <AdminBackupCard
        token={token}
        spreadsheetId={currentActiveSheet}
        driveFolderId={currentActiveFolder}
        adminEmail={adminEmail}
        isOpen={isBackupModalOpen}
        onClose={() => {
          setIsBackupModalOpen(false);
          setHistory(getBackupHistory());
          void loadMirrorStatus(false);
        }}
        hideCardPreview={true}
        initialMirrorStatus={mirrorStatus}
        onMirrorStatusUpdated={setMirrorStatus}
      />

      {/* Form Modal Switch Database */}
      {isSwitchModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[100000] flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs overflow-y-auto animate-fade-in"
            onClick={(e) => {
              if (e.target === e.currentTarget && !isSubmitting) {
                setIsSwitchModalOpen(false);
              }
            }}
          >
            <div
              className="bg-white w-full max-w-3xl rounded-3xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh] my-auto animate-in fade-in zoom-in-95 duration-150"
              onClick={(e) => e.stopPropagation()}
              id="modal-switch-database"
            >
              {/* Modal Header */}
              <div className="p-4 sm:p-5 border-b border-slate-100 bg-gradient-to-r from-emerald-50/80 via-white to-teal-50/60 flex items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-sm shadow-emerald-200">
                    <ArrowRightLeft className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="font-display font-bold text-slate-900 text-base">
                        Form Switch Database
                      </h3>
                      <span className="text-[9px] font-bold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full border border-emerald-300 uppercase flex items-center gap-1">
                        <ShieldCheck className="w-3 h-3 text-emerald-700" />
                        Pengalihan Terpusat
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 font-medium">
                      Pengalihan Database Utama & Folder Google Drive secara global untuk seluruh pengguna
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => !isSubmitting && setIsSwitchModalOpen(false)}
                  className="w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center transition-colors cursor-pointer shrink-0"
                  title="Tutup Form Modal"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Modal Body Scrollable */}
              <div className="p-4 sm:p-6 overflow-y-auto space-y-4 text-xs">
                {/* Active Server Configuration Info Card */}
                <div className="p-4 rounded-xl border border-emerald-200/80 bg-emerald-50/50 flex flex-col gap-3 w-full">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1.5 bg-emerald-100 text-emerald-800 text-xs font-bold px-3 py-1 rounded-full border border-emerald-300/80 shadow-2xs">
                        <Server className="w-3.5 h-3.5 text-emerald-700" />
                        <span>Database Utama Aktif Saat Ini (Server Terpusat)</span>
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 bg-emerald-100 text-emerald-800 text-[10px] font-bold px-2 py-0.5 rounded-full border border-emerald-300">
                      <ShieldCheck className="w-3 h-3" />
                      <span>GLOBAL SINKRON</span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 w-full">
                    {/* Google Sheet Active */}
                    <div className="bg-white p-3 rounded-lg border border-slate-200/80 flex flex-col justify-between gap-2">
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] font-bold uppercase text-slate-400">Google Sheet ID:</span>
                          <button
                            onClick={handleCopySheetId}
                            className="text-[10px] font-semibold text-emerald-600 hover:text-emerald-800 flex items-center gap-1 cursor-pointer"
                          >
                            {copiedSheetId ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                            <span>{copiedSheetId ? 'Tersalin' : 'Salin ID'}</span>
                          </button>
                        </div>
                        <span className="text-xs font-mono font-bold text-slate-800 truncate block mt-0.5" title={currentActiveSheet}>
                          {currentActiveSheet}
                        </span>
                      </div>
                      <a
                        href={`https://docs.google.com/spreadsheets/d/${currentActiveSheet}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 hover:text-emerald-900 hover:underline pt-1"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5" />
                        <span>Buka Google Sheet Utama</span>
                        <ExternalLink className="w-3 h-3 ml-auto" />
                      </a>
                    </div>

                    {/* Google Drive Folder Active */}
                    <div className="bg-white p-3 rounded-lg border border-slate-200/80 flex flex-col justify-between gap-2">
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] font-bold uppercase text-slate-400">Folder Google Drive ID:</span>
                          <button
                            onClick={handleCopyFolderId}
                            className="text-[10px] font-semibold text-emerald-600 hover:text-emerald-800 flex items-center gap-1 cursor-pointer"
                          >
                            {copiedFolderId ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                            <span>{copiedFolderId ? 'Tersalin' : 'Salin ID'}</span>
                          </button>
                        </div>
                        <span className="text-xs font-mono font-bold text-slate-800 truncate block mt-0.5" title={currentActiveFolder}>
                          {currentActiveFolder}
                        </span>
                      </div>
                      <a
                        href={`https://drive.google.com/drive/folders/${currentActiveFolder}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 hover:text-emerald-900 hover:underline pt-1"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                        <span>Buka Folder Google Drive Utama</span>
                        <ExternalLink className="w-3 h-3 ml-auto" />
                      </a>
                    </div>
                  </div>

                  {serverConfig?.updatedAt && (
                    <p className="text-[10px] text-slate-500 flex items-center gap-1 italic">
                      <Info className="w-3 h-3 text-slate-400 shrink-0" />
                      <span>
                        Terakhir diperbarui: {formatBackupTimestamp(serverConfig.updatedAt)} oleh {serverConfig.updatedBy || 'ADMIN'}
                      </span>
                    </p>
                  )}
                </div>

                {/* Form Switch Database */}
                <div className="p-4 rounded-xl border border-slate-200 bg-white flex flex-col gap-4">
                  <div className="border-b border-slate-100 pb-2">
                    <h4 className="font-bold text-slate-900 text-xs uppercase tracking-wide flex items-center gap-1.5">
                      <ArrowRightLeft className="w-4 h-4 text-emerald-600" />
                      Form Pengalihan Database Utama
                    </h4>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Pilih dari riwayat backup sebelumnya atau masukkan ID Google Sheet & Folder baru.
                    </p>
                  </div>

                  {/* Error / Success Notifications */}
                  {switchError && (
                    <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                      <div className="flex-1">
                        <span className="font-bold block">Gagal Mengalihkan Database:</span>
                        <span>{switchError}</span>
                      </div>
                    </div>
                  )}

                  {switchSuccess && (
                    <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-start gap-2">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                      <div className="flex-1">
                        <span className="font-bold block">Pengalihan Berhasil:</span>
                        <span>{switchSuccess}</span>
                      </div>
                    </div>
                  )}

                  {/* Opsi A: Pilih dari Riwayat Backup */}
                  {history.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <label className="text-xs font-bold text-slate-700 flex items-center justify-between">
                        <span>PILIH DARI RIWAYAT BACKUP TERSEDIA ({history.length}):</span>
                        {selectedBackupItem && (
                          <button
                            onClick={() => setSelectedBackupItem(null)}
                            className="text-[10px] text-rose-600 hover:underline cursor-pointer font-normal"
                          >
                            Batal Pilih Backup
                          </button>
                        )}
                      </label>

                      <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1 border border-slate-200 rounded-lg p-2 bg-slate-50/50">
                        {history.map((item) => {
                          const isSelected = selectedBackupItem?.id === item.id;

                          return (
                            <div
                              key={item.id}
                              onClick={() => handleSelectBackupHistory(item)}
                              className={`p-2.5 rounded-lg border text-xs transition-all cursor-pointer flex items-center justify-between gap-3 ${
                                isSelected
                                  ? 'bg-emerald-50 border-emerald-400 ring-1 ring-emerald-400'
                                  : 'bg-white border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="font-bold text-slate-800 text-xs truncate">
                                    {item.copiedSheetName || 'Backup Google Sheet'}
                                  </span>
                                  <span className="text-[9px] font-semibold text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded border">
                                    {formatBackupTimestamp(item.timestamp)}
                                  </span>
                                </div>
                                <div className="text-[10px] text-slate-500 font-mono truncate mt-0.5">
                                  Folder Drive Cadangan ID: {item.backupFolderId}
                                </div>
                              </div>

                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleSelectBackupHistory(item);
                                }}
                                className={`px-2.5 py-1 rounded text-[10px] font-bold shrink-0 transition-all cursor-pointer ${
                                  isSelected
                                    ? 'bg-emerald-600 text-white'
                                    : 'bg-slate-100 text-slate-700 hover:bg-emerald-100 hover:text-emerald-800'
                                }`}
                              >
                                {isSelected ? 'Terpilih' : 'Gunakan Backup Ini'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Opsi B: Input Manual ID Sheet & Folder */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                    <div>
                      <label className="text-xs font-bold text-slate-700 block mb-1">
                        ID Google Sheet Utama Baru: <span className="text-rose-500">*</span>
                      </label>
                      <input
                        type="text"
                        value={newSheetId}
                        onChange={(e) => {
                          setNewSheetId(e.target.value);
                          setSwitchError(null);
                        }}
                        placeholder="Contoh: 188ZcPoYJL3nzKMonb5e7VS9rFNe1baN5_d_WHk63O3M"
                        className="w-full text-xs font-mono p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 outline-none"
                      />
                      <span className="text-[10px] text-slate-400 mt-1 block">
                        Pastikan Sheet memiliki tab-tab dasar (akan diverifikasi otomatis).
                      </span>
                    </div>

                    <div>
                      <label className="text-xs font-bold text-slate-700 block mb-1">
                        ID Folder Google Drive Utama Baru:
                      </label>
                      <input
                        type="text"
                        value={newFolderId}
                        onChange={(e) => {
                          setNewFolderId(e.target.value);
                          setSwitchError(null);
                        }}
                        placeholder="Contoh: 1axGyHaV09gwEEbKan5b_0FAu8J4TJT-l"
                        className="w-full text-xs font-mono p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 outline-none"
                      />
                      <span className="text-[10px] text-slate-400 mt-1 block">
                        Folder untuk menyimpan foto bukti nota & kegiatan operasional.
                      </span>
                    </div>
                  </div>

                  {/* Action Buttons */}
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 flex-wrap">
                    <button
                      type="button"
                      onClick={handleResetToDefault}
                      className="text-xs font-semibold text-slate-500 hover:text-slate-800 underline cursor-pointer"
                    >
                      Reset ke ID Default Awal
                    </button>

                    <button
                      type="button"
                      onClick={handleOpenConfirmModal}
                      disabled={isSubmitting || !newSheetId.trim()}
                      className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-md shadow-emerald-200 transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                      id="btn-admin-exec-switch-db"
                    >
                      {isSubmitting ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Memverifikasi & Mengalihkan...</span>
                        </>
                      ) : (
                        <>
                          <ArrowRightLeft className="w-4 h-4" />
                          <span>Verifikasi & Alihkan Database Utama (Global)</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Modal Konfirmasi Keamanan Switch Database */}
      {isConfirmModalOpen &&
        createPortal(
          <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-fade-in">
            <div
              className="bg-white rounded-2xl shadow-2xl max-w-lg w-full border border-slate-200 overflow-hidden flex flex-col"
              id="admin-switch-db-confirm-modal"
            >
              {/* Modal Header */}
              <div className="bg-gradient-to-r from-amber-500 to-amber-600 p-4 text-white flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <AlertTriangle className="w-5 h-5 text-amber-100 shrink-0" />
                  <h3 className="font-bold text-sm">Konfirmasi Pengalihan Database Utama (Global)</h3>
                </div>
                <button
                  onClick={() => !isSubmitting && setIsConfirmModalOpen(false)}
                  disabled={isSubmitting}
                  className="text-white/80 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors disabled:opacity-50"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Modal Content */}
              <div className="p-5 flex flex-col gap-4 text-slate-700 text-xs">
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2.5">
                  <ShieldCheck className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold block">PERINGATAN SINKRONISASI SERVER GLOBAL:</span>
                    <span>
                      Aksi ini akan mengganti ID Google Sheet dan Folder Drive Utama untuk **SELURUH PENGGUNA** (Manager, Finance, Direktur, Staff) di server secara terpusat.
                    </span>
                  </div>
                </div>

                <div className="space-y-2 border border-slate-200 rounded-xl p-3 bg-slate-50">
                  <div className="flex flex-col gap-1">
                    <span className="text-[10px] uppercase font-bold text-slate-400">Google Sheet ID Lama:</span>
                    <span className="font-mono text-[11px] text-slate-600 truncate">{currentActiveSheet}</span>
                  </div>
                  <div className="border-t border-slate-200 pt-1.5 flex flex-col gap-1">
                    <span className="text-[10px] uppercase font-bold text-emerald-700">Google Sheet ID Baru (Akan Aktif):</span>
                    <span className="font-mono text-xs font-bold text-emerald-800 truncate">{newSheetId.trim()}</span>
                  </div>

                  <div className="border-t border-slate-200 pt-1.5 flex flex-col gap-1">
                    <span className="text-[10px] uppercase font-bold text-emerald-700">Folder Google Drive ID (Akan Aktif):</span>
                    <span className="font-mono text-xs font-bold text-emerald-800 truncate">
                      {newFolderId.trim() || currentActiveFolder}
                    </span>
                  </div>
                </div>

                <p className="text-[11px] text-slate-500">
                  Sistem akan otomatis memverifikasi bahwa Google Sheet baru memiliki skema tab yang lengkap sebelum menyimpan pengalihan ini.
                </p>
              </div>

              {/* Modal Footer */}
              <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsConfirmModalOpen(false)}
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-xl border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 font-bold text-xs transition-all disabled:opacity-50 cursor-pointer"
                >
                  Batal
                </button>

                <button
                  type="button"
                  onClick={handleExecuteSwitch}
                  disabled={isSubmitting}
                  className="flex items-center gap-2 px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs shadow-md shadow-amber-200 transition-all disabled:opacity-50 cursor-pointer"
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Memverifikasi Skema & Mengalihkan...</span>
                    </>
                  ) : (
                    <>
                      <ArrowRightLeft className="w-4 h-4" />
                      <span>Ya, Alihkan Database Sekarang</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Form Modal Referensi Status UID Database (Khusus Informasi Administrator) */}
      {isStatusInfoModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[100000] flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs overflow-y-auto animate-fade-in"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                setIsStatusInfoModalOpen(false);
              }
            }}
          >
            <div
              className="bg-white w-full max-w-2xl rounded-3xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh] my-auto animate-in fade-in zoom-in-95 duration-150"
              id="admin-status-uid-info-modal"
            >
              {/* Header */}
              <div className="bg-gradient-to-r from-blue-700 to-indigo-800 p-4 text-white flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <FileText className="w-5 h-5 text-blue-200 shrink-0" />
                  <div>
                    <h3 className="font-bold text-sm">Referensi Status UID Database (Aturan Approval)</h3>
                    <p className="text-[10px] text-blue-200">Panduan Kode Status UID di Google Sheets (Khusus Administrator)</p>
                  </div>
                </div>
                <button
                  onClick={() => setIsStatusInfoModalOpen(false)}
                  className="text-white/80 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Content Body */}
              <div className="p-5 space-y-4 overflow-y-auto text-slate-700 text-xs">
                <div className="p-3 rounded-2xl bg-blue-50/80 border border-blue-200 text-blue-900 flex items-start gap-2.5">
                  <Info className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <span className="font-bold block text-xs">Catatan Administrator:</span>
                    <p className="text-[11px] leading-relaxed">
                      Form ini hanya untuk rujukan informasi saja agar Administrator dapat memeriksa kesesuaian nilai kolom <strong>Status</strong> pada sheet <strong>Pengajuan</strong> di Google Sheets sesuai dengan alur perubahan approval.
                    </p>
                  </div>
                </div>

                {/* Table Reference */}
                <div className="border border-slate-200 rounded-2xl overflow-hidden shadow-2xs">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-100 border-b border-slate-200 text-slate-700 font-bold uppercase text-[10px] tracking-wider">
                        <th className="p-2.5 w-1/3">Tahapan / Alur Kerja</th>
                        <th className="p-2.5 w-1/3 text-blue-700 font-mono">Kode Status di Sheet</th>
                        <th className="p-2.5 w-1/3">Keterangan / Akses Aksi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-[11px]">
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">1. User Submit Pengajuan (OP-)</td>
                        <td className="p-2.5 font-mono font-bold text-amber-700">PENDING_APPROVAL</td>
                        <td className="p-2.5 text-slate-600">Menunggu Review & Persetujuan Manager / Atasan.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">2. Review Manager (Disetujui)</td>
                        <td className="p-2.5 font-mono font-bold text-blue-700">APPROVED / PARTIALLY_APPROVED</td>
                        <td className="p-2.5 text-slate-600">Disetujui Penuh / Sebagian oleh Manager. Siap diproses Finance.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">3. Review Finance (Disetujui)</td>
                        <td className="p-2.5 font-mono font-bold text-indigo-700">PENDING_PENGAJUAN_TRANSFER</td>
                        <td className="p-2.5 text-slate-600">Siap diproses transfer dana operasional oleh Finance.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">4. Transfer Penuh oleh Finance</td>
                        <td className="p-2.5 font-mono font-bold text-emerald-700">TRANSFERRED</td>
                        <td className="p-2.5 text-slate-600">Dana ditransfer 100% ("SUDAH DITRANSFER"). User dapat mulai melapor.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">5. Transfer Parsial / Sebagian</td>
                        <td className="p-2.5 font-mono font-bold text-amber-700">TRANSFER_BERTAHAP</td>
                        <td className="p-2.5 text-slate-600">Transfer bertahap/sebagian. User dapat mulai melapor tahap 1.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">6. User Submit Laporan Nota</td>
                        <td className="p-2.5 font-mono font-bold text-amber-700">REVIEW_MANAGER</td>
                        <td className="p-2.5 text-slate-600">Nota dikirim / ditambah. Menunggu peninjauan ulang Manager.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">7. Manager Setujui Nota</td>
                        <td className="p-2.5 font-mono font-bold text-indigo-700">REVIEW_ADMIN</td>
                        <td className="p-2.5 text-slate-600">Nota disetujui Manager. Menunggu verifikasi akhir Finance.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">8. Lapor Dana Talangan (OPT-)</td>
                        <td className="p-2.5 font-mono font-bold text-amber-700">REPORTING</td>
                        <td className="p-2.5 text-slate-600">Laporan Dana Talangan Pribadi aktif / dalam pelaporan.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">9. Penutupan Laporan (Closing)</td>
                        <td className="p-2.5 font-mono font-bold text-slate-800">CLOSED</td>
                        <td className="p-2.5 text-slate-600">Transaksi selesai & resmi ditutup oleh Finance.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">10. Penolakan / Revisi</td>
                        <td className="p-2.5 font-mono font-bold text-rose-700">REJECTED</td>
                        <td className="p-2.5 text-slate-600">Pengajuan/Transfer ditolak / diminta perbaikan.</td>
                      </tr>
                      <tr className="hover:bg-slate-50/80 transition-colors">
                        <td className="p-2.5 font-semibold text-slate-800">11. Pembatalan Pemohon</td>
                        <td className="p-2.5 font-mono font-bold text-slate-500">CANCELLED</td>
                        <td className="p-2.5 text-slate-600">Dibatalkan secara mandiri oleh pemohon.</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Footer */}
              <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end">
                <button
                  type="button"
                  onClick={() => setIsStatusInfoModalOpen(false)}
                  className="px-5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white font-bold text-xs transition-all shadow-md cursor-pointer"
                >
                  Tutup Informasi
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Modal Detail Hasil Backup Terakhir */}
      {isLastBackupDetailModalOpen &&
        mirrorStatus?.lastBackup &&
        createPortal(
          (() => {
            const lb = mirrorStatus.lastBackup;
            const isBlocked = lb.status === 'SAFETY_BLOCKED';
            const isPartial = lb.status === 'PARTIAL' || lb.remainingPhotos > 0 || lb.failedPhotos > 0;
            const totalInDrive = lb.alreadyPresentPhotos + lb.copiedPhotos;

            return (
              <div
                className="fixed inset-0 z-[100000] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 animate-fade-in overflow-y-auto"
                onClick={(e) => {
                  if (e.target === e.currentTarget) setIsLastBackupDetailModalOpen(false);
                }}
              >
                <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-xl my-auto overflow-hidden animate-in zoom-in-95 duration-150">
                  {/* Header */}
                  <div
                    className={`p-4 sm:p-5 border-b flex items-center justify-between gap-3 ${
                      isBlocked
                        ? 'bg-rose-50/80 border-rose-200'
                        : isPartial
                          ? 'bg-amber-50/80 border-amber-200'
                          : 'bg-emerald-50/70 border-emerald-200'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
                          isBlocked
                            ? 'bg-rose-600 text-white'
                            : isPartial
                              ? 'bg-amber-600 text-white'
                              : 'bg-emerald-600 text-white'
                        }`}
                      >
                        {isBlocked ? (
                          <ShieldAlert className="w-5 h-5" />
                        ) : isPartial ? (
                          <AlertTriangle className="w-5 h-5" />
                        ) : (
                          <CheckCircle2 className="w-5 h-5" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <h3 className="font-display font-bold text-slate-900 text-sm sm:text-base truncate">
                          Detail Hasil Backup Terakhir
                        </h3>
                        <p className="text-[11px] text-slate-600 font-medium mt-0.5">
                          {formatBackupTimestamp(lb.timestamp)}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setIsLastBackupDetailModalOpen(false)}
                      className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-white/70 transition-colors cursor-pointer shrink-0"
                      aria-label="Tutup detail hasil backup"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  {/* Body */}
                  <div className="p-4 sm:p-5 space-y-4">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`text-[10px] font-bold px-2.5 py-1 rounded-md border uppercase ${
                            isBlocked
                              ? 'bg-rose-100 text-rose-800 border-rose-300'
                              : isPartial
                                ? 'bg-amber-100 text-amber-800 border-amber-300'
                                : 'bg-emerald-100 text-emerald-800 border-emerald-300'
                          }`}
                        >
                          {isBlocked ? 'Safety Guard Aktif' : isPartial ? 'Sebagian / Ada Sisa' : 'Berhasil'}
                        </span>
                        <span
                          className={`text-[10px] font-bold px-2.5 py-1 rounded-md border inline-flex items-center gap-1 ${
                            lb.mode === 'SCHEDULED'
                              ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                              : 'bg-slate-100 text-slate-700 border-slate-200'
                          }`}
                        >
                          <Clock className="w-3 h-3" />
                          {lb.mode === 'SCHEDULED' ? 'Otomatis 00:00 WIB' : 'Manual'}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => void loadMirrorStatus(true)}
                        disabled={isLoadingMirrorStatus}
                        className="px-2.5 py-1 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 text-[11px] font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${isLoadingMirrorStatus ? 'animate-spin' : ''}`} />
                        <span>Segarkan</span>
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                      <div className="bg-slate-50/90 p-3 rounded-xl border border-slate-200/80">
                        <span className="text-[10px] font-bold text-slate-400 uppercase block">Sheet Mirror</span>
                        <span className="font-bold text-slate-800 block mt-0.5">
                          {lb.syncedTabs} tab disinkronkan
                        </span>
                        <span
                          className="text-[11px] text-slate-500 truncate block mt-0.5"
                          title={mirrorStatus.mirrorSheet?.name || '[BACKUP]'}
                        >
                          {mirrorStatus.mirrorSheet?.name || '1-on-1 Mirror'}
                        </span>
                      </div>

                      <div className="bg-slate-50/90 p-3 rounded-xl border border-slate-200/80">
                        <span className="text-[10px] font-bold text-slate-400 uppercase flex items-center gap-1">
                          <ImageIcon className="w-3 h-3 text-teal-600" />
                          Foto Disalin
                        </span>
                        <span className="font-bold text-emerald-700 block mt-0.5">
                          +{lb.copiedPhotos} foto baru
                        </span>
                        <span className="text-[11px] text-slate-500 block mt-0.5">
                          Total {totalInDrive} foto di cadangan
                        </span>
                      </div>

                      <div className="bg-slate-50/90 p-3 rounded-xl border border-slate-200/80">
                        <span className="text-[10px] font-bold text-slate-400 uppercase flex items-center gap-1">
                          <Link2 className="w-3 h-3 text-indigo-600" />
                          Link Foto Sheet
                        </span>
                        <span className="font-bold text-slate-800 block mt-0.5">
                          {lb.replacedLinks} tautan
                        </span>
                        <span className="text-[11px] text-slate-500 block mt-0.5">
                          Terhubung ke Drive Backup
                        </span>
                      </div>

                      <div className="bg-slate-50/90 p-3 rounded-xl border border-slate-200/80">
                        <span className="text-[10px] font-bold text-slate-400 uppercase block">Kelengkapan</span>
                        {isBlocked ? (
                          <>
                            <span className="font-bold text-rose-700 block mt-0.5">Penimpaan Ditahan</span>
                            <span className="text-[11px] text-rose-600 block mt-0.5">Backup lama tetap aman</span>
                          </>
                        ) : lb.remainingPhotos > 0 || lb.failedPhotos > 0 ? (
                          <>
                            <span className="font-bold text-amber-700 block mt-0.5">
                              {lb.remainingPhotos > 0 ? `Sisa ${lb.remainingPhotos} foto` : `${lb.failedPhotos} gagal`}
                            </span>
                            <span className="text-[11px] text-amber-700 block mt-0.5">
                              {lb.failedPhotos > 0 && lb.remainingPhotos > 0
                                ? `${lb.failedPhotos} gagal salin`
                                : 'Akan dilanjutkan otomatis'}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="font-bold text-emerald-700 block mt-0.5">Lengkap 100%</span>
                            <span className="text-[11px] text-slate-500 block mt-0.5">0 tersisa • 0 gagal</span>
                          </>
                        )}
                      </div>
                    </div>

                    {isBlocked && lb.safetySummary && (
                      <p className="text-[11px] text-rose-800 bg-rose-100/70 border border-rose-200 rounded-xl px-3 py-2 leading-relaxed">
                        <strong>Catatan Safety Guard:</strong> {lb.safetySummary}
                      </p>
                    )}
                  </div>

                  {/* Footer */}
                  <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 flex-wrap">
                    {mirrorStatus.mirrorSheet?.webViewLink ? (
                      <a
                        href={mirrorStatus.mirrorSheet.webViewLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3.5 py-2 rounded-xl bg-white hover:bg-emerald-600 hover:text-white border border-emerald-200 text-emerald-800 text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5" />
                        <span>Buka Sheet Backup</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    ) : (
                      <span />
                    )}

                    <button
                      type="button"
                      onClick={() => setIsLastBackupDetailModalOpen(false)}
                      className="px-5 py-2 rounded-xl bg-slate-800 hover:bg-slate-900 text-white font-bold text-xs transition-all cursor-pointer"
                    >
                      Tutup
                    </button>
                  </div>
                </div>
              </div>
            );
          })(),
          document.body
        )}

      {/* Modal Kelola & Refresh Cache Master Permanen (Khusus Administrator) */}
      {isMasterCacheModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[100000] flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs overflow-y-auto animate-fade-in"
            onClick={(e) => {
              if (e.target === e.currentTarget && !refreshingMasterTarget) {
                setIsMasterCacheModalOpen(false);
              }
            }}
          >
            <div
              className="bg-white w-full max-w-2xl rounded-3xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh] my-auto animate-in fade-in zoom-in-95 duration-150"
              onClick={(e) => e.stopPropagation()}
              id="admin-master-cache-modal"
            >
              {/* Header */}
              <div className="bg-gradient-to-r from-teal-700 to-emerald-700 p-4 sm:p-5 text-white flex items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                    <Layers className="w-5 h-5 text-white" />
                  </div>
                  <div>
                    <h3 className="font-display font-bold text-sm sm:text-base">
                      Cache Master Permanen Server
                    </h3>
                    <p className="text-[11px] text-teal-100">
                      Refresh manual khusus Administrator setelah perubahan SiteID, Users, atau struktur tab di Google Sheets.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => !refreshingMasterTarget && setIsMasterCacheModalOpen(false)}
                  disabled={Boolean(refreshingMasterTarget)}
                  className="text-white/80 hover:text-white p-1.5 rounded-lg hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-50"
                  title="Tutup"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Body */}
              <div className="p-4 sm:p-5 overflow-y-auto space-y-4 text-xs">
                <div className="p-3 rounded-2xl bg-teal-50/80 border border-teal-200 text-teal-900 flex items-start gap-2.5">
                  <Info className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
                  <div className="space-y-1 text-[11px] leading-relaxed">
                    <p className="font-bold">Cara Kerja Cache Master Permanen:</p>
                    <p>
                      Data <strong>SiteID</strong>, <strong>Users</strong>, dan <strong>Struktur Nama Tab</strong> disimpan permanen di server agar hemat kuota Google Sheets API. Perubahan <strong>Users</strong> melalui aplikasi (termasuk Device Binding &amp; Reset Device ID) tetap menyegarkan cache secara otomatis, sedangkan edit manual langsung di Google Sheets dapat disegarkan melalui tombol di bawah ini.
                    </p>
                  </div>
                </div>

                {masterCacheErr && (
                  <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    <span>{masterCacheErr}</span>
                  </div>
                )}

                {masterCacheMsg && (
                  <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 flex items-start gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span>{masterCacheMsg}</span>
                  </div>
                )}

                {isLoadingMasterCache && !masterCacheStatus ? (
                  <div className="py-8 flex flex-col items-center justify-center gap-2 text-slate-500">
                    <Loader2 className="w-6 h-6 animate-spin text-teal-600" />
                    <span>Memuat status cache master...</span>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {/* 1. Sheet SiteID */}
                    <div className="p-3.5 rounded-2xl border border-slate-200 bg-slate-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                          <MapPin className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-slate-900 text-xs">Sheet SiteID</span>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                masterCacheStatus?.site.cached
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                  : 'bg-amber-50 text-amber-700 border-amber-200'
                              }`}
                            >
                              {masterCacheStatus?.site.cached
                                ? `${masterCacheStatus.site.count.toLocaleString('id-ID')} Site Tersimpan`
                                : 'Belum Dimuat'}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            {masterCacheStatus?.site.updatedAt
                              ? `Terakhir diperbarui: ${formatBackupTimestamp(new Date(masterCacheStatus.site.updatedAt).toISOString())}`
                              : 'Akan otomatis dimuat saat sinkronisasi atau klik Refresh.'}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRefreshMasterCache('site')}
                        disabled={Boolean(refreshingMasterTarget)}
                        id="btn-refresh-master-site"
                        className="px-3.5 py-2 rounded-xl bg-white hover:bg-emerald-600 hover:text-white border border-emerald-300 text-emerald-800 font-bold text-xs inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${refreshingMasterTarget === 'site' || refreshingMasterTarget === 'all' ? 'animate-spin' : ''}`} />
                        <span>{refreshingMasterTarget === 'site' ? 'Menyegarkan...' : 'Refresh SiteID'}</span>
                      </button>
                    </div>

                    {/* 2. Sheet Users */}
                    <div className="p-3.5 rounded-2xl border border-slate-200 bg-slate-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-9 h-9 rounded-xl bg-indigo-100 text-indigo-700 flex items-center justify-center shrink-0">
                          <Users className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-slate-900 text-xs">Sheet Users</span>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                masterCacheStatus?.users.cached
                                  ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                  : 'bg-amber-50 text-amber-700 border-amber-200'
                              }`}
                            >
                              {masterCacheStatus?.users.cached
                                ? `${masterCacheStatus.users.count.toLocaleString('id-ID')} Akun Tersimpan`
                                : 'Belum Dimuat'}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            {masterCacheStatus?.users.updatedAt
                              ? `Terakhir diperbarui: ${formatBackupTimestamp(new Date(masterCacheStatus.users.updatedAt).toISOString())}`
                              : 'Akan otomatis dimuat saat login/sinkronisasi atau klik Refresh.'}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRefreshMasterCache('users')}
                        disabled={Boolean(refreshingMasterTarget)}
                        id="btn-refresh-master-users"
                        className="px-3.5 py-2 rounded-xl bg-white hover:bg-indigo-600 hover:text-white border border-indigo-300 text-indigo-800 font-bold text-xs inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${refreshingMasterTarget === 'users' || refreshingMasterTarget === 'all' ? 'animate-spin' : ''}`} />
                        <span>{refreshingMasterTarget === 'users' ? 'Menyegarkan...' : 'Refresh Users'}</span>
                      </button>
                    </div>

                    {/* 3. Struktur Nama Tab */}
                    <div className="p-3.5 rounded-2xl border border-slate-200 bg-slate-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-9 h-9 rounded-xl bg-sky-100 text-sky-700 flex items-center justify-center shrink-0">
                          <FileSpreadsheet className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-slate-900 text-xs">Struktur Nama Tab</span>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                masterCacheStatus?.sheetTitles.cached
                                  ? 'bg-sky-50 text-sky-700 border-sky-200'
                                  : 'bg-amber-50 text-amber-700 border-amber-200'
                              }`}
                            >
                              {masterCacheStatus?.sheetTitles.cached
                                ? `${masterCacheStatus.sheetTitles.count} Tab Terdaftar`
                                : 'Belum Dimuat'}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            {masterCacheStatus?.sheetTitles.updatedAt
                              ? `Terakhir diperbarui: ${formatBackupTimestamp(new Date(masterCacheStatus.sheetTitles.updatedAt).toISOString())}`
                              : 'Akan otomatis dimuat saat sinkronisasi atau klik Refresh.'}
                          </p>
                          {masterCacheStatus?.sheetTitles.titles && masterCacheStatus.sheetTitles.titles.length > 0 && (
                            <p className="text-[10px] text-slate-400 mt-1 truncate" title={masterCacheStatus.sheetTitles.titles.join(', ')}>
                              Tab: {masterCacheStatus.sheetTitles.titles.join(', ')}
                            </p>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRefreshMasterCache('sheetTitles')}
                        disabled={Boolean(refreshingMasterTarget)}
                        id="btn-refresh-master-titles"
                        className="px-3.5 py-2 rounded-xl bg-white hover:bg-sky-600 hover:text-white border border-sky-300 text-sky-800 font-bold text-xs inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${refreshingMasterTarget === 'sheetTitles' || refreshingMasterTarget === 'all' ? 'animate-spin' : ''}`} />
                        <span>{refreshingMasterTarget === 'sheetTitles' ? 'Menyegarkan...' : 'Refresh Nama Tab'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Footer */}
              <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => void handleRefreshMasterCache('all')}
                  disabled={Boolean(refreshingMasterTarget)}
                  id="btn-refresh-master-all"
                  className="px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs inline-flex items-center gap-2 shadow-sm shadow-teal-200 transition-all cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${refreshingMasterTarget === 'all' ? 'animate-spin' : ''}`} />
                  <span>
                    {refreshingMasterTarget === 'all'
                      ? 'Menyegarkan Semua Cache Master...'
                      : 'Refresh Semua Cache Master'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => !refreshingMasterTarget && setIsMasterCacheModalOpen(false)}
                  disabled={Boolean(refreshingMasterTarget)}
                  className="px-5 py-2 rounded-xl bg-slate-800 hover:bg-slate-900 text-white font-bold text-xs transition-all cursor-pointer disabled:opacity-50"
                >
                  Tutup
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
