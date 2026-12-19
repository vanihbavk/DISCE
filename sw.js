const APP_CACHE = 'disce-app-e89aebff';
const PACK_CACHE = 'disce-lang-packs';

const ASSETS = [
  './',
  './index.html',
  './bridge.js',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './assets/fonts/fonts.css',
  './assets/fonts/SkinnyMono-Regular.woff2',
  './assets/fonts/SkinnyMono-Bold.woff2',
  './vendor/katex/katex.min.css',
  './vendor/katex/katex.min.js',
  './data/levels.json',
  './data/sheets.json',
  './compiler/worker.js',
  './compiler/js_worker.js',
  './compiler/cpp_worker.js',
  './compiler/py_worker.js',
  './compiler/java_worker.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) =>
      Promise.all(
        ASSETS.map((u) =>
          fetch(new Request(u, { cache: 'reload' })).then((res) => {
            if (res && res.ok) return cache.put(u, res);
          })
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== APP_CACHE && k !== PACK_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = event.request.url;
  const isPackCdn =
    url.startsWith('https://cdn.jsdelivr.net/pyodide/') ||
    url.startsWith('https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/') ||
    url.startsWith('https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/');

  if (isPackCdn) {
    event.respondWith(
      caches.open(PACK_CACHE).then((cache) =>
        cache.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((res) => {
            if (res && (res.ok || res.type === 'opaque')) {
              cache.put(event.request, res.clone());
            }
            return res;
          });
        })
      )
    );
    return;
  }

  let isSameOrigin = false;
  try {
    isSameOrigin = new URL(url).origin === self.location.origin;
  } catch (_) {}
  if (!isSameOrigin) return;

  event.respondWith(
    fetch(new Request(event.request, { cache: 'no-cache' }))
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(APP_CACHE).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.open(APP_CACHE).then((cache) => cache.match(event.request)))
  );
});
