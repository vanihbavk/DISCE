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

  const SAB_IDLE = 0;
  const SAB_WAITING = 1;
  const SAB_DATA = 2;
  const SAB_EOF = 3;
  const SAB_ABORT = 4;

  function createLiveStdin(sab, reqId, onBeforeWait) {
    const ctrl = new Int32Array(sab, 0, 4);
    const data = new Uint8Array(sab, 16);
    const enc = new TextEncoder();
    const dec = new TextDecoder('utf-8');
    let q = new Uint8Array(0);
    let qPos = 0;
    let eofHit = false;
    let aborted = false;

    function waitNextChunk() {
      if (eofHit || aborted) return false;
      if (onBeforeWait) {
        try { onBeforeWait(); } catch (_) {}
      }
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
        q = data.slice(0, len);
        qPos = 0;
        return len > 0;
      }
      eofHit = true;
      return false;
    }

    function readBytes(maxLen) {
      if (qPos >= q.length) {
        if (!waitNextChunk()) return new Uint8Array(0);
      }
      const n = maxLen > 0 ? Math.min(maxLen, q.length - qPos) : (q.length - qPos);
      const out = q.slice(qPos, qPos + n);
      qPos += n;
      return out;
    }

    function readByte() {
      if (qPos >= q.length) {
        if (!waitNextChunk()) return -1;
      }
      return q[qPos++];
    }

    function readLineStr() {
      const parts = [];
      let total = 0;
      while (true) {
        if (qPos >= q.length) {
          if (!waitNextChunk()) {
            if (total === 0) return null;
            break;
          }
        }
        const nl = q.indexOf(10, qPos); // '\n'
        if (nl !== -1) {
          const chunk = q.slice(qPos, nl);
          qPos = nl + 1;
          parts.push(chunk);
          total += chunk.length;
          break;
        }
        const chunk = q.slice(qPos);
        qPos = q.length;
        parts.push(chunk);
        total += chunk.length;
      }
      const merged = new Uint8Array(total);
      let off = 0;
      for (const p of parts) { merged.set(p, off); off += p.length; }
      const s = dec.decode(merged);
      return s.endsWith('\r') ? s.slice(0, -1) : s;
    }

    function readAllStr() {
      const parts = [];
      let total = 0;
      while (true) {
        if (qPos >= q.length) {
          if (!waitNextChunk()) break;
        }
        const chunk = q.slice(qPos);
        qPos = q.length;
        parts.push(chunk);
        total += chunk.length;
      }
      const merged = new Uint8Array(total);
      let off = 0;
      for (const p of parts) { merged.set(p, off); off += p.length; }
      return dec.decode(merged);
    }

    return {
      readBytes,
      readByte,
      readLineStr,
      readAllStr,
      isAborted: () => aborted,
      isEof: () => eofHit,
      enc,
      dec,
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
    createLiveStdin,
  };
})(self);
