import express from 'express';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { googleAuthRouter } from './googleRoutes.js';
import { activityRouter } from './activityRoutes.js';
import { authRouter, invalidateUsersSheetCache } from './authRoutes.js';
import {
  syncRouter,
  invalidateServerSyncCache,
  getMasterCacheVersions
} from './syncRoutes.js';

// Priority 2 (Vercel Fluid Active CPU & Cold Start RAM optimization):
// Lazy-load heavy routers & services on first invocation so lightweight routes
// (/api/config, /api/google/token, /api/auth/*, /api/activities, /api/sync) never parse or
// retain ~15,000+ lines of AI verification, backup/migration, archive, orphan-cleanup,
// kategori, push, history, or usage code in RAM during cold starts.
type UsageRoutesModule = typeof import('./usageRoutes.js');
type HistoryRoutesModule = typeof import('./historyRoutes.js');

let cachedUsageRoutesMod: Promise<UsageRoutesModule> | null = null;
export function loadUsageRoutes(): Promise<UsageRoutesModule> {
  if (!cachedUsageRoutesMod) {
    cachedUsageRoutesMod = import('./usageRoutes.js').catch((err) => {
      cachedUsageRoutesMod = null;
      throw err;
    });
  }
  return cachedUsageRoutesMod;
}

let cachedHistoryRoutesMod: Promise<HistoryRoutesModule> | null = null;
export function loadHistoryRoutes(): Promise<HistoryRoutesModule> {
  if (!cachedHistoryRoutesMod) {
    cachedHistoryRoutesMod = import('./historyRoutes.js').catch((err) => {
      cachedHistoryRoutesMod = null;
      throw err;
    });
  }
  return cachedHistoryRoutesMod;
}

function createLazyRouter(loader: () => Promise<express.Router>): express.RequestHandler {
  let resolvedRouter: express.Router | null = null;
  let pendingLoad: Promise<express.Router> | null = null;
  return (req, res, next) => {
    if (resolvedRouter) {
      return resolvedRouter(req, res, next);
    }
    if (!pendingLoad) {
      pendingLoad = loader()
        .then((router) => {
          resolvedRouter = router;
          return router;
        })
        .catch((err) => {
          pendingLoad = null;
          throw err;
        });
    }
    pendingLoad.then((router) => router(req, res, next)).catch(next);
  };
}

if (!process.env.VERCEL) {
  dotenv.config({ override: true });
}

// Server-side App Database Config Storage
export interface ServerAppConfig {
  spreadsheetId: string;
  driveFolderId: string;
  updatedAt: string;
  updatedBy: string;
}

const DEFAULT_CONFIG: ServerAppConfig = {
  spreadsheetId: '188ZcPoYJL3nzKMonb5e7VS9rFNe1baN5_d_WHk63O3M',
  driveFolderId: '1axGyHaV09gwEEbKan5b_0FAu8J4TJT-l',
  updatedAt: new Date().toISOString(),
  updatedBy: 'SYSTEM_DEFAULT'
};

function getConfigFilePaths(): string[] {
  return [
    path.join('/tmp', 'app_config.json'),
    path.join(process.cwd(), 'tmp_app_config.json')
  ];
}

export function readServerConfig(): ServerAppConfig {
  for (const p of getConfigFilePaths()) {
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            spreadsheetId: parsed.spreadsheetId || DEFAULT_CONFIG.spreadsheetId,
            driveFolderId: parsed.driveFolderId || DEFAULT_CONFIG.driveFolderId,
            updatedAt: parsed.updatedAt || DEFAULT_CONFIG.updatedAt,
            updatedBy: parsed.updatedBy || DEFAULT_CONFIG.updatedBy
          };
        }
      }
    } catch (e) {
      console.warn('Error reading server config from', p, e);
    }
  }
  return { ...DEFAULT_CONFIG };
}

