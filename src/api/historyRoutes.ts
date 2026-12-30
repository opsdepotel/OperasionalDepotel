import express from 'express';
import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import { requireFirebaseAuth, resolveUserRole } from './authMiddleware.js';
import { Role } from '../types.js';
import {
  deleteSharedServerCache,
  getSharedServerCache,
  scheduleThrottledSharedServerCache,
  setSharedServerCache
} from './firestoreServerCache.js';

export const historyRouter = express.Router();

interface CachedHistoryData {
  all: any[];
  active: any[];
  byUid: Map<string, any[]>;
  uidToApplicantEmail: Map<string, string>;
  closedUids: Set<string>;
  cancelledUids: Set<string>;
  timestamp: number;
  spreadsheetId: string;
}

interface SerializedHistorySnapshot {
  all: any[];
  uidToApplicantEmail: Array<[string, string]>;
  closedUids: string[];
  cancelledUids?: string[];
}

let cache: CachedHistoryData | null = null;
let lastHistorySpreadsheetId = '';
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes RAM TTL (invalidated immediately on /api/history/invalidate)
const SHARED_HISTORY_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes shared Firestore TTL (anti cold-start)
const FORCE_REFRESH_COOLDOWN_MS = 10 * 1000; // 10 seconds cooldown to protect Google Sheets quota & Vercel CPU on rapid refreshes
const inFlightHistoryFetches = new Map<string, Promise<CachedHistoryData>>();

function getHistorySharedCacheKey(spreadsheetId?: string): string {
  const sid = (spreadsheetId || lastHistorySpreadsheetId || readServerConfig().spreadsheetId || 'default').trim();
  return `history_snapshot_${sid}`;
}

function hydrateHistoryFromSnapshot(
  spreadsheetId: string,
  snapshot: SerializedHistorySnapshot,
  timestamp: number
): CachedHistoryData {
  const all = Array.isArray(snapshot.all) ? snapshot.all : [];
  const uidToApplicantEmail = new Map<string, string>(
    Array.isArray(snapshot.uidToApplicantEmail) ? snapshot.uidToApplicantEmail : []
  );
  const closedUids = new Set<string>(
    Array.isArray(snapshot.closedUids) ? snapshot.closedUids : []
  );
  const cancelledUids = new Set<string>(
    Array.isArray(snapshot.cancelledUids) ? snapshot.cancelledUids : []
  );
  const active: any[] = [];
  const byUid = new Map<string, any[]>();

  for (const record of all) {
    const rUid = String(record?.requestUid || '').trim().toUpperCase();
    const iUid = String(record?.itemUid || '').trim().toUpperCase();
    if (rUid) {
      if (!byUid.has(rUid)) byUid.set(rUid, []);
      byUid.get(rUid)!.push(record);
    }
    if (iUid && iUid !== rUid) {
      if (!byUid.has(iUid)) byUid.set(iUid, []);
      byUid.get(iUid)!.push(record);
    }
    if (!rUid || !closedUids.has(rUid)) {
      active.push(record);
    }
  }

  return {
    all,
    active,
    byUid,
    uidToApplicantEmail,
    closedUids,
    cancelledUids,
    timestamp,
    spreadsheetId
  };
}

function buildHistorySnapshot(data: CachedHistoryData): SerializedHistorySnapshot {
  return {
    all: data.all,
    uidToApplicantEmail: Array.from(data.uidToApplicantEmail.entries()),
    closedUids: Array.from(data.closedUids.values()),
    cancelledUids: Array.from(data.cancelledUids.values())
  };
}

function persistHistorySnapshotToSharedCache(
  data: CachedHistoryData,
  options?: { immediate?: boolean }
): void {
  const cacheKey = getHistorySharedCacheKey(data.spreadsheetId);
  if (options?.immediate) {
    void setSharedServerCache(cacheKey, buildHistorySnapshot(data), SHARED_HISTORY_CACHE_TTL_MS);
    return;
  }
  scheduleThrottledSharedServerCache(
    cacheKey,
    () => (cache && cache.spreadsheetId === data.spreadsheetId ? buildHistorySnapshot(cache) : null),
    SHARED_HISTORY_CACHE_TTL_MS,
    10_000
  );
}

