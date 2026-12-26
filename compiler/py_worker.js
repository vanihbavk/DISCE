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
let pyExecLiveFn = null;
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
_STREAM_BATCH_THRESHOLD = 1024

_BLOCKED_MODS = frozenset({
    "js",
    "pyodide",
    "pyodide_js",
    "_pyodide",
    "micropip",
})

class _DisceImportGuard:
    def find_spec(self, fullname, path=None, target=None):
        root = fullname.split(".", 1)[0]
        if root in _BLOCKED_MODS:
            raise ImportError(f"Module '{fullname}' is not allowed in the browser Python sandbox.")
        return None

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

class _StdinBufferWrapper:
    def __init__(self, text_stdin):
        self._ts = text_stdin
        self._bbuf = b""

    def readable(self):
        return True

    def readline(self, size=-1):
        if size == 0:
            return b""
        if not self._bbuf:
            line = self._ts.readline()
            if not line:
                return b""
            self._bbuf = line.encode("utf-8")
        if size is not None and size > 0 and len(self._bbuf) > size:
            out = self._bbuf[:size]
            self._bbuf = self._bbuf[size:]
            return out
        out = self._bbuf
        self._bbuf = b""
        return out

    def read(self, size=-1):
        if size == 0:
            return b""
        if size is None or size < 0:
            rest = self._bbuf + self._ts.read().encode("utf-8")
            self._bbuf = b""
            return rest
        while len(self._bbuf) < size:
            line = self._ts.readline()
            if not line:
                break
            self._bbuf += line.encode("utf-8")
        out = self._bbuf[:size]
        self._bbuf = self._bbuf[size:]
        return out

    def readlines(self, hint=-1):
        lines = []
        total = 0
        while True:
            line = self.readline()
            if not line:
                break
            lines.append(line)
            total += len(line)
            if hint is not None and hint > 0 and total >= hint:
                break
        return lines

    def __iter__(self):
        return self

    def __next__(self):
        line = self.readline()
        if not line:
            raise StopIteration
        return line

class _BufferedStringIO(io.StringIO):
    def __init__(self, text):
        super().__init__(text)
        self.buffer = _StdinBufferWrapper(self)

class _InteractiveStdin(io.StringIO):
    def __init__(self, text, eof=False):
        super().__init__(text)
        self._len = len(text)
        self._eof = eof
        self.buffer = _StdinBufferWrapper(self)

    def readline(self, size=-1):
        if size == 0:
            return ""
        if not self._eof and self.tell() >= self._len:
            raise _NeedsInput()
        return super().readline(size)

    def read(self, size=-1):
        if size == 0:
            return ""
        if not self._eof:
            if size is None or size < 0:
                raise _NeedsInput()
            if self._len - self.tell() < size:
                raise _NeedsInput()
        return super().read(size)

class _LiveStreamOut(io.TextIOBase):
    def __init__(self, cb, limit):
        self._cb = cb
        self._limit = limit
        self._written = 0
        self._buf = []
        self._pending = []
        self._pending_len = 0

    def writable(self):
        return True

    def write(self, s):
        if not s:
            return 0
        rem = self._limit - self._written
        if rem <= 0:
            return len(s)
        chunk = str(s)[:rem]
        self._buf.append(chunk)
        self._written += len(chunk)
        if chunk:
            self._pending.append(chunk)
            self._pending_len += len(chunk)
            if "\\n" in chunk or self._pending_len >= _STREAM_BATCH_THRESHOLD:
                self.flush()
        return len(s)

    def flush(self):
        if self._pending:
            data = "".join(self._pending)
            self._pending.clear()
            self._pending_len = 0
            self._cb(data)

    def getvalue(self):
        return "".join(self._buf)