export function writeServerConfig(newConfig: Partial<ServerAppConfig>): ServerAppConfig {
  const current = readServerConfig();
  const updated: ServerAppConfig = {
    spreadsheetId: newConfig.spreadsheetId ? newConfig.spreadsheetId.trim() : current.spreadsheetId,
    driveFolderId: newConfig.driveFolderId ? newConfig.driveFolderId.trim() : current.driveFolderId,
    updatedAt: new Date().toISOString(),
    updatedBy: newConfig.updatedBy || current.updatedBy || 'ADMINISTRATOR'
  };

  for (const p of getConfigFilePaths()) {
    try {
      fs.writeFileSync(p, JSON.stringify(updated, null, 2), 'utf-8');
    } catch (e) {
      console.warn('Error writing server config to', p, e);
    }
  }

  return updated;
}


export const expressApp = express();

// Configure JSON parser with larger limit for images
expressApp.use(express.json({ limit: '50mb' }));
expressApp.use(express.urlencoded({ limit: '50mb', extended: true }));

// Health check endpoint
expressApp.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Centralized Database & Folder Config Endpoints
const handleGetConfig = async (req: express.Request, res: express.Response) => {
  try {
    const config = readServerConfig();
    const meta = await getMasterCacheVersions(config.spreadsheetId);
    // Vercel Edge CDN optimization: Serve cached config from Edge CDN with 0ms Fluid Active CPU.
    // 5-minute s-maxage keeps Admin Master Cache Refresh version stamps propagating rapidly with ~0ms CPU.
    const isBypass = req.query.force === '1' || req.headers['cache-control']?.includes('no-cache');
    if (isBypass) {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600');
    }
    res.json({
      success: true,
      ...config,
      masterCacheVersions: {
        site: meta.site,
        users: meta.users,
        sheetTitles: meta.sheetTitles,
        archiveMeta: meta.archiveMeta
      }
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message || 'Gagal membaca konfigurasi terpusat server.'
    });
  }
};

const handlePostConfig = (req: express.Request, res: express.Response) => {
  try {
    const { spreadsheetId, driveFolderId, userEmail, actorRole } = req.body;
    if (!spreadsheetId || typeof spreadsheetId !== 'string' || !spreadsheetId.trim()) {
      return res.status(400).json({
        success: false,
        error: 'ID Google Sheet wajib diisi.'
      });
    }

    const updated = writeServerConfig({
      spreadsheetId: spreadsheetId.trim(),
      driveFolderId: driveFolderId ? driveFolderId.trim() : undefined,
      updatedBy: userEmail || actorRole || 'ADMINISTRATOR'
    });

    // Clear all permanent master & operational caches when global active spreadsheet switches
    invalidateServerSyncCache(undefined, undefined, { includeMaster: true, includeTitles: true });
    invalidateUsersSheetCache();

    res.json({
      success: true,
      message: 'Konfigurasi database terpusat berhasil diperbarui secara global!',
      ...updated
    });
  } catch (error: any) {
    console.error('Error updating server config:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Gagal memperbarui konfigurasi terpusat server.'
    });
  }
};

expressApp.get('/api/config', handleGetConfig);
expressApp.post('/api/config', handlePostConfig);
expressApp.get('/api/google/config', handleGetConfig);
expressApp.post('/api/google/config', handlePostConfig);
expressApp.get('/config', handleGetConfig);
expressApp.post('/config', handlePostConfig);

// Authentication Endpoints (/api/auth/login)
expressApp.use('/api/auth', authRouter);
expressApp.use('/auth', authRouter);

// Google Service Account & Drive Proxy Endpoints
expressApp.use('/api/google', googleAuthRouter);
expressApp.use('/google', googleAuthRouter);

