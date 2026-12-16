'use strict';

importScripts('https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/dist/clang-wasm.global.js');

const CLANG_BASE = 'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/';
const DEC = new TextDecoder('utf-8');
const MAX_STDOUT = 262144;
const MAX_STDERR = 65536;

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
  '',
].join('\n');

const testsByLevel = new Map();
const cppDriversByLevel = new Map();

let cppCompilerPromise = null;
let cCompilerPromise = null;
let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedTestSrc = null;
let cachedTestIsC23 = false;
let cachedSampleRun = null;
let cachedFreeSrc = null;

async function ensureCompiler(isC23 = false) {
  if (isC23) {
    if (!cCompilerPromise) {
      cCompilerPromise = self.clangWasm.createCompiler('c', {
        baseUrl: CLANG_BASE,
        std: 'gnu23',
        compileArgs: ['-O2'],
      });
    }
    return cCompilerPromise;
  }
  if (!cppCompilerPromise) {
    cppCompilerPromise = self.clangWasm.createCompiler('cpp', {
      baseUrl: CLANG_BASE,
      std: 'gnu++23',
      compileArgs: ['-O2'],
    });
  }
  return cppCompilerPromise;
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

async function ensureCppDrivers(levelId) {
  if (cppDriversByLevel.has(levelId)) return cppDriversByLevel.get(levelId);
  const res = await fetch(`./tests/lang/cpp/${encodeURIComponent(levelId)}.json`);
  if (!res.ok) throw new Error(`Failed to load C++ drivers for ${levelId}`);
  const arr = await res.json();
  const map = new Map();
  for (const q of arr) map.set(q.id, q.driver_code);
  cppDriversByLevel.set(levelId, map);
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

self.onmessage = async (ev) => {
  const { id, type } = ev.data;
  try {
    if (type === 'compileQuestion') {
      const isC23 = Boolean(ev.data.c23);
      const [testsMap, drvMap, compiler] = await Promise.all([
        ensureLevelTests(ev.data.levelId),
        isC23 ? Promise.resolve(null) : ensureCppDrivers(ev.data.levelId),
        ensureCompiler(isC23),
      ]);
      const q = testsMap.get(ev.data.qid);
      const drv = isC23 ? (q && q.driver_code) : (drvMap && drvMap.get(ev.data.qid));
      if (!q || !drv) {
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID or missing driver.', testCount: 0 } });
        return;
      }
      const fullSrc = (isC23 ? C_PREAMBLE : CPP_PREAMBLE) + ev.data.src + '\n\n' + drv + '\n';
      const sampleInp = q.tests.length > 0 ? xorDecodeB64(q.tests[0][0], 0x5A) : '';
      const run0 = await compiler.run(fullSrc, sampleInp);
      if ((run0.errors && run0.errors.length > 0) || run0.exitCode === null) {
        cachedTestLevelId = null;
        cachedTestQid = null;
        cachedTestSrc = null;
        cachedTestIsC23 = false;
        cachedSampleRun = null;
        const log = (run0.errors && run0.errors.join('\n')) || run0.stderr || 'Compilation failed.';
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: log, testCount: q.tests.length } });
        return;
      }
      cachedTestLevelId = ev.data.levelId;
      cachedTestQid = q.id;
      cachedTestSrc = fullSrc;
      cachedTestIsC23 = isC23;
      cachedSampleRun = run0;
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
      const pair = q.tests[idx];
      const inp = xorDecodeB64(pair[0], 0x5A);
      const exp = xorDecodeB64(pair[1], 0x3D);
      const run = (idx === 0 && cachedSampleRun)
        ? cachedSampleRun
        : await (await ensureCompiler(cachedTestIsC23)).run(cachedTestSrc, inp);
      const stdout = (run.stdout || '').slice(0, MAX_STDOUT);
      const stderr = (run.stderr || '').slice(0, MAX_STDERR);
      const actual = normalizeOutput(stdout);
      const exitCode = run.exitCode === null ? 1 : run.exitCode;
      const passed = exitCode === 0 && actual === exp;
      const status = passed ? 'AC' : (exitCode !== 0 ? 'RE' : 'WA');
      const isSample = idx === 0;
      const res = {
        passed,
        status,
        exit_code: exitCode,
        elapsed_ms: Math.round(run.runMs || 0),
        stderr_str: stderr.slice(0, 1000),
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
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedTestSrc) {
        self.postMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No binary loaded.' } });
        return;
      }
      const compiler = await ensureCompiler(cachedTestIsC23);
      const run = await compiler.run(cachedTestSrc, String(ev.data.customStdin || ''));
      const exitCode = run.exitCode === null ? 1 : run.exitCode;
      const status = exitCode !== 0 ? 'RE' : 'OK';
      self.postMessage({
        id,
        ok: true,
        res: {
          status,
          exit_code: exitCode,
          elapsed_ms: Math.round(run.runMs || 0),
          stdout_str: (run.stdout || '').slice(0, MAX_STDOUT),
          stderr_str: (run.stderr || '').slice(0, 2000),
        },
      });
      return;
    }

    if (type === 'compileFreestyle') {
      const isC23 = Boolean(ev.data.c23);
      const compiler = await ensureCompiler(isC23);
      const src = String(ev.data.code || '');
      const run0 = await compiler.run(src, '');
      if ((run0.errors && run0.errors.length > 0) || run0.exitCode === null) {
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
      cachedFreeSrc = { src, isC23, emptyRun: run0 };
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: '' } });
      return;
    }

    if (type === 'runFreestyle') {
      if (!cachedFreeSrc) {
        self.postMessage({ id, ok: true, res: { exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No code loaded.' } });
        return;
      }
      const stdinStr = String(ev.data.stdinStr || '');
      const run = stdinStr === '' && cachedFreeSrc.emptyRun
        ? cachedFreeSrc.emptyRun
        : await (await ensureCompiler(cachedFreeSrc.isC23)).run(cachedFreeSrc.src, stdinStr);
      self.postMessage({
        id,
        ok: true,
        res: {
          needs_input: false,
          exit_code: run.exitCode === null ? 1 : run.exitCode,
          elapsed_ms: Math.round(run.runMs || 0),
          stdout_str: (run.stdout || '').slice(0, MAX_STDOUT),
          stderr_str: (run.stderr || '').slice(0, MAX_STDERR),
        },
      });
      return;
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
