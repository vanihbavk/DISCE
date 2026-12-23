'use strict';

importScripts('./worker_common.js');

const {
  MAX_STDOUT,
  MAX_STDERR,
  XOR_IN,
  XOR_OUT,
  ensureLevelTests,
  createDriverLoader,
  xorDecodeB64,
  normalizeOutput,
  shapeTestResult,
  shapeCustomResult,
  createLiveStdin,
} = self.DISCE_WORKER;

class NeedsInputError extends Error {
  constructor() {
    super('NEEDS_INPUT');
  }
}

const ensureJsDrivers = createDriverLoader('JS', './tests/lang/js');

let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedTestFn = null;
let cachedFreeFn = null;

function clearTestCache() {
  cachedTestLevelId = null;
  cachedTestQid = null;
  cachedTestFn = null;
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

function compileJs(codeStr) {
  try {
    // Keep outer wrapper non-strict so `eval` is a valid parameter name that shadows global eval
    // in the inner strict-mode function scope.
    const fn = new Function(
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
      'eval',
      'XMLHttpRequest',
      'WebSocket',
      'Worker',
      'SharedArrayBuffer',
      'Atomics',
      'caches',
      'navigator',
      'location',
      `return (function() {\n"use strict";\n${codeStr}\n}).call(undefined);`
    );
    return { ok: true, fn, log: '' };
  } catch (err) {
    return {
      ok: false,
      fn: null,
      log: String((err && err.message) || err),
    };
  }
}

function execJs(fn, stdinStr, interactive = false, eof = false, live = null) {
  const text = String(stdinStr || '');
  let pos = 0;
  let stdout = '';
  let stderr = '';

  const appendOut = (s) => {
    const str = String(s);
    if (stdout.length < MAX_STDOUT) {
      const slice = str.slice(0, MAX_STDOUT - stdout.length);
      stdout += slice;
      if (live && slice) self.postMessage({ type: 'term_stream', id: live.id, stream: 'stdout', text: slice });
    }
  };
  const appendErr = (s) => {
    const str = String(s);
    if (stderr.length < MAX_STDERR) {
      const slice = str.slice(0, MAX_STDERR - stderr.length);
      stderr += slice;
      if (live && slice) self.postMessage({ type: 'term_stream', id: live.id, stream: 'stderr', text: slice });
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
    if (interactive && !eof && pos >= text.length) {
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
    exit: (code = 0) => { const e = new Error('__DISCE_EXIT__'); e._disceExit = Number(code) || 0; throw e; },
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

  const t0 = performance.now();
  let exitCode = 0;
  let needsInput = false;
  try {
    fn(
      sandboxConsole, readAll, readLine, sandboxRequire, sandboxProcess,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined
    );
  } catch (err) {
    if (err && typeof err._disceExit === 'number') {
      exitCode = err._disceExit;
    } else if (err instanceof NeedsInputError) {
      needsInput = true;
      exitCode = null;
    } else {
      exitCode = 1;
      appendErr((err && err.stack ? err.stack : String(err)) + '\n');
    }
  }
  const elapsed_ms = Math.round(performance.now() - t0);
  return {
    needs_input: needsInput,
    exit_code: exitCode,
    stdout_str: stdout,
    stderr_str: stderr,
    elapsed_ms,
    streamed: Boolean(live),
  };
}

self.onmessage = async (ev) => {
  const { id, type } = ev.data || {};
  try {
    if (type === 'warmup') {
      self.postMessage({ id, ok: true, res: { warmed: true } });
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
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID or missing JS driver.', testCount: 0 } });
        return;
      }
      const fullComp = compileJs(ev.data.src + '\n\n' + drv + '\n');
      if (!fullComp.ok) {
        clearTestCache();
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: fullComp.log, testCount: q.tests.length } });
        return;
      }
      cachedTestLevelId = ev.data.levelId;
      cachedTestQid = q.id;
      cachedTestFn = fullComp.fn;
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: '', testCount: q.tests.length } });
      return;
    }

    if (type === 'runQuestionTest') {
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestFn) {
        self.postMessage({ id, ok: true, res: { passed: false, status: 'RE', stderr_str: 'No code loaded.' } });
        return;
      }
      const idx = ev.data.idx;
      if (!Number.isInteger(idx) || idx < 0 || idx >= q.tests.length) {
        self.postMessage({ id, ok: true, res: { passed: false, status: 'RE', stderr_str: 'Invalid test index.' } });
        return;
      }
      const pair = q.tests[idx];
      const inp = xorDecodeB64(pair[0], XOR_IN);
      const exp = xorDecodeB64(pair[1], XOR_OUT);
      const run = execJs(cachedTestFn, inp);
      const actual = normalizeOutput(run.stdout_str);
      const passed = run.exit_code === 0 && actual === exp;
      self.postMessage({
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
        self.postMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const inp = String(ev.data.customStdin || '');
      const run = execJs(cachedTestFn, inp);
      self.postMessage({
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
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: comp.log } });
        return;
      }
      cachedFreeFn = comp.fn;
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: '' } });
      return;
    }

    if (type === 'runFreestyle') {
      if (!cachedFreeFn) {
        self.postMessage({ id, ok: true, res: { exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const live = ev.data.sab ? { id, stdin: createLiveStdin(ev.data.sab, id) } : null;
      const run = execJs(cachedFreeFn, ev.data.stdinStr || '', !!ev.data.interactive, !!ev.data.eof, live);
      self.postMessage({ id, ok: true, res: run });
      return;
    }

    self.postMessage({ id, ok: false, error: 'Unknown message type: ' + type });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