class _LiveStdin(io.TextIOBase):
    def __init__(self, read_line_cb, read_all_cb, on_before_read=None):
        self._rl = read_line_cb
        self._ra = read_all_cb
        self._on_before_read = on_before_read
        self._buf = ""
        self.buffer = _StdinBufferWrapper(self)

    def readable(self):
        return True

    def readline(self, size=-1):
        if size == 0:
            return ""
        if not self._buf:
            if self._on_before_read is not None:
                self._on_before_read()
            line = self._rl()
            if line is None:
                return ""
            self._buf = line
        if size is not None and size > 0 and len(self._buf) > size:
            out = self._buf[:size]
            self._buf = self._buf[size:]
            return out
        out = self._buf
        self._buf = ""
        return out

    def read(self, size=-1):
        if size == 0:
            return ""
        if size is None or size < 0:
            if self._on_before_read is not None:
                self._on_before_read()
            rest = self._buf + self._ra()
            self._buf = ""
            return rest
        while len(self._buf) < size:
            if self._on_before_read is not None:
                self._on_before_read()
            line = self._rl()
            if line is None:
                break
            self._buf += line
        out = self._buf[:size]
        self._buf = self._buf[size:]
        return out

def _disce_run_core(code_str, stdin_obj, out_buf, err_buf):
    old_in, old_out, old_err = sys.stdin, sys.stdout, sys.stderr
    old_limit = sys.getrecursionlimit()
    old_modules = set(sys.modules.keys())
    guard = _DisceImportGuard()
    saved_blocked = {}
    for _mk in list(sys.modules.keys()):
        if _mk.split(".", 1)[0] in _BLOCKED_MODS:
            saved_blocked[_mk] = sys.modules.pop(_mk)
    sys.meta_path.insert(0, guard)
    sys.setrecursionlimit(2000)
    sys.stdin = stdin_obj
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
    except BaseException:
        exc_type, exc_val, exc_tb = sys.exc_info()
        tb = exc_tb.tb_next if exc_tb and exc_tb.tb_next else exc_tb
        err_buf.write("".join(traceback.format_exception(exc_type, exc_val, tb)))
        rc = 1
    finally:
        try:
            out_buf.flush()
        except Exception:
            pass
        try:
            err_buf.flush()
        except Exception:
            pass
        try:
            sys.meta_path.remove(guard)
        except ValueError:
            pass
        sys.stdin, sys.stdout, sys.stderr = old_in, old_out, old_err
        sys.setrecursionlimit(old_limit)
        for _mk in list(sys.modules.keys()):
            if _mk not in old_modules:
                sys.modules.pop(_mk, None)
        sys.modules.update(saved_blocked)
    return [rc, out_buf.getvalue(), err_buf.getvalue(), needs_input]

def _disce_exec_live(code_str, read_line_cb, read_all_cb, out_cb, err_cb):
    out_buf = _LiveStreamOut(out_cb, _MAX_STDOUT)
    err_buf = _LiveStreamOut(err_cb, _MAX_STDERR)
    def _flush_both():
        out_buf.flush()
        err_buf.flush()
    stdin_obj = _LiveStdin(read_line_cb, read_all_cb, _flush_both)
    res = _disce_run_core(code_str, stdin_obj, out_buf, err_buf)
    res[3] = False
    return res

