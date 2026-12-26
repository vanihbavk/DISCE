'use strict';

importScripts('./worker_common.js');

// Capture all required worker/runtime references in closure BEFORE locking down self.
const workerPostMessage = self.postMessage.bind(self);
const NativeFunction = Function;
const nativeHasOwn = Object.hasOwn || ((o, k) => Object.prototype.hasOwnProperty.call(o, k));
const nativePerfNow = performance.now.bind(performance);

const {
  MAX_STDOUT,
  MAX_STDERR,
  XOR_IN,
  XOR_OUT,
  ensureLevelTests,
  createDriverLoader,
  xorDecodeB64,
  normalizeOutput,
  outputsMatch,
  shapeTestResult,
  shapeCustomResult,
  shapeFreestyleResult,
  createLiveStdin,
} = self.DISCE_WORKER;

const ensureJsDrivers = createDriverLoader('JS', './tests/lang/js');

// Private unforgeable symbol for process.exit()
const DISCE_EXIT = Symbol('DISCE_EXIT');

// Detect engine-specific line offset for `new Function(..., '"use strict";\n' + code)`
const FUNC_LINE_OFFSET = (() => {
  try {
    new NativeFunction('"use strict";\nthrow new Error("probe");')();
  } catch (e) {
    const m = String((e && e.stack) || '').match(/(?:<anonymous>|Function|eval):(\d+):\d+/);
    if (m) return Math.max(0, Number(m[1]) - 1);
  }
  return 2;
})();

class NeedsInputError extends Error {
  constructor() {
    super('NEEDS_INPUT');
  }
}

let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedTestFn = null;
let cachedTestUserLines = 0;
let cachedFreeFn = null;

function clearTestCache() {
  cachedTestLevelId = null;
  cachedTestQid = null;
  cachedTestFn = null;
  cachedTestUserLines = 0;
}

const MAX_FORMAT_CHARS = MAX_STDOUT;

function formatValue(val, seen = new WeakSet(), depth = 0, budget = { left: MAX_FORMAT_CHARS }) {
  if (budget.left <= 0) return '';
  if (val === null) { budget.left -= 4; return 'null'; }
  if (val === undefined) { budget.left -= 9; return 'undefined'; }
  const t = typeof val;
  if (t === 'string') {
    const out = depth === 0 ? val : JSON.stringify(val);
    if (out.length > budget.left) {
      const sliced = out.slice(0, budget.left);
      budget.left = 0;
      return sliced;
    }
    budget.left -= out.length;
    return out;
  }
  if (t === 'bigint') {
    const out = depth === 0 ? val.toString() : `${val.toString()}n`;
    budget.left -= out.length;
    return out;
  }
  if (t === 'number') {
    const out = Number.isNaN(val) ? 'NaN' : (val === Infinity ? 'Infinity' : (val === -Infinity ? '-Infinity' : String(val)));
    budget.left -= out.length;
    return out;
  }
  if (t === 'boolean' || t === 'symbol') {
    const out = String(val);
    budget.left -= out.length;
    return out;
  }
  if (t === 'function') {
    const out = `[Function: ${val.name || 'anonymous'}]`;
    budget.left -= out.length;
    return out;
  }

  if (val instanceof Date) {
    const out = Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString();
    budget.left -= out.length;
    return out;
  }
  if (val instanceof RegExp) {
    const out = val.toString();
    budget.left -= out.length;
    return out;
  }
  if (val instanceof Error) {
    const out = val.stack || `${val.name}: ${val.message}`;
    budget.left -= out.length;
    return out;
  }

  if (seen.has(val)) { budget.left -= 10; return '[Circular]'; }
  seen.add(val);
  try {
    if (val instanceof Map) {
      const entries = [];
      let truncated = false;
      for (const [k, v] of val.entries()) {
        if (budget.left <= 0) { truncated = true; break; }
        entries.push(`${formatValue(k, seen, depth + 1, budget)} => ${formatValue(v, seen, depth + 1, budget)}`);
        budget.left -= 2;
      }
      if (truncated) entries.push('...');
      return `Map(${val.size}) { ${entries.join(', ')} }`;
    }
    if (val instanceof Set) {
      const items = [];
      let truncated = false;
      for (const v of val.values()) {
        if (budget.left <= 0) { truncated = true; break; }
        items.push(formatValue(v, seen, depth + 1, budget));
        budget.left -= 2;
      }
      if (truncated) items.push('...');
      return `Set(${val.size}) { ${items.join(', ')} }`;
    }
    if (Array.isArray(val)) {
      const items = [];
      let truncated = false;
      for (let i = 0; i < val.length; i++) {
        if (budget.left <= 0) { truncated = true; break; }
        items.push(formatValue(val[i], seen, depth + 1, budget));
        budget.left -= 2;
      }
      if (truncated) items.push('...');
      return `[${items.join(', ')}]`;
    }
    const keys = Object.keys(val);
    if (keys.length === 0) { budget.left -= 2; return '{}'; }
    const pairs = [];
    let truncated = false;
    for (let i = 0; i < keys.length; i++) {
      if (budget.left <= 0) { truncated = true; break; }
      const k = keys[i];
      budget.left -= k.length + 2;
      pairs.push(`${k}: ${formatValue(val[k], seen, depth + 1, budget)}`);
      budget.left -= 2;
    }
    if (truncated) pairs.push('...');
    return `{ ${pairs.join(', ')} }`;
  } catch (_) {
    return String(val);
  } finally {
    seen.delete(val);
  }
}

