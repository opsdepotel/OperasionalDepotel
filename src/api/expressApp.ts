import express from 'express';
import type {
  GoogleGenAI,
  ThinkingLevel as GenAiThinkingLevel,
  Type as GenAiType,
} from '@google/genai';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { createLightDriveClient } from '../lib/googleRestClient.js';
import { googleAuthRouter } from './googleRoutes.js';
import type { UsageReportItem } from '../types.js';
import { activityRouter } from './activityRoutes.js';
import { authRouter, invalidateUsersSheetCache } from './authRoutes.js';
import {
  syncRouter,
  invalidateServerSyncCache,
  getMasterCacheVersions
} from './syncRoutes.js';
import { EXPENSE_CATEGORY_CODES } from '../lib/expenseCategoryRules.js';
import { ItemStatus } from '../types.js';

// Priority 2 (Vercel Fluid Active CPU & Cold Start RAM optimization):
// Lazy-load heavy routers & services on first invocation so lightweight routes
// (/api/config, /api/google/token, /api/auth/*, /api/activities) never parse or
// retain ~12,000+ lines of archive, orphan-cleanup, kategori, push, history, or usage code in RAM.
type UsageRoutesModule = typeof import('./usageRoutes.js');
type HistoryRoutesModule = typeof import('./historyRoutes.js');
type KategoriLaporanServiceModule = typeof import('./kategoriLaporanService.js');

let cachedUsageRoutesMod: Promise<UsageRoutesModule> | null = null;
function loadUsageRoutes(): Promise<UsageRoutesModule> {
  if (!cachedUsageRoutesMod) {
    cachedUsageRoutesMod = import('./usageRoutes.js').catch((err) => {
      cachedUsageRoutesMod = null;
      throw err;
    });
  }
  return cachedUsageRoutesMod;
}

let cachedHistoryRoutesMod: Promise<HistoryRoutesModule> | null = null;
function loadHistoryRoutes(): Promise<HistoryRoutesModule> {
  if (!cachedHistoryRoutesMod) {
    cachedHistoryRoutesMod = import('./historyRoutes.js').catch((err) => {
      cachedHistoryRoutesMod = null;
      throw err;
    });
  }
  return cachedHistoryRoutesMod;
}

let cachedKategoriServiceMod: Promise<KategoriLaporanServiceModule> | null = null;
function loadKategoriLaporanService(): Promise<KategoriLaporanServiceModule> {
  if (!cachedKategoriServiceMod) {
    cachedKategoriServiceMod = import('./kategoriLaporanService.js').catch((err) => {
      cachedKategoriServiceMod = null;
      throw err;
    });
  }
  return cachedKategoriServiceMod;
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
import { requireFirebaseAuth } from './authMiddleware.js';
import { getServiceAccountAuth, getServerAccessToken } from '../lib/serverGoogleAuth.js';
import {
  BbmVehicleType,
  areBbmTransactionsDuplicate,
  buildBbmTransactionSignature,
  evaluateBbmReceiptVerification,
  isTransposedMonthDay,
  normalizeNoTransaksiForComparison,
  parseReceiptNominal,
  sanitizeExtractedReceiptData,
  sanitizeNoTransaksiBbm,
} from '../lib/bbmReceiptVerificationLogic.js';
import {
  CrossRequestTollDuplicateMatch,
  applyCrossRequestTollDuplicatesToEvaluation,
  areTollSignaturesDuplicate,
  buildTollReceiptSignature,
  evaluateNonBbmReceiptVerification,
  formatNonBbmRupiah,
  parseTollSignaturesFromStored,
  sanitizeExtractedNonBbmReceiptData,
  serializeNonBbmDetail,
} from '../lib/nonBbmReceiptVerificationLogic.js';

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

// Runtime string enum constants matching @google/genai so schema declarations avoid eager 14MB SDK load on cold start
const Type = {
  OBJECT: 'OBJECT' as GenAiType,
  STRING: 'STRING' as GenAiType,
  NUMBER: 'NUMBER' as GenAiType,
  INTEGER: 'INTEGER' as GenAiType,
  BOOLEAN: 'BOOLEAN' as GenAiType,
  ARRAY: 'ARRAY' as GenAiType,
};

const ThinkingLevel = {
  LOW: 'LOW' as GenAiThinkingLevel,
};

let aiClient: GoogleGenAI | null = null;
let cachedGoogleGenAICtor: (new (opts: any) => GoogleGenAI) | null = null;

async function getGenAI(forceFresh = false): Promise<GoogleGenAI> {
  if (!aiClient || forceFresh) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY environment variable is missing.');
    }
    if (!cachedGoogleGenAICtor) {
      const mod = await import('@google/genai');
      cachedGoogleGenAICtor = mod.GoogleGenAI as unknown as new (opts: any) => GoogleGenAI;
    }
    aiClient = new cachedGoogleGenAICtor({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return aiClient;
}

// In-memory + /tmp persisted cooldown (circuit breaker) per Gemini model to avoid repeatedly hitting 429/503 models
const GEMINI_COOLDOWN_FILE = '/tmp/gemini_model_cooldown_v1.json';
const geminiModelCooldownUntil = new Map<string, number>();
let cooldownHydratedFromDisk = false;

function hydrateCooldownFromDiskOnce(): void {
  if (cooldownHydratedFromDisk) return;
  cooldownHydratedFromDisk = true;
  try {
    if (fs.existsSync(GEMINI_COOLDOWN_FILE)) {
      const raw = fs.readFileSync(GEMINI_COOLDOWN_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const now = Date.now();
        for (const [model, until] of Object.entries(parsed)) {
          const untilMs = Number(until);
          if (Number.isFinite(untilMs) && untilMs > now) {
            geminiModelCooldownUntil.set(model, untilMs);
          }
        }
      }
    }
  } catch {
    // ignore disk cache read errors
  }
}

function persistCooldownToDisk(): void {
  try {
    const obj: Record<string, number> = {};
    const now = Date.now();
    for (const [model, until] of geminiModelCooldownUntil.entries()) {
      if (until > now) obj[model] = until;
    }
    fs.writeFileSync(GEMINI_COOLDOWN_FILE, JSON.stringify(obj), 'utf-8');
  } catch {
    // ignore read-only fs errors
  }
}

function isGeminiQuotaError(err: any): boolean {
  const status = String(err?.status || '');
  const msg = `${String(err?.message || '')} ${String(err?.cause?.message || '')}`;
  const lower = msg.toLowerCase();
  return (
    status === '429' ||
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('quota') ||
    lower.includes('rate limit')
  );
}

function isGeminiTimeoutOrAbortError(err: any): boolean {
  const name = String(err?.name || '');
  const causeName = String(err?.cause?.name || '');
  const msg = `${String(err?.message || '')} ${String(err?.cause?.message || '')}`.toLowerCase();
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    causeName === 'TimeoutError' ||
    causeName === 'AbortError' ||
    msg.includes('timed out') ||
    msg.includes('operation was aborted') ||
    msg.includes('aborted due to timeout')
  );
}

function isGeminiModelInCooldown(modelName: string): boolean {
  hydrateCooldownFromDiskOnce();
  const until = geminiModelCooldownUntil.get(modelName);
  if (!until) return false;
  if (Date.now() >= until) {
    geminiModelCooldownUntil.delete(modelName);
    persistCooldownToDisk();
    return false;
  }
  return true;
}

function markGeminiModelCooldown(
  modelName: string,
  err?: any,
  overrideCooldownMs?: number,
  reasonLabel?: string
): void {
  hydrateCooldownFromDiskOnce();
  const msg = `${String(err?.message || '')} ${String(err?.cause?.message || '')}`.toLowerCase();
  const isDailyLimit =
    msg.includes('per day') ||
    msg.includes('perday') ||
    msg.includes('rpd') ||
    msg.includes('daily') ||
    msg.includes('generate_content_free_tier_requests') ||
    msg.includes('limit: 20') ||
    msg.includes('limit: 0');
  // 4 hours cooldown for Free Tier daily quota exhaustion; 75 seconds for per-minute RPM limit
  const cooldownMs =
    typeof overrideCooldownMs === 'number'
      ? overrideCooldownMs
      : isDailyLimit
        ? 4 * 60 * 60 * 1000
        : 75 * 1000;
  const nextUntil = Date.now() + cooldownMs;
  const existing = geminiModelCooldownUntil.get(modelName) || 0;
  if (nextUntil > existing) {
    geminiModelCooldownUntil.set(modelName, nextUntil);
    persistCooldownToDisk();
    const label =
      reasonLabel ||
      (overrideCooldownMs ? '503/outage' : isDailyLimit ? 'daily quota' : 'RPM/429');
    console.warn(
      `[gemini-cooldown] Model ${modelName} paused for ${Math.round(cooldownMs / 1000)}s (${label}).`
    );
  }
}

/**
 * Validates that a downloaded buffer is a genuine image and resolves a clean image/* MIME type.
 * Prevents sending HTML login pages, PDFs, or corrupt binary payloads to Gemini API (which causes 400 errors).
 */
function detectValidImageMimeFromBuffer(buffer: Buffer, headerContentType?: string): string | null {
  if (!buffer || buffer.length < 100) return null;

  // Reject HTML / XML / JSON / PDF payloads regardless of HTTP Content-Type
  const headText = buffer.subarray(0, 32).toString('utf8').trimStart().toLowerCase();
  if (
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('%pdf-') ||
    headText.startsWith('{')
  ) {
    return null;
  }

  // Magic-byte detection for standard web/mobile image formats
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return 'image/gif';
  }
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }

  const cleanHeader = String(headerContentType || '').split(';')[0].trim().toLowerCase();
  if (cleanHeader.startsWith('image/') && !cleanHeader.includes('svg')) {
    return cleanHeader;
  }

  return null;
}

async function fetchImageAsBase64(
  urlOrFileId: string,
  googleAccessToken?: string,
  options?: { preferHighRes?: boolean }
): Promise<{ base64: string; mimeType: string }> {
  const preferHighRes = Boolean(options?.preferHighRes);
  const thumbDim = preferHighRes ? 2048 : 1280;
  const MAX_DIRECT_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MB cap for original binary downloads

  let fileId = urlOrFileId;
  if (urlOrFileId.startsWith('http://') || urlOrFileId.startsWith('https://')) {
    const match = urlOrFileId.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) ||
                  urlOrFileId.match(/\/d\/([a-zA-Z0-9_-]+)/) ||
                  urlOrFileId.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (match && match[1]) {
      fileId = match[1];
    }
  }

  // 1. Resolve active token (Service Account token first, or valid user OAuth token) so Drive API succeeds on the first try
  let effectiveDriveToken =
    typeof googleAccessToken === 'string' &&
    googleAccessToken.trim() &&
    googleAccessToken !== 'mock_demo_token'
      ? googleAccessToken.trim()
      : '';
  if (!effectiveDriveToken) {
    try {
      const saTokenRes = await getServerAccessToken();
      if (saTokenRes.token) {
        effectiveDriveToken = saTokenRes.token;
      }
    } catch {
      // ignore
    }
  }

  if (fileId && !fileId.includes('/') && effectiveDriveToken) {
    const tryDriveThumb = async (): Promise<{ base64: string; mimeType: string } | null> => {
      const metaRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=thumbnailLink`, {
        headers: {
          Authorization: `Bearer ${effectiveDriveToken}`,
        },
        signal: AbortSignal.timeout(5000),
      });
      if (metaRes.ok) {
        const metaData = await metaRes.json().catch(() => null);
        if (metaData?.thumbnailLink) {
          const thumbUrl = metaData.thumbnailLink.replace(/=s\d+/, `=s${thumbDim}`);
          const thumbRes = await fetch(thumbUrl, {
            headers: {
              Authorization: `Bearer ${effectiveDriveToken}`,
            },
            signal: AbortSignal.timeout(8000),
          });
          if (thumbRes.ok) {
            const contentType = (thumbRes.headers.get('content-type') || '').toLowerCase();
            const arrayBuffer = await thumbRes.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            const validMime = detectValidImageMimeFromBuffer(buffer, contentType);
            if (validMime && buffer.length > 200) {
              return {
                base64: buffer.toString('base64'),
                mimeType: validMime,
              };
            }
          }
        }
      }
      return null;
    };

    const tryDriveMedia = async (): Promise<{ base64: string; mimeType: string } | null> => {
      const driveRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
        headers: {
          Authorization: `Bearer ${effectiveDriveToken}`,
        },
        signal: AbortSignal.timeout(10000),
      });
      if (driveRes.ok) {
        const contentType = (driveRes.headers.get('content-type') || '').toLowerCase();
        const arrayBuffer = await driveRes.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        const validMime = detectValidImageMimeFromBuffer(buffer, contentType);
        if (validMime && buffer.length > 200 && buffer.length <= MAX_DIRECT_MEDIA_BYTES) {
          return {
            base64: buffer.toString('base64'),
            mimeType: validMime,
          };
        }
      }
      return null;
    };

    try {
      // Try original binary via alt=media FIRST (1 single Drive API call instead of 2 metadata+thumbnail calls,
      // and sharper resolution for AI OCR). Falls back to thumbnail only if direct media fails or exceeds 10 MB.
      const firstResult = await tryDriveMedia();
      if (firstResult) return firstResult;

      const secondResult = await tryDriveThumb();
      if (secondResult) return secondResult;
    } catch (tokenErr) {
      console.warn('Drive API token fetch on server failed:', tokenErr);
    }
  }

  const candidateUrls: string[] = [];
  if (fileId && !fileId.includes('/')) {
    if (preferHighRes) {
      candidateUrls.push(
        `https://lh3.googleusercontent.com/d/${fileId}=w${thumbDim}`,
        `https://drive.google.com/uc?export=download&id=${fileId}&confirm=t`,
        `https://drive.google.com/thumbnail?sz=w${thumbDim}&id=${fileId}`
      );
    } else {
      candidateUrls.push(
        `https://lh3.googleusercontent.com/d/${fileId}=w${thumbDim}`,
        `https://drive.google.com/thumbnail?sz=w${thumbDim}&id=${fileId}`,
        `https://drive.google.com/uc?export=download&id=${fileId}&confirm=t`
      );
    }
  }
  if (urlOrFileId.startsWith('http://') || urlOrFileId.startsWith('https://')) {
    if (!candidateUrls.includes(urlOrFileId)) {
      candidateUrls.push(urlOrFileId);
    }
  }

  let lastFetchErr: any = null;
  for (const targetUrl of candidateUrls) {
    let attempts = 0;
    while (attempts < 2) {
      try {
        attempts++;
        const res = await fetch(targetUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(9000),
        });
        if (res.ok) {
          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (contentType.includes('image/') && !contentType.includes('text/html')) {
            const arrayBuffer = await res.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            const validMime = detectValidImageMimeFromBuffer(buffer, contentType);
            if (validMime && buffer.length > 200 && buffer.length <= MAX_DIRECT_MEDIA_BYTES) {
              return {
                base64: buffer.toString('base64'),
                mimeType: validMime,
              };
            }
          }
        }
      } catch (err: any) {
        lastFetchErr = err;
        if (attempts < 2) {
          await new Promise((r) => setTimeout(r, 350));
        }
      }
    }
  }

  // If public thumbnail URLs failed, try downloading via Service Account
  if (fileId && !fileId.includes('/')) {
    try {
      const auth = getServiceAccountAuth();
      if (auth) {
        const drive = createLightDriveClient(auth);

        const trySaThumb = async (): Promise<{ base64: string; mimeType: string } | null> => {
          try {
            const metaRes = await drive.files.get({ fileId, fields: 'thumbnailLink' });
            const rawThumb = metaRes.data?.thumbnailLink;
            if (rawThumb) {
              const thumbUrl = rawThumb.replace(/=s\d+/, `=s${thumbDim}`);
              const saAccessToken = (await auth.getAccessToken())?.token;
              const thumbRes = await fetch(thumbUrl, {
                headers: saAccessToken ? { Authorization: `Bearer ${saAccessToken}` } : undefined,
                signal: AbortSignal.timeout(8000),
              });
              if (thumbRes.ok) {
                const contentType = (thumbRes.headers.get('content-type') || '').toLowerCase();
                const arrayBuffer = await thumbRes.arrayBuffer();
                const buffer = Buffer.from(arrayBuffer);
                const validMime = detectValidImageMimeFromBuffer(buffer, contentType);
                if (validMime && buffer.length > 200) {
                  return {
                    base64: buffer.toString('base64'),
                    mimeType: validMime,
                  };
                }
              }
            }
          } catch (saThumbErr) {
            console.warn('Service Account thumbnail fetch failed:', saThumbErr);
          }
          return null;
        };

        const trySaMedia = async (): Promise<{ base64: string; mimeType: string } | null> => {
          const res = await drive.files.get(
            { fileId, alt: 'media' },
            { responseType: 'arraybuffer' }
          );
          if (res.data) {
            const buffer = Buffer.from(res.data as ArrayBuffer);
            const validMime = detectValidImageMimeFromBuffer(buffer, res.headers['content-type'] as string);
            if (validMime && buffer.length > 200 && buffer.length <= MAX_DIRECT_MEDIA_BYTES) {
              return {
                base64: buffer.toString('base64'),
                mimeType: validMime,
              };
            }
          }
          return null;
        };

        const firstSa = preferHighRes ? await trySaMedia() : await trySaThumb();
        if (firstSa) return firstSa;

        const secondSa = preferHighRes ? await trySaThumb() : await trySaMedia();
        if (secondSa) return secondSa;
      }
    } catch (saErr) {
      console.warn('Service Account direct file download failed:', saErr);
    }
  }

  throw lastFetchErr || new Error('Gagal mengunduh foto bukti dari Google Drive (Izin akses dibatasi). Silakan pastikan akses foto diset ke "Siapa saja yang memiliki link".');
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

