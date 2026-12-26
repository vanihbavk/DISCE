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
  outputsMatch,
  shapeTestResult,
  shapeCustomResult,
  shapeFreestyleResult,
  createLiveStdin,
} = self.DISCE_WORKER;

const CLANG_SCRIPT_URL = 'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/dist/clang-wasm.global.js';
const CLANG_BASE = 'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/';
let runtimeLoaded = false;

function ensureRuntime() {
  if (runtimeLoaded && self.clangWasm) return;
  try {
    importScripts(CLANG_SCRIPT_URL);
    if (!self.clangWasm) {
      throw new Error('clang-wasm runtime did not initialize.');
    }
    runtimeLoaded = true;
  } catch (err) {
    runtimeLoaded = false;
    throw new Error(`Failed to load C/C++ compiler runtime: ${err && err.message ? err.message : err}`);
  }
}

const C_PREAMBLE = [
  '#include <stdio.h>',
  '#include <stdlib.h>',
  '#include <string.h>',
  '#include <stdbool.h>',
  '#include <limits.h>',
  '#include <stdint.h>',
  '#include <stddef.h>',
  '#include <ctype.h>',
  '#include <math.h>',
  '#include <float.h>',
  '#include <inttypes.h>',
  '#include <assert.h>',
  '#include <errno.h>',
  '',
].join('\n');

const CPP_PREAMBLE = [
  '#include <iostream>',
  '#include <vector>',
  '#include <string>',
  '#include <algorithm>',
  '#include <unordered_map>',
  '#include <unordered_set>',
  '#include <map>',
  '#include <set>',
  '#include <queue>',
  '#include <stack>',
  '#include <deque>',
  '#include <cmath>',
  '#include <climits>',
  '#include <cstdint>',
  '#include <cstring>',
  '#include <numeric>',
  '#include <functional>',
  '#include <utility>',
  '#include <sstream>',
  '#include <iomanip>',
  '#include <optional>',
  '#include <ranges>',
  '#include <span>',
  '#include <bit>',
  '#include <tuple>',
  '#include <array>',
  '#include <bitset>',
  '#include <cassert>',
  '#include <cfloat>',
  '#include <cctype>',
  '#include <cstdlib>',
  '#include <cstdio>',
  '#include <list>',
  '#include <variant>',
  '#include <memory>',
  '',
].join('\n');

const C_PREAMBLE_LINES = C_PREAMBLE.split('\n').length - 1;
const CPP_PREAMBLE_LINES = CPP_PREAMBLE.split('\n').length - 1;

const ensureCppDrivers = createDriverLoader('C++', './tests/lang/cpp');
const compilerCache = new Map();

let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedTestSrc = null;
let cachedTestIsC = false;
let cachedRun0 = null;
let cachedFreeSrc = null;

function clearTestCache() {
  cachedTestLevelId = null;
  cachedTestQid = null;
  cachedTestSrc = null;
  cachedTestIsC = false;
  cachedRun0 = null;
}

function ensureCompiler(isC = false, optFlag = '-O2') {
  ensureRuntime();
  const lang = isC ? 'c' : 'cpp';
  const std = isC ? 'gnu23' : 'gnu++23';
  const key = `${lang}:${optFlag}`;
  if (!compilerCache.has(key)) {
    const p = self.clangWasm.createCompiler(lang, {
      baseUrl: CLANG_BASE,
      std,
      compileArgs: [optFlag],
    }).catch((err) => {
      compilerCache.delete(key);
      throw err;
    });
    compilerCache.set(key, p);
  }
  return compilerCache.get(key);
}

function remapCompilerLog(log, offset, fileName, maxUserLine = 0) {
  if (!log || !offset) return String(log || '');
  return String(log).replace(/\b(?:main|solution|source|input)\.(?:cpp|cc|cxx|c):(\d+)/g, (m, ln) => {
    const num = Number(ln);
    if (num <= offset) return `preamble:${num}`;
    const userLn = num - offset;
    if (maxUserLine > 0 && userLn > maxUserLine) return `driver:${userLn - maxUserLine}`;
    return `${fileName}:${userLn}`;
  });
}

