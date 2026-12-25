const CACHE_NAME = 'dioms-depotel-v2';
const SHARE_FALLBACK_CACHE = 'dioms-share-fallback-v1';
const SHARE_FALLBACK_URL = '/__dioms_shared_receipt_latest__';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/DIOMS-icon192.png',
  '/DIOMS-icon512.png',
  '/DIOMS-1.png',
  '/DEPOTEL_rounded22.jpg'
];
const CORE_CACHE_PATHS = new Set(ASSETS_TO_CACHE);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE).catch((err) => {
        console.warn('Pre-caching assets warning:', err);
      });
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cache) => {
          if (cache !== CACHE_NAME && cache !== SHARE_FALLBACK_CACHE) {
            return caches.delete(cache);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

function openShareDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('DIOMS_SHARE_DB', 1);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      if (!database.objectStoreNames.contains('shared_receipts')) {
        database.createObjectStore('shared_receipts', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveRecordToIndexedDb(record) {
  let db = null;
  try {
    db = await openShareDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['shared_receipts'], 'readwrite');
      const store = tx.objectStore('shared_receipts');
      // Always clear previous shared receipts first so storage never accumulates on low-storage phones
      store.clear();
      const putReq = store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || putReq.error || new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      putReq.onerror = () => reject(putReq.error || new Error('IndexedDB put failed'));
    });
  } finally {
    if (db) {
      try { db.close(); } catch (_) {}
    }
  }
}

async function saveRecordToCacheFallback(record) {
  const cache = await caches.open(SHARE_FALLBACK_CACHE);
  const headers = new Headers({
    'Content-Type': record.mimeType || 'image/jpeg',
    'X-Share-Id': record.id,
    'X-Share-FileName': encodeURIComponent(record.fileName || 'shared_receipt.jpg'),
    'X-Share-Timestamp': String(record.timestamp || Date.now()),
  });
  await cache.put(SHARE_FALLBACK_URL, new Response(record.blob, { headers }));
}

async function notifyActiveClientsOfShare(recordId) {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel('dioms_shared_receipt_channel');
      bc.postMessage({ type: 'NEW_SHARED_RECEIPT', recordId });
      bc.close();
    }
  } catch (_) {}

  try {
    const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windowClients) {
      try {
        client.postMessage({ type: 'NEW_SHARED_RECEIPT', recordId });
      } catch (_) {}
    }
  } catch (_) {}
}

