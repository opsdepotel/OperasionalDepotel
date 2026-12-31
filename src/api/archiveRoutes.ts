import express from 'express';
import { requireFirebaseAuth, resolveUserRole } from './authMiddleware.js';
import { readServerConfig } from './expressApp.js';
import { ArchiveCategoryType, ArchiveScheduleMode, Role } from '../types.js';

type ArchiveServiceModule = typeof import('./archiveService.js');
let archiveServicePromise: Promise<ArchiveServiceModule> | null = null;
function loadArchiveService(): Promise<ArchiveServiceModule> {
  if (!archiveServicePromise) {
    archiveServicePromise = import('./archiveService.js');
  }
  return archiveServicePromise;
}

export const archiveRouter = express.Router();

function resolveSafeSpreadsheetId(raw: unknown): string {
  const str = typeof raw === 'string' ? raw.trim() : '';
  if (str && /^[a-zA-Z0-9_-]{10,128}$/.test(str)) {
    return str;
  }
  return readServerConfig().spreadsheetId;
}

function parseArchiveType(raw: unknown): ArchiveCategoryType | null {
  const val = String(raw || '').trim().toUpperCase();
  if (val === 'FINANCIAL' || val === 'NON_FINANCIAL') {
    return val;
  }
  return null;
}

function parseArchiveMode(raw: unknown): ArchiveScheduleMode | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 'BIMONTHLY';
  }
  const val = String(raw).trim().toUpperCase();
  if (val === 'BIMONTHLY' || val === 'ANNUAL') {
    return val;
  }
  return null;
}

function parseTargetYear(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 2020 || n > 2100) {
    return NaN;
  }
  return n;
}

function parseMinAgeDays(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return 60;
  return Math.max(1, Math.min(3650, Math.floor(n)));
}

async function ensureRole(req: express.Request): Promise<Role> {
  if (!req.user!.role) {
    req.user!.role = await resolveUserRole(req.user!.email);
  }
  return req.user!.role;
}

/**
 * GET /api/archive/summary
 * Returns Opsi B Archive Roll-up totals + batch list (warm RAM/Firestore cached; 0 Sheets calls when warm).
 */
archiveRouter.get('/summary', requireFirebaseAuth, async (req, res) => {
  try {
    const spreadsheetId = resolveSafeSpreadsheetId(req.query.spreadsheetId);
    const forceRefresh = req.query.forceRefresh === 'true';
    const { getArchiveSummary } = await loadArchiveService();
    const summary = await getArchiveSummary(spreadsheetId, forceRefresh);

    res.setHeader(
      'Cache-Control',
      forceRefresh ? 'no-store, no-cache, must-revalidate' : 'private, max-age=60'
    );
    return res.json({
      success: true,
      data: summary
    });
  } catch (error: any) {
    console.error('[ArchiveRouter] GET /summary error:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'Gagal memuat ringkasan arsip.'
    });
  }
});

/**
 * POST /api/archive/preview
 * STRICTLY ADMINISTRATOR ONLY. Supports BIMONTHLY (>60 days) and ANNUAL (targetYear) preview + Zero-Diff check.
 */
archiveRouter.post('/preview', requireFirebaseAuth, async (req, res) => {
  try {
    const role = await ensureRole(req);
    if (role !== Role.ADMINISTRATOR) {
      return res.status(403).json({
        success: false,
        error: 'Akses ditolak. Fitur pengarsipan database hanya tersedia untuk Role ADMINISTRATOR.'
      });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const type = parseArchiveType(body.type);
    if (!type) {
      return res.status(400).json({
        success: false,
        error: 'Parameter "type" wajib bernilai "FINANCIAL" atau "NON_FINANCIAL".'
      });
    }

    const mode = parseArchiveMode(body.mode);
    if (!mode) {
      return res.status(400).json({
        success: false,
        error: 'Parameter "mode" wajib bernilai "BIMONTHLY" atau "ANNUAL".'
      });
    }

    const targetYear = parseTargetYear(body.targetYear);
    if (Number.isNaN(targetYear) || (mode === 'ANNUAL' && targetYear === undefined)) {
      return res.status(400).json({
        success: false,
        error: 'Parameter "targetYear" wajib berupa tahun valid (misal 2026) untuk pengarsipan tahunan.'
      });
    }

    const spreadsheetId = resolveSafeSpreadsheetId(body.spreadsheetId);
    const minAgeDays = parseMinAgeDays(body.minAgeDays ?? 60);

    const { previewArchiveOperation } = await loadArchiveService();
    const preview = await previewArchiveOperation(type, spreadsheetId, minAgeDays, {
      mode,
      targetYear
    });
    return res.json({
      success: true,
      data: preview
    });
  } catch (error: any) {
    console.error('[ArchiveRouter] POST /preview error:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'Gagal membuat pratinjau pengarsipan.'
    });
  }
});

/**
 * POST /api/archive/execute
 * STRICTLY ADMINISTRATOR ONLY. Executes archive copy (grouped by data year) -> verify -> compact -> ArchiveMeta roll-up.
 */
