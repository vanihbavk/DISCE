'use strict';

const PYODIDE_BASE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';

const DEC = new TextDecoder('utf-8');

let pyodide = null;
let pyReadyPromise = null;
const testsByLevel = new Map();

let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedTestCode = null;
let cachedFreeCode = null;

const PY_HARNESS = `
import sys, io, traceback
sys.setrecursionlimit(20000)

def _axiom_check(code_str):
    try:
        compile(code_str, "solution.py", "exec")
        return ""
    except SyntaxError as e:
        return "".join(traceback.format_exception_only(type(e), e)).strip()

class _NeedsInput(Exception):
    pass

class _InteractiveStdin(io.StringIO):
    def __init__(self, text, interactive=False, eof=False):
        super().__init__(text)
        self._interactive = interactive
        self._eof = eof

    def readline(self, size=-1):
        if self._interactive and not self._eof and self.tell() >= len(self.getvalue()):
            raise _NeedsInput()
        return super().readline(size)

    def read(self, size=-1):
        if self._interactive and not self._eof and self.tell() >= len(self.getvalue()):
            raise _NeedsInput()
        return super().read(size)

def _axiom_exec(code_str, stdin_str, interactive=False, eof=False):
    old_in, old_out, old_err = sys.stdin, sys.stdout, sys.stderr
    sys.stdin = _InteractiveStdin(stdin_str, interactive, eof) if interactive else io.StringIO(stdin_str)
    out_buf = io.StringIO()
    err_buf = io.StringIO()
    sys.stdout = out_buf
    sys.stderr = err_buf
    ns = {"__name__": "__main__"}
    rc = 0
    needs_input = False
    try:
        compiled = compile(code_str, "solution.py", "exec")
        exec(compiled, ns)
    except _NeedsInput:
        needs_input = True
        rc = None
    except SystemExit as e:
        if e.code is None:
            rc = 0
        elif isinstance(e.code, int):
            rc = e.code
        else:
            print(e.code, file=err_buf)
            rc = 1
    except Exception:
        traceback.print_exc(file=err_buf)
        rc = 1
    finally:
        sys.stdin, sys.stdout, sys.stderr = old_in, old_out, old_err
    return [rc, out_buf.getvalue(), err_buf.getvalue(), needs_input]
`;

async function ensurePyodide() {
  if (pyReadyPromise) return pyReadyPromise;
  pyReadyPromise = (async () => {
    const { loadPyodide } = await import(PYODIDE_BASE + 'pyodide.mjs');
    pyodide = await loadPyodide({
      indexURL: PYODIDE_BASE,
    });
    await pyodide.runPythonAsync(PY_HARNESS);
  })();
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
  const lines = s.split('\n').map((l) => l.replace(/[ \t\r]+$/g, ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

function checkSyntax(codeStr) {
  const fn = pyodide.globals.get('_axiom_check');
  try {
    return fn(codeStr);
  } finally {
    fn.destroy();
  }
}

function execPython(codeStr, stdinStr, interactive = false, eof = false) {
  const fn = pyodide.globals.get('_axiom_exec');
  const resProxy = fn(codeStr, stdinStr, interactive, eof);
  try {
    const arr = resProxy.toJs({ create_proxies: false });
    return { exit_code: arr[0], stdout_str: arr[1], stderr_str: arr[2], needs_input: !!arr[3] };
  } finally {
    resProxy.destroy();
    fn.destroy();
  }
}

self.onmessage = async (ev) => {
  const { id, type } = ev.data;
  try {
    await ensurePyodide();

    if (type === 'compileQuestion') {
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q) {
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID.', testCount: 0 } });
        return;
      }
      const userErr = checkSyntax(ev.data.src);
      if (userErr) {
        cachedTestLevelId = null;
        cachedTestQid = null;
        cachedTestCode = null;
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: userErr, testCount: q.tests.length } });
        return;
      }
      const fullPy = ev.data.src + '\n\n' + q.py_driver_code + '\n';
      const fullErr = checkSyntax(fullPy);
      if (fullErr) {
        cachedTestLevelId = null;
        cachedTestQid = null;
        cachedTestCode = null;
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
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestCode) {
        self.postMessage({ id, ok: true, res: { passed: false, status: 'RE', stderr_str: 'No code loaded.' } });
        return;
      }
      const pair = q.tests[ev.data.idx];
      const inp = xorDecodeB64(pair[0], 0x5A);
      const exp = xorDecodeB64(pair[1], 0x3D);
      const t0 = performance.now();
      const run = execPython(cachedTestCode, inp);
      const elapsed_ms = Math.round(performance.now() - t0);
      const actual = normalizeOutput(run.stdout_str);
      const passed = run.exit_code === 0 && actual === exp;
      const status = passed ? 'AC' : (run.exit_code !== 0 ? 'RE' : 'WA');
      const isSample = ev.data.idx === 0;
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
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestCode) {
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
      if (cachedFreeCode == null) {
        self.postMessage({ id, ok: true, res: { exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const t0 = performance.now();
      const run = execPython(cachedFreeCode, ev.data.stdinStr || '', !!ev.data.interactive, !!ev.data.eof);
      const elapsed_ms = Math.round(performance.now() - t0);
      self.postMessage({ id, ok: true, res: { ...run, elapsed_ms } });
      return;
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