// AI Screen Recapture & Spoofing Detection Endpoint
const handleCheckScreenRecapture = async (req: express.Request, res: express.Response) => {
  try {
    const { imageBase64, imageUrl, fileId, googleAccessToken, activityInfo } = req.body;

    if (!imageBase64 && !imageUrl && !fileId) {
      return res.status(400).json({
        success: false,
        error: 'Parameter gambar (imageBase64, imageUrl, atau fileId) wajib disertakan.',
      });
    }

    let base64Data = '';
    let mimeType = 'image/jpeg';

    if (imageBase64) {
      if (imageBase64.startsWith('data:')) {
        const parts = imageBase64.split(',');
        const mimeMatch = parts[0].match(/:(.*?);/);
        if (mimeMatch) mimeType = mimeMatch[1];
        base64Data = parts[1] || '';
      } else {
        base64Data = imageBase64;
      }
    } else {
      const fetched = await fetchImageAsBase64(imageUrl || fileId, googleAccessToken);
      base64Data = fetched.base64;
      mimeType = fetched.mimeType;
    }

    if (!base64Data || base64Data.length < 100 || !mimeType.toLowerCase().startsWith('image/')) {
      return res.status(400).json({
        success: false,
        retryable: false,
        error: 'Berkas foto bukti tidak valid atau bukan format gambar (JPG/PNG/WebP).',
      });
    }

    let ai = await getGenAI();

    const prompt = `Anda adalah seorang ahli forensik digital spesialis Deteksi Pemalsuan & Foto Ulang Layar (Screen Recapture / Spoofing Detection) untuk audit kegiatan operasional lapangan.

Tugas Anda:
Periksa secara mendalam foto bukti kegiatan operasional terlampir untuk menentukan apakah:
1. Foto ini adalah FOTO LANGSUNG (AUTHENTIC / DIRECT CAPTURE) dari objek/lokasi fisik nyata di lapangan secara langsung.
2. ATAU Foto ini adalah FOTO DARI LAYAR PERANGKAT (SCREEN RECAPTURE / SPOOFING) di mana pengguna memotret layar monitor komputer, laptop, smartphone lain, tablet, TV, atau layar presentasi.

Indikator forensik yang wajib diperiksa:
- **Pola Moiré**: Garis gelombang/interferensi warna atau bayangan melengkung akibat tabrakan sensor kamera dengan grid pixel layar digital.
- **Bezel / Bingkai Layar**: Tepi monitor, sudut bezel HP/laptop, keyboard, mouse, batas jendela browser/OS, atau tepi layar di pinggir foto.
- **Karakteristik Layar Digital**: Pantulan backlight, pantulan lampu ruangan pada kaca monitor (glare), struktur sub-pixel RGB, garis refresh scanline, teks antarmuka digital sekunder.
- **Perspektif & Depth of Field**: Ketiadaan kedalaman ruang alami, distorsi sudut pemotretan ke layar datar, tekstur warna panel LCD/OLED.

${activityInfo ? `Informasi Kegiatan yang Dilaporkan: ${JSON.stringify(activityInfo)}` : ''}

Berikan analisis yang objektif, teliti, dan terstruktur dalam format JSON.`;

    const candidateModels = [
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite-preview',
      'gemini-4-hydrogen',
      'gemini-3-flash-preview',
    ];
    let response: any = null;
    let modelUsed = '';
    let lastModelError: any = null;
    const attemptErrors: string[] = [];
    const quotaExhaustedModels = new Set<string>();
    const nonRetryableModels = new Set<string>();
    let sawQuotaExceeded = false;
    let sawHighDemand = false;
    let sawAuthError = false;
    let sawNetworkError = false;

    const maxRounds = 1;
    for (let round = 1; round <= maxRounds; round++) {
      let triedAnyModelInRound = false;

      for (const modelName of candidateModels) {
        if (quotaExhaustedModels.has(modelName) || nonRetryableModels.has(modelName)) {
          continue;
        }
        // Circuit breaker: skip models currently in 429/503/404 cooldown so we don't generate repeated errors
        if (isGeminiModelInCooldown(modelName)) {
          attemptErrors.push(`${modelName}@skipped(cooldown)`);
          quotaExhaustedModels.add(modelName);
          continue;
        }
        triedAnyModelInRound = true;

        try {
          const isFlashReasoningModel =
            modelName === 'gemini-4-hydrogen' || modelName === 'gemini-3-flash-preview';
          const modelConfig: Record<string, any> = {
            responseMimeType: 'application/json',
            abortSignal: AbortSignal.timeout(isFlashReasoningModel ? 35000 : 25000),
            ...(isFlashReasoningModel
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                isRecapture: {
                  type: Type.BOOLEAN,
                  description: 'True jika terindikasi kuat/sedang merupakan foto dari layar digital (recapture/spoofing). False jika foto langsung di objek fisik nyata.',
                },
                confidence: {
                  type: Type.NUMBER,
                  description: 'Tingkat keyakinan analisis dalam persentase (0 sampai 100).',
                },
                verdict: {
                  type: Type.STRING,
                  description: 'Status kesimpulan singkat: "AUTHENTIC" (Asli Langsung), "SCREEN_RECAPTURE_DETECTED" (Terdeteksi Foto Layar), atau "SUSPICIOUS" (Mencurigakan).',
                },
                summary: {
                  type: Type.STRING,
                  description: 'Penjelasan ringkas kesimpulan hasil analisis forensik dalam bahasa Indonesia yang profesional.',
                },
                indicators: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: 'Daftar temuan atau bukti spesifik yang teramati (misal: "Terdeteksi pola Moiré pada area tengah", "Terlihat pantulan backlight LCD", dll).',
                },
                reasons: {
                  type: Type.STRING,
                  description: 'Ulasan detail kondisi visual dan karakteristik gambar yang mendukung kesimpulan.',
                },
                recommendation: {
                  type: Type.STRING,
                  description: 'Rekomendasi tindakan untuk Administrator/Auditor.',
                },
              },
              required: ['isRecapture', 'confidence', 'verdict', 'summary', 'indicators', 'recommendation'],
            },
          };

          response = await ai.models.generateContent({
            model: modelName,
            contents: {
              parts: [
                {
                  inlineData: {
                    data: base64Data,
                    mimeType: mimeType || 'image/jpeg',
                  },
                },
                {
                  text: prompt,
                },
              ],
            },
            config: modelConfig,
          });

          if (response && response.text) {
            modelUsed = modelName;
            break;
          }
        } catch (modelErr: any) {
          lastModelError = modelErr;
          const status = modelErr?.status || '';
          const causeCode = String(modelErr?.cause?.code || '');
          const causeMsg = String(modelErr?.cause?.message || modelErr?.cause || '');
          const errMsg = `${String(modelErr?.message || '')} ${causeCode} ${causeMsg}`;
          const errLower = errMsg.toLowerCase();
          const sanitized = errMsg.replace(/AIza[0-9A-Za-z_-]+/g, '[REDACTED]').slice(0, 180);
          attemptErrors.push(`${modelName}@r${round}(${status || causeCode || 'ERR'}): ${sanitized}`);
          console.warn(
            `[check-screen-recapture] Model ${modelName} round ${round}/${maxRounds} failed:`,
            sanitized
          );

          const isAuthErr =
            errMsg.includes('API_KEY_INVALID') ||
            errMsg.includes('PERMISSION_DENIED') ||
            String(status) === '403';

          if (isAuthErr) {
            sawAuthError = true;
            nonRetryableModels.add(modelName);
            break;
          }

          if (isGeminiQuotaError(modelErr)) {
            sawQuotaExceeded = true;
            markGeminiModelCooldown(modelName, modelErr);
            // Skip immediately to fallback model instead of hammering an exhausted quota
            quotaExhaustedModels.add(modelName);
            continue;
          }

          const isSocketReset =
            errMsg.includes('ECONNRESET') ||
            errMsg.includes('UND_ERR_SOCKET') ||
            errMsg.includes('fetch failed') ||
            errMsg.includes('ETIMEDOUT') ||
            errMsg.includes('socket');

          if (isSocketReset) {
            sawNetworkError = true;
            // Re-create client to avoid reusing a stale keep-alive connection
            ai = await getGenAI(true);
          }

          const isTimeoutErr = isGeminiTimeoutOrAbortError(modelErr);

          if (isTimeoutErr) {
            sawNetworkError = true;
            ai = await getGenAI(true);
            markGeminiModelCooldown(modelName, modelErr, 90 * 1000, 'timeout/aborted');
          }

          const isHighDemandErr =
            String(status) === '503' ||
            errMsg.includes('503') ||
            errMsg.includes('UNAVAILABLE') ||
            errLower.includes('high demand') ||
            errMsg.includes('504') ||
            errMsg.includes('DEADLINE_EXCEEDED');

          if (isHighDemandErr) {
            sawHighDemand = true;
            // Pause model briefly (3 minutes) during 503 High Demand / 504 outages so repeated calls route straight to fallback
            markGeminiModelCooldown(modelName, modelErr, 3 * 60 * 1000);
          } else if (!isTimeoutErr) {
            const isModelUnavailable =
              String(status) === '404' ||
              errMsg.includes('404') ||
              errMsg.includes('NOT_FOUND') ||
              errLower.includes('no longer available');
            if (isModelUnavailable) {
              markGeminiModelCooldown(modelName, modelErr, 24 * 60 * 60 * 1000);
            }
            if (!isSocketReset) {
              nonRetryableModels.add(modelName);
            }
          }
        }
      }

      if (response && response.text) {
        break;
      }

      if (sawAuthError || !triedAnyModelInRound) {
        break;
      }

      const hasRetryableModelLeft = candidateModels.some(
        (m) => !quotaExhaustedModels.has(m) && !nonRetryableModels.has(m)
      );
      if (!hasRetryableModelLeft) {
        break;
      }

      if (round < maxRounds) {
        // Exponential backoff with jitter (e.g. ~1.6s, ~3.4s) before next round
        const backoffMs = 1400 * Math.pow(2, round - 1) + Math.floor(Math.random() * 500);
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    }

    if (!response || !response.text) {
      const causeCode = String(lastModelError?.cause?.code || '');
      const causeMsg = String(lastModelError?.cause?.message || lastModelError?.cause || '');
      const lastErrMsg = `${String(lastModelError?.message || '')} ${causeCode} ${causeMsg}`;

      if (attemptErrors.length > 0) {
        console.warn('[check-screen-recapture] All attempts failed:', attemptErrors.join(' | '));
      }

      if (
        sawAuthError ||
        lastErrMsg.includes('API_KEY_INVALID') ||
        lastErrMsg.includes('PERMISSION_DENIED') ||
        lastErrMsg.includes('403')
      ) {
        // Use HTTP 500 JSON (not 403) so reverse proxy error_page 403 never overwrites JSON with HTML
        return res.status(500).json({
          success: false,
          retryable: false,
          upstreamStatus: 403,
          error: 'API Key Gemini tidak valid atau izin akses ditolak (403). Periksa pengaturan GEMINI_API_KEY di panel Settings > Secrets.',
        });
      }

      if (
        sawQuotaExceeded ||
        lastErrMsg.includes('429') ||
        lastErrMsg.includes('RESOURCE_EXHAUSTED') ||
        lastErrMsg.toLowerCase().includes('quota')
      ) {
        return res.status(429).json({
          success: false,
          retryable: false,
          upstreamStatus: 429,
          error: 'Batas kuota API Gemini tercapai (429). Silakan tunggu 60 detik lalu klik "Coba Lagi".',
        });
      }

      if (
        sawHighDemand ||
        lastErrMsg.includes('503') ||
        lastErrMsg.includes('UNAVAILABLE') ||
        lastErrMsg.toLowerCase().includes('high demand')
      ) {
        // Use HTTP 500 JSON (not 503) so reverse proxy error_page 502/503/504 never overwrites JSON with HTML
        return res.status(500).json({
          success: false,
          retryable: true,
          upstreamStatus: 503,
          error: 'Server AI Gemini sedang mengalami lonjakan antrean tinggi sementara (503 High Demand). Hasil tidak disimpan ke database — silakan tunggu beberapa detik lalu klik "Coba Lagi".',
        });
      }

      if (
        sawNetworkError ||
        lastErrMsg.includes('ECONNRESET') ||
        lastErrMsg.includes('UND_ERR_SOCKET') ||
        lastErrMsg.includes('fetch failed') ||
        lastErrMsg.includes('ETIMEDOUT') ||
        lastErrMsg.includes('504') ||
        lastErrMsg.includes('DEADLINE_EXCEEDED') ||
        lastErrMsg.includes('aborted')
      ) {
        // Use HTTP 500 JSON (not 503/504) so reverse proxy error_page never overwrites JSON with HTML
        return res.status(500).json({
          success: false,
          retryable: true,
          upstreamStatus: 503,
          error: 'Koneksi ke server AI Gemini terganggu sementara (Network Reset / Timeout). Hasil tidak disimpan ke database — silakan klik "Coba Lagi" beberapa detik lagi.',
        });
      }

      throw lastModelError || new Error('Layanan AI tidak mengembalikan hasil analisis. Silakan coba sesaat lagi.');
    }

    const resultText = response.text || '{}';
    let parsedResult: any;
    let parsedCleanly = false;
    try {
      parsedResult = JSON.parse(resultText);
      parsedCleanly = true;
    } catch {
      parsedResult = {
        isRecapture: false,
        confidence: 50,
        verdict: 'SUSPICIOUS',
        summary: resultText,
        indicators: ['Format respons AI berupa teks naratif'],
        recommendation: 'Periksa manual foto bukti kegiatan.',
      };
    }

    // Stage 2 (Conditional Escalation for Ambiguous Cases):
    // If primary lite model returned SUSPICIOUS or confidence < 85%,
    // perform a forensic second-opinion pass with gemini-4-hydrogen (fallback: gemini-3-flash-preview) when not in cooldown.
    let escalated = false;
    const ESCALATION_MODELS = ['gemini-4-hydrogen', 'gemini-3-flash-preview'];
    const rawPrimaryConf = Number(parsedResult?.confidence ?? 0);
    const primaryConfidence =
      rawPrimaryConf > 0 && rawPrimaryConf <= 1 ? Math.round(rawPrimaryConf * 100) : rawPrimaryConf;
    if (parsedResult && typeof parsedResult === 'object' && rawPrimaryConf > 0 && rawPrimaryConf <= 1) {
      parsedResult.confidence = primaryConfidence;
    }
    const primaryVerdict = String(parsedResult?.verdict || '').toUpperCase();
    const shouldEscalate =
      (modelUsed === 'gemini-3.5-flash-lite' || modelUsed === 'gemini-3.1-flash-lite-preview') &&
      ESCALATION_MODELS.some((m) => !isGeminiModelInCooldown(m)) &&
      (!parsedCleanly || primaryVerdict === 'SUSPICIOUS' || primaryConfidence < 85);

    if (shouldEscalate) {
      for (const escalationModel of ESCALATION_MODELS) {
        if (isGeminiModelInCooldown(escalationModel)) {
          continue;
        }
        try {
          const escalationConfig: Record<string, any> = {
            responseMimeType: 'application/json',
            abortSignal: AbortSignal.timeout(35000),
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                isRecapture: {
                  type: Type.BOOLEAN,
                  description: 'True jika terindikasi kuat/sedang merupakan foto dari layar digital (recapture/spoofing). False jika foto langsung di objek fisik nyata.',
                },
                confidence: {
                  type: Type.NUMBER,
                  description: 'Tingkat keyakinan analisis dalam persentase (0 sampai 100).',
                },
                verdict: {
                  type: Type.STRING,
                  description: 'Status kesimpulan singkat: "AUTHENTIC" (Asli Langsung), "SCREEN_RECAPTURE_DETECTED" (Terdeteksi Foto Layar), atau "SUSPICIOUS" (Mencurigakan).',
                },
                summary: {
                  type: Type.STRING,
                  description: 'Penjelasan ringkas kesimpulan hasil analisis forensik dalam bahasa Indonesia yang profesional.',
                },
                indicators: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: 'Daftar temuan atau bukti spesifik yang teramati (misal: "Terdeteksi pola Moiré pada area tengah", "Terlihat pantulan backlight LCD", dll).',
                },
                reasons: {
                  type: Type.STRING,
                  description: 'Ulasan detail kondisi visual dan karakteristik gambar yang mendukung kesimpulan.',
                },
                recommendation: {
                  type: Type.STRING,
                  description: 'Rekomendasi tindakan untuk Administrator/Auditor.',
                },
              },
              required: ['isRecapture', 'confidence', 'verdict', 'summary', 'indicators', 'recommendation'],
            },
          };

          const escalationRes = await ai.models.generateContent({
            model: escalationModel,
            contents: {
              parts: [
                {
                  inlineData: {
                    data: base64Data,
                    mimeType: mimeType || 'image/jpeg',
                  },
                },
                {
                  text: prompt,
                },
              ],
            },
            config: escalationConfig,
          });

          if (escalationRes?.text) {
            const escalatedParsed = JSON.parse(escalationRes.text);
            if (escalatedParsed && typeof escalatedParsed === 'object') {
              parsedResult = escalatedParsed;
              modelUsed = escalationModel;
              escalated = true;
              break;
            }
          }
        } catch (escalateErr: any) {
          const escMsg = `${String(escalateErr?.message || '')} ${String(escalateErr?.cause?.message || '')}`;
          const escLower = escMsg.toLowerCase();
          const escStatus = String(escalateErr?.status || '');
          if (isGeminiQuotaError(escalateErr)) {
            markGeminiModelCooldown(escalationModel, escalateErr);
          } else if (
            escStatus === '404' ||
            escMsg.includes('404') ||
            escMsg.includes('NOT_FOUND') ||
            escLower.includes('no longer available')
          ) {
            markGeminiModelCooldown(escalationModel, escalateErr, 24 * 60 * 60 * 1000);
          } else if (
            escStatus === '503' ||
            escMsg.includes('503') ||
            escMsg.includes('UNAVAILABLE') ||
            escLower.includes('high demand')
          ) {
            markGeminiModelCooldown(escalationModel, escalateErr, 3 * 60 * 1000);
          } else if (isGeminiTimeoutOrAbortError(escalateErr)) {
            ai = await getGenAI(true);
            markGeminiModelCooldown(escalationModel, escalateErr, 90 * 1000, 'timeout/aborted');
          }
          console.warn(
            `[check-screen-recapture] Secondary escalation (${escalationModel}) skipped, trying next or keeping Stage 1 result:`,
            escMsg.slice(0, 180)
          );
        }
      }
    }

    return res.json({
      success: true,
      modelUsed,
      fallbackUsed: modelUsed !== candidateModels[0],
      escalated,
      attemptErrors: attemptErrors.length > 0 ? attemptErrors : undefined,
      data: parsedResult,
    });
  } catch (error: any) {
    console.error('Error in check-screen-recapture:', error);
    let userFacingError = error.message || 'Terjadi kesalahan saat memproses analisis AI Screen Recapture.';
    let statusCode = 500;

    if (typeof userFacingError === 'string' && userFacingError.includes('{')) {
      try {
        const jsonMatch = userFacingError.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed?.error?.message) {
            if (parsed.error.code === 503 || parsed.error.status === 'UNAVAILABLE') {
              statusCode = 500;
              userFacingError = 'Server AI Gemini sedang mengalami lonjakan antrean tinggi sementara (503 High Demand). Silakan klik "Coba Lagi" dalam beberapa detik.';
            } else {
              userFacingError = parsed.error.message;
            }
          }
        }
      } catch {
        // keep original
      }
    }

    if (
      userFacingError.includes('429') ||
      userFacingError.toLowerCase().includes('quota exceeded') ||
      userFacingError.includes('RESOURCE_EXHAUSTED') ||
      userFacingError.toLowerCase().includes('rate limit')
    ) {
      statusCode = 429;
      userFacingError =
        'Batas kuota (Rate Limit 429) API Gemini tercapai. Silakan tunggu sekitar 30–45 detik lalu coba lagi.';
    }

    // Avoid returning 403/502/503/504 so reverse proxy never intercepts JSON error responses
    if (statusCode === 403 || statusCode === 502 || statusCode === 503 || statusCode === 504) {
      statusCode = 500;
    }

    return res.status(statusCode).json({
      success: false,
      retryable: statusCode === 500 || statusCode === 429,
      error: userFacingError,
    });
  }
};