export function invalidateHistoryCache(spreadsheetId?: string): void {
  const targetSid = spreadsheetId || cache?.spreadsheetId || lastHistorySpreadsheetId || undefined;
  cache = null;
  void deleteSharedServerCache(getHistorySharedCacheKey(targetSid));
}

const MAX_HISTORY_PATCH_RECORDS = 500;

function normalizeHistoryRecordInput(raw: any, fallbackIdx = 0): any {
  const nominalRaw = raw?.nominal ?? 0;
  const cleanNominal =
    typeof nominalRaw === 'number'
      ? Number.isFinite(nominalRaw) ? nominalRaw : 0
      : Number(String(nominalRaw).replace(/[^0-9.-]+/g, '')) || 0;

  const rawBuktiUrl = String(raw?.buktiUrl || '').trim();
  const safeBuktiUrl = /^(?:https?:\/\/|\/|$)/i.test(rawBuktiUrl) ? rawBuktiUrl.slice(0, 2048) : '';

  return {
    id: String(raw?.id || `hist_${Date.now()}_${fallbackIdx}`).trim().slice(0, 160),
    itemUid: String(raw?.itemUid || '').trim().slice(0, 160),
    requestUid: String(raw?.requestUid || '').trim().slice(0, 160),
    timestamp: String(raw?.timestamp || '').trim().slice(0, 100),
    actorRole: String(raw?.actorRole || '').trim().slice(0, 60),
    actorEmail: String(raw?.actorEmail || '').trim().slice(0, 200),
    actorNama: String(raw?.actorNama || '').trim().slice(0, 200),
    actionType: String(raw?.actionType || 'APPROVAL_MANAGER').trim().slice(0, 80),
    status: String(raw?.status || '').trim().slice(0, 60),
    catatan: String(raw?.catatan || '').trim().slice(0, 4000),
    tanggalPenggunaan: String(raw?.tanggalPenggunaan || '').trim().slice(0, 60),
    nominal: cleanNominal,
    keterangan: String(raw?.keterangan || '').trim().slice(0, 4000),
    buktiFileId: String(raw?.buktiFileId || '').trim().slice(0, 200),
    buktiUrl: safeBuktiUrl
  };
}

function upsertHistoryRecordIntoArray(list: any[], record: any): void {
  const recIdUpper = String(record.id || '').trim().toUpperCase();
  if (!recIdUpper) {
    list.push(record);
    return;
  }
  const existingIdx = list.findIndex((r) => String(r?.id || '').trim().toUpperCase() === recIdUpper);
  if (existingIdx !== -1) {
    list[existingIdx] = record;
  } else {
    list.push(record);
  }
}

export function patchHistoryCacheOnRequestChange(params: {
  spreadsheetId?: string;
  action: 'upsert_request' | 'delete_request';
  requestId: string;
  status?: string;
  userEmail?: string;
}): boolean {
  if (!cache) return false;
  if (params.spreadsheetId && cache.spreadsheetId !== params.spreadsheetId) return false;

  const uidUpper = String(params.requestId || '').trim().toUpperCase();
  if (!uidUpper) return false;

  if (params.action === 'delete_request') {
    cache.closedUids.delete(uidUpper);
    cache.cancelledUids.delete(uidUpper);
    cache.uidToApplicantEmail.delete(uidUpper);
    const matchesReq = (r: any) =>
      String(r?.requestUid || '').trim().toUpperCase() === uidUpper ||
      String(r?.itemUid || '').trim().toUpperCase() === uidUpper;

    cache.all = cache.all.filter((r) => !matchesReq(r));
    cache.active = cache.active.filter((r) => !matchesReq(r));
    cache.byUid.delete(uidUpper);
    for (const [k, list] of cache.byUid.entries()) {
      const filtered = list.filter((r) => !matchesReq(r));
      if (filtered.length === 0) {
        cache.byUid.delete(k);
      } else if (filtered.length !== list.length) {
        cache.byUid.set(k, filtered);
      }
    }
    cache.timestamp = Date.now();
    persistHistorySnapshotToSharedCache(cache);
    return true;
  }

  // upsert_request
  if (params.userEmail) {
    const cleanEmail = String(params.userEmail).trim().toLowerCase();
    if (cleanEmail) {
      cache.uidToApplicantEmail.set(uidUpper, cleanEmail);
    }
  }

  if (params.status !== undefined) {
    const normalizedStatus = String(params.status).trim().toUpperCase();
    const isClosed = normalizedStatus === 'CLOSED';
    const isCancelled = normalizedStatus === 'CANCELLED';
    if (isCancelled) {
      cache.cancelledUids.add(uidUpper);
    } else {
      cache.cancelledUids.delete(uidUpper);
    }
    if (isClosed) {
      cache.closedUids.add(uidUpper);
      cache.active = cache.active.filter(
        (r) => String(r?.requestUid || '').trim().toUpperCase() !== uidUpper
      );
    } else {
      cache.closedUids.delete(uidUpper);
      const related = cache.byUid.get(uidUpper) || [];
      for (const r of related) {
        if (String(r?.requestUid || '').trim().toUpperCase() === uidUpper) {
          upsertHistoryRecordIntoArray(cache.active, r);
        }
      }
    }
  }

  cache.timestamp = Date.now();
  persistHistorySnapshotToSharedCache(cache);
  return true;
}