// Heavy / infrequent routers are lazy-loaded on first hit to minimize cold-start CPU & RAM
const lazyHistoryRouter = createLazyRouter(() => loadHistoryRoutes().then((m) => m.historyRouter));
const lazyUsageRouter = createLazyRouter(() => loadUsageRoutes().then((m) => m.usageRouter));
const lazyKategoriLaporanRouter = createLazyRouter(() =>
  import('./kategoriLaporanRoutes.js').then((m) => m.kategoriLaporanRouter)
);
const lazyPushRouter = createLazyRouter(() =>
  import('./pushRoutes.js').then((m) => m.pushRouter)
);
const lazyArchiveRouter = createLazyRouter(() =>
  import('./archiveRoutes.js').then((m) => m.archiveRouter)
);
const lazyOrphanCleanupRouter = createLazyRouter(() =>
  import('./orphanCleanupRoutes.js').then((m) => m.orphanCleanupRouter)
);

// On-Demand ItemReviewHistory API Endpoints
expressApp.use('/api/history', lazyHistoryRouter);
expressApp.use('/history', lazyHistoryRouter);
expressApp.use('/api/google/history', lazyHistoryRouter);

// On-Demand Usage Report Items API Endpoints (/api/laporan)
expressApp.use('/api/laporan', lazyUsageRouter);
expressApp.use('/laporan', lazyUsageRouter);

// Dedicated KategoriLaporan Google Sheet Endpoints (/api/kategori-laporan)
expressApp.use('/api/kategori-laporan', lazyKategoriLaporanRouter);
expressApp.use('/kategori-laporan', lazyKategoriLaporanRouter);

// Atomic Activity Submission API Endpoints (/api/activities)
expressApp.use('/api/activities', activityRouter);
expressApp.use('/activities', activityRouter);

// Web Push Notifications Endpoints (VAPID)
expressApp.use('/api/push', lazyPushRouter);
expressApp.use('/push', lazyPushRouter);

// Database Archiving & View-Only Archive Reader Endpoints (/api/archive)
expressApp.use('/api/archive', lazyArchiveRouter);
expressApp.use('/archive', lazyArchiveRouter);

// Administrator Orphan Data Cleanup & Empty Row Compaction Endpoints (/api/admin/orphan-cleanup)
expressApp.use('/api/admin/orphan-cleanup', lazyOrphanCleanupRouter);
expressApp.use('/admin/orphan-cleanup', lazyOrphanCleanupRouter);

// Shared Server-Side Database Sync Cache Endpoints (/api/sync/tables, /api/sync/invalidate)
expressApp.use('/api/sync', syncRouter);
expressApp.use('/sync', syncRouter);


// Lazy-loaded Gemini AI verification endpoints (/api/ai/*)
const lazyAiRouter = createLazyRouter(() =>
  import('./aiRoutes.js').then((m) => m.aiRouter)
);
expressApp.use('/api/ai', lazyAiRouter);
expressApp.use('/ai', lazyAiRouter);

// PWA Web Share Target server-side fallback:
// If Android kills/evicts the Service Worker due to low RAM, POST /finance-share-target reaches Express directly.
// Redirect safely with 303 to open the Finance Shared Receipt modal with a clear fallback notice instead of 404/405.
expressApp.all('/finance-share-target', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  return res.redirect(303, '/?shared_receipt=err_sw_fallback');
});

// Catch-all JSON 404 for unknown /api/* routes so they never fall through to Vite/SPA index.html (Status 200 HTML)
expressApp.use('/api', (req, res) => {
  res.status(404).json({
    success: false,
    error: `Endpoint API tidak ditemukan: ${req.method} ${req.originalUrl}`,
  });
});

// Express JSON Error Handler Middleware for /api routes
expressApp.use('/api', (err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('API Error Middleware caught error:', err);
  let message = err?.message || 'Terjadi kesalahan internal pada server.';
  if (err?.type === 'entity.too.large') {
    message = 'Ukuran berkas gambar terlalu besar untuk diproses server.';
  }
  res.status(err?.status || 500).json({
    success: false,
    error: message,
  });
});

