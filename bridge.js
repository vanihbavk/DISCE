'use strict';

(() => {
  const STATE_KEY = 'disce_state_v1';
  const PACK_CACHE = 'disce-lang-packs';
  const GOOGLE_CLIENT_ID = '1070742975870-5i3c7l4pn3lvgq2dlp5l0kadchcn0d5m.apps.googleusercontent.com';
  const CLOUD_TOKEN_KEY = 'disce_gdrive_auth_v1';
  const CLOUD_PROFILE_KEY = 'disce_gdrive_profile_v1';
  const CLOUD_NONCE_KEY = 'disce_gdrive_nonce_v1';
  const CLOUD_RETURN_HASH_KEY = 'disce_gdrive_hash_v1';
  const CLOUD_JUST_AUTH_KEY = 'disce_gdrive_just_auth_v1';
  const CLOUD_FILE_NAME = 'disce_state.json';
  const CLOUD_SCOPE = 'https://www.googleapis.com/auth/drive.appdata openid email profile';
  const QUESTION_TEST_TIMEOUT_MS = 6000;
  const FREESTYLE_TIMEOUT_MS = 2000;
  const C_COMPILE_TIMEOUT_MS = 10000;
  const PY_COMPILE_TIMEOUT_MS = 60000;
  const CPP_COMPILE_TIMEOUT_MS = 90000;
  const JAVA_COMPILE_TIMEOUT_MS = 90000;

  let nextReqId = 1;
  const lanes = {
    c: { kind: 'worker', url: './compiler/worker.js', worker: null, pending: new Map(), ready: false },
    js: { kind: 'worker', url: './compiler/js_worker.js', worker: null, pending: new Map(), ready: false },
    cpp: { kind: 'worker', url: './compiler/cpp_worker.js', worker: null, pending: new Map(), ready: false },
    python: { kind: 'worker', module: true, url: './compiler/py_worker.js', worker: null, pending: new Map(), ready: false },
    java: { kind: 'worker', url: './compiler/java_worker.js', worker: null, pending: new Map(), ready: false },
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

  const langBundles = new Map();
  let activeCFreestyleLane = 'c';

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
    if (lang === 'cpp') return lanes.cpp;
    if (lang === 'java') return lanes.java;
    return lanes.c;
  }

  function compileTimeoutFor(lang) {
    if (lang === 'python') return PY_COMPILE_TIMEOUT_MS;
    if (lang === 'cpp') return CPP_COMPILE_TIMEOUT_MS;
    if (lang === 'java') return JAVA_COMPILE_TIMEOUT_MS;
    return C_COMPILE_TIMEOUT_MS;
  }

  window.axiomIsLangReady = (lang) => laneFor(lang).ready;

  function destroyLane(lane) {
    if (lane.worker) {
      try { lane.worker.terminate(); } catch (_) {}
      lane.worker = null;
    }
    lane.ready = false;
  }

  function abortLane(lane) {
    for (const entry of lane.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('ABORTED'));
    }
    lane.pending.clear();
    destroyLane(lane);
  }

  let activeEvalGen = 0;
  let activeEvalLang = null;

  window.axiomAbortEval = () => {
    activeEvalGen++;
    if (activeEvalLang) {
      abortLane(laneFor(activeEvalLang));
      activeEvalLang = null;
    }
  };

  function spawnLane(lane) {
    destroyLane(lane);
    const w = lane.module ? new Worker(lane.url, { type: 'module' }) : new Worker(lane.url);
    lane.worker = w;
    w.onmessage = (ev) => {
      const msg = ev.data;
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
      for (const entry of lane.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(err.message || 'Worker crashed'));
      }
      lane.pending.clear();
      lane.worker = null;
      lane.ready = false;
    };
  }

  function callLane(lang, type, payload, timeoutMs) {
    const lane = laneFor(lang);
    if (!lane.worker) spawnLane(lane);
    const id = nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        lane.pending.delete(id);
        spawnLane(lane);
        reject(new Error('TIMEOUT'));
      }, timeoutMs);
      lane.pending.set(id, { resolve, reject, timer });
      lane.worker.postMessage({ id, type, ...payload });
    });
  }

  window.axiomLoadState = async () => {
    try {
      const raw = localStorage.getItem(STATE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  };

  window.axiomSaveState = async (jsonStr) => {
    try {
      localStorage.setItem(STATE_KEY, jsonStr);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : 'Storage quota exceeded' };
    }
  };

  let cloudFileId = null;

  function readCloudAuth() {
    try {
      const raw = localStorage.getItem(CLOUD_TOKEN_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.token || Date.now() >= (parsed.expiresAt || 0) - 30000) {
        localStorage.removeItem(CLOUD_TOKEN_KEY);
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function writeCloudAuth(obj) {
    try {
      if (obj) localStorage.setItem(CLOUD_TOKEN_KEY, JSON.stringify(obj));
      else localStorage.removeItem(CLOUD_TOKEN_KEY);
    } catch (_) {}
  }

  function readCachedProfile() {
    try {
      const raw = localStorage.getItem(CLOUD_PROFILE_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw);
      return p && (p.email || p.name) ? p : null;
    } catch (_) {
      return null;
    }
  }

  function writeCachedProfile(obj) {
    try {
      if (obj && (obj.email || obj.name)) {
        localStorage.setItem(CLOUD_PROFILE_KEY, JSON.stringify({
          email: obj.email || '',
          name: obj.name || '',
          picture: obj.picture || '',
        }));
      } else {
        localStorage.removeItem(CLOUD_PROFILE_KEY);
      }
    } catch (_) {}
  }

  (function handleOAuthRedirect() {
    const hash = window.location.hash || '';
    if (!hash.includes('access_token=')) return;
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    const token = params.get('access_token');
    const stateNonce = params.get('state');
    const expiresIn = Number(params.get('expires_in') || 3600);
    const savedNonce = sessionStorage.getItem(CLOUD_NONCE_KEY);
    const returnHash = sessionStorage.getItem(CLOUD_RETURN_HASH_KEY) || '';
    sessionStorage.removeItem(CLOUD_NONCE_KEY);
    sessionStorage.removeItem(CLOUD_RETURN_HASH_KEY);
    if (token && (!savedNonce || stateNonce === savedNonce)) {
      const cached = readCachedProfile();
      writeCloudAuth({
        token,
        expiresAt: Date.now() + expiresIn * 1000,
        email: (cached && cached.email) || '',
        name: (cached && cached.name) || '',
        picture: (cached && cached.picture) || '',
        lastSyncMs: 0,
      });
      try { sessionStorage.setItem(CLOUD_JUST_AUTH_KEY, '1'); } catch (_) {}
    }
    try {
      const cleanUrl = window.location.pathname + window.location.search + returnHash;
      window.history.replaceState(null, '', cleanUrl);
    } catch (_) {}
  })();

  async function ensureCloudProfile(auth) {
    if (!auth) return auth;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
    try {
      const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${auth.token}` },
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (res.ok) {
        const info = await res.json();
        auth.email = info.email || auth.email || '';
        auth.name = info.name || auth.name || '';
        auth.picture = info.picture || auth.picture || '';
        writeCloudAuth(auth);
        writeCachedProfile(auth);
      }
    } catch (_) {} finally {
      if (timer) clearTimeout(timer);
    }
    return auth;
  }

  async function findCloudFileId(token) {
    if (cloudFileId) return cloudFileId;
    const url = `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${encodeURIComponent(`name='${CLOUD_FILE_NAME}' and trashed=false`)}&fields=files(id,modifiedTime)&pageSize=1`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) {
      writeCloudAuth(null);
      throw new Error('Session expired');
    }
    if (!res.ok) throw new Error(`Drive list failed (${res.status})`);
    const data = await res.json();
    cloudFileId = (data.files && data.files[0] && data.files[0].id) || null;
    return cloudFileId;
  }

  window.axiomCloudStatus = async () => {
    const auth = readCloudAuth();
    let justAuth = false;
    try {
      if (sessionStorage.getItem(CLOUD_JUST_AUTH_KEY) === '1') {
        justAuth = true;
        sessionStorage.removeItem(CLOUD_JUST_AUTH_KEY);
      }
    } catch (_) {}
    if (auth && !auth.email) {
      await ensureCloudProfile(auth);
    } else if (auth && justAuth) {
      ensureCloudProfile(auth).catch(() => {});
    }
    const cachedUser = readCachedProfile();
    return {
      configured: Boolean(GOOGLE_CLIENT_ID),
      signedIn: Boolean(auth),
      email: (auth && auth.email) || '',
      name: (auth && auth.name) || '',
      picture: (auth && auth.picture) || '',
      lastSyncMs: (auth && auth.lastSyncMs) || 0,
      cachedUser,
      justReturnedFromAuth: justAuth,
    };
  };

  window.axiomCloudSignIn = (opts = {}) => {
    if (!GOOGLE_CLIENT_ID) throw new Error('GOOGLE_CLIENT_ID not configured');
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    sessionStorage.setItem(CLOUD_NONCE_KEY, nonce);
    sessionStorage.setItem(CLOUD_RETURN_HASH_KEY, window.location.hash || '');
    const redirectUri = window.location.origin + window.location.pathname;
    const cached = readCachedProfile();
    const params = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'token',
      scope: CLOUD_SCOPE,
      state: nonce,
      include_granted_scopes: 'true',
    });
    if (opts && opts.useHint && cached && cached.email && !opts.switchAccount) {
      params.set('login_hint', cached.email);
    } else {
      params.set('prompt', 'select_account');
    }
    window.location.assign(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  };

  window.axiomCloudSignOut = async () => {
    const auth = readCloudAuth();
    cloudFileId = null;
    writeCloudAuth(null);
    writeCachedProfile(null);
    if (auth && auth.token) {
      try {
        await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(auth.token)}`, { method: 'POST', mode: 'no-cors' });
      } catch (_) {}
    }
    return { ok: true };
  };

  window.axiomCloudPull = async () => {
    const auth = readCloudAuth();
    if (!auth) return null;
    const fileId = await findCloudFileId(auth.token);
    if (!fileId) return null;
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${auth.token}` },
    });
    if (res.status === 401) {
      writeCloudAuth(null);
      throw new Error('Session expired');
    }
    if (!res.ok) throw new Error(`Drive download failed (${res.status})`);
    const parsed = await res.json();
    auth.lastSyncMs = Date.now();
    writeCloudAuth(auth);
    return parsed;
  };

  window.axiomCloudPush = async (jsonStr) => {
    const auth = readCloudAuth();
    if (!auth) return { ok: false, error: 'Not signed in' };
    const fileId = await findCloudFileId(auth.token);
    let res;
    if (fileId) {
      res = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${auth.token}`,
          'Content-Type': 'application/json',
        },
        body: jsonStr,
      });
    } else {
      const boundary = 'disce_sync_' + Math.random().toString(36).slice(2);
      const meta = JSON.stringify({ name: CLOUD_FILE_NAME, parents: ['appDataFolder'], mimeType: 'application/json' });
      const body =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
        `--${boundary}\r\nContent-Type: application/json\r\n\r\n${jsonStr}\r\n--${boundary}--`;
      res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
      });
    }
    if (res.status === 401) {
      writeCloudAuth(null);
      throw new Error('Session expired');
    }
    if (!res.ok) throw new Error(`Drive upload failed (${res.status})`);
    const data = await res.json();
    if (data && data.id) cloudFileId = data.id;
    auth.lastSyncMs = Date.now();
    writeCloudAuth(auth);
    return { ok: true, lastSyncMs: auth.lastSyncMs };
  };

  window.axiomLoadLevel = async (levelId) => {
    const res = await fetch(`./data/${encodeURIComponent(levelId)}.json`);
    if (!res.ok) throw new Error(`Failed to load level ${levelId} (${res.status})`);
    return res.json();
  };

  window.axiomLoadLangBundle = async (lang, levelId) => {
    const key = `${lang}:${levelId}`;
    if (langBundles.has(key)) return langBundles.get(key);
    const res = await fetch(`./data/lang/${encodeURIComponent(lang)}/${encodeURIComponent(levelId)}.json`);
    if (!res.ok) throw new Error(`Failed to load ${lang} bundle for ${levelId} (${res.status})`);
    const data = await res.json();
    const map = new Map();
    for (const item of data) map.set(item.id, item);
    langBundles.set(key, map);
    return map;
  };

  window.axiomGetLangPacks = async () => {
    const out = [];
    let cache = null;
    if (typeof caches !== 'undefined') {
      try { cache = await caches.open(PACK_CACHE); } catch (_) {}
    }
    for (const pack of Object.values(LANG_PACKS)) {
      let installed = false;
      if (cache) {
        const matches = await Promise.all(pack.urls.map((u) => cache.match(u)));
        installed = matches.every(Boolean);
      }
      out.push({ id: pack.id, name: pack.name, sizeLabel: pack.sizeLabel, installed });
    }
    return out;
  };

  window.axiomDownloadLangPack = async (langId, onProgress) => {
    const pack = LANG_PACKS[langId];
    if (!pack) throw new Error(`Unknown language pack: ${langId}`);
    if (typeof caches === 'undefined') throw new Error('Cache API unavailable in this browser.');
    const cache = await caches.open(PACK_CACHE);
    let received = 0;
    const totalEst = pack.estBytes;

    for (let idx = 0; idx < pack.urls.length; idx++) {
      const url = pack.urls[idx];
      const file = url.split('/').pop();
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) throw new Error(`Failed to fetch ${file} (${res.status})`);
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
        const headers = new Headers(res.headers);
        const blob = new Blob(chunks, { type: headers.get('content-type') || 'application/octet-stream' });
        await cache.put(url, new Response(blob, { status: res.status, statusText: res.statusText, headers }));
      } else {
        const buf = await res.arrayBuffer();
        received += buf.byteLength;
        await cache.put(url, new Response(buf, { status: res.status, statusText: res.statusText, headers: res.headers }));
        if (onProgress) {
          const pct = Math.min(99, Math.round(((idx + 1) / pack.urls.length) * 100));
          onProgress({ pct, receivedBytes: received, estTotalBytes: totalEst, file });
        }
      }
    }
    if (onProgress) onProgress({ pct: 100, receivedBytes: received, estTotalBytes: received, file: 'Done' });
    return { ok: true };
  };

  window.axiomRemoveLangPack = async (langId) => {
    const pack = LANG_PACKS[langId];
    if (!pack) return { ok: false };
    const lane = laneFor(langId);
    destroyLane(lane);
    lane.pending.clear();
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

  window.axiomEvaluate = async (levelId, qid, lang, src) => {
    if (activeEvalLang) window.axiomAbortEval();
    const useC23 = lang === 'c' && await isPackInstalled('cpp');
    const execLang = useC23 ? 'cpp' : lang;
    const myGen = ++activeEvalGen;
    activeEvalLang = execLang;
    const compileTimeout = compileTimeoutFor(execLang);
    try {
      const comp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, c23: useC23 }, compileTimeout);
      if (myGen !== activeEvalGen) return { aborted: true };
      if (!comp.compiled) {
        return {
          compiled: false,
          all_passed: false,
          blocked_by_anticheat: false,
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
            if (st === 'RE') ++reCount;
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
                is_sample: i === 0,
                stderr_str: `Time limit exceeded (${QUESTION_TEST_TIMEOUT_MS} ms).`,
              };
            }
            const recomp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, c23: useC23 }, compileTimeout);
            if (myGen !== activeEvalGen) return { aborted: true };
            if (!recomp.compiled) break;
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
          }
        }
      }

      return {
        compiled: true,
        all_passed: total > 0 && passedCount === total,
        blocked_by_anticheat: false,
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
    if (activeEvalLang) window.axiomAbortEval();
    const useC23 = lang === 'c' && await isPackInstalled('cpp');
    const execLang = useC23 ? 'cpp' : lang;
    const myGen = ++activeEvalGen;
    activeEvalLang = execLang;
    const compileTimeout = compileTimeoutFor(execLang);
    try {
      const comp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, c23: useC23 }, compileTimeout);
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
    const useC23 = lang === 'c' && await isPackInstalled('cpp');
    const execLang = useC23 ? 'cpp' : lang;
    if (lang === 'c') activeCFreestyleLane = execLang;
    const compileTimeout = compileTimeoutFor(execLang);
    const comp = await callLane(execLang, 'compileFreestyle', { code, c23: useC23 }, compileTimeout);
    return {
      compiled: !!comp.compiled,
      compiler_log: comp.compiler_log || '',
    };
  };

  window.axiomExecFreestyle = async (lang, stdinStr, interactive, eof) => {
    const execLang = lang === 'c' ? activeCFreestyleLane : lang;
    const timeoutMs = (execLang === 'cpp' || execLang === 'java') ? 15000 : FREESTYLE_TIMEOUT_MS;
    try {
      const r = await callLane(
        execLang,
        'runFreestyle',
        { stdinStr: stdinStr || '', interactive: !!interactive, eof: !!eof },
        timeoutMs
      );
      return {
        timed_out: false,
        needs_input: !!r.needs_input,
        exit_code: r.exit_code,
        elapsed_ms: r.elapsed_ms,
        stdout_str: r.stdout_str || '',
        stderr_str: r.stderr_str || '',
      };
    } catch (e) {
      if (e && e.message === 'TIMEOUT') {
        return {
          timed_out: true,
          needs_input: false,
          exit_code: -1,
          elapsed_ms: FREESTYLE_TIMEOUT_MS,
          stdout_str: '',
          stderr_str: `Execution timed out (${FREESTYLE_TIMEOUT_MS} ms limit).`,
        };
      }
      throw e;
    }
  };
})();