function formatArgs(args) {
  const budget = { left: MAX_FORMAT_CHARS };
  const parts = [];
  for (let i = 0; i < args.length; i++) {
    if (budget.left <= 0) break;
    parts.push(formatValue(args[i], new WeakSet(), 0, budget));
    budget.left -= 1;
  }
  return parts.join(' ');
}

const SANDBOX_PARAMS = [
  'console',
  'readAll',
  'readLine',
  'require',
  'process',
  'self',
  'globalThis',
  'postMessage',
  'onmessage',
  'close',
  'fetch',
  'importScripts',
  'Function',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'BroadcastChannel',
  'indexedDB',
  'FileReaderSync',
  'Worker',
  'SharedWorker',
  'ServiceWorker',
  'SharedArrayBuffer',
  'Atomics',
  'caches',
  'navigator',
  'location',
  'WebAssembly',
];

const SANDBOX_UNDEFINED_ARGS = new Array(SANDBOX_PARAMS.length - 5).fill(undefined);

function formatUserError(err, maxUserLine = 0) {
  if (!err || typeof err !== 'object') return String(err);
  const header = err.name ? `${err.name}: ${err.message || ''}` : String(err);
  if (!err.stack) return header;
  const lines = String(err.stack).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && !/^\s*at\s/.test(line) && !/@/.test(line)) {
      out.push(line);
      continue;
    }
    // Stop at the worker execution boundary so internal worker frames are stripped.
    if (/\b(?:execJs|handleMessage)\b/.test(line)) break;
    if (/(?:js_worker\.js|worker_common\.js)/i.test(line) && !/<anonymous>|Function/i.test(line)) {
      continue;
    }
    // Clean V8's `eval at compileJs (...), ` prefix before remapping coordinates.
    let remapped = line.replace(/eval at compileJs \([^)]*\),\s*/g, '');
    remapped = remapped.replace(/(?:<anonymous>|Function|eval):(\d+):(\d+)/g, (_, ln, col) => {
      const userLn = Math.max(1, Number(ln) - FUNC_LINE_OFFSET);
      if (maxUserLine > 0 && userLn > maxUserLine) {
        return `driver.js:${userLn - maxUserLine}:${col}`;
      }
      return `solution.js:${userLn}:${col}`;
    });
    out.push(remapped);
  }
  return out.length > 0 ? out.join('\n') : header;
}

function compileJs(codeStr) {
  try {
    // Compile directly in strict mode without an IIFE wrapper so user code
    // cannot break out of a wrapper with unbalanced braces/parens.
    const fn = new NativeFunction(...SANDBOX_PARAMS, `"use strict";\n${String(codeStr || '')}`);
    return { ok: true, fn, log: '' };
  } catch (err) {
    return {
      ok: false,
      fn: null,
      log: String((err && err.message) || err),
    };
  }
}

