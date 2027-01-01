import { OAuth2Client, JWT } from 'google-auth-library';
import dotenv from 'dotenv';

if (!process.env.VERCEL) {
  dotenv.config({ override: true });
}

let cachedAuthClient: any = null;
let cachedTokenInfo: { token: string; expiresAt: number } | null = null;

let cachedOAuthClient: any = null;
let cachedOAuthTokenInfo: { token: string; expiresAt: number; verifiedEmail?: string | null } | null = null;
let lastOAuthError: string | null = null;

async function fetchDriveAccountEmail(accessToken: string): Promise<string | null> {
  try {
    const driveRes = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(5000)
    });
    if (driveRes.ok) {
      const driveData = await driveRes.json();
      const email = String(driveData?.user?.emailAddress || '').trim().toLowerCase();
      if (email) return email;
    }
  } catch {
    // Non-blocking
  }
  return null;
}

function cleanEnvVal(val?: string): string {
  if (!val) return '';
  let cleaned = val.trim();
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

/**
 * Returns Server-Side OAuth2 Client configured with a Refresh Token.
 * Refresh tokens do NOT expire every 60 minutes and automatically issue fresh Access Tokens.
 */
export function getServerOAuthClient() {
  const refreshToken = cleanEnvVal(process.env.GOOGLE_REFRESH_TOKEN || process.env.GOOGLE_OAUTH_REFRESH_TOKEN);
  const clientId = cleanEnvVal(process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID);
  const clientSecret = cleanEnvVal(process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET);

  if (refreshToken && clientId && clientSecret) {
    if (!cachedOAuthClient) {
      const oauth2Client = new OAuth2Client(
        clientId,
        clientSecret,
        'https://developers.google.com/oauthplayground'
      );

      oauth2Client.setCredentials({
        refresh_token: refreshToken
      });

      cachedOAuthClient = oauth2Client;
    }
    return cachedOAuthClient;
  }

  return null;
}

/**
 * Safely parses Service Account credentials from either Option 1 (GOOGLE_SERVICE_ACCOUNT_JSON)
 * or Option 2 (GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY).
 * Handles raw JSON, escaped quotes, Base64 strings, and literal '\n' characters from Vercel env.
 */
function formatPrivateKey(rawKey?: string): string {
  if (!rawKey) return '';
  let key = rawKey.trim();
  while ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  return key.replace(/\\\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r/g, '');
}

let cachedParsedCredentials: { client_email?: string; private_key?: string } | null = null;

export function parseServiceAccountCredentials(): { client_email?: string; private_key?: string } | null {
  if (cachedParsedCredentials) {
    return cachedParsedCredentials;
  }

  const serviceAccountJson = cleanEnvVal(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  if (serviceAccountJson) {
    try {
      let rawJson = serviceAccountJson;
      if (!rawJson.startsWith('{') && !rawJson.startsWith('"')) {
        // Might be base64 encoded in Vercel environment variables
        try {
          rawJson = Buffer.from(rawJson, 'base64').toString('utf-8');
        } catch {}
      }
      if (rawJson.startsWith('"') && rawJson.endsWith('"')) {
        try {
          rawJson = JSON.parse(rawJson);
        } catch {}
      }
      const credentials = typeof rawJson === 'string' 
        ? JSON.parse(rawJson) 
        : rawJson;
      
      const pKey = formatPrivateKey(credentials.private_key);

      if (credentials.client_email && pKey) {
        cachedParsedCredentials = {
          client_email: cleanEnvVal(credentials.client_email),
          private_key: pKey
        };
        return cachedParsedCredentials;
      }
    } catch (err) {
      console.error('Failed to parse GOOGLE_SERVICE_ACCOUNT_JSON:', err);
    }
  }

  const clientEmail = cleanEnvVal(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL);
  const privateKey = formatPrivateKey(process.env.GOOGLE_PRIVATE_KEY);

  if (clientEmail && privateKey) {
    cachedParsedCredentials = {
      client_email: clientEmail,
      private_key: privateKey
    };
    return cachedParsedCredentials;
  }

  return null;
}

/**
 * Returns Google Auth Client using Service Account credentials.
 * Supports:
 * 1. GOOGLE_SERVICE_ACCOUNT_JSON (full JSON content / stringified)
 * 2. GOOGLE_SERVICE_ACCOUNT_EMAIL & GOOGLE_PRIVATE_KEY
 */
export function getServiceAccountAuth() {
  if (cachedAuthClient) {
    return cachedAuthClient;
  }

  const scopes = [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/drive.file'
  ];

  const credentials = parseServiceAccountCredentials();
  if (credentials && credentials.client_email && credentials.private_key) {
    const auth = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes
    });
    cachedAuthClient = auth;
    return auth;
  }

  return null;
}

