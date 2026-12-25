'use strict';

(() => {
  const STATE_KEY = 'disce_state_v1';
  // Stored separately from the service worker's APP_CACHE so app-shell updates never evict large compiler packs.
  const PACK_CACHE = 'disce-lang-packs';
  const SESSION_KEY = 'disce_session_v1';
  const FRESH_FLAG_KEY = 'disce_v2_fresh';
  const QUESTION_TEST_TIMEOUT_MS = 6000;
  const FREESTYLE_TIMEOUT_MS = 2000;
  const FREESTYLE_NATIVE_TIMEOUT_MS = 15000;
  const PY_COMPILE_TIMEOUT_MS = 60000;
  const CPP_COMPILE_TIMEOUT_MS = 90000;
  const JAVA_COMPILE_TIMEOUT_MS = 90000;

  // lanes.cpp serves both C and C++ (clang-wasm toggles -std=c23 vs -std=c++23 via `isC`).
  let nextReqId = 1;
  const lanes = {
    js: { url: './compiler/js_worker.js', worker: null, pending: new Map(), ready: false },
    cpp: { url: './compiler/cpp_worker.js', worker: null, pending: new Map(), ready: false },
    python: { module: true, url: './compiler/py_worker.js', worker: null, pending: new Map(), ready: false },
    java: { url: './compiler/java_worker.js', worker: null, pending: new Map(), ready: false },
  };

  const LANG_PACKS = {
    java: {
      id: 'java',
      name: 'Java 25',
      sizeLabel: '~8 MB',
      estBytes: 8200000,
      urls: [
        'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/worker-java.js',
        'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/compiler.wasm',
        'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/runtime-classlib-teavm.bin',
        'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/compile-classlib-teavm.bin',
        'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/compiler.wasm-deobfuscator.wasm',
        'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/compiler.wasm-runtime.js',
      ],
    },
    python: {
      id: 'python',
      name: 'Python 3.14',
      sizeLabel: '~12 MB',
      estBytes: 12500000,
      urls: [
        'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs',
        'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.asm.mjs',
        'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.asm.wasm',
        'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/python_stdlib.zip',
        'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide-lock.json',
      ],
    },
    cpp: {
      id: 'cpp',
      name: 'C++23 / C23',
      sizeLabel: '~28 MB',
      estBytes: 29000000,
      urls: [
        'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/dist/clang-wasm.global.js',
        'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/bin/memfs.wasm.gz',
        'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/bin/clang.wasm.gz',
        'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/bin/lld.wasm.gz',
        'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/bin/sysroot.tar.gz',
      ],
    },
  };

  const levelDataCache = new Map();
  const langBundleCache = new Map();

  // ---- Storage helpers ----
  function readJsonStorage(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function writeJsonStorage(key, value) {
    try {
      if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {}
  }

  // ---- Language packs & worker lanes ----
  async function isPackInstalled(packId) {
    const pack = LANG_PACKS[packId];
    if (!pack || typeof caches === 'undefined') return false;
    try {
      const cache = await caches.open(PACK_CACHE);
      const matches = await Promise.all(pack.urls.map((u) => cache.match(u)));
      return matches.every(Boolean);
    } catch (_) {
      return false;
    }
  }

  function laneFor(lang) {
    if (lang === 'python') return lanes.python;
    if (lang === 'js') return lanes.js;
    if (lang === 'cpp' || lang === 'c') return lanes.cpp;
    if (lang === 'java') return lanes.java;
    return lanes.cpp;
  }

  function compileTimeoutFor(lang) {
    if (lang === 'python') return PY_COMPILE_TIMEOUT_MS;
    if (lang === 'cpp' || lang === 'c') return CPP_COMPILE_TIMEOUT_MS;
    if (lang === 'java') return JAVA_COMPILE_TIMEOUT_MS;
    return CPP_COMPILE_TIMEOUT_MS;
  }

  function clearWarmupStateFor(packId) {
    const match = (key) => {
      if (packId === 'cpp' || packId === 'c') return key.startsWith('c:') || key.startsWith('cpp:');
      return key === packId;
    };
    for (const key of Array.from(warmedKeys)) {
      if (match(key)) warmedKeys.delete(key);
    }
    for (const key of Array.from(warmupPromises.keys())) {
      if (match(key)) warmupPromises.delete(key);
    }
  }

  const warmedKeys = new Set();
  const warmupPromises = new Map();
  let sessionWarmupPromise = null;

  window.axiomIsLangReady = (lang) => laneFor(lang).ready;
  window.axiomIsPackInstalled = isPackInstalled;

  window.axiomWarmupCompiler = async (lang, freestyle = false) => {
    if (lang === 'js') {
      const lane = lanes.js;
      if (!lane.worker) {
        try {
          spawnLane(lane);
        } catch (_) {
          return { warmed: false };
        }
      }
      lane.ready = true;
      warmedKeys.add('js');
      return { warmed: true };
    }

    if (lang !== 'c' && lang !== 'cpp' && lang !== 'python' && lang !== 'java') {
      return { warmed: false };
    }

    const isCppFamily = lang === 'c' || lang === 'cpp';
    const key = isCppFamily ? `${lang}:${freestyle ? 'O0' : 'O2'}` : lang;
    const packId = isCppFamily ? 'cpp' : lang;
    const targetLane = laneFor(lang);

    if (warmedKeys.has(key) && targetLane.ready) return { warmed: true };
    if (warmupPromises.has(key)) return warmupPromises.get(key);

    const p = (async () => {
      try {
        if (!(await isPackInstalled(packId))) return { warmed: false };
        if (warmupPromises.get(key) !== p) return { warmed: false };
        if (isCppFamily) {
          await callLane('cpp', 'warmup', { isC: lang === 'c', freestyle: Boolean(freestyle) }, CPP_COMPILE_TIMEOUT_MS);
        } else if (lang === 'python') {
          await callLane('python', 'warmup', {}, PY_COMPILE_TIMEOUT_MS);
        } else if (lang === 'java') {
          await callLane('java', 'warmup', {}, JAVA_COMPILE_TIMEOUT_MS);
        }
        if (warmupPromises.get(key) !== p) return { warmed: false };
        warmedKeys.add(key);
        return { warmed: true };
      } catch (_) {
        warmedKeys.delete(key);
        return { warmed: false };
      } finally {
        if (warmupPromises.get(key) === p) warmupPromises.delete(key);
      }
    })();
    warmupPromises.set(key, p);
    return p;
  };

  window.axiomWarmupInstalledRuntimes = (preferredLang) => {
    if (sessionWarmupPromise) return sessionWarmupPromise;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitWhileBusy = async () => {
      let waits = 0;
      while ((activeEvalLang || activeFreestyleLang) && waits < 60) {
        waits++;
        await sleep(250);
      }
      return !(activeEvalLang || activeFreestyleLang);
    };

    sessionWarmupPromise = (async () => {
      const validLangs = new Set(['js', 'c', 'cpp', 'python', 'java']);
      const order = [];
      if (preferredLang && validLangs.has(preferredLang)) {
        order.push(preferredLang);
      }
      for (const l of ['js', 'c', 'python', 'java']) {
        if (!order.includes(l)) order.push(l);
      }

      const warmed = [];
      for (const lang of order) {
        if (!(await waitWhileBusy())) continue;
        if (lang !== 'js') {
          const packId = (lang === 'c' || lang === 'cpp') ? 'cpp' : lang;
          if (!(await isPackInstalled(packId))) continue;
          if (!(await waitWhileBusy())) continue;
        }
        const res = await window.axiomWarmupCompiler(lang, false);
        if (res && res.warmed) warmed.push(lang);
        await sleep(250);
      }
      return { warmed };
    })();
    return sessionWarmupPromise;
  };

  function destroyLane(lane) {
    if (lane.worker) {
      lane.worker.onmessage = null;
      lane.worker.onerror = null;
      try { lane.worker.terminate(); } catch (_) {}
      lane.worker = null;
    }
    lane.ready = false;
    if (lane === lanes.cpp) clearWarmupStateFor('cpp');
    else if (lane === lanes.python) clearWarmupStateFor('python');
    else if (lane === lanes.java) clearWarmupStateFor('java');
    else if (lane === lanes.js) clearWarmupStateFor('js');
  }

  function abortLane(lane, reason = 'ABORTED') {
    for (const entry of lane.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    lane.pending.clear();
    destroyLane(lane);
  }

  let activeEvalGen = 0;
  let activeEvalLang = null;
  let activeFreestyleGen = 0;
  let activeFreestyleLang = null;

  window.axiomAbortEval = (lang) => {
    if (lang && activeEvalLang && laneFor(lang) !== laneFor(activeEvalLang)) return;
    activeEvalGen++;
    if (activeEvalLang) {
      abortLane(laneFor(activeEvalLang));
      activeEvalLang = null;
    }
  };

  window.axiomAbortFreestyle = (lang) => {
    if (lang && activeFreestyleLang && laneFor(lang) !== laneFor(activeFreestyleLang)) return;
    activeFreestyleGen++;
    if (activeFreestyleLang) {
      abortLane(laneFor(activeFreestyleLang));
      activeFreestyleLang = null;
    }
  };

  function spawnLane(lane) {
    destroyLane(lane);
    const w = lane.module ? new Worker(lane.url, { type: 'module' }) : new Worker(lane.url);
    lane.worker = w;
    w.onmessage = (ev) => {
      if (lane.worker !== w) return;
      const msg = ev.data;
      if (!msg) return;
      if ((msg.type === 'term_stream' || msg.type === 'term_need_input') && msg.id) {
        const entry = lane.pending.get(msg.id);
        if (entry && typeof entry.onEvent === 'function') entry.onEvent(msg);
        return;
      }
      if (!msg.id) return;
      const entry = lane.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      lane.pending.delete(msg.id);
      if (msg.ok) {
        lane.ready = true;
        entry.resolve(msg.res);
      } else {
        entry.reject(new Error(msg.error || 'Worker error'));
      }
    };
    w.onerror = (err) => {
      if (lane.worker !== w) return;
      const message = (err && err.message) || 'Worker crashed';
      for (const entry of lane.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(message));
      }
      lane.pending.clear();
      destroyLane(lane);
    };
  }

  function callLane(lang, type, payload, timeoutMs) {
    const lane = laneFor(lang);
    if (!lane.worker) spawnLane(lane);
    const id = nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!lane.pending.delete(id)) return;
        if (
          type === 'warmup' &&
          (lane.pending.size > 0 ||
            (activeEvalLang && laneFor(activeEvalLang) === lane) ||
            (activeFreestyleLang && laneFor(activeFreestyleLang) === lane))
        ) {
          reject(new Error('TIMEOUT'));
          return;
        }
        for (const sibling of lane.pending.values()) {
          clearTimeout(sibling.timer);
          sibling.reject(new Error('ABORTED'));
        }
        lane.pending.clear();
        destroyLane(lane);
        reject(new Error('TIMEOUT'));
      }, timeoutMs);
      lane.pending.set(id, { resolve, reject, timer });
      try {
        lane.worker.postMessage({ id, type, ...payload });
      } catch (e) {
        clearTimeout(timer);
        lane.pending.delete(id);
        reject(e);
      }
    });
  }

  // ---- One-time fresh slate migration (clears legacy Google/guest data) ----
  try {
    if (localStorage.getItem(FRESH_FLAG_KEY) !== '1') {
      const legacyLocal = [
        'disce_gdrive_auth_v1',
        'disce_gdrive_profile_v1',
        'disce_cloud_auth',
        'disce_cloud_profile',
        'disce_state_v1',
        'disce_state',
        'axiom_state_v1',
      ];
      legacyLocal.forEach((k) => { try { localStorage.removeItem(k); } catch (_) {} });
      const legacySession = [
        'disce_gdrive_nonce_v1',
        'disce_gdrive_hash_v1',
        'disce_gdrive_just_auth_v1',
        'disce_gate_entered',
      ];
      legacySession.forEach((k) => { try { sessionStorage.removeItem(k); } catch (_) {} });
      localStorage.setItem(FRESH_FLAG_KEY, '1');
    }
  } catch (_) {}

  // ---- Local persistence ----
  window.axiomLoadState = async () => readJsonStorage(STATE_KEY);

  window.axiomSaveState = async (jsonStr) => {
    try {
      localStorage.setItem(STATE_KEY, jsonStr);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : 'Storage quota exceeded' };
    }
  };

  window.axiomClearLocalState = () => {
    try { localStorage.removeItem(STATE_KEY); } catch (_) {}
  };

  // ---- Cloudflare D1 Auth & Sync API (/api/*) ----
  function readSessionAuth() {
    const parsed = readJsonStorage(SESSION_KEY);
    if (!parsed || !parsed.token || !parsed.username) return null;
    return parsed;
  }

  function writeSessionAuth(obj) {
    writeJsonStorage(SESSION_KEY, obj || null);
  }

  function clearExpiredSession(sentToken) {
    const cur = readSessionAuth();
    if (!cur || cur.token === sentToken) {
      writeSessionAuth(null);
      try { window.dispatchEvent(new CustomEvent('disce-auth-expired')); } catch (_) {}
    }
  }

  const API_TIMEOUT_MS = 15000;

  async function apiFetch(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    let sentToken = null;
    if (opts.auth) {
      const sess = readSessionAuth();
      if (!sess) throw new Error('Not signed in');
      sentToken = sess.token;
      headers.Authorization = `Bearer ${sentToken}`;
    }
    if (opts.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, opts.timeoutMs || API_TIMEOUT_MS) : null;
    let res;
    try {
      res = await fetch(path, {
        method: opts.method || 'GET',
        headers,
        body: opts.body,
        cache: 'no-store',
        keepalive: Boolean(opts.keepalive),
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('Request timed out');
      }
      throw err;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
    let data = null;
    try { data = await res.json(); } catch (_) {}
    if (res.status === 401 && opts.auth) {
      clearExpiredSession(sentToken);
      throw new Error((data && data.error) || 'Session expired');
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data || {};
  }

  window.axiomCloudStatus = async () => {
    const sess = readSessionAuth();
    if (!sess) {
      return { configured: true, signedIn: false, username: '', lastSyncMs: 0 };
    }
    try {
      const data = await apiFetch('/api/auth/me', { auth: true });
      const updated = {
        token: sess.token,
        username: (data.user && data.user.username) || sess.username,
        lastSyncMs: data.lastSyncMs || sess.lastSyncMs || 0,
      };
      writeSessionAuth(updated);
      return {
        configured: true,
        signedIn: true,
        username: updated.username,
        lastSyncMs: updated.lastSyncMs,
      };
    } catch (err) {
      // Only sign out on explicit 401 (handled by apiFetch). If offline, keep cached session.
      const stillThere = readSessionAuth();
      if (!stillThere) {
        return { configured: true, signedIn: false, username: '', lastSyncMs: 0 };
      }
      return {
        configured: true,
        signedIn: true,
        username: stillThere.username,
        lastSyncMs: stillThere.lastSyncMs || 0,
        offline: true,
      };
    }
  };

  let lastPushedJson = null;

  window.axiomCloudRegister = async (username, password) => {
    const data = await apiFetch('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    lastPushedJson = null;
    writeSessionAuth({
      token: data.token,
      username: data.user.username,
      lastSyncMs: data.lastSyncMs || Date.now(),
    });
    return data;
  };

  window.axiomCloudLogin = async (username, password) => {
    const data = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    lastPushedJson = null;
    writeSessionAuth({
      token: data.token,
      username: data.user.username,
      lastSyncMs: data.lastSyncMs || 0,
    });
    return data;
  };

  window.axiomCloudRecover = async (username, recoveryCode, newPassword) => {
    const data = await apiFetch('/api/auth/recover', {
      method: 'POST',
      body: JSON.stringify({ username, recoveryCode, newPassword }),
    });
    lastPushedJson = null;
    writeSessionAuth({
      token: data.token,
      username: data.user.username,
      lastSyncMs: data.lastSyncMs || 0,
    });
    return data;
  };

  window.axiomCloudSignOut = async () => {
    const sess = readSessionAuth();
    lastPushedJson = null;
    writeSessionAuth(null);
    if (sess && sess.token) {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${sess.token}` },
          cache: 'no-store',
        });
      } catch (_) {}
    }
    return { ok: true };
  };

  async function gzipToBase64(text) {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  async function base64ToUngzip(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text();
  }

  window.axiomCloudPullWithMeta = async () => {
    const sess = readSessionAuth();
    if (!sess) return { data: null, updatedAt: 0 };
    const data = await apiFetch('/api/progress', { auth: true });
    const updatedAt = Number(data.updatedAt || 0);
    const cur = readSessionAuth();
    if (cur && cur.token === sess.token && updatedAt) {
      cur.lastSyncMs = updatedAt;
      writeSessionAuth(cur);
    }
    if (!data.gz) return { data: null, updatedAt };
    try {
      const jsonText = await base64ToUngzip(data.gz);
      lastPushedJson = jsonText;
      return { data: JSON.parse(jsonText), updatedAt };
    } catch (_) {
      return { data: null, updatedAt };
    }
  };

  window.axiomCloudPull = async () => {
    const res = await window.axiomCloudPullWithMeta();
    return res.data;
  };

  window.axiomCloudResetCache = () => {
    lastPushedJson = null;
  };

  window.axiomCloudPush = async (jsonStr, opts = {}) => {
    const sess = readSessionAuth();
    if (!sess) return { ok: false, error: 'Not signed in' };
    const hasExpected = opts && typeof opts.expectedUpdatedAt === 'number' && Number.isFinite(opts.expectedUpdatedAt);
    if (!opts.force && jsonStr === lastPushedJson) {
      return { ok: true, lastSyncMs: sess.lastSyncMs || Date.now(), skipped: true };
    }
    const gz = await gzipToBase64(jsonStr);
    const payload = hasExpected
      ? { gz, expectedUpdatedAt: Math.trunc(opts.expectedUpdatedAt) }
      : { gz };
    const bodyStr = JSON.stringify(payload);
    const useKeepalive = Boolean(opts && opts.keepalive) && bodyStr.length <= 60000;
    try {
      const data = await apiFetch('/api/progress', {
        method: 'PUT',
        auth: true,
        body: bodyStr,
        keepalive: useKeepalive,
      });
      const cur = readSessionAuth();
      if (cur && cur.token === sess.token) {
        lastPushedJson = jsonStr;
        cur.lastSyncMs = data.lastSyncMs || Date.now();
        writeSessionAuth(cur);
        return { ok: true, lastSyncMs: cur.lastSyncMs };
      }
      return { ok: false, error: 'Session changed during upload' };
    } catch (err) {
      if (err && err.status === 409) {
        const d = err.data || {};
        const updatedAt = Number(d.updatedAt || 0);
        let remote = null;
        if (typeof d.gz === 'string' && d.gz) {
          try {
            const remoteText = await base64ToUngzip(d.gz);
            lastPushedJson = remoteText;
            remote = JSON.parse(remoteText);
          } catch (_) {
            lastPushedJson = null;
          }
        } else {
          lastPushedJson = null;
        }
        const cur = readSessionAuth();
        if (cur && cur.token === sess.token && updatedAt) {
          cur.lastSyncMs = updatedAt;
          writeSessionAuth(cur);
        }
        return { ok: false, conflict: true, remote, updatedAt };
      }
      throw err;
    }
  };

  let guestPinged = false;
  function getOrCreateGuestId() {
    const KEY = 'disce_guest_id';
    try {
      const existing = localStorage.getItem(KEY) || '';
      if (/^[0-9a-f]{16,64}$/i.test(existing)) return existing.toLowerCase();
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const id = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(KEY, id);
      return id;
    } catch (_) {
      return '';
    }
  }

  window.axiomGuestPing = () => {
    if (guestPinged) return;
    const isLocal = (location.hostname === 'localhost' || location.hostname === '127.0.0.1') && !new URLSearchParams(location.search).has('auth');
    if (isLocal) return;
    const guestId = getOrCreateGuestId();
    if (!guestId) return;
    guestPinged = true;
    fetch('/api/guest/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId }),
      cache: 'no-store',
      keepalive: true,
    }).catch(() => {});
  };

  // ---- Level & language pack data ----
  window.axiomLoadLevel = async (levelId) => {
    if (levelDataCache.has(levelId)) return levelDataCache.get(levelId);
    const res = await fetch(`./data/${encodeURIComponent(levelId)}.json`);
    if (!res.ok) throw new Error(`Failed to load level ${levelId} (${res.status})`);
    const data = await res.json();
    levelDataCache.set(levelId, data);
    return data;
  };

  window.axiomLoadLangBundle = async (lang, levelId) => {
    const key = `${lang}:${levelId}`;
    if (langBundleCache.has(key)) return langBundleCache.get(key);
    const res = await fetch(`./data/lang/${encodeURIComponent(lang)}/${encodeURIComponent(levelId)}.json`);
    if (!res.ok) throw new Error(`Failed to load ${lang} bundle for ${levelId} (${res.status})`);
    const data = await res.json();
    const map = new Map();
    for (const item of data) map.set(item.id, item);
    langBundleCache.set(key, map);
    return map;
  };

  window.axiomGetLangPacks = async () => {
    const out = [];
    for (const pack of Object.values(LANG_PACKS)) {
      const installed = await isPackInstalled(pack.id);
      out.push({ id: pack.id, name: pack.name, sizeLabel: pack.sizeLabel, installed });
    }
    return out;
  };

  function stripEncodingHeaders(sourceHeaders) {
    // Response body bytes from fetch() are already decompressed by the browser.
    // Storing original content-encoding/content-length headers causes decoding failures on cache replay.
    const headers = new Headers(sourceHeaders);
    headers.delete('content-encoding');
    headers.delete('content-length');
    return headers;
  }

  const packDownloadControllers = new Map();

  window.axiomIsPackDownloading = (langId) => packDownloadControllers.has(langId);

  window.axiomDownloadLangPack = async (langId, onProgress) => {
    const pack = LANG_PACKS[langId];
    if (!pack) throw new Error(`Unknown language pack: ${langId}`);
    if (typeof caches === 'undefined') throw new Error('Cache API unavailable in this browser.');
    if (packDownloadControllers.has(langId)) {
      throw new Error(`${pack.name} download already in progress.`);
    }
    const ctrl = new AbortController();
    packDownloadControllers.set(langId, ctrl);
    const cache = await caches.open(PACK_CACHE);
    const writtenUrls = [];
    let received = 0;
    const totalEst = pack.estBytes;

    try {
      for (let idx = 0; idx < pack.urls.length; idx++) {
        const url = pack.urls[idx];
        const file = url.split('/').pop();
        const res = await fetch(url, { mode: 'cors', signal: ctrl.signal });
        if (res.status !== 200) throw new Error(`Failed to fetch ${file} (${res.status})`);
        const headers = stripEncodingHeaders(res.headers);
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks = [];
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              received += value.byteLength;
              if (onProgress) {
                const pct = Math.min(99, Math.round((received / Math.max(totalEst, received)) * 100));
                onProgress({ pct, receivedBytes: received, estTotalBytes: Math.max(totalEst, received), file });
              }
            }
          }
          const blob = new Blob(chunks, { type: headers.get('content-type') || 'application/octet-stream' });
          await cache.put(url, new Response(blob, { status: res.status, statusText: res.statusText, headers }));
          writtenUrls.push(url);
        } else {
          const buf = await res.arrayBuffer();
          received += buf.byteLength;
          await cache.put(url, new Response(buf, { status: res.status, statusText: res.statusText, headers }));
          writtenUrls.push(url);
          if (onProgress) {
            const pct = Math.min(99, Math.round(((idx + 1) / pack.urls.length) * 100));
            onProgress({ pct, receivedBytes: received, estTotalBytes: totalEst, file });
          }
        }
        if (ctrl.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
      }
      if (onProgress) onProgress({ pct: 100, receivedBytes: received, estTotalBytes: received, file: 'Done' });
      return { ok: true };
    } catch (err) {
      if (writtenUrls.length > 0) {
        await Promise.all(writtenUrls.map((u) => cache.delete(u).catch(() => {})));
      }
      throw err;
    } finally {
      if (packDownloadControllers.get(langId) === ctrl) {
        packDownloadControllers.delete(langId);
      }
    }
  };

  window.axiomRemoveLangPack = async (langId) => {
    const pack = LANG_PACKS[langId];
    if (!pack) return { ok: false };
    const ctrl = packDownloadControllers.get(langId);
    if (ctrl) {
      packDownloadControllers.delete(langId);
      try { ctrl.abort(); } catch (_) {}
    }
    const lane = laneFor(langId);
    abortLane(lane);
    clearWarmupStateFor(langId);
    if (typeof caches !== 'undefined') {
      const cache = await caches.open(PACK_CACHE);
      await Promise.all(pack.urls.map((u) => cache.delete(u)));
    }
    return { ok: true };
  };

  window.axiomSetFullscreen = async (on) => {
    try {
      if (on) {
        if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
          await document.documentElement.requestFullscreen();
        }
      } else {
        if (document.fullscreenElement && document.exitFullscreen) {
          await document.exitFullscreen();
        }
      }
    } catch (_) {}
  };

  // ---- Evaluation & freestyle execution ----
  window.axiomEvaluate = async (levelId, qid, lang, src) => {
    const isC = lang === 'c';
    const execLang = isC ? 'cpp' : lang;
    if (activeEvalLang) window.axiomAbortEval();
    if (activeFreestyleLang && laneFor(activeFreestyleLang) === laneFor(execLang)) {
      window.axiomAbortFreestyle(execLang);
    }
    const myGen = ++activeEvalGen;
    activeEvalLang = execLang;
    const compileTimeout = compileTimeoutFor(execLang);
    try {
      const comp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, isC }, compileTimeout);
      if (myGen !== activeEvalGen) return { aborted: true };
      if (!comp.compiled) {
        return {
          compiled: false,
          all_passed: false,
          compiler_log: comp.compiler_log,
          passed_count: 0,
          total_count: comp.testCount || 0,
        };
      }

      let passedCount = 0;
      let waCount = 0;
      let reCount = 0;
      let tleCount = 0;
      let firstFailure = null;
      const total = comp.testCount;
      for (let i = 0; i < total; ++i) {
        if (myGen !== activeEvalGen) return { aborted: true };
        try {
          const r = await callLane(execLang, 'runQuestionTest', { levelId, qid, idx: i }, QUESTION_TEST_TIMEOUT_MS);
          if (myGen !== activeEvalGen) return { aborted: true };
          if (r && r.passed) {
            ++passedCount;
          } else {
            const st = (r && r.status) || 'WA';
            if (st === 'TLE') ++tleCount;
            else if (st === 'RE') ++reCount;
            else ++waCount;
            if (!firstFailure) {
              firstFailure = {
                idx: i,
                status: st,
                is_sample: Boolean(r && r.is_sample),
                stderr_str: (r && r.stderr_str) || '',
                ...(r && r.is_sample ? { stdin: r.stdin, expected: r.expected, actual: r.actual } : {}),
              };
            }
          }
        } catch (e) {
          if (myGen !== activeEvalGen || (e && e.message === 'ABORTED')) return { aborted: true };
          if (e && e.message === 'TIMEOUT') {
            ++tleCount;
            if (!firstFailure) {
              firstFailure = {
                idx: i,
                status: 'TLE',
                // Test index 0 is always the public sample case across all level datasets.
                is_sample: i === 0,
                stderr_str: `Time limit exceeded (${QUESTION_TEST_TIMEOUT_MS} ms).`,
              };
            }
            if (tleCount >= 2 && i + 1 < total) {
              tleCount += total - (i + 1);
              break;
            }
            if (i + 1 < total) {
              try {
                const recomp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, isC }, compileTimeout);
                if (myGen !== activeEvalGen) return { aborted: true };
                if (!recomp || !recomp.compiled) {
                  reCount += total - (i + 1);
                  break;
                }
              } catch (re) {
                if (myGen !== activeEvalGen || (re && re.message === 'ABORTED')) return { aborted: true };
                reCount += total - (i + 1);
                break;
              }
            }
          } else {
            ++reCount;
            if (!firstFailure) {
              firstFailure = {
                idx: i,
                status: 'RE',
                is_sample: i === 0,
                stderr_str: e && e.message ? e.message : 'Execution error',
              };
            }
            if (!laneFor(execLang).worker && i + 1 < total) {
              try {
                const recomp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, isC }, compileTimeout);
                if (myGen !== activeEvalGen) return { aborted: true };
                if (!recomp || !recomp.compiled) {
                  reCount += total - (i + 1);
                  break;
                }
              } catch (re) {
                if (myGen !== activeEvalGen || (re && re.message === 'ABORTED')) return { aborted: true };
                reCount += total - (i + 1);
                break;
              }
            }
          }
        }
      }

      return {
        compiled: true,
        all_passed: total > 0 && passedCount === total,
        compiler_log: comp.compiler_log || '',
        passed_count: passedCount,
        total_count: total,
        wa_count: waCount,
        re_count: reCount,
        tle_count: tleCount,
        first_failure: firstFailure,
      };
    } catch (e) {
      if (myGen !== activeEvalGen || (e && e.message === 'ABORTED')) return { aborted: true };
      throw e;
    } finally {
      if (myGen === activeEvalGen) activeEvalLang = null;
    }
  };

  window.axiomRunCustom = async (levelId, qid, lang, src, customStdin = '') => {
    const isC = lang === 'c';
    const execLang = isC ? 'cpp' : lang;
    if (activeEvalLang) window.axiomAbortEval();
    if (activeFreestyleLang && laneFor(activeFreestyleLang) === laneFor(execLang)) {
      window.axiomAbortFreestyle(execLang);
    }
    const myGen = ++activeEvalGen;
    activeEvalLang = execLang;
    const compileTimeout = compileTimeoutFor(execLang);
    try {
      const comp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, isC }, compileTimeout);
      if (myGen !== activeEvalGen) return { aborted: true };
      if (!comp.compiled) {
        return {
          compiled: false,
          compiler_log: comp.compiler_log || 'Compilation failed.',
        };
      }
      const r = await callLane(execLang, 'runQuestionCustom', { levelId, qid, customStdin: String(customStdin || '') }, QUESTION_TEST_TIMEOUT_MS);
      if (myGen !== activeEvalGen) return { aborted: true };
      return { compiled: true, timed_out: false, ...r };
    } catch (e) {
      if (myGen !== activeEvalGen || (e && e.message === 'ABORTED')) return { aborted: true };
      if (e && e.message === 'TIMEOUT') {
        return {
          compiled: true,
          timed_out: true,
          status: 'TLE',
          exit_code: -1,
          elapsed_ms: QUESTION_TEST_TIMEOUT_MS,
          stdout_str: '',
          stderr_str: `Execution timed out (${QUESTION_TEST_TIMEOUT_MS} ms limit).`,
        };
      }
      throw e;
    } finally {
      if (myGen === activeEvalGen) activeEvalLang = null;
    }
  };

  window.axiomCompileFreestyle = async (lang, code) => {
    const isC = lang === 'c';
    const execLang = isC ? 'cpp' : lang;
    if (activeFreestyleLang) window.axiomAbortFreestyle();
    if (activeEvalLang && laneFor(activeEvalLang) === laneFor(execLang)) {
      window.axiomAbortEval(execLang);
    }
    const myGen = ++activeFreestyleGen;
    activeFreestyleLang = execLang;
    const compileTimeout = compileTimeoutFor(execLang);
    try {
      const deferJavaCompile = execLang === 'java' && window.axiomLiveSupported();
      const deferCompile = (execLang === 'java' || execLang === 'cpp') && window.axiomLiveSupported();
      const comp = await callLane(execLang, 'compileFreestyle', { code, isC, deferJavaCompile, deferCompile }, compileTimeout);
      if (myGen !== activeFreestyleGen) return { aborted: true, compiled: false, compiler_log: '' };
      return {
        compiled: !!comp.compiled,
        compiler_log: comp.compiler_log || '',
      };
    } catch (e) {
      if (myGen !== activeFreestyleGen || (e && e.message === 'ABORTED')) {
        return { aborted: true, compiled: false, compiler_log: '' };
      }
      throw e;
    } finally {
      if (myGen === activeFreestyleGen) activeFreestyleLang = null;
    }
  };

  window.axiomLiveSupported = () => (
    typeof SharedArrayBuffer !== 'undefined' &&
    typeof Atomics !== 'undefined' &&
    Boolean(globalThis.crossOriginIsolated)
  );

  let activeLiveCtrl = null;

  window.axiomExecFreestyleLive = (lang, handlers = {}) => {
    const execLang = lang === 'c' ? 'cpp' : lang;
    if (activeLiveCtrl) {
      try {
        Atomics.store(activeLiveCtrl, 0, 4);
        Atomics.notify(activeLiveCtrl, 0, 1);
      } catch (_) {}
      activeLiveCtrl = null;
    }
    if (activeFreestyleLang) window.axiomAbortFreestyle();
    if (activeEvalLang && laneFor(activeEvalLang) === laneFor(execLang)) {
      window.axiomAbortEval(execLang);
    }

    const sab = new SharedArrayBuffer(16 + 65536);
    const ctrl = new Int32Array(sab, 0, 4);
    const data = new Uint8Array(sab, 16);
    const enc = new TextEncoder();
    activeLiveCtrl = ctrl;

    const myGen = ++activeFreestyleGen;
    activeFreestyleLang = execLang;
    const lane = laneFor(execLang);
    if (!lane.worker) spawnLane(lane);

    const id = nextReqId++;
    const timeoutMs = (execLang === 'cpp' || execLang === 'java') ? FREESTYLE_NATIVE_TIMEOUT_MS : FREESTYLE_TIMEOUT_MS;
    let settled = false;

    const pendingQueue = [];
    const writeUtf8Chunk = (bytes) => {
      let n = Math.min(bytes.length, data.length);
      if (n < bytes.length) {
        // Trim back to a valid UTF-8 character boundary
        while (n > 0 && (bytes[n] & 0xC0) === 0x80) n--;
      }
      data.set(bytes.subarray(0, n), 0);
      Atomics.store(ctrl, 1, n);
      Atomics.store(ctrl, 0, 2);
      Atomics.notify(ctrl, 0, 1);
      if (n < bytes.length) {
        pendingQueue.unshift({ type: 'bytes', bytes: bytes.subarray(n) });
      }
    };
    const flushPending = () => {
      if (pendingQueue.length === 0) return false;
      if (Atomics.load(ctrl, 0) !== 1) return false;
      const item = pendingQueue.shift();
      if (item.type === 'eof') {
        Atomics.store(ctrl, 0, 3);
        Atomics.notify(ctrl, 0, 1);
      } else {
        writeUtf8Chunk(item.bytes);
      }
      return true;
    };
    const writeBytes = (bytes) => {
      if (Atomics.load(ctrl, 0) === 1 && pendingQueue.length === 0) {
        writeUtf8Chunk(bytes);
      } else {
        pendingQueue.push({ type: 'bytes', bytes });
      }
    };

    const done = new Promise((resolve) => {
      const entry = {
        resolve: (r) => {
          if (settled) return;
          settled = true;
          if (activeLiveCtrl === ctrl) activeLiveCtrl = null;
          if (myGen === activeFreestyleGen) activeFreestyleLang = null;
          if (myGen !== activeFreestyleGen) {
            resolve({ aborted: true, timed_out: false, exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: '', streamed: true });
            return;
          }
          resolve({
            timed_out: false,
            needs_input: false,
            streamed: Boolean(r && r.streamed),
            compile_error: Boolean(r && r.compile_error),
            compiler_log: (r && r.compiler_log) || '',
            exit_code: r ? r.exit_code : 1,
            elapsed_ms: r ? r.elapsed_ms : 0,
            stdout_str: (r && r.stdout_str) || '',
            stderr_str: (r && r.stderr_str) || '',
          });
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          if (activeLiveCtrl === ctrl) activeLiveCtrl = null;
          if (myGen === activeFreestyleGen) activeFreestyleLang = null;
          const msg = err && err.message ? err.message : String(err);
          if (myGen !== activeFreestyleGen || msg === 'ABORTED') {
            resolve({ aborted: true, timed_out: false, exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: '', streamed: true });
            return;
          }
          if (msg === 'TIMEOUT') {
            resolve({ timed_out: true, exit_code: -1, elapsed_ms: timeoutMs, stdout_str: '', stderr_str: `Execution timed out (${timeoutMs} ms limit).`, streamed: true });
            return;
          }
          resolve({ timed_out: false, exit_code: 1, elapsed_ms: 0, stdout_str: '', stderr_str: msg, streamed: true });
        },
        timer: null,
        onEvent: (msg) => {
          if (myGen !== activeFreestyleGen || settled) return;
          if (msg.type === 'term_stream') {
            if (typeof handlers.onStream === 'function') handlers.onStream(msg.stream, msg.text || '');
          } else if (msg.type === 'term_need_input') {
            if (flushPending()) {
              if (entry._armTimer) entry._armTimer();
              return;
            }
            // Pause execution timeout while waiting on the user at a prompt!
            clearTimeout(entry.timer);
            entry.timer = null;
            if (typeof handlers.onNeedInput === 'function') handlers.onNeedInput();
          }
        },
      };
      const armTimer = () => {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          if (lane.pending.has(id)) {
            lane.pending.delete(id);
            const timeoutErr = new Error('TIMEOUT');
            entry.reject(timeoutErr);
            const siblings = Array.from(lane.pending.values());
            lane.pending.clear();
            for (const sib of siblings) {
              if (sib.timer) clearTimeout(sib.timer);
              try { sib.reject(new Error('ABORTED')); } catch (_) {}
            }
            destroyLane(lane);
          }
        }, timeoutMs);
      };
      entry._armTimer = armTimer;
      lane.pending.set(id, entry);
      armTimer();
      try {
        lane.worker.postMessage({ id, type: 'runFreestyle', sab, stdinStr: '', interactive: true, eof: false });
      } catch (err) {
        clearTimeout(entry.timer);
        lane.pending.delete(id);
        entry.reject(err);
      }
    });

    return {
      done,
      sendLine: (line) => {
        if (settled) return;
        const entry = lane.pending.get(id);
        if (entry && entry._armTimer) entry._armTimer();
        writeBytes(enc.encode(String(line) + '\n'));
      },
      sendEof: () => {
        if (settled) return;
        const entry = lane.pending.get(id);
        if (entry && entry._armTimer) entry._armTimer();
        if (Atomics.load(ctrl, 0) === 1 && pendingQueue.length === 0) {
          Atomics.store(ctrl, 0, 3);
          Atomics.notify(ctrl, 0, 1);
        } else {
          pendingQueue.push({ type: 'eof' });
        }
      },
      abort: () => {
        if (settled) return;
        try {
          Atomics.store(ctrl, 0, 4);
          Atomics.notify(ctrl, 0, 1);
        } catch (_) {}
        if (myGen === activeFreestyleGen) {
          window.axiomAbortFreestyle(execLang);
        }
      },
    };
  };

  window.axiomExecFreestyle = async (lang, stdinStr, interactive, eof) => {
    const execLang = lang === 'c' ? 'cpp' : lang;
    if (activeFreestyleLang) window.axiomAbortFreestyle();
    if (activeEvalLang && laneFor(activeEvalLang) === laneFor(execLang)) {
      window.axiomAbortEval(execLang);
    }
    const myGen = ++activeFreestyleGen;
    activeFreestyleLang = execLang;
    const timeoutMs = (execLang === 'cpp' || execLang === 'java') ? FREESTYLE_NATIVE_TIMEOUT_MS : FREESTYLE_TIMEOUT_MS;
    try {
      const r = await callLane(
        execLang,
        'runFreestyle',
        { stdinStr: stdinStr || '', interactive: !!interactive, eof: !!eof },
        timeoutMs
      );
      if (myGen !== activeFreestyleGen) return { aborted: true, timed_out: false, needs_input: false, exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: '' };
      return {
        timed_out: false,
        needs_input: !!r.needs_input,
        exit_code: r.exit_code,
        elapsed_ms: r.elapsed_ms,
        stdout_str: r.stdout_str || '',
        stderr_str: r.stderr_str || '',
      };
    } catch (e) {
      if (myGen !== activeFreestyleGen || (e && e.message === 'ABORTED')) {
        return {
          aborted: true,
          timed_out: false,
          needs_input: false,
          exit_code: -1,
          elapsed_ms: 0,
          stdout_str: '',
          stderr_str: '',
        };
      }
      if (e && e.message === 'TIMEOUT') {
        return {
          timed_out: true,
          needs_input: false,
          exit_code: -1,
          elapsed_ms: timeoutMs,
          stdout_str: '',
          stderr_str: `Execution timed out (${timeoutMs} ms limit).`,
        };
      }
      throw e;
    } finally {
      if (myGen === activeFreestyleGen) activeFreestyleLang = null;
    }
  };
})();
