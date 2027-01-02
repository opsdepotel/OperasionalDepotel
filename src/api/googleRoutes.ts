import express from 'express';
import { OAuth2Client } from 'google-auth-library';
import stream from 'stream';
import { createLightDriveClient } from '../lib/googleRestClient.js';
import {
  getServerGoogleAuth,
  getServerAccessToken,
  getGoogleAuthStatus,
  getServiceAccountAuth,
} from '../lib/serverGoogleAuth.js';

export const googleAuthRouter = express.Router();

let resolvedMaintenanceRouter: express.Router | null = null;
let pendingMaintenanceLoad: Promise<express.Router> | null = null;

const lazyGoogleMaintenanceHandler: express.RequestHandler = (req, res, next) => {
  if (resolvedMaintenanceRouter) {
    return resolvedMaintenanceRouter(req, res, next);
  }
  if (!pendingMaintenanceLoad) {
    pendingMaintenanceLoad = import('./googleMaintenanceRoutes.js')
      .then((mod) => {
        resolvedMaintenanceRouter = mod.googleMaintenanceRouter;
        return resolvedMaintenanceRouter;
      })
      .catch((err) => {
        pendingMaintenanceLoad = null;
        throw err;
      });
  }
  pendingMaintenanceLoad.then((router) => router(req, res, next)).catch(next);
};

/**
 * Returns overall Google Auth status on the server and live verified Google account details.
 */
googleAuthRouter.get('/status', async (req, res) => {
  try {
    const status = getGoogleAuthStatus();
    let verifiedAccount: { email?: string; displayName?: string; photoLink?: string } | null = null;
    let oauthError: string | null = null;
    let activeAuthMode: string = status.authMode;

    try {
      const tokenResult = await getServerAccessToken({ includeVerifiedEmail: true });
      activeAuthMode = tokenResult.type;
      oauthError = tokenResult.oauthError || null;
      if (tokenResult.token) {
        const driveRes = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
          headers: { Authorization: `Bearer ${tokenResult.token}` },
          signal: AbortSignal.timeout(6000)
        });
        if (driveRes.ok) {
          const driveData = await driveRes.json();
          if (driveData?.user) {
            verifiedAccount = {
              email: driveData.user.emailAddress,
              displayName: driveData.user.displayName,
              photoLink: driveData.user.photoLink
            };
          }
        }
      }
    } catch (e) {
      // Non-blocking, fallback to static status
    }

    res.json({
      success: true,
      ...status,
      activeAuthMode,
      oauthError,
      verifiedAccountEmail: verifiedAccount?.email || status.serviceAccountEmail || null,
      verifiedAccountName: verifiedAccount?.displayName || null,
      verifiedAccountPhoto: verifiedAccount?.photoLink || null
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message || 'Gagal memeriksa status Google Auth server.'
    });
  }
});

/**
 * Returns a valid OAuth Access Token from Server Refresh Token or Service Account.
 */
googleAuthRouter.get('/token', async (req, res) => {
  try {
    const forceRefresh = req.query.forceRefresh === 'true';
    const tokenResult = await getServerAccessToken({ forceRefresh, includeVerifiedEmail: true });
    if (!tokenResult.token) {
      return res.status(503).json({
        success: false,
        isConfigured: false,
        oauthError: tokenResult.oauthError || null,
        error: tokenResult.error || 'Google Auth (Refresh Token / Service Account) belum dikonfigurasi di server environment variables.'
      });
    }

    const status = getGoogleAuthStatus();
    const expiresAt = tokenResult.expiresAt ?? Date.now() + 3000 * 1000;
    const expiresIn = Math.max(60, Math.floor((expiresAt - Date.now()) / 1000));
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({
      success: true,
      token: tokenResult.token,
      accessToken: tokenResult.token,
      expiresAt,
      expiresIn,
      authMode: tokenResult.type,
      verifiedAccountEmail: tokenResult.verifiedEmail || null,
      oauthError: tokenResult.oauthError || null,
      serviceAccountEmail: status.serviceAccountEmail
    });
  } catch (error: any) {
    console.error('Error generating Google token:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Gagal menghasilkan token dari Google Auth.'
    });
  }
});

