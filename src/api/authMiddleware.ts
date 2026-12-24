import type { App } from 'firebase-admin/app';
import type { Auth, DecodedIdToken } from 'firebase-admin/auth';
import { Request, Response, NextFunction } from 'express';
import { Role } from '../types.js';
import { parseServiceAccountCredentials, getServerAccessToken } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import { verifySessionToken } from './sessionToken.js';
import fs from 'fs';
import path from 'path';

let adminApp: App | null = null;
let adminAuth: Auth | null = null;

export interface AuthenticatedUser {
  uid: string;
  email: string;
  role?: Role;
  name?: string;
  picture?: string;
  decodedToken: DecodedIdToken;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

/**
 * Initializes and returns the Firebase Admin Auth instance on the server.
 * Uses environment variable credentials or project ID without exposing secrets.
 */
export async function getFirebaseAuth(): Promise<Auth> {
  if (adminAuth) {
    return adminAuth;
  }

  const [{ initializeApp, getApps, cert }, { getAuth }] = await Promise.all([
    import('firebase-admin/app'),
    import('firebase-admin/auth')
  ]);

  const existingApps = getApps();
  if (existingApps.length > 0) {
    adminApp = existingApps[0];
    adminAuth = getAuth(adminApp);
    return adminAuth;
  }

  // 1. Resolve Project ID
  let projectId = process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '';
  if (!projectId) {
    try {
      const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
      if (fs.existsSync(configPath)) {
        const raw = fs.readFileSync(configPath, 'utf-8');
        const parsed = JSON.parse(raw);
        projectId = parsed.projectId || '';
      }
    } catch (e) {
      console.warn('[FirebaseAdmin] Failed to read firebase-applet-config.json:', e);
    }
  }

  if (!projectId) {
    projectId = 'gen-lang-client-0520605273';
  }

  // 2. Check for Service Account Credentials
  let credentials = parseServiceAccountCredentials();
  if ((credentials as any)?.project_id) {
    projectId = (credentials as any).project_id;
  }

  // Also check specific FIREBASE_SERVICE_ACCOUNT or FIREBASE_SERVICE_ACCOUNT_JSON env var if available
  const fbSaJson = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (fbSaJson && !credentials) {
    try {
      let rawJson = fbSaJson.trim();
      if (!rawJson.startsWith('{')) {
        try {
          rawJson = Buffer.from(rawJson, 'base64').toString('utf-8');
        } catch {}
      }
      const parsed = JSON.parse(rawJson);
      if (parsed.client_email && parsed.private_key) {
        let pKey = parsed.private_key;
        if (pKey.includes('\\n')) pKey = pKey.replace(/\\n/g, '\n');
        credentials = {
          client_email: parsed.client_email,
          private_key: pKey
        };
      }
    } catch (e) {
      console.warn('[FirebaseAdmin] Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:', e);
    }
  }

  try {
    if (credentials && credentials.client_email && credentials.private_key) {
      adminApp = initializeApp({
        credential: cert({
          projectId,
          clientEmail: credentials.client_email,
          privateKey: credentials.private_key
        }),
        projectId
      });
      console.log(`[FirebaseAdmin] Initialized with Service Account cert (${credentials.client_email}) for project: ${projectId}`);
    } else {
      adminApp = initializeApp({ projectId });
      console.log(`[FirebaseAdmin] Initialized with project ID: ${projectId} (Public cert token validation mode)`);
    }
  } catch (initErr) {
    console.error('[FirebaseAdmin] Initialization error:', initErr);
    // If already initialized in parallel
    const apps = getApps();
    if (apps.length > 0) {
      adminApp = apps[0];
    } else {
      throw initErr;
    }
  }

  adminAuth = getAuth(adminApp);
  return adminAuth;
}

// In-memory role cache to avoid querying Google Sheets on every API request
interface CachedRole {
  role: Role;
  cachedAt: number;
}
const roleCache = new Map<string, CachedRole>();
const ROLE_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes TTL (auto-invalidated when Admin updates Users)
let roleTableCachedAt = 0;
let inFlightRoleFetch: Promise<void> | null = null;

export function invalidateServerRoleCache(email?: string) {
  roleTableCachedAt = 0;
  if (email) {
    roleCache.delete(email.toLowerCase().trim());
  } else {
    roleCache.clear();
  }
}

function parseRoleValue(rawRole: string): Role {
  const upper = String(rawRole || '').trim().toUpperCase();
  if (upper === 'ADMINISTRATOR' || upper === 'ADMIN') return Role.ADMINISTRATOR;
  if (upper === 'FINANCE' || upper === 'KEUANGAN') return Role.FINANCE;
  if (upper === 'MANAGER') return Role.MANAGER;
  if (upper === 'DIREKTUR' || upper === 'DIRECTOR') return Role.DIREKTUR;
  return Role.USER;
}

/**
 * Seeds the server-side role cache directly from an already-fetched Users sheet row matrix,
 * eliminating duplicate Users!A1:N reads after /api/auth/login or /api/auth/verify-session.
 */
export function seedServerRoleCacheFromUsersRows(rows: any[][], cachedAt = Date.now()): void {
  if (!Array.isArray(rows) || rows.length <= 1) return;
  const headers = (rows[0] || []).map((h: any) =>
    String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
  );
  const emailIdx = headers.findIndex((h: string) => h === 'email');
  const roleIdx = headers.findIndex((h: string) => h === 'role' || h === 'peran' || h === 'jabatan');
  const targetEmailCol = emailIdx >= 0 ? emailIdx : 3; // Default column D
  const targetRoleCol = roleIdx >= 0 ? roleIdx : 4;   // Default column E

  roleCache.clear();
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row)) continue;
    const rowEmail = String(row[targetEmailCol] || '').trim().toLowerCase();
    if (!rowEmail) continue;
    const resolvedRole = parseRoleValue(row[targetRoleCol]);
    roleCache.set(rowEmail, { role: resolvedRole, cachedAt });
  }
  roleTableCachedAt = cachedAt;
}

