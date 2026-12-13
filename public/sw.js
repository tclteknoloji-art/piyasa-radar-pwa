/* Piyasa Radar PWA — Auto-Updating Service Worker */
const SW_VERSION = '__BUILD_ID__';
const STATIC_CACHE = `piyasa-radar-static-${SW_VERSION}`;
const RUNTIME_CACHE = `piyasa-radar-runtime-${SW_VERSION}`;
const MAX_RUNTIME_ENTRIES = 30;
const NAV_TIMEOUT_MS = 1800;

const PRECACHE_ASSETS = [
  '/index.html',
  '/styles.css',
  '/js/app.js',
  '/js/chart.js',
  '/js/formatters.js',
  '/js/cloud.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/favicon-32.png'
];

async function pruneCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const excess = keys.length - maxEntries;
  await Promise.all(keys.slice(0, excess).map((req) => cache.delete(req)));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) =>
        Promise.all(
          PRECACHE_ASSETS.map(async (url) => {
            const res = await fetch(new Request(url, { cache: 'reload' }));
            if (res && res.ok) {
              await cache.put(url, res);
            }
          })
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key.startsWith('piyasa-radar-') &&
                key !== STATIC_CACHE &&
                key !== RUNTIME_CACHE
            )
            .map((oldKey) => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache WebSocket upgrades, version checks, or healthz
  if (url.pathname === '/ws' || url.pathname === '/api/version' || url.pathname === '/healthz') {
    return;
  }

  // Network-first for live market APIs with bounded runtime cache & clean 503 JSON offline fallback
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            event.waitUntil(
              caches
                .open(RUNTIME_CACHE)
                .then((cache) => cache.put(request, copy))
                .then(() => pruneCache(RUNTIME_CACHE, MAX_RUNTIME_ENTRIES))
            );
          }
          return response;
        })
        .catch(() =>
          caches.match(request).then(
            (cached) =>
              cached ||
              new Response(JSON.stringify({ offline: true, error: 'Çevrimdışı' }), {
                status: 503,
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
              })
          )
        )
    );
    return;
  }

  // Network-first HTML navigation with 1.8s timeout fallback to cached /index.html
  if (request.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html')) {
    const networkFetch = fetch(request).then((response) => {
      if (response && response.ok) {
        const copy = response.clone();
        event.waitUntil(
          caches.open(STATIC_CACHE).then((cache) => cache.put('/index.html', copy))
        );
      }
      return response;
    });

    event.waitUntil(networkFetch.catch(() => {}));

    event.respondWith(
      caches.match('/index.html').then((cached) => {
        if (!cached) {
          return networkFetch.catch(
            () =>
              new Response('Çevrimdışı — lütfen bağlantınızı kontrol edin.', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8' }
              })
          );
        }

        return new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              resolve(cached);
            }
          }, NAV_TIMEOUT_MS);

          networkFetch
            .then((res) => {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(res && res.ok ? res : cached);
              }
            })
            .catch(() => {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(cached);
              }
            });
        });
      })
    );
    return;
  }

  // Stale-while-revalidate for CSS, JS, icons, and manifest (waitUntil keeps SW alive)
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            event.waitUntil(
              caches.open(STATIC_CACHE).then((cache) => cache.put(request, copy))
            );
          }
          return response;
        })
        .catch(() => cached);

      if (cached) {
        event.waitUntil(networkFetch);
        return cached;
      }
      return networkFetch;
    })
  );
});
