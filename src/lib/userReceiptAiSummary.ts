import { UsageReportItem } from '../types';
import {
  classifyNonBbmVerifiedStatus,
  isNonBbmTollDuplicateStatus,
} from './nonBbmReceiptVerificationLogic';

export type ReceiptAiItemCategory = 'MATCHED' | 'ISSUE' | 'UNCHECKED';

export interface ClassifiedReceiptAiItem {
  item: UsageReportItem;
  isBbm: boolean;
  category: ReceiptAiItemCategory;
  isDuplicate: boolean;
  rawStatus: string;
  displayLabel: string;
}

export interface UidReceiptAiSummary {
  totalItems: number;
  matchedCount: number;
  issueCount: number;
  uncheckedCount: number;
  hasDuplicate: boolean;
  issues: ClassifiedReceiptAiItem[];
  overallState: 'EMPTY' | 'ALL_MATCHED' | 'HAS_ISSUES' | 'PENDING_ONLY';
}

/**
 * Classifies a single UsageReportItem's persisted AI receipt check result (BBM or Non-BBM)
 * for read-only display on the USER's active UID card and usage item list.
 */
export function classifyUsageItemReceiptAi(item: UsageReportItem): ClassifiedReceiptAiItem {
  const isBbm = Boolean(item.isBBM);

  // Offline drafts have not yet been uploaded or verified by AI
  if ((item as any).isOfflineDraft) {
    return {
      item,
      isBbm,
      category: 'UNCHECKED',
      isDuplicate: false,
      rawStatus: '',
      displayLabel: 'Menunggu Sinkron & Cek AI',
    };
  }

  if (isBbm) {
    const raw = String(item.bbmVerified || '').trim();
    const lower = raw.toLowerCase();
    if (!raw || lower === 'unverified') {
      return {
        item,
        isBbm: true,
        category: 'UNCHECKED',
        isDuplicate: false,
        rawStatus: raw,
        displayLabel: 'Menunggu Cek AI',
      };
    }

    if (lower === 'verified' || lower === 'manual verified') {
      return {
        item,
        isBbm: true,
        category: 'MATCHED',
        isDuplicate: false,
        rawStatus: raw,
        displayLabel: raw,
      };
    }

    const isDuplicate = lower.includes('duplikat');
    return {
      item,
      isBbm: true,
      category: 'ISSUE',
      isDuplicate,
      rawStatus: raw,
      displayLabel: raw,
    };
  }

  // Non-BBM receipt
  const raw = String(item.bbmVerified || item.nonBbmVerified || '').trim();
  const nonBbmCat = classifyNonBbmVerifiedStatus(raw);
  const isDuplicate = isNonBbmTollDuplicateStatus(raw);

  if (nonBbmCat === 'UNCHECKED') {
    return {
      item,
      isBbm: false,
      category: 'UNCHECKED',
      isDuplicate: false,
      rawStatus: raw,
      displayLabel: 'Menunggu Cek AI',
    };
  }

  if (nonBbmCat === 'MATCHED') {
    return {
      item,
      isBbm: false,
      category: 'MATCHED',
      isDuplicate: false,
      rawStatus: raw,
      displayLabel: raw,
    };
  }

  return {
    item,
    isBbm: false,
    category: 'ISSUE',
    isDuplicate,
    rawStatus: raw,
    displayLabel: raw,
  };
}

/**
 * Aggregates AI verification status across all reported items in a single UID.
 */
export function summarizeUidReceiptAiChecks(items: UsageReportItem[]): UidReceiptAiSummary {
  const safeItems = Array.isArray(items) ? items : [];
  if (safeItems.length === 0) {
    return {
      totalItems: 0,
      matchedCount: 0,
      issueCount: 0,
      uncheckedCount: 0,
      hasDuplicate: false,
      issues: [],
      overallState: 'EMPTY',
    };
  }

  let matchedCount = 0;
  let uncheckedCount = 0;
  let hasDuplicate = false;
  const issues: ClassifiedReceiptAiItem[] = [];

  for (const item of safeItems) {
    const classified = classifyUsageItemReceiptAi(item);
    if (classified.category === 'MATCHED') {
      matchedCount++;
    } else if (classified.category === 'ISSUE') {
      issues.push(classified);
      if (classified.isDuplicate) hasDuplicate = true;
    } else {
      uncheckedCount++;
    }
  }

  const issueCount = issues.length;
  const overallState: UidReceiptAiSummary['overallState'] =
    issueCount > 0
      ? 'HAS_ISSUES'
      : uncheckedCount === 0
        ? 'ALL_MATCHED'
        : 'PENDING_ONLY';

  return {
    totalItems: safeItems.length,
    matchedCount,
    issueCount,
    uncheckedCount,
    hasDuplicate,
    issues,
    overallState,
  };
}
