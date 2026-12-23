import { BudgetRequest, UsageReportItem, UserProfile, Role, RequestStatus, ItemReviewHistory } from '../types.js';

export const USER_MURNI_MAX_UNREPORTED_UIDS = 0;

/**
 * Returns true if the user profile has IsSupervisor = TRUE (Column P in Users sheet).
 * USER-SUPERVISOR keeps Role.USER and reports to MANAGER, but is exempt from UID transfer restrictions.
 */
export function isSupervisorUser(profile: UserProfile | null | undefined): boolean {
  if (!profile) return false;
  const raw: unknown = profile.isSupervisor;
  if (raw === true) return true;
  if (typeof raw === 'string') {
    const norm = raw.trim().toUpperCase();
    return ['TRUE', 'YA', 'YES', '1', 'BENAR', 'Y', 'AKTIF', 'ACTIVE', 'CENTANG', 'V', '✓'].includes(norm);
  }
  if (typeof raw === 'number') return raw === 1;
  return false;
}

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
  // Pembatasan secara ketat hanya berlaku bagi Role USER (User Murni) yang bukan SUPERVISOR
  if ((role !== Role.USER && role !== 'USER') || isSupervisorUser(userProfile)) {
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
  // Aturan terbaru: User Murni tetap boleh mengajukan OP- atau OPT- selama belum memiliki
  // UID berstatus TRANSFERRED (non-BBM) yang belum dilaporkan. Antrean belum ditransfer tidak memblokir.
  const isBlockedByQueue = false;
  const isBlocked = evaluation.isBlocked;

  const blockReasonShort = evaluation.isBlockedByCount ? '≥ 1 UID Belum Lapor' : '';

  return {
    ...evaluation,
    isBlocked,
    isBlockedByQueue,
    blockReasonShort,
    unreportedUids,
    queuedUids,
    queuedCount: queuedUids.length,
    blockingUids: unreportedUids,
    blockingCount: unreportedUids.length
  };
}

export const OVERRIDE_EXPIRES_PREFIX = 'OVERRIDE_EXPIRES_AT:';

export type UserMurniTransferOverrideStatus = 'ACTIVE' | 'USED' | 'EXPIRED' | 'REVOKED';

export interface UserMurniTransferOverrideInfo {
  isActive: boolean;
  status: UserMurniTransferOverrideStatus;
  overrideId: string;
  requestUid: string;
  grantedByNama: string;
  grantedByEmail: string;
  grantedAt: string;
  grantedAtMs: number;
  reason: string;
  expiresAtMs: number | null;
  expiresAtLabel: string;
  revokedByNama?: string;
  revokedAt?: string;
  revokeReason?: string;
}

export interface UserMurniTransferGuardResult {
  isBlocked: boolean;
  isOverridden?: boolean;
  overrideInfo?: UserMurniTransferOverrideInfo | null;
  count: number;
  otherUnreportedUids: BudgetRequest[];
  reason: string;
}

export interface OverrideTargetCandidate {
  request: BudgetRequest;
  requesterProfile: UserProfile;
  otherUnreportedUids: BudgetRequest[];
  latestOverride: UserMurniTransferOverrideInfo | null;
}

export interface OverrideHistorySummary {
  requestUid: string;
  request: BudgetRequest | null;
  requesterProfile: UserProfile | null;
  overrideInfo: UserMurniTransferOverrideInfo;
}

/**
 * Encodes optional expiry epoch (ms) into ItemReviewHistory.keterangan so Google Sheets
 * date/locale formatting can never corrupt expiration checks.
 */
export function encodeOverrideExpiryKeterangan(
  expiresAtMs: number | null | undefined,
  requestKeterangan?: string
): string {
  const cleanKet = String(requestKeterangan || '').replace(/OVERRIDE_EXPIRES_AT:(?:\d+|NONE)\s*\|?\s*/gi, '').trim();
  const validMs = typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs) && expiresAtMs > 0
    ? Math.floor(expiresAtMs)
    : null;
  const tag = validMs ? `${OVERRIDE_EXPIRES_PREFIX}${validMs}` : `${OVERRIDE_EXPIRES_PREFIX}NONE`;
  return cleanKet ? `${tag} | ${cleanKet}` : tag;
}

