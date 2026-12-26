// Service worker registration, cache version housekeeping, and smart background content warming.

const DISCE_CACHE_VER = 'disce-app-0bd6f2d0';
const DISCE_DATA_CACHE = `${DISCE_CACHE_VER}-data`;

// Proactively purge any older app/data caches (keeps static fonts/KaTeX, language compiler packs & audio intact).
if (typeof caches !== 'undefined') {
  try {
    if (localStorage.getItem('disce_cache_ver') !== DISCE_CACHE_VER) {
      caches.keys().then((keys) => Promise.all(
        keys
          .filter((k) => k.startsWith('disce-app-') && k !== DISCE_CACHE_VER && k !== DISCE_DATA_CACHE)
          .map((k) => caches.delete(k))
      )).catch(() => {});
      localStorage.setItem('disce_cache_ver', DISCE_CACHE_VER);
    }
  } catch (_) {}
}

if ('serviceWorker' in navigator) {
  let lastSwCheck = Date.now();
  const hadController = Boolean(navigator.serviceWorker.controller);
  const swReloadKey = `disce_sw_refreshed_${DISCE_CACHE_VER}`;
  const triggerOneShotReload = () => {
    try {
      if (sessionStorage.getItem(swReloadKey) === '1') return;
      sessionStorage.setItem(swReloadKey, '1');
    } catch (_) { return; }
    try {
      window.__disceFlushSave?.();
    } catch (_) {}
    location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    triggerOneShotReload();
  });
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'DISCE_FORCE_REFRESH' && e.data.version === DISCE_CACHE_VER) {
      if (!hadController) return;
      triggerOneShotReload();
    }
  });
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
    reg.update().catch(() => {});
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - lastSwCheck > 15 * 60 * 1000) {
        lastSwCheck = Date.now();
        reg.update().catch(() => {});
      }
    });
  }).catch(() => {});
}