def _disce_exec(code_str, stdin_str, interactive=False, eof=False):
    stdin_obj = _InteractiveStdin(stdin_str, eof) if interactive else _BufferedStringIO(stdin_str)
    out_buf = _CappedStringIO(_MAX_STDOUT)
    err_buf = _CappedStringIO(_MAX_STDERR)
    return _disce_run_core(code_str, stdin_obj, out_buf, err_buf)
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
  if (pyExecLiveFn) {
    try { pyExecLiveFn.destroy(); } catch (_) {}
    pyExecLiveFn = null;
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
    pyExecLiveFn = pyodide.globals.get('_disce_exec_live');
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

const NUM_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const FLOAT_MARKER_RE = /[.eE]/;

function outputsMatch(actual, exp, tol = 1e-6) {
  const a = normalizeOutput(actual);
  const b = normalizeOutput(exp);
  if (a === b) return true;
  const aLines = a.split('\n');
  const bLines = b.split('\n');
  if (aLines.length !== bLines.length) return false;
  for (let i = 0; i < aLines.length; i++) {
    if (aLines[i] === bLines[i]) continue;
    const aToks = aLines[i].trim().split(/\s+/);
    const bToks = bLines[i].trim().split(/\s+/);
    if (aToks.length !== bToks.length) return false;
    for (let j = 0; j < aToks.length; j++) {
      const at = aToks[j];
      const bt = bToks[j];
      if (at === bt) continue;
      if (!NUM_TOKEN_RE.test(at) || !NUM_TOKEN_RE.test(bt)) return false;
      const na = Number(at);
      const nb = Number(bt);
      if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
      if (na === 0 && nb === 0) continue;
      if (!FLOAT_MARKER_RE.test(at) && !FLOAT_MARKER_RE.test(bt)) return false;
      if (Math.abs(na - nb) > tol * Math.max(1, Math.abs(na), Math.abs(nb))) return false;
    }
  }
  return true;
}

function shapeTestResult({ passed, exitCode, elapsedMs, stderr, isSample, inp, exp, actual, status }) {
  const res = {
    passed: Boolean(passed),
    status: status || (passed ? 'AC' : (exitCode !== 0 ? 'RE' : 'WA')),
    exit_code: exitCode,
    elapsed_ms: Math.round(elapsedMs || 0),
    stderr_str: String(stderr || '').slice(0, 1000),
    is_sample: Boolean(isSample),
  };
  if (isSample) {
    res.stdin = inp;
    res.expected = exp;
    res.actual = actual;
  }
  return res;
}

function shapeCustomResult({ exitCode, elapsedMs, stdout, stderr, status }) {
  return {
    status: status || (exitCode !== 0 ? 'RE' : 'OK'),
    exit_code: exitCode,
    elapsed_ms: Math.round(elapsedMs || 0),
    stdout_str: String(stdout || '').slice(0, MAX_STDOUT),
    stderr_str: String(stderr || '').slice(0, 2000),
  };
}

function shapeFreestyleResult({
  status,
  compileError = false,
  compilerLog = '',
  streamed = false,
  needsInput = false,
  exitCode = 0,
  elapsedMs = 0,
  stdout = '',
  stderr = '',
}) {
  const isCe = Boolean(compileError);
  const computedStatus = status || (isCe ? 'CE' : (needsInput ? 'INPUT' : (exitCode !== 0 ? 'RE' : 'OK')));
  return {
    status: computedStatus,
    compile_error: isCe,
    compiler_log: String(compilerLog || ''),
    streamed: Boolean(streamed),
    needs_input: Boolean(needsInput),
    exit_code: exitCode,
    elapsed_ms: Math.round(elapsedMs || 0),
    stdout_str: String(stdout || '').slice(0, MAX_STDOUT),
    stderr_str: String(stderr || '').slice(0, MAX_STDERR),
  };
}

const SAB_IDLE = 0;
const SAB_WAITING = 1;
const SAB_DATA = 2;
const SAB_EOF = 3;
const SAB_ABORT = 4;

function mergeBytes(parts, total) {
  const merged = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    merged.set(p, off);
    off += p.length;
  }
  return merged;
}