function execJs(fn, stdinStr, interactive = false, eof = false, live = null, maxUserLine = 0) {
  const text = String(stdinStr || '');
  let pos = 0;
  let stdout = '';
  let stderr = '';

  const appendOut = (s) => {
    const str = String(s);
    if (stdout.length < MAX_STDOUT) {
      const slice = str.slice(0, MAX_STDOUT - stdout.length);
      stdout += slice;
      if (live && slice) workerPostMessage({ type: 'term_stream', id: live.id, stream: 'stdout', text: slice });
    }
  };
  const appendErr = (s) => {
    const str = String(s);
    if (stderr.length < MAX_STDERR) {
      const slice = str.slice(0, MAX_STDERR - stderr.length);
      stderr += slice;
      if (live && slice) workerPostMessage({ type: 'term_stream', id: live.id, stream: 'stderr', text: slice });
    }
  };

  const sandboxConsole = {
    log: (...args) => appendOut(formatArgs(args) + '\n'),
    info: (...args) => appendOut(formatArgs(args) + '\n'),
    debug: (...args) => appendOut(formatArgs(args) + '\n'),
    dir: (obj) => appendOut(formatValue(obj, new WeakSet(), 1) + '\n'),
    warn: (...args) => appendErr(formatArgs(args) + '\n'),
    error: (...args) => appendErr(formatArgs(args) + '\n'),
    assert: (cond, ...args) => {
      if (!cond) {
        appendErr('Assertion failed' + (args.length ? ': ' + formatArgs(args) : '') + '\n');
      }
    },
  };

  const readAll = () => {
    if (live) return live.stdin.readAllStr();
    if (interactive && !eof) {
      throw new NeedsInputError();
    }
    const rest = text.slice(pos);
    pos = text.length;
    return rest;
  };

  const readLine = () => {
    if (live) return live.stdin.readLineStr();
    if (pos >= text.length) {
      if (interactive && !eof) throw new NeedsInputError();
      return null;
    }
    const nl = text.indexOf('\n', pos);
    let line;
    if (nl === -1) {
      line = text.slice(pos);
      pos = text.length;
    } else {
      line = text.slice(pos, nl);
      pos = nl + 1;
    }
    return line.endsWith('\r') ? line.slice(0, -1) : line;
  };

  const sandboxProcess = {
    stdout: { write: (s) => { appendOut(s); return true; } },
    stderr: { write: (s) => { appendErr(s); return true; } },
    stdin: { fd: 0 },
    exit: (code = 0) => {
      const e = new Error('__DISCE_EXIT__');
      e[DISCE_EXIT] = Number(code) || 0;
      throw e;
    },
  };

  const sandboxRequire = (mod) => {
    if (mod === 'fs' || mod === 'node:fs') {
      return {
        readFileSync(target) {
          if (target === 0 || target === '/dev/stdin') return readAll();
          throw new Error(`Unsupported fs.readFileSync target "${target}". Use 0 or '/dev/stdin' (or readAll()).`);
        },
      };
    }
    throw new Error(`Module "${mod}" is not available in the browser JS sandbox. Only fs.readFileSync(0) is supported.`);
  };

  const t0 = nativePerfNow();
  let exitCode = 0;
  let needsInput = false;
  try {
    fn.call(
      undefined,
      sandboxConsole,
      readAll,
      readLine,
      sandboxRequire,
      sandboxProcess,
      ...SANDBOX_UNDEFINED_ARGS
    );
  } catch (err) {
    if (err && typeof err === 'object' && nativeHasOwn(err, DISCE_EXIT) && typeof err[DISCE_EXIT] === 'number') {
      exitCode = err[DISCE_EXIT];
    } else if (err instanceof NeedsInputError) {
      needsInput = true;
      exitCode = null;
    } else {
      exitCode = 1;
      appendErr(formatUserError(err, maxUserLine) + '\n');
    }
  }
  const elapsed_ms = Math.round(nativePerfNow() - t0);
  return {
    needs_input: needsInput,
    exit_code: exitCode,
    stdout_str: stdout,
    stderr_str: stderr,
    elapsed_ms,
    streamed: Boolean(live),
  };
}

