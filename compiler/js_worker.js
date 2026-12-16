'use strict';

const DEC = new TextDecoder('utf-8');
const MAX_STDOUT = 262144;
const MAX_STDERR = 65536;

class NeedsInputError extends Error {
  constructor() {
    super('NEEDS_INPUT');
  }
}

const testsByLevel = new Map();
const jsDriversByLevel = new Map();

let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedTestFn = null;
let cachedFreeFn = null;

async function ensureLevelTests(levelId) {
  if (testsByLevel.has(levelId)) return testsByLevel.get(levelId);
  const res = await fetch(`./tests/${encodeURIComponent(levelId)}.json`);
  if (!res.ok) throw new Error(`Failed to load tests for ${levelId}`);
  const testsJson = await res.json();
  const map = new Map();
  for (const q of testsJson) map.set(q.id, q);
  testsByLevel.set(levelId, map);
  return map;
}

async function ensureJsDrivers(levelId) {
  if (jsDriversByLevel.has(levelId)) return jsDriversByLevel.get(levelId);
  const res = await fetch(`./tests/lang/js/${encodeURIComponent(levelId)}.json`);
  if (!res.ok) throw new Error(`Failed to load JS drivers for ${levelId}`);
  const arr = await res.json();
  const map = new Map();
  for (const q of arr) map.set(q.id, q.driver_code);
  jsDriversByLevel.set(levelId, map);
  return map;
}

function xorDecodeB64(b64, key) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; ++i) bytes[i] = bin.charCodeAt(i) ^ key;
  return DEC.decode(bytes);
}

function normalizeOutput(s) {
  const lines = s.split('\n').map((l) => l.replace(/[ \t\r]+$/g, ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

function formatArgs(args) {
  return args.map((a) => {
    if (typeof a === 'string') return a;
    if (a === null) return 'null';
    if (a === undefined) return 'undefined';
    if (typeof a === 'object') {
      try { return JSON.stringify(a); } catch (_) { return String(a); }
    }
    return String(a);
  }).join(' ');
}

function compileJs(codeStr) {
  try {
    const fn = new Function(
      'console',
      'readAll',
      'readLine',
      `"use strict";\n${codeStr}\n`
    );
    return { ok: true, fn, log: '' };
  } catch (err) {
    return {
      ok: false,
      fn: null,
      log: err && err.stack ? String(err.message || err) : String(err),
    };
  }
}

function execJs(fn, stdinStr, interactive = false, eof = false) {
  const text = String(stdinStr || '');
  let pos = 0;
  let stdout = '';
  let stderr = '';

  const appendOut = (s) => {
    if (stdout.length < MAX_STDOUT) {
      stdout += s.slice(0, MAX_STDOUT - stdout.length);
    }
  };
  const appendErr = (s) => {
    if (stderr.length < MAX_STDERR) {
      stderr += s.slice(0, MAX_STDERR - stderr.length);
    }
  };

  const sandboxConsole = {
    log: (...args) => appendOut(formatArgs(args) + '\n'),
    info: (...args) => appendOut(formatArgs(args) + '\n'),
    warn: (...args) => appendErr(formatArgs(args) + '\n'),
    error: (...args) => appendErr(formatArgs(args) + '\n'),
  };

  const readAll = () => {
    if (interactive && !eof && pos >= text.length) {
      throw new NeedsInputError();
    }
    const rest = text.slice(pos);
    pos = text.length;
    return rest;
  };

  const readLine = () => {
    if (pos >= text.length) {
      if (interactive && !eof) throw new NeedsInputError();
      return null;
    }
    const nl = text.indexOf('\n', pos);
    if (nl === -1) {
      if (interactive && !eof) throw new NeedsInputError();
      const line = text.slice(pos);
      pos = text.length;
      return line;
    }
    const line = text.slice(pos, nl);
    pos = nl + 1;
    return line;
  };

  const t0 = performance.now();
  let exitCode = 0;
  let needsInput = false;
  try {
    fn(sandboxConsole, readAll, readLine);
  } catch (err) {
    if (err instanceof NeedsInputError) {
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
  };
}

self.onmessage = async (ev) => {
  const { id, type } = ev.data;
  try {
    if (type === 'compileQuestion') {
      const [testsMap, drvMap] = await Promise.all([
        ensureLevelTests(ev.data.levelId),
        ensureJsDrivers(ev.data.levelId),
      ]);
      const q = testsMap.get(ev.data.qid);
      const drv = drvMap.get(ev.data.qid);
      if (!q || !drv) {
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID or missing JS driver.', testCount: 0 } });
        return;
      }
      const userCheck = compileJs(ev.data.src);
      if (!userCheck.ok) {
        cachedTestLevelId = null;
        cachedTestQid = null;
        cachedTestFn = null;
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: userCheck.log, testCount: q.tests.length } });
        return;
      }
      const fullComp = compileJs(ev.data.src + '\n\n' + drv + '\n');
      if (!fullComp.ok) {
        cachedTestLevelId = null;
        cachedTestQid = null;
        cachedTestFn = null;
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
      const pair = q.tests[ev.data.idx];
      const inp = xorDecodeB64(pair[0], 0x5A);
      const exp = xorDecodeB64(pair[1], 0x3D);
      const run = execJs(cachedTestFn, inp);
      const actual = normalizeOutput(run.stdout_str);
      const passed = run.exit_code === 0 && actual === exp;
      const status = passed ? 'AC' : (run.exit_code !== 0 ? 'RE' : 'WA');
      const isSample = ev.data.idx === 0;
      const res = {
        passed,
        status,
        exit_code: run.exit_code,
        elapsed_ms: run.elapsed_ms,
        stderr_str: (run.stderr_str || '').slice(0, 1000),
        is_sample: isSample,
      };
      if (isSample) {
        res.stdin = inp;
        res.expected = exp;
        res.actual = actual;
      }
      self.postMessage({ id, ok: true, res });
      return;
    }

    if (type === 'runQuestionCustom') {
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestFn) {
        self.postMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const inp = String(ev.data.customStdin || '');
      const run = execJs(cachedTestFn, inp);
      const status = run.exit_code !== 0 ? 'RE' : 'OK';
      self.postMessage({
        id,
        ok: true,
        res: {
          status,
          exit_code: run.exit_code,
          elapsed_ms: run.elapsed_ms,
          stdout_str: run.stdout_str,
          stderr_str: (run.stderr_str || '').slice(0, 2000),
        },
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
      const run = execJs(cachedFreeFn, ev.data.stdinStr || '', !!ev.data.interactive, !!ev.data.eof);
      self.postMessage({ id, ok: true, res: run });
      return;
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
