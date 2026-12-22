'use strict';

(function (global) {
  const DEC = new TextDecoder('utf-8');
  const MAX_STDOUT = 262144;
  const MAX_STDERR = 65536;
  const XOR_IN = 0x5A;
  const XOR_OUT = 0x3D;

  const testsByLevel = new Map();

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

  function createDriverLoader(langLabel, urlPrefix) {
    const cache = new Map();
    const prefix = urlPrefix.endsWith('/') ? urlPrefix : `${urlPrefix}/`;
    return async function ensureDrivers(levelId) {
      if (cache.has(levelId)) return cache.get(levelId);
      const res = await fetch(`${prefix}${encodeURIComponent(levelId)}.json`);
      if (!res.ok) throw new Error(`Failed to load ${langLabel} drivers for ${levelId}`);
      const arr = await res.json();
      const map = new Map();
      for (const q of arr) map.set(q.id, q.driver_code);
      cache.set(levelId, map);
      return map;
    };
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

  global.DISCE_WORKER = {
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
  };
})(self);
