'use strict';

// Keep DISCE_CACHE_VER in js/sw-bootstrap.js in sync when bumping APP_CACHE.
const APP_CACHE = 'disce-app-abe340fb';
const STATIC_CACHE = 'disce-static-v1';
const DATA_CACHE = `${APP_CACHE}-data`;
const PACK_CACHE = 'disce-lang-packs';
const AUDIO_CACHE = 'disce-audio-v1';

const APP_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './privacy.html',
  './terms.html',
  './css/tokens.css',
  './css/layout.css',
  './css/workspace.css',
  './css/sheets.css',
  './css/modals.css',
  './js/bridge/index.js',
  './js/bridge/constants.js',
  './js/bridge/storage.js',
  './js/bridge/cloud.js',
  './js/bridge/packs.js',
  './js/bridge/lanes.js',
  './js/bridge/runner.js',
  './js/app/main.js',
  './js/app/state.js',
  './js/app/cloud-sync.js',
  './js/app/markdown.js',
  './js/app/highlighter.js',
  './js/app/editor.js',
  './js/app/router.js',
  './js/app/workspace.js',
  './js/app/scratchpad.js',
  './js/app/audio.js',
  './js/app/sheets.js',
  './js/app/profile.js',
  './js/sw-bootstrap.js',
  './compiler/worker_common.js',
  './compiler/js_worker.js',
  './compiler/cpp_worker.js',
  './compiler/py_worker.js',
  './compiler/java_worker.js',
];

const STATIC_ASSETS = [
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
];

function cacheFirst(event, request, cacheName) {
  return caches.open(cacheName).then((cache) =>
    cache.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((res) => {
          if (res && res.status === 200) {
            event.waitUntil(cache.put(request, res.clone()).catch(() => {}));
          }
          return res;
        })
        .catch(() => Response.error());
    })
  );
}

function precacheList(cacheName, urls, reloadCache) {
  return caches.open(cacheName).then((cache) =>
    Promise.allSettled(
      urls.map((u) => {
        if (!reloadCache) {
          return cache.match(u).then((hit) => {
            if (hit) return;
            return fetch(u).then((res) => {
              if (res && res.status === 200) return cache.put(u, res);
            });
          });
        }
        return fetch(new Request(u, { cache: 'reload' })).then((res) => {
          if (res && res.status === 200) return cache.put(u, res);
        });
      })
    )
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      precacheList(APP_CACHE, APP_ASSETS, true),
      precacheList(STATIC_CACHE, STATIC_ASSETS, false),
    ])
  );
});

self.addEventListener('activate', (event) => {
  const keep = new Set([APP_CACHE, STATIC_CACHE, DATA_CACHE, PACK_CACHE, AUDIO_CACHE]);
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => !keep.has(k))
          .map((k) => caches.delete(k))
      )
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
          return fetch(event.request).catch(() => Response.error());
        })
      )
    );
    return;
  }

  // Bypass SW cache lookup for Range requests so Safari/WebKit seeking/playback never breaks
  if (event.request.headers.has('range')) return;

  const isAudioCdn = url.startsWith('https://cdn.jsdelivr.net/gh/vanihbavk/DISCE@main/assets/audio/');
  if (isAudioCdn) {
    event.respondWith(cacheFirst(event, event.request, AUDIO_CACHE));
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
    event.respondWith(cacheFirst(event, event.request, AUDIO_CACHE));
    return;
  }

  // Immutable fonts & KaTeX: cache-first in STATIC_CACHE
  const isImmutable =
    pathname.includes('/assets/fonts/') ||
    pathname.includes('/vendor/katex/');
  if (isImmutable) {
    event.respondWith(cacheFirst(event, event.request, STATIC_CACHE));
    return;
  }

  // Runtime data & test suites: network-first (no-cache) with DATA_CACHE offline fallback
  // Ensures Level -1 and DSA updates appear immediately without requiring Ctrl+Shift+R.
  const isData =
    pathname.includes('/data/') ||
    pathname.includes('/compiler/tests/');
  if (isData) {
    const req = event.request.mode === 'navigate'
      ? event.request
      : new Request(event.request, { cache: 'no-cache' });
    event.respondWith(
      fetch(req)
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