expressApp.post('/api/ai/check-screen-recapture', handleCheckScreenRecapture);
expressApp.post('/ai/check-screen-recapture', handleCheckScreenRecapture);

// Hybrid AI BBM Receipt Verification Endpoint (Flash-Lite primary -> Flash escalation)
const BBM_RECEIPT_EXTRACTION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    isReceiptReadable: {
      type: Type.BOOLEAN,
      description: 'True jika gambar adalah struk/nota pembelian BBM yang teks utamanya masih dapat dibaca. False jika buram parah, gelap, terpotong, atau bukan nota BBM.',
    },
    confidence: {
      type: Type.NUMBER,
      description: 'Tingkat keyakinan pembacaan OCR pada angka nominal, tanggal, jenis BBM, dan plat nomor (0 sampai 100).',
    },
    nominalNota: {
      type: Type.NUMBER,
      description: 'Total nominal rupiah yang dibayarkan untuk pembelian BBM pada struk (angka bulat tanpa titik/koma, misal 150000). Ambil Total/Jumlah Bayar/Total Harga, BUKAN harga per liter dan BUKAN uang kembalian. Isi 0 jika tidak terbaca.',
    },
    tanggalNotaRaw: {
      type: Type.STRING,
      description: 'Salin teks tanggal APA ADANYA persis seperti tercetak pada struk TANPA mengubah urutan angka atau format (misal "08/12/2026", "08-12-26", "08 Des 2026", "2026-12-08"). Jangan menukar hari dan bulan. Kosongkan ("") jika tidak terbaca.',
    },
    tanggalNota: {
      type: Type.STRING,
      description: 'Konversi tanggal transaksi BBM pada struk ke format YYYY-MM-DD mengikuti format Indonesia DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, atau DD/MM/YY (hari di depan, bulan di tengah, tahun di belakang — BUKAN format US MM/DD/YYYY). Contoh: "08/12/2026" = 8 Desember 2026 -> "2026-12-08" (BUKAN "2026-08-12"). Kosongkan ("") jika tidak terbaca.',
    },
    waktuNota: {
      type: Type.STRING,
      description: 'Jam/waktu transaksi pembelian BBM yang tercetak pada struk dalam format 24 jam HH:MM (misal "14:32" atau "08:05"). Ambil jam dan menit transaksi, bukan nomor shift. Kosongkan ("") jika tidak tercetak atau tidak terbaca.',
    },
    platNomorNota: {
      type: Type.STRING,
      description: 'Nomor polisi / plat nomor kendaraan yang tercetak pada struk SPBU (misal pada struk Pertalite mobil / MyPertamina), huruf kapital tanpa spasi/tanda baca (misal B1234XYZ). Kosongkan ("") jika tidak ada plat nomor pada struk (jangan mengarang atau mengambil kode SPBU/shift/nozzle).',
    },
    jenisBbm: {
      type: Type.STRING,
      description: 'Jenis atau nama produk BBM yang tertera pada struk (misal "Pertalite", "Pertamax", "Bio Solar", "Dexlite", "Pertamina Dex", "Pertamax Turbo", "Shell Super", dll). Kosongkan ("") jika tidak tertera.',
    },
    noTransaksiNota: {
      type: Type.STRING,
      description: 'Nomor atau ID Transaksi yang tercetak pada struk SPBU/POS/EDC, yang dapat berlabel: "Nomor Transaksi", "ID Transaksi", "No. Trans", "No.Trans", "No. Nota", "Nomor Nota", "No. Struk", "No. Bon", "No. Urut", "Urut", "Trans No.", "Trans ID", "Transaction ID", "Trx ID", "Trx No", "Receipt No.", "Receipt ID", "Bill No.", "Doc No.", "Invoice No.", "Inv No.", "Seq No.", "Ref No.", "No. Ref", "Reff No.", "Trace No.", atau "STAN" (misal "104829", "000045812", "42", dll). Hanya ambil kode/angka nomor transaksinya saja tanpa teks labelnya. Kosongkan ("") jika tidak ada atau tidak terbaca.',
    },
    kodeSpbu: {
      type: Type.STRING,
      description: 'Nomor atau kode identitas SPBU yang tercetak pada struk (misal "34.134.08" atau "31.123.01"). Kosongkan ("") jika tidak terbaca.',
    },
    namaSpbu: {
      type: Type.STRING,
      description: 'Nama atau lokasi POM bensin / SPBU yang tercetak di bagian header atas struk (misal "SPBU 34.134.08 DUREN SAWIT", "SHELL ANTASARI", "BP KELAPA GADING", "VIVO BEKASI", "SPBU JL. RAYA BOGOR KM 28"). Ambil ringkas maksimal 1 baris nama/lokasi SPBU tanpa nomor telepon. Kosongkan ("") jika tidak tercetak atau tidak terbaca.',
    },
    isNonStandardHandwritten: {
      type: Type.BOOLEAN,
      description: 'Bernilai true JIKA nota BBM merupakan nota non-standar yang menggunakan tulisan tangan (misal bon kontan tulis tangan, kuitansi manual, nota eceran/pertamini tulis tangan, atau struk yang nominal/tanggal/rincian BBM-nya ditulis dengan tangan/pulpen, bukan tercetak otomatis dari mesin printer SPBU). Bernilai false jika merupakan struk cetak mesin printer SPBU resmi.',
    },
    summary: {
      type: Type.STRING,
      description: 'Ringkasan sangat singkat (maks 1 kalimat bahasa Indonesia) mengenai informasi yang terbaca di nota BBM.',
    },
  },
  required: [
    'isReceiptReadable',
    'confidence',
    'nominalNota',
    'tanggalNotaRaw',
    'tanggalNota',
    'platNomorNota',
    'jenisBbm',
    'noTransaksiNota',
    'isNonStandardHandwritten',
    'summary',
  ],
};

function columnIndexToLetter(colIdx: number): string {
  let letter = '';
  let temp = colIdx;
  while (temp >= 0) {
    letter = String.fromCharCode((temp % 26) + 65) + letter;
    temp = Math.floor(temp / 26) - 1;
  }
  return letter;
}

async function resolveActiveSheetsToken(googleAccessToken?: string): Promise<string> {
  try {
    const serverTokenRes = await getServerAccessToken();
    if (serverTokenRes.token) {
      return serverTokenRes.token;
    }
  } catch {
    // fallback to googleAccessToken below
  }
  if (
    typeof googleAccessToken === 'string' &&
    googleAccessToken.trim() &&
    googleAccessToken !== 'mock_demo_token'
  ) {
    return googleAccessToken.trim();
  }
  return '';
}

