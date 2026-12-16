'use strict';

const ENC = new TextEncoder();
const DEC = new TextDecoder('utf-8');
const MAX_STDOUT = 262144;
const MAX_STDERR = 65536;

class ExitCalledError extends Error {
  constructor(code) {
    super(`Exit code: ${code}`);
    this.code = code;
  }
}

class NeedsInputError extends Error {
  constructor() {
    super('NEEDS_INPUT');
  }
}

class WaStorage {
  constructor(baseFiles = null) {
    this.files = {};
    if (baseFiles) {
      for (const k of Object.keys(baseFiles)) {
        this.files[k] = baseFiles[k];
      }
    }
  }
  putFile(path, content) {
    const bytes = typeof content === 'string' ? ENC.encode(content) : content;
    this.files[path] = bytes;
  }
  getFile(path) {
    return this.files[path];
  }
  contains(path) {
    return Object.prototype.hasOwnProperty.call(this.files, path);
  }
  delete(path) {
    delete this.files[path];
  }
}

class VirtualFS {
  constructor(storage, stdinBytes, interactive = false, eof = false) {
    this.storage = storage;
    this.stdinBytes = stdinBytes || new Uint8Array(0);
    this.stdinPos = 0;
    this.interactive = !!interactive;
    this.eof = !!eof;
    this.stdoutChunks = [];
    this.stdoutLen = 0;
    this.stderrChunks = [];
    this.stderrLen = 0;
    this.fileDescs = ['stdin', 'stdout', 'stderr'];
  }
  saveFile(path, bytes) {
    this.storage.putFile(path, bytes);
  }
  loadFile(path) {
    return this.storage.getFile(path);
  }
  allocFd() {
    for (let i = 0; i < this.fileDescs.length; ++i) {
      if (this.fileDescs[i] == null) return i;
    }
    this.fileDescs.push(null);
    return this.fileDescs.length - 1;
  }
  open(path, flags) {
    if (!path || path.length === 0) return -1;
    if ((flags & 3) === 0 && !this.storage.contains(path)) return -1;
    const fd = this.allocFd();
    const desc = { absPath: path, rp: 0 };
    if ((flags & 3) !== 0) {
      desc.write = [];
      desc.writeTotal = 0;
    }
    this.fileDescs[fd] = desc;
    return fd;
  }
  commitDesc(fd) {
    if (fd < 0 || fd >= this.fileDescs.length) return;
    const d = this.fileDescs[fd];
    if (!d || !d.write || d.write.length === 0) return;
    const out = new Uint8Array(d.writeTotal);
    let off = 0;
    for (let i = 0; i < d.write.length; ++i) {
      out.set(d.write[i], off);
      off += d.write[i].byteLength;
    }
    if (d.absPath != null) this.saveFile(d.absPath, out);
    else d.written = out;
    d.write.length = 0;
    d.writeTotal = 0;
  }
  close(fd) {
    if (fd < 3 || fd >= this.fileDescs.length || this.fileDescs[fd] == null) return -1;
    this.commitDesc(fd);
    this.fileDescs[fd] = null;
    return 0;
  }
  read(fd, dst) {
    if (fd === 0) {
      if (this.stdinPos >= this.stdinBytes.length) {
        if (this.interactive && !this.eof) throw new NeedsInputError();
        return 0;
      }
      const n = Math.min(dst.length, this.stdinBytes.length - this.stdinPos);
      dst.set(this.stdinBytes.subarray(this.stdinPos, this.stdinPos + n));
      this.stdinPos += n;
      return n;
    }
    if (fd < 0 || fd >= this.fileDescs.length) return 0;
    const d = this.fileDescs[fd];
    if (!d) return 0;
    const src = d.absPath != null ? this.storage.getFile(d.absPath) : d.written;
    if (!src || d.rp >= src.length) return 0;
    const end = Math.min(src.length, d.rp + dst.length);
    dst.set(src.subarray(d.rp, end));
    const n = end - d.rp;
    d.rp = end;
    return n;
  }
  write(fd, src) {
    if (fd === 1) {
      const rem = MAX_STDOUT - this.stdoutLen;
      if (rem > 0) {
        const slice = src.length <= rem ? src.slice(0) : src.slice(0, rem);
        this.stdoutChunks.push(slice);
        this.stdoutLen += slice.byteLength;
      }
      return src.length;
    }
    if (fd === 2) {
      const rem = MAX_STDERR - this.stderrLen;
      if (rem > 0) {
        const slice = src.length <= rem ? src.slice(0) : src.slice(0, rem);
        this.stderrChunks.push(slice);
        this.stderrLen += slice.byteLength;
      }
      return src.length;
    }
    if (fd < 0 || fd >= this.fileDescs.length) return 0;
    const d = this.fileDescs[fd];
    if (!d) return 0;
    if (!d.write) { d.write = []; d.writeTotal = 0; }
    d.write.push(src.slice(0));
    d.writeTotal += src.byteLength;
    return src.length;
  }
  lseek(fd, offset, whence) {
    if (fd < 3 || fd >= this.fileDescs.length) return -1;
    const d = this.fileDescs[fd];
    if (!d) return -1;
    this.commitDesc(fd);
    let pos = d.rp;
    if (whence === 0) pos = offset;
    else if (whence === 1) pos = d.rp + offset;
    else if (whence === 2) {
      const src = d.absPath != null ? this.storage.getFile(d.absPath) : d.written;
      pos = (src ? src.length : 0) + offset;
    }
    d.rp = Math.max(0, pos);
    return d.rp;
  }
  delete(path) {
    this.storage.delete(path);
  }
  tmpfile() {
    const fd = this.allocFd();
    this.fileDescs[fd] = { absPath: null, rp: 0, write: [], writeTotal: 0 };
    return fd;
  }
  joinChunks(chunks, total) {
    if (total === 0) return '';
    const buf = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < chunks.length; ++i) {
      buf.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    return DEC.decode(buf);
  }
  getStdout() { return this.joinChunks(this.stdoutChunks, this.stdoutLen); }
  getStderr() { return this.joinChunks(this.stderrChunks, this.stderrLen); }
}