export function patchHistoryCacheAppendHistories(params: {
  spreadsheetId?: string;
  records: any[];
}): boolean {
  if (!cache) return false;
  if (params.spreadsheetId && cache.spreadsheetId !== params.spreadsheetId) return false;
  if (!Array.isArray(params.records) || params.records.length === 0) return true;
  if (params.records.length > MAX_HISTORY_PATCH_RECORDS) {
    invalidateHistoryCache(params.spreadsheetId);
    return false;
  }

  for (let idx = 0; idx < params.records.length; idx++) {
    const rec = normalizeHistoryRecordInput(params.records[idx], idx);
    upsertHistoryRecordIntoArray(cache.all, rec);

    const rUidUpper = rec.requestUid.toUpperCase();
    const iUidUpper = rec.itemUid.toUpperCase();

    if (rUidUpper) {
      if (!cache.byUid.has(rUidUpper)) cache.byUid.set(rUidUpper, []);
      upsertHistoryRecordIntoArray(cache.byUid.get(rUidUpper)!, rec);
    }
    if (iUidUpper && iUidUpper !== rUidUpper) {
      if (!cache.byUid.has(iUidUpper)) cache.byUid.set(iUidUpper, []);
      upsertHistoryRecordIntoArray(cache.byUid.get(iUidUpper)!, rec);
    }

    if (!rUidUpper || !cache.closedUids.has(rUidUpper)) {
      upsertHistoryRecordIntoArray(cache.active, rec);
    }
  }

  cache.timestamp = Date.now();
  persistHistorySnapshotToSharedCache(cache);
  return true;
}

async function getOrRefreshHistoryCache(spreadsheetId: string, force = false): Promise<CachedHistoryData> {
  lastHistorySpreadsheetId = spreadsheetId;
  const now = Date.now();
  if (cache && cache.spreadsheetId === spreadsheetId) {
    const ageMs = now - cache.timestamp;
    if (!force && ageMs < CACHE_TTL_MS) {
      return cache;
    }
    if (force && ageMs < FORCE_REFRESH_COOLDOWN_MS) {
      return cache;
    }
  }

  // Coalesce simultaneous requests for the same spreadsheetId into a single fetch
  const forceKey = `${spreadsheetId}:force`;
  const normalKey = `${spreadsheetId}:normal`;
  const existingInFlight = force
    ? inFlightHistoryFetches.get(forceKey)
    : (inFlightHistoryFetches.get(forceKey) || inFlightHistoryFetches.get(normalKey));
  if (existingInFlight) {
    return existingInFlight;
  }

  const flightKey = force ? forceKey : normalKey;
  const fetchPromise = (async (): Promise<CachedHistoryData> => {
    // L2: Check shared Firestore cache on RAM cold-start when not force-refreshing
    if (!force) {
      const shared = await getSharedServerCache<SerializedHistorySnapshot>(
        getHistorySharedCacheKey(spreadsheetId)
      );
      if (shared?.data && Array.isArray(shared.data.all)) {
        const hydrated = hydrateHistoryFromSnapshot(
          spreadsheetId,
          shared.data,
          typeof shared.updatedAt === 'number' ? shared.updatedAt : Date.now()
        );
        cache = hydrated;
        return hydrated;
      }
    }
    // L3: Fetch fresh from Google Sheets and persist to shared Firestore cache
    return fetchFreshHistoryCache(spreadsheetId);
  })().finally(() => {
    inFlightHistoryFetches.delete(flightKey);
  });
  inFlightHistoryFetches.set(flightKey, fetchPromise);
  return fetchPromise;
}