async function handleMessage(ev) {
  const { id, type } = ev.data || {};
  try {
    if (type === 'warmup') {
      workerPostMessage({ id, ok: true, res: { warmed: true } });
      return;
    }

    if (type === 'compileQuestion') {
      const [testsMap, drvMap] = await Promise.all([
        ensureLevelTests(ev.data.levelId),
        ensureJsDrivers(ev.data.levelId),
      ]);
      const q = testsMap.get(ev.data.qid);
      const drv = drvMap.get(ev.data.qid);
      if (!q || !drv) {
        clearTestCache();
        workerPostMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID or missing JS driver.', testCount: 0 } });
        return;
      }
      const userSrc = String(ev.data.src || '');
      const userComp = compileJs(userSrc);
      if (!userComp.ok) {
        clearTestCache();
        workerPostMessage({ id, ok: true, res: { compiled: false, compiler_log: userComp.log, testCount: q.tests.length } });
        return;
      }
      const fullComp = compileJs(userSrc + '\n\n' + drv + '\n');
      if (!fullComp.ok) {
        clearTestCache();
        workerPostMessage({ id, ok: true, res: { compiled: false, compiler_log: fullComp.log, testCount: q.tests.length } });
        return;
      }
      cachedTestLevelId = ev.data.levelId;
      cachedTestQid = q.id;
      cachedTestFn = fullComp.fn;
      cachedTestUserLines = userSrc.split('\n').length;
      workerPostMessage({ id, ok: true, res: { compiled: true, compiler_log: '', testCount: q.tests.length } });
      return;
    }

    if (type === 'runQuestionTest') {
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestFn) {
        workerPostMessage({ id, ok: true, res: { passed: false, status: 'RE', stderr_str: 'No code loaded.' } });
        return;
      }
      const idx = ev.data.idx;
      if (!Number.isInteger(idx) || idx < 0 || idx >= q.tests.length) {
        workerPostMessage({ id, ok: true, res: { passed: false, status: 'RE', stderr_str: 'Invalid test index.' } });
        return;
      }
      const pair = q.tests[idx];
      const inp = xorDecodeB64(pair[0], XOR_IN);
      const exp = xorDecodeB64(pair[1], XOR_OUT);
      const run = execJs(cachedTestFn, inp, false, false, null, cachedTestUserLines);
      const actual = normalizeOutput(run.stdout_str);
      const passed = run.exit_code === 0 && outputsMatch(actual, exp);
      workerPostMessage({
        id,
        ok: true,
        res: shapeTestResult({
          passed,
          exitCode: run.exit_code,
          elapsedMs: run.elapsed_ms,
          stderr: run.stderr_str,
          isSample: idx === 0,
          inp,
          exp,
          actual,
        }),
      });
      return;
    }

    if (type === 'runQuestionCustom') {
      if (cachedTestLevelId !== ev.data.levelId || cachedTestQid !== ev.data.qid || !cachedTestFn) {
        workerPostMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const inp = String(ev.data.customStdin || '');
      const run = execJs(cachedTestFn, inp, false, false, null, cachedTestUserLines);
      workerPostMessage({
        id,
        ok: true,
        res: shapeCustomResult({
          exitCode: run.exit_code,
          elapsedMs: run.elapsed_ms,
          stdout: run.stdout_str,
          stderr: run.stderr_str,
        }),
      });
      return;
    }

    if (type === 'compileFreestyle') {
      const comp = compileJs(ev.data.code);
      if (!comp.ok) {
        cachedFreeFn = null;
        workerPostMessage({ id, ok: true, res: { compiled: false, compiler_log: comp.log } });
        return;
      }
      cachedFreeFn = comp.fn;
      workerPostMessage({ id, ok: true, res: { compiled: true, compiler_log: '' } });
      return;
    }

    if (type === 'runFreestyle') {
      if (!cachedFreeFn) {
        workerPostMessage({
          id,
          ok: true,
          res: shapeFreestyleResult({
            status: 'RE',
            exitCode: -1,
            stderr: 'No code loaded.',
          }),
        });
        return;
      }
      const live = ev.data.sab ? { id, stdin: createLiveStdin(ev.data.sab, id) } : null;
      const run = execJs(cachedFreeFn, ev.data.stdinStr || '', !!ev.data.interactive, !!ev.data.eof, live);
      workerPostMessage({
        id,
        ok: true,
        res: shapeFreestyleResult({
          streamed: run.streamed,
          needsInput: run.needs_input,
          exitCode: run.exit_code,
          elapsedMs: run.elapsed_ms,
          stdout: run.stdout_str,
          stderr: run.stderr_str,
        }),
      });
      return;
    }

    workerPostMessage({ id, ok: false, error: 'Unknown message type: ' + type });
  } catch (err) {
    workerPostMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
}

// Register listener before locking down WorkerGlobalScope globals.
self.addEventListener('message', handleMessage);

(function lockdownWorkerGlobals() {
  const DANGEROUS_GLOBALS = [
    'DISCE_WORKER',
    'postMessage',
    'onmessage',
    'addEventListener',
    'removeEventListener',
    'dispatchEvent',
    'close',
    'importScripts',
    'fetch',
    'XMLHttpRequest',
    'WebSocket',
    'EventSource',
    'BroadcastChannel',
    'indexedDB',
    'FileReaderSync',
    'caches',
    'navigator',
    'WebAssembly',
    'Worker',
    'SharedWorker',
    'ServiceWorker',
    'SharedArrayBuffer',
    'Atomics',
    'openDatabase',
    'webkitRequestFileSystem',
    'requestFileSystem',
  ];

  // Lock on self so even indirect eval / constructor-chain escapes cannot reach them.
  for (const name of DANGEROUS_GLOBALS) {
    try {
      Object.defineProperty(self, name, {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch (_) {
      try { delete self[name]; } catch (_) {}
      try { self[name] = undefined; } catch (_) {}
    }
  }

  // Also neutralize configurable bindings along WorkerGlobalScope prototype chain.
  let proto = Object.getPrototypeOf(self);
  while (proto && proto !== Object.prototype) {
    for (const name of DANGEROUS_GLOBALS) {
      try {
        const desc = Object.getOwnPropertyDescriptor(proto, name);
        if (desc && desc.configurable) {
          delete proto[name];
        }
      } catch (_) {}
    }
    proto = Object.getPrototypeOf(proto);
  }
})();
