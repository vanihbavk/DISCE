'use strict';

importScripts('./worker_common.js');
importScripts('https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/dist/clang-wasm.global.js');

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
} = self.DISCE_WORKER;

const CLANG_BASE = 'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/';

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

function remapCompilerLog(log, offset, fileName) {
  if (!log || !offset) return String(log || '');
  return String(log).replace(/\b(?:main|solution|source|input)\.(?:cpp|cc|cxx|c):(\d+)/g, (m, ln) => {
    const num = Number(ln);
    return num > offset ? `${fileName}:${num - offset}` : `${fileName}:1`;
  });
}

function isCompileError(run) {
  return (run.errors && run.errors.length > 0) || run.runMs === null;
}

self.onmessage = async (ev) => {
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
      const preamble = isC ? C_PREAMBLE : CPP_PREAMBLE;
      const offset = isC ? C_PREAMBLE_LINES : CPP_PREAMBLE_LINES;
      const fileName = isC ? 'solution.c' : 'solution.cpp';
      const fullSrc = preamble + ev.data.src + '\n\n' + drv + '\n';
      const sampleInp = q.tests.length > 0 ? xorDecodeB64(q.tests[0][0], XOR_IN) : '';
      const run0 = await compiler.run(fullSrc, sampleInp);
      if (isCompileError(run0)) {
        clearTestCache();
        const rawLog = (run0.errors && run0.errors.join('\n')) || run0.stderr || 'Compilation failed.';
        const log = remapCompilerLog(rawLog, offset, fileName);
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
      const passed = exitCode === 0 && actual === exp;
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
      const src = String(ev.data.code || '');
      const run0 = await compiler.run(src, '');
      if (isCompileError(run0)) {
        cachedFreeSrc = null;
        self.postMessage({
          id,
          ok: true,
          res: {
            compiled: false,
            compiler_log: (run0.errors && run0.errors.join('\n')) || run0.stderr || 'Compilation failed.',
          },
        });
        return;
      }
      cachedFreeSrc = { src, isC };
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: '' } });
      return;
    }

    if (type === 'runFreestyle') {
      if (!cachedFreeSrc) {
        self.postMessage({ id, ok: true, res: { exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const stdinStr = String(ev.data.stdinStr || '');
      const run = await (await ensureCompiler(cachedFreeSrc.isC, '-O0')).run(cachedFreeSrc.src, stdinStr);
      self.postMessage({
        id,
        ok: true,
        res: {
          needs_input: false,
          exit_code: run.exitCode == null ? 1 : run.exitCode,
          elapsed_ms: Math.round(run.runMs || 0),
          stdout_str: (run.stdout || '').slice(0, MAX_STDOUT),
          stderr_str: (run.stderr || '').slice(0, MAX_STDERR),
        },
      });
      return;
    }

    self.postMessage({ id, ok: false, error: 'Unknown message type: ' + type });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