export function getFreshCancelledUidsFromRam(
  spreadsheetId: string,
  maxAgeMs: number
): Set<string> | null {
  if (!spreadsheetId || !cache || cache.spreadsheetId !== spreadsheetId) return null;
  if (Date.now() - cache.timestamp >= maxAgeMs) return null;
  return cache.cancelledUids;
}

export async function getWarmCancelledUids(
  spreadsheetId: string,
  maxAgeMs: number
): Promise<Set<string> | null> {
  const ramHit = getFreshCancelledUidsFromRam(spreadsheetId, maxAgeMs);
  if (ramHit) return ramHit;
  if (!spreadsheetId) return null;

  const shared = await getSharedServerCache<SerializedHistorySnapshot>(
    getHistorySharedCacheKey(spreadsheetId)
  );
  const now = Date.now();
  if (
    shared?.data &&
    Array.isArray(shared.data.all) &&
    Array.isArray(shared.data.cancelledUids) &&
    now - shared.updatedAt < maxAgeMs
  ) {
    const hydrated = hydrateHistoryFromSnapshot(spreadsheetId, shared.data, shared.updatedAt);
    cache = hydrated;
    return hydrated.cancelledUids;
  }

  return null;
}

async function fetchFreshHistoryCache(spreadsheetId: string): Promise<CachedHistoryData> {
  const tokenRes = await getServerAccessToken();
  const token = tokenRes.token;

  if (!token) {
    throw new Error('Google Auth token tidak tersedia di server environment variables.');
  }

  // Only Columns A..H (UID, UserEmail, ..., Status) are needed to classify active/closed/cancelled UIDs (>50% smaller payload & faster Vercel parse)
  const batchUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?ranges=${encodeURIComponent('Pengajuan!A:H')}&ranges=ItemReviewHistory`;
  const res = await fetch(batchUrl, {
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`
    }
  });

  if (!res.ok) {
    let errText = '';
    try {
      const errJson = await res.json();
      errText = errJson.error?.message || JSON.stringify(errJson);
    } catch {
      errText = await res.text();
    }
    throw new Error(`Google Sheets API error [${res.status}]: ${errText}`);
  }

  const batchData = await res.json();
  const valueRanges = batchData.valueRanges || [];
  const pengajuanRows = valueRanges[0]?.values || [];
  const historyRows = valueRanges[1]?.values || [];

  // 1. Identify active (non-closed), closed, and cancelled UIDs and map UID to applicant email
  const activeUids = new Set<string>();
  const closedUids = new Set<string>();
  const cancelledUids = new Set<string>();
  const uidToApplicantEmail = new Map<string, string>();

  if (pengajuanRows.length > 1) {
    const headers = pengajuanRows[0].map(h => String(h).trim().toLowerCase());
    const uidIdx = headers.findIndex(h => h === 'uid' || h === 'id');
    const statusIdx = headers.findIndex(h => h === 'status');
    const emailIdx = headers.findIndex(h => h === 'useremail' || h === 'email');

    for (let i = 1; i < pengajuanRows.length; i++) {
      const row = pengajuanRows[i];
      const uid = String(uidIdx >= 0 ? row[uidIdx] || '' : row[0] || '').trim().toUpperCase();
      const st = String(statusIdx >= 0 ? row[statusIdx] || '' : row[7] || '').trim().toUpperCase();
      const applicantEmail = String(emailIdx >= 0 ? row[emailIdx] || '' : row[1] || '').trim().toLowerCase();

      if (uid) {
        if (st === 'CLOSED') {
          closedUids.add(uid);
        } else {
          if (st === 'CANCELLED') {
            cancelledUids.add(uid);
          }
          activeUids.add(uid);
        }
        if (applicantEmail) {
          uidToApplicantEmail.set(uid, applicantEmail);
        }
      }
    }
  }

  // 2. Parse ItemReviewHistory rows
  const all: any[] = [];
  const active: any[] = [];
  const byUid = new Map<string, any[]>();

  if (historyRows.length > 1) {
    const headers = historyRows[0].map(h => String(h).trim().toLowerCase());
    const idIdx = headers.findIndex(h => h === 'historyid' || h === 'id');
    const itemUidIdx = headers.findIndex(h => h === 'itemuid');
    const reqUidIdx = headers.findIndex(h => h === 'requestuid');
    const timeIdx = headers.findIndex(h => h === 'timestamp');
    const roleIdx = headers.findIndex(h => h === 'actorrole');
    const emailIdx = headers.findIndex(h => h === 'actoremail');
    const namaIdx = headers.findIndex(h => h === 'actornama');
    const typeIdx = headers.findIndex(h => h === 'actiontype');
    const statusIdx = headers.findIndex(h => h === 'status');
    const catatanIdx = headers.findIndex(h => h === 'catatan');
    const tglIdx = headers.findIndex(h => h === 'tanggalpenggunaan');
    const nominalIdx = headers.findIndex(h => h === 'nominal');
    const ketIdx = headers.findIndex(h => h === 'keterangan');
    const fileIdIdx = headers.findIndex(h => h === 'buktifileid');
    const urlIdx = headers.findIndex(h => h === 'buktiurl');

    for (let i = 1; i < historyRows.length; i++) {
      const row = historyRows[i];
      const rUid = String(reqUidIdx >= 0 ? row[reqUidIdx] || '' : '').trim();
      const iUid = String(itemUidIdx >= 0 ? row[itemUidIdx] || '' : '').trim();
      const rawNom = String(nominalIdx >= 0 ? row[nominalIdx] || 0 : 0);
      const cleanNom = Number(rawNom.replace(/[^0-9.-]+/g, '')) || 0;

      const record = {
        id: String(idIdx >= 0 ? row[idIdx] || '' : `hist_${i}`),
        itemUid: iUid,
        requestUid: rUid,
        timestamp: String(timeIdx >= 0 ? row[timeIdx] || '' : ''),
        actorRole: String(roleIdx >= 0 ? row[roleIdx] || '' : ''),
        actorEmail: String(emailIdx >= 0 ? row[emailIdx] || '' : ''),
        actorNama: String(namaIdx >= 0 ? row[namaIdx] || '' : ''),
        actionType: String(typeIdx >= 0 ? row[typeIdx] || 'APPROVAL_MANAGER' : 'APPROVAL_MANAGER'),
        status: String(statusIdx >= 0 ? row[statusIdx] || '' : ''),
        catatan: String(catatanIdx >= 0 ? row[catatanIdx] || '' : ''),
        tanggalPenggunaan: String(tglIdx >= 0 ? row[tglIdx] || '' : ''),
        nominal: cleanNom,
        keterangan: String(ketIdx >= 0 ? row[ketIdx] || '' : ''),
        buktiFileId: String(fileIdIdx >= 0 ? row[fileIdIdx] || '' : ''),
        buktiUrl: String(urlIdx >= 0 ? row[urlIdx] || '' : '')
      };

      all.push(record);

      // Add to byUid map for both requestUid and itemUid
      if (rUid) {
        const k = rUid.toUpperCase();
        if (!byUid.has(k)) byUid.set(k, []);
        byUid.get(k)!.push(record);
      }
      if (iUid && iUid.toUpperCase() !== rUid.toUpperCase()) {
        const k = iUid.toUpperCase();
        if (!byUid.has(k)) byUid.set(k, []);
        byUid.get(k)!.push(record);
      }

      // Check if this record belongs to an active request
      if (rUid && activeUids.has(rUid.toUpperCase())) {
        active.push(record);
      } else if (!rUid) {
        active.push(record);
      }
    }
  }

  cache = {
    all,
    active,
    byUid,
    uidToApplicantEmail,
    closedUids,
    cancelledUids,
    timestamp: Date.now(),
    spreadsheetId
  };

  persistHistorySnapshotToSharedCache(cache, { immediate: true });
  return cache;
}

