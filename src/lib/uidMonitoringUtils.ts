import { BudgetRequest, UsageReportItem, UserProfile, Role, RequestStatus } from '../types';

export const USER_MURNI_MAX_UNREPORTED_UIDS = 0;

export const isBbmRequest = (r: BudgetRequest): boolean => {
  const reqId = (r.id || '').toUpperCase();
  const siteId = (r.siteId || '').toUpperCase();
  const siteName = ((r as any).siteName || '').toUpperCase();
  const ket = (r.keterangan || '').toUpperCase();
  return (
    reqId.startsWith('BBMDS') ||
    reqId.startsWith('BBM_DURENSAWIT') ||
    reqId.startsWith('TFDS') ||
    siteId === 'OPT-DUREN SAWIT' ||
    siteId === 'BBM DUREN SAWIT' ||
    siteName.includes('DUREN SAWIT') ||
    ket.includes('DUREN SAWIT')
  );
};

/**
 * Returns the transferred amount of a request (falls back to jumlahPengajuan if adminActionAmount is 0).
 */
export function getRequestTransferredAmount(r: BudgetRequest): number {
  const adminAmt = Number(r.adminActionAmount) || 0;
  if (adminAmt > 0) return adminAmt;
  return Number(r.jumlahPengajuan) || 0;
}

/**
 * Sums total transferred amount across a list of unreported UIDs.
 */
export function getUnreportedTransferredTotal(unreportedUids: BudgetRequest[]): number {
  return unreportedUids.reduce((sum, r) => sum + getRequestTransferredAmount(r), 0);
}

/**
 * Returns list of requests for a user that:
 * - Already transferred (TRANSFERRED, TRANSFER_BERTAHAP, or adminActionAmount > 0)
 * - Not cancelled, not rejected, not closed, not BBM Duren Sawit
 * - NOT reported yet (0 items in usageItems)
 */
export function getUnreportedTransferredRequests(
  userEmail: string,
  requests: BudgetRequest[],
  usageItems: UsageReportItem[]
): BudgetRequest[] {
  const emailLower = (userEmail || '').trim().toLowerCase();
  if (!emailLower) return [];

  return requests.filter(r => {
    if ((r.userEmail || '').trim().toLowerCase() !== emailLower) return false;
    if (isBbmRequest(r)) return false;
    if (r.status === RequestStatus.CLOSED || r.status === RequestStatus.CANCELLED || r.status === RequestStatus.REJECTED) return false;

    const isTransferred =
      r.status === RequestStatus.TRANSFERRED ||
      r.status === RequestStatus.TRANSFER_BERTAHAP ||
      (typeof r.adminActionAmount === 'number' && r.adminActionAmount > 0);

    if (!isTransferred) return false;

    const reqIdUpper = (r.id || '').trim().toUpperCase();
    const hasReportItem = usageItems.some(i => (i.requestId || '').trim().toUpperCase() === reqIdUpper);
    return !hasReportItem;
  });
}

/**
 * Returns list of requests for a user that:
 * - Already reported (at least 1 item in usageItems)
 * - Not closed, not cancelled, not rejected, not BBM Duren Sawit
 */
export function getReportedUnclosedRequests(
  userEmail: string,
  requests: BudgetRequest[],
  usageItems: UsageReportItem[]
): BudgetRequest[] {
  const emailLower = (userEmail || '').trim().toLowerCase();
  if (!emailLower) return [];

  return requests.filter(r => {
    if ((r.userEmail || '').trim().toLowerCase() !== emailLower) return false;
    if (isBbmRequest(r)) return false;
    if (r.status === RequestStatus.CLOSED || r.status === RequestStatus.CANCELLED || r.status === RequestStatus.REJECTED) return false;

    const reqIdUpper = (r.id || '').trim().toUpperCase();
    const hasReportItem = usageItems.some(i => (i.requestId || '').trim().toUpperCase() === reqIdUpper);
    return hasReportItem;
  });
}

export interface UserMurniBlockEvaluation {
  isBlocked: boolean;
  isBlockedByCount: boolean;
  isBlockedByAmount: boolean;
  isBlockedByQueue?: boolean;
  count: number;
  totalTransferredAmount: number;
  blockReasonShort: string;
}