/**
 * Returns the active Google Auth client for backend operations.
 * Priority:
 * 1. Server OAuth2 Client (with Refresh Token)
 * 2. Service Account JWT Client
 */
export async function getServerGoogleAuth(): Promise<{ auth: any; type: 'oauth' | 'service_account' } | null> {
  const tokenResult = await getServerAccessToken();
  if (!tokenResult.token) {
    return null;
  }

  const oauth2Client = new OAuth2Client();
  oauth2Client.setCredentials({ access_token: tokenResult.token });

  return {
    auth: oauth2Client,
    type: tokenResult.type === 'service_account' ? 'service_account' : 'oauth'
  };
}

let oauthFailureCooldownUntil = 0;
const OAUTH_PERMANENT_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes circuit breaker for permanent invalid_grant/invalid_client
const OAUTH_TRANSIENT_COOLDOWN_MS = 30 * 1000; // 30 seconds for transient network/5xx errors

/**
 * Gets a fresh access token using either Server OAuth Refresh Token or Service Account.
 */
export async function getServerAccessToken(options?: {
  forceRefresh?: boolean;
  includeVerifiedEmail?: boolean;
}): Promise<{
  token: string | null;
  type: 'oauth' | 'service_account' | 'none';
  expiresAt?: number;
  verifiedEmail?: string | null;
  oauthError?: string | null;
  error?: string;
}> {
  const now = Date.now();
  const forceRefresh = Boolean(options?.forceRefresh);
  const includeVerifiedEmail = Boolean(options?.includeVerifiedEmail);

  if (forceRefresh) {
    cachedOAuthClient = null;
    cachedOAuthTokenInfo = null;
    cachedTokenInfo = null;
    oauthFailureCooldownUntil = 0;
    lastOAuthError = null;
  }

  // 1. Primary: Try OAuth Refresh Token Auto-Renew (unless circuit breaker is active)
  if (now >= oauthFailureCooldownUntil) {
    const oauthClient = getServerOAuthClient();
    if (oauthClient) {
      if (!forceRefresh && cachedOAuthTokenInfo && cachedOAuthTokenInfo.expiresAt > now + 120000) {
        if (includeVerifiedEmail && !cachedOAuthTokenInfo.verifiedEmail) {
          cachedOAuthTokenInfo.verifiedEmail = await fetchDriveAccountEmail(cachedOAuthTokenInfo.token);
        }
        return {
          token: cachedOAuthTokenInfo.token,
          type: 'oauth',
          expiresAt: cachedOAuthTokenInfo.expiresAt,
          verifiedEmail: cachedOAuthTokenInfo.verifiedEmail ?? null,
          oauthError: null
        };
      }

      try {
        const res = await oauthClient.getAccessToken();
        const token = typeof res === 'string' ? res : res?.token;
        if (token) {
          oauthFailureCooldownUntil = 0;
          lastOAuthError = null;
          const expiresAt = now + 3500 * 1000;
          const verifiedEmail = includeVerifiedEmail ? await fetchDriveAccountEmail(token) : null;
          cachedOAuthTokenInfo = {
            token,
            expiresAt,
            verifiedEmail
          };
          return { token, type: 'oauth', expiresAt, verifiedEmail, oauthError: null };
        }
      } catch (error: any) {
        const errCode = String(error?.response?.data?.error || '').toLowerCase();
        const errMsg = error?.response?.data?.error_description || error?.message || String(error);
        const isPermanent =
          errCode.includes('invalid_grant') ||
          errCode.includes('invalid_client') ||
          errCode.includes('unauthorized_client') ||
          errMsg.toLowerCase().includes('invalid_grant') ||
          errMsg.toLowerCase().includes('invalid_client');
        const cooldownMs = isPermanent ? OAUTH_PERMANENT_COOLDOWN_MS : OAUTH_TRANSIENT_COOLDOWN_MS;
        lastOAuthError = errCode ? `${errCode}: ${errMsg}` : errMsg;
        console.warn(
          `Google OAuth Refresh Token fetch failed (cooldown ${Math.round(cooldownMs / 1000)}s -> Service Account):`,
          lastOAuthError
        );
        cachedOAuthClient = null;
        cachedOAuthTokenInfo = null;
        oauthFailureCooldownUntil = now + cooldownMs;
      }
    }
  }

  // 2. Secondary: Try Service Account
  const saToken = await getServiceAccountAccessToken(forceRefresh);
  if (saToken) {
    const saEmail = parseServiceAccountCredentials()?.client_email || null;
    return {
      token: saToken,
      type: 'service_account',
      expiresAt: cachedTokenInfo?.expiresAt,
      verifiedEmail: saEmail,
      oauthError: lastOAuthError
    };
  }

  return {
    token: null,
    type: 'none',
    oauthError: lastOAuthError,
    error: 'GOOGLE_REFRESH_TOKEN tidak valid atau telah kedaluwarsa (invalid_grant). Pastikan OAuth Client ID, Client Secret, dan Refresh Token yang dimasukkan dari Google OAuth Playground sudah cocok.'
  };
}

