// Core application state, level metadata, sanitizers, and persistence payload builders.

export const LEVELS = [
  { id: 'l0', code: 'L0', title: 'Foundations & Array Mechanics', subtitle: 'Math, Primes, Bitwise Ops, 1D Scans, Prefix/Diff Arrays, Binary Search & Elementary Sorts', count: 19, target_minutes: 40, target_time: '40 min' },
  { id: 'l1', code: 'L1', title: 'Two Pointers, Sliding Window & Hashing', subtitle: 'Prefix Maps, Strings, 2D Matrix & Binary Search on Answer', count: 30, target_minutes: 90, target_time: '1h 30m' },
  { id: 'l2', code: 'L2', title: 'Divide & Conquer, Recursion & Backtracking', subtitle: 'Fast Exponentiation, Merge/Quick Sort, Quickselect & Combinatorial Search', count: 15, target_minutes: 60, target_time: '1h 00m' },
  { id: 'l3', code: 'L3', title: 'Linked Lists, Stacks, Queues & Heaps', subtitle: 'Pointer Manipulation, Monotonic Stack/Deque, Priority Queues, LRU & Design', count: 31, target_minutes: 105, target_time: '1h 45m' },
  { id: 'l4', code: 'L4', title: 'Binary Trees, BSTs & Tries', subtitle: 'Tree Traversals, LCA, Path Sums, BST Operations & Prefix/XOR Tries', count: 21, target_minutes: 70, target_time: '1h 10m' },
  { id: 'l5', code: 'L5', title: 'Graphs & Greedy', subtitle: 'BFS/DFS, Topological Sort, Union-Find, Shortest Paths, MST & Intervals', count: 29, target_minutes: 110, target_time: '1h 50m' },
  { id: 'l6', code: 'L6', title: 'Dynamic Programming & Range Queries', subtitle: '1D/2D/Knapsack/Interval/Bitmask DP, Fenwick Tree, Segment Tree & KMP', count: 25, target_minutes: 95, target_time: '1h 35m' },
  { id: 'l7', code: 'L7', title: 'Advanced Mastery', subtitle: 'Binary Search, Tarjan/Kosaraju, Advanced/Digit DP, MITM, Binary Lifting, K-Way Heap, LFU, Manacher & Lazy SegTree', count: 30, target_minutes: 165, target_time: '2h 45m' },
];

export const state = {
  dark: true,
  mode: 'levels',
  levelId: null,
  levelMeta: null,
  questions: [],
  lang: 'c',
  miniLang: 'c',
  showingSolution: false,
  idx: 0,
  drillOrder: [],
  drillPos: 0,
  drillSolved: 0,
  drillStartMs: 0,
  drillQStartMs: 0,
  drillQLog: [],
  drillTimerId: null,
  drillBuffers: { c: [], js: [], cpp: [], java: [], py: [] },
  buffers: {},
  solved: {},
  bestTimes: {},
  qTimes: {},
  readSheets: {},
  selectedLangs: ['c', 'cpp', 'java', 'py', 'js'],
  drillHistory: {},
  miniBufferC: '#include <stdio.h>\n#include <stdlib.h>\n\nint main(void) {\n    \n    return 0;\n}\n',
  miniBufferJs: '',
  miniBufferCpp: '#include <iostream>\n#include <vector>\n#include <algorithm>\n\nint main() {\n    \n    return 0;\n}\n',
  miniBufferJava: 'import java.util.*;\n\npublic class Main {\n    public static void main(String[] args) {\n        \n    }\n}\n',
  miniBufferPy: '',
  settings: {
    fontSize: 11,
    tabWidth: 4,
    spacesForTab: true,
    lineWrap: true,
    lineNumbers: true,
    smartIndent: true,
    bracketCompletion: true,
  },
  filterQuery: '',
  filterDiff: 'all',
  filterUnsolved: false,
  isEvaluating: false,
};

export const uiState = {
  miniInputLoaded: false,
  pendingPackSwitch: null,
  pendingResetLevel: null,
  drillAdvanceTimer: null,
  drillEnteredFs: false,
  activeEvalId: 0,
};

export const $ = (id) => document.getElementById(id);

export const starterCache = {};

export const DEFAULT_MINI_BUFFERS = {
  miniBufferC: state.miniBufferC,
  miniBufferJs: state.miniBufferJs,
  miniBufferCpp: state.miniBufferCpp,
  miniBufferJava: state.miniBufferJava,
  miniBufferPy: state.miniBufferPy,
};

