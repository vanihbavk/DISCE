'use strict';

const PYODIDE_BASE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';

const DEC = new TextDecoder('utf-8');
const MAX_STDOUT = 262144;
const MAX_STDERR = 65536;
const XOR_IN = 0x5A;
const XOR_OUT = 0x3D;

const VALID_TYPES = new Set([
  'warmup',
  'compileQuestion',
  'runQuestionTest',
  'runQuestionCustom',
  'compileFreestyle',
  'runFreestyle',
]);

let pyodide = null;
let pyReadyPromise = null;
let pyCheckFn = null;
let pyExecFn = null;
const testsByLevel = new Map();

let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedTestCode = null;
let cachedFreeCode = null;

function clearTestCache() {
  cachedTestLevelId = null;
  cachedTestQid = null;
  cachedTestCode = null;
}

const PY_HARNESS = `
import sys, io, traceback

_MAX_STDOUT = ${MAX_STDOUT}
_MAX_STDERR = ${MAX_STDERR}

_disce_code_cache = {}

def _disce_compile(code_str):
    cached = _disce_code_cache.get(code_str)
    if cached is not None:
        return cached, ""
    try:
        compiled = compile(code_str, "solution.py", "exec")
        if len(_disce_code_cache) >= 8:
            _disce_code_cache.clear()
        _disce_code_cache[code_str] = compiled
        return compiled, ""
    except SyntaxError as e:
        return None, "".join(traceback.format_exception_only(type(e), e)).strip()

def _disce_check(code_str):
    _, err = _disce_compile(code_str)
    return err

class _NeedsInput(BaseException):
    pass

class _CappedStringIO(io.StringIO):
    def __init__(self, limit):
        super().__init__()
        self._limit = limit
        self._written = 0

    def write(self, s):
        if not s:
            return 0
        remaining = self._limit - self._written
        if remaining <= 0:
            return len(s)
        n = super().write(s[:remaining])
        self._written += n
        return len(s)

class _InteractiveStdin(io.StringIO):
    def __init__(self, text, eof=False):
        super().__init__(text)
        self._len = len(text)
        self._eof = eof

    def readline(self, size=-1):
        if size == 0:
            return ""
        if not self._eof and self.tell() >= self._len:
            raise _NeedsInput()
        return super().readline(size)

    def read(self, size=-1):
        if size == 0:
            return ""
        if not self._eof and self.tell() >= self._len:
            raise _NeedsInput()
        return super().read(size)

def _disce_exec(code_str, stdin_str, interactive=False, eof=False):
    old_in, old_out, old_err = sys.stdin, sys.stdout, sys.stderr
    old_limit = sys.getrecursionlimit()
    sys.setrecursionlimit(2000)
    sys.stdin = _InteractiveStdin(stdin_str, eof) if interactive else io.StringIO(stdin_str)
    out_buf = _CappedStringIO(_MAX_STDOUT)
    err_buf = _CappedStringIO(_MAX_STDERR)
    sys.stdout = out_buf
    sys.stderr = err_buf
    ns = {"__name__": "__main__"}
    rc = 0
    needs_input = False
    try:
        compiled, comp_err = _disce_compile(code_str)
        if compiled is None:
            err_buf.write(comp_err + "\\n")
            rc = 1
        else:
            exec(compiled, ns)
    except _NeedsInput:
        needs_input = True
        rc = None
    except SystemExit as e:
        if e.code is None:
            rc = 0
        elif isinstance(e.code, bool):
            rc = int(e.code)
        elif isinstance(e.code, int):
            rc = e.code
        else:
            print(e.code, file=err_buf)
            rc = 1
    except Exception:
        exc_type, exc_val, exc_tb = sys.exc_info()
        tb = exc_tb.tb_next if exc_tb and exc_tb.tb_next else exc_tb
        err_buf.write("".join(traceback.format_exception(exc_type, exc_val, tb)))
        rc = 1
    finally:
        sys.stdin, sys.stdout, sys.stderr = old_in, old_out, old_err
        sys.setrecursionlimit(old_limit)
    return [rc, out_buf.getvalue(), err_buf.getvalue(), needs_input]
`;

function resetPyodide() {
  if (pyCheckFn) {
    try { pyCheckFn.destroy(); } catch (_) {}
    pyCheckFn = null;
  }
  if (pyExecFn) {
    try { pyExecFn.destroy(); } catch (_) {}
    pyExecFn = null;
  }
  pyodide = null;
  pyReadyPromise = null;
}

async function ensurePyodide() {
  if (pyReadyPromise) return pyReadyPromise;
  pyReadyPromise = (async () => {
    const { loadPyodide } = await import(PYODIDE_BASE + 'pyodide.mjs');
    pyodide = await loadPyodide({
      indexURL: PYODIDE_BASE,
    });
    await pyodide.runPythonAsync(PY_HARNESS);
    pyCheckFn = pyodide.globals.get('_disce_check');
    pyExecFn = pyodide.globals.get('_disce_exec');
  })().catch((err) => {
    resetPyodide();
    throw err;
  });
  return pyReadyPromise;
}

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