async function expandLaporanGridColumnsIfNeededOnServer(
  activeToken: string,
  spreadsheetId: string,
  minColumns: number
): Promise<boolean> {
  try {
    const metaRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties(sheetId,title,gridProperties.columnCount)`,
      { headers: { Authorization: `Bearer ${activeToken}` } }
    );
    if (!metaRes.ok) return false;
    const meta = await metaRes.json();
    const targetSheet = (meta?.sheets || []).find(
      (s: any) => String(s?.properties?.title || '').trim().toLowerCase() === 'laporan'
    );
    if (!targetSheet) return false;

    const currentCols = Number(targetSheet.properties?.gridProperties?.columnCount || 0);
    const sheetId = targetSheet.properties?.sheetId;
    if (typeof sheetId !== 'number' || currentCols >= minColumns) return false;

    const addCols = Math.max(minColumns - currentCols, 4);
    const batchRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requests: [
            {
              appendDimension: {
                sheetId,
                dimension: 'COLUMNS',
                length: addCols,
              },
            },
          ],
        }),
      }
    );
    return batchRes.ok;
  } catch {
    return false;
  }
}

interface DuplicateCheckCacheEntry {
  spreadsheetId: string;
  timestamp: number;
  mutationVersion: number;
  laporanRows: any[][];
  cancelledUids: Set<string>;
  rowIndicesReliable: boolean;
  headerIndicesReliable: boolean;
}

interface DuplicateItemMetadata {
  requestId?: string;
  tanggalPenggunaan?: string;
  nominal?: number;
  keterangan?: string;
}

let duplicateCheckMemoryCache: DuplicateCheckCacheEntry | null = null;
const DUPLICATE_CHECK_CACHE_TTL_MS = 90 * 1000; // 90 seconds in-memory cache for rapid batch AI checks (0 extra sync delay)
const duplicateCheckInFlight = new Map<
  string,
  Promise<{ laporanRows: any[][]; cancelledUids: Set<string> } | null>
>();

function buildCompactLaporanRowsFromUsageItems(items: UsageReportItem[]): any[][] {
  const header = [
    'ItemUID',
    'UID',
    'TanggalPenggunaan',
    'Nominal',
    'Keterangan',
    'StatusManager',
    'StatusAdmin',
    'BBMVerified',
    'NoTransaksiBBM',
  ];
  const rows: any[][] = [header];
  for (const it of items) {
    rows.push([
      it.id,
      it.requestId,
      it.tanggalPenggunaan || '',
      it.nominal || 0,
      it.keterangan || '',
      it.statusManager || '',
      it.statusAdmin || '',
      it.bbmVerified || it.nonBbmVerified || '',
      it.noTransaksiBBM || '',
    ]);
  }
  return rows;
}

function updateDuplicateCheckCacheInPlace(
  spreadsheetId: string,
  itemId: string,
  bbmVerified: string,
  noTransaksiBBM?: string,
  clearNoTransaksi?: boolean,
  metadata?: DuplicateItemMetadata
): void {
  if (!duplicateCheckMemoryCache || duplicateCheckMemoryCache.spreadsheetId !== spreadsheetId) {
    return;
  }
  const rows = duplicateCheckMemoryCache.laporanRows;
  if (!rows || rows.length === 0) return;

  const lHeaders = (rows[0] || []).map((h: any) =>
    String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
  );
  let itemUidIdx = lHeaders.findIndex((h: string) => h === 'itemuid' || h === 'itemid' || h === 'id');
  if (itemUidIdx === -1) itemUidIdx = 0;
  let reqUidIdx = lHeaders.findIndex((h: string) => h === 'uid' || h === 'requestid' || h === 'requestuid');
  if (reqUidIdx === -1) reqUidIdx = 1;
  let tanggalIdx = lHeaders.findIndex(
    (h: string) => h === 'tanggalpenggunaan' || h === 'tanggalnota' || h === 'tanggal'
  );
  if (tanggalIdx === -1) tanggalIdx = 2;
  let nominalIdx = lHeaders.findIndex((h: string) => h === 'nominal' || h === 'nominalrp' || h === 'jumlah');
  if (nominalIdx === -1) nominalIdx = 3;
  let ketIdx = lHeaders.findIndex((h: string) => h === 'keterangan');
  if (ketIdx === -1) ketIdx = 4;
  const bbmVerIdx = lHeaders.findIndex(
    (h: string) => h === 'bbmverified' || h === 'verifikasibbm' || h === 'bbmverification'
  );
  const noTransIdx = lHeaders.findIndex(
    (h: string) => h === 'notransaksibbm' || h === 'notransaksi' || h === 'nomortransaksibbm'
  );

  const targetUpper = itemId.trim().toUpperCase();
  let matched = false;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row)) continue;
    if (String(row[itemUidIdx] || '').trim().toUpperCase() === targetUpper) {
      if (bbmVerIdx !== -1) row[bbmVerIdx] = bbmVerified;
      if (noTransIdx !== -1) {
        if (clearNoTransaksi) {
          row[noTransIdx] = '';
        } else if (noTransaksiBBM) {
          row[noTransIdx] = noTransaksiBBM;
        }
      }
      matched = true;
      break;
    }
  }

  if (!matched) {
    // Append a synthetic row cleanly so duplicateCheckMemoryCache remains valid and fresh without re-fetching Sheets
    const syntheticRow: any[] = [];
    syntheticRow[itemUidIdx] = itemId.trim();
    syntheticRow[reqUidIdx] = String(metadata?.requestId || '').trim() || itemId.trim();
    if (metadata?.tanggalPenggunaan !== undefined) syntheticRow[tanggalIdx] = metadata.tanggalPenggunaan;
    if (metadata?.nominal !== undefined) syntheticRow[nominalIdx] = metadata.nominal;
    if (metadata?.keterangan !== undefined) syntheticRow[ketIdx] = metadata.keterangan;
    if (bbmVerIdx !== -1) syntheticRow[bbmVerIdx] = bbmVerified;
    if (noTransIdx !== -1) {
      syntheticRow[noTransIdx] = clearNoTransaksi ? '' : (noTransaksiBBM || '');
    }
    rows.push(syntheticRow);
    // Tail synthetic position is not guaranteed to match physical sheet row index
    duplicateCheckMemoryCache.rowIndicesReliable = false;
  }
}

async function loadDuplicateCheckSnapshot(
  targetSpreadsheetId: string,
  googleAccessToken?: string
): Promise<{ laporanRows: any[][]; cancelledUids: Set<string> } | null> {
  const [usageMod, historyMod] = await Promise.all([loadUsageRoutes(), loadHistoryRoutes()]);
  const now = Date.now();
  const currentMutationVersion = usageMod.getUsageCacheMutationVersion();

  if (
    duplicateCheckMemoryCache &&
    duplicateCheckMemoryCache.spreadsheetId === targetSpreadsheetId &&
    now - duplicateCheckMemoryCache.timestamp < DUPLICATE_CHECK_CACHE_TTL_MS
  ) {
    if (duplicateCheckMemoryCache.mutationVersion === currentMutationVersion) {
      return {
        laporanRows: duplicateCheckMemoryCache.laporanRows,
        cancelledUids: duplicateCheckMemoryCache.cancelledUids,
      };
    }

    // Usage cache was updated in-place: rebuild from fresh RAM without re-reading Sheets
    const freshUsage = usageMod.getFreshUsageCacheItems(targetSpreadsheetId, DUPLICATE_CHECK_CACHE_TTL_MS);
    if (freshUsage) {
      const rebuiltRows = buildCompactLaporanRowsFromUsageItems(freshUsage.items);
      const ramCancelled =
        historyMod.getFreshCancelledUidsFromRam(targetSpreadsheetId, 3 * 60 * 1000) ||
        duplicateCheckMemoryCache.cancelledUids;
      duplicateCheckMemoryCache = {
        spreadsheetId: targetSpreadsheetId,
        timestamp: now,
        mutationVersion: freshUsage.mutationVersion,
        laporanRows: rebuiltRows,
        cancelledUids: ramCancelled,
        rowIndicesReliable: false,
        headerIndicesReliable: false,
      };
      return {
        laporanRows: rebuiltRows,
        cancelledUids: ramCancelled,
      };
    }
  }

  const existingInFlight = duplicateCheckInFlight.get(targetSpreadsheetId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const fetchPromise = (async () => {
    try {
      const freshUsage = await usageMod.getWarmUsageCacheForDuplicateCheck(
        targetSpreadsheetId,
        DUPLICATE_CHECK_CACHE_TTL_MS
      );
      let laporanRows: any[][] = [];
      let pengajuanRows: any[][] = [];
      let rowIndicesReliable = false;
      let cancelledUids: Set<string> | null = null;

      if (freshUsage) {
        // Reuse fresh Laporan data from RAM and check warm history cancelledUids before hitting Sheets
        laporanRows = buildCompactLaporanRowsFromUsageItems(freshUsage.items);
        cancelledUids = await historyMod.getWarmCancelledUids(targetSpreadsheetId, 3 * 60 * 1000);
        if (!cancelledUids) {
          const activeToken = await resolveActiveSheetsToken(googleAccessToken);
          if (!activeToken) return null;
          const pengajuanRes = await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/${encodeURIComponent('Pengajuan!A:I')}`,
            {
              headers: { Authorization: `Bearer ${activeToken}` },
              signal: AbortSignal.timeout(6000),
            }
          );
          if (!pengajuanRes.ok) return null;
          const pJson = await pengajuanRes.json();
          pengajuanRows = Array.isArray(pJson?.values) ? pJson.values : [];
        }
      } else {
        const activeToken = await resolveActiveSheetsToken(googleAccessToken);
        if (!activeToken) return null;
        const batchRes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values:batchGet?ranges=Laporan&ranges=Pengajuan!A:I`,
          {
            headers: { Authorization: `Bearer ${activeToken}` },
            signal: AbortSignal.timeout(6000),
          }
        );
        if (!batchRes.ok) return null;

        const batchJson = await batchRes.json();
        const valueRanges: any[] = Array.isArray(batchJson?.valueRanges) ? batchJson.valueRanges : [];
        laporanRows = Array.isArray(valueRanges[0]?.values) ? valueRanges[0].values : [];
        pengajuanRows = Array.isArray(valueRanges[1]?.values) ? valueRanges[1].values : [];
        rowIndicesReliable = true;
      }

      if (!cancelledUids) {
        cancelledUids = new Set<string>();
        if (pengajuanRows.length > 1) {
          const pHeaders = (pengajuanRows[0] || []).map((h: any) =>
            String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
          );
          let pUidIdx = pHeaders.findIndex((h: string) => h === 'uid' || h === 'requestid');
          if (pUidIdx === -1) pUidIdx = 0;
          let pStatusIdx = pHeaders.findIndex((h: string) => h === 'status');
          if (pStatusIdx === -1) pStatusIdx = 7;

          for (let i = 1; i < pengajuanRows.length; i++) {
            const pRow = pengajuanRows[i] || [];
            const pUid = String(pRow[pUidIdx] || '').trim().toUpperCase();
            const pStatus = String(pRow[pStatusIdx] || '').trim().toUpperCase();
            if (pUid && pStatus === 'CANCELLED') {
              cancelledUids.add(pUid);
            }
          }
        }
      }

      duplicateCheckMemoryCache = {
        spreadsheetId: targetSpreadsheetId,
        timestamp: Date.now(),
        mutationVersion: freshUsage ? freshUsage.mutationVersion : currentMutationVersion,
        laporanRows,
        cancelledUids,
        rowIndicesReliable,
        headerIndicesReliable: rowIndicesReliable,
      };
      if (rowIndicesReliable) {
        usageMod.seedLaporanRowAndHeaderCacheFromRows(targetSpreadsheetId, laporanRows);
      }

      return { laporanRows, cancelledUids };
    } finally {
      duplicateCheckInFlight.delete(targetSpreadsheetId);
    }
  })();

  duplicateCheckInFlight.set(targetSpreadsheetId, fetchPromise);
  return fetchPromise;
}

async function findDuplicateBbmTransactionOnServer(params: {
  spreadsheetId?: string;
  currentItemId?: string;
  noTransaksiNota: string;
  tanggalNota?: string;
  tanggalInput?: string;
  waktuNota?: string;
  kodeSpbu?: string;
  namaSpbu?: string;
  nominalNota?: number | null;
  nominalInput?: number;
  googleAccessToken?: string;
}): Promise<{ duplicateOfRequestUid: string; duplicateOfItemId: string } | null> {
  const targetNorm = normalizeNoTransaksiForComparison(params.noTransaksiNota);
  if (!targetNorm) return null;

  const targetSpreadsheetId =
    (typeof params.spreadsheetId === 'string' &&
    params.spreadsheetId.trim() &&
    params.spreadsheetId !== 'mock_sheet_id'
      ? params.spreadsheetId.trim()
      : '') || readServerConfig().spreadsheetId;
  if (!targetSpreadsheetId) return null;

  try {
    const snapshot = await loadDuplicateCheckSnapshot(targetSpreadsheetId, params.googleAccessToken);
    if (!snapshot) return null;
    const { laporanRows, cancelledUids } = snapshot;

    if (laporanRows.length <= 1) return null;

    const lHeaders = (laporanRows[0] || []).map((h: any) =>
      String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
    );
    let itemUidIdx = lHeaders.findIndex((h: string) => h === 'itemuid' || h === 'itemid' || h === 'id');
    if (itemUidIdx === -1) itemUidIdx = 0;
    let reqUidIdx = lHeaders.findIndex((h: string) => h === 'uid' || h === 'requestid' || h === 'requestuid');
    if (reqUidIdx === -1) reqUidIdx = 1;
    let tanggalIdx = lHeaders.findIndex(
      (h: string) => h === 'tanggalpenggunaan' || h === 'tanggalnota' || h === 'tanggal'
    );
    if (tanggalIdx === -1) tanggalIdx = 2;
    let nominalIdx = lHeaders.findIndex((h: string) => h === 'nominal' || h === 'nominalrp' || h === 'jumlah');
    if (nominalIdx === -1) nominalIdx = 3;
    let statusManagerIdx = lHeaders.findIndex((h: string) => h === 'statusmanager');
    if (statusManagerIdx === -1) statusManagerIdx = 7;
    let statusAdminIdx = lHeaders.findIndex((h: string) => h === 'statusadmin');
    if (statusAdminIdx === -1) statusAdminIdx = 9;
    const noTransIdx = lHeaders.findIndex(
      (h: string) => h === 'notransaksibbm' || h === 'notransaksi' || h === 'nomortransaksibbm'
    );
    const bbmVerifiedIdx = lHeaders.findIndex(
      (h: string) => h === 'bbmverified' || h === 'verifikasibbm' || h === 'bbmverification'
    );

    if (noTransIdx === -1 && bbmVerifiedIdx === -1) {
      return null;
    }

    const currentItemUpper = String(params.currentItemId || '').trim().toUpperCase();

    // Resolve the current item's parent request UID if present in Laporan so we can label same-UID active item duplicates clearly
    let currentRequestUidUpper = '';
    if (currentItemUpper) {
      for (let i = 1; i < laporanRows.length; i++) {
        const r = laporanRows[i] || [];
        if (String(r[itemUidIdx] || '').trim().toUpperCase() === currentItemUpper) {
          currentRequestUidUpper = String(r[reqUidIdx] || '').trim().toUpperCase();
          break;
        }
      }
    }

    for (let i = 1; i < laporanRows.length; i++) {
      const row = laporanRows[i] || [];
      const rowItemId = String(row[itemUidIdx] || '').trim();
      const rowItemUpper = rowItemId.toUpperCase();
      const rowReqUid = String(row[reqUidIdx] || '').trim();
      if (!rowItemId || !rowReqUid) continue;
      if (currentItemUpper && rowItemUpper === currentItemUpper) continue;
      if (cancelledUids.has(rowReqUid.toUpperCase())) continue;

      // Exclude rejected items so a rejected receipt row never blocks a new or corrected item
      const rowStatusMgr = String(row[statusManagerIdx] || '').trim().toUpperCase();
      const rowStatusAdm = String(row[statusAdminIdx] || '').trim().toUpperCase();
      if (rowStatusMgr === 'REJECTED' || rowStatusAdm === 'REJECTED') continue;

      let candidateNoTrans = noTransIdx !== -1 ? String(row[noTransIdx] || '').trim() : '';
      if (candidateNoTrans.toUpperCase().startsWith('TOL|')) {
        continue;
      }
      if (!candidateNoTrans && bbmVerifiedIdx !== -1) {
        const bbmVerStr = String(row[bbmVerifiedIdx] || '').trim();
        const matchFromVer = bbmVerStr.match(/No\.\s*Trans:\s*([A-Za-z0-9\-./]+)/i);
        if (matchFromVer && matchFromVer[1]) {
          candidateNoTrans = matchFromVer[1];
        }
      }
      if (!candidateNoTrans) continue;

      const isDuplicate = areBbmTransactionsDuplicate(
        {
          noTransaksiNota: params.noTransaksiNota,
          tanggalNota: params.tanggalNota,
          tanggalInput: params.tanggalInput,
          waktuNota: params.waktuNota,
          kodeSpbu: params.kodeSpbu,
          namaSpbu: params.namaSpbu,
          nominalNota: params.nominalNota,
          nominalInput: params.nominalInput,
        },
        {
          signatureRaw: candidateNoTrans,
          rowDate: String(row[tanggalIdx] || ''),
          rowNominal: parseReceiptNominal(row[nominalIdx]),
        }
      );

      if (!isDuplicate) continue;

      const isSameRequestUid =
        Boolean(currentRequestUidUpper) && rowReqUid.toUpperCase() === currentRequestUidUpper;
      const duplicateLabel = isSameRequestUid
        ? `${rowReqUid} [item ${rowItemId}]`
        : rowReqUid;

      return {
        duplicateOfRequestUid: duplicateLabel,
        duplicateOfItemId: rowItemId,
      };
    }

    return null;
  } catch (err: any) {
    console.warn('[verify-bbm-receipt] Duplicate transaction check warning:', err?.message || err);
    return null;
  }
}

async function findDuplicateTollReceiptsOnServer(params: {
  spreadsheetId?: string;
  currentItemId?: string;
  items: Array<{ tollSignature?: string; isToll?: boolean; isHandwritten?: boolean; jenis?: string; tanggal?: string; nominal?: number; receiptTime?: string; tollGate?: string; receiptRef?: string; catatan?: string }>;
  googleAccessToken?: string;
}): Promise<CrossRequestTollDuplicateMatch[]> {
  const targetItems: Array<{ itemIndex: number; parsedSig: ReturnType<typeof parseTollSignaturesFromStored>[number] }> = [];
  for (let idx = 0; idx < (params.items || []).length; idx++) {
    const it = params.items[idx];
    const sigStr =
      it?.tollSignature ||
      buildTollReceiptSignature({
        jenis: String(it?.jenis || ''),
        tanggal: String(it?.tanggal || ''),
        nominal: Number(it?.nominal) || 0,
        isHandwritten: Boolean(it?.isHandwritten),
        catatan: String(it?.catatan || ''),
        isToll: it?.isToll,
        tollGate: it?.tollGate,
        receiptTime: it?.receiptTime,
        receiptRef: it?.receiptRef,
      });
    if (!sigStr) continue;
    const parsedList = parseTollSignaturesFromStored(sigStr);
    if (parsedList.length > 0) {
      targetItems.push({ itemIndex: idx, parsedSig: parsedList[0] });
    }
  }

  if (targetItems.length === 0) return [];

  const targetSpreadsheetId =
    (typeof params.spreadsheetId === 'string' &&
    params.spreadsheetId.trim() &&
    params.spreadsheetId !== 'mock_sheet_id'
      ? params.spreadsheetId.trim()
      : '') || readServerConfig().spreadsheetId;
  if (!targetSpreadsheetId) return [];

  try {
    const snapshot = await loadDuplicateCheckSnapshot(targetSpreadsheetId, params.googleAccessToken);
    if (!snapshot) return [];
    const { laporanRows, cancelledUids } = snapshot;

    if (laporanRows.length <= 1) return [];

    const lHeaders = (laporanRows[0] || []).map((h: any) =>
      String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
    );
    let itemUidIdx = lHeaders.findIndex((h: string) => h === 'itemuid' || h === 'itemid' || h === 'id');
    if (itemUidIdx === -1) itemUidIdx = 0;
    let reqUidIdx = lHeaders.findIndex((h: string) => h === 'uid' || h === 'requestid' || h === 'requestuid');
    if (reqUidIdx === -1) reqUidIdx = 1;
    let nominalIdx = lHeaders.findIndex((h: string) => h === 'nominal');
    if (nominalIdx === -1) nominalIdx = 3;
    let keteranganIdx = lHeaders.findIndex((h: string) => h === 'keterangan');
    if (keteranganIdx === -1) keteranganIdx = 4;
    let statusManagerIdx = lHeaders.findIndex((h: string) => h === 'statusmanager');
    if (statusManagerIdx === -1) statusManagerIdx = 7;
    let statusAdminIdx = lHeaders.findIndex((h: string) => h === 'statusadmin');
    if (statusAdminIdx === -1) statusAdminIdx = 9;
    const noTransIdx = lHeaders.findIndex(
      (h: string) => h === 'notransaksibbm' || h === 'notransaksi' || h === 'nomortransaksibbm'
    );

    if (noTransIdx === -1) return [];

    const currentItemUpper = String(params.currentItemId || '').trim().toUpperCase();

    // Resolve the current item's parent request UID so same-UID cross-item duplicates get a clear, non-confusing label
    let currentRequestUidUpper = '';
    if (currentItemUpper) {
      for (let i = 1; i < laporanRows.length; i++) {
        const r = laporanRows[i] || [];
        if (String(r[itemUidIdx] || '').trim().toUpperCase() === currentItemUpper) {
          currentRequestUidUpper = String(r[reqUidIdx] || '').trim().toUpperCase();
          break;
        }
      }
    }

    const matches: CrossRequestTollDuplicateMatch[] = [];
    const matchedItemIndices = new Set<number>();

    for (let i = 1; i < laporanRows.length; i++) {
      const row = laporanRows[i] || [];
      const rowItemId = String(row[itemUidIdx] || '').trim();
      const rowItemUpper = rowItemId.toUpperCase();
      const rowReqUid = String(row[reqUidIdx] || '').trim();
      if (!rowItemId || !rowReqUid) continue;
      if (currentItemUpper && rowItemUpper === currentItemUpper) continue;
      if (cancelledUids.has(rowReqUid.toUpperCase())) continue;

      const rowStatusMgr = String(row[statusManagerIdx] || '').trim().toUpperCase();
      const rowStatusAdm = String(row[statusAdminIdx] || '').trim().toUpperCase();
      if (rowStatusMgr === 'REJECTED' || rowStatusAdm === 'REJECTED') continue;

      const storedNoTrans = String(row[noTransIdx] || '').trim();
      if (!storedNoTrans || !storedNoTrans.toUpperCase().includes('TOL|')) continue;

      const rowTollSigs = parseTollSignaturesFromStored(storedNoTrans);
      if (rowTollSigs.length === 0) continue;

      const isSameRequestUid =
        Boolean(currentRequestUidUpper) && rowReqUid.toUpperCase() === currentRequestUidUpper;
      let duplicateDisplayLabel = rowReqUid;
      if (isSameRequestUid) {
        const rowKet = String(row[keteranganIdx] || '').trim().replace(/\s+/g, ' ').slice(0, 26);
        const rowNom = parseReceiptNominal(row[nominalIdx]);
        const summaryPart = [rowKet, rowNom > 0 ? formatNonBbmRupiah(rowNom) : '']
          .filter(Boolean)
          .join(' ');
        duplicateDisplayLabel = summaryPart
          ? `${summaryPart} [${rowItemId}]`
          : `item ${rowItemId}`;
      }

      for (const target of targetItems) {
        if (matchedItemIndices.has(target.itemIndex)) continue;
        if (rowTollSigs.some((cand) => areTollSignaturesDuplicate(target.parsedSig, cand))) {
          matchedItemIndices.add(target.itemIndex);
          matches.push({
            itemIndex: target.itemIndex,
            duplicateOfRequestUid: rowReqUid,
            duplicateOfItemId: rowItemId,
            isSameRequestUid,
            duplicateDisplayLabel,
          });
        }
      }

      if (matchedItemIndices.size === targetItems.length) {
        break;
      }
    }

    return matches;
  } catch (err: any) {
    console.warn('[verify-non-bbm-receipt] Toll duplicate check warning:', err?.message || err);
    return [];
  }
}

async function updateLaporanBbmVerifiedOnServer(params: {
  spreadsheetId?: string;
  itemId: string;
  bbmVerified: string;
  noTransaksiBBM?: string;
  clearNoTransaksiIfEmpty?: boolean;
  rawNoTransaksiPreserve?: boolean;
  rowNumberHint?: number;
  itemMetadata?: DuplicateItemMetadata;
  googleAccessToken?: string;
}): Promise<boolean> {
  const cleanItemId = String(params.itemId || '').trim();
  const cleanBbmVerified = String(params.bbmVerified || '').trim();
  const rawNoTransaksiStr = String(params.noTransaksiBBM || '').trim();
  const cleanNoTransaksi =
    params.rawNoTransaksiPreserve ||
    rawNoTransaksiStr.toUpperCase().startsWith('BBM|') ||
    rawNoTransaksiStr.toUpperCase().startsWith('TOL|')
      ? rawNoTransaksiStr.slice(0, 900)
      : sanitizeNoTransaksiBbm(rawNoTransaksiStr);
  if (!cleanItemId || !cleanBbmVerified) return false;

  const targetSpreadsheetId =
    (typeof params.spreadsheetId === 'string' &&
    params.spreadsheetId.trim() &&
    params.spreadsheetId !== 'mock_sheet_id'
      ? params.spreadsheetId.trim()
      : '') || readServerConfig().spreadsheetId;
  if (!targetSpreadsheetId) return false;

  const activeToken = await resolveActiveSheetsToken(params.googleAccessToken);
  if (!activeToken) return false;

  try {
    const usageMod = await loadUsageRoutes();
    const targetIdUpper = cleanItemId.toUpperCase();
    let rowNumber = -1;
    let rawHeaders: string[] = [];
    let bbmColIdx = -1;
    let noTransColIdx = -1;

    // 1. Check shared header indices cache first (RAM -> /tmp -> Firestore across cold starts)
    const sharedHdr = await usageMod.resolveCachedLaporanHeaderIndices(targetSpreadsheetId);
    if (sharedHdr && usageMod.isSafeLaporanAiHeaderIndices(sharedHdr.bbmColIdx, sharedHdr.noTransColIdx)) {
      bbmColIdx = sharedHdr.bbmColIdx;
      noTransColIdx = sharedHdr.noTransColIdx;
    }

    // 1b. Check warm shared Laporan row-number cache
    let rowFromCache = false;
    const sharedCachedRow = usageMod.getCachedLaporanRowNumber(targetSpreadsheetId, targetIdUpper);
    if (sharedCachedRow >= 2) {
      rowNumber = sharedCachedRow;
      rowFromCache = true;
    }

    // 2. Check warm duplicateCheckMemoryCache (populated moments earlier during duplicate check).
    // CRITICAL: NEVER read header indices from synthetic compact rows (headerIndicesReliable === false),
    // because buildCompactLaporanRowsFromUsageItems places BBMVerified/NoTransaksiBBM at indices 7/8 (Cols H/I).
    if (
      (rowNumber === -1 || bbmColIdx === -1 || noTransColIdx === -1) &&
      duplicateCheckMemoryCache &&
      duplicateCheckMemoryCache.spreadsheetId === targetSpreadsheetId &&
      Date.now() - duplicateCheckMemoryCache.timestamp < DUPLICATE_CHECK_CACHE_TTL_MS &&
      duplicateCheckMemoryCache.laporanRows.length > 1
    ) {
      const memRows = duplicateCheckMemoryCache.laporanRows;
      if ((bbmColIdx === -1 || noTransColIdx === -1) && duplicateCheckMemoryCache.headerIndicesReliable) {
        const memHeaders = (memRows[0] || []).map((h: any) => String(h || '').trim());
        const foundBbm = memHeaders.findIndex((h) => {
          const norm = h.toLowerCase().replace(/[^a-z0-9]/g, '');
          return norm === 'bbmverified' || norm === 'verifikasibbm' || norm === 'bbmverification';
        });
        const foundNoTrans = memHeaders.findIndex((h) => {
          const norm = h.toLowerCase().replace(/[^a-z0-9]/g, '');
          return norm === 'notransaksibbm' || norm === 'notransaksi' || norm === 'nomortransaksibbm';
        });
        if (usageMod.isSafeLaporanAiHeaderIndices(foundBbm, foundNoTrans)) {
          bbmColIdx = foundBbm;
          noTransColIdx = foundNoTrans;
          usageMod.setCachedLaporanHeaderIndices(targetSpreadsheetId, bbmColIdx, noTransColIdx);
        }
      }

      if (rowNumber === -1 && duplicateCheckMemoryCache.rowIndicesReliable) {
        for (let i = 1; i < memRows.length; i++) {
          const cellVal = String(memRows[i]?.[0] || '').trim().toUpperCase();
          if (cellVal === targetIdUpper) {
            rowNumber = i + 1;
            rowFromCache = true;
            break;
          }
        }
      }
    }

    // 2a. Fallback to client-provided 1-based rowNumberHint for cross-container Vercel requests
    if (
      rowNumber === -1 &&
      typeof params.rowNumberHint === 'number' &&
      Number.isFinite(params.rowNumberHint) &&
      params.rowNumberHint >= 2 &&
      params.rowNumberHint <= 1_000_000
    ) {
      rowNumber = Math.floor(params.rowNumberHint);
      rowFromCache = true;
    }

    // 2b. Verify-Before-Write: if rowNumber came from cache/hint, confirm live Column A actually holds targetIdUpper
    if (rowFromCache && rowNumber >= 2) {
      try {
        const verifyRes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/${encodeURIComponent(`Laporan!A${rowNumber}`)}`,
          { headers: { Authorization: `Bearer ${activeToken}` } }
        );
        if (verifyRes.ok) {
          const verifyJson = await verifyRes.json();
          const liveCell = String(verifyJson?.values?.[0]?.[0] || '').trim().toUpperCase();
          if (liveCell !== targetIdUpper) {
            console.warn(
              `[verify-bbm-receipt] Stale cached row ${rowNumber} for ${cleanItemId} (found "${liveCell}"), re-scanning Laporan!A:A.`
            );
            rowNumber = -1;
            rowFromCache = false;
            usageMod.clearLaporanRowNumberCache(targetSpreadsheetId);
          } else {
            // Confirmed live row position — cache it for subsequent operations on this container
            usageMod.setLaporanRowNumberInCache(targetSpreadsheetId, cleanItemId, rowNumber);
          }
        } else {
          rowNumber = -1;
          rowFromCache = false;
        }
      } catch {
        rowNumber = -1;
        rowFromCache = false;
      }
    }

    // 3. Only query Google Sheets when rowNumber or header indices aren't known yet
    if (rowNumber === -1 || bbmColIdx === -1 || noTransColIdx === -1) {
      if (bbmColIdx !== -1 && noTransColIdx !== -1) {
        const colARes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/Laporan!A:A`,
          { headers: { Authorization: `Bearer ${activeToken}` } }
        );
        if (!colARes.ok) return false;
        const colAJson = await colARes.json();
        const colAValues: any[][] = Array.isArray(colAJson?.values) ? colAJson.values : [];
        usageMod.seedLaporanRowNumbersFromColA(targetSpreadsheetId, colAValues);
        for (let i = 1; i < colAValues.length; i++) {
          const cellVal = String(colAValues[i]?.[0] || '').trim().toUpperCase();
          if (cellVal === targetIdUpper) {
            rowNumber = i + 1;
            break;
          }
        }
      } else {
        // Combine Laporan!1:1 and Laporan!A:A into a single values:batchGet request
        const batchReadRes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values:batchGet?ranges=Laporan!1:1&ranges=Laporan!A:A`,
          { headers: { Authorization: `Bearer ${activeToken}` } }
        );

        if (!batchReadRes.ok) {
          return false;
        }

        const batchReadJson = await batchReadRes.json();
        const readRanges: any[] = Array.isArray(batchReadJson?.valueRanges) ? batchReadJson.valueRanges : [];
        rawHeaders = Array.isArray(readRanges[0]?.values?.[0])
          ? readRanges[0].values[0].map((h: any) => String(h || '').trim())
          : [];
        const colAValues: any[][] = Array.isArray(readRanges[1]?.values) ? readRanges[1].values : [];
        usageMod.seedLaporanRowNumbersFromColA(targetSpreadsheetId, colAValues);

        if (rowNumber === -1) {
          for (let i = 1; i < colAValues.length; i++) {
            const cellVal = String(colAValues[i]?.[0] || '').trim().toUpperCase();
            if (cellVal === targetIdUpper) {
              rowNumber = i + 1;
              break;
            }
          }
        }
      }
    }

    if (rowNumber === -1) {
      // Wait briefly and retry up to 2 times in case row append just finished
      const retryDelaysMs = [1200, 2500];
      for (const delayMs of retryDelaysMs) {
        await new Promise((r) => setTimeout(r, delayMs));
        const retryColARes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/Laporan!A:A`,
          { headers: { Authorization: `Bearer ${activeToken}` } }
        );
        if (retryColARes.ok) {
          const retryJson = await retryColARes.json();
          const retryRows: any[][] = Array.isArray(retryJson?.values) ? retryJson.values : [];
          usageMod.seedLaporanRowNumbersFromColA(targetSpreadsheetId, retryRows);
          for (let i = 1; i < retryRows.length; i++) {
            const cellVal = String(retryRows[i]?.[0] || '').trim().toUpperCase();
            if (cellVal === targetIdUpper) {
              rowNumber = i + 1;
              break;
            }
          }
          if (rowNumber !== -1) break;
        }
      }
    }

    if (rowNumber === -1) {
      console.warn(`[verify-bbm-receipt] Row for ItemUID ${cleanItemId} not found in Laporan sheet.`);
      return false;
    }

    if (bbmColIdx === -1) {
      bbmColIdx = rawHeaders.findIndex((h) => {
        const norm = h.toLowerCase().replace(/[^a-z0-9]/g, '');
        return norm === 'bbmverified' || norm === 'verifikasibbm' || norm === 'bbmverification';
      });
    }

    if (bbmColIdx === -1) {
      bbmColIdx = Math.max(rawHeaders.length > 0 ? rawHeaders.length : 16, usageMod.MIN_VALID_LAPORAN_AI_COL_IDX); // default col Q (16)
      rawHeaders[bbmColIdx] = 'BBMVerified';
      await expandLaporanGridColumnsIfNeededOnServer(activeToken, targetSpreadsheetId, bbmColIdx + 1);
      const headerColLetter = columnIndexToLetter(bbmColIdx);
      await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/Laporan!${headerColLetter}1?valueInputOption=USER_ENTERED`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${activeToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: [['BBMVerified']] }),
        }
      );
    }

    if (noTransColIdx === -1) {
      noTransColIdx = rawHeaders.findIndex((h) => {
        const norm = h.toLowerCase().replace(/[^a-z0-9]/g, '');
        return norm === 'notransaksibbm' || norm === 'notransaksi' || norm === 'nomortransaksibbm';
      });
    }

    if (noTransColIdx === -1) {
      noTransColIdx = Math.max(rawHeaders.length, bbmColIdx + 1, usageMod.MIN_VALID_LAPORAN_AI_COL_IDX + 1); // default col R (17)
      rawHeaders[noTransColIdx] = 'NoTransaksiBBM';
      await expandLaporanGridColumnsIfNeededOnServer(activeToken, targetSpreadsheetId, noTransColIdx + 1);
      const noTransHeaderLetter = columnIndexToLetter(noTransColIdx);
      let hdrPutRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/Laporan!${noTransHeaderLetter}1?valueInputOption=USER_ENTERED`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${activeToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: [['NoTransaksiBBM']] }),
        }
      );
      if (hdrPutRes.status === 400) {
        const expanded = await expandLaporanGridColumnsIfNeededOnServer(
          activeToken,
          targetSpreadsheetId,
          noTransColIdx + 1
        );
        if (expanded) {
          await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/Laporan!${noTransHeaderLetter}1?valueInputOption=USER_ENTERED`,
            {
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${activeToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ values: [['NoTransaksiBBM']] }),
            }
          );
        }
      }
    }

    // Final hard guard: NEVER write AI verification columns into core Laporan columns A..M (indices 0..12)
    if (!usageMod.isSafeLaporanAiHeaderIndices(bbmColIdx, noTransColIdx)) {
      console.error(
        `[verify-bbm-receipt] Aborted write for ${cleanItemId}: unsafe column indices bbmColIdx=${bbmColIdx}, noTransColIdx=${noTransColIdx}.`
      );
      return false;
    }

    usageMod.setCachedLaporanHeaderIndices(targetSpreadsheetId, bbmColIdx, noTransColIdx);

    const colLetter = columnIndexToLetter(bbmColIdx);
    const batchData: { range: string; values: string[][] }[] = [
      {
        range: `Laporan!${colLetter}${rowNumber}`,
        values: [[cleanBbmVerified]],
      },
    ];

    const shouldClearNoTransaksi = Boolean(params.clearNoTransaksiIfEmpty && !cleanNoTransaksi);

    if ((cleanNoTransaksi || shouldClearNoTransaksi) && noTransColIdx >= 0) {
      const noTransLetter = columnIndexToLetter(noTransColIdx);
      batchData.push({
        range: `Laporan!${noTransLetter}${rowNumber}`,
        values: [[shouldClearNoTransaksi ? '' : cleanNoTransaksi]],
      });
    }

    const executeBatchUpdate = () =>
      fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values:batchUpdate`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${activeToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            valueInputOption: 'USER_ENTERED',
            data: batchData,
          }),
        }
      );

    let updateRes = await executeBatchUpdate();

    if (updateRes.status === 400) {
      await expandLaporanGridColumnsIfNeededOnServer(
        activeToken,
        targetSpreadsheetId,
        Math.max(bbmColIdx, noTransColIdx) + 1
      );
      updateRes = await executeBatchUpdate();
    } else if (
      updateRes.status === 429 ||
      updateRes.status === 500 ||
      updateRes.status === 502 ||
      updateRes.status === 503 ||
      updateRes.status === 504
    ) {
      await new Promise((r) => setTimeout(r, 1500));
      updateRes = await executeBatchUpdate();
    }

    if (updateRes.ok) {
      // Update server memory caches in-place so we don't force a full Laporan sheet re-fetch on next read
      usageMod.updateUsageCacheItemInPlace(cleanItemId, {
        spreadsheetId: targetSpreadsheetId,
        bbmVerified: cleanBbmVerified,
        ...(shouldClearNoTransaksi
          ? { clearNoTransaksi: true }
          : { noTransaksiBBM: cleanNoTransaksi || undefined }),
      });
      updateDuplicateCheckCacheInPlace(
        targetSpreadsheetId,
        cleanItemId,
        cleanBbmVerified,
        cleanNoTransaksi || undefined,
        shouldClearNoTransaksi,
        params.itemMetadata
      );
      invalidateServerSyncCache(targetSpreadsheetId, ['laporan']);
      return true;
    }
    return false;
  } catch (err: any) {
    console.warn('[verify-bbm-receipt] Failed to persist BBMVerified on server:', err?.message || err);
    return false;
  }
}

const handleVerifyBbmReceipt = async (req: express.Request, res: express.Response) => {
  try {
    const {
      imageBase64,
      imageUrl,
      fileId,
      googleAccessToken,
      nominalInput,
      tanggalInput,
      platNomorInput,
      vehicleType,
      isGenset,
      isMbpUser,
      itemId,
      requestId,
      spreadsheetId,
      persistToSheet,
      skipDuplicateCheck,
      rowNumberHint,
    } = req.body || {};

    if (!imageBase64 && !imageUrl && !fileId) {
      return res.json({
        success: false,
        skipped: true,
        bbmVerified: '',
        reason: 'Gambar nota tidak disertakan.',
      });
    }

    let base64Data = '';
    let mimeType = 'image/jpeg';

    if (typeof imageBase64 === 'string' && imageBase64.trim()) {
      if (imageBase64.length > 15 * 1024 * 1024) {
        return res.json({
          success: false,
          skipped: true,
          bbmVerified: '',
          reason: 'Ukuran gambar nota melebihi batas pemeriksaan otomatis.',
        });
      }
      if (imageBase64.startsWith('data:')) {
        const parts = imageBase64.split(',');
        const mimeMatch = parts[0].match(/:(.*?);/);
        if (mimeMatch) mimeType = mimeMatch[1];
        base64Data = parts[1] || '';
      } else {
        base64Data = imageBase64;
      }
    } else {
      try {
        const fetched = await fetchImageAsBase64(imageUrl || fileId, googleAccessToken, {
          preferHighRes: true,
        });
        base64Data = fetched.base64;
        mimeType = fetched.mimeType;
      } catch (fetchErr: any) {
        console.warn('[verify-bbm-receipt] Failed to fetch remote receipt image:', fetchErr?.message || fetchErr);
        return res.json({
          success: false,
          skipped: true,
          bbmVerified: '',
          reason: 'Gambar nota tidak dapat diakses untuk verifikasi otomatis.',
        });
      }
    }

    if (!base64Data || !mimeType.startsWith('image/')) {
      return res.json({
        success: false,
        skipped: true,
        bbmVerified: '',
        reason: 'Format berkas bukan gambar.',
      });
    }

    const normalizedVehicleType: BbmVehicleType =
      vehicleType === 'Mobil' || vehicleType === 'Sepeda Motor' ? vehicleType : '';
    const parsedNominalInput = Math.round(Number(nominalInput) || 0);
    const cleanedTanggalInput = typeof tanggalInput === 'string' ? tanggalInput.trim() : '';
    const cleanedPlatInput = typeof platNomorInput === 'string' ? platNomorInput.trim() : '';

    const prompt = `Anda adalah auditor OCR khusus struk/nota pembelian BBM SPBU di Indonesia (Pertamina, Shell, BP, Vivo, AKR, dll.).

