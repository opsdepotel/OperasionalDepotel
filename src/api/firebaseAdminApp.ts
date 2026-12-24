import type { App } from 'firebase-admin/app';
import fs from 'fs';
import path from 'path';
import { parseServiceAccountCredentials } from '../lib/serverGoogleAuth.js';

let cachedAdminApp: App | null = null;
let cachedAppletConfig: { projectId?: string; firestoreDatabaseId?: string } | null = null;
let initializedWithCert = false;

function readAppletConfigFile(): { projectId?: string; firestoreDatabaseId?: string } {
  if (cachedAppletConfig) {
    return cachedAppletConfig;
  }

  const candidatePaths = [
    path.join(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(process.cwd(), 'firebase-applet-config.json')
  ];

  for (const configPath of candidatePaths) {
    try {
      if (fs.existsSync(configPath)) {
        const raw = fs.readFileSync(configPath, 'utf-8');
        const parsed = JSON.parse(raw);
        cachedAppletConfig = {
          projectId: typeof parsed?.projectId === 'string' ? parsed.projectId.trim() : undefined,
          firestoreDatabaseId:
            typeof parsed?.firestoreDatabaseId === 'string'
              ? parsed.firestoreDatabaseId.trim()
              : undefined
        };
        return cachedAppletConfig;
      }
    } catch (e) {
      console.warn('[FirebaseAdmin] Failed to read firebase-applet-config.json:', e);
    }
  }

  cachedAppletConfig = {};
  return cachedAppletConfig;
}

export function getFirestoreDatabaseId(): string {
  const fromEnv = String(
    process.env.FIRESTORE_DATABASE_ID || process.env.FIREBASE_DATABASE_ID || ''
  ).trim();
  if (fromEnv && fromEnv !== 'remixed-firestore-database-id') {
    return fromEnv;
  }

  const cfg = readAppletConfigFile();
  if (cfg.firestoreDatabaseId && cfg.firestoreDatabaseId !== 'remixed-firestore-database-id') {
    return cfg.firestoreDatabaseId;
  }

  return 'ai-studio-36ac6ea0-d4a7-4e72-a809-c97a4bf0e845';
}

export function hasFirebaseAdminServiceAccount(): boolean {
  if (initializedWithCert) return true;
  if (parseServiceAccountCredentials()) return true;
  const fbSaJson = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  return Boolean(fbSaJson && fbSaJson.trim().length > 10);
}

/**
 * Returns the singleton Firebase Admin App instance on the server.
 * Safely guarded with `getApps()` so `initializeApp()` is never called twice.
 */
export async function getFirebaseAdminApp(): Promise<App> {
  if (cachedAdminApp) {
    return cachedAdminApp;
  }

  const { initializeApp, getApps, cert } = await import('firebase-admin/app');

  const existingApps = getApps();
  if (existingApps.length > 0) {
    cachedAdminApp = existingApps[0];
    return cachedAdminApp;
  }

  const appletCfg = readAppletConfigFile();

  // 1. Resolve Project ID
  let projectId =
    String(process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || '').trim() ||
    (appletCfg.projectId && appletCfg.projectId !== 'remixed-project-id' ? appletCfg.projectId : '');

  if (!projectId) {
    projectId = 'gen-lang-client-0520605273';
  }

  // 2. Resolve Service Account Credentials if available
  let credentials = parseServiceAccountCredentials();
  if ((credentials as any)?.project_id) {
    projectId = (credentials as any).project_id;
  }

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
        if (parsed.project_id) {
          projectId = parsed.project_id;
        }
      }
    } catch (e) {
      console.warn('[FirebaseAdmin] Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:', e);
    }
  }

  try {
    if (credentials && credentials.client_email && credentials.private_key) {
      cachedAdminApp = initializeApp({
        credential: cert({
          projectId,
          clientEmail: credentials.client_email,
          privateKey: credentials.private_key
        }),
        projectId
      });
      initializedWithCert = true;
      console.log(
        `[FirebaseAdmin] Initialized with Service Account cert (${credentials.client_email}) for project: ${projectId}`
      );
    } else {
      cachedAdminApp = initializeApp({ projectId });
      console.log(
        `[FirebaseAdmin] Initialized with project ID: ${projectId} (Public cert token validation mode)`
      );
    }
  } catch (initErr) {
    console.error('[FirebaseAdmin] Initialization error:', initErr);
    const apps = getApps();
    if (apps.length > 0) {
      cachedAdminApp = apps[0];
    } else {
      throw initErr;
    }
  }

  return cachedAdminApp;
}