self.addEventListener('fetch', (event) => {
  // Handle PWA Web Share Target POST request
  if (event.request.method === 'POST' && event.request.url.includes('/finance-share-target')) {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          let file = null;

          // Search all formData fields for any non-empty file/blob object
          for (const [, value] of formData.entries()) {
            if (
              value &&
              typeof value === 'object' &&
              (value instanceof File || value instanceof Blob || typeof value.size === 'number')
            ) {
              if ((value.size || 0) > 0) {
                file = value;
                break;
              }
            }
          }

          if (!file || !file.size || file.size <= 0) {
            return Response.redirect('/?shared_receipt=err_empty', 303);
          }

          const rawName = (typeof file.name === 'string' && file.name.trim())
            ? file.name.trim()
            : `shared_receipt_${Date.now()}.jpg`;
          const isPdfName = rawName.toLowerCase().endsWith('.pdf');
          const mimeType = (typeof file.type === 'string' && file.type.trim())
            ? file.type.trim()
            : (isPdfName ? 'application/pdf' : 'image/jpeg');

          // Read into an independent Blob only for reasonably sized files to prevent Android content URI
          // revocation without exhausting RAM on low-memory devices.
          let cleanBlob = file;
          const MAX_MEMORY_COPY_BYTES = 12 * 1024 * 1024; // 12 MB
          if (file.size <= MAX_MEMORY_COPY_BYTES && typeof file.arrayBuffer === 'function') {
            try {
              const buffer = await file.arrayBuffer();
              cleanBlob = new Blob([buffer], { type: mimeType });
            } catch (bufErr) {
              console.warn('[SW] arrayBuffer copy skipped (low memory), using original file blob:', bufErr);
              cleanBlob = file;
            }
          }

          const record = {
            id: 'share_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
            blob: cleanBlob,
            fileName: rawName,
            mimeType,
            timestamp: Date.now(),
          };

          let saved = false;
          let isQuotaError = false;

          try {
            await saveRecordToIndexedDb(record);
            saved = true;
          } catch (idbErr) {
            const errName = String(idbErr?.name || '');
            const errMsg = String(idbErr?.message || idbErr || '');
            isQuotaError = /QuotaExceeded|NS_ERROR_DOM_QUOTA_REACHED|storage|disk|full/i.test(errName + ' ' + errMsg);
            console.warn('[SW] IndexedDB write failed on first attempt:', errName, errMsg);

            // Attempt storage relief: purge static cache to free origin quota on nearly-full phones, then retry once
            try {
              const keys = await caches.keys();
              await Promise.all(
                keys
                  .filter((k) => k !== SHARE_FALLBACK_CACHE)
                  .map((k) => caches.delete(k).catch(() => {}))
              );
            } catch (_) {}

            try {
              await saveRecordToIndexedDb(record);
              saved = true;
            } catch (retryErr) {
              console.warn('[SW] IndexedDB retry failed, attempting Cache API fallback:', retryErr);
              try {
                await saveRecordToCacheFallback(record);
                saved = true;
              } catch (cacheFallbackErr) {
                console.error('[SW] All share storage mechanisms failed:', cacheFallbackErr);
              }
            }
          }

          if (!saved) {
            return Response.redirect(
              isQuotaError ? '/?shared_receipt=err_quota' : '/?shared_receipt=err_storage',
              303
            );
          }

          await notifyActiveClientsOfShare(record.id);
          return Response.redirect(`/?shared_receipt=1&rid=${encodeURIComponent(record.id)}`, 303);
        } catch (err) {
          console.error('Service Worker Share Target handling error:', err);
          return Response.redirect('/?shared_receipt=err_storage', 303);
        }
      })()
    );
    return;
  }

  // Ignore non-GET requests or API calls
  if (event.request.method !== 'GET') return;
  if (event.request.url.includes('/api/')) return;
  if (event.request.url.includes('google.com') || event.request.url.includes('googleapis.com')) return;

  const reqUrl = new URL(event.request.url);
  const isCoreAsset = reqUrl.origin === self.location.origin && CORE_CACHE_PATHS.has(reqUrl.pathname);

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        // Cache ONLY lightweight core app shell assets (never unbounded hashed JS chunks)
        // so origin storage stays tiny (<1 MB) and never triggers QuotaExceededError on low-storage phones.
        if (isCoreAsset && networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache).catch(() => {});
          }).catch(() => {});
        }
        return networkResponse;
      })
      .catch(() => {
        return caches.match(event.request).then((cachedResponse) => {
          if (cachedResponse) {
            return cachedResponse;
          }
          if (event.request.mode === 'navigate') {
            return caches.match('/index.html');
          }
        });
      })
  );
});

// ==========================================
// Web Push Notifications Handling
// ==========================================

let lastPushTimestamp = 0;
let lastPushFingerprint = '';

self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (err) {
      data = {
        title: 'DIOMS Notifikasi Status UID',
        body: event.data.text() || 'Ada pembaruan status pengajuan Anda.',
      };
    }
  }

  const title = data.title || 'DIOMS Notifikasi Status UID';
  const body = data.body || 'Ada pembaruan status pengajuan Anda.';
  const tag = data.tag || (data.requestId ? `uid-${data.requestId}` : 'dioms-push-notification');
  const now = Date.now();

  // Deduplicate push in service worker if identical push received within 5 seconds
  const fingerprint = `${tag}:${title}:${body}`;
  if (lastPushFingerprint === fingerprint && now - lastPushTimestamp < 5000) {
    console.log('[SW] Duplicate push notification suppressed:', fingerprint);
    return;
  }
  lastPushFingerprint = fingerprint;
  lastPushTimestamp = now;

  const options = {
    body,
    icon: data.icon || '/DIOMS-icon192.png',
    badge: data.badge || '/DIOMS-icon192.png',
    image: data.image || undefined,
    vibrate: [200, 100, 200],
    data: {
      url: data.url || '/',
      requestId: data.requestId,
      timestamp: now,
      ...(data.extra || {}),
    },
    actions: [
      { action: 'open', title: 'Buka Aplikasi' },
      { action: 'close', title: 'Tutup' },
    ],
    tag,
    renotify: false,
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  if (event.action === 'close') return;

  const urlToOpen =
    event.notification.data && event.notification.data.url
      ? event.notification.data.url
      : '/';

  event.waitUntil(
    clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windowClients) => {
        for (const client of windowClients) {
          if (client.url.includes(self.location.origin) && 'focus' in client) {
            if ('navigate' in client && urlToOpen !== '/') {
              client.navigate(urlToOpen);
            }
            return client.focus();
          }
        }
        if (clients.openWindow) {
          return clients.openWindow(urlToOpen);
        }
      })
  );
});

