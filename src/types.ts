/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export enum Role {
  USER = 'USER',
  MANAGER = 'MANAGER',
  FINANCE = 'FINANCE',
  DIREKTUR = 'DIREKTUR',
  ADMINISTRATOR = 'ADMINISTRATOR'
}

export enum RequestStatus {
  PENDING_APPROVAL = 'PENDING_APPROVAL', // Waiting for Manager Review
  PARTIALLY_APPROVED = 'PARTIALLY_APPROVED', // Approved partially by Manager, waiting for Admin
  APPROVED = 'APPROVED', // Fully approved by Manager, waiting for Admin transfer
  REJECTED = 'REJECTED', // Rejected by Manager
  TRANSFERRED = 'TRANSFERRED', // Transfer complete by Admin, User can report usage
  REPORTING = 'REPORTING', // User is filling usage reports, or has pending corrections
  REVIEW_MANAGER = 'REVIEW_MANAGER', // Reports submitted, waiting for Manager review
  REVIEW_ADMIN = 'REVIEW_ADMIN', // Reports approved by Manager, waiting for Admin review
  CLOSED = 'CLOSED', // All reports approved by Admin, process closed
  PENDING_TALANGAN_TRANSFER = 'PENDING_TALANGAN_TRANSFER', // Waiting for Admin to transfer/reimburse bailout funds
  PENDING_PENGAJUAN_TRANSFER = 'PENDING_PENGAJUAN_TRANSFER', // Waiting for Finance to transfer operational funds after Finance approval
  TRANSFER_BERTAHAP = 'TRANSFER_BERTAHAP', // Partial transfer made for operational funds, User can start reporting while waiting for next transfer
  CANCELLED = 'CANCELLED' // Cancelled manually by applicant
}

export enum ItemStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED'
}

export interface BudgetRequest {
  id: string; // Map to UID in Sheet
  userEmail: string;
  managerEmail: string;
  tanggalPemakaian: string;
  siteId: string;
  jumlahPengajuan: number;
  keterangan: string;
  status: RequestStatus;
  managerActionAmount: number;
  managerComment: string;
  adminActionAmount: number;
  adminComment?: string;
  createdAt: string;
  timestamp?: string;
  buktiTransferUrl?: string;
  buktiTransferFileId?: string;
  adminActionTime?: string;
  tipePengajuan?: string;
}

export interface UsageReportItem {
  id: string; // Map to ItemUID in Sheet
  requestId: string; // Map to UID
  tanggalPenggunaan: string;
  nominal: number;
  keterangan: string;
  buktiUrl: string;
  buktiFileId: string;
  statusManager: ItemStatus;
  managerComment: string;
  statusAdmin: ItemStatus;
  adminComment: string;
  updatedAt: string;
  timestamp?: string;
  isBBM?: boolean;
  platNomorKendaraan?: string;
  isGenset?: boolean;
  bbmVerified?: string;
  noTransaksiBBM?: string;
  nonBbmVerified?: string;
  nonBbmDetail?: string;
}

export interface KategoriLaporanRow {
  kategoriId: string;
  itemId: string;
  requestUid: string;
  tanggal: string;
  keterangan: string;
  nominal: number;
  kategori: string;
  sumber: 'AUTO_BBM' | 'AI_FOTO' | 'TEKS_LAPIS_1' | 'BELAJAR_MANUAL' | 'MANUAL' | string;
  status: 'SESUAI' | 'SELISIH' | 'PERLU_CEK' | string;
  updatedAt: string;
}

export interface UserProfile {
  userId?: string;
  password?: string;
  nama?: string;
  email: string;
  role: Role;
  managerEmail: string;
  divisi: string;
  subDivisi?: string;
  aksesBBM?: boolean;
  mobile?: boolean;
  deviceId?: string;
  hardwareSignature?: string;
  fotoProfile?: string;
  fotoProfileFileId?: string;
  pushSubscriptions?: string;
  isSupervisor?: boolean;
}

export interface SiteInfo {
  siteId: string;
  siteName: string;
  coordinates: string;
}