function decodeCStr(buffer, ptr) {
  const bytes = new Uint8Array(buffer, ptr);
  let len = 0;
  while (len < bytes.length && bytes[len] !== 0) ++len;
  return DEC.decode(new Uint8Array(buffer, ptr, len));
}

class WaProc {
  constructor(storage, stdinBytes, interactive = false, eof = false) {
    this.cwd = '/';
    this.encodedArgs = [];
    this.totalArgsBytes = 0;
    this.memory = null;
    this.fs = new VirtualFS(storage, stdinBytes, interactive, eof);
    this.imports = this.createImports();
  }
  getAbsPath(p) {
    if (p.length > 0 && p[0] === '/') return p;
    return `${this.cwd}${this.cwd === '/' ? '' : '/'}${p}`;
  }
  chdir(dir) { this.cwd = dir; }
  saveFile(p, content) { this.fs.saveFile(this.getAbsPath(p), content); }
  loadFile(p) { return this.fs.loadFile(this.getAbsPath(p)); }
  createImports() {
    return {
      c: {
        args_sizes_get: (argcPtr, argvBufSizePtr) => {
          new Uint32Array(this.memory.buffer, argcPtr, 1)[0] = this.encodedArgs.length;
          new Uint32Array(this.memory.buffer, argvBufSizePtr, 1)[0] = this.totalArgsBytes;
        },
        args_get: (argvPtr, argvBufPtr) => {
          const argv = new Uint32Array(this.memory.buffer, argvPtr, this.encodedArgs.length);
          const buf = new Uint8Array(this.memory.buffer, argvBufPtr, this.totalArgsBytes);
          let off = 0;
          for (let i = 0; i < this.encodedArgs.length; ++i) {
            argv[i] = argvBufPtr + off;
            const arg = this.encodedArgs[i];
            buf.set(arg, off);
            buf[off + arg.length] = 0;
            off += arg.length + 1;
          }
        },
        read: (fd, ptr, len) => this.fs.read(fd, new Uint8Array(this.memory.buffer, ptr, len)),
        write: (fd, ptr, len) => this.fs.write(fd, new Uint8Array(this.memory.buffer, ptr, len)),
        open: (pathPtr, flags) => {
          if (pathPtr === 0) return -1;
          const p = decodeCStr(this.memory.buffer, pathPtr);
          if (!p) return -1;
          return this.fs.open(this.getAbsPath(p), flags);
        },
        close: (fd) => this.fs.close(fd),
        lseek: (fd, off, whence) => this.fs.lseek(fd, off, whence),
        unlink: (pathPtr) => {
          const p = decodeCStr(this.memory.buffer, pathPtr);
          if (!p) return -1;
          this.fs.delete(this.getAbsPath(p));
          return 0;
        },
        _tmpfile: () => this.fs.tmpfile(),
        _getcwd: (bufPtr, size) => {
          const bytes = ENC.encode(this.cwd);
          if (bytes.length + 1 > size) return -34;
          const out = new Uint8Array(this.memory.buffer, bufPtr, bytes.length + 1);
          out.set(bytes);
          out[bytes.length] = 0;
          return bytes.length + 1;
        },
        sin: Math.sin, cos: Math.cos, tan: Math.tan, atan: Math.atan,
        sqrt: Math.sqrt, log: Math.log, exp: Math.exp, pow: Math.pow,
        fabs: Math.abs, floor: Math.floor, ceil: Math.ceil,
        fmod: (a, b) => a % b,
        drand48: Math.random, erand48: Math.random,
        putstr: (ptr) => {
          const s = decodeCStr(this.memory.buffer, ptr);
          this.fs.write(1, ENC.encode(s));
        },
        puti: (v) => {
          this.fs.write(1, ENC.encode(String(v)));
        },
        exit: (code) => { throw new ExitCalledError(code); },
        _memcpy: (dst, src, n) => {
          new Uint8Array(this.memory.buffer).copyWithin(dst, src, src + n);
        },
        _memset: (dst, val, n) => {
          new Uint8Array(this.memory.buffer).fill(val, dst, dst + n);
        },
      },
      env: { memory: this.memory },
    };
  }
  async runModule(wasmModule, args) {
    this.encodedArgs = args.map((a) => ENC.encode(a));
    this.totalArgsBytes = this.encodedArgs.reduce((s, a) => s + a.length + 1, 0);
    const instance = await WebAssembly.instantiate(wasmModule, this.imports);
    if (instance.exports.memory) this.memory = instance.exports.memory;
    try {
      const rc = instance.exports._start();
      return typeof rc === 'number' ? rc : 0;
    } catch (e) {
      if (e instanceof ExitCalledError) return e.code;
      throw e;
    }
  }
}