async function refreshAllRolesFromSheets(): Promise<void> {
  if (inFlightRoleFetch) {
    return inFlightRoleFetch;
  }

  inFlightRoleFetch = (async () => {
    try {
      const tokenRes = await getServerAccessToken();
      if (!tokenRes.token) return;

      const serverConfig = readServerConfig();
      const spreadsheetId = serverConfig.spreadsheetId;
      const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Users!A1:N`;
      const res = await fetch(url, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${tokenRes.token}` }
      });

      if (res.ok) {
        const data = await res.json();
        const rows = (data.values as any[][]) || [];
        if (rows.length > 1) {
          seedServerRoleCacheFromUsersRows(rows, Date.now());
        }
      }
    } catch (err) {
      console.warn('[AuthMiddleware] Error fetching roles from Google Sheets:', err);
    } finally {
      inFlightRoleFetch = null;
    }
  })();

  return inFlightRoleFetch;
}

/**
 * Looks up the user's role strictly from the trusted Google Sheets Users tab:
 * 1. Checks memory cache (populated for all users in a single Users!A1:N fetch)
 * 2. Queries Google Sheets Users!A1:N securely via server credentials (deduplicated)
 */
export async function resolveUserRole(email: string): Promise<Role> {
  const cleanEmail = (email || '').toLowerCase().trim();
  if (!cleanEmail) return Role.USER;

  // 1. In-memory cache check
  const now = Date.now();
  const cached = roleCache.get(cleanEmail);
  if (cached && now - cached.cachedAt < ROLE_CACHE_TTL_MS) {
    return cached.role;
  }

  // If the full Users table was just refreshed within TTL and this email wasn't present, default to USER without re-fetching
  if (roleTableCachedAt > 0 && now - roleTableCachedAt < ROLE_CACHE_TTL_MS) {
    roleCache.set(cleanEmail, { role: Role.USER, cachedAt: roleTableCachedAt });
    return Role.USER;
  }

  // 3. Refresh all roles in a single deduplicated Google Sheets call
  await refreshAllRolesFromSheets();

  const refreshed = roleCache.get(cleanEmail);
  if (refreshed) {
    return refreshed.role;
  }

  // Fallback default role
  roleCache.set(cleanEmail, { role: Role.USER, cachedAt: Date.now() });
  return Role.USER;
}

/**
 * Middleware: Verifies the Firebase ID Token passed in the Authorization header.
 * Rejects requests without valid tokens with HTTP 401.
 * Stores verified identity on req.user.
 */