export interface UserActivity {
  id: string; // Map to ActivityID
  userEmail: string;
  tanggal: string; // YYYY-MM-DD
  createdAt: string; // Timestamp
  timestamp?: string;
  siteId: string;
  siteName: string;
  coordinatesDb: string; // From database
  coordinatesActual: string; // From real GPS
  keterangan: string;
  buktiUrl: string;
  buktiFileId?: string;
  indikasiFake?: boolean;
  fakeReason?: string;
  // Persistent AI Screen Recapture database fields
  aiRecaptureVerdict?: string; // 'AUTHENTIC' | 'SCREEN_RECAPTURE_DETECTED' | 'SUSPICIOUS' | string
  aiRecaptureConfidence?: number; // 0 - 100
  aiRecaptureSummary?: string;
  aiRecaptureIndicators?: string; // JSON array or comma-separated string
  aiRecaptureCheckedAt?: string;
  // Kendaraan Operasional (Google Sheet Activity columns T & U)
  jenisKendaraan?: string;
  platNomor?: string;
  // Jenis Kegiatan MBP (Google Sheet Activity column V: IsBackup)
  isBackup?: boolean;
  // Verifikasi Backup Genset oleh Administrator (Google Sheet Activity column W: BackupVerified)
  backupVerified?: boolean;
}

export interface ResetDeviceLog {
  id: string; // Map to LogID
  timestamp: string;
  adminEmail: string;
  adminNama: string;
  targetUserEmail: string;
  targetUserNama: string;
  oldDeviceId: string;
  keterangan: string;
}

export interface ItemReviewHistory {
  id: string; // Map to HistoryID
  itemUid: string; // Map to ItemUID
  requestUid: string; // Map to RequestUID
  timestamp: string; // YYYY-MM-DD HH:mm:ss
  actorRole: Role | string;
  actorEmail: string;
  actorNama: string;
  actionType: 'APPROVAL_MANAGER' | 'APPROVAL_DIREKTUR' | 'REVISI_MANAGER' | 'REVISI_DIREKTUR' | 'APPROVAL_FINANCE' | 'REVISI_FINANCE' | 'PERBAIKAN_USER' | 'ITEM_CREATED' | 'ITEM_DELETED' | 'PENGAJUAN_CREATED' | 'PENGAJUAN_REVISED' | 'UID_REOPENED' | 'OVERRIDE_TRANSFER_ONCE' | 'OVERRIDE_TRANSFER_REVOKED';
  status: string; // 'DISETUJUI' | 'REVISI' | 'SUBMITTED' | 'PERBAIKAN SUBMITTED' | 'DELETED'
  catatan: string;
  tanggalPenggunaan: string;
  nominal: number;
  keterangan: string;
  buktiFileId?: string;
  buktiUrl?: string;
}

/**
 * Normalizes any date/timestamp string or Date object into uniform YYYY-MM-DD HH:mm:ss format
 */
