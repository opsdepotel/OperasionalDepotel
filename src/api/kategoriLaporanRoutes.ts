import express from 'express';
import { requireFirebaseAuth, requireRole, resolveUserRole } from './authMiddleware.js';
import { readServerConfig } from './expressApp.js';
import { Role, ItemStatus, UsageReportItem } from '../types.js';
import {
  buildManualKategoriRows,
  deleteKategoriLaporanRows,
  listKategoriLaporanRows,
  replaceKategoriLaporanRowsForItem,
  syncKategoriLaporanForUsageItem
} from './kategoriLaporanService.js';

export const kategoriLaporanRouter = express.Router();

function resolveSafeSpreadsheetId(raw?: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (s && /^[a-zA-Z0-9_-]{10,128}$/.test(s)) {
    return s;
  }
  return readServerConfig().spreadsheetId;
}

function sanitizeIncomingUsageItem(raw: any): UsageReportItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().slice(0, 160);
  const requestId = String(raw.requestId || '').trim().slice(0, 160);
  if (!id || !requestId) return null;

  return {
    id,
    requestId,
    tanggalPenggunaan: String(raw.tanggalPenggunaan || '').trim().slice(0, 60),
    nominal: Math.max(0, Math.round(Number(raw.nominal) || 0)),
    keterangan: String(raw.keterangan || '').trim().slice(0, 2000),
    buktiUrl: '',
    buktiFileId: String(raw.buktiFileId || '').trim().slice(0, 200),
    statusManager: (String(raw.statusManager || ItemStatus.PENDING).trim() as ItemStatus),
    managerComment: '',
    statusAdmin: (String(raw.statusAdmin || ItemStatus.PENDING).trim() as ItemStatus),
    adminComment: '',
    updatedAt: String(raw.updatedAt || '').trim().slice(0, 100),
    isBBM: Boolean(raw.isBBM),
    isGenset: raw.isGenset === true ? true : raw.isGenset === false ? false : undefined,
    bbmVerified: String(raw.bbmVerified || '').trim().slice(0, 500),
    nonBbmVerified: String(raw.nonBbmVerified || '').trim().slice(0, 500),
    nonBbmDetail: typeof raw.nonBbmDetail === 'string' ? raw.nonBbmDetail.slice(0, 16000) : ''
  };
}

/**
 * GET /api/kategori-laporan
 * Lists all recorded rows from KategoriLaporan sheet (on-demand for Admin/Finance/Manager/Direktur).
 */
kategoriLaporanRouter.get(
  '/',
  requireFirebaseAuth,
  requireRole(Role.ADMINISTRATOR, Role.FINANCE, Role.MANAGER, Role.DIREKTUR),
  async (req, res) => {
    try {
      const spreadsheetId = resolveSafeSpreadsheetId(req.query.spreadsheetId);
      const forceRefresh =
        String(req.query.forceRefresh || '').trim().toLowerCase() === 'true' ||
        req.headers['cache-control'] === 'no-cache';
      const filterRequestUid =
        typeof req.query.requestUid === 'string' ? req.query.requestUid.trim().toUpperCase() : '';

      const allRows = await listKategoriLaporanRows(spreadsheetId, { forceRefresh });
      const rows = filterRequestUid
        ? allRows.filter((r) => String(r.requestUid || '').trim().toUpperCase() === filterRequestUid)
        : allRows;

      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      return res.json({
        success: true,
        count: rows.length,
        data: rows
      });
    } catch (err: any) {
      console.error('[KategoriLaporanRouter] GET error:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Gagal memuat data KategoriLaporan.'
      });
    }
  }
);

/**
 * POST /api/kategori-laporan/sync-item
 * Non-blocking sync for newly created UsageReportItems (BBM or Layer 1 fallback),
 * or updating an already-tracked item when edited by the user.
 */
