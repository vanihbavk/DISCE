'use strict';

const JAVA_WORKER_URL = 'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/worker-java.js';
const TEAVM_BASE_URL = 'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/';
const DEC = new TextDecoder('utf-8');
const MAX_STDOUT = 262144;
const MAX_STDERR = 65536;

const JAVA_PREAMBLE_LINES = [
  'import java.util.*;',
  'import java.util.stream.*;',
  'import java.util.function.*;',
  'import java.math.*;',
  'import java.io.*;',
  '',
];
const JAVA_PREAMBLE = JAVA_PREAMBLE_LINES.join('\n');
const PREAMBLE_LINE_OFFSET = JAVA_PREAMBLE_LINES.length - 1;

const testsByLevel = new Map();
const javaDriversByLevel = new Map();

let runtimePromise = null;
let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedSingleSrc = null;
let cachedSampleRun = null;
let cachedFreeSrc = null;

function createNestedRuntime() {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    const res = await fetch(JAVA_WORKER_URL);
    if (!res.ok) throw new Error(`Failed to fetch Java worker (${res.status})`);
    const code = await res.text();
    const blob = new Blob([code], { type: 'text/javascript' });
    const worker = new Worker(URL.createObjectURL(blob));

    let resolveInit = null;
    let rejectInit = null;
    let pendingRun = null;

    worker.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'initialized') {
        if (resolveInit) resolveInit();
        resolveInit = null;
        rejectInit = null;
        return;
      }
      if (msg.type === 'init-error') {
        if (rejectInit) rejectInit(new Error(String(msg.error || 'Java runtime init failed')));
        resolveInit = null;
        rejectInit = null;
        return;
      }
      if (msg.type === 'result') {
        if (pendingRun) {
          const cb = pendingRun;
          pendingRun = null;
          cb({
            ok: !!msg.ok,
            stdout: String(msg.stdout || ''),
            stderr: String(msg.stderr || msg.error || ''),
            exitCode: Number(msg.exitCode ?? 1),
            compileMs: msg.compileMs,
            generateMs: msg.generateMs,
            runMs: msg.runMs,
          });
        }
      }
    };

    worker.onerror = (err) => {
      const e = new Error((err && err.message) || 'Java inner worker crashed');
      if (rejectInit) {
        rejectInit(e);
        resolveInit = null;
        rejectInit = null;
      }
      if (pendingRun) {
        const cb = pendingRun;
        pendingRun = null;
        cb({ ok: false, stdout: '', stderr: e.message, exitCode: 1 });
      }
      runtimePromise = null;
    };

    await new Promise((resolve, reject) => {
      resolveInit = resolve;
      rejectInit = reject;
      worker.postMessage({ cmd: 'init', baseUrl: TEAVM_BASE_URL, persistFiles: false });
    });

    return {
      run(source, options = {}) {
        return new Promise((resolve) => {
          pendingRun = resolve;
          worker.postMessage({
            cmd: 'run',
            source,
            input: options.input ?? '',
            mainClass: options.mainClass || 'Main',
            platform: 'posix',
          });
        });
      },
    };
  })().catch((err) => {
    runtimePromise = null;
    throw err;
  });
  return runtimePromise;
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

