import express from 'express';
import { requireFirebaseAuth, resolveUserRole } from './authMiddleware.js';
import { readServerConfig } from './expressApp.js';
import { Role } from '../types.js';

type OrphanCleanupServiceModule = typeof import('./orphanCleanupService.js');
let orphanCleanupServicePromise: Promise<OrphanCleanupServiceModule> | null = null;
function loadOrphanCleanupService(): Promise<OrphanCleanupServiceModule> {
  if (!orphanCleanupServicePromise) {
    orphanCleanupServicePromise = import('./orphanCleanupService.js');
  }
  return orphanCleanupServicePromise;
}

export const orphanCleanupRouter = express.Router();

function resolveSafeSpreadsheetId(raw: unknown): string {
  const str = typeof raw === 'string' ? raw.trim() : '';
  if (str && /^[a-zA-Z0-9_-]{10,128}$/.test(str)) {
    return str;
  }
  return readServerConfig().spreadsheetId;
}

async function ensureRole(req: express.Request): Promise<Role> {
  if (!req.user!.role) {
    req.user!.role = await resolveUserRole(req.user!.email);
  }
  return req.user!.role;
}

/**
 * POST /api/admin/orphan-cleanup/preview
 * STRICTLY ADMINISTRATOR ONLY.
 * Scans live Google Sheets for cascading orphans (Laporan, ItemReviewHistory, KategoriLaporan)
 * and mid-sheet empty rows across operational tabs.
 */
orphanCleanupRouter.post('/preview', requireFirebaseAuth, async (req, res) => {
  try {
    const role = await ensureRole(req);
    if (role !== Role.ADMINISTRATOR) {
      return res.status(403).json({
        success: false,
        error: 'Akses ditolak. Fitur Pembersihan Orphan Data & Baris Kosong hanya tersedia untuk Role ADMINISTRATOR.'
      });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const spreadsheetId = resolveSafeSpreadsheetId(body.spreadsheetId);
    const { normalizeOrphanCleanupOptions, previewOrphanCleanupOperation } =
      await loadOrphanCleanupService();
    const options = normalizeOrphanCleanupOptions(body.options);

    const preview = await previewOrphanCleanupOperation(options, spreadsheetId);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.json({
      success: true,
      data: preview
    });
  } catch (error: any) {
    console.error('[OrphanCleanupRouter] POST /preview error:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'Gagal memindai orphan data dan baris kosong.'
    });
  }
});

/**
 * POST /api/admin/orphan-cleanup/execute
 * STRICTLY ADMINISTRATOR ONLY.
 * Re-scans live Google Sheets inside a mutex lock and executes safe write-first compaction.
 */
orphanCleanupRouter.post('/execute', requireFirebaseAuth, async (req, res) => {
  try {
    const role = await ensureRole(req);
    if (role !== Role.ADMINISTRATOR) {
      return res.status(403).json({
        success: false,
        error: 'Akses ditolak. Eksekusi Pembersihan Orphan Data & Baris Kosong hanya tersedia untuk Role ADMINISTRATOR.'
      });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const spreadsheetId = resolveSafeSpreadsheetId(body.spreadsheetId);
    const { executeOrphanCleanupOperation, normalizeOrphanCleanupOptions } =
      await loadOrphanCleanupService();
    const options = normalizeOrphanCleanupOptions(body.options);
    const actorEmail = (req.user!.email || 'administrator').trim();

    const result = await executeOrphanCleanupOperation(actorEmail, options, spreadsheetId);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.json({
      success: true,
      data: result
    });
  } catch (error: any) {
    console.error('[OrphanCleanupRouter] POST /execute error:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'Gagal mengeksekusi pembersihan orphan data dan baris kosong.'
    });
  }
});