const C_FREE_PREAMBLE = [
  '#include <stdio.h>',
  '__attribute__((constructor)) static void _disce_unbuf(void) { setvbuf(stdout, NULL, _IONBF, 0); setvbuf(stderr, NULL, _IONBF, 0); }',
  '',
].join('\n');
const CPP_FREE_PREAMBLE = [
  '#include <cstdio>',
  '#include <iostream>',
  '__attribute__((constructor)) static void _disce_unbuf(void) { std::setvbuf(stdout, NULL, _IONBF, 0); std::setvbuf(stderr, NULL, _IONBF, 0); std::cout << std::unitbuf; std::cerr << std::unitbuf; }',
  '',
].join('\n');
const C_FREE_PREAMBLE_LINES = C_FREE_PREAMBLE.split('\n').length - 1;
const CPP_FREE_PREAMBLE_LINES = CPP_FREE_PREAMBLE.split('\n').length - 1;

function wrapFreestyleUnbuf(src, isC) {
  const pre = isC ? C_FREE_PREAMBLE : CPP_FREE_PREAMBLE;
  const offset = isC ? C_FREE_PREAMBLE_LINES : CPP_FREE_PREAMBLE_LINES;
  return { src: pre + String(src || ''), offset };
}

function isCompileError(run) {
  if (run && Array.isArray(run.errors) && run.errors.length > 0) return true;
  if (run && run.runMs == null && Boolean(run.stderr && String(run.stderr).trim())) return true;
  return false;
}