export const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const isSafeKey = (k) => typeof k === 'string' && !UNSAFE_KEYS.has(k);
export const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export const MAX_DRILL_HISTORY = 30;
export let CORE_SHEETS_TOTAL = 237;
export let OPT_SHEETS_TOTAL = 167;

export function setSheetTotals(coreTotal, optTotal) {
  if (typeof coreTotal === 'number' && coreTotal > 0) CORE_SHEETS_TOTAL = coreTotal;
  if (typeof optTotal === 'number' && optTotal > 0) OPT_SHEETS_TOTAL = optTotal;
}

export const VALID_LANGS = new Set(['c', 'js', 'cpp', 'java', 'python']);
export const ALL_BS_LANGS = ['c', 'cpp', 'java', 'py', 'js'];
export const VALID_BS_LANGS = new Set(ALL_BS_LANGS);

export function initModalStackObserver() {
  let topModalZ = 200;
  const modalStackObs = new MutationObserver((muts) => {
    for (const m of muts) {
      const el = m.target;
      if (!el.classList.contains('hidden')) el.style.zIndex = String(++topModalZ);
    }
  });
  document.querySelectorAll('.modal-backdrop').forEach((el) => {
    modalStackObs.observe(el, { attributes: true, attributeFilter: ['class'] });
  });
}

export function ensureLevelState(levelId, questions) {
  if (!Array.isArray(state.solved[levelId]) || state.solved[levelId].length !== questions.length) {
    const prev = Array.isArray(state.solved[levelId]) ? state.solved[levelId] : [];
    state.solved[levelId] = questions.map((_, i) => Boolean(prev[i]));
  }
  starterCache[levelId] = {
    c: questions.map((q) => q.starter_code || ''),
    js: questions.map((q) => q.js_starter_code || ''),
    cpp: questions.map((q) => q.cpp_starter_code || ''),
    java: questions.map((q) => q.java_starter_code || ''),
    py: questions.map((q) => q.py_starter_code || ''),
  };
  const curBuf = state.buffers[levelId];
  const needsHydrate = !curBuf || ['c', 'js', 'cpp', 'java', 'py'].some((k) => {
    const arr = curBuf[k];
    return !Array.isArray(arr) || arr.length !== questions.length || arr.some((v) => typeof v !== 'string');
  });
  if (needsHydrate) {
    const prevC = curBuf && Array.isArray(curBuf.c) ? curBuf.c : [];
    const prevJs = curBuf && Array.isArray(curBuf.js) ? curBuf.js : [];
    const prevCpp = curBuf && Array.isArray(curBuf.cpp) ? curBuf.cpp : [];
    const prevJava = curBuf && Array.isArray(curBuf.java) ? curBuf.java : [];
    const prevPy = curBuf && Array.isArray(curBuf.py) ? curBuf.py : [];
    state.buffers[levelId] = {
      c: questions.map((q, i) => (typeof prevC[i] === 'string' ? prevC[i] : q.starter_code)),
      js: questions.map((q, i) => (typeof prevJs[i] === 'string' ? prevJs[i] : (q.js_starter_code || ''))),
      cpp: questions.map((q, i) => (typeof prevCpp[i] === 'string' ? prevCpp[i] : (q.cpp_starter_code || ''))),
      java: questions.map((q, i) => (typeof prevJava[i] === 'string' ? prevJava[i] : (q.java_starter_code || ''))),
      py: questions.map((q, i) => (typeof prevPy[i] === 'string' ? prevPy[i] : q.py_starter_code)),
    };
  }
}

export async function ensureLangBundleForLevel(lang, levelId, questions) {
  if ((lang !== 'js' && lang !== 'cpp' && lang !== 'java') || !levelId || !questions.length) return;
  const starterKey = `${lang}_starter_code`;
  const solKey = `${lang}_solution_code`;
  if (questions[0][starterKey] != null) return;
  const map = await window.axiomLoadLangBundle(lang, levelId);
  for (const q of questions) {
    const item = map.get(q.id);
    if (item) {
      q[starterKey] = item.starter_code;
      q[solKey] = item.solution_code;
    }
  }
  if (!isPlainObj(starterCache[levelId])) starterCache[levelId] = {};
  starterCache[levelId][lang] = questions.map((q) => q[starterKey] || '');
  const buf = state.buffers[levelId];
  if (buf && Array.isArray(buf[lang])) {
    questions.forEach((q, i) => {
      if (!buf[lang][i] && q[starterKey]) buf[lang][i] = q[starterKey];
    });
  }
  const dbuf = state.drillBuffers && state.drillBuffers[lang];
  if (Array.isArray(dbuf) && dbuf.length === questions.length) {
    questions.forEach((q, i) => {
      if (!dbuf[i] && q[starterKey]) dbuf[i] = q[starterKey];
    });
  }
}