kategoriLaporanRouter.post('/sync-item', requireFirebaseAuth, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const spreadsheetId = resolveSafeSpreadsheetId(body.spreadsheetId);
    const item = sanitizeIncomingUsageItem(body.item);
    if (!item) {
      return res.status(400).json({
        success: false,
        error: 'Payload item laporan tidak valid.'
      });
    }

    const rawMode = String(body.mode || 'AUTO').trim().toUpperCase();
    const mode: 'AUTO' | 'BBM' | 'LAYER1_FALLBACK' =
      rawMode === 'BBM' ? 'BBM' : rawMode === 'LAYER1_FALLBACK' ? 'LAYER1_FALLBACK' : 'AUTO';

    const result = await syncKategoriLaporanForUsageItem(spreadsheetId, item, {
      mode,
      onlyIfTracked: Boolean(body.onlyIfTracked),
      forceOverwriteManual: false
    });

    return res.json({
      success: result.success,
      skipped: Boolean(result.skipped),
      reason: result.reason,
      writtenCount: result.writtenCount,
      rows: result.rows
    });
  } catch (err: any) {
    console.warn('[KategoriLaporanRouter] sync-item non-blocking warning:', err?.message || err);
    return res.json({
      success: false,
      skipped: true,
      writtenCount: 0,
      reason: err?.message || 'Gagal menyinkronkan KategoriLaporan.'
    });
  }
});

/**
 * POST /api/kategori-laporan/delete-item
 * Clears KategoriLaporan rows when an item (or Dana Talangan request) is deleted.
 */
kategoriLaporanRouter.post('/delete-item', requireFirebaseAuth, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const spreadsheetId = resolveSafeSpreadsheetId(body.spreadsheetId);
    const itemId = String(body.itemId || '').trim().slice(0, 160);
    const requestUid = String(body.requestUid || '').trim().slice(0, 160);

    if (!itemId && !requestUid) {
      return res.status(400).json({
        success: false,
        error: 'itemId atau requestUid wajib disertakan.'
      });
    }

    if (!req.user!.role) {
      req.user!.role = await resolveUserRole(req.user!.email);
    }

    const result = await deleteKategoriLaporanRows(spreadsheetId, { itemId, requestUid });
    return res.json({
      success: result.success,
      clearedCount: result.clearedCount
    });
  } catch (err: any) {
    console.warn('[KategoriLaporanRouter] delete-item non-blocking warning:', err?.message || err);
    return res.json({
      success: false,
      clearedCount: 0,
      reason: err?.message || 'Gagal menghapus baris KategoriLaporan.'
    });
  }
});

/**
 * POST /api/kategori-laporan/manual-update
 * Allows Administrator or Finance to manually fix/split categories for a tracked ItemID.
 */
kategoriLaporanRouter.post(
  '/manual-update',
  requireFirebaseAuth,
  requireRole(Role.ADMINISTRATOR, Role.FINANCE),
  async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const spreadsheetId = resolveSafeSpreadsheetId(body.spreadsheetId);
      const itemId = String(body.itemId || '').trim().slice(0, 160);
      const requestUid = String(body.requestUid || '').trim().slice(0, 160);
      const tanggalPenggunaan = String(body.tanggalPenggunaan || '').trim().slice(0, 60);
      const itemNominal = Math.max(0, Math.round(Number(body.itemNominal) || 0));
      const rawEntries: any[] = Array.isArray(body.entries) ? body.entries : [];

      const rawSumber = String(body.sumber || 'MANUAL').trim().toUpperCase();
      const sumber: 'MANUAL' | 'AI_FOTO' = rawSumber === 'AI_FOTO' ? 'AI_FOTO' : 'MANUAL';

      if (!itemId || !requestUid || rawEntries.length === 0 || rawEntries.length > 50) {
        return res.status(400).json({
          success: false,
          error: 'Data itemId, requestUid, dan minimal 1 rincian kategori wajib diisi.'
        });
      }

      const rows = buildManualKategoriRows(
        { id: itemId, requestId: requestUid, tanggalPenggunaan, nominal: itemNominal },
        rawEntries.map(e => ({
          keterangan: String(e?.keterangan || ''),
          nominal: Number(e?.nominal) || 0,
          kategori: String(e?.kategori || 'LAINNYA')
        })),
        sumber
      );

      if (rows.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Minimal satu rincian kategori harus memiliki nominal > 0.'
        });
      }

      const result = await replaceKategoriLaporanRowsForItem(spreadsheetId, itemId, rows, {
        onlyIfTracked: false,
        forceOverwriteManual: true
      });

      return res.json({
        success: result.success,
        writtenCount: result.writtenCount,
        rows
      });
    } catch (err: any) {
      console.error('[KategoriLaporanRouter] manual-update error:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Gagal memperbarui kategori manual.'
      });
    }
  }
);