function xorDecodeB64(b64, key) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; ++i) bytes[i] = bin.charCodeAt(i) ^ key;
  return DEC.decode(bytes);
}

function normalizeOutput(s) {
  const lines = String(s || '').split('\n').map((l) => l.replace(/[ \t\r]+$/g, ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

function checkSyntax(codeStr) {
  return pyCheckFn(codeStr);
}

function execPython(codeStr, stdinStr, interactive = false, eof = false) {
  let resProxy = null;
  try {
    resProxy = pyExecFn(codeStr, stdinStr, interactive, eof);
    const arr = resProxy.toJs({ create_proxies: false });
    return { exit_code: arr[0], stdout_str: arr[1], stderr_str: arr[2], needs_input: !!arr[3] };
  } finally {
    if (resProxy) resProxy.destroy();
  }
}

self.onmessage = async (ev) => {
  const { id, type } = ev.data || {};
  try {
    if (!VALID_TYPES.has(type)) {
      self.postMessage({ id, ok: false, error: 'Unknown message type: ' + type });
      return;
    }

    if (type === 'warmup') {
      await ensurePyodide();
      self.postMessage({ id, ok: true, res: { warmed: true } });
      return;
    }

    if (type === 'compileQuestion') {
      const [, testsMap] = await Promise.all([
        ensurePyodide(),
        ensureLevelTests(ev.data.levelId),
      ]);
      const q = testsMap.get(ev.data.qid);
      if (!q || !q.py_driver_code) {
        clearTestCache();
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID or missing Python driver.', testCount: 0 } });
        return;
      }
      const userErr = checkSyntax(ev.data.src);
      if (userErr) {
        clearTestCache();
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: userErr, testCount: q.tests.length } });
        return;
      }
      const fullPy = ev.data.src + '\n\n' + q.py_driver_code + '\n';
      const fullErr = checkSyntax(fullPy);
      if (fullErr) {
        clearTestCache();
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: fullErr, testCount: q.tests.length } });
        return;
      }
      cachedTestLevelId = ev.data.levelId;
      cachedTestQid = q.id;
      cachedTestCode = fullPy;
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: '', testCount: q.tests.length } });
      return;
    }

    if (type === 'runQuestionTest') {
      const [, testsMap] = await Promise.all([
        ensurePyodide(),
        ensureLevelTests(ev.data.levelId),
      ]);
      const q = testsMap.get(ev.data.qid);
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestCode) {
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
      const t0 = performance.now();
      const run = execPython(cachedTestCode, inp);
      const elapsed_ms = Math.round(performance.now() - t0);
      const actual = normalizeOutput(run.stdout_str);
      const passed = run.exit_code === 0 && actual === exp;
      const status = passed ? 'AC' : (run.exit_code !== 0 ? 'RE' : 'WA');
      const isSample = idx === 0;
      const res = {
        passed,
        status,
        exit_code: run.exit_code,
        elapsed_ms,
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
      await ensurePyodide();
      if (cachedTestLevelId !== ev.data.levelId || cachedTestQid !== ev.data.qid || !cachedTestCode) {
        self.postMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const inp = String(ev.data.customStdin || '');
      const t0 = performance.now();
      const run = execPython(cachedTestCode, inp);
      const elapsed_ms = Math.round(performance.now() - t0);
      const status = run.exit_code !== 0 ? 'RE' : 'OK';
      self.postMessage({
        id,
        ok: true,
        res: {
          status,
          exit_code: run.exit_code,
          elapsed_ms,
          stdout_str: run.stdout_str,
          stderr_str: (run.stderr_str || '').slice(0, 2000),
        },
      });
      return;
    }

    if (type === 'compileFreestyle') {
      await ensurePyodide();
      const err = checkSyntax(ev.data.code);
      if (err) {
        cachedFreeCode = null;
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: err } });
        return;
      }
      cachedFreeCode = ev.data.code;
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: '' } });
      return;
    }

    if (type === 'runFreestyle') {
      await ensurePyodide();
      if (cachedFreeCode == null) {
        self.postMessage({ id, ok: true, res: { exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const t0 = performance.now();
      const run = execPython(cachedFreeCode, String(ev.data.stdinStr || ''), !!ev.data.interactive, !!ev.data.eof);
      const elapsed_ms = Math.round(performance.now() - t0);
      self.postMessage({ id, ok: true, res: { ...run, elapsed_ms } });
      return;
    }
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (
      (typeof WebAssembly !== 'undefined' && err instanceof WebAssembly.RuntimeError) ||
      /unreachable|memory access out of bounds|table index is out of bounds|stack overflow|call stack size exceeded/i.test(msg)
    ) {
      resetPyodide();
    }
    self.postMessage({ id, ok: false, error: msg });
  }
};