async function ensureJavaDrivers(levelId) {
  if (javaDriversByLevel.has(levelId)) return javaDriversByLevel.get(levelId);
  const res = await fetch(`./tests/lang/java/${encodeURIComponent(levelId)}.json`);
  if (!res.ok) throw new Error(`Failed to load Java drivers for ${levelId}`);
  const arr = await res.json();
  const map = new Map();
  for (const q of arr) map.set(q.id, q.driver_code);
  javaDriversByLevel.set(levelId, map);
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

function remapCompilerLog(log, offset) {
  if (!log || !offset) return log || '';
  return log.replace(/Main\.java:(\d+)/g, (m, ln) => {
    const num = Number(ln);
    return num > offset ? `Solution.java:${num - offset}` : `Solution.java:${num}`;
  });
}

function sanitizeUserCodeForMainFile(src) {
  return String(src || '').replace(/\bpublic\s+(class|interface|enum|record)\s+Solution\b/g, '$1 Solution');
}

function buildSingleHarness(userSrc, drv) {
  return (
    JAVA_PREAMBLE +
    sanitizeUserCodeForMainFile(userSrc) +
    '\n\n' +
    drv +
    '\n\npublic class Main {\n' +
    '    public static void main(String[] args) throws Exception {\n' +
    '        _DisceDriver.solve();\n' +
    '    }\n' +
    '}\n'
  );
}

function prepareFreestyleSource(rawCode) {
  const code = String(rawCode || '');
  const m = code.match(/\bpublic\s+class\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
  if (m && m[1] !== 'Main') {
    const className = m[1];
    const stripped = code.replace(new RegExp(`\\bpublic\\s+class\\s+${className}\\b`), `class ${className}`);
    return { source: stripped, mainClass: className };
  }
  return { source: code, mainClass: 'Main' };
}

self.onmessage = async (ev) => {
  const { id, type } = ev.data;
  try {
    if (type === 'compileQuestion') {
      const [testsMap, drvMap, runtime] = await Promise.all([
        ensureLevelTests(ev.data.levelId),
        ensureJavaDrivers(ev.data.levelId),
        createNestedRuntime(),
      ]);
      const q = testsMap.get(ev.data.qid);
      const drv = drvMap.get(ev.data.qid);
      if (!q || !drv) {
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID or missing Java driver.', testCount: 0 } });
        return;
      }
      const singleSrc = buildSingleHarness(ev.data.src, drv);
      const sampleInp = q.tests.length > 0 ? xorDecodeB64(q.tests[0][0], 0x5A) : '';
      const run0 = await runtime.run(singleSrc, { input: sampleInp, mainClass: 'Main' });

      if (!run0.ok && run0.runMs === undefined) {
        cachedTestLevelId = null;
        cachedTestQid = null;
        cachedSingleSrc = null;
        cachedSampleRun = null;
        const log = remapCompilerLog(run0.stderr || 'Compilation failed.', PREAMBLE_LINE_OFFSET);
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: log, testCount: q.tests.length } });
        return;
      }

      cachedTestLevelId = ev.data.levelId;
      cachedTestQid = q.id;
      cachedSingleSrc = singleSrc;
      cachedSampleRun = run0;
      self.postMessage({ id, ok: true, res: { compiled: true, compiler_log: '', testCount: q.tests.length } });
      return;
    }

    if (type === 'runQuestionTest') {
      const testsMap = await ensureLevelTests(ev.data.levelId);
      const q = testsMap.get(ev.data.qid);
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedSingleSrc) {
        self.postMessage({ id, ok: true, res: { passed: false, status: 'RE', stderr_str: 'No compiled Java class loaded.' } });
        return;
      }
      const idx = ev.data.idx;
      const pair = q.tests[idx];
      const inp = xorDecodeB64(pair[0], 0x5A);
      const exp = xorDecodeB64(pair[1], 0x3D);

      const run = (idx === 0 && cachedSampleRun)
        ? cachedSampleRun
        : await (await createNestedRuntime()).run(cachedSingleSrc, { input: inp, mainClass: 'Main' });

      const stdout = (run.stdout || '').slice(0, MAX_STDOUT);
      const stderr = (run.stderr || '').slice(0, MAX_STDERR);
      const actual = normalizeOutput(stdout);
      const exitCode = run.exitCode == null ? 1 : run.exitCode;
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
      if (!q || cachedTestLevelId !== ev.data.levelId || cachedTestQid !== q.id || !cachedSingleSrc) {
        self.postMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No compiled Java class loaded.' } });
        return;
      }
      const runtime = await createNestedRuntime();
      const run = await runtime.run(cachedSingleSrc, { input: String(ev.data.customStdin || ''), mainClass: 'Main' });
      const exitCode = run.exitCode == null ? 1 : run.exitCode;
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
      const runtime = await createNestedRuntime();
      const { source, mainClass } = prepareFreestyleSource(ev.data.code);
      const run0 = await runtime.run(source, { input: '', mainClass });
      if (!run0.ok && run0.runMs === undefined) {
        cachedFreeSrc = null;
        self.postMessage({
          id,
          ok: true,
          res: {
            compiled: false,
            compiler_log: run0.stderr || 'Compilation failed.',
          },
        });
        return;
      }
      cachedFreeSrc = { source, mainClass, emptyRun: run0 };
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
        : await (await createNestedRuntime()).run(cachedFreeSrc.source, { input: stdinStr, mainClass: cachedFreeSrc.mainClass });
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
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