export function getStarterFor(q, lang = state.lang) {
  if (lang === 'python') return q.py_starter_code;
  if (lang === 'js') return q.js_starter_code || '';
  if (lang === 'cpp') return q.cpp_starter_code || '';
  if (lang === 'java') return q.java_starter_code || '';
  return q.starter_code;
}

export function getSolutionFor(q, lang = state.lang) {
  if (lang === 'python') return q.py_solution_code;
  if (lang === 'js') return q.js_solution_code || '';
  if (lang === 'cpp') return q.cpp_solution_code || '';
  if (lang === 'java') return q.java_solution_code || '';
  return q.solution_code;
}

export function activeLangKey(lang = state.lang) {
  if (lang === 'python') return 'py';
  if (lang === 'js') return 'js';
  if (lang === 'cpp') return 'cpp';
  if (lang === 'java') return 'java';
  return 'c';
}

export function getMiniBufferFor(lang) {
  if (lang === 'python') return state.miniBufferPy;
  if (lang === 'js') return state.miniBufferJs;
  if (lang === 'cpp') return state.miniBufferCpp;
  if (lang === 'java') return state.miniBufferJava;
  return state.miniBufferC;
}

export function setMiniBufferFor(lang, val) {
  if (lang === 'python') state.miniBufferPy = val;
  else if (lang === 'js') state.miniBufferJs = val;
  else if (lang === 'cpp') state.miniBufferCpp = val;
  else if (lang === 'java') state.miniBufferJava = val;
  else state.miniBufferC = val;
}

export function langDisplayName(lang) {
  if (lang === 'python') return 'Python';
  if (lang === 'js') return 'JavaScript';
  if (lang === 'cpp') return 'C++';
  if (lang === 'java') return 'Java';
  return 'C';
}

export function langShortBadge(lang) {
  if (lang === 'python') return 'PY';
  if (lang === 'js') return 'JS';
  if (lang === 'cpp') return 'C++';
  if (lang === 'java') return 'JAVA';
  return 'C';
}

export function getActiveBuffer(idx) {
  const k = activeLangKey();
  if (state.mode === 'drill') return state.drillBuffers[k][idx] || '';
  return (state.buffers[state.levelId] && state.buffers[state.levelId][k][idx]) || '';
}

export function setActiveBuffer(idx, val) {
  const k = activeLangKey();
  if (state.mode === 'drill') {
    state.drillBuffers[k][idx] = val;
    return;
  }
  if (state.buffers[state.levelId]) {
    state.buffers[state.levelId][k][idx] = val;
  }
}

export function sanitizeSettings(raw) {
  if (!isPlainObj(raw)) return;
  if (typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize)) {
    state.settings.fontSize = Math.max(8, Math.min(24, Math.round(raw.fontSize)));
  }
  if (raw.tabWidth === 2 || raw.tabWidth === 4 || raw.tabWidth === 8) {
    state.settings.tabWidth = raw.tabWidth;
  }
  for (const bk of ['spacesForTab', 'lineWrap', 'lineNumbers', 'smartIndent', 'bracketCompletion']) {
    if (typeof raw[bk] === 'boolean') state.settings[bk] = raw[bk];
  }
}