Tugas Anda adalah membaca teks apa adanya secara objektif dan akurat dari foto struk BBM terlampir, lalu mengembalikan JSON terstruktur.

Pedoman penting pembacaan struk SPBU Indonesia:
1. **nominalNota**: Ambil angka TOTAL BAYAR / TOTAL HARGA / JUMLAH pembayaran BBM (angka bulat Rupiah tanpa pemisah ribuan). Jangan tertukar dengan Harga/Liter, Volume (Liter), Uang Tunai yang diberikan (Cash), atau Kembalian (Change).
2. **tanggalNotaRaw & tanggalNota**:
   - Pertama, isi **tanggalNotaRaw** dengan menyalin teks tanggal **PERSIS APA ADANYA** seperti tercetak di struk (contoh: "08/12/2026", "08-12-26", "08 Des 2026", "2026-12-08"). DILARANG menukar posisi angka atau memformat ulang pada field ini.
   - Kedua, isi **tanggalNota** dalam format YYYY-MM-DD. Struk di Indonesia **SELALU** menggunakan format **DD/MM/YYYY**, **DD-MM-YYYY**, **DD.MM.YYYY**, atau **DD/MM/YY** (hari di depan, bulan di tengah, tahun di belakang — tidak lazim bulan di pinggir kiri / format US MM/DD/YYYY). Contoh wajib: **"08/12/2026"** artinya **8 Desember 2026** → **"2026-12-08"**, BUKAN 12 Agustus 2026 ("2026-08-12"). Hanya anggap tahun di depan jika tertulis 4 digit tahun (misal "2026-12-08" atau "2026/12/08"). Jangan tertukar dengan jam atau nomor struk.
