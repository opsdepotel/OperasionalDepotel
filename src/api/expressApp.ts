import express from 'express';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { google } from 'googleapis';
import { googleAuthRouter } from './googleRoutes.js';
import { pushRouter } from './pushRoutes.js';
import { historyRouter } from './historyRoutes.js';
import { usageRouter, invalidateUsageCache } from './usageRoutes.js';
import { activityRouter } from './activityRoutes.js';
import { authRouter } from './authRoutes.js';
import { requireFirebaseAuth } from './authMiddleware.js';
import { getServiceAccountAuth, getServerAccessToken } from '../lib/serverGoogleAuth.js';
import {
  BbmVehicleType,
  evaluateBbmReceiptVerification,
  sanitizeExtractedReceiptData,
} from '../lib/bbmReceiptVerificationLogic.js';

dotenv.config({ override: true });

// Server-side App Database Config Storage
export interface ServerAppConfig {
  spreadsheetId: string;
  driveFolderId: string;
  updatedAt: string;
  updatedBy: string;
}

const DEFAULT_CONFIG: ServerAppConfig = {
  spreadsheetId: '1H39tuO0E_WLJUtl6ebzH4w3kd76XZa9rMLadwDuxwQs',
  driveFolderId: '1RZHDhcGEdrEu1S1OJh24Za1qkxfU-1kE',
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

let aiClient: GoogleGenAI | null = null;
function getGenAI(forceFresh = false): GoogleGenAI {
  if (!aiClient || forceFresh) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY environment variable is missing.');
    }
    aiClient = new GoogleGenAI({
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

async function fetchImageAsBase64(
  urlOrFileId: string,
  googleAccessToken?: string
): Promise<{ base64: string; mimeType: string }> {
  let fileId = urlOrFileId;
  if (urlOrFileId.startsWith('http://') || urlOrFileId.startsWith('https://')) {
    const match = urlOrFileId.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) ||
                  urlOrFileId.match(/\/d\/([a-zA-Z0-9_-]+)/) ||
                  urlOrFileId.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (match && match[1]) {
      fileId = match[1];
    }
  }

  // 1. If user provided a valid OAuth access token, try lightweight thumbnailLink first, then fallback to alt=media
  if (fileId && !fileId.includes('/') && googleAccessToken) {
    try {
      // 1a. Try thumbnail link for smaller payload & fast AI processing
      const metaRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=thumbnailLink`, {
        headers: {
          Authorization: `Bearer ${googleAccessToken}`,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (metaRes.ok) {
        const metaData = await metaRes.json().catch(() => null);
        if (metaData?.thumbnailLink) {
          const thumbUrl = metaData.thumbnailLink.replace(/=s\d+/, '=s1024');
          const thumbRes = await fetch(thumbUrl, {
            headers: {
              Authorization: `Bearer ${googleAccessToken}`,
            },
            signal: AbortSignal.timeout(8000),
          });
          if (thumbRes.ok) {
            const contentType = (thumbRes.headers.get('content-type') || '').toLowerCase();
            const arrayBuffer = await thumbRes.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            if (buffer.length > 200) {
              return {
                base64: buffer.toString('base64'),
                mimeType: contentType.split(';')[0].trim() || 'image/jpeg',
              };
            }
          }
        }
      }

      // 1b. Fallback to full binary media
      const driveRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
        headers: {
          Authorization: `Bearer ${googleAccessToken}`,
        },
        signal: AbortSignal.timeout(10000),
      });
      if (driveRes.ok) {
        const contentType = (driveRes.headers.get('content-type') || '').toLowerCase();
        const arrayBuffer = await driveRes.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        if (buffer.length > 200) {
          return {
            base64: buffer.toString('base64'),
            mimeType: contentType.split(';')[0].trim() || 'image/jpeg',
          };
        }
      }
    } catch (tokenErr) {
      console.warn('OAuth token fetch on server failed:', tokenErr);
    }
  }

  const candidateUrls: string[] = [];
  if (fileId && !fileId.includes('/')) {
    candidateUrls.push(
      `https://lh3.googleusercontent.com/d/${fileId}=w1024`,
      `https://drive.google.com/thumbnail?sz=w1024&id=${fileId}`,
      `https://drive.google.com/uc?export=download&id=${fileId}&confirm=t`
    );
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
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (contentType.includes('image/') && !contentType.includes('text/html')) {
            const arrayBuffer = await res.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            if (buffer.length > 200) {
              return {
                base64: buffer.toString('base64'),
                mimeType: contentType.split(';')[0].trim() || 'image/jpeg',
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

  // If public thumbnail URLs failed, try downloading via Service Account (lightweight thumbnailLink first, then alt=media)
  if (fileId && !fileId.includes('/')) {
    try {
      const auth = getServiceAccountAuth();
      if (auth) {
        const drive = google.drive({ version: 'v3', auth });

        // Try lightweight thumbnailLink first to avoid multi-MB payloads that trigger ECONNRESET
        try {
          const metaRes = await drive.files.get({ fileId, fields: 'thumbnailLink' });
          const rawThumb = metaRes.data?.thumbnailLink;
          if (rawThumb) {
            const thumbUrl = rawThumb.replace(/=s\d+/, '=s1024');
            const saAccessToken = (await auth.getAccessToken())?.token;
            const thumbRes = await fetch(thumbUrl, {
              headers: saAccessToken ? { Authorization: `Bearer ${saAccessToken}` } : undefined,
              signal: AbortSignal.timeout(8000),
            });
            if (thumbRes.ok) {
              const contentType = (thumbRes.headers.get('content-type') || '').toLowerCase();
              const arrayBuffer = await thumbRes.arrayBuffer();
              const buffer = Buffer.from(arrayBuffer);
              if (buffer.length > 200) {
                return {
                  base64: buffer.toString('base64'),
                  mimeType: contentType.split(';')[0].trim() || 'image/jpeg',
                };
              }
            }
          }
        } catch (saThumbErr) {
          console.warn('Service Account thumbnail fetch failed, falling back to alt=media:', saThumbErr);
        }

        const res = await drive.files.get(
          { fileId, alt: 'media' },
          { responseType: 'arraybuffer' }
        );
        if (res.data) {
          const buffer = Buffer.from(res.data as ArrayBuffer);
          if (buffer.length > 200) {
            return {
              base64: buffer.toString('base64'),
              mimeType: (res.headers['content-type'] as string) || 'image/jpeg',
            };
          }
        }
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
const handleGetConfig = (req: express.Request, res: express.Response) => {
  try {
    const config = readServerConfig();
    // Vercel Edge CDN optimization: Cache response on Edge CDN for 24 hours (s-maxage=86400),
    // stale-while-revalidate for 7 days (604800s). Allows instant Edge CDN serving with 0ms CPU.
    // Automatically bypassed with 0ms delay when force=1 or no-cache header is sent.
    const isBypass = req.query.force === '1' || req.headers['cache-control']?.includes('no-cache');
    if (isBypass) {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=1800, s-maxage=86400, stale-while-revalidate=604800');
    }
    res.json({
      success: true,
      ...config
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

// On-Demand ItemReviewHistory API Endpoints
expressApp.use('/api/history', historyRouter);
expressApp.use('/history', historyRouter);
expressApp.use('/api/google/history', historyRouter);

// On-Demand Usage Report Items API Endpoints (/api/laporan)
expressApp.use('/api/laporan', usageRouter);
expressApp.use('/laporan', usageRouter);

// Atomic Activity Submission API Endpoints (/api/activities)
expressApp.use('/api/activities', activityRouter);
expressApp.use('/activities', activityRouter);

// Web Push Notifications Endpoints (VAPID)
expressApp.use('/api/push', pushRouter);
expressApp.use('/push', pushRouter);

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
        base64Data = parts[1];
      } else {
        base64Data = imageBase64;
      }
    } else {
      const fetched = await fetchImageAsBase64(imageUrl || fileId, googleAccessToken);
      base64Data = fetched.base64;
      mimeType = fetched.mimeType;
    }

    let ai = getGenAI();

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
      'gemini-3.1-flash-lite',
      'gemini-4-hydrogen',
      'gemini-3-flash-preview',
      'gemini-3.1-flash-lite-preview',
    ];
    let response: any = null;
    let lastModelError: any = null;
    const attemptErrors: string[] = [];
    const quotaExhaustedModels = new Set<string>();
    const nonRetryableModels = new Set<string>();
    let sawQuotaExceeded = false;
    let sawHighDemand = false;
    let sawAuthError = false;
    let sawNetworkError = false;

    const maxRounds = 2;
    for (let round = 1; round <= maxRounds; round++) {
      let triedAnyModelInRound = false;

      for (const modelName of candidateModels) {
        if (quotaExhaustedModels.has(modelName) || nonRetryableModels.has(modelName)) {
          continue;
        }
        triedAnyModelInRound = true;

        try {
          const modelConfig: Record<string, any> = {
            responseMimeType: 'application/json',
            abortSignal: AbortSignal.timeout(14000),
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

          if (modelName === 'gemini-4-hydrogen' || modelName === 'gemini-3-flash-preview') {
            modelConfig.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
          }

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

          const isQuotaErr =
            String(status) === '429' ||
            errMsg.includes('429') ||
            errMsg.includes('RESOURCE_EXHAUSTED') ||
            errLower.includes('quota');

          if (isQuotaErr) {
            sawQuotaExceeded = true;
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
            ai = getGenAI(true);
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
          } else if (!isSocketReset) {
            nonRetryableModels.add(modelName);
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
        (sawQuotaExceeded && !sawHighDemand) ||
        (!sawHighDemand && (
          lastErrMsg.includes('429') ||
          lastErrMsg.includes('RESOURCE_EXHAUSTED') ||
          lastErrMsg.toLowerCase().includes('quota')
        ))
      ) {
        return res.status(429).json({
          success: false,
          retryable: true,
          upstreamStatus: 429,
          error: 'Batas kuota API Gemini tercapai (429). Silakan tunggu 30–45 detik lalu klik "Coba Lagi", atau gunakan API Key berbayar (billing enabled) di panel Settings > Secrets untuk kuota lebih tinggi.',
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
    let parsedResult;
    try {
      parsedResult = JSON.parse(resultText);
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

    return res.json({
      success: true,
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
    tanggalNota: {
      type: Type.STRING,
      description: 'Tanggal transaksi pembelian BBM pada struk dalam format YYYY-MM-DD (misal 2026-04-15). Perhatikan format tanggal Indonesia DD/MM/YYYY atau DD-MM-YY pada struk SPBU. Kosongkan ("") jika tidak terbaca.',
    },
    platNomorNota: {
      type: Type.STRING,
      description: 'Nomor polisi / plat nomor kendaraan yang tercetak pada struk SPBU (misal pada struk Pertalite mobil / MyPertamina), huruf kapital tanpa spasi/tanda baca (misal B1234XYZ). Kosongkan ("") jika tidak ada plat nomor pada struk (jangan mengarang atau mengambil kode SPBU/shift/nozzle).',
    },
    jenisBbm: {
      type: Type.STRING,
      description: 'Jenis atau nama produk BBM yang tertera pada struk (misal "Pertalite", "Pertamax", "Bio Solar", "Dexlite", "Pertamina Dex", "Pertamax Turbo", "Shell Super", dll). Kosongkan ("") jika tidak tertera.',
    },
    summary: {
      type: Type.STRING,
      description: 'Ringkasan sangat singkat (maks 1 kalimat bahasa Indonesia) mengenai informasi yang terbaca di nota BBM.',
    },
  },
  required: ['isReceiptReadable', 'confidence', 'nominalNota', 'tanggalNota', 'platNomorNota', 'jenisBbm', 'summary'],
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

async function updateLaporanBbmVerifiedOnServer(params: {
  spreadsheetId?: string;
  itemId: string;
  bbmVerified: string;
  googleAccessToken?: string;
}): Promise<boolean> {
  const cleanItemId = String(params.itemId || '').trim();
  const cleanBbmVerified = String(params.bbmVerified || '').trim();
  if (!cleanItemId || !cleanBbmVerified) return false;

  const targetSpreadsheetId =
    (typeof params.spreadsheetId === 'string' &&
    params.spreadsheetId.trim() &&
    params.spreadsheetId !== 'mock_sheet_id'
      ? params.spreadsheetId.trim()
      : '') || readServerConfig().spreadsheetId;
  if (!targetSpreadsheetId) return false;

  let activeToken = '';
  try {
    const serverTokenRes = await getServerAccessToken();
    if (serverTokenRes.token) {
      activeToken = serverTokenRes.token;
    }
  } catch {
    // fallback to googleAccessToken below
  }
  if (
    !activeToken &&
    typeof params.googleAccessToken === 'string' &&
    params.googleAccessToken.trim() &&
    params.googleAccessToken !== 'mock_demo_token'
  ) {
    activeToken = params.googleAccessToken.trim();
  }
  if (!activeToken) return false;

  try {
    const [headerRes, colARes] = await Promise.all([
      fetch(`https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/Laporan!1:1`, {
        headers: { Authorization: `Bearer ${activeToken}` },
      }),
      fetch(`https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/Laporan!A:A`, {
        headers: { Authorization: `Bearer ${activeToken}` },
      }),
    ]);

    if (!headerRes.ok || !colARes.ok) {
      return false;
    }

    const [headerJson, colAJson] = await Promise.all([headerRes.json(), colARes.json()]);
    const rawHeaders: string[] = Array.isArray(headerJson?.values?.[0])
      ? headerJson.values[0].map((h: any) => String(h || '').trim())
      : [];
    const colAValues: any[][] = Array.isArray(colAJson?.values) ? colAJson.values : [];

    const targetIdUpper = cleanItemId.toUpperCase();
    let rowNumber = -1;
    for (let i = 1; i < colAValues.length; i++) {
      const cellVal = String(colAValues[i]?.[0] || '').trim().toUpperCase();
      if (cellVal === targetIdUpper) {
        rowNumber = i + 1;
        break;
      }
    }

    if (rowNumber === -1) {
      // Wait briefly and retry once in case row append just finished
      await new Promise((r) => setTimeout(r, 1200));
      const retryColARes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/Laporan!A:A`,
        { headers: { Authorization: `Bearer ${activeToken}` } }
      );
      if (retryColARes.ok) {
        const retryJson = await retryColARes.json();
        const retryRows: any[][] = Array.isArray(retryJson?.values) ? retryJson.values : [];
        for (let i = 1; i < retryRows.length; i++) {
          const cellVal = String(retryRows[i]?.[0] || '').trim().toUpperCase();
          if (cellVal === targetIdUpper) {
            rowNumber = i + 1;
            break;
          }
        }
      }
    }

    if (rowNumber === -1) {
      console.warn(`[verify-bbm-receipt] Row for ItemUID ${cleanItemId} not found in Laporan sheet.`);
      return false;
    }

    let bbmColIdx = rawHeaders.findIndex((h) => {
      const norm = h.toLowerCase().replace(/[^a-z0-9]/g, '');
      return norm === 'bbmverified' || norm === 'verifikasibbm' || norm === 'bbmverification';
    });

    if (bbmColIdx === -1) {
      bbmColIdx = rawHeaders.length > 0 ? rawHeaders.length : 16; // default col Q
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

    const colLetter = columnIndexToLetter(bbmColIdx);
    const updateRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${targetSpreadsheetId}/values/Laporan!${colLetter}${rowNumber}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ values: [[cleanBbmVerified]] }),
      }
    );

    if (updateRes.ok) {
      invalidateUsageCache();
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
      spreadsheetId,
      persistToSheet,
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
        const fetched = await fetchImageAsBase64(imageUrl || fileId, googleAccessToken);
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
2. **tanggalNota**: Konversi tanggal transaksi pada struk ke format YYYY-MM-DD. Struk SPBU di Indonesia umumnya memakai format DD/MM/YYYY, DD-MM-YYYY, atau DD/MM/YY (hari dulu, lalu bulan). Jangan tertukar dengan jam atau nomor struk.
3. **jenisBbm**: Baca nama produk BBM secara persis seperti tertulis pada struk (misal "Pertalite", "Pertamina Dex", "Dexlite", "Bio Solar", "Solar", "Pertamax", "Pertamax Turbo", "Shell Super", dll.). Bedakan dengan sangat teliti antara **Pertamina Dex** (termasuk singkatan P.DEX / PERTADEX) dengan **Dexlite** maupun **Pertalite**.
4. **platNomorNota**: Baca Nomor Polisi / Plat Nomor kendaraan HANYA JIKA benar-benar tercetak pada struk (umumnya tercetak pada struk BBM Pertalite mobil / MyPertamina, misal "No. Plat: B 1234 XYZ" atau "Nopol: D1234ABC"). Hapus spasi dan simbol. JIKA TIDAK ADA plat nomor tercetak pada struk (misalnya struk sepeda motor atau Pertamax tanpa plat), WAJIB kosongkan "". Jangan pernah mengarang plat nomor dan jangan mengambil nomor SPBU (misal 34.134.xx), nomor pompa/nozzle, nomor shift, atau nomor transaksi sebagai plat nomor.
5. **confidence**: Berikan skor kejujuran 0–100. Turunkan di bawah 70 jika kertas thermal pudar, terlipat, buram, silau, atau angka sulit dipastikan.`;

    let ai: GoogleGenAI;
    try {
      ai = getGenAI();
    } catch (initErr: any) {
      console.warn('[verify-bbm-receipt] Gemini client unavailable:', initErr?.message || initErr);
      return res.json({
        success: false,
        skipped: true,
        bbmVerified: '',
        reason: 'Layanan AI server belum terkonfigurasi.',
      });
    }

    const PRIMARY_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview'];
    const ESCALATION_MODELS = ['gemini-4-hydrogen', 'gemini-3-flash-preview'];

    const runExtractionModel = async (modelName: string) => {
      const modelConfig: Record<string, any> = {
        responseMimeType: 'application/json',
        responseSchema: BBM_RECEIPT_EXTRACTION_SCHEMA,
        abortSignal: AbortSignal.timeout(14000),
      };
      if (modelName === 'gemini-4-hydrogen' || modelName === 'gemini-3-flash-preview') {
        modelConfig.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
      }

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
        try {
          const extracted = await runExtractionModel(m);
          return { extracted, modelName: m };
        } catch (err: any) {
          lastErr = err;
          const errStr = String(err?.message || err);
          console.warn(`[verify-bbm-receipt] Model ${m} failed:`, errStr.slice(0, 180));
          if (
            errStr.includes('ECONNRESET') ||
            errStr.includes('UND_ERR_SOCKET') ||
            errStr.includes('fetch failed') ||
            errStr.includes('ETIMEDOUT') ||
            errStr.includes('socket')
          ) {
            ai = getGenAI(true);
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

    const maxAttemptRounds = persistToSheet ? 2 : 1;
    for (let round = 1; round <= maxAttemptRounds; round++) {
      // Stage 1: Primary fast/high-quota Flash-Lite cascade
      try {
        const primaryRes = await runCascade(PRIMARY_MODELS);
        const primaryEvaluation = evaluateBbmReceiptVerification(primaryRes.extracted, verificationInput);
        finalExtracted = primaryRes.extracted;
        finalEvaluation = primaryEvaluation;
        modelUsed = primaryRes.modelName;

        // Stage 2: Hybrid escalation only if low confidence, unreadable, or mismatch detected
        if (primaryEvaluation.needsEscalation) {
          try {
            const escalatedRes = await runCascade(ESCALATION_MODELS);
            const escalatedEvaluation = evaluateBbmReceiptVerification(escalatedRes.extracted, verificationInput);
            finalExtracted = escalatedRes.extracted;
            finalEvaluation = escalatedEvaluation;
            modelUsed = escalatedRes.modelName;
            escalated = true;
          } catch (escErr: any) {
            console.warn(
              `[verify-bbm-receipt] Escalation cascade failed, keeping ${modelUsed} result:`,
              String(escErr?.message || escErr).slice(0, 180)
            );
          }
        }
        break;
      } catch (primaryErr: any) {
        console.warn(
          `[verify-bbm-receipt] Primary cascade failed (round ${round}), falling back to escalation cascade:`,
          String(primaryErr?.message || primaryErr).slice(0, 180)
        );
        try {
          ai = getGenAI(true);
          const fallbackRes = await runCascade(ESCALATION_MODELS);
          const fallbackEvaluation = evaluateBbmReceiptVerification(fallbackRes.extracted, verificationInput);
          finalExtracted = fallbackRes.extracted;
          finalEvaluation = fallbackEvaluation;
          modelUsed = fallbackRes.modelName;
          escalated = true;
          break;
        } catch (fallbackErr: any) {
          if (round < maxAttemptRounds) {
            console.warn(
              `[verify-bbm-receipt] Round ${round} failed during post-save verification, retrying in 2s...`
            );
            await new Promise((r) => setTimeout(r, 2000));
            ai = getGenAI(true);
            continue;
          }
          console.warn(
            `[verify-bbm-receipt] All primary & escalation models failed (non-blocking):`,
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
    }

    if (!finalEvaluation || !finalExtracted) {
      return res.json({
        success: false,
        skipped: true,
        bbmVerified: '',
        reason: 'Layanan AI sedang sibuk sementara.',
      });
    }

    let persistedToSheet = false;
    if (persistToSheet && itemId && finalEvaluation.bbmVerified) {
      persistedToSheet = await updateLaporanBbmVerifiedOnServer({
        spreadsheetId,
        itemId: String(itemId),
        bbmVerified: finalEvaluation.bbmVerified,
        googleAccessToken,
      });
    }

    return res.json({
      success: true,
      bbmVerified: finalEvaluation.bbmVerified,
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