const isTalanganLikeRequest = (r: BudgetRequest): boolean => {
  const id = (r.id || '').toUpperCase();
  const tipe = (r.tipePengajuan || '').toUpperCase();
  const ket = (r.keterangan || '').toUpperCase();
  return id.startsWith('OPT-') || tipe === 'DANA_TALANGAN' || ket.startsWith('[DANA TALANGAN]');
};

const isTransferredRequest = (r: BudgetRequest): boolean =>
  r.status === RequestStatus.TRANSFERRED ||
  r.status === RequestStatus.TRANSFER_BERTAHAP ||
  (typeof r.adminActionAmount === 'number' && r.adminActionAmount > 0);

/**
 * Returns non-BBM requests (including OPT- Dana Talangan) owned by a User Murni
 * that are currently active/queued awaiting approval or transfer (preventing multiple
 * requests from piling up before the first one is transferred & reported).
 */
export function getQueuedActiveRequestsForUserMurni(
  userEmail: string,
  requests: BudgetRequest[],
  _usageItems?: UsageReportItem[],
  excludeRequestId?: string
): BudgetRequest[] {
  const emailLower = (userEmail || '').trim().toLowerCase();
  if (!emailLower) return [];

  const excludeUpper = (excludeRequestId || '').trim().toUpperCase();

  const QUEUED_STATUSES = new Set<RequestStatus>([
    RequestStatus.PENDING_APPROVAL,
    RequestStatus.PARTIALLY_APPROVED,
    RequestStatus.APPROVED,
    RequestStatus.PENDING_PENGAJUAN_TRANSFER,
    RequestStatus.PENDING_TALANGAN_TRANSFER
  ]);

  return requests.filter(r => {
    if ((r.userEmail || '').trim().toLowerCase() !== emailLower) return false;
    if (excludeUpper && (r.id || '').trim().toUpperCase() === excludeUpper) return false;
    if (isBbmRequest(r)) return false;
    if (
      r.status === RequestStatus.CLOSED ||
      r.status === RequestStatus.CANCELLED ||
      r.status === RequestStatus.REJECTED
    ) {
      return false;
    }

    // Already transferred requests are evaluated by getUnreportedTransferredRequests
    if (isTransferredRequest(r)) return false;

    if (QUEUED_STATUSES.has(r.status)) return true;

    // Dana Talangan (OPT-) starts directly in REPORTING (then REVIEW_MANAGER / REVIEW_ADMIN)
    // before any transfer occurs; include it so User Murni cannot stack OP- or OPT- requests.
    if (
      isTalanganLikeRequest(r) &&
      (r.status === RequestStatus.REPORTING ||
        r.status === RequestStatus.REVIEW_MANAGER ||
        r.status === RequestStatus.REVIEW_ADMIN)
    ) {
      return true;
    }

    return false;
  });
}

/**
 * Evaluates blocking thresholds for User Murni:
 * Blocked strictly if unreported UIDs >= 1 (total transfer amount threshold > Rp 300.000 is disabled).
 */
export function evaluateUserMurniBlocking(unreportedUids: BudgetRequest[]): UserMurniBlockEvaluation {
  const count = unreportedUids.length;
  const totalTransferredAmount = getUnreportedTransferredTotal(unreportedUids);
  const isBlockedByCount = count > USER_MURNI_MAX_UNREPORTED_UIDS;
  const isBlockedByAmount = false;
  const isBlocked = isBlockedByCount;

  const blockReasonShort = isBlockedByCount ? '≥ 1 UID' : '';

  return {
    isBlocked,
    isBlockedByCount,
    isBlockedByAmount,
    count,
    totalTransferredAmount,
    blockReasonShort
  };
}

/**
 * Validates whether a User Murni is blocked from submitting new requests (both OP- and OPT-).
 * Rule (Opsi 3 — Upstream): Blocked if User Murni has >= 1 unreported transferred UID
 * OR >= 1 queued active non-BBM request awaiting approval/transfer (including OPT-).
 */