/**
 * Gets a fresh access token using the Service Account credentials.
 */
export async function getServiceAccountAccessToken(forceRefresh = false): Promise<string | null> {
  const auth = getServiceAccountAuth();
  if (!auth) return null;

  const now = Date.now();
  if (forceRefresh) {
    cachedTokenInfo = null;
  }
  // Return cached token if valid for at least 2 more minutes
  if (cachedTokenInfo && cachedTokenInfo.expiresAt > now + 120000) {
    return cachedTokenInfo.token;
  }

  try {
    const res = await auth.getAccessToken();
    const token = typeof res === 'string' ? res : res?.token;
    if (token) {
      // Tokens are generally valid for 3600 seconds (1 hour)
      cachedTokenInfo = {
        token,
        expiresAt: now + 3500 * 1000
      };
      return token;
    }
  } catch (error) {
    console.error('Error fetching Service Account access token:', error);
  }
  return null;
}

/**
 * Returns overall Google auth status (Server OAuth + Service Account).
 */
export function getGoogleAuthStatus() {
  const oauthClient = getServerOAuthClient();
  const saStatus = getServiceAccountStatus();

  const isOAuthConfigured = Boolean(oauthClient);
  const isServiceAccountConfigured = saStatus.isConfigured;

  return {
    isConfigured: isOAuthConfigured || isServiceAccountConfigured,
    authMode: isOAuthConfigured ? 'oauth' : (isServiceAccountConfigured ? 'service_account' : 'none'),
    isOAuthConfigured,
    isServiceAccountConfigured,
    serviceAccountEmail: saStatus.serviceAccountEmail
  };
}

/**
 * Returns service account status and connected email (without private key).
 */
export function getServiceAccountStatus() {
  const auth = getServiceAccountAuth();
  const credentials = parseServiceAccountCredentials();

  return {
    isConfigured: Boolean(auth),
    serviceAccountEmail: credentials?.client_email || null
  };
}