3. **waktuNota**: Baca jam/waktu transaksi pada struk dalam format 24 jam HH:MM (misal "14:32" atau "08:05"). Jangan tertukar dengan nomor shift, nomor pompa, atau tanggal. Kosongkan "" jika tidak tercetak/tidak terbaca.
4. **jenisBbm**: Baca nama produk BBM secara persis seperti tertulis pada struk (misal "Pertalite", "Pertamina Dex", "Dexlite", "Bio Solar", "Solar", "Pertamax", "Pertamax Turbo", "Shell Super", dll.). Bedakan dengan sangat teliti antara **Pertamina Dex** (termasuk singkatan P.DEX / PERTADEX) dengan **Dexlite** maupun **Pertalite**.
5. **platNomorNota**: Baca Nomor Polisi / Plat Nomor kendaraan HANYA JIKA benar-benar tercetak pada struk (umumnya tercetak pada struk BBM Pertalite mobil / MyPertamina, misal "No. Plat: B 1234 XYZ" atau "Nopol: D1234ABC"). Hapus spasi dan simbol. JIKA TIDAK ADA plat nomor tercetak pada struk (misalnya struk sepeda motor atau Pertamax tanpa plat), WAJIB kosongkan "". Jangan pernah mengarang plat nomor dan jangan mengambil nomor SPBU (misal 34.134.xx), nomor pompa/nozzle, nomor shift, atau nomor transaksi sebagai plat nomor.
6. **noTransaksiNota**: Baca Nomor/ID Transaksi yang tercetak pada struk SPBU. Periksa seluruh variasi label yang umum dipakai mesin printer SPBU (Pertamina, MyPertamina, Shell, BP, Vivo, AKR, maupun EDC/POS), antara lain:
   - **No. Trans** / **No.Trans** / **Nomor Transaksi** / **ID Transaksi** / **Kode Transaksi**
   - **No. Nota** / **Nomor Nota** / **No. Struk** / **Nomor Struk** / **No. Bon**
   - **No. Urut** / **Urut** / **Seq No.** / **Sequence No.**
   - **Trans No.** / **Trans ID** / **Transaction ID** / **Transaction No.** / **Trx ID** / **Trx No.**
   - **Receipt No.** / **Receipt ID** / **Bill No.** / **Doc No.** / **No. Dokumen** / **Invoice No.** / **Inv No.**
   - **Ref No.** / **No. Ref** / **Reff No.** / **Trace No.** / **STAN**
   - *Petunjuk posisi*: Pada struk SPBU Pertamina/standar, baris nomor transaksi biasanya terletak di bagian atas struk (di bawah header nama/alamat SPBU, berdekatan dengan baris Tanggal, Jam, Shift, atau Operator) atau di bagian bawah pada struk MyPertamina/EDC. Jika huruf label di sebelah kiri agak pudar/terpotong (misal hanya tampak "...Trans : 104829" atau "No. ... : 0045812"), tetap ambil angka nomor transaksinya. Ambil kode/angkanya saja tanpa label. Jangan tertukar dengan Nomor/Kode SPBU (misal 34.134.xx), Nomor Shift (biasanya 1 digit di baris Shift), Nomor Pompa/Nozzle/Selang, Jam (HH:MM), atau Plat Nomor. Jika benar-benar tidak ada atau tidak terbaca, kosongkan "".