export function checkUserMurniSubmissionStatus(
  userProfile: UserProfile | null | undefined,
  requests: BudgetRequest[],
  usageItems: UsageReportItem[]
): UserMurniBlockEvaluation & {
  unreportedUids: BudgetRequest[];
  queuedUids: BudgetRequest[];
  queuedCount: number;
  blockingUids: BudgetRequest[];
  blockingCount: number;
  isBlockedByQueue: boolean;
} {
  if (!userProfile) {
    return {
      isBlocked: false,
      isBlockedByCount: false,
      isBlockedByAmount: false,
      isBlockedByQueue: false,
      count: 0,
      queuedCount: 0,
      blockingCount: 0,
      totalTransferredAmount: 0,
      blockReasonShort: '',
      unreportedUids: [],
      queuedUids: [],
      blockingUids: []
    };
  }

  const role = (userProfile.role || '').toUpperCase();
  // Pembatasan secara ketat hanya berlaku bagi Role USER (User Murni)
  if (role !== Role.USER && role !== 'USER') {
    return {
      isBlocked: false,
      isBlockedByCount: false,
      isBlockedByAmount: false,
      isBlockedByQueue: false,
      count: 0,
      queuedCount: 0,
      blockingCount: 0,
      totalTransferredAmount: 0,
      blockReasonShort: '',
      unreportedUids: [],
      queuedUids: [],
      blockingUids: []
    };
  }

  const unreportedUids = getUnreportedTransferredRequests(userProfile.email, requests, usageItems);
  const queuedUids = getQueuedActiveRequestsForUserMurni(userProfile.email, requests, usageItems);
  const evaluation = evaluateUserMurniBlocking(unreportedUids);
  const isBlockedByQueue = queuedUids.length > 0;
  const isBlocked = evaluation.isBlocked || isBlockedByQueue;

  const seenIds = new Set<string>();
  const blockingUids: BudgetRequest[] = [];
  for (const r of [...unreportedUids, ...queuedUids]) {
    const key = (r.id || '').trim().toUpperCase();
    if (key && !seenIds.has(key)) {
      seenIds.add(key);
      blockingUids.push(r);
    }
  }

  const blockReasonShort = evaluation.isBlockedByCount
    ? '≥ 1 UID Belum Lapor'
    : isBlockedByQueue
      ? '≥ 1 Pengajuan Aktif'
      : '';

  return {
    ...evaluation,
    isBlocked,
    isBlockedByQueue,
    blockReasonShort,
    unreportedUids,
    queuedUids,
    queuedCount: queuedUids.length,
    blockingUids,
    blockingCount: blockingUids.length
  };
}

export interface UserMurniTransferGuardResult {
  isBlocked: boolean;
  count: number;
  otherUnreportedUids: BudgetRequest[];
  reason: string;
}

/**
 * Downstream guard (Opsi 3 — Hilir) for Finance Transfer & Manager/Finance Approval:
 * Blocks approving or transferring a new request for a User Murni if they ALREADY have
 * >= 1 OTHER non-BBM request that is transferred and unreported (0 report items).
 * Excludes the current request ID itself so partial transfers (TRANSFER_BERTAHAP)
 * on the same UID can still be completed.
 */
export function checkUserMurniTransferGuard(
  requesterProfile: UserProfile | null | undefined,
  targetRequest: BudgetRequest | null | undefined,
  allRequests: BudgetRequest[],
  usageItems: UsageReportItem[]
): UserMurniTransferGuardResult {
  if (!requesterProfile || !targetRequest) {
    return { isBlocked: false, count: 0, otherUnreportedUids: [], reason: '' };
  }

  const role = (requesterProfile.role || '').toUpperCase();
  if (role !== Role.USER && role !== 'USER') {
    return { isBlocked: false, count: 0, otherUnreportedUids: [], reason: '' };
  }

  if (isBbmRequest(targetRequest)) {
    return { isBlocked: false, count: 0, otherUnreportedUids: [], reason: '' };
  }

  const targetIdUpper = (targetRequest.id || '').trim().toUpperCase();
  const otherUnreportedUids = getUnreportedTransferredRequests(
    requesterProfile.email,
    allRequests,
    usageItems
  ).filter(r => (r.id || '').trim().toUpperCase() !== targetIdUpper);

  if (otherUnreportedUids.length === 0) {
    return { isBlocked: false, count: 0, otherUnreportedUids: [], reason: '' };
  }

  const uidList = otherUnreportedUids.map(r => r.id).join(', ');
  return {
    isBlocked: true,
    count: otherUnreportedUids.length,
    otherUnreportedUids,
    reason: `Dibatasi Aturan User Murni: ${requesterProfile.nama || requesterProfile.email} masih memiliki ${otherUnreportedUids.length} UID sudah ditransfer yang belum dilaporkan (${uidList}). Selesaikan laporan nota pada UID tersebut terlebih dahulu.`
  };
}
