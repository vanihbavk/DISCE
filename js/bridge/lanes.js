import {
  CPP_COMPILE_TIMEOUT_MS,
  JAVA_COMPILE_TIMEOUT_MS,
  JS_COMPILE_TIMEOUT_MS,
  PY_COMPILE_TIMEOUT_MS,
  VALID_LANGS,
} from './constants.js';
import { isPackInstalled } from './packs.js';

// lanes.cpp serves both C and C++ (clang-wasm toggles -std=c23 vs -std=c++23 via `isC`).
let nextReqId = 1;
export function nextRequestId() {
  return nextReqId++;
}

export const lanes = {
  js: { url: './compiler/js_worker.js', worker: null, pending: new Map(), ready: false },
  cpp: { url: './compiler/cpp_worker.js', worker: null, pending: new Map(), ready: false },
  python: { module: true, url: './compiler/py_worker.js', worker: null, pending: new Map(), ready: false },
  java: { url: './compiler/java_worker.js', worker: null, pending: new Map(), ready: false },
};

const levelDataCache = new Map();
const langBundleCache = new Map();

const warmedKeys = new Set();
const warmupPromises = new Map();
let sessionWarmupPromise = null;

let isAnyRunnerBusy = () => false;
let isLaneRunnerBusy = () => false;

export function setRunnerBusyCheckers(anyBusyFn, laneBusyFn) {
  isAnyRunnerBusy = anyBusyFn;
  isLaneRunnerBusy = laneBusyFn;
}

export function laneFor(lang) {
  if (lang === 'python') return lanes.python;
  if (lang === 'js') return lanes.js;
  if (lang === 'cpp' || lang === 'c') return lanes.cpp;
  if (lang === 'java') return lanes.java;
  throw new Error(`Unknown language: ${lang}`);
}

export function compileTimeoutFor(lang) {
  if (lang === 'python') return PY_COMPILE_TIMEOUT_MS;
  if (lang === 'cpp' || lang === 'c') return CPP_COMPILE_TIMEOUT_MS;
  if (lang === 'java') return JAVA_COMPILE_TIMEOUT_MS;
  if (lang === 'js') return JS_COMPILE_TIMEOUT_MS;
  throw new Error(`Unknown language: ${lang}`);
}

export function clearWarmupStateFor(packId) {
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

export function resetSessionWarmup() {
  sessionWarmupPromise = null;
}

export function destroyLane(lane) {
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

export function abortLane(lane, reason = 'ABORTED') {
  for (const entry of lane.pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
  }
  lane.pending.clear();
  destroyLane(lane);
}

export function spawnLane(lane) {
  destroyLane(lane);
  const w = lane.module ? new Worker(lane.url, { type: 'module' }) : new Worker(lane.url);
  lane.worker = w;
  w.onmessage = (ev) => {
    if (lane.worker !== w) return;
    const msg = ev.data;
    if (!msg) return;
    if ((msg.type === 'term_stream' || msg.type === 'term_need_input' || msg.type === 'term_exec_start') && msg.id) {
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
    resetSessionWarmup();
  };
}

export function callLane(lang, type, payload, timeoutMs) {
  const lane = laneFor(lang);
  if (!lane.worker) spawnLane(lane);
  const id = nextRequestId();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!lane.pending.delete(id)) return;
      if (type === 'warmup' && (lane.pending.size > 0 || isLaneRunnerBusy(lane))) {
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

export function axiomIsLangReady(lang) {
  return laneFor(lang).ready;
}

export async function axiomWarmupCompiler(lang, freestyle = false) {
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
}

export function axiomWarmupInstalledRuntimes(preferredLang) {
  if (sessionWarmupPromise) return sessionWarmupPromise;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitWhileBusy = async () => {
    let waits = 0;
    while (isAnyRunnerBusy() && waits < 60) {
      waits++;
      await sleep(250);
    }
    return !isAnyRunnerBusy();
  };

  sessionWarmupPromise = (async () => {
    const validLangs = new Set(VALID_LANGS);
    const order = [];
    if (preferredLang && validLangs.has(preferredLang)) {
      order.push(preferredLang);
    }
    for (const l of VALID_LANGS) {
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
      const res = await axiomWarmupCompiler(lang, false);
      if (res && res.warmed) warmed.push(lang);
      await sleep(250);
    }
    return { warmed };
  })();
  return sessionWarmupPromise;
}

export function axiomLoadLevel(levelId) {
  if (levelDataCache.has(levelId)) return levelDataCache.get(levelId);
  const p = (async () => {
    const res = await fetch(`./data/${encodeURIComponent(levelId)}.json`);
    if (!res.ok) throw new Error(`Failed to load level ${levelId} (${res.status})`);
    return res.json();
  })().catch((err) => {
    if (levelDataCache.get(levelId) === p) levelDataCache.delete(levelId);
    throw err;
  });
  levelDataCache.set(levelId, p);
  return p;
}

export function axiomLoadLangBundle(lang, levelId) {
  const key = `${lang}:${levelId}`;
  if (langBundleCache.has(key)) return langBundleCache.get(key);
  const p = (async () => {
    const res = await fetch(`./data/lang/${encodeURIComponent(lang)}/${encodeURIComponent(levelId)}.json`);
    if (!res.ok) throw new Error(`Failed to load ${lang} bundle for ${levelId} (${res.status})`);
    const data = await res.json();
    const map = new Map();
    for (const item of data) map.set(item.id, item);
    return map;
  })().catch((err) => {
    if (langBundleCache.get(key) === p) langBundleCache.delete(key);
    throw err;
  });
  langBundleCache.set(key, p);
  return p;
}
