import { BudgetRequest, ItemReviewHistory, ItemStatus, RequestStatus, UsageReportItem } from '../types';

/**
 * Checks whether a BudgetRequest is a regular operational request (UID OP-).
 * Excludes OPT- (Dana Talangan), BBM/BBMDS, ADJ-, and TFDS.
 */
export function isRegularOpRequest(req?: BudgetRequest | null): boolean {
  if (!req || !req.id) return false;
  const idUpper = req.id.trim().toUpperCase();
  return (
    idUpper.startsWith('OP') &&
    !idUpper.startsWith('OPT-') &&
    !idUpper.startsWith('BBM') &&
    !idUpper.startsWith('ADJ-') &&
    !idUpper.startsWith('TFDS')
  );
}

/**
 * ROLE USER rule for UID OP- usage item deletion:
 * USER may ONLY delete a usage report item on UID OP- if:
 *  1. The request is not CLOSED, AND
 *  2. Either:
 *     - Neither Manager nor Finance has approved/reviewed it yet (both PENDING/empty), OR
 *     - Either Manager or Finance has marked it REJECTED.
 */
export function canUserDeleteOpUsageItem(
  req?: BudgetRequest | null,
  item?: UsageReportItem | null
): boolean {
  if (!req || !item) return false;
  if (req.status === RequestStatus.CLOSED) return false;

  const mgrStatus = String(item.statusManager || '').trim().toUpperCase();
  const adminStatus = String(item.statusAdmin || '').trim().toUpperCase();

  const isPendingBoth =
    (!mgrStatus || mgrStatus === ItemStatus.PENDING) &&
    (!adminStatus || adminStatus === ItemStatus.PENDING);

  const isRejected =
    mgrStatus === ItemStatus.REJECTED || adminStatus === ItemStatus.REJECTED;

  return isPendingBoth || isRejected;
}

function parseHistoryTimestampMs(ts?: string): number {
  if (!ts) return 0;
  const trimmed = String(ts).trim();
  if (!trimmed) return 0;
  // Normalize "YYYY-MM-DD HH:mm:ss" -> ISO-like local timestamp
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Opsi B: Resolves the Pengajuan status (Column H) for UID OP- when USER deletes
 * the last remaining usage report item (0 items left):
 *  1. Inspects the latest Finance transfer log in ItemReviewHistory for this UID:
 *     - If latest transfer log status is 'TRANSFER_BERTAHAP' -> TRANSFER_BERTAHAP
 *     - If latest transfer log carries '[Close Transfer]' / 'Close Transfer' marker -> TRANSFERRED
 *  2. Fallback (normal full transfer or legacy transfer logs without Close Transfer marker):
 *     - Uses existing locked difference rule (`isTransferBertahapByDiff`, i.e. getTransferBertahap):
 *       true -> TRANSFER_BERTAHAP, false -> TRANSFERRED
 */
export function resolveOpStatusAfterAllItemsDeleted(
  req: BudgetRequest,
  histories: ItemReviewHistory[],
  isTransferBertahapByDiff: boolean
): RequestStatus {
  const targetUidUpper = String(req.id || '').trim().toUpperCase();

  const transferLogs = (histories || [])
    .map((h, idx) => ({ h, idx }))
    .filter(({ h }) => {
      const reqUid = String(h.requestUid || '').trim().toUpperCase();
      const itemUid = String(h.itemUid || '').trim().toUpperCase();
      if (reqUid !== targetUidUpper && itemUid !== targetUidUpper) return false;

      const statusUpper = String(h.status || '').trim().toUpperCase();
      const actionTypeUpper = String(h.actionType || '').trim().toUpperCase();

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

  if (transferLogs.length > 0) {
    // Pick the newest transfer log by timestamp (tie-breaker: earlier index since histories are prepended newest-first)
    transferLogs.sort((a, b) => {
      const diff = parseHistoryTimestampMs(b.h.timestamp) - parseHistoryTimestampMs(a.h.timestamp);
      if (diff !== 0) return diff;
      return a.idx - b.idx;
    });

    const latest = transferLogs[0].h;
    const latestStatusUpper = String(latest.status || '').trim().toUpperCase();
    const latestNoteUpper = String(latest.catatan || '').trim().toUpperCase();

    if (latestStatusUpper === 'TRANSFER_BERTAHAP') {
      return RequestStatus.TRANSFER_BERTAHAP;
    }

    if (latestNoteUpper.includes('[CLOSE TRANSFER]') || latestNoteUpper.includes('CLOSE TRANSFER')) {
      return RequestStatus.TRANSFERRED;
    }
  }

  return isTransferBertahapByDiff
    ? RequestStatus.TRANSFER_BERTAHAP
    : RequestStatus.TRANSFERRED;
}
