import type { Auth, DecodedIdToken } from 'firebase-admin/auth';
import { Request, Response, NextFunction } from 'express';
import { Role } from '../types.js';
import { getServerAccessToken } from '../lib/serverGoogleAuth.js';
import { readServerConfig } from './expressApp.js';
import { verifySessionToken } from './sessionToken.js';
import { getFirebaseAdminApp } from './firebaseAdminApp.js';
import {
  deleteSharedServerCache,
  getSharedServerCache,
  setSharedServerCache
} from './firestoreServerCache.js';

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

  const [adminApp, { getAuth }] = await Promise.all([
    getFirebaseAdminApp(),
    import('firebase-admin/auth')
  ]);

  adminAuth = getAuth(adminApp);
  return adminAuth;
}

// 3-Tier Permanent Role Cache: L1 RAM -> L2 Firestore Shared Cache (anti cold-start) -> L3 Google Sheets
// Stays permanently cached until invalidated automatically by Users writes or manually by Administrator Refresh.
interface CachedRole {
  role: Role;
  cachedAt: number;
}
interface SharedRoleSnapshot {
  roles: Record<string, Role>;
}
const roleCache = new Map<string, CachedRole>();
const ROLE_CACHE_TTL_MS = 365 * 24 * 60 * 60 * 1000; // Permanent in RAM until Users update / Admin refresh
const ROLE_SHARED_CACHE_TTL_MS = 365 * 24 * 60 * 60 * 1000; // Permanent in shared Firestore across cold starts
const ROLE_SHARED_PERSIST_MIN_INTERVAL_MS = 5 * 60 * 1000; // Throttle redundant writes from rapid login bursts
let roleTableCachedAt = 0;
let lastRoleSharedPersistAt = 0;
let lastRoleSpreadsheetId = '';
let inFlightRoleFetch: Promise<void> | null = null;

function getRoleSharedCacheKey(spreadsheetId?: string): string {
  const sid = (spreadsheetId || readServerConfig().spreadsheetId || 'default').trim();
  return `users_roles_${sid}`;
}

function hydrateRoleCacheFromRecord(roles: Record<string, Role>, cachedAt: number): number {
  roleCache.clear();
  let count = 0;
  for (const [rawEmail, rawRole] of Object.entries(roles || {})) {
    const cleanEmail = String(rawEmail || '').trim().toLowerCase();
    if (!cleanEmail) continue;
    roleCache.set(cleanEmail, { role: parseRoleValue(String(rawRole || '')), cachedAt });
    count++;
  }
  if (count > 0) {
    roleTableCachedAt = cachedAt;
  }
  return count;
}

function buildRoleRecordFromCache(): Record<string, Role> {
  const roles: Record<string, Role> = {};
  for (const [email, entry] of roleCache.entries()) {
    roles[email] = entry.role;
  }
  return roles;
}

export function invalidateServerRoleCache(email?: string) {
  roleTableCachedAt = 0;
  lastRoleSharedPersistAt = 0;
  if (email) {
    roleCache.delete(email.toLowerCase().trim());
  } else {
    roleCache.clear();
  }
  // Invalidate shared Firestore cache across all serverless instances immediately
  const key = getRoleSharedCacheKey(lastRoleSpreadsheetId || undefined);
  void deleteSharedServerCache(key);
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
 * eliminating duplicate Users!A1:N reads after /api/auth/login or /api/auth/verify-session,
 * and warms the shared Firestore role cache (email -> role ONLY; never passwords/tokens).
 */
export function seedServerRoleCacheFromUsersRows(
  rows: any[][],
  cachedAt = Date.now(),
  options?: { forcePersistShared?: boolean; spreadsheetId?: string }
): void {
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

  const sid = (options?.spreadsheetId || readServerConfig().spreadsheetId || '').trim();
  if (sid) lastRoleSpreadsheetId = sid;

  const shouldPersist =
    roleCache.size > 0 &&
    (Boolean(options?.forcePersistShared) ||
      cachedAt - lastRoleSharedPersistAt >= ROLE_SHARED_PERSIST_MIN_INTERVAL_MS);

  if (shouldPersist) {
    lastRoleSharedPersistAt = cachedAt;
    const snapshot: SharedRoleSnapshot = { roles: buildRoleRecordFromCache() };
    void setSharedServerCache(getRoleSharedCacheKey(sid), snapshot, ROLE_SHARED_CACHE_TTL_MS);
  }
}

async function refreshAllRolesFromSheets(): Promise<void> {
  if (inFlightRoleFetch) {
    return inFlightRoleFetch;
  }

  inFlightRoleFetch = (async () => {
    try {
      const serverConfig = readServerConfig();
      const spreadsheetId = serverConfig.spreadsheetId;
      lastRoleSpreadsheetId = spreadsheetId;
      const cacheKey = getRoleSharedCacheKey(spreadsheetId);

      // L2: Check shared Firestore cache first (eliminates Google Sheets Users!A1:N on serverless cold starts)
      const shared = await getSharedServerCache<SharedRoleSnapshot>(cacheKey);
      if (shared?.data?.roles && Object.keys(shared.data.roles).length > 0) {
        const hydrated = hydrateRoleCacheFromRecord(shared.data.roles, Date.now());
        if (hydrated > 0) {
          lastRoleSharedPersistAt = shared.updatedAt || Date.now();
          return;
        }
      }

      // L3: Fallback to Google Sheets Users!A1:N and warm shared Firestore cache
      const tokenRes = await getServerAccessToken();
      if (!tokenRes.token) return;

      const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Users!A1:N`;
      const res = await fetch(url, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${tokenRes.token}` }
      });

      if (res.ok) {
        const data = await res.json();
        const rows = (data.values as any[][]) || [];
        if (rows.length > 1) {
          seedServerRoleCacheFromUsersRows(rows, Date.now(), {
            forcePersistShared: true,
            spreadsheetId
          });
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
 * Looks up the user's role strictly from trusted Users data:
 * 1. L1 in-memory cache (5 min TTL)
 * 2. L2 shared Firestore server cache (10 min TTL, anti cold-start across instances)
 * 3. L3 Google Sheets Users!A1:N via server credentials (deduplicated)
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

  // 2 & 3. Refresh from shared Firestore cache or deduplicated Google Sheets call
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