// Smart background content cache warmer: warms index files plus only the user's active
// languages/levels/topics instead of unconditionally fetching all 88 files (~10.4 MB) on boot.
(function () {
  const DATA_CACHE_NAME = DISCE_DATA_CACHE;
  const idle = (fn) => (typeof requestIdleCallback === 'function'
    ? requestIdleCallback(fn, { timeout: 3000 })
    : setTimeout(fn, 120));

  function readSavedPrefs() {
    try {
      const raw = localStorage.getItem('disce_state_v1');
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  async function warmContentCache() {
    if (typeof caches === 'undefined') return;
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn && (conn.saveData || /(^|-)2g$/i.test(conn.effectiveType || ''))) return;

    let cache;
    try {
      cache = await caches.open(DATA_CACHE_NAME);
    } catch (_) {
      return;
    }

    async function ensureCached(url, parseJson = false) {
      const req = new Request(url, { cache: 'no-cache' });
      try {
        const hit = await cache.match(req);
        if (hit) return parseJson ? hit.clone().json().catch(() => null) : null;
        const res = await fetch(req);
        if (res && res.ok) {
          const forCache = res.clone();
          cache.put(req, forCache).catch(() => {});
          return parseJson ? res.json().catch(() => null) : null;
        }
      } catch (_) {}
      return null;
    }

    // 1. Always warm sheets_index.json + levels.json first
    const [, idxData] = await Promise.all([
      ensureCached('./data/levels.json'),
      ensureCached('./data/sheets_index.json', true),
    ]);

    // 2. Determine only the user's active/touched levels, languages, and topics
    const saved = readSavedPrefs();
    const rawHash = (location.hash || '').replace(/^#/, '');
    const validLevels = new Set(['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7']);
    const targetLevels = new Set();

    const hashLvl = rawHash.match(/^\/?(l[0-7])(?:\/|$)/i);
    if (hashLvl) targetLevels.add(hashLvl[1].toLowerCase());
    if (saved.solved && typeof saved.solved === 'object') {
      for (const k of Object.keys(saved.solved)) {
        if (validLevels.has(k)) targetLevels.add(k);
      }
    }
    if (saved.buffers && typeof saved.buffers === 'object') {
      for (const k of Object.keys(saved.buffers)) {
        if (validLevels.has(k)) targetLevels.add(k);
      }
    }
    if (targetLevels.size === 0) targetLevels.add('l0');

    const bundleLangs = new Set(['cpp', 'java', 'js']);
    const activeBundleLangs = new Set();
    if (bundleLangs.has(saved.lang)) activeBundleLangs.add(saved.lang);
    if (bundleLangs.has(saved.miniLang)) activeBundleLangs.add(saved.miniLang);

    const urls = [];
    for (const l of targetLevels) {
      urls.push(`./data/${l}.json`);
      urls.push(`./compiler/tests/${l}.json`);
      for (const lang of activeBundleLangs) {
        urls.push(`./data/lang/${lang}/${l}.json`);
        urls.push(`./compiler/tests/lang/${lang}/${l}.json`);
      }
    }

    // Warm Level -1 topics relevant to the user's current route or selected languages
    if (idxData && Array.isArray(idxData.topics)) {
      const allBsLangs = ['c', 'cpp', 'java', 'py', 'js'];
      const selLangs = new Set(
        Array.isArray(saved.selectedLangs)
          ? saved.selectedLangs.map((v) => String(v || '').toLowerCase() === 'python' ? 'py' : String(v || '').toLowerCase())
          : allBsLangs
      );
      const hashTopicMatch = rawHash.match(/^\/?l-1\/([a-z0-9_-]+)/i);
      const hashTopicId = hashTopicMatch ? hashTopicMatch[1].toLowerCase() : null;
      const isNarrowedLangs = Array.isArray(saved.selectedLangs) && selLangs.size < allBsLangs.length;

      const topicIdsToWarm = [];
      if (hashTopicId) topicIdsToWarm.push(hashTopicId);

      for (const t of idxData.topics) {
        if (!t || !t.id || t.id === hashTopicId) continue;
        const sec = t.section || 'Foundations';
        if (sec === 'Object-Oriented Programming' && (selLangs.size === 0 || (selLangs.size === 1 && selLangs.has('c')))) continue;
        if (sec === 'Language Foundations' && selLangs.size === 0) continue;
        const tl = (t.lang || '').toLowerCase();
        const normTl = tl === 'python' ? 'py' : tl;
        if (normTl && !selLangs.has(normTl)) continue;

        if (isNarrowedLangs) {
          // User explicitly picked a subset of languages: warm their language-specific topics + first few core topics
          if (normTl || topicIdsToWarm.length < 4) topicIdsToWarm.push(t.id);
        } else if (topicIdsToWarm.length < 3) {
          // Default first-visit user: only warm the first few topics lightly
          topicIdsToWarm.push(t.id);
        }
      }

      for (const tid of topicIdsToWarm) {
        urls.push(`./data/sheets_by_topic/${encodeURIComponent(tid)}.json`);
      }
    }

    // 3. Filter to only URLs missing from Cache Storage
    const missing = [];
    for (const u of urls) {
      try {
        const hit = await cache.match(new Request(u));
        if (!hit) missing.push(u);
      } catch (_) {}
    }
    if (!missing.length) return;

    // 4. Gently fetch missing files 2 at a time, yielding between batches
    let idx = 0;
    async function nextBatch() {
      const slice = missing.slice(idx, idx + 2);
      idx += 2;
      if (!slice.length) return;
      await Promise.all(slice.map((u) => ensureCached(u)));
      if (idx < missing.length) {
        setTimeout(() => idle(() => { nextBatch(); }), 80);
      }
    }
    idle(() => { nextBatch(); });
  }

  const startWarm = () => setTimeout(() => idle(() => { warmContentCache().catch(() => {}); }), 1500);
  if (document.readyState === 'complete') startWarm();
  else window.addEventListener('load', startWarm, { once: true });
})();