/**
 * Streams photo file binary for cross-account browser migration fallback.
 */
googleAuthRouter.get('/photo-file/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    if (!fileId || fileId.includes('/') || fileId.includes('..')) {
      return res.status(400).send('Invalid file ID');
    }

    const authObj = await getServerGoogleAuth();
    if (!authObj) {
      return res.status(500).send('Server Google Auth unavailable');
    }

    const serviceDrive = createLightDriveClient(authObj.auth);

    // Single Drive API call: read Content-Type directly from the alt=media stream response (saves 50% Drive API calls)
    const streamRes = await serviceDrive.files.get(
      { fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'stream' }
    );

    const contentTypeHeader = streamRes.headers?.['content-type'];
    res.setHeader('Content-Type', contentTypeHeader || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    streamRes.data.pipe(res);
  } catch (err: any) {
    console.warn(`Could not serve photo binary for file ${req.params.fileId}:`, err?.message || err);
    res.status(404).send('Photo not found');
  }
});

/**
 * Generates OAuth Authorization URL for Admin to generate a GOOGLE_REFRESH_TOKEN
 */
googleAuthRouter.get('/oauth-auth-url', (req, res) => {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET;

    if (!clientId || !clientSecret) {
      return res.status(400).json({
        success: false,
        error: 'GOOGLE_CLIENT_ID dan GOOGLE_CLIENT_SECRET belum dikonfigurasi di Environment Variable.'
      });
    }

    const host = req.get('host') || 'localhost:3000';
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const protocol = forwardedProto || req.protocol || 'http';
    const redirectUri = `${protocol}://${host}/api/google/oauth-callback`;
    const loginHint = typeof req.query.login_hint === 'string' && req.query.login_hint.trim()
      ? req.query.login_hint.trim()
      : 'tjatur.sadono@gmail.com';

    const oauth2Client = new OAuth2Client(clientId, clientSecret, redirectUri);
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      login_hint: loginHint,
      scope: [
        'https://www.googleapis.com/auth/drive',
        'https://www.googleapis.com/auth/drive.file',
        'https://www.googleapis.com/auth/spreadsheets'
      ]
    });

    res.json({
      success: true,
      authUrl,
      redirectUri,
      loginHint
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err.message || 'Gagal membuat URL Otorisasi OAuth Google.'
    });
  }
});

/**
 * OAuth Callback endpoint to exchange code for Refresh Token
 */