/**
 * Extracts expiration epoch (ms) from ItemReviewHistory.keterangan, or null if no expiry.
 */
export function parseOverrideExpiryMs(keterangan?: string | null): number | null {
  if (!keterangan) return null;
  const match = String(keterangan).match(/OVERRIDE_EXPIRES_AT:(\d+)/i);
  if (!match) return null;
  const ms = Number(match[1]);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * Formats an expiry epoch (ms) in WIB for consistent Indonesian UI display.
 */
export function formatOverrideExpiryLabel(expiresAtMs: number | null | undefined): string {
  if (!expiresAtMs || !Number.isFinite(expiresAtMs)) return 'Tanpa batas waktu';
  try {
    return (
      new Date(expiresAtMs).toLocaleString('id-ID', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      }) + ' WIB'
    );
  } catch {
    return new Date(expiresAtMs).toISOString();
  }
}

/**
 * Converts raw OVERRIDE_EXPIRES_AT tag in history keterangan into clean Indonesian display text.
 */
export function formatOverrideKeteranganForDisplay(keterangan?: string | null): string {
  if (!keterangan) return '';
  const raw = String(keterangan);
  if (!/OVERRIDE_EXPIRES_AT:/i.test(raw)) return raw;
  const expiryMs = parseOverrideExpiryMs(raw);
  const rest = raw.replace(/OVERRIDE_EXPIRES_AT:(?:\d+|NONE)\s*\|?\s*/gi, '').trim();
  const expiryText = expiryMs ? `Batas waktu: ${formatOverrideExpiryLabel(expiryMs)}` : 'Tanpa batas waktu (1x pakai)';
  return rest ? `${expiryText} — ${rest}` : expiryText;
}

/**
 * Deterministic chronological sort timestamp (ms) for ItemReviewHistory entries.
 * Prefers embedded epoch in HIST-<13-digit-ms>-... IDs to avoid same-second ties or
 * Safari/iOS WebView Date parsing quirks.
 */