export async function requireFirebaseAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      error: 'Autentikasi Firebase diperlukan. Token tidak ditemukan (HTTP 401).'
    });
  }

  const idToken = authHeader.substring(7).trim();
  if (!idToken) {
    return res.status(401).json({
      success: false,
      error: 'Token otorisasi kosong (HTTP 401).'
    });
  }

  // 1. Check if token is a Server-Signed Session Token (2-part HMAC-SHA256)
  const isSessionToken = typeof idToken === 'string' && idToken.split('.').length === 2;
  if (isSessionToken) {
    const sessionRes = verifySessionToken(idToken);
    if (sessionRes.valid && sessionRes.payload) {
      const p = sessionRes.payload;
      const email = (p.email || '').toLowerCase().trim();
      req.user = {
        uid: p.userId || email,
        email,
        role: p.role as Role,
        name: p.userId || email,
        picture: '',
        decodedToken: {
          uid: p.userId || email,
          email,
          auth_time: Math.floor(p.iat / 1000),
          iat: Math.floor(p.iat / 1000),
          exp: Math.floor(p.exp / 1000),
          firebase: { identities: {}, sign_in_provider: 'dioms_session' },
          iss: 'dioms_session',
          sub: p.userId || email
        } as DecodedIdToken
      };
      return next();
    }
  }

  // 2. If token is a 3-part JWT, verify with Firebase Admin SDK
  const isJwt = typeof idToken === 'string' && idToken.split('.').length === 3;
  if (isJwt) {
    try {
      const auth = await getFirebaseAuth();
      const decodedToken = await auth.verifyIdToken(idToken);

      const email = (decodedToken.email || '').toLowerCase().trim();
      let role: Role | undefined = undefined;

      // Check custom claims if already set on token
      if (decodedToken.role && Object.values(Role).includes(decodedToken.role as Role)) {
        role = decodedToken.role as Role;
      } else if (decodedToken.admin === true) {
        role = Role.ADMINISTRATOR;
      }

      req.user = {
        uid: decodedToken.uid,
        email,
        role,
        name: decodedToken.name || '',
        picture: decodedToken.picture || '',
        decodedToken
      };

      return next();
    } catch (error: any) {
      console.warn('[AuthMiddleware] Firebase verifyIdToken failed, trying Google OAuth token fallback:', error?.code || error?.message);
    }
  }

  // 2. Fallback: Validate as Google OAuth Access Token via Google OAuth userinfo API
  try {
    const googleRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${idToken}` }
    });

    if (googleRes.ok) {
      const userInfo: any = await googleRes.json();
      const email = (userInfo.email || '').toLowerCase().trim();
      if (email) {
        const role = await resolveUserRole(email);
        req.user = {
          uid: userInfo.sub || userInfo.id || email,
          email,
          role,
          name: userInfo.name || '',
          picture: userInfo.picture || '',
          decodedToken: {
            uid: userInfo.sub || userInfo.id || email,
            email,
            auth_time: Math.floor(Date.now() / 1000),
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 3600,
            firebase: { identities: {}, sign_in_provider: 'google.com' },
            iss: 'https://accounts.google.com',
            sub: userInfo.sub || userInfo.id || email
          } as DecodedIdToken
        };

        return next();
      }
    }
  } catch (gErr: any) {
    console.warn('[AuthMiddleware] Google OAuth token validation failed:', gErr?.message || gErr);
  }

  return res.status(401).json({
    success: false,
    error: 'Sesi autentikasi tidak valid atau telah kedaluwarsa. Silakan login kembali.'
  });
}

/**
 * Middleware: Enforces server-side role authorization.
 * Role is obtained strictly from trusted server sources (Firebase token claim or Google Sheets via service account),
 * never from request body, query parameters, or client storage.
 */
export function requireRole(...allowedRoles: Role[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: 'Autentikasi Firebase diperlukan (HTTP 401).'
      });
    }

    try {
      if (!req.user.role) {
        req.user.role = await resolveUserRole(req.user.email);
      }

      if (allowedRoles.length > 0 && !allowedRoles.includes(req.user.role)) {
        return res.status(403).json({
          success: false,
          error: 'Anda tidak memiliki akses untuk tindakan ini (HTTP 403 Forbidden).'
        });
      }

      next();
    } catch (err: any) {
      console.error('[AuthMiddleware] Role authorization error:', err);
      return res.status(500).json({
        success: false,
        error: 'Gagal memvalidasi otorisasi peran pengguna.'
      });
    }
  };
}