export function sanitizeSelectedLangs(raw) {
  if (!Array.isArray(raw)) return [...ALL_BS_LANGS];
  const seen = new Set();
  const out = [];
  for (const v of raw) {
    const k = String(v || '').toLowerCase() === 'python' ? 'py' : String(v || '').toLowerCase();
    if (VALID_BS_LANGS.has(k) && !seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

export function sanitizeObjectMap(obj) {
  const out = {};
  if (!isPlainObj(obj)) return out;
  for (const k of Object.keys(obj)) {
    if (isSafeKey(k)) out[k] = obj[k];
  }
  return out;
}

export function sanitizeReadSheets(obj) {
  const out = {};
  if (!isPlainObj(obj)) return out;
  for (const k of Object.keys(obj)) {
    if (!isSafeKey(k)) continue;
    const v = obj[k];
    if (v === 2) out[k] = 2;
    else if (v === 1 || v === true) out[k] = 1;
  }
  return out;
}

export function sanitizeDrillHistory(obj) {
  const out = {};
  if (!isPlainObj(obj)) return out;
  for (const lvlId of Object.keys(obj)) {
    if (!isSafeKey(lvlId)) continue;
    const arr = obj[lvlId];
    if (!Array.isArray(arr)) continue;
    const cleaned = [];
    for (const e of arr) {
      if (!isPlainObj(e)) continue;
      if (typeof e.ms !== 'number' || !Number.isFinite(e.ms) || e.ms <= 0) continue;
      if (!VALID_LANGS.has(e.lang)) continue;
      const solved = Math.max(0, Math.trunc(Number(e.solved) || 0));
      const total = Math.trunc(Number(e.total) || 0);
      const at = Math.trunc(Number(e.at) || 0);
      if (total <= 0 || at <= 0) continue;
      cleaned.push({ ms: Math.round(e.ms), lang: e.lang, solved, total, at });
    }
    cleaned.sort((a, b) => b.at - a.at);
    if (cleaned.length > 0) out[lvlId] = cleaned.slice(0, MAX_DRILL_HISTORY);
  }
  return out;
}

export function buildSavePayload() {
  return JSON.stringify({
    schemaVersion: 2,
    dark: state.dark,
    lang: state.lang,
    miniLang: state.miniLang,
    solved: state.solved,
    bestTimes: state.bestTimes,
    qTimes: state.qTimes,
    readSheets: state.readSheets,
    selectedLangs: state.selectedLangs,
    drillHistory: state.drillHistory,
    buffers: state.buffers,
    miniBufferC: state.miniBufferC,
    miniBufferJs: state.miniBufferJs,
    miniBufferCpp: state.miniBufferCpp,
    miniBufferJava: state.miniBufferJava,
    miniBufferPy: state.miniBufferPy,
    settings: state.settings,
  });
}

export function buildCompactBuffers() {
  const out = {};
  const langKeys = ['c', 'js', 'cpp', 'java', 'py'];
  for (const lvlId of Object.keys(state.buffers || {})) {
    if (!isSafeKey(lvlId)) continue;
    const lvlBuf = state.buffers[lvlId];
    if (!isPlainObj(lvlBuf)) continue;
    const lvlStarters = starterCache[lvlId];
    const outLvl = {};
    let hasAnyLang = false;
    for (const k of langKeys) {
      const arr = lvlBuf[k];
      if (!Array.isArray(arr)) continue;
      const starters = lvlStarters && Array.isArray(lvlStarters[k]) ? lvlStarters[k] : null;
      const compact = new Array(arr.length);
      let lastEdited = -1;
      for (let i = 0; i < arr.length; i++) {
        const val = arr[i];
        const starter = starters ? starters[i] : undefined;
        if (typeof val === 'string' && val !== '' && val !== starter) {
          compact[i] = val;
          lastEdited = i;
        } else {
          compact[i] = null;
        }
      }
      if (lastEdited >= 0) {
        outLvl[k] = compact.slice(0, lastEdited + 1);
        hasAnyLang = true;
      }
    }
    if (hasAnyLang) out[lvlId] = outLvl;
  }
  return out;
}

// Cloud payload omits scratchpad buffers (miniBuffer*) and audio prefs so they stay local-only,
// and strips untouched starter code templates (already shipped in data/l*.json).
export function buildCloudPayload() {
  const s = state.settings || {};
  return JSON.stringify({
    schemaVersion: 2,
    dark: state.dark,
    lang: state.lang,
    solved: state.solved,
    bestTimes: state.bestTimes,
    qTimes: state.qTimes,
    readSheets: state.readSheets,
    selectedLangs: state.selectedLangs,
    drillHistory: state.drillHistory,
    buffers: buildCompactBuffers(),
    settings: {
      fontSize: s.fontSize,
      tabWidth: s.tabWidth,
      spacesForTab: s.spacesForTab,
      lineWrap: s.lineWrap,
      lineNumbers: s.lineNumbers,
      smartIndent: s.smartIndent,
      bracketCompletion: s.bracketCompletion,
    },
  });
}

export function migrateTimeMaps() {
  for (const lvlId of Object.keys(state.bestTimes)) {
    const v = state.bestTimes[lvlId];
    if (typeof v === 'number') {
      state.bestTimes[lvlId] = { c: v };
    } else if (!v || typeof v !== 'object') {
      delete state.bestTimes[lvlId];
    }
  }
  for (const cid of Object.keys(state.qTimes)) {
    const v = state.qTimes[cid];
    if (v && typeof v === 'object' && typeof v.bestMs === 'number' && !v.c && !v.python) {
      state.qTimes[cid] = { c: { bestMs: v.bestMs, lastMs: v.lastMs } };
    }
  }
}

export function getLevelBestMs(levelId, lang = state.lang) {
  const entry = state.bestTimes[levelId];
  if (!entry) return null;
  if (typeof entry === 'number') return lang === 'c' ? entry : null;
  return typeof entry[lang] === 'number' ? entry[lang] : null;
}

export function setLevelBestMs(levelId, lang, ms) {
  if (!state.bestTimes[levelId] || typeof state.bestTimes[levelId] !== 'object') {
    state.bestTimes[levelId] = {};
  }
  state.bestTimes[levelId][lang] = ms;
}

export function getQuestionBestMs(codeId, lang = state.lang) {
  const entry = state.qTimes[codeId];
  if (!entry || typeof entry !== 'object') return null;
  const sub = entry[lang];
  return sub && typeof sub.bestMs === 'number' ? sub.bestMs : null;
}

export function setQuestionTime(codeId, lang, ms) {
  if (!state.qTimes[codeId] || typeof state.qTimes[codeId] !== 'object') {
    state.qTimes[codeId] = {};
  }
  const prev = state.qTimes[codeId][lang];
  state.qTimes[codeId][lang] = {
    bestMs: (prev && typeof prev.bestMs === 'number') ? Math.min(prev.bestMs, ms) : ms,
    lastMs: ms,
  };
}

export function applySavedObject(saved) {
  if (!saved || typeof saved !== 'object') return;
  if (typeof saved.dark === 'boolean') {
    state.dark = saved.dark;
    document.documentElement.setAttribute('data-theme', state.dark ? 'dark' : 'light');
    const tc = $('themeColorMeta');
    if (tc) tc.content = state.dark ? '#181817' : '#f6f3eb';
  }
  if (saved.lang === 'c' || saved.lang === 'js' || saved.lang === 'cpp' || saved.lang === 'java' || saved.lang === 'python') state.lang = saved.lang;
  if (saved.miniLang === 'c' || saved.miniLang === 'js' || saved.miniLang === 'cpp' || saved.miniLang === 'java' || saved.miniLang === 'python') state.miniLang = saved.miniLang;
  if (isPlainObj(saved.solved)) state.solved = sanitizeObjectMap(saved.solved);
  if (isPlainObj(saved.bestTimes)) state.bestTimes = sanitizeObjectMap(saved.bestTimes);
  if (isPlainObj(saved.qTimes)) state.qTimes = sanitizeObjectMap(saved.qTimes);
  if (isPlainObj(saved.readSheets)) state.readSheets = sanitizeReadSheets(saved.readSheets);
  if (Array.isArray(saved.selectedLangs)) state.selectedLangs = sanitizeSelectedLangs(saved.selectedLangs);
  if (isPlainObj(saved.drillHistory)) state.drillHistory = sanitizeDrillHistory(saved.drillHistory);
  if (isPlainObj(saved.buffers)) state.buffers = sanitizeObjectMap(saved.buffers);
  for (const key of ['miniBufferC', 'miniBufferJs', 'miniBufferCpp', 'miniBufferJava', 'miniBufferPy']) {
    if (typeof saved[key] === 'string') state[key] = saved[key];
  }
  if (isPlainObj(saved.settings)) sanitizeSettings(saved.settings);
  migrateTimeMaps();
}

export async function loadSavedState() {
  try {
    const saved = await window.axiomLoadState();
    applySavedObject(saved);
  } catch (_) {}
}

export function formatTimeHMS(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatCompactTime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

export function firstUnsolvedIdx(levelId, total) {
  const solvedArr = Array.isArray(state.solved[levelId]) ? state.solved[levelId] : [];
  for (let i = 0; i < total; i++) {
    if (!solvedArr[i]) return i;
  }
  return 0;
}