/**
 * GET /api/history
 * Query params:
 *   - uid: (string) Returns history records for this specific UID.
 *   - activeOnly: (boolean) If true or default when no uid is passed, returns history for active UIDs only.
 *   - all: (boolean) If true, returns all records.
 *   - forceRefresh: (boolean) Forces cache reload.
 * 
 * Authorization:
 *   - Authenticated via Firebase ID Token.
 *   - Role USER: Restricted to own requests or history where user was the actor.
 *   - Privileged roles (MANAGER, FINANCE, DIREKTUR, ADMINISTRATOR): Full scope.
 */
historyRouter.get('/', requireFirebaseAuth, async (req, res) => {
  try {
    const spreadsheetId = (req.query.spreadsheetId as string) || readServerConfig().spreadsheetId;
    const forceRefresh = req.query.forceRefresh === 'true' || req.headers['cache-control'] === 'no-cache';
    const targetUid = typeof req.query.uid === 'string' ? req.query.uid.trim() : '';
    const isAll = req.query.all === 'true';

    // Set short private browser cache headers (serves from warm server RAM in ~1-2ms, avoids 3-8 min stale browser cache)
    if (!forceRefresh) {
      res.setHeader('Cache-Control', 'private, max-age=15, stale-while-revalidate=30');
    } else {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    }

    const historyCache = await getOrRefreshHistoryCache(spreadsheetId, forceRefresh);

    // Resolve user role securely on the server
    if (!req.user!.role) {
      req.user!.role = await resolveUserRole(req.user!.email);
    }
    const userRole = req.user!.role;
    const userEmail = (req.user!.email || '').toLowerCase().trim();

    // 1. Specific UID requested
    if (targetUid) {
      const records = historyCache.byUid.get(targetUid.toUpperCase()) || [];

      // If USER role, enforce ownership check
      if (userRole === Role.USER) {
        const applicantEmail = historyCache.uidToApplicantEmail.get(targetUid.toUpperCase());
        const isApplicant = applicantEmail === userEmail;
        const isActor = records.some(r => (r.actorEmail || '').toLowerCase() === userEmail);

        if (!isApplicant && !isActor) {
          return res.status(403).json({
            success: false,
            error: 'Anda tidak memiliki akses untuk melihat riwayat pengajuan ini (HTTP 403 Forbidden).',
            data: []
          });
        }
      }

      return res.json({
        success: true,
        uid: targetUid,
        count: records.length,
        data: records
      });
    }

    // 2. Collection requested (activeOnly or all)
    const baseRecords = isAll ? historyCache.all : historyCache.active;

    // Filter by ownership if USER role
    let filteredRecords = baseRecords;
    if (userRole === Role.USER) {
      filteredRecords = baseRecords.filter(r => {
        const isActor = (r.actorEmail || '').toLowerCase() === userEmail;
        const reqUid = (r.requestUid || '').toUpperCase();
        const applicantEmail = historyCache.uidToApplicantEmail.get(reqUid);
        const isApplicant = applicantEmail === userEmail;
        return isActor || isApplicant;
      });
    }

    return res.json({
      success: true,
      count: filteredRecords.length,
      activeOnly: !isAll,
      all: isAll,
      data: filteredRecords
    });
  } catch (error: any) {
    console.error('Error in /api/history:', error);
    return res.status(500).json({
      success: false,
      error: 'Gagal memuat data ItemReviewHistory dari server.',
      data: []
    });
  }
});