archiveRouter.post('/execute', requireFirebaseAuth, async (req, res) => {
  try {
    const role = await ensureRole(req);
    if (role !== Role.ADMINISTRATOR) {
      return res.status(403).json({
        success: false,
        error: 'Akses ditolak. Eksekusi pengarsipan database hanya tersedia untuk Role ADMINISTRATOR.'
      });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const type = parseArchiveType(body.type);
    if (!type) {
      return res.status(400).json({
        success: false,
        error: 'Parameter "type" wajib bernilai "FINANCIAL" atau "NON_FINANCIAL".'
      });
    }

    const mode = parseArchiveMode(body.mode);
    if (!mode) {
      return res.status(400).json({
        success: false,
        error: 'Parameter "mode" wajib bernilai "BIMONTHLY" atau "ANNUAL".'
      });
    }

    const targetYear = parseTargetYear(body.targetYear);
    if (Number.isNaN(targetYear) || (mode === 'ANNUAL' && targetYear === undefined)) {
      return res.status(400).json({
        success: false,
        error: 'Parameter "targetYear" wajib berupa tahun valid (misal 2026) untuk pengarsipan tahunan.'
      });
    }

    const spreadsheetId = resolveSafeSpreadsheetId(body.spreadsheetId);
    const minAgeDays = parseMinAgeDays(body.minAgeDays ?? 60);
    const actorEmail = (req.user!.email || 'administrator').trim();

    const { executeArchiveOperation } = await loadArchiveService();
    const result = await executeArchiveOperation(type, actorEmail, spreadsheetId, minAgeDays, {
      mode,
      targetYear
    });
    return res.json({
      success: true,
      data: result
    });
  } catch (error: any) {
    console.error('[ArchiveRouter] POST /execute error:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'Gagal mengeksekusi pengarsipan database.'
    });
  }
});

/**
 * GET /api/archive/financial
 * On-demand VIEW-ONLY search across archived Financial spreadsheets (role-scoped).
 */
archiveRouter.get('/financial', requireFirebaseAuth, async (req, res) => {
  try {
    const role = await ensureRole(req);
    const spreadsheetId = resolveSafeSpreadsheetId(req.query.spreadsheetId);
    const { searchArchivedFinancialRequests } = await loadArchiveService();
    const result = await searchArchivedFinancialRequests({
      spreadsheetId,
      actorEmail: req.user!.email || '',
      actorRole: role,
      query: typeof req.query.query === 'string' ? req.query.query : undefined,
      uid: typeof req.query.uid === 'string' ? req.query.uid : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      userEmail: typeof req.query.userEmail === 'string' ? req.query.userEmail : undefined,
      startDate: typeof req.query.startDate === 'string' ? req.query.startDate : undefined,
      endDate: typeof req.query.endDate === 'string' ? req.query.endDate : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 250
    });

    res.setHeader('Cache-Control', 'private, max-age=30');
    return res.json({
      success: true,
      ...result
    });
  } catch (error: any) {
    console.error('[ArchiveRouter] GET /financial error:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'Gagal mencari data arsip finansial.',
      data: []
    });
  }
});

/**
 * GET /api/archive/financial/:uid
 * On-demand VIEW-ONLY detail for a single archived UID (request + usageItems + histories).
 */
archiveRouter.get('/financial/:uid', requireFirebaseAuth, async (req, res) => {
  try {
    const role = await ensureRole(req);
    const uid = String(req.params.uid || '').trim();
    if (!uid || uid.length > 160) {
      return res.status(400).json({ success: false, error: 'UID tidak valid.' });
    }

    const spreadsheetId = resolveSafeSpreadsheetId(req.query.spreadsheetId);
    const archiveSpreadsheetId =
      typeof req.query.archiveSpreadsheetId === 'string' &&
      /^[a-zA-Z0-9_-]{10,128}$/.test(req.query.archiveSpreadsheetId.trim())
        ? req.query.archiveSpreadsheetId.trim()
        : undefined;

    const { getArchivedFinancialRequestDetail } = await loadArchiveService();
    const detail = await getArchivedFinancialRequestDetail({
      uid,
      spreadsheetId,
      archiveSpreadsheetId,
      actorEmail: req.user!.email || '',
      actorRole: role
    });

    if (!detail) {
      return res.status(404).json({
        success: false,
        error: `UID "${uid}" tidak ditemukan pada database arsip.`
      });
    }

    res.setHeader('Cache-Control', 'private, max-age=60');
    return res.json({
      success: true,
      data: detail
    });
  } catch (error: any) {
    const status = typeof error?.statusCode === 'number' ? error.statusCode : 500;
    console.error('[ArchiveRouter] GET /financial/:uid error:', error);
    return res.status(status).json({
      success: false,
      error: error?.message || 'Gagal memuat detail UID arsip.'
    });
  }
});

/**
 * GET /api/archive/activities
 * On-demand VIEW-ONLY reader for archived Non-Financial Activity logs (>60 days, role-scoped).
 */
archiveRouter.get('/activities', requireFirebaseAuth, async (req, res) => {
  try {
    const role = await ensureRole(req);
    const spreadsheetId = resolveSafeSpreadsheetId(req.query.spreadsheetId);
    const { searchArchivedActivities } = await loadArchiveService();
    const result = await searchArchivedActivities({
      spreadsheetId,
      actorEmail: req.user!.email || '',
      actorRole: role,
      startDate: typeof req.query.startDate === 'string' ? req.query.startDate : undefined,
      endDate: typeof req.query.endDate === 'string' ? req.query.endDate : undefined,
      userEmail: typeof req.query.userEmail === 'string' ? req.query.userEmail : undefined,
      divisi: typeof req.query.divisi === 'string' ? req.query.divisi : undefined,
      platNomor: typeof req.query.platNomor === 'string' ? req.query.platNomor : undefined,
      isBackupOnly:
        req.query.isBackupOnly === 'true' || req.query.isBackupOnly === '1'
          ? true
          : undefined,
      query: typeof req.query.query === 'string' ? req.query.query : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 500
    });

    res.setHeader('Cache-Control', 'private, max-age=30');
    return res.json({
      success: true,
      ...result
    });
  } catch (error: any) {
    console.error('[ArchiveRouter] GET /activities error:', error);
    return res.status(500).json({
      success: false,
      error: error?.message || 'Gagal memuat data arsip kegiatan harian.',
      data: []
    });
  }
});