7. **kodeSpbu**: Baca Nomor/Kode SPBU jika tercetak pada header struk (misal "34.134.08" atau "31.123.01"). Kosongkan "" jika tidak terbaca.
8. **namaSpbu**: Baca nama atau lokasi POM bensin / SPBU dari header bagian atas struk (misal "SPBU 34.134.08 DUREN SAWIT", "SHELL ANTASARI", "BP KELAPA GADING", "VIVO BEKASI", "SPBU JL. RAYA BOGOR KM 28"). Ringkas maksimal 1 baris tanpa nomor telepon. Kosongkan "" jika tidak tercetak/tidak terbaca.
9. **isNonStandardHandwritten**: Isi **true** JIKA nota tersebut merupakan nota BBM non-standar yang ditulis tangan (misal bon kontan / kuitansi manual / nota warung atau eceran tulis tangan, atau kertas nota yang tanggal/nominal/jenis BBM-nya ditulis menggunakan pulpen/tulisan tangan, BUKAN hasil cetakan mesin printer SPBU). Isi **false** jika merupakan struk cetak mesin SPBU resmi (meskipun ada coretan kecil/paraf di tepi kertas, selama rincian transaksi utama seperti produk BBM, liter, tanggal, dan total harga tercetak oleh mesin printer SPBU).
10. **confidence**: Berikan skor kejujuran 0–100. Turunkan di bawah 70 jika kertas thermal pudar, terlipat, buram, silau, atau angka sulit dipastikan.`;

    let ai: GoogleGenAI;
    try {
      ai = await getGenAI();
    } catch (initErr: any) {
      console.warn('[verify-bbm-receipt] Gemini client unavailable:', initErr?.message || initErr);
      return res.json({
        success: false,
        skipped: true,
        bbmVerified: '',
        reason: 'Layanan AI server belum terkonfigurasi.',
      });
    }

    const PRIMARY_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite-preview'];
    const FALLBACK_MODELS = ['gemini-4-hydrogen', 'gemini-3-flash-preview'];

    const runExtractionModel = async (modelName: string) => {
      const isFlashReasoningModel =
        modelName === 'gemini-4-hydrogen' || modelName === 'gemini-3-flash-preview';
      const modelConfig: Record<string, any> = {
        responseMimeType: 'application/json',
        responseSchema: BBM_RECEIPT_EXTRACTION_SCHEMA,
        abortSignal: AbortSignal.timeout(isFlashReasoningModel ? 35000 : 25000),
        ...(isFlashReasoningModel
          ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
          : {}),
      };

      const response = await ai.models.generateContent({
        model: modelName,
        contents: {
          parts: [
            {
              inlineData: {
                data: base64Data,
                mimeType: mimeType || 'image/jpeg',
              },
            },
            {
              text: prompt,
            },
          ],
        },
        config: modelConfig,
      });

      const rawText = response?.text || '';
      if (!rawText) {
        throw new Error(`Model ${modelName} returned empty text.`);
      }
      const parsed = JSON.parse(rawText);
      return sanitizeExtractedReceiptData(parsed);
    };

    const runCascade = async (models: string[]) => {
      let lastErr: any = null;
      for (const m of models) {
        if (isGeminiModelInCooldown(m)) {
          lastErr = new Error(`Model ${m} sedang cooldown kuota (429).`);
          continue;
        }
        try {
          const extracted = await runExtractionModel(m);
          return { extracted, modelName: m };
        } catch (err: any) {
          lastErr = err;
          const errStr = String(err?.message || err);
          const errLower = errStr.toLowerCase();
          console.warn(`[verify-bbm-receipt] Model ${m} failed:`, errStr.slice(0, 180));
          if (isGeminiQuotaError(err)) {
            markGeminiModelCooldown(m, err);
          } else if (
            String(err?.status || '') === '404' ||
            errStr.includes('404') ||
            errStr.includes('NOT_FOUND') ||
            errLower.includes('no longer available')
          ) {
            markGeminiModelCooldown(m, err, 24 * 60 * 60 * 1000);
          } else if (
            errStr.includes('503') ||
            errStr.includes('UNAVAILABLE') ||
            errLower.includes('high demand')
          ) {
            markGeminiModelCooldown(m, err, 3 * 60 * 1000);
          } else if (isGeminiTimeoutOrAbortError(err)) {
            ai = await getGenAI(true);
            markGeminiModelCooldown(m, err, 90 * 1000, 'timeout/aborted');
          } else if (
            errStr.includes('ECONNRESET') ||
            errStr.includes('UND_ERR_SOCKET') ||
            errStr.includes('fetch failed') ||
            errStr.includes('ETIMEDOUT') ||
            errStr.includes('socket')
          ) {
            ai = await getGenAI(true);
          }
        }
      }
      throw lastErr || new Error('All models in cascade failed.');
    };

    const verificationInput = {
      nominalInput: parsedNominalInput,
      tanggalInput: cleanedTanggalInput,
      platNomorInput: cleanedPlatInput,
      vehicleType: normalizedVehicleType,
      isGenset: typeof isGenset === 'boolean' ? isGenset : undefined,
      isMbpUser: Boolean(isMbpUser),
    };

    let finalExtracted = null;
    let finalEvaluation = null;
    let modelUsed = PRIMARY_MODELS[0];
    let escalated = false;

    // Stage 1: Primary high-quota model (gemini-3.1-flash-lite-preview), escalate to gemini-3-flash-preview on error, unreadable receipt, missing core fields, or low confidence
    try {
      const primaryRes = await runCascade(PRIMARY_MODELS);
      finalExtracted = primaryRes.extracted;
      finalEvaluation = evaluateBbmReceiptVerification(primaryRes.extracted, verificationInput);
      modelUsed = primaryRes.modelName;

      // Stage 2 (Conditional Escalation): Escalate to gemini-3-flash-preview (only if not in cooldown)
      // whenever Stage 1 returns unreadable receipt, missing nominal/date/transaction ID, or low confidence.
      const canEscalate = FALLBACK_MODELS.some((m) => !isGeminiModelInCooldown(m));
      const hasSuspiciousTransposedDateWithoutRaw =
        !finalExtracted.tanggalNotaRaw &&
        Boolean(finalExtracted.tanggalNota) &&
        Boolean(cleanedTanggalInput) &&
        isTransposedMonthDay(finalExtracted.tanggalNota, cleanedTanggalInput);
      const shouldEscalate =
        !finalExtracted.isReceiptReadable ||
        finalExtracted.nominalNota === null ||
        finalExtracted.nominalNota <= 0 ||
        !finalExtracted.tanggalNota ||
        hasSuspiciousTransposedDateWithoutRaw ||
        finalExtracted.confidence < 75 ||
        (!finalExtracted.isNonStandardHandwritten && !finalExtracted.noTransaksiNota) ||
        (finalExtracted.isNonStandardHandwritten && finalExtracted.confidence < 85);

      if (canEscalate && shouldEscalate) {
        try {
          const fallbackRes = await runCascade(FALLBACK_MODELS);
          const fbExt = fallbackRes.extracted;
          const fbRecoveredSomething =
            fbExt.isReceiptReadable ||
            (fbExt.nominalNota !== null && fbExt.nominalNota > 0) ||
            Boolean(fbExt.tanggalNota) ||
            Boolean(fbExt.noTransaksiNota) ||
            fbExt.isNonStandardHandwritten;

          if (fbRecoveredSomething) {
            finalExtracted = {
              ...finalExtracted,
              ...fbExt,
              isReceiptReadable: fbExt.isReceiptReadable || finalExtracted.isReceiptReadable,
              nominalNota:
                fbExt.nominalNota !== null && fbExt.nominalNota > 0
                  ? fbExt.nominalNota
                  : finalExtracted.nominalNota,
              tanggalNotaRaw: fbExt.tanggalNotaRaw || finalExtracted.tanggalNotaRaw,
              tanggalNota: fbExt.tanggalNota || finalExtracted.tanggalNota,
              waktuNota: fbExt.waktuNota || finalExtracted.waktuNota,
              platNomorNota: fbExt.platNomorNota || finalExtracted.platNomorNota,
              jenisBbm: fbExt.jenisBbm || finalExtracted.jenisBbm,
              kodeSpbu: fbExt.kodeSpbu || finalExtracted.kodeSpbu,
              namaSpbu: fbExt.namaSpbu || finalExtracted.namaSpbu,
              noTransaksiNota: fbExt.noTransaksiNota || finalExtracted.noTransaksiNota,
              confidence: Math.max(fbExt.confidence || 0, finalExtracted.confidence || 0),
            };
            finalEvaluation = evaluateBbmReceiptVerification(finalExtracted, verificationInput);
            modelUsed = fallbackRes.modelName;
            escalated = true;
          } else {
            escalated = true;
          }
        } catch (escalateErr: any) {
          console.warn(
            `[verify-bbm-receipt] Stage 2 escalation skipped (keeping primary result):`,
            String(escalateErr?.message || escalateErr).slice(0, 180)
          );
        }
      }
    } catch (primaryErr: any) {
      console.warn(
        `[verify-bbm-receipt] Primary model failed, trying fallback cascade:`,
        String(primaryErr?.message || primaryErr).slice(0, 180)
      );
      try {
        ai = await getGenAI(true);
        const fallbackRes = await runCascade(FALLBACK_MODELS);
        finalExtracted = fallbackRes.extracted;
        finalEvaluation = evaluateBbmReceiptVerification(fallbackRes.extracted, verificationInput);
        modelUsed = fallbackRes.modelName;
        escalated = true;
      } catch (fallbackErr: any) {
        console.warn(
          `[verify-bbm-receipt] All primary & fallback models failed (non-blocking):`,
          String(fallbackErr?.message || fallbackErr).slice(0, 180)
        );
        return res.json({
          success: false,
          skipped: true,
          bbmVerified: '',
          reason: 'Layanan AI sedang sibuk sementara.',
        });
      }
    }

    if (!finalEvaluation || !finalExtracted) {
      return res.json({
        success: false,
        skipped: true,
        bbmVerified: '',
        reason: 'Layanan AI sedang sibuk sementara.',
      });
    }

    // Check if the extracted transaction (No. Transaksi + Tanggal + Waktu + SPBU) has already been used in another active Laporan item
    if (!skipDuplicateCheck && finalExtracted.noTransaksiNota) {
      const duplicateMatch = await findDuplicateBbmTransactionOnServer({
        spreadsheetId,
        currentItemId: itemId ? String(itemId) : undefined,
        noTransaksiNota: finalExtracted.noTransaksiNota,
        tanggalNota: finalExtracted.tanggalNota,
        tanggalInput: cleanedTanggalInput,
        waktuNota: finalExtracted.waktuNota,
        kodeSpbu: finalExtracted.kodeSpbu,
        namaSpbu: finalExtracted.namaSpbu,
        nominalNota: finalExtracted.nominalNota,
        nominalInput: parsedNominalInput,
        googleAccessToken,
      });

      if (duplicateMatch?.duplicateOfRequestUid) {
        finalEvaluation = evaluateBbmReceiptVerification(finalExtracted, {
          ...verificationInput,
          duplicateOfRequestUid: duplicateMatch.duplicateOfRequestUid,
          duplicateNoTransaksi: finalExtracted.noTransaksiNota,
        });
      }
    }

    const storedNoTransaksiBbm = buildBbmTransactionSignature({
      noTransaksiNota: finalExtracted.noTransaksiNota,
      tanggalNota: finalExtracted.tanggalNota,
      tanggalInput: cleanedTanggalInput,
      waktuNota: finalExtracted.waktuNota,
      kodeSpbu: finalExtracted.kodeSpbu,
      namaSpbu: finalExtracted.namaSpbu,
    });

    let persistedToSheet = false;
    if (persistToSheet && itemId && finalEvaluation.bbmVerified) {
      const parsedBbmRowHint =
        typeof rowNumberHint === 'number' && Number.isFinite(rowNumberHint)
          ? rowNumberHint
          : typeof rowNumberHint === 'string' && /^\d+$/.test(rowNumberHint.trim())
            ? parseInt(rowNumberHint.trim(), 10)
            : undefined;
      persistedToSheet = await updateLaporanBbmVerifiedOnServer({
        spreadsheetId,
        itemId: String(itemId),
        bbmVerified: finalEvaluation.bbmVerified,
        noTransaksiBBM: storedNoTransaksiBbm,
        rawNoTransaksiPreserve: true,
        rowNumberHint: parsedBbmRowHint,
        itemMetadata: {
          requestId: typeof requestId === 'string' ? requestId.trim() : undefined,
          tanggalPenggunaan: cleanedTanggalInput,
          nominal: parsedNominalInput,
        },
        googleAccessToken,
      });
    }

    return res.json({
      success: true,
      bbmVerified: finalEvaluation.bbmVerified,
      noTransaksiBBM: storedNoTransaksiBbm,
      persistedToSheet,
      modelUsed,
      escalated,
      extracted: finalExtracted,
      evaluation: finalEvaluation,
    });
  } catch (error: any) {
    console.warn('[verify-bbm-receipt] Unexpected error (non-blocking):', error?.message || error);
    return res.json({
      success: false,
      skipped: true,
      bbmVerified: '',
      reason: 'Pemeriksaan otomatis nota dilewati.',
    });
  }
};

expressApp.post('/api/ai/verify-bbm-receipt', handleVerifyBbmReceipt);
expressApp.post('/ai/verify-bbm-receipt', handleVerifyBbmReceipt);

// =========================================================================
// Experimental Non-BBM Multi-Receipt AI Verification (Option 3: Quota-Efficient)
// Primary: gemini-3.1-flash-lite-preview
// Selective Escalation: gemini-3-flash-preview ONLY when total mismatches input or unreadable
// Results surfaced exclusively on ROLE ADMINISTRATOR Dashboard.
// =========================================================================

const NON_BBM_RECEIPT_EXTRACTION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    isReceiptReadable: {
      type: Type.BOOLEAN,
      description:
        'True jika foto berisi setidaknya satu nota/struk/kuitansi/bon pengeluaran yang nominalnya dapat dibaca.',
    },
    confidence: {
      type: Type.NUMBER,
      description: 'Skor keyakinan pembacaan keseluruhan 0-100.',
    },
    receiptCount: {
      type: Type.NUMBER,
      description: 'Jumlah lembar fisik bon/struk/kuitansi terpisah yang terlihat pada foto.',
    },
    hasHandwritten: {
      type: Type.BOOLEAN,
      description: 'True jika minimal satu bon/kuitansi dalam foto ditulis dengan tulisan tangan.',
    },
    items: {
      type: Type.ARRAY,
      description:
        'Daftar rincian masing-masing lembar fisik bon/struk/kuitansi terpisah dalam foto (1 lembar bon = 1 elemen, JANGAN digabung).',
      items: {
        type: Type.OBJECT,
        properties: {
          jenis: {
            type: Type.STRING,
            description:
              'Jenis/nama singkat bon, misal "Struk Tol Ramp TMII 1", "Struk Tol Ramp PG Timur", "Kuitansi Tulis Tangan Tol Bambu Apus", "Struk Parkir", "Nota Toko Bangunan".',
          },
          kategori: {
            type: Type.STRING,
            enum: [...EXPENSE_CATEGORY_CODES, 'LAINNYA'],
            description:
              'Kode kategori baku pengeluaran untuk lembar nota ini: BBM, TOLL, PARKIR, AKSES (uang akses site/izin masuk/koordinasi/portal/keamanan), KONSUMSI (makan/minum/air mineral), TRANSPORT (ojol/taksi/ongkir/ekspedisi/sewa kendaraan), MATERIAL_ATK (material kerja/sparepart/perkakas/ATK/fotokopi), UTILITAS (token listrik PLN/pulsa/kuota), SERVIS (bengkel/tambal ban/cuci/perbaikan), PENGINAPAN (hotel/kost/homestay), atau LAINNYA jika tidak masuk kategori mana pun.',
          },
          tanggalRaw: {
            type: Type.STRING,
            description:
              'Salin teks tanggal APA ADANYA persis seperti tercetak/tertulis pada bon TANPA mengubah urutan angka atau format (misal "08/12/2026", "08-12-26", "08 Des 2026"). Kosongkan "" jika tidak terbaca.',
          },
          tanggal: {
            type: Type.STRING,
            description:
              'Tanggal transaksi bon dalam format YYYY-MM-DD mengikuti format Indonesia DD/MM/YYYY, DD-MM-YYYY, atau DD Bulan YYYY (BUKAN format US MM/DD/YYYY). Contoh: "08/12/2026" = 8 Desember 2026 -> "2026-12-08" (BUKAN "2026-08-12"). Kosongkan "" jika tidak terbaca.',
          },
          nominal: {
            type: Type.NUMBER,
            description:
              'Nominal TOTAL BAYAR / TARIF transaksi pada lembar bon tersebut (angka bulat Rupiah tanpa pemisah ribuan). JANGAN ambil angka SALDO e-Toll, Uang Tunai, atau Kembalian.',
          },
          isHandwritten: {
            type: Type.BOOLEAN,
            description: 'True jika bon ini ditulis tangan (kuitansi manual / bon kontan tulis tangan).',
          },
          catatan: {
            type: Type.STRING,
            description:
              'Catatan singkat sumber angka (misal "Tarif Gol-1, abaikan Saldo Rp 9.900" atau "Cocok dengan terbilang Tujuh belas ribu rupiah").',
          },
          isToll: {
            type: Type.BOOLEAN,
            description:
              'True jika lembar bon ini merupakan struk pembayaran jalan tol cetak/elektronik (Jasa Marga, Astra Infra, Hutama Karya, e-Toll, TapCash, Flazz, Brizzi, FLO).',
          },
          isPartialEdge: {
            type: Type.BOOLEAN,
            description:
              'True jika lembar bon/struk ini hanya tampak sebagian / terpotong di tepi/pojok frame foto atau berada di latar belakang sehingga tampak tidak sengaja ikut terfoto, bukan subjek utama foto.',
          },
          tollGate: {
            type: Type.STRING,
            description:
              'Nama gerbang/ruas tol yang tercetak pada struk tol (misal "TMII 1", "PG TIMUR", "CIKAMPEK UTAMA"). Kosongkan ("") jika bukan struk tol atau tidak terbaca.',
          },
          receiptTime: {
            type: Type.STRING,
            description:
              'Jam transaksi yang tercetak pada struk tol dalam format HH:MM:SS (atau HH:MM jika detik tidak tertera, misal "14:25:31"). Kosongkan ("") jika tidak terbaca.',
          },
          receiptRef: {
            type: Type.STRING,
            description:
              'Nomor resi/transaksi/gardu/shift atau 4-8 digit akhir nomor kartu e-Toll yang tercetak pada struk tol (misal "8841", "04-1209"). Kosongkan ("") jika tidak terbaca.',
          },
        },
        required: ['jenis', 'tanggalRaw', 'tanggal', 'nominal', 'isHandwritten', 'catatan'],
      },
    },
    summary: {
      type: Type.STRING,
      description: 'Ringkasan singkat Bahasa Indonesia (1 kalimat) mengenai jumlah bon yang terbaca dalam foto.',
    },
  },
  required: ['isReceiptReadable', 'confidence', 'receiptCount', 'hasHandwritten', 'items', 'summary'],
};

async function updateLaporanNonBbmVerifiedOnServer(params: {
  spreadsheetId?: string;
  itemId: string;
  nonBbmVerified: string;
  nonBbmDetail?: string;
  noTransaksiBBM?: string;
  clearNoTransaksiIfEmpty?: boolean;
  rowNumberHint?: number;
  itemMetadata?: DuplicateItemMetadata;
  googleAccessToken?: string;
}): Promise<boolean> {
  const cleanItemId = String(params.itemId || '').trim();
  const cleanVerified = String(params.nonBbmVerified || '').trim();
  const cleanDetail = String(params.nonBbmDetail || '').trim();
  const cleanTollSigs = String(params.noTransaksiBBM || '').trim();
  const shouldClearTollSigs = Boolean(params.clearNoTransaksiIfEmpty && !cleanTollSigs);
  if (!cleanItemId || !cleanVerified) return false;

  // Persist directly into the existing BBMVerified & NoTransaksiBBM columns (never creating extra columns in Laporan sheet)
  const persisted = await updateLaporanBbmVerifiedOnServer({
    spreadsheetId: params.spreadsheetId,
    itemId: cleanItemId,
    bbmVerified: cleanVerified,
    noTransaksiBBM: cleanTollSigs || undefined,
    clearNoTransaksiIfEmpty: shouldClearTollSigs,
    rawNoTransaksiPreserve: true,
    rowNumberHint: params.rowNumberHint,
    itemMetadata: params.itemMetadata,
    googleAccessToken: params.googleAccessToken,
  });

  if (persisted) {
    const resolvedSpreadsheetId =
      (typeof params.spreadsheetId === 'string' &&
      params.spreadsheetId.trim() &&
      params.spreadsheetId !== 'mock_sheet_id'
        ? params.spreadsheetId.trim()
        : '') || readServerConfig().spreadsheetId;
    const usageMod = await loadUsageRoutes();
    usageMod.updateUsageCacheItemInPlace(cleanItemId, {
      spreadsheetId: resolvedSpreadsheetId,
      bbmVerified: cleanVerified,
      nonBbmVerified: cleanVerified,
      nonBbmDetail: cleanDetail || undefined,
      ...(shouldClearTollSigs
        ? { clearNoTransaksi: true }
        : cleanTollSigs
          ? { noTransaksiBBM: cleanTollSigs }
          : {}),
    });
  }

  return persisted;
}

const handleVerifyNonBbmReceipt = async (req: express.Request, res: express.Response) => {
  try {
    const {
      imageBase64,
      imageUrl,
      fileId,
      googleAccessToken,
      nominalInput,
      tanggalInput,
      keteranganInput,
      itemId,
      requestId,
      spreadsheetId,
      persistToSheet,
      syncKategoriLaporan,
      rowNumberHint,
    } = req.body || {};

    const cleanTargetSpreadsheetId =
      typeof spreadsheetId === 'string' && /^[a-zA-Z0-9_-]{10,128}$/.test(spreadsheetId.trim())
        ? spreadsheetId.trim()
        : readServerConfig().spreadsheetId;
    const shouldSyncKategori =
      syncKategoriLaporan === true ||
      syncKategoriLaporan === 'true' ||
      syncKategoriLaporan === 'IF_TRACKED';
    const syncOnlyIfTracked = syncKategoriLaporan === 'IF_TRACKED';
    const cleanItemId = typeof itemId === 'string' ? itemId.trim() : '';
    const cleanRequestId = typeof requestId === 'string' ? requestId.trim() : '';
    const cleanTanggalInput = typeof tanggalInput === 'string' ? tanggalInput.trim() : '';
    const cleanKeteranganInput = typeof keteranganInput === 'string' ? keteranganInput.trim() : '';
    const parsedNominalForSync = Math.max(0, Math.round(Number(nominalInput) || 0));

    const trySyncKategoriFallback = async () => {
      if (!shouldSyncKategori || !cleanItemId || !cleanRequestId) return false;
      try {
        const kategoriMod = await loadKategoriLaporanService();
        const resSync = await kategoriMod.syncKategoriLaporanForUsageItem(
          cleanTargetSpreadsheetId,
          {
            id: cleanItemId,
            requestId: cleanRequestId,
            tanggalPenggunaan: cleanTanggalInput,
            nominal: parsedNominalForSync,
            keterangan: cleanKeteranganInput,
            buktiUrl: '',
            buktiFileId: typeof fileId === 'string' ? fileId.trim() : '',
            statusManager: ItemStatus.PENDING,
            managerComment: '',
            statusAdmin: ItemStatus.PENDING,
            adminComment: '',
            updatedAt: '',
            isBBM: false,
          },
          { mode: 'LAYER1_FALLBACK', onlyIfTracked: syncOnlyIfTracked }
        );
        return Boolean(resSync.success && !resSync.skipped);
      } catch (katErr: any) {
        console.warn('[verify-non-bbm-receipt] KategoriLaporan fallback sync warning:', katErr?.message || katErr);
        return false;
      }
    };

    if (!imageBase64 && !imageUrl && !fileId) {
      const kategoriSynced = await trySyncKategoriFallback();
      return res.json({
        success: false,
        skipped: true,
        nonBbmVerified: '',
        kategoriSynced,
        reason: 'Gambar nota tidak disertakan.',
      });
    }

    let base64Data = '';
    let mimeType = 'image/jpeg';

    if (typeof imageBase64 === 'string' && imageBase64.trim()) {
      if (imageBase64.length > 15 * 1024 * 1024) {
        const kategoriSynced = await trySyncKategoriFallback();
        return res.json({
          success: false,
          skipped: true,
          nonBbmVerified: '',
          kategoriSynced,
          reason: 'Ukuran gambar nota melebihi batas pemeriksaan otomatis.',
        });
      }
      if (imageBase64.startsWith('data:')) {
        const parts = imageBase64.split(',');
        const mimeMatch = parts[0].match(/:(.*?);/);
        if (mimeMatch) mimeType = mimeMatch[1];
        base64Data = parts[1] || '';
      } else {
        base64Data = imageBase64;
      }
    } else {
      try {
        const fetched = await fetchImageAsBase64(imageUrl || fileId, googleAccessToken, {
          preferHighRes: true,
        });
        base64Data = fetched.base64;
        mimeType = fetched.mimeType;
      } catch (fetchErr: any) {
        console.warn('[verify-non-bbm-receipt] Failed to fetch remote receipt image:', fetchErr?.message || fetchErr);
        const kategoriSynced = await trySyncKategoriFallback();
        return res.json({
          success: false,
          skipped: true,
          nonBbmVerified: '',
          kategoriSynced,
          reason: 'Gambar nota tidak dapat diakses untuk verifikasi otomatis.',
        });
      }
    }

    if (!base64Data || !mimeType.startsWith('image/')) {
      const kategoriSynced = await trySyncKategoriFallback();
      return res.json({
        success: false,
        skipped: true,
        nonBbmVerified: '',
        kategoriSynced,
        reason: 'Format berkas bukan gambar.',
      });
    }

    const parsedNominalInput = Math.max(0, Math.round(Number(nominalInput) || 0));
    const promptContextLine = cleanKeteranganInput
      ? `\nKonteks keterangan dari pelapor (gunakan sebagai petunjuk kategori jika kuitansi tulis tangan/kurang jelas, tetap utamakan isi fisik nota): "${cleanKeteranganInput.slice(0, 300)}"\n`
      : '';
    const kategoriMod = await loadKategoriLaporanService();
    const fewShotKategoriBlock = await kategoriMod.getFewShotKategoriPromptBlock(
      cleanTargetSpreadsheetId,
      cleanKeteranganInput,
      8
    );

    const prompt = `Anda adalah auditor OCR khusus nota/struk/kuitansi pengeluaran operasional di Indonesia (struk tol Jasamarga/e-Toll, parkir, minimarket, toko material, kuitansi manual tulis tangan, bon makan, dll.).
${promptContextLine}
Foto yang dilampirkan dapat berisi **SATU nota** ATAU **CAMPURAN BEBERAPA bon/struk/kuitansi sekaligus dalam satu foto** (misalnya beberapa struk tol cetak ditambah kuitansi tulisan tangan).