export function getHistorySortEpochMs(h: ItemReviewHistory): number {
  const idMatch = String(h.id || '').match(/^HIST-(\d{13})/);
  if (idMatch) {
    const ms = Number(idMatch[1]);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const ts = String(h.timestamp || '').trim();
  if (!ts) return 0;
  // Normalize "YYYY-MM-DD HH:mm:ss" into ISO-like string interpreted as Asia/Jakarta (+07:00)
  const ymdHmsMatch = ts.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
  if (ymdHmsMatch) {
    const timePart = ymdHmsMatch[2].length === 5 ? `${ymdHmsMatch[2]}:00` : ymdHmsMatch[2];
    const parsed = Date.parse(`${ymdHmsMatch[1]}T${timePart}+07:00`);
    if (Number.isFinite(parsed)) return parsed;
  }
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

const POST_TRANSFER_STATUSES = new Set<RequestStatus>([
  RequestStatus.TRANSFERRED,
  RequestStatus.TRANSFER_BERTAHAP,
  RequestStatus.REPORTING,
  RequestStatus.REVIEW_MANAGER,
  RequestStatus.REVIEW_ADMIN,
  RequestStatus.CLOSED
]);

function isRequestAlreadyTransferredOrFinal(req: BudgetRequest | null | undefined): boolean {
  if (!req) return false;
  if (POST_TRANSFER_STATUSES.has(req.status)) return true;
  if (typeof req.adminActionAmount === 'number' && req.adminActionAmount > 0) return true;
  return false;
}

function isTransferExecutionHistory(h: ItemReviewHistory): boolean {
  if ((h.actionType || '').toString().toUpperCase() !== 'APPROVAL_FINANCE') return false;
  const st = (h.status || '').toString().toUpperCase();
  return st === 'TRANSFERRED' || st === 'TRANSFER_BERTAHAP' || st === 'CLOSED';
}

function buildOverrideInfoFromGroup(
  requestUid: string,
  targetRequest: BudgetRequest | null | undefined,
  overrideLogs: ItemReviewHistory[],
  allReqHistories: ItemReviewHistory[],
  nowMs: number
): UserMurniTransferOverrideInfo | null {
  if (overrideLogs.length === 0) return null;

  // Sort ascending so latest event is last
  const sorted = [...overrideLogs].sort((a, b) => getHistorySortEpochMs(a) - getHistorySortEpochMs(b));
  const latest = sorted[sorted.length - 1];
  const latestGrant = [...sorted].reverse().find(h => h.actionType === 'OVERRIDE_TRANSFER_ONCE') || latest;

  const grantMs = getHistorySortEpochMs(latestGrant);
  const expiresAtMs = parseOverrideExpiryMs(latestGrant.keterangan);
  const expiresAtLabel = formatOverrideExpiryLabel(expiresAtMs);

  const baseInfo: Omit<UserMurniTransferOverrideInfo, 'isActive' | 'status'> = {
    overrideId: latestGrant.id,
    requestUid,
    grantedByNama: latestGrant.actorNama || latestGrant.actorEmail || 'Administrator',
    grantedByEmail: latestGrant.actorEmail || '',
    grantedAt: latestGrant.timestamp || '',
    grantedAtMs: grantMs,
    reason: (latestGrant.catatan || '').trim(),
    expiresAtMs,
    expiresAtLabel
  };

  if (latest.actionType === 'OVERRIDE_TRANSFER_REVOKED') {
    return {
      ...baseInfo,
      isActive: false,
      status: 'REVOKED',
      revokedByNama: latest.actorNama || latest.actorEmail || 'Administrator',
      revokedAt: latest.timestamp || '',
      revokeReason: (latest.catatan || '').trim()
    };
  }

  // Check if single-use override has already been consumed by a transfer on this UID
  const hasTransferLogAfterGrant = allReqHistories.some(
    h => isTransferExecutionHistory(h) && getHistorySortEpochMs(h) >= grantMs
  );
  if (isRequestAlreadyTransferredOrFinal(targetRequest) || hasTransferLogAfterGrant) {
    return {
      ...baseInfo,
      isActive: false,
      status: 'USED'
    };
  }

  // Check if optional expiration has passed
  if (expiresAtMs !== null && nowMs > expiresAtMs) {
    return {
      ...baseInfo,
      isActive: false,
      status: 'EXPIRED'
    };
  }

  return {
    ...baseInfo,
    isActive: true,
    status: 'ACTIVE'
  };
}

/**
 * Returns the latest ADMINISTRATOR-issued single-use transfer exception for a specific UID
 * (whether ACTIVE, USED, EXPIRED, or REVOKED).
 */
export function getLatestUserMurniTransferOverride(
  targetRequest: BudgetRequest | null | undefined,
  histories: ItemReviewHistory[] = [],
  nowMs: number = Date.now()
): UserMurniTransferOverrideInfo | null {
  if (!targetRequest || !Array.isArray(histories) || histories.length === 0) return null;
  const targetIdUpper = (targetRequest.id || '').trim().toUpperCase();
  if (!targetIdUpper) return null;

  const matchingLogs = histories.filter(
    h => (h.requestUid || '').trim().toUpperCase() === targetIdUpper
  );
  const overrideLogs = matchingLogs.filter(
    h =>
      (h.actionType === 'OVERRIDE_TRANSFER_ONCE' || h.actionType === 'OVERRIDE_TRANSFER_REVOKED') &&
      (h.actorRole || '').toString().trim().toUpperCase() === 'ADMINISTRATOR'
  );

  return buildOverrideInfoFromGroup(targetRequest.id, targetRequest, overrideLogs, matchingLogs, nowMs);
}

/**
 * Returns the active (non-expired, unused, unrevoked) ADMINISTRATOR override for a UID, or null.
 */
export function getActiveUserMurniTransferOverride(
  targetRequest: BudgetRequest | null | undefined,
  histories: ItemReviewHistory[] = [],
  nowMs: number = Date.now()
): UserMurniTransferOverrideInfo | null {
  const latest = getLatestUserMurniTransferOverride(targetRequest, histories, nowMs);
  return latest && latest.isActive ? latest : null;
}

/**
 * Lists all pending non-BBM User Murni requests that are currently blocked from Finance Transfer
 * (eligible for Administrator single-use unblock). Excludes requests that already have an active override.
 */
export function getOverrideTargetCandidates(
  profiles: UserProfile[] = [],
  requests: BudgetRequest[] = [],
  usageItems: UsageReportItem[] = [],
  histories: ItemReviewHistory[] = [],
  nowMs: number = Date.now()
): OverrideTargetCandidate[] {
  const profileMap = new Map<string, UserProfile>();
  for (const p of profiles) {
    const emailKey = (p.email || '').trim().toLowerCase();
    if (emailKey && !profileMap.has(emailKey)) profileMap.set(emailKey, p);
  }

  const results: OverrideTargetCandidate[] = [];
  for (const req of requests) {
    if (!req || !req.id) continue;
    if (isBbmRequest(req)) continue;
    if (
      req.status === RequestStatus.CLOSED ||
      req.status === RequestStatus.CANCELLED ||
      req.status === RequestStatus.REJECTED ||
      isRequestAlreadyTransferredOrFinal(req)
    ) {
      continue;
    }

    const profile = profileMap.get((req.userEmail || '').trim().toLowerCase());
    if (!profile) continue;
    const roleUpper = (profile.role || '').toUpperCase();
    if ((roleUpper !== Role.USER && roleUpper !== 'USER') || isSupervisorUser(profile)) continue;

    const targetIdUpper = (req.id || '').trim().toUpperCase();
    const otherUnreportedUids = getUnreportedTransferredRequests(profile.email, requests, usageItems).filter(
      r => (r.id || '').trim().toUpperCase() !== targetIdUpper
    );
    if (otherUnreportedUids.length === 0) continue;

    const latestOverride = getLatestUserMurniTransferOverride(req, histories, nowMs);
    if (latestOverride?.isActive) continue;

    results.push({
      request: req,
      requesterProfile: profile,
      otherUnreportedUids,
      latestOverride
    });
  }

  return results.sort((a, b) => {
    const tA = (a.request.timestamp || a.request.createdAt || a.request.tanggalPemakaian || '');
    const tB = (b.request.timestamp || b.request.createdAt || b.request.tanggalPemakaian || '');
    return tB.localeCompare(tA);
  });
}

/**
 * Returns summaries of all UIDs that have ever received an Administrator single-use transfer exception.
 */
export function getAllUserMurniOverrideSummaries(
  profiles: UserProfile[] = [],
  requests: BudgetRequest[] = [],
  usageItems: UsageReportItem[] = [],
  histories: ItemReviewHistory[] = [],
  nowMs: number = Date.now()
): OverrideHistorySummary[] {
  void usageItems;
  if (!Array.isArray(histories) || histories.length === 0) return [];

  const profileMap = new Map<string, UserProfile>();
  for (const p of profiles) {
    const emailKey = (p.email || '').trim().toLowerCase();
    if (emailKey && !profileMap.has(emailKey)) profileMap.set(emailKey, p);
  }

  const reqMap = new Map<string, BudgetRequest>();
  for (const r of requests) {
    const idKey = (r.id || '').trim().toUpperCase();
    if (idKey && !reqMap.has(idKey)) reqMap.set(idKey, r);
  }

  const historiesByUid = new Map<string, ItemReviewHistory[]>();
  const uidsWithOverride = new Map<string, string>(); // upper -> original display UID

  for (const h of histories) {
    const uidRaw = (h.requestUid || '').trim();
    const uidUpper = uidRaw.toUpperCase();
    if (!uidUpper) continue;

    const list = historiesByUid.get(uidUpper);
    if (list) list.push(h);
    else historiesByUid.set(uidUpper, [h]);

    if (
      (h.actionType === 'OVERRIDE_TRANSFER_ONCE' || h.actionType === 'OVERRIDE_TRANSFER_REVOKED') &&
      (h.actorRole || '').toString().trim().toUpperCase() === 'ADMINISTRATOR'
    ) {
      if (!uidsWithOverride.has(uidUpper)) uidsWithOverride.set(uidUpper, uidRaw);
    }
  }

  const summaries: OverrideHistorySummary[] = [];
  for (const [uidUpper, displayUid] of uidsWithOverride.entries()) {
    const allReqHistories = historiesByUid.get(uidUpper) || [];
    const overrideLogs = allReqHistories.filter(
      h =>
        (h.actionType === 'OVERRIDE_TRANSFER_ONCE' || h.actionType === 'OVERRIDE_TRANSFER_REVOKED') &&
        (h.actorRole || '').toString().trim().toUpperCase() === 'ADMINISTRATOR'
    );
    const req = reqMap.get(uidUpper) || null;
    const info = buildOverrideInfoFromGroup(req?.id || displayUid, req, overrideLogs, allReqHistories, nowMs);
    if (!info) continue;
    const requesterProfile = req ? profileMap.get((req.userEmail || '').trim().toLowerCase()) || null : null;
    summaries.push({
      requestUid: req?.id || displayUid,
      request: req,
      requesterProfile,
      overrideInfo: info
    });
  }

  const statusRank: Record<UserMurniTransferOverrideStatus, number> = {
    ACTIVE: 0,
    EXPIRED: 1,
    USED: 2,
    REVOKED: 3
  };
  return summaries.sort((a, b) => {
    const rankDiff = statusRank[a.overrideInfo.status] - statusRank[b.overrideInfo.status];
    if (rankDiff !== 0) return rankDiff;
    return b.overrideInfo.grantedAtMs - a.overrideInfo.grantedAtMs;
  });
}

/**
 * Downstream guard (Opsi 3 — Hilir) for Finance Transfer & Manager/Finance Approval:
 * Blocks transferring a new request for a User Murni if they ALREADY have
 * >= 1 OTHER non-BBM request that is transferred and unreported (0 report items),
 * UNLESS an active single-use ADMINISTRATOR exception (Opsi A) exists for this exact UID.
 * Excludes the current request ID itself so partial transfers (TRANSFER_BERTAHAP)
 * on the same UID can still be completed.
 */
export function checkUserMurniTransferGuard(
  requesterProfile: UserProfile | null | undefined,
  targetRequest: BudgetRequest | null | undefined,
  allRequests: BudgetRequest[],
  usageItems: UsageReportItem[],
  histories: ItemReviewHistory[] = [],
  nowMs: number = Date.now()
): UserMurniTransferGuardResult {
  if (!requesterProfile || !targetRequest) {
    return { isBlocked: false, isOverridden: false, overrideInfo: null, count: 0, otherUnreportedUids: [], reason: '' };
  }

  const role = (requesterProfile.role || '').toUpperCase();
  if ((role !== Role.USER && role !== 'USER') || isSupervisorUser(requesterProfile)) {
    return { isBlocked: false, isOverridden: false, overrideInfo: null, count: 0, otherUnreportedUids: [], reason: '' };
  }

  if (isBbmRequest(targetRequest)) {
    return { isBlocked: false, isOverridden: false, overrideInfo: null, count: 0, otherUnreportedUids: [], reason: '' };
  }

  const targetIdUpper = (targetRequest.id || '').trim().toUpperCase();
  const otherUnreportedUids = getUnreportedTransferredRequests(
    requesterProfile.email,
    allRequests,
    usageItems
  ).filter(r => (r.id || '').trim().toUpperCase() !== targetIdUpper);

  if (otherUnreportedUids.length === 0) {
    return { isBlocked: false, isOverridden: false, overrideInfo: null, count: 0, otherUnreportedUids: [], reason: '' };
  }

  const latestOverride = getLatestUserMurniTransferOverride(targetRequest, histories, nowMs);
  if (latestOverride?.isActive) {
    return {
      isBlocked: false,
      isOverridden: true,
      overrideInfo: latestOverride,
      count: otherUnreportedUids.length,
      otherUnreportedUids,
      reason: ''
    };
  }

  const uidList = otherUnreportedUids.map(r => r.id).join(', ');
  const expiredNote =
    latestOverride?.status === 'EXPIRED'
      ? ` Pengecualian sebelumnya telah kedaluwarsa pada ${latestOverride.expiresAtLabel}.`
      : '';
  return {
    isBlocked: true,
    isOverridden: false,
    overrideInfo: latestOverride,
    count: otherUnreportedUids.length,
    otherUnreportedUids,
    reason: `Dibatasi Aturan User Murni: ${requesterProfile.nama || requesterProfile.email} masih memiliki ${otherUnreportedUids.length} UID sudah ditransfer yang belum dilaporkan (${uidList}). Selesaikan laporan nota pada UID tersebut terlebih dahulu.${expiredNote}`
  };
}