function createPyLiveStdin(sab, reqId) {
  const ctrl = new Int32Array(sab, 0, 4);
  const data = new Uint8Array(sab, 16);
  let q = new Uint8Array(0);
  let qPos = 0;
  let eofHit = false;
  let aborted = false;

  const waitNext = () => {
    while (!eofHit && !aborted) {
      Atomics.store(ctrl, 0, SAB_WAITING);
      self.postMessage({ type: 'term_need_input', id: reqId });
      while (Atomics.load(ctrl, 0) === SAB_WAITING) {
        Atomics.wait(ctrl, 0, SAB_WAITING);
      }
      const st = Atomics.exchange(ctrl, 0, SAB_IDLE);
      if (st === SAB_ABORT) {
        aborted = true;
        eofHit = true;
        return false;
      }
      if (st === SAB_EOF) {
        eofHit = true;
        return false;
      }
      if (st === SAB_DATA) {
        const len = Math.max(0, Math.min(data.length, Atomics.load(ctrl, 1)));
        if (len === 0) continue; // ignore 0-byte chunk; wait for next chunk or EOF
        q = data.slice(0, len);
        qPos = 0;
        return true;
      }
      eofHit = true;
      return false;
    }
    return false;
  };

  const readLineKeepNl = () => {
    const parts = [];
    let total = 0;
    while (true) {
      if (qPos >= q.length) {
        if (!waitNext()) return total === 0 ? null : DEC.decode(mergeBytes(parts, total));
      }
      const nl = q.indexOf(10, qPos);
      if (nl !== -1) {
        const chunk = q.slice(qPos, nl + 1);
        qPos = nl + 1;
        parts.push(chunk);
        total += chunk.length;
        return DEC.decode(mergeBytes(parts, total)).replace(/\r\n$/, '\n');
      }
      const chunk = q.slice(qPos);
      qPos = q.length;
      parts.push(chunk);
      total += chunk.length;
    }
  };

  const readAllStr = () => {
    const parts = [];
    let total = 0;
    while (true) {
      if (qPos >= q.length) {
        if (!waitNext()) break;
      }
      const chunk = q.slice(qPos);
      qPos = q.length;
      parts.push(chunk);
      total += chunk.length;
    }
    return DEC.decode(mergeBytes(parts, total)).replace(/\r\n/g, '\n');
  };

  return { readLineKeepNl, readAllStr };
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
      const passed = run.exit_code === 0 && outputsMatch(actual, exp);
      self.postMessage({
        id,
        ok: true,
        res: shapeTestResult({
          passed,
          exitCode: run.exit_code,
          elapsedMs: elapsed_ms,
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
      await ensurePyodide();
      if (cachedTestLevelId !== ev.data.levelId || cachedTestQid !== ev.data.qid || !cachedTestCode) {
        self.postMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const inp = String(ev.data.customStdin || '');
      const t0 = performance.now();
      const run = execPython(cachedTestCode, inp);
      const elapsed_ms = Math.round(performance.now() - t0);
      self.postMessage({
        id,
        ok: true,
        res: shapeCustomResult({
          exitCode: run.exit_code,
          elapsedMs: elapsed_ms,
          stdout: run.stdout_str,
          stderr: run.stderr_str,
        }),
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
        self.postMessage({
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
      const t0 = performance.now();
      let run;
      if (ev.data.sab && pyExecLiveFn) {
        const { readLineKeepNl, readAllStr } = createPyLiveStdin(ev.data.sab, id);
        const outCb = (txt) => self.postMessage({ type: 'term_stream', id, stream: 'stdout', text: String(txt) });
        const errCb = (txt) => self.postMessage({ type: 'term_stream', id, stream: 'stderr', text: String(txt) });
        let resProxy = null;
        try {
          resProxy = pyExecLiveFn(cachedFreeCode, readLineKeepNl, readAllStr, outCb, errCb);
          const arr = resProxy.toJs({ create_proxies: false });
          run = { exit_code: arr[0], stdout_str: arr[1], stderr_str: arr[2], needs_input: false, streamed: true };
        } finally {
          if (resProxy) resProxy.destroy();
        }
      } else {
        run = execPython(cachedFreeCode, String(ev.data.stdinStr || ''), !!ev.data.interactive, !!ev.data.eof);
        run.streamed = false;
      }
      const elapsed_ms = Math.round(performance.now() - t0);
      self.postMessage({
        id,
        ok: true,
        res: shapeFreestyleResult({
          streamed: Boolean(run.streamed),
          needsInput: Boolean(run.needs_input),
          exitCode: run.exit_code,
          elapsedMs: elapsed_ms,
          stdout: run.stdout_str,
          stderr: run.stderr_str,
        }),
      });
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
