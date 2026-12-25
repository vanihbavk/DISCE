'use strict';

// Keep DATA_CACHE_NAME in index.html's warmContentCache() in sync when bumping APP_CACHE.
const APP_CACHE = 'disce-app-v2026.12.25.12';
const DATA_CACHE = `${APP_CACHE}-data`;
const PACK_CACHE = 'disce-lang-packs';
const AUDIO_CACHE = 'disce-audio-v1';

const ASSETS = [
  './',
  './index.html',
  './bridge.js',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './privacy.html',
  './terms.html',
  './assets/fonts/fonts.css',
  './assets/fonts/SkinnyMono-Regular.woff2',
  './assets/fonts/SkinnyMono-Bold.woff2',
  './assets/fonts/SkinnyMono-Italic.woff2',
  './assets/fonts/SkinnyMono-BoldItalic.woff2',
  './vendor/katex/katex.min.css',
  './vendor/katex/katex.min.js',
  './vendor/katex/fonts/KaTeX_AMS-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Caligraphic-Bold.woff2',
  './vendor/katex/fonts/KaTeX_Caligraphic-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Fraktur-Bold.woff2',
  './vendor/katex/fonts/KaTeX_Fraktur-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Main-Bold.woff2',
  './vendor/katex/fonts/KaTeX_Main-BoldItalic.woff2',
  './vendor/katex/fonts/KaTeX_Main-Italic.woff2',
  './vendor/katex/fonts/KaTeX_Main-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Math-BoldItalic.woff2',
  './vendor/katex/fonts/KaTeX_Math-Italic.woff2',
  './vendor/katex/fonts/KaTeX_SansSerif-Bold.woff2',
  './vendor/katex/fonts/KaTeX_SansSerif-Italic.woff2',
  './vendor/katex/fonts/KaTeX_SansSerif-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Script-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Size1-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Size2-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Size3-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Size4-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Typewriter-Regular.woff2',
  './compiler/worker_common.js',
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
            if (!res || res.status !== 200) {
              throw new Error(`Precache failed for ${u}: ${res ? res.status : 'no response'}`);
            }
            return cache.put(u, res);
          })
        )
      )
    )
  );
  // One-time force activation for this final release so clients on v2026.12.25.5
  // refresh into the new shell (which removes the controllerchange auto-reload loop).
  // Remove skipWaiting() and clients.claim() on future bumps for fully silent updates.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== APP_CACHE && k !== DATA_CACHE && k !== PACK_CACHE && k !== AUDIO_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim()).then(() =>
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
        for (const client of clients) {
          client.postMessage({ type: 'DISCE_FORCE_REFRESH', version: APP_CACHE });
        }
      })
    )
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = event.request.url;
  const isPackCdn =
    url.startsWith('https://cdn.jsdelivr.net/pyodide/v314.0.8/') ||
    url.startsWith('https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/') ||
    url.startsWith('https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/');

  if (isPackCdn) {
    event.respondWith(
      caches.open(PACK_CACHE).then((cache) =>
        cache.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request);
        })
      )
    );
    return;
  }

  // Bypass SW cache lookup for Range requests so Safari/WebKit seeking/playback never breaks
  if (event.request.headers.has('range')) return;

  const isAudioCdn = url.startsWith('https://cdn.jsdelivr.net/gh/vanihbavk/DISCE@main/assets/audio/');
  if (isAudioCdn) {
    event.respondWith(
      caches.open(AUDIO_CACHE).then((cache) =>
        cache.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((res) => {
            if (res && res.status === 200) {
              event.waitUntil(cache.put(event.request, res.clone()).catch(() => {}));
            }
            return res;
          });
        })
      )
    );
    return;
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return;
  }
  if (parsed.origin !== self.location.origin) return;

  const pathname = parsed.pathname;

  // Never cache authenticated API calls
  if (pathname.startsWith('/api/')) return;

  // Local Focus Audio files: cache-first in AUDIO_CACHE (never bloat APP_CACHE)
  if (pathname.includes('/assets/audio/')) {
    event.respondWith(
      caches.open(AUDIO_CACHE).then((cache) =>
        cache.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((res) => {
            if (res && res.status === 200) {
              event.waitUntil(cache.put(event.request, res.clone()).catch(() => {}));
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // Immutable fonts & KaTeX: cache-first in APP_CACHE
  const isImmutable =
    (pathname.includes('/assets/fonts/') && pathname.endsWith('.woff2')) ||
    pathname.includes('/vendor/katex/');
  if (isImmutable) {
    event.respondWith(
      caches.open(APP_CACHE).then((cache) =>
        cache.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((res) => {
            if (res && res.status === 200) {
              event.waitUntil(cache.put(event.request, res.clone()).catch(() => {}));
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // Runtime data & test suites: network-first (no-cache) with DATA_CACHE offline fallback
  // Ensures Level -1 and DSA updates appear immediately without requiring Ctrl+Shift+R.
  const isData =
    pathname.includes('/data/') ||
    pathname.includes('/compiler/tests/');
  if (isData) {
    event.respondWith(
      fetch(new Request(event.request, { cache: 'no-cache' }))
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            event.waitUntil(
              caches.open(DATA_CACHE).then((cache) => cache.put(event.request, copy).catch(() => {}))
            );
          }
          return res;
        })
        .catch(() =>
          caches.open(DATA_CACHE).then((cache) =>
            cache.match(event.request).then((cached) => cached || Response.error())
          )
        )
    );
    return;
  }

  // App shell: network-first (no-cache) with APP_CACHE fallback
  event.respondWith(
    fetch(event.request.mode === 'navigate' ? event.request : new Request(event.request, { cache: 'no-cache' }))
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          event.waitUntil(
            caches.open(APP_CACHE).then((cache) => cache.put(event.request, copy).catch(() => {}))
          );
        }
        return res;
      })
      .catch(() =>
        caches.open(APP_CACHE).then((cache) =>
          cache.match(event.request).then((cached) => {
            if (cached) return cached;
            if (event.request.mode === 'navigate') {
              return cache.match('./').then((shell) => shell || Response.error());
            }
            return Response.error();
          })
        )
      )
  );
});