const C_PREAMBLE =
  '#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n' +
  '#include <stdbool.h>\n#include <limits.h>\n#include <stdint.h>\n' +
  '#include <stddef.h>\n#include <ctype.h>\n#include <math.h>\n\n';

let ccModule = null;
let baseFiles = null;
let compilerPromise = null;
const testsByLevel = new Map();

let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedTestModule = null;
let cachedFreeModule = null;

function flattenLibs(prefix, obj, out) {
  for (const k of Object.keys(obj)) {
    const p = `${prefix}/${k}`;
    if (typeof obj[k] === 'string') out[p] = ENC.encode(obj[k]);
    else flattenLibs(p, obj[k], out);
  }
}

async function ensureCompilerReady() {
  if (compilerPromise) return compilerPromise;
  compilerPromise = (async () => {
    const [ccBuf, libsJson] = await Promise.all([
      fetch('./cc.wasm').then((r) => r.arrayBuffer()),
      fetch('./libs.json').then((r) => r.json()),
    ]);
    ccModule = await WebAssembly.compile(ccBuf);
    baseFiles = {};
    flattenLibs('', libsJson, baseFiles);
  })();
  return compilerPromise;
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

async function compileC(fullSource) {
  const storage = new WaStorage(baseFiles);
  const proc = new WaProc(storage, null);
  proc.chdir('/home/wasm');
  proc.saveFile('main.c', fullSource);
  let rc = -1;
  let errMsg = '';
  try {
    rc = await proc.runModule(ccModule, ['cc', '-I/usr/include', '-L/usr/lib', 'main.c']);
  } catch (e) {
    errMsg = String(e && e.message ? e.message : e);
  }
  const log = (proc.fs.getStderr() + proc.fs.getStdout() + (errMsg ? '\n' + errMsg : '')).trim();
  const outBytes = rc === 0 ? proc.loadFile('a.wasm') : null;
  if (!outBytes) return { ok: false, module: null, log: log || 'Compilation failed.' };
  const mod = await WebAssembly.compile(outBytes);
  return { ok: true, module: mod, log };
}

async function runWasm(mod, stdinStr, interactive = false, eof = false) {
  const storage = new WaStorage(baseFiles);
  const proc = new WaProc(storage, ENC.encode(stdinStr || ''), interactive, eof);
  proc.chdir('/home/wasm');
  const t0 = performance.now();
  let exitCode = 0;
  let runtimeErr = '';
  let needsInput = false;
  try {
    exitCode = await proc.runModule(mod, ['a.wasm']);
  } catch (e) {
    if (e instanceof NeedsInputError) {
      needsInput = true;
      exitCode = null;
    } else {
      exitCode = -1;
      runtimeErr = String(e && e.message ? e.message : e);
    }
  }
  const elapsedMs = Math.round(performance.now() - t0);
  const stderrStr = proc.fs.getStderr() + (runtimeErr ? (proc.fs.getStderr() ? '\n' : '') + runtimeErr : '');
  return {
    needs_input: needsInput,
    exit_code: exitCode,
    stdout_str: proc.fs.getStdout(),
    stderr_str: stderrStr,
    elapsed_ms: elapsedMs,
  };
}

self.onmessage = async (ev) => {
  const { id, type } = ev.data;
  try {
    await ensureCompilerReady();

    if (type === 'compileQuestion') {
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q) {
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID.', testCount: 0 } });
        return;
      }
      const fullC = C_PREAMBLE + ev.data.src + '\n\n' + q.driver_code + '\n';
      const comp = await compileC(fullC);
      if (!comp.ok) {
        cachedTestLevelId = null;
        cachedTestQid = null;
        cachedTestModule = null;
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: comp.log, testCount: q.tests.length } });
        return;
      }
      cachedTestLevelId = ev.data.levelId;
      cachedTestQid = q.id;
      cachedTestModule = comp.module;
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: comp.log, testCount: q.tests.length } });
      return;
    }

    if (type === 'runQuestionTest') {
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestModule) {
        self.postMessage({ id, ok: true, res: { passed: false, status: 'RE', stderr_str: 'No compiled module.' } });
        return;
      }
      const pair = q.tests[ev.data.idx];
      const inp = xorDecodeB64(pair[0], 0x5A);
      const exp = xorDecodeB64(pair[1], 0x3D);
      const run = await runWasm(cachedTestModule, inp);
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
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestModule) {
        self.postMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No compiled module.' } });
        return;
      }
      const inp = String(ev.data.customStdin || '');
      const run = await runWasm(cachedTestModule, inp);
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
      const comp = await compileC(ev.data.code);
      if (!comp.ok) {
        cachedFreeModule = null;
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: comp.log } });
        return;
      }
      cachedFreeModule = comp.module;
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: comp.log } });
      return;
    }

    if (type === 'runFreestyle') {
      if (!cachedFreeModule) {
        self.postMessage({ id, ok: true, res: { exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No compiled module.' } });
        return;
      }
      const run = await runWasm(cachedFreeModule, ev.data.stdinStr || '', !!ev.data.interactive, !!ev.data.eof);
      self.postMessage({ id, ok: true, res: run });
      return;
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