/**
 * POST /api/history/patch
 * Patches the server in-memory ItemReviewHistory cache in-place (OPTIMASI-1: 0 Google Sheets re-fetches).
 */
historyRouter.post('/patch', requireFirebaseAuth, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawSheetId = typeof body.spreadsheetId === 'string' ? body.spreadsheetId.trim() : '';
    const spreadsheetId =
      rawSheetId && /^[a-zA-Z0-9_-]{10,128}$/.test(rawSheetId)
        ? rawSheetId
        : readServerConfig().spreadsheetId;
    const action = typeof body.action === 'string' ? body.action.trim() : '';

    if (!req.user!.role) {
      req.user!.role = await resolveUserRole(req.user!.email);
    }
    const userRole = req.user!.role;
    const userEmail = (req.user!.email || '').toLowerCase().trim();

    if (action === 'upsert_request') {
      const requestId = String(body.request?.id || body.requestId || '').trim();
      if (!requestId) {
        return res.status(400).json({ success: false, error: 'requestId wajib diisi.' });
      }
      const uidUpper = requestId.toUpperCase();
      if (userRole === Role.USER && cache && cache.spreadsheetId === spreadsheetId) {
        const existingOwner = cache.uidToApplicantEmail.get(uidUpper);
        if (existingOwner && existingOwner !== userEmail) {
          return res.status(403).json({
            success: false,
            error: 'Tidak diizinkan memperbarui cache pengajuan milik pengguna lain.'
          });
        }
      }
      const resolvedEmail =
        userRole === Role.USER
          ? userEmail
          : typeof body.request?.userEmail === 'string'
            ? body.request.userEmail
            : undefined;
      const patched = patchHistoryCacheOnRequestChange({
        spreadsheetId,
        action: 'upsert_request',
        requestId,
        status: typeof body.request?.status === 'string' ? body.request.status : undefined,
        userEmail: resolvedEmail
      });
      if (!patched) {
        void deleteSharedServerCache(getHistorySharedCacheKey(spreadsheetId));
      }
      return res.json({ success: true, patched });
    }

    if (action === 'delete_request') {
      const requestId = String(body.requestId || body.request?.id || '').trim();
      if (!requestId) {
        return res.status(400).json({ success: false, error: 'requestId wajib diisi.' });
      }
      const uidUpper = requestId.toUpperCase();
      if (userRole === Role.USER && cache && cache.spreadsheetId === spreadsheetId) {
        const existingOwner = cache.uidToApplicantEmail.get(uidUpper);
        if (existingOwner && existingOwner !== userEmail) {
          return res.status(403).json({
            success: false,
            error: 'Tidak diizinkan menghapus cache pengajuan milik pengguna lain.'
          });
        }
      }
      const patched = patchHistoryCacheOnRequestChange({
        spreadsheetId,
        action: 'delete_request',
        requestId
      });
      if (!patched) {
        void deleteSharedServerCache(getHistorySharedCacheKey(spreadsheetId));
      }
      return res.json({ success: true, patched });
    }

    if (action === 'append_histories') {
      const records = Array.isArray(body.histories) ? body.histories : [];
      if (records.length > MAX_HISTORY_PATCH_RECORDS) {
        invalidateHistoryCache();
        return res.json({ success: true, patched: false, invalidated: true });
      }
      if (userRole === Role.USER) {
        const hasForeignActor = records.some(
          (r: any) => r?.actorEmail && String(r.actorEmail).trim().toLowerCase() !== userEmail
        );
        if (hasForeignActor) {
          return res.status(403).json({
            success: false,
            error: 'Tidak diizinkan menyisipkan riwayat atas nama pengguna lain.'
          });
        }
      }
      const patched = patchHistoryCacheAppendHistories({ spreadsheetId, records });
      if (!patched) {
        void deleteSharedServerCache(getHistorySharedCacheKey(spreadsheetId));
      }
      return res.json({ success: true, patched });
    }

    invalidateHistoryCache();
    return res.json({ success: true, patched: false, invalidated: true });
  } catch (err: any) {
    console.warn('[HistoryRouter] /api/history/patch fallback to invalidate:', err?.message || err);
    invalidateHistoryCache();
    return res.json({ success: true, patched: false, invalidated: true });
  }
});

/**
 * POST /api/history/invalidate
 * Invalidates the in-memory cache so subsequent calls re-fetch the latest data.
 * Accessible to any authenticated user after saving a request, report, or review decision.
 */
historyRouter.post(
  '/invalidate',
  requireFirebaseAuth,
  (req, res) => {
    const spreadsheetId =
      (typeof req.body?.spreadsheetId === 'string' && req.body.spreadsheetId.trim()) ||
      (typeof req.query?.spreadsheetId === 'string' && req.query.spreadsheetId.trim()) ||
      undefined;
    invalidateHistoryCache(spreadsheetId);
    return res.json({
      success: true,
      message: 'History cache invalidated successfully.'
    });
  }
);