googleAuthRouter.get('/oauth-callback', async (req, res) => {
  try {
    const code = req.query.code as string;
    if (!code) {
      return res.status(400).send('<h3>Error: Parameter "code" dari Google tidak ditemukan.</h3>');
    }

    const clientId = process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET;

    const host = req.get('host') || 'localhost:3000';
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const protocol = forwardedProto || req.protocol || 'http';
    const redirectUri = `${protocol}://${host}/api/google/oauth-callback`;

    const oauth2Client = new OAuth2Client(clientId, clientSecret, redirectUri);
    const { tokens } = await oauth2Client.getToken(code);

    const refreshToken = tokens.refresh_token || '';
    const safeDisplayToken = (refreshToken || tokens.access_token || 'Refresh Token tidak terbit (Coba hapus akses aplikasi di myaccount.google.com/permissions lalu coba lagi).')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    const safeRefreshOnly = refreshToken
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Google OAuth Refresh Token Generator</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          body { font-family: system-ui, sans-serif; background: #f8fafc; color: #0f172a; padding: 2rem; display: flex; justify-content: center; }
          .card { background: white; border-radius: 12px; border: 1px solid #e2e8f0; padding: 2rem; max-width: 600px; width: 100%; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1); }
          h2 { color: #1e293b; margin-top: 0; }
          .code-box { background: #0f172a; color: #38bdf8; padding: 1rem; border-radius: 8px; font-family: monospace; word-break: break-all; margin: 1rem 0; position: relative; }
          .btn { background: #0284c7; color: white; border: none; padding: 0.6rem 1.2rem; border-radius: 6px; font-weight: bold; cursor: pointer; text-decoration: none; display: inline-block; }
          .note { background: #f0fdf4; border: 1px solid #bbf7d0; color: #166534; padding: 1rem; border-radius: 8px; margin-top: 1rem; font-size: 0.9rem; }
        </style>
      </head>
      <body>
        <div class="card">
          <h2>✅ Refresh Token Berhasil Dihasilkan!</h2>
          <p>Salin <strong>GOOGLE_REFRESH_TOKEN</strong> di bawah ini dan tambahkan ke Environment Variable (di Vercel / Secrets / .env):</p>
          <div class="code-box" id="tokenBox">${safeDisplayToken}</div>
          <button class="btn" id="copyBtn" onclick="navigator.clipboard.writeText(document.getElementById('tokenBox').innerText).then(function(){ document.getElementById('copyBtn').innerText = 'Tersalin!'; });">Salin Refresh Token</button>
          
          <div class="note">
            <strong>Langkah Selanjutnya:</strong><br>
            1. Buka Vercel Settings -&gt; Environment Variables (atau AI Studio Secrets / file <code>.env</code>).<br>
            2. Set <code>GOOGLE_REFRESH_TOKEN=${safeRefreshOnly}</code><br>
            3. Redeploy / restart server agar seluruh upload foto langsung tercatat atas nama akun ini secara otomatis tanpa batas 60 menit.
          </div>
        </div>
      </body>
      </html>
    `);
  } catch (err: any) {
    res.status(500).send(`<h3>Gagal menukar kode otorisasi Google.</h3>`);
  }
});

/**
 * Upload file/receipt proxy using Server OAuth (Primary) or Service Account (Secondary) directly to Google Drive.
 */
googleAuthRouter.post('/upload-receipt', async (req, res) => {
  try {
    const authObj = await getServerGoogleAuth();
    if (!authObj) {
      return res.status(503).json({
        success: false,
        error: 'Google Auth tidak dapat memverifikasi token (invalid_grant atau belum dikonfigurasi). Silakan periksa GOOGLE_REFRESH_TOKEN.'
      });
    }

    const { folderId, base64Data, fileName, mimeType } = req.body;
    if (!base64Data) {
      return res.status(400).json({
        success: false,
        error: 'Parameter base64Data gambar bukti wajib diisi.'
      });
    }

    const drive = createLightDriveClient(authObj.auth);

    // Clean base64 data
    let cleanBase64 = base64Data;
    let actualMime = mimeType || 'image/jpeg';
    if (base64Data.startsWith('data:')) {
      const match = base64Data.match(/:(.*?);/);
      if (match) actualMime = match[1];
      cleanBase64 = base64Data.split(',')[1];
    }

    const buffer = Buffer.from(cleanBase64, 'base64');
    const bufferStream = new stream.PassThrough();
    bufferStream.end(buffer);

    const targetFolderId = folderId || '1axGyHaV09gwEEbKan5b_0FAu8J4TJT-l';
    const fileMetadata: any = {
      name: fileName || `bukti_${Date.now()}.jpg`,
    };
    if (targetFolderId) {
      fileMetadata.parents = [targetFolderId];
    }

    const fileMedia = {
      mimeType: actualMime,
      body: bufferStream
    };

    let fileId = '';
    let viewUrl = '';

    try {
      let file;
      let uploadedToParentFolder = Boolean(fileMetadata.parents && fileMetadata.parents.length > 0);
      try {
        file = await drive.files.create({
          requestBody: fileMetadata,
          media: fileMedia,
          supportsAllDrives: true,
          fields: 'id, webViewLink, webContentLink'
        });
      } catch (parentErr: any) {
        console.warn('Upload with parent folder failed, attempting Drive root upload:', parentErr.message || parentErr);
        uploadedToParentFolder = false;
        delete fileMetadata.parents;
        const rootStream = new stream.PassThrough();
        rootStream.end(buffer);
        file = await drive.files.create({
          requestBody: fileMetadata,
          media: { mimeType: actualMime, body: rootStream },
          supportsAllDrives: true,
          fields: 'id, webViewLink, webContentLink'
        });
      }

      fileId = file.data.id || '';
      viewUrl = file.data.webViewLink || (fileId ? `https://drive.google.com/file/d/${fileId}/view` : '');

      // Active parent folder already grants public reader inheritance (anyone: reader).
      // Only set per-file permission if upload fell back to Drive root (saves 1 Drive API call per upload).
      if (fileId && !uploadedToParentFolder) {
        try {
          await drive.permissions.create({
            fileId,
            supportsAllDrives: true,
            requestBody: {
              role: 'reader',
              type: 'anyone'
            }
          });
        } catch (permErr) {
          console.warn('Warning: Could not set public permission on uploaded file:', permErr);
        }
      }

      return res.json({
        success: true,
        fileId,
        viewUrl,
        storageMode: authObj.type
      });
    } catch (driveErr: any) {
      console.warn('Primary Drive API upload failed, attempting Service Account fallback:', driveErr.message || driveErr);

      // Fallback: If primary auth failed (e.g. OAuth missing drive scope or invalid_grant), attempt Service Account
      const saAuth = getServiceAccountAuth();
      if (saAuth) {
        try {
          const saDrive = createLightDriveClient(saAuth);
          const saMetadata: any = {
            name: fileName || `bukti_${Date.now()}.jpg`,
          };
          if (targetFolderId) {
            saMetadata.parents = [targetFolderId];
          }

          const saBufferStream = new stream.PassThrough();
          saBufferStream.end(buffer);

          let saFile;
          let saUploadedToParentFolder = Boolean(saMetadata.parents && saMetadata.parents.length > 0);
          try {
            saFile = await saDrive.files.create({
              requestBody: saMetadata,
              media: { mimeType: actualMime, body: saBufferStream },
              supportsAllDrives: true,
              fields: 'id, webViewLink, webContentLink'
            });
          } catch (saParentErr: any) {
            console.warn('Service Account upload with parent folder failed, attempting Drive root upload:', saParentErr.message || saParentErr);
            saUploadedToParentFolder = false;
            delete saMetadata.parents;
            const saRootStream = new stream.PassThrough();
            saRootStream.end(buffer);
            saFile = await saDrive.files.create({
              requestBody: saMetadata,
              media: { mimeType: actualMime, body: saRootStream },
              supportsAllDrives: true,
              fields: 'id, webViewLink, webContentLink'
            });
          }

          const saFileId = saFile.data.id || '';
          const saViewUrl = saFile.data.webViewLink || (saFileId ? `https://drive.google.com/file/d/${saFileId}/view` : '');

          if (saFileId && !saUploadedToParentFolder) {
            try {
              await saDrive.permissions.create({
                fileId: saFileId,
                supportsAllDrives: true,
                requestBody: {
                  role: 'reader',
                  type: 'anyone'
                }
              });
            } catch (permErr) {
              console.warn('Warning: Could not set public permission on SA uploaded file:', permErr);
            }
          }

          return res.json({
            success: true,
            fileId: saFileId,
            viewUrl: saViewUrl,
            storageMode: 'service_account'
          });
        } catch (saErr: any) {
          console.error('Service Account fallback upload also failed:', saErr.message || saErr);
        }
      }

      return res.status(500).json({
        success: false,
        error: `Gagal mengunggah foto ke Google Drive: ${driveErr.message || driveErr}`
      });
    }
  } catch (error: any) {
    console.error('Error in /api/google/upload-receipt:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Gagal mengunggah berkas foto ke Google Drive.'
    });
  }
});


// Lazy-load heavy Admin Backup Mirror & Photo Migration endpoints (~2,850 lines)
// so lightweight routes (/token, /status, /upload-receipt, /photo-file) stay ultra-fast on cold start.
googleAuthRouter.use((req, res, next) => {
  if (
    req.path === '/backup' ||
    req.path.startsWith('/backup/') ||
    req.path === '/photo-migration' ||
    req.path.startsWith('/photo-migration/')
  ) {
    return lazyGoogleMaintenanceHandler(req, res, next);
  }
  return next();
});
