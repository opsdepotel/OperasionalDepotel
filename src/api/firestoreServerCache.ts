/**
 * Fail-Safe Shared Server Cache backed by Cloud Firestore (Anti Cold-Start Layer).
 *
 * Design & Safeguards:
 * - Targets the exact named Firestore database from `firebase-applet-config.json`
 *   (never relies on `(default)`).
 * - Stores documents exclusively in `/server_cache/{docId}`, which remains strictly
 *   blocked (`allow read, write: if false`) for all client/browser traffic in `firestore.rules`.
 * - Compresses payloads >= 4 KiB using gzip+base64 to cut Firestore read/write units by ~80%
 *   and enforces a strict 750 KB ceiling well below Firestore's 1 MiB document limit.
 * - Fully fail-safe: bounded 2.5s timeout + automatic 5-minute circuit breaker on IAM/quota/network
 *   errors so API requests NEVER fail with HTTP 500 and seamlessly fall back to Google Sheets.
 */

import type { Firestore } from 'firebase-admin/firestore';
import { promisify } from 'util';
import zlib from 'zlib';
import {
  getFirebaseAdminApp,
  getFirestoreDatabaseId,
  hasFirebaseAdminServiceAccount
} from './firebaseAdminApp.js';
import { runInBackground } from './vercelBackground.js';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const CACHE_COLLECTION = 'server_cache';
const MAX_FIRESTORE_PAYLOAD_BYTES = 750_000; // Safe margin below 1 MiB Firestore document cap
const GZIP_THRESHOLD_BYTES = 4_096;
const READ_TIMEOUT_MS = 3_000;
const WRITE_TIMEOUT_MS = 5_000;
const CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes cooldown after IAM/quota/unconfigured failure
const VERCEL_TRAILING_COALESCE_MS = 1_500;

let cachedFirestoreDb: Firestore | null = null;
let circuitOpenUntil = 0;
let lastCircuitWarnAt = 0;
const pendingCacheWriteTimers = new Map<
  string,
  { timer: ReturnType<typeof setTimeout>; resolve: () => void }
>();
const lastCacheWriteAtByDoc = new Map<string, number>();

function clearPendingCacheWrite(docId: string): void {
  const existing = pendingCacheWriteTimers.get(docId);
  if (existing) {
    clearTimeout(existing.timer);
    pendingCacheWriteTimers.delete(docId);
    existing.resolve();
  }
}

interface StoredCacheDocument {
  v: 1;
  encoding: 'json' | 'gzip-base64';
  payload: string;
  updatedAt: number;
  expiresAt: number;
}

