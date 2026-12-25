/**
 * IndexedDB + Cache API fallback storage utility for PWA Web Share Target receipts.
 * Designed for resilience on low-storage / low-RAM Android phones.
 */

const DB_NAME = 'DIOMS_SHARE_DB';
const STORE_NAME = 'shared_receipts';
const DB_VERSION = 1;
const SHARE_FALLBACK_CACHE = 'dioms-share-fallback-v1';
const SHARE_FALLBACK_URL = '/__dioms_shared_receipt_latest__';

export interface SharedReceiptRecord {
  id: string;
  blob: Blob;
  fileName: string;
  mimeType: string;
  timestamp: number;
  fallbackNotice?: string;
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      reject(new Error('IndexedDB tidak didukung oleh browser ini.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getFallbackCachedReceipt(): Promise<SharedReceiptRecord | null> {
  if (typeof window === 'undefined' || !('caches' in window)) return null;
  try {
    const cache = await window.caches.open(SHARE_FALLBACK_CACHE);
    const response = await cache.match(SHARE_FALLBACK_URL);
    if (!response) return null;

    const blob = await response.blob();
    if (!blob || blob.size === 0) return null;

    const id = response.headers.get('X-Share-Id') || `cache_share_${Date.now()}`;
    const rawFileName = response.headers.get('X-Share-FileName');
    let fileName = 'shared_receipt.jpg';
    if (rawFileName) {
      try {
        fileName = decodeURIComponent(rawFileName);
      } catch {
        fileName = rawFileName;
      }
    }
    const mimeType = response.headers.get('Content-Type') || blob.type || 'image/jpeg';
    const tsRaw = Number(response.headers.get('X-Share-Timestamp') || 0);

    return {
      id,
      blob,
      fileName,
      mimeType,
      timestamp: Number.isFinite(tsRaw) && tsRaw > 0 ? tsRaw : Date.now(),
    };
  } catch (err) {
    console.warn('Gagal membaca fallback shared receipt dari Cache API:', err);
    return null;
  }
}

async function clearFallbackCachedReceipt(): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  try {
    const cache = await window.caches.open(SHARE_FALLBACK_CACHE);
    await cache.delete(SHARE_FALLBACK_URL);
  } catch {
    // Ignore Cache API cleanup errors
  }
}

export async function getLatestSharedReceipt(): Promise<SharedReceiptRecord | null> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDB();
    const records = await new Promise<SharedReceiptRecord[]>((resolve, reject) => {
      const transaction = db!.transaction([STORE_NAME], 'readonly');
      const store = transaction.objectStore(STORE_NAME);
      const req = store.getAll();

      req.onsuccess = () => resolve((req.result as SharedReceiptRecord[]) || []);
      req.onerror = () => reject(req.error);
    });

    const validRecords = records.filter(
      (r) => r && r.blob && typeof r.blob.size === 'number' && r.blob.size > 0
    );
    if (validRecords.length > 0) {
      validRecords.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      return validRecords[0];
    }
  } catch (err) {
    console.error('Gagal mengambil data shared receipt dari IndexedDB:', err);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  // Fallback to Cache API bucket used when IndexedDB fails under low-storage pressure
  return getFallbackCachedReceipt();
}

export async function deleteSharedReceipt(id: string): Promise<void> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = db!.transaction([STORE_NAME], 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const req = store.delete(id);

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || req.error);
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.error(`Gagal menghapus shared receipt ${id}:`, err);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  await clearFallbackCachedReceipt();
}

export async function clearAllSharedReceipts(): Promise<void> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const transaction = db!.transaction([STORE_NAME], 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const req = store.clear();

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || req.error);
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.error('Gagal mengosongkan IndexedDB shared receipts:', err);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  await clearFallbackCachedReceipt();
}
