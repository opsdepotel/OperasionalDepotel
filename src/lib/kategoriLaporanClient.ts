/**
 * Client-side API helper for KategoriLaporan synchronization & inspection.
 * Sync & delete helpers are strictly non-blocking so core reporting never stalls.
 */

import { apiFetch } from './apiClient';
import { KategoriLaporanRow, UsageReportItem } from '../types';

const CLIENT_KATEGORI_CACHE_TTL_MS = 2 * 60 * 1000;
const clientKategoriCache = new Map<string, { rows: KategoriLaporanRow[]; cachedAt: number }>();
const inFlightKategoriClientFetches = new Map<string, Promise<KategoriLaporanRow[]>>();

function resolveKategoriCacheKey(spreadsheetId?: string): string {
  return (spreadsheetId || '__DEFAULT__').trim();
}

export function invalidateClientKategoriCache(spreadsheetId?: string): void {
  if (!spreadsheetId) {
    clientKategoriCache.clear();
    return;
  }
  clientKategoriCache.delete(resolveKategoriCacheKey(spreadsheetId));
}

export function patchClientKategoriCacheForItem(
  spreadsheetId: string | undefined,
  itemId: string,
  updatedRows: KategoriLaporanRow[]
): void {
  const cleanItemUpper = String(itemId || '').trim().toUpperCase();
  if (!cleanItemUpper) return;
  const key = resolveKategoriCacheKey(spreadsheetId);
  const entry = clientKategoriCache.get(key);
  if (!entry) return;
  const filtered = entry.rows.filter(
    r => String(r.itemId || '').trim().toUpperCase() !== cleanItemUpper
  );
  clientKategoriCache.set(key, {
    rows: [...filtered, ...updatedRows],
    cachedAt: Date.now()
  });
}

function removeFromClientKategoriCache(
  spreadsheetId: string | undefined,
  params: { itemId?: string; requestUid?: string }
): void {
  const cleanItemUpper = String(params.itemId || '').trim().toUpperCase();
  const cleanReqUpper = String(params.requestUid || '').trim().toUpperCase();
  if (!cleanItemUpper && !cleanReqUpper) return;
  const key = resolveKategoriCacheKey(spreadsheetId);
  const entry = clientKategoriCache.get(key);
  if (!entry) return;
  const filtered = entry.rows.filter(r => {
    if (cleanItemUpper && String(r.itemId || '').trim().toUpperCase() === cleanItemUpper) return false;
    if (cleanReqUpper && String(r.requestUid || '').trim().toUpperCase() === cleanReqUpper) return false;
    return true;
  });
  clientKategoriCache.set(key, {
    rows: filtered,
    cachedAt: Date.now()
  });
}

export async function fetchKategoriLaporanRows(
  spreadsheetId?: string,
  options?: { forceRefresh?: boolean }
): Promise<KategoriLaporanRow[]> {
  const key = resolveKategoriCacheKey(spreadsheetId);
  const forceRefresh = Boolean(options?.forceRefresh);

  if (!forceRefresh) {
    const cached = clientKategoriCache.get(key);
    if (cached && Date.now() - cached.cachedAt < CLIENT_KATEGORI_CACHE_TTL_MS) {
      return cached.rows;
    }
    const existingFlight = inFlightKategoriClientFetches.get(key);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const fetchTask = (async () => {
    const searchParams = new URLSearchParams();
    if (spreadsheetId) searchParams.set('spreadsheetId', spreadsheetId);
    if (forceRefresh) searchParams.set('forceRefresh', 'true');
    const qs = searchParams.toString() ? `?${searchParams.toString()}` : '';
    const res = await apiFetch(`/api/kategori-laporan${qs}`, {
      method: 'GET',
      cache: 'no-store'
    });
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || 'Gagal memuat data KategoriLaporan.');
    }
    const data: KategoriLaporanRow[] = Array.isArray(json.data) ? json.data : [];
    clientKategoriCache.set(key, {
      rows: data,
      cachedAt: Date.now()
    });
    return data;
  })();

  if (!forceRefresh) {
    inFlightKategoriClientFetches.set(key, fetchTask);
  }
  try {
    return await fetchTask;
  } finally {
    if (inFlightKategoriClientFetches.get(key) === fetchTask) {
      inFlightKategoriClientFetches.delete(key);
    }
  }
}

export function triggerKategoriLaporanSyncForItem(params: {
  item: UsageReportItem;
  spreadsheetId?: string;
  mode?: 'AUTO' | 'BBM' | 'LAYER1_FALLBACK';
  onlyIfTracked?: boolean;
}): void {
  if (!params.item?.id || !params.item?.requestId) return;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;

  void (async () => {
    const payload = JSON.stringify({
      spreadsheetId: params.spreadsheetId,
      item: params.item,
      mode: params.mode || (params.item.isBBM ? 'BBM' : 'AUTO'),
      onlyIfTracked: Boolean(params.onlyIfTracked)
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await apiFetch('/api/kategori-laporan/sync-item', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          keepalive: true,
          body: payload
        });
        const json = await res.json().catch(() => null);
        if (res.ok && json?.success) {
          if (!json?.skipped && Array.isArray(json.rows)) {
            patchClientKategoriCacheForItem(params.spreadsheetId, params.item.id, json.rows);
          }
          return;
        }
        // Do not retry non-transient client/auth errors
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          return;
        }
      } catch (err) {
        if (attempt === 1) {
          console.warn('[KategoriLaporan] Background sync warning:', err);
        }
      }

      if (attempt === 0) {
        await new Promise(resolve => setTimeout(resolve, 2500));
        if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      }
    }
  })();
}

export function triggerKategoriLaporanDelete(params: {
  itemId?: string;
  requestUid?: string;
  spreadsheetId?: string;
}): void {
  if (!params.itemId && !params.requestUid) return;
  removeFromClientKategoriCache(params.spreadsheetId, params);
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;

  void (async () => {
    try {
      await apiFetch('/api/kategori-laporan/delete-item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: true,
        body: JSON.stringify({
          spreadsheetId: params.spreadsheetId,
          itemId: params.itemId,
          requestUid: params.requestUid
        })
      });
    } catch (err) {
      console.warn('[KategoriLaporan] Background delete warning:', err);
    }
  })();
}

export async function saveManualKategoriLaporan(params: {
  spreadsheetId?: string;
  itemId: string;
  requestUid: string;
  tanggalPenggunaan?: string;
  itemNominal?: number;
  sumber?: 'MANUAL' | 'AI_FOTO';
  entries: Array<{ keterangan: string; nominal: number; kategori: string }>;
}): Promise<KategoriLaporanRow[]> {
  const res = await apiFetch('/api/kategori-laporan/manual-update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  });
  const json = await res.json();
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || 'Gagal menyimpan koreksi kategori manual.');
  }
  const rows: KategoriLaporanRow[] = Array.isArray(json.rows) ? json.rows : [];
  patchClientKategoriCacheForItem(params.spreadsheetId, params.itemId, rows);
  return rows;
}