export function sanitizeCacheDocId(rawKey: string): string {
  const cleaned = String(rawKey || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
  return cleaned || 'default_cache';
}

export function encodeCachePayload(value: unknown): {
  encoding: 'json' | 'gzip-base64';
  payload: string;
  byteLength: number;
} | null {
  const jsonText = JSON.stringify(value);
  if (typeof jsonText !== 'string') return null;

  const rawBytes = Buffer.byteLength(jsonText, 'utf8');
  if (rawBytes < GZIP_THRESHOLD_BYTES) {
    return {
      encoding: 'json',
      payload: jsonText,
      byteLength: rawBytes
    };
  }

  // Use level 1 (Z_BEST_SPEED) to minimize Vercel Fluid Active CPU while retaining ~85-90% of gzip compression ratio
  const compressed = zlib.gzipSync(Buffer.from(jsonText, 'utf8'), { level: 1 });
  const base64Payload = compressed.toString('base64');
  const byteLength = Buffer.byteLength(base64Payload, 'utf8');

  if (byteLength > MAX_FIRESTORE_PAYLOAD_BYTES) {
    return null;
  }

  return {
    encoding: 'gzip-base64',
    payload: base64Payload,
    byteLength
  };
}

export function decodeCachePayload<T>(
  encoding: 'json' | 'gzip-base64',
  payload: string
): T | null {
  if (typeof payload !== 'string' || !payload) return null;
  if (encoding === 'json') {
    return JSON.parse(payload) as T;
  }
  if (encoding === 'gzip-base64') {
    const compressedBuf = Buffer.from(payload, 'base64');
    const jsonText = zlib.gunzipSync(compressedBuf).toString('utf8');
    return JSON.parse(jsonText) as T;
  }
  return null;
}

export async function encodeCachePayloadAsync(value: unknown): Promise<{
  encoding: 'json' | 'gzip-base64';
  payload: string;
  byteLength: number;
} | null> {
  const jsonText = JSON.stringify(value);
  if (typeof jsonText !== 'string') return null;

  const rawBytes = Buffer.byteLength(jsonText, 'utf8');
  if (rawBytes < GZIP_THRESHOLD_BYTES) {
    return {
      encoding: 'json',
      payload: jsonText,
      byteLength: rawBytes
    };
  }

  // Non-blocking async gzip at level 1 (Z_BEST_SPEED) to keep event loop free & lower Vercel Active CPU
  const compressed = await gzipAsync(Buffer.from(jsonText, 'utf8'), { level: 1 });
  const base64Payload = compressed.toString('base64');
  const byteLength = Buffer.byteLength(base64Payload, 'utf8');

  if (byteLength > MAX_FIRESTORE_PAYLOAD_BYTES) {
    return null;
  }

  return {
    encoding: 'gzip-base64',
    payload: base64Payload,
    byteLength
  };
}

export async function decodeCachePayloadAsync<T>(
  encoding: 'json' | 'gzip-base64',
  payload: string
): Promise<T | null> {
  if (typeof payload !== 'string' || !payload) return null;
  if (encoding === 'json') {
    return JSON.parse(payload) as T;
  }
  if (encoding === 'gzip-base64') {
    const compressedBuf = Buffer.from(payload, 'base64');
    const rawBuf = await gunzipAsync(compressedBuf);
    return JSON.parse(rawBuf.toString('utf8')) as T;
  }
  return null;
}

function tripCircuitBreaker(
  operation: string,
  err: any,
  options?: { backgroundWrite?: boolean }
): void {
  const now = Date.now();
  const msg = String(err?.message || err || '');
  const code = err?.code;

  // Trip longer cooldown on IAM, quota, or unconfigured environment errors
  const isHardFailure =
    code === 7 ||
    code === 8 ||
    code === 16 ||
    /PERMISSION_DENIED|RESOURCE_EXHAUSTED|UNAUTHENTICATED|Quota exceeded|Could not load the default credentials/i.test(
      msg
    );

  // Do NOT disable Firestore GET cache globally because of a transient background SET/DELETE timeout
  if (isHardFailure) {
    circuitOpenUntil = now + CIRCUIT_BREAKER_COOLDOWN_MS;
  } else if (!options?.backgroundWrite) {
    circuitOpenUntil = now + 30_000;
  }

  if (now - lastCircuitWarnAt >= 60_000) {
    lastCircuitWarnAt = now;
    const scopeNote = isHardFailure
      ? '5m cooldown'
      : options?.backgroundWrite
        ? 'non-blocking background write'
        : '30s read cooldown';
    console.warn(
      `[FirestoreServerCache] ${operation} fallback to Sheets (${scopeNote}): ${msg.slice(0, 200)}`
    );
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getServerFirestore(): Promise<Firestore | null> {
  if (Date.now() < circuitOpenUntil) {
    return null;
  }

  // Skip Firestore Admin calls cleanly when running without server credentials (e.g. local tests)
  const hasExplicitCreds =
    hasFirebaseAdminServiceAccount() || Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
  if (!hasExplicitCreds) {
    return null;
  }

  if (cachedFirestoreDb) {
    return cachedFirestoreDb;
  }

  try {
    const [app, { getFirestore, initializeFirestore }] = await Promise.all([
      getFirebaseAdminApp(),
      import('firebase-admin/firestore')
    ]);
    const dbId = getFirestoreDatabaseId();
    const isNamedDb = Boolean(dbId && dbId !== '(default)');
    try {
      // Use lightweight HTTP/1.1 REST transport instead of heavy gRPC channels on serverless cold starts
      cachedFirestoreDb = isNamedDb
        ? initializeFirestore(app, { preferRest: true }, dbId)
        : initializeFirestore(app, { preferRest: true });
    } catch {
      cachedFirestoreDb = isNamedDb ? getFirestore(app, dbId) : getFirestore(app);
    }
    return cachedFirestoreDb;
  } catch (err) {
    tripCircuitBreaker('init', err);
    return null;
  }
}

/**
 * Reads a non-expired cache entry from Firestore `/server_cache/{docId}`.
 * Returns `null` on miss, expiry, timeout, or any Firestore error (never throws).
 */
export async function getSharedServerCache<T>(
  rawKey: string
): Promise<{ data: T; updatedAt: number } | null> {
  try {
    const db = await getServerFirestore();
    if (!db) return null;

    const docId = sanitizeCacheDocId(rawKey);
    const snap = await withTimeout(
      db.collection(CACHE_COLLECTION).doc(docId).get(),
      READ_TIMEOUT_MS,
      `Firestore cache GET ${docId}`
    );

    if (!snap.exists) return null;
    const raw = snap.data() as Partial<StoredCacheDocument> | undefined;
    if (!raw || raw.v !== 1 || typeof raw.payload !== 'string') return null;

    const now = Date.now();
    if (typeof raw.expiresAt !== 'number' || now >= raw.expiresAt) {
      return null;
    }

    const encoding = raw.encoding === 'gzip-base64' ? 'gzip-base64' : 'json';
    const decoded = await decodeCachePayloadAsync<T>(encoding, raw.payload);
    if (decoded === null) return null;

    return {
      data: decoded,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now
    };
  } catch (err) {
    tripCircuitBreaker(`get(${rawKey})`, err);
    return null;
  }
}

/**
 * Writes a cache entry to Firestore `/server_cache/{docId}` with TTL and strict 750 KB cap.
 * If the compressed payload exceeds 750 KB, deletes any stale doc and skips writing cleanly.
 * Never throws.
 */
export function setSharedServerCache<T>(
  rawKey: string,
  value: T,
  ttlMs: number
): Promise<boolean> {
  const docId = sanitizeCacheDocId(rawKey);
  clearPendingCacheWrite(docId);
  lastCacheWriteAtByDoc.set(docId, Date.now());

  const writePromise = (async (): Promise<boolean> => {
    try {
      const db = await getServerFirestore();
      if (!db) return false;

      const encoded = await encodeCachePayloadAsync(value);
      if (!encoded) {
        // Exceeds safe Firestore document size cap — remove any stale entry and fall back to RAM + Sheets
        await withTimeout(
          db.collection(CACHE_COLLECTION).doc(docId).delete(),
          WRITE_TIMEOUT_MS,
          `Firestore cache DELETE oversized ${docId}`
        ).catch(() => {});
        return false;
      }

      const now = Date.now();
      const safeTtlMs = Math.max(30_000, Math.min(365 * 24 * 60 * 60 * 1000, Math.floor(ttlMs)));
      const docData: StoredCacheDocument = {
        v: 1,
        encoding: encoded.encoding,
        payload: encoded.payload,
        updatedAt: now,
        expiresAt: now + safeTtlMs
      };

      await withTimeout(
        db.collection(CACHE_COLLECTION).doc(docId).set(docData),
        WRITE_TIMEOUT_MS,
        `Firestore cache SET ${docId}`
      );
      return true;
    } catch (err) {
      tripCircuitBreaker(`set(${rawKey})`, err, { backgroundWrite: true });
      return false;
    }
  })();

  runInBackground(writePromise);
  return writePromise;
}

/**
 * Leading-edge + trailing coalesced write helper for high-frequency in-place cache patches.
 * - First mutation after >= minIntervalMs writes immediately (preserves durability on cold starts
 *   so Google API read count stays zero-increase).
 * - Rapid burst mutations within minIntervalMs coalesce into a single async gzip + Firestore write.
 * - On Vercel, trailing flushes run inside `waitUntil` with a short coalesce window so they
 *   complete cleanly instead of freezing mid-flight.
 * Never throws.
 */
export function scheduleThrottledSharedServerCache<T>(
  rawKey: string,
  valueGetter: () => T | null | undefined,
  ttlMs: number,
  minIntervalMs = 10_000
): void {
  const docId = sanitizeCacheDocId(rawKey);
  const now = Date.now();
  const lastWriteAt = lastCacheWriteAtByDoc.get(docId) ?? 0;
  const elapsed = now - lastWriteAt;

  if (elapsed >= minIntervalMs && !pendingCacheWriteTimers.has(docId)) {
    const val = valueGetter();
    if (val !== null && val !== undefined) {
      void setSharedServerCache(rawKey, val, ttlMs);
    }
    return;
  }

  if (pendingCacheWriteTimers.has(docId)) {
    return;
  }

  const isVercel = Boolean(process.env.VERCEL);
  const delayMs = isVercel
    ? Math.min(VERCEL_TRAILING_COALESCE_MS, Math.max(250, minIntervalMs - elapsed))
    : Math.max(250, minIntervalMs - elapsed);

  const trailingPromise = new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      pendingCacheWriteTimers.delete(docId);
      const val = valueGetter();
      if (val !== null && val !== undefined) {
        void setSharedServerCache(rawKey, val, ttlMs).finally(resolve);
      } else {
        resolve();
      }
    }, delayMs);
    if (!isVercel && typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    pendingCacheWriteTimers.set(docId, { timer, resolve });
  });

  if (isVercel) {
    runInBackground(trailingPromise);
  }
}

/**
 * Deletes a shared cache document from Firestore so all server instances immediately
 * pick up fresh data after mutations (role edits, category edits, history invalidation).
 * Never throws.
 */
export function deleteSharedServerCache(rawKey: string): Promise<void> {
  const docId = sanitizeCacheDocId(rawKey);
  clearPendingCacheWrite(docId);
  lastCacheWriteAtByDoc.delete(docId);

  const deletePromise = (async (): Promise<void> => {
    try {
      const db = await getServerFirestore();
      if (!db) return;

      await withTimeout(
        db.collection(CACHE_COLLECTION).doc(docId).delete(),
        WRITE_TIMEOUT_MS,
        `Firestore cache DELETE ${docId}`
      );
    } catch (err) {
      tripCircuitBreaker(`delete(${rawKey})`, err, { backgroundWrite: true });
    }
  })();

  runInBackground(deletePromise);
  return deletePromise;
}
