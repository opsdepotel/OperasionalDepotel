import { apiFetch } from './apiClient';
import type {
  OrphanCleanupExecuteResult,
  OrphanCleanupOptions,
  OrphanCleanupPreviewResult
} from '../types';

export async function previewOrphanCleanup(
  options: Partial<OrphanCleanupOptions>,
  spreadsheetId?: string | null
): Promise<OrphanCleanupPreviewResult> {
  const res = await apiFetch('/api/admin/orphan-cleanup/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      spreadsheetId: spreadsheetId || undefined,
      options
    })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || `Gagal memindai orphan data & baris kosong (HTTP ${res.status}).`);
  }
  return json.data as OrphanCleanupPreviewResult;
}

export async function executeOrphanCleanup(
  options: Partial<OrphanCleanupOptions>,
  spreadsheetId?: string | null
): Promise<OrphanCleanupExecuteResult> {
  const res = await apiFetch('/api/admin/orphan-cleanup/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      spreadsheetId: spreadsheetId || undefined,
      options
    })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || `Gagal mengeksekusi pembersihan orphan data (HTTP ${res.status}).`);
  }
  return json.data as OrphanCleanupExecuteResult;
}
