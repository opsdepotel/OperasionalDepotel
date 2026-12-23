/**
 * Client-side API helper for KategoriLaporan synchronization & inspection.
 * Sync & delete helpers are strictly non-blocking so core reporting never stalls.
 */

import { apiFetch } from './apiClient';
import { KategoriLaporanRow, UsageReportItem } from '../types';

export async function fetchKategoriLaporanRows(
  spreadsheetId?: string
): Promise<KategoriLaporanRow[]> {
  const qs = spreadsheetId ? `?spreadsheetId=${encodeURIComponent(spreadsheetId)}` : '';
  const res = await apiFetch(`/api/kategori-laporan${qs}`, {
    method: 'GET',
    cache: 'no-store'
  });
  const json = await res.json();
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || 'Gagal memuat data KategoriLaporan.');
  }
  return Array.isArray(json.data) ? json.data : [];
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
    try {
      await apiFetch('/api/kategori-laporan/sync-item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: true,
        body: JSON.stringify({
          spreadsheetId: params.spreadsheetId,
          item: params.item,
          mode: params.mode || (params.item.isBBM ? 'BBM' : 'AUTO'),
          onlyIfTracked: Boolean(params.onlyIfTracked)
        })
      });
    } catch (err) {
      console.warn('[KategoriLaporan] Background sync warning:', err);
    }
  })();
}

export function triggerKategoriLaporanDelete(params: {
  itemId?: string;
  requestUid?: string;
  spreadsheetId?: string;
}): void {
  if (!params.itemId && !params.requestUid) return;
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
  return Array.isArray(json.rows) ? json.rows : [];
}