Tugas Anda:
Identifikasi SETIAP lembar fisik bon/struk/kuitansi terpisah di dalam foto, baca nominal masing-masing lembar secara akurat, tetapkan \`kategori\` baku untuk masing-masing lembar, dan masukkan ke array \`items\` (1 lembar fisik bon = 1 objek dalam \`items\`). JANGAN menjumlahkan beberapa bon menjadi satu item.

Pedoman wajib agar pembacaan 100% akurat:
1. **Struk Tol (Jasamarga / Astra Infra / Hutama Karya / E-Toll / Flazz / Brizzi / TapCash / FLO)**:
   - Ambil angka **TARIF TOL** (biasanya sejajar dengan jenis kendaraan seperti \`GOL-1 E-TOLL MANDIRI Rp 7.500\` atau \`GOL-1 e-Toll Mandiri Rp 5500\`).
   - **DILARANG KERAS** mengambil angka **SALDO** kartu e-Toll (misal \`SALDO: Rp. 9.900\` atau angka \`Rp. 73.900\` di baris \`CN:\` / \`S/N:\`).
   - **Identitas Unik Tol (WAJIB diekstrak per lembar struk tol)**: isi \`isToll: true\`, \`kategori: "TOLL"\`, \`tollGate\` (nama gerbang tol seperti \`TMII 1\`, \`PG TIMUR\`), \`receiptTime\` (jam transaksi \`HH:MM:SS\` atau \`HH:MM\` yang tercetak pada struk), dan \`receiptRef\` (nomor resi/gardu/shift atau 4–8 digit terakhir nomor kartu e-Toll seperti \`8841\`, jika tercetak).
2. **Struk Kasir / Toko / Parkir / Minimarket / Restoran**:
   - Ambil angka **TOTAL / GRAND TOTAL / TOTAL BAYAR / TAGIHAN** untuk seluruh bon tersebut (1 angka total per lembar bon, jangan pecah per baris produk).
   - **DILARANG** mengambil angka Uang Tunai (\`Cash/Tunai\`), Kembalian (\`Change/Kembali\`), PPN terpisah, atau Nomor Seri/Invoice.
3. **Kuitansi Manual / Bon Tulisan Tangan**:
   - Baca angka pada kolom \`Rp ...\` (meski dicoret garis pengaman seperti \`// 17.000 //\`) DAN wajib cocokkan dengan teks **terbilang** (misal \`"Tujuh belas ribu rupiah"\` = \`17000\`).
   - Jika angka agak sulit dibaca namun tulisan terbilang terbaca jelas, prioritaskan nilai yang sesuai dengan terbilang.
   - Tandai \`isHandwritten: true\`.
4. **Tanggal (\`tanggalRaw\` & \`tanggal\`)**:
   - Pertama, isi \`tanggalRaw\` dengan menyalin teks tanggal **PERSIS APA ADANYA** seperti tertera pada bon (contoh: \`"08/12/2026"\`, \`"08-12-26"\`, \`"08 Des 2026"\`). Jangan mengubah urutan angka.
   - Kedua, konversi \`tanggal\` ke format \`YYYY-MM-DD\`. Penulisan tanggal di Indonesia **SELALU** \`DD/MM/YYYY\`, \`DD-MM-YYYY\`, \`DD.MM.YYYY\`, \`DD/MM/YY\`, atau \`DD Bulan YYYY\` (hari di depan, bulan di tengah — tidak lazim bulan di pinggir kiri / format US \`MM/DD/YYYY\`). Contoh: \`"08/12/2026"\` = **8 Desember 2026** → \`"2026-12-08"\`, **BUKAN** \`"2026-08-12"\`. Hanya anggap tahun di depan jika tertulis 4 digit tahun (\`YYYY-MM-DD\`). Jika tidak terbaca, isi \`""\`.
5. **Nominal**: Isi angka bulat Rupiah (contoh: \`7500\`, \`5500\`, \`17000\`). Jika lembar bon benar-benar tidak terbaca nominalnya, jangan mengarang angka.
6. **Kategori Baku (\`kategori\`) per lembar bon**:
   - Pilih salah satu kode: \`BBM\`, \`TOLL\`, \`PARKIR\`, \`AKSES\` (uang akses/izin masuk/koordinasi/keamanan/portal), \`KONSUMSI\` (makan/minum/air/snack), \`TRANSPORT\` (ojol/taksi/ekspedisi/ongkir/sewa kendaraan), \`MATERIAL_ATK\` (material/sparepart/perkakas/ATK/fotokopi), \`UTILITAS\` (listrik PLN/pulsa/kuota), \`SERVIS\` (bengkel/tambal ban/cuci/perbaikan), \`PENGINAPAN\`, atau \`LAINNYA\`.${fewShotKategoriBlock}
7. **Confidence**: Berikan skor kejujuran 0–100 (turunkan di bawah 70 jika buram, terpotong, atau angka ragu).
8. **Nota Terpotong / Tidak Sengaja Masuk Frame (\`isPartialEdge\`)**:
   - Fokus utama adalah bon/struk yang utuh dan sengaja difoto sebagai subjek utama.
   - Jika di tepi/pojok/latar belakang frame terdapat potongan sebagian bon lain (misalnya sudut atau sebagian lembar struk tol yang terpotong pinggir gambar atau tertindih nota utama sehingga tampak tidak sengaja ikut terfoto), tandai \`isPartialEdge: true\`. Jika hanya terlihat secuil kertas tanpa nominal yang jelas, abaikan sepenuhnya dan jangan masukkan ke \`items\`.`;

    let ai: GoogleGenAI;
    try {
      ai = await getGenAI();
    } catch (initErr: any) {
      console.warn('[verify-non-bbm-receipt] Gemini client unavailable:', initErr?.message || initErr);
      const kategoriSynced = await trySyncKategoriFallback();
      return res.json({
        success: false,
        skipped: true,
        nonBbmVerified: '',
        kategoriSynced,
        reason: 'Layanan AI server belum terkonfigurasi.',
      });
    }

    const PRIMARY_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite-preview'];
    const FALLBACK_MODELS = ['gemini-4-hydrogen', 'gemini-3-flash-preview'];

    const runExtractionModel = async (modelName: string) => {
      const isFlashReasoningModel =
        modelName === 'gemini-4-hydrogen' || modelName === 'gemini-3-flash-preview';
      const response = await ai.models.generateContent({
        model: modelName,
        contents: {
          parts: [
            {
              inlineData: {
                data: base64Data,
                mimeType: mimeType || 'image/jpeg',
              },
            },
            { text: prompt },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: NON_BBM_RECEIPT_EXTRACTION_SCHEMA,
          abortSignal: AbortSignal.timeout(isFlashReasoningModel ? 35000 : 25000),
          ...(isFlashReasoningModel
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : {}),
        },
      });

      const rawText = response?.text || '';
      if (!rawText) {
        throw new Error(`Model ${modelName} returned empty text.`);
      }
      const parsed = JSON.parse(rawText);
      return sanitizeExtractedNonBbmReceiptData(parsed);
    };

    const runCascade = async (models: string[]) => {
      let lastErr: any = null;
      for (const m of models) {
        if (isGeminiModelInCooldown(m)) {
          lastErr = new Error(`Model ${m} sedang cooldown kuota (429).`);
          continue;
        }
        try {
          const extracted = await runExtractionModel(m);
          return { extracted, modelName: m };
        } catch (err: any) {
          lastErr = err;
          const errStr = String(err?.message || err);
          const errLower = errStr.toLowerCase();
          console.warn(`[verify-non-bbm-receipt] Model ${m} failed:`, errStr.slice(0, 180));
          if (isGeminiQuotaError(err)) {
            markGeminiModelCooldown(m, err);
          } else if (
            String(err?.status || '') === '404' ||
            errStr.includes('404') ||
            errStr.includes('NOT_FOUND') ||
            errLower.includes('no longer available')
          ) {
            markGeminiModelCooldown(m, err, 24 * 60 * 60 * 1000);
          } else if (
            errStr.includes('503') ||
            errStr.includes('UNAVAILABLE') ||
            errLower.includes('high demand')
          ) {
            markGeminiModelCooldown(m, err, 3 * 60 * 1000);
          } else if (isGeminiTimeoutOrAbortError(err)) {
            ai = await getGenAI(true);
            markGeminiModelCooldown(m, err, 90 * 1000, 'timeout/aborted');
          } else if (
            errStr.includes('ECONNRESET') ||
            errStr.includes('UND_ERR_SOCKET') ||
            errStr.includes('fetch failed') ||
            errStr.includes('ETIMEDOUT') ||
            errStr.includes('socket')
          ) {
            ai = await getGenAI(true);
          }
        }
      }
      throw lastErr || new Error('All models in cascade failed.');
    };

    let finalExtracted = null;
    let finalEvaluation = null;
    let modelUsed = PRIMARY_MODELS[0];
    let escalated = false;

    // Stage 1: Primary high-quota model (gemini-3.1-flash-lite-preview)
    try {
      const primaryRes = await runCascade(PRIMARY_MODELS);
      finalExtracted = primaryRes.extracted;
      finalEvaluation = evaluateNonBbmReceiptVerification(primaryRes.extracted, parsedNominalInput);
      modelUsed = primaryRes.modelName;

      // Option 3 (Quota-Efficient Super-Selective Escalation):
      // Escalate to gemini-3-flash-preview ONLY when:
      // - nominalInput > 0 AND Stage 1 total mismatches nominalInput (or receipt unreadable / 0 items), OR
      // - nominalInput === 0 (lab test) AND Stage 1 failed to read receipt or low confidence (< 70).
      // If Stage 1 already matches nominalInput, STOP immediately to save Flash quota!
      const canEscalate = FALLBACK_MODELS.some((m) => !isGeminiModelInCooldown(m));
      const shouldEscalate =
        parsedNominalInput > 0
          ? !finalEvaluation.isMatched
          : !finalExtracted.isReceiptReadable ||
            finalExtracted.items.length === 0 ||
            finalExtracted.confidence < 70;

      if (canEscalate && shouldEscalate) {
        try {
          const fallbackRes = await runCascade(FALLBACK_MODELS);
          const fbExt = fallbackRes.extracted;
          const fbEval = evaluateNonBbmReceiptVerification(fbExt, parsedNominalInput);
          escalated = true;

          const shouldAdoptFallback =
            (parsedNominalInput > 0 && fbEval.isMatched) ||
            (finalExtracted.items.length === 0 && fbExt.items.length > 0) ||
            (fbExt.items.length > 0 && fbExt.confidence >= finalExtracted.confidence);

          if (shouldAdoptFallback) {
            finalExtracted = fbExt;
            finalEvaluation = fbEval;
            modelUsed = fallbackRes.modelName;
          }
        } catch (escalateErr: any) {
          // Graceful fallback: keep Stage 1 result with zero error if Flash is busy/quota-exhausted
          console.warn(
            `[verify-non-bbm-receipt] Selective Stage 2 escalation skipped (keeping Stage 1 Lite result):`,
            String(escalateErr?.message || escalateErr).slice(0, 180)
          );
        }
      }
    } catch (primaryErr: any) {
      console.warn(
        `[verify-non-bbm-receipt] Primary model failed, trying fallback cascade:`,
        String(primaryErr?.message || primaryErr).slice(0, 180)
      );
      try {
        ai = await getGenAI(true);
        const fallbackRes = await runCascade(FALLBACK_MODELS);
        finalExtracted = fallbackRes.extracted;
        finalEvaluation = evaluateNonBbmReceiptVerification(fallbackRes.extracted, parsedNominalInput);
        modelUsed = fallbackRes.modelName;
        escalated = true;
      } catch (fallbackErr: any) {
        console.warn(
          `[verify-non-bbm-receipt] All primary & fallback models failed (non-blocking):`,
          String(fallbackErr?.message || fallbackErr).slice(0, 180)
        );
        const kategoriSynced = await trySyncKategoriFallback();
        return res.json({
          success: false,
          skipped: true,
          nonBbmVerified: '',
          kategoriSynced,
          reason: 'Layanan AI sedang sibuk sementara.',
        });
      }
    }

    if (!finalEvaluation || !finalExtracted) {
      const kategoriSynced = await trySyncKategoriFallback();
      return res.json({
        success: false,
        skipped: true,
        nonBbmVerified: '',
        kategoriSynced,
        reason: 'Layanan AI sedang sibuk sementara.',
      });
    }

    // Cross-request Toll Receipt duplicate detection across all active/historical non-rejected Laporan rows
    if (finalEvaluation.tollSignatures && finalEvaluation.tollSignatures.length > 0) {
      const crossDuplicates = await findDuplicateTollReceiptsOnServer({
        spreadsheetId,
        currentItemId: typeof itemId === 'string' ? itemId : undefined,
        items: finalEvaluation.items,
        googleAccessToken,
      });
      if (crossDuplicates.length > 0) {
        finalEvaluation = applyCrossRequestTollDuplicatesToEvaluation(finalEvaluation, crossDuplicates);
      }
    }

    const detailJson = serializeNonBbmDetail({
      totalNota: finalEvaluation.totalNota,
      nominalInput: finalEvaluation.nominalInput,
      selisih: finalEvaluation.selisih,
      receiptCount: finalEvaluation.receiptCount,
      hasHandwritten: finalEvaluation.hasHandwritten,
      items: finalEvaluation.items,
      ...(finalEvaluation.ignoredEdgeItems && finalEvaluation.ignoredEdgeItems.length > 0
        ? { ignoredEdgeItems: finalEvaluation.ignoredEdgeItems }
        : {}),
      modelUsed,
      escalated,
      confidence: finalExtracted.confidence,
      summary: finalEvaluation.summary,
      checkedAt: new Date().toISOString(),
    });

    const tollSignaturesJoined = finalEvaluation.tollSignaturesJoined || '';
    const shouldClearStaleTollSignatures =
      finalEvaluation.receiptCount > 0 && finalEvaluation.totalNota > 0 && !tollSignaturesJoined;

    let persistedToSheet = false;
    if (persistToSheet && itemId && finalEvaluation.nonBbmVerified) {
      const parsedNonBbmRowHint =
        typeof rowNumberHint === 'number' && Number.isFinite(rowNumberHint)
          ? rowNumberHint
          : typeof rowNumberHint === 'string' && /^\d+$/.test(rowNumberHint.trim())
            ? parseInt(rowNumberHint.trim(), 10)
            : undefined;
      persistedToSheet = await updateLaporanNonBbmVerifiedOnServer({
        spreadsheetId,
        itemId: String(itemId),
        nonBbmVerified: finalEvaluation.nonBbmVerified,
        nonBbmDetail: detailJson,
        noTransaksiBBM: tollSignaturesJoined || undefined,
        clearNoTransaksiIfEmpty: shouldClearStaleTollSignatures,
        rowNumberHint: parsedNonBbmRowHint,
        itemMetadata: {
          requestId: cleanRequestId || undefined,
          tanggalPenggunaan: cleanTanggalInput,
          nominal: parsedNominalForSync,
          keterangan: cleanKeteranganInput,
        },
        googleAccessToken,
      });

      if (!persistedToSheet) {
        await new Promise((r) => setTimeout(r, 1200));
        persistedToSheet = await updateLaporanNonBbmVerifiedOnServer({
          spreadsheetId,
          itemId: String(itemId),
          nonBbmVerified: finalEvaluation.nonBbmVerified,
          nonBbmDetail: detailJson,
          noTransaksiBBM: tollSignaturesJoined || undefined,
          clearNoTransaksiIfEmpty: shouldClearStaleTollSignatures,
          itemMetadata: {
            requestId: cleanRequestId || undefined,
            tanggalPenggunaan: cleanTanggalInput,
            nominal: parsedNominalForSync,
            keterangan: cleanKeteranganInput,
          },
          googleAccessToken,
        });
      }
    }

    let kategoriSynced = false;
    if (shouldSyncKategori && cleanItemId && cleanRequestId) {
      try {
        const kategoriMod = await loadKategoriLaporanService();
        const katSyncRes = await kategoriMod.syncKategoriLaporanForUsageItem(
          cleanTargetSpreadsheetId,
          {
            id: cleanItemId,
            requestId: cleanRequestId,
            tanggalPenggunaan: cleanTanggalInput,
            nominal: parsedNominalInput,
            keterangan: cleanKeteranganInput,
            buktiUrl: '',
            buktiFileId: typeof fileId === 'string' ? fileId.trim() : '',
            statusManager: ItemStatus.PENDING,
            managerComment: '',
            statusAdmin: ItemStatus.PENDING,
            adminComment: '',
            updatedAt: '',
            isBBM: false,
          },
          {
            mode: 'AUTO',
            evaluation: finalEvaluation,
            onlyIfTracked: syncOnlyIfTracked,
          }
        );
        kategoriSynced = Boolean(katSyncRes.success && !katSyncRes.skipped);
      } catch (katErr: any) {
        console.warn('[verify-non-bbm-receipt] KategoriLaporan sync warning (non-blocking):', katErr?.message || katErr);
      }
    }

    return res.json({
      success: true,
      nonBbmVerified: finalEvaluation.nonBbmVerified,
      nonBbmDetail: detailJson,
      noTransaksiBBM: tollSignaturesJoined,
      hasTollDuplicate: Boolean(finalEvaluation.hasTollDuplicate),
      duplicateTollUids: finalEvaluation.duplicateTollUids || [],
      persistedToSheet,
      kategoriSynced,
      modelUsed,
      escalated,
      extracted: finalExtracted,
      evaluation: finalEvaluation,
    });
  } catch (error: any) {
    console.warn('[verify-non-bbm-receipt] Unexpected error (non-blocking):', error?.message || error);
    return res.json({
      success: false,
      skipped: true,
      nonBbmVerified: '',
      reason: 'Pemeriksaan otomatis nota Non-BBM dilewati.',
    });
  }
};

expressApp.post('/api/ai/verify-non-bbm-receipt', handleVerifyNonBbmReceipt);
expressApp.post('/ai/verify-non-bbm-receipt', handleVerifyNonBbmReceipt);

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
