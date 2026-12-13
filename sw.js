const CACHE_NAME = 'workout-app-v4';
const MEDIA_CACHE = 'workout-media-v1';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './sync.js',
  './app.js',
  './manifest.json',
  './icon.svg'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(APP_SHELL);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys
          .filter(function (k) { return k !== CACHE_NAME && k !== MEDIA_CACHE; })
          .map(function (k) { return caches.delete(k); })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', function (event) {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Cache-first for static default exercise images
  if (url.origin === 'https://raw.githubusercontent.com' && url.pathname.indexOf('/yuhonas/free-exercise-db/') === 0) {
    event.respondWith(
      caches.open(MEDIA_CACHE).then(function (cache) {
        return cache.match(req).then(function (cached) {
          if (cached) return cached;
          return fetch(req).then(function (res) {
            if (res && res.status === 200) {
              cache.put(req, res.clone());
            }
            return res;
          });
        });
      })
    );
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Stale-while-revalidate for app shell (never return HTML fallback for CSS/JS)
  event.respondWith(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.match(req).then(function (cached) {
        const networkFetch = fetch(req)
          .then(function (res) {
            if (res && res.status === 200) {
              const ct = (res.headers.get('content-type') || '').toLowerCase();
              const isAsset = /\.(css|js|svg|json)$/i.test(url.pathname);
              if (!isAsset || ct.indexOf('text/html') === -1) {
                cache.put(req, res.clone());
              }
            }
            return res;
          })
          .catch(function () {
            if (cached) return cached;
            if (req.mode === 'navigate') return caches.match('./index.html');
            return new Response('', { status: 504, statusText: 'Offline' });
          });
        return cached || networkFetch;
      });
    })
  );
});