async function handleMessage(ev) {
  const { id, type } = ev.data || {};
  try {
    if (type === 'warmup') {
      const isC = Boolean(ev.data.isC ?? ev.data.c23);
      const optFlag = ev.data.freestyle ? '-O0' : '-O2';
      await ensureCompiler(isC, optFlag);
      self.postMessage({ id, ok: true, res: { warmed: true } });
      return;
    }

    if (type === 'compileQuestion') {
      const isC = Boolean(ev.data.isC ?? ev.data.c23);
      const [testsMap, drvMap, compiler] = await Promise.all([
        ensureLevelTests(ev.data.levelId),
        isC ? Promise.resolve(null) : ensureCppDrivers(ev.data.levelId),
        ensureCompiler(isC),
      ]);
      const q = testsMap.get(ev.data.qid);
      const drv = isC ? (q && q.driver_code) : (drvMap && drvMap.get(ev.data.qid));
      if (!q || !drv) {
        clearTestCache();
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID or missing driver.', testCount: 0 } });
        return;
      }
      const userSrc = String(ev.data.src || '');
      const userLineCount = userSrc.split('\n').length;
      const preamble = isC ? C_PREAMBLE : CPP_PREAMBLE;
      const offset = isC ? C_PREAMBLE_LINES : CPP_PREAMBLE_LINES;
      const fileName = isC ? 'solution.c' : 'solution.cpp';
      const fullSrc = preamble + userSrc + '\n\n' + drv + '\n';
      const sampleInp = q.tests.length > 0 ? xorDecodeB64(q.tests[0][0], XOR_IN) : '';
      const run0 = await compiler.run(fullSrc, sampleInp);
      if (isCompileError(run0)) {
        clearTestCache();
        const rawLog = (run0.errors && run0.errors.join('\n')) || run0.stderr || 'Compilation failed.';
        const log = remapCompilerLog(rawLog, offset, fileName, userLineCount);
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: log, testCount: q.tests.length } });
        return;
      }
      cachedTestLevelId = ev.data.levelId;
      cachedTestQid = q.id;
      cachedTestSrc = fullSrc;
      cachedTestIsC = isC;
      cachedRun0 = q.tests.length > 0 ? run0 : null;
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: '', testCount: q.tests.length } });
      return;
    }

    if (type === 'runQuestionTest') {
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestSrc) {
        self.postMessage({ id, ok: true, res: { passed: false, status: 'RE', stderr_str: 'No binary loaded.' } });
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
      let run;
      if (idx === 0 && cachedRun0 !== null) {
        run = cachedRun0;
        cachedRun0 = null;
      } else {
        run = await (await ensureCompiler(cachedTestIsC)).run(cachedTestSrc, inp);
      }
      const stdout = (run.stdout || '').slice(0, MAX_STDOUT);
      const actual = normalizeOutput(stdout);
      const exitCode = run.exitCode == null ? 1 : run.exitCode;
      const passed = exitCode === 0 && outputsMatch(actual, exp);
      self.postMessage({
        id,
        ok: true,
        res: shapeTestResult({
          passed,
          exitCode,
          elapsedMs: run.runMs,
          stderr: run.stderr,
          isSample: idx === 0,
          inp,
          exp,
          actual,
        }),
      });
      return;
    }

    if (type === 'runQuestionCustom') {
      if (cachedTestLevelId !== ev.data.levelId || cachedTestQid !== ev.data.qid || !cachedTestSrc) {
        self.postMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No binary loaded.' } });
        return;
      }
      const compiler = await ensureCompiler(cachedTestIsC);
      const run = await compiler.run(cachedTestSrc, String(ev.data.customStdin || ''));
      const exitCode = run.exitCode == null ? 1 : run.exitCode;
      self.postMessage({
        id,
        ok: true,
        res: shapeCustomResult({
          exitCode,
          elapsedMs: run.runMs,
          stdout: run.stdout,
          stderr: run.stderr,
        }),
      });
      return;
    }

    if (type === 'compileFreestyle') {
      const isC = Boolean(ev.data.isC ?? ev.data.c23);
      const compiler = await ensureCompiler(isC, '-O0');
      const rawSrc = String(ev.data.code || '');
      if (ev.data.deferCompile ?? ev.data.deferJavaCompile) {
        cachedFreeSrc = { src: rawSrc, isC };
        self.postMessage({ id, ok: true, res: { compiled: true, deferred: true, compiler_log: '' } });
        return;
      }
      const wrapped = wrapFreestyleUnbuf(rawSrc, isC);
      const run0 = await compiler.run(wrapped.src, '');
      if (isCompileError(run0)) {
        cachedFreeSrc = null;
        const fileName = isC ? 'main.c' : 'main.cpp';
        const rawLog = (run0.errors && run0.errors.join('\n')) || run0.stderr || 'Compilation failed.';
        self.postMessage({
          id,
          ok: true,
          res: {
            compiled: false,
            compiler_log: remapCompilerLog(rawLog, wrapped.offset, fileName),
          },
        });
        return;
      }
      cachedFreeSrc = { src: rawSrc, isC };
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: '' } });
      return;
    }

    if (type === 'runFreestyle') {
      if (!cachedFreeSrc) {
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
      const stdinStr = String(ev.data.stdinStr || '');
      const compiler = await ensureCompiler(cachedFreeSrc.isC, '-O0');
      const fileName = cachedFreeSrc.isC ? 'main.c' : 'main.cpp';
      const wrapped = wrapFreestyleUnbuf(cachedFreeSrc.src, cachedFreeSrc.isC);
      let run;
      if (ev.data.sab) {
        // Intercept WASI preview1 fd_read (fd 0) and fd_write (fd 1/2) ONLY for this live freestyle run.
        const liveStdin = createLiveStdin(ev.data.sab, id);
        const origInstantiate = WebAssembly.instantiate;
        const decOut = new TextDecoder('utf-8');
        const decErr = new TextDecoder('utf-8');
        let streamedOut = '';
        let streamedErr = '';
        WebAssembly.instantiate = async function (mod, imports) {
          const isUserWasi = Boolean(
            imports &&
            (imports.wasi_snapshot_preview1 || imports.wasi_unstable) &&
            !(imports.env && (
              imports.env.memfs_log ||
              imports.env.host_read ||
              imports.env.__wasm_idle_debug_enter
            ))
          );
          if (!isUserWasi) {
            return origInstantiate.call(WebAssembly, mod, imports);
          }
          let memRef = null;
          const wrapWasi = (wasi) => {
            if (!wasi) return wasi;
            const origRead = wasi.fd_read;
            const origWrite = wasi.fd_write;
            return {
              ...wasi,
              fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
                if (fd !== 0 || !memRef) return origRead.call(wasi, fd, iovsPtr, iovsLen, nreadPtr);
                const dv = new DataView(memRef.buffer);
                let total = 0;
                for (let i = 0; i < iovsLen; i++) {
                  const ptr = dv.getUint32(iovsPtr + i * 8, true);
                  const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
                  if (len === 0) continue;
                  const chunk = liveStdin.readBytes(len);
                  if (chunk.length > 0) {
                    new Uint8Array(memRef.buffer, ptr, chunk.length).set(chunk);
                    total += chunk.length;
                  }
                  // Return immediately once any bytes are read (or on EOF) to avoid over-blocking across iovs.
                  break;
                }
                dv.setUint32(nreadPtr, total, true);
                return 0;
              },
              fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
                if ((fd === 1 || fd === 2) && memRef) {
                  try {
                    const dv = new DataView(memRef.buffer);
                    const dec = fd === 1 ? decOut : decErr;
                    let text = '';
                    for (let i = 0; i < iovsLen; i++) {
                      const ptr = dv.getUint32(iovsPtr + i * 8, true);
                      const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
                      if (len > 0) {
                        text += dec.decode(new Uint8Array(memRef.buffer, ptr, len), { stream: true });
                      }
                    }
                    if (text) {
                      if (fd === 1 && streamedOut.length < MAX_STDOUT) {
                        const s = text.slice(0, MAX_STDOUT - streamedOut.length);
                        streamedOut += s;
                        self.postMessage({ type: 'term_stream', id, stream: 'stdout', text: s });
                      } else if (fd === 2 && streamedErr.length < MAX_STDERR) {
                        const s = text.slice(0, MAX_STDERR - streamedErr.length);
                        streamedErr += s;
                        self.postMessage({ type: 'term_stream', id, stream: 'stderr', text: s });
                      }
                    }
                  } catch (_) {}
                }
                return origWrite.call(wasi, fd, iovsPtr, iovsLen, nwrittenPtr);
              },
            };
          };
          const patchedImports = imports ? {
            ...imports,
            wasi_snapshot_preview1: wrapWasi(imports.wasi_snapshot_preview1),
            wasi_unstable: wrapWasi(imports.wasi_unstable),
          } : imports;
          const result = await origInstantiate.call(WebAssembly, mod, patchedImports);
          const inst = result && result.instance ? result.instance : result;
          if (inst && inst.exports && inst.exports.memory) memRef = inst.exports.memory;
          self.postMessage({ type: 'term_exec_start', id });
          return result;
        };
        try {
          run = await compiler.run(wrapped.src, '');
        } finally {
          WebAssembly.instantiate = origInstantiate;
          // Flush any remaining incomplete UTF-8 sequences in streaming decoders.
          const remOut = decOut.decode();
          if (remOut && streamedOut.length < MAX_STDOUT) {
            const s = remOut.slice(0, MAX_STDOUT - streamedOut.length);
            streamedOut += s;
            self.postMessage({ type: 'term_stream', id, stream: 'stdout', text: s });
          }
          const remErr = decErr.decode();
          if (remErr && streamedErr.length < MAX_STDERR) {
            const s = remErr.slice(0, MAX_STDERR - streamedErr.length);
            streamedErr += s;
            self.postMessage({ type: 'term_stream', id, stream: 'stderr', text: s });
          }
        }
        if (isCompileError(run)) {
          const rawLog = (run.errors && run.errors.join('\n')) || run.stderr || 'Compilation failed.';
          const log = remapCompilerLog(rawLog, wrapped.offset, fileName);
          self.postMessage({
            id,
            ok: true,
            res: shapeFreestyleResult({
              compileError: true,
              compilerLog: log,
              streamed: true,
              exitCode: 1,
              stderr: log,
            }),
          });
          return;
        }
        self.postMessage({
          id,
          ok: true,
          res: shapeFreestyleResult({
            streamed: true,
            exitCode: run.exitCode == null ? 1 : run.exitCode,
            elapsedMs: run.runMs,
            stdout: streamedOut || run.stdout || '',
            stderr: streamedErr || run.stderr || '',
          }),
        });
        return;
      }
      run = await compiler.run(wrapped.src, stdinStr);
      if (isCompileError(run)) {
        const rawLog = (run.errors && run.errors.join('\n')) || run.stderr || 'Compilation failed.';
        const log = remapCompilerLog(rawLog, wrapped.offset, fileName);
        self.postMessage({
          id,
          ok: true,
          res: shapeFreestyleResult({
            compileError: true,
            compilerLog: log,
            streamed: false,
            exitCode: 1,
            stderr: log,
          }),
        });
        return;
      }
      self.postMessage({
        id,
        ok: true,
        res: shapeFreestyleResult({
          streamed: false,
          exitCode: run.exitCode == null ? 1 : run.exitCode,
          elapsedMs: run.runMs,
          stdout: run.stdout || '',
          stderr: run.stderr || '',
        }),
      });
      return;
    }

    self.postMessage({ id, ok: false, error: 'Unknown message type: ' + type });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
}

// Serialize all incoming messages so WebAssembly.instantiate patching and cache state never race.
let taskQueue = Promise.resolve();
self.onmessage = (ev) => {
  taskQueue = taskQueue.then(() => handleMessage(ev), () => handleMessage(ev));
};