export function formatTimestamp(tsInput?: string | Date | null): string {
  if (!tsInput) return '';
  if (tsInput instanceof Date) {
    if (isNaN(tsInput.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${tsInput.getFullYear()}-${pad(tsInput.getMonth() + 1)}-${pad(tsInput.getDate())} ${pad(tsInput.getHours())}:${pad(tsInput.getMinutes())}:${pad(tsInput.getSeconds())}`;
  }

  const str = String(tsInput).trim();
  if (!str) return '';

  // 1. If string is already in YYYY-MM-DD HH:mm:ss format
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(str)) {
    return str;
  }

  // 2. Direct Date parsing (e.g. ISO strings)
  const dDirect = new Date(str);
  if (!isNaN(dDirect.getTime())) {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${dDirect.getFullYear()}-${pad(dDirect.getMonth() + 1)}-${pad(dDirect.getDate())} ${pad(dDirect.getHours())}:${pad(dDirect.getMinutes())}:${pad(dDirect.getSeconds())}`;
  }

  // 3. Handle YYYY-MM-DD HH:mm:ss without space or ISO format
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    const d = new Date(str.replace(' ', 'T'));
    if (!isNaN(d.getTime())) {
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
  }

  // 4. Handle DD/MM/YYYY or D/M/YYYY, HH.mm.ss or HH:mm:ss (id-ID locale strings)
  const match = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:[,\s]+(\d{1,2})[\.:](\d{1,2})(?:[\.:](\d{1,2}))?)?/);
  if (match) {
    const [, day, month, year, hour = '0', min = '0', sec = '0'] = match;
    const d = new Date(
      parseInt(year, 10),
      parseInt(month, 10) - 1,
      parseInt(day, 10),
      parseInt(hour, 10),
      parseInt(min, 10),
      parseInt(sec, 10)
    );
    if (!isNaN(d.getTime())) {
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
  }

  return str;
}

export type ArchiveCategoryType = 'NON_FINANCIAL' | 'FINANCIAL';
export type ArchiveScheduleMode = 'BIMONTHLY' | 'ANNUAL';

export interface ArchiveTargetFilePreview {
  year: string;
  fileName: string;
  existingArchiveSpreadsheetId?: string;
  totalRows: number;
  rowCounts: {
    pengajuan?: number;
    laporan?: number;
    itemReviewHistory?: number;
    kategoriLaporan?: number;
    activity?: number;
    resetDeviceLog?: number;
  };
}

export interface ArchiveBatchMeta {
  archiveId: string;
  type: ArchiveCategoryType;
  cutoffDate: string; // YYYY-MM-DD
  minAgeDays: number;
  executedAt: string; // YYYY-MM-DD HH:mm:ss
  executedBy: string;
  archiveSpreadsheetId: string;
  archiveFileName: string;
  archiveWebUrl: string;
  rowCounts: {
    pengajuan?: number;
    laporan?: number;
    itemReviewHistory?: number;
    kategoriLaporan?: number;
    activity?: number;
    resetDeviceLog?: number;
  };
  archivedTotalPengajuan: number;
  archivedTotalTransferred: number;
  archivedTotalClosed: number;
  carryForwardCount: number;
  carryForwardTotal: number;
  archivedClosedCount: number;
  archivedCancelledCount: number;
  zeroDiffVerified: boolean;
  status: 'COMPLETED' | 'FAILED';
  notes?: string;
}

export interface ArchiveRollupSummary {
  spreadsheetId: string;
  financialBatchCount: number;
  nonFinancialBatchCount: number;
  archivedTotalPengajuan: number;
  archivedTotalTransferred: number;
  archivedTotalClosed: number;
  totalCarryForwardAmount: number;
  archivedClosedCount: number;
  archivedCancelledCount: number;
  archivedActivityCount: number;
  lastFinancialArchiveAt?: string;
  lastNonFinancialArchiveAt?: string;
  batches: ArchiveBatchMeta[];
}

export interface ArchiveCarryForwardPreviewItem {
  userEmail: string;
  previousCarryForward?: number;
  archivedTransferred: number;
  archivedApprovedUsage: number;
  deltaBalance: number;
  consolidatedBalance?: number;
}

export interface ArchivePreviewResult {
  type: ArchiveCategoryType;
  mode?: ArchiveScheduleMode;
  targetYear?: number;
  spreadsheetId: string;
  minAgeDays: number;
  cutoffDate: string;
  targetFileName: string;
  existingArchiveSpreadsheetId?: string;
  targetFiles?: ArchiveTargetFilePreview[];
  totalRowsToArchive: number;
  rowCounts: {
    pengajuan?: number;
    laporan?: number;
    itemReviewHistory?: number;
    kategoriLaporan?: number;
    activity?: number;
    resetDeviceLog?: number;
  };
  remainingRowCounts: {
    pengajuan?: number;
    laporan?: number;
    itemReviewHistory?: number;
    kategoriLaporan?: number;
    activity?: number;
    resetDeviceLog?: number;
  };
  // Non-financial active UID protection metrics
  protectedActivityCount?: number;
  protectedActiveUidCount?: number;
  // Financial-specific preview fields
  archivedClosedCount?: number;
  archivedCancelledCount?: number;
  skippedAnomalousCount?: number;
  archivedTotalPengajuan?: number;
  archivedTotalTransferred?: number;
  archivedTotalClosed?: number;
  carryForwardItems?: ArchiveCarryForwardPreviewItem[];
  carryForwardTotal?: number; // Net delta for this batch (keeps ArchiveMeta Opsi B roll-up exact)
  existingCarryForwardRowCount?: number;
  existingCarryForwardTotal?: number;
  consolidatedCarryForwardCount?: number;
  consolidatedCarryForwardTotal?: number;
  zeroDiffVerified?: boolean;
  maxUserBalanceDiff?: number;
  globalSelisihBefore?: number;
  globalSelisihAfter?: number;
  sampleUids?: string[];
  warnings?: string[];
}

export interface ArchiveExecuteResult {
  success: boolean;
  batch: ArchiveBatchMeta;
  batches?: ArchiveBatchMeta[];
  summary: ArchiveRollupSummary;
  warnings?: string[];
}

export interface ArchivedBudgetRequestRecord extends BudgetRequest {
  isArchived: true;
  archiveId: string;
  archiveSpreadsheetId: string;
  archiveFileName: string;
  archiveCutoffDate: string;
}

export interface ArchivedActivityRecord extends UserActivity {
  isArchived: true;
  archiveId: string;
  archiveSpreadsheetId: string;
  archiveFileName: string;
}

// ==========================================
// ORPHAN DATA CLEANUP & EMPTY ROW COMPACTION TYPES
// ==========================================

export type OrphanCleanupTabKey =
  | 'pengajuan'
  | 'laporan'
  | 'itemReviewHistory'
  | 'kategoriLaporan'
  | 'activity'
  | 'resetDeviceLog';

export interface OrphanCleanupOptions {
  cleanLaporanOrphansSafe: boolean;
  includeBalanceImpactingLaporanOrphans: boolean;
  cleanItemReviewHistoryOrphans: boolean;
  cleanKategoriLaporanOrphans: boolean;
  compactEmptyRows: boolean;
  cleanExactDuplicates: boolean;
  trimTrailingEmptyRows: boolean;
}

export interface OrphanLaporanSample {
  rowNumber: number;
  itemId: string;
  requestId: string;
  tanggal: string;
  nominal: number;
  keterangan: string;
  statusManager: string;
  statusAdmin: string;
  impactsBalance: boolean;
}

export interface OrphanSampleRow {
  rowNumber: number;
  primaryId: string;
  refId: string;
  summary: string;
  tabTitle?: string;
}

export interface OrphanTabCleanupSummary {
  key: OrphanCleanupTabKey;
  tabTitle: string;
  exists: boolean;
  totalRowsBefore: number;
  validDataRowsBefore: number;
  emptyMiddleRows: number;
  exactDuplicateRows: number;
  orphanSafeRows: number;
  orphanBalanceImpactingRows: number;
  orphanBalanceImpactingNominal: number;
  partialWarningRows: number;
  gridRowCountBefore: number;
  gridColumnCount: number;
  trailingEmptyRowsExcess: number;
  trailingEmptyRowsToTrim: number;
  estimatedCellsFreed: number;
  rowsToRemoveWithCurrentOptions: number;
  rowsRemainingAfter: number;
  estimatedWriteRequests: number;
  willModify: boolean;
}

export interface OrphanCleanupPreviewResult {
  spreadsheetId: string;
  scannedAt: string;
  pengajuanValidUidCount: number;
  laporanValidItemCount: number;
  options: OrphanCleanupOptions;
  tabs: OrphanTabCleanupSummary[];
  totals: {
    emptyMiddleRows: number;
    exactDuplicateRows: number;
    laporanOrphanSafe: number;
    laporanOrphanBalanceImpacting: number;
    laporanOrphanBalanceImpactingNominal: number;
    itemReviewHistoryOrphans: number;
    kategoriLaporanOrphans: number;
    partialWarningRows: number;
    trailingEmptyRowsExcess: number;
    trailingEmptyRowsToTrim: number;
    estimatedCellsFreed: number;
    totalRowsToRemove: number;
    tabsToModify: number;
    estimatedWriteRequests: number;
  };
  samples: {
    laporanSafe: OrphanLaporanSample[];
    laporanBalanceImpacting: OrphanLaporanSample[];
    itemReviewHistory: OrphanSampleRow[];
    kategoriLaporan: OrphanSampleRow[];
    exactDuplicates: OrphanSampleRow[];
  };
  warnings: string[];
}

export interface OrphanCleanupExecuteTabResult {
  key: OrphanCleanupTabKey;
  tabTitle: string;
  modified: boolean;
  removedOrphans: number;
  removedEmptyRows: number;
  removedExactDuplicates: number;
  trimmedTrailingEmptyRows: number;
  freedCells: number;
  remainingDataRows: number;
  writeRequestsUsed: number;
  strategy: 'NONE' | 'DELETE_DIMENSION' | 'CHUNKED_REWRITE';
}

export interface OrphanCleanupExecuteResult {
  success: boolean;
  spreadsheetId: string;
  executedAt: string;
  executedBy: string;
  options: OrphanCleanupOptions;
  totalOrphansRemoved: number;
  totalEmptyRowsRemoved: number;
  totalExactDuplicatesRemoved: number;
  totalTrailingEmptyRowsTrimmed: number;
  totalCellsFreed: number;
  totalRowsRemoved: number;
  totalWriteRequestsUsed: number;
  modifiedTabCount: number;
  tabs: OrphanCleanupExecuteTabResult[];
  warnings: string[];
}



