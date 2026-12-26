import {
  FREESTYLE_NATIVE_TIMEOUT_MS,
  FREESTYLE_TIMEOUT_MS,
  QUESTION_TEST_TIMEOUT_MS,
} from './constants.js';
import {
  abortLane,
  callLane,
  compileTimeoutFor,
  destroyLane,
  laneFor,
  nextRequestId,
  setRunnerBusyCheckers,
  spawnLane,
} from './lanes.js';

let activeEvalGen = 0;
let activeEvalLang = null;
let activeFreestyleGen = 0;
let activeFreestyleLang = null;
let activeLiveCtrl = null;
const deferredCompileLangs = new Set();

setRunnerBusyCheckers(
  () => Boolean(activeEvalLang || activeFreestyleLang),
  (lane) =>
    Boolean(
      (activeEvalLang && laneFor(activeEvalLang) === lane) ||
      (activeFreestyleLang && laneFor(activeFreestyleLang) === lane)
    )
);

function signalAndClearLiveCtrl() {
  if (!activeLiveCtrl) return;
  try {
    Atomics.store(activeLiveCtrl, 0, 4);
    Atomics.notify(activeLiveCtrl, 0, 1);
  } catch (_) {}
  activeLiveCtrl = null;
}

export function axiomAbortEval(lang) {
  if (lang && activeEvalLang && laneFor(lang) !== laneFor(activeEvalLang)) return;
  activeEvalGen++;
  if (activeEvalLang) {
    abortLane(laneFor(activeEvalLang));
    activeEvalLang = null;
  }
}

export function axiomAbortFreestyle(lang) {
  if (lang && activeFreestyleLang && laneFor(lang) !== laneFor(activeFreestyleLang)) return;
  if (lang) deferredCompileLangs.delete(lang === 'c' ? 'cpp' : lang);
  else deferredCompileLangs.clear();
  activeFreestyleGen++;
  signalAndClearLiveCtrl();
  if (activeFreestyleLang) {
    abortLane(laneFor(activeFreestyleLang));
    activeFreestyleLang = null;
  }
}

function prepareEvalRun(execLang) {
  if (activeEvalLang) axiomAbortEval();
  if (activeFreestyleLang && laneFor(activeFreestyleLang) === laneFor(execLang)) {
    axiomAbortFreestyle(execLang);
  }
  const myGen = ++activeEvalGen;
  activeEvalLang = execLang;
  return myGen;
}

function prepareFreestyleRun(execLang) {
  signalAndClearLiveCtrl();
  if (activeFreestyleLang) axiomAbortFreestyle();
  if (activeEvalLang && laneFor(activeEvalLang) === laneFor(execLang)) {
    axiomAbortEval(execLang);
  }
  const myGen = ++activeFreestyleGen;
  activeFreestyleLang = execLang;
  return myGen;
}

async function recompileAfterFailure(execLang, levelId, qid, src, isC, compileTimeout, myGen) {
  try {
    const recomp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, isC }, compileTimeout);
    if (myGen !== activeEvalGen) return 'aborted';
    return recomp && recomp.compiled ? 'ok' : 'failed';
  } catch (re) {
    if (myGen !== activeEvalGen || (re && re.message === 'ABORTED')) return 'aborted';
    return 'failed';
  }
}

export function axiomLiveSupported() {
  return (
    typeof SharedArrayBuffer !== 'undefined' &&
    typeof Atomics !== 'undefined' &&
    Boolean(globalThis.crossOriginIsolated)
  );
}

export async function axiomEvaluate(levelId, qid, lang, src) {
  const isC = lang === 'c';
  const execLang = isC ? 'cpp' : lang;
  const compileTimeout = compileTimeoutFor(execLang);
  const myGen = prepareEvalRun(execLang);
  try {
    const comp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, isC }, compileTimeout);
    if (myGen !== activeEvalGen) return { aborted: true };
    if (!comp.compiled) {
      return {
        compiled: false,
        all_passed: false,
        compiler_log: comp.compiler_log,
        passed_count: 0,
        total_count: comp.testCount || 0,
      };
    }

    let passedCount = 0;
    let waCount = 0;
    let reCount = 0;
    let tleCount = 0;
    let firstFailure = null;
    const total = comp.testCount;

    for (let i = 0; i < total; ++i) {
      if (myGen !== activeEvalGen) return { aborted: true };
      try {
        const r = await callLane(execLang, 'runQuestionTest', { levelId, qid, idx: i }, QUESTION_TEST_TIMEOUT_MS);
        if (myGen !== activeEvalGen) return { aborted: true };
        if (r && r.passed) {
          ++passedCount;
        } else {
          const st = (r && r.status) || 'WA';
          if (st === 'TLE') ++tleCount;
          else if (st === 'RE') ++reCount;
          else ++waCount;
          if (!firstFailure) {
            firstFailure = {
              idx: i,
              status: st,
              is_sample: Boolean(r && r.is_sample),
              stderr_str: (r && r.stderr_str) || '',
              ...(r && r.is_sample ? { stdin: r.stdin, expected: r.expected, actual: r.actual } : {}),
            };
          }
        }
      } catch (e) {
        if (myGen !== activeEvalGen || (e && e.message === 'ABORTED')) return { aborted: true };
        if (e && e.message === 'TIMEOUT') {
          ++tleCount;
          if (!firstFailure) {
            firstFailure = {
              idx: i,
              status: 'TLE',
              // Test index 0 is always the public sample case across all level datasets.
              is_sample: i === 0,
              stderr_str: `Time limit exceeded (${QUESTION_TEST_TIMEOUT_MS} ms).`,
            };
          }
          if (tleCount >= 2 && i + 1 < total) {
            tleCount += total - (i + 1);
            break;
          }
          if (i + 1 < total) {
            const status = await recompileAfterFailure(execLang, levelId, qid, src, isC, compileTimeout, myGen);
            if (status === 'aborted') return { aborted: true };
            if (status === 'failed') {
              reCount += total - (i + 1);
              break;
            }
          }
        } else {
          ++reCount;
          if (!firstFailure) {
            firstFailure = {
              idx: i,
              status: 'RE',
              is_sample: i === 0,
              stderr_str: e && e.message ? e.message : 'Execution error',
            };
          }
          if (!laneFor(execLang).worker && i + 1 < total) {
            const status = await recompileAfterFailure(execLang, levelId, qid, src, isC, compileTimeout, myGen);
            if (status === 'aborted') return { aborted: true };
            if (status === 'failed') {
              reCount += total - (i + 1);
              break;
            }
          }
        }
      }
    }

    return {
      compiled: true,
      all_passed: total > 0 && passedCount === total,
      compiler_log: comp.compiler_log || '',
      passed_count: passedCount,
      total_count: total,
      wa_count: waCount,
      re_count: reCount,
      tle_count: tleCount,
      first_failure: firstFailure,
    };
  } catch (e) {
    if (myGen !== activeEvalGen || (e && e.message === 'ABORTED')) return { aborted: true };
    throw e;
  } finally {
    if (myGen === activeEvalGen) activeEvalLang = null;
  }
}

export async function axiomRunCustom(levelId, qid, lang, src, customStdin = '') {
  const isC = lang === 'c';
  const execLang = isC ? 'cpp' : lang;
  const compileTimeout = compileTimeoutFor(execLang);
  const myGen = prepareEvalRun(execLang);
  try {
    const comp = await callLane(execLang, 'compileQuestion', { levelId, qid, src, isC }, compileTimeout);
    if (myGen !== activeEvalGen) return { aborted: true };
    if (!comp.compiled) {
      return {
        compiled: false,
        compiler_log: comp.compiler_log || 'Compilation failed.',
      };
    }
    const r = await callLane(
      execLang,
      'runQuestionCustom',
      { levelId, qid, customStdin: String(customStdin || '') },
      QUESTION_TEST_TIMEOUT_MS
    );
    if (myGen !== activeEvalGen) return { aborted: true };
    return { compiled: true, timed_out: false, ...r };
  } catch (e) {
    if (myGen !== activeEvalGen || (e && e.message === 'ABORTED')) return { aborted: true };
    if (e && e.message === 'TIMEOUT') {
      return {
        compiled: true,
        timed_out: true,
        status: 'TLE',
        exit_code: -1,
        elapsed_ms: QUESTION_TEST_TIMEOUT_MS,
        stdout_str: '',
        stderr_str: `Execution timed out (${QUESTION_TEST_TIMEOUT_MS} ms limit).`,
      };
    }
    throw e;
  } finally {
    if (myGen === activeEvalGen) activeEvalLang = null;
  }
}

export async function axiomCompileFreestyle(lang, code) {
  const isC = lang === 'c';
  const execLang = isC ? 'cpp' : lang;
  const compileTimeout = compileTimeoutFor(execLang);
  const myGen = prepareFreestyleRun(execLang);
  try {
    const deferCompile = (execLang === 'java' || execLang === 'cpp') && axiomLiveSupported();
    const deferJavaCompile = execLang === 'java' && deferCompile;
    const comp = await callLane(
      execLang,
      'compileFreestyle',
      { code, isC, deferCompile, deferJavaCompile },
      compileTimeout
    );
    if (myGen !== activeFreestyleGen) return { aborted: true, compiled: false, compiler_log: '' };
    if (comp.compiled && comp.deferred) deferredCompileLangs.add(execLang);
    else deferredCompileLangs.delete(execLang);
    return {
      compiled: !!comp.compiled,
      deferred: Boolean(comp.deferred),
      compiler_log: comp.compiler_log || '',
    };
  } catch (e) {
    if (myGen !== activeFreestyleGen || (e && e.message === 'ABORTED')) {
      return { aborted: true, compiled: false, compiler_log: '' };
    }
    throw e;
  } finally {
    if (myGen === activeFreestyleGen) activeFreestyleLang = null;
  }
}

export function axiomExecFreestyleLive(lang, handlers = {}) {
  if (!axiomLiveSupported()) {
    throw new Error('Live interactive execution requires SharedArrayBuffer and cross-origin isolation.');
  }
  const execLang = lang === 'c' ? 'cpp' : lang;
  const lane = laneFor(execLang);
  const myGen = prepareFreestyleRun(execLang);
  const isDeferredCompile = deferredCompileLangs.delete(execLang);

  const sab = new SharedArrayBuffer(16 + 65536);
  const ctrl = new Int32Array(sab, 0, 4);
  const data = new Uint8Array(sab, 16);
  const enc = new TextEncoder();
  activeLiveCtrl = ctrl;

  if (!lane.worker) spawnLane(lane);

  const id = nextRequestId();
  const execTimeoutMs = (execLang === 'cpp' || execLang === 'java') ? FREESTYLE_NATIVE_TIMEOUT_MS : FREESTYLE_TIMEOUT_MS;
  const initialTimeoutMs = (isDeferredCompile && (execLang === 'cpp' || execLang === 'java'))
    ? compileTimeoutFor(execLang)
    : execTimeoutMs;
  let execStarted = !isDeferredCompile;
  let activeTimeoutMs = initialTimeoutMs;
  let settled = false;

  const pendingQueue = [];
  const writeUtf8Chunk = (bytes) => {
    let n = Math.min(bytes.length, data.length);
    if (n < bytes.length) {
      // Trim back to a valid UTF-8 character boundary
      while (n > 0 && (bytes[n] & 0xC0) === 0x80) n--;
    }
    data.set(bytes.subarray(0, n), 0);
    Atomics.store(ctrl, 1, n);
    Atomics.store(ctrl, 0, 2);
    Atomics.notify(ctrl, 0, 1);
    if (n < bytes.length) {
      pendingQueue.unshift({ type: 'bytes', bytes: bytes.subarray(n) });
    }
  };
  const flushPending = () => {
    if (pendingQueue.length === 0) return false;
    if (Atomics.load(ctrl, 0) !== 1) return false;
    const item = pendingQueue.shift();
    if (item.type === 'eof') {
      Atomics.store(ctrl, 0, 3);
      Atomics.notify(ctrl, 0, 1);
    } else {
      writeUtf8Chunk(item.bytes);
    }
    return true;
  };
  const writeBytes = (bytes) => {
    if (Atomics.load(ctrl, 0) === 1 && pendingQueue.length === 0) {
      writeUtf8Chunk(bytes);
    } else {
      pendingQueue.push({ type: 'bytes', bytes });
    }
  };

  const done = new Promise((resolve) => {
    const entry = {
      resolve: (r) => {
        if (settled) return;
        settled = true;
        if (activeLiveCtrl === ctrl) activeLiveCtrl = null;
        if (myGen === activeFreestyleGen) activeFreestyleLang = null;
        if (myGen !== activeFreestyleGen) {
          resolve({ aborted: true, timed_out: false, exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: '', streamed: true });
          return;
        }
        resolve({
          timed_out: false,
          needs_input: false,
          streamed: Boolean(r && r.streamed),
          compile_error: Boolean(r && r.compile_error),
          compiler_log: (r && r.compiler_log) || '',
          exit_code: r ? r.exit_code : 1,
          elapsed_ms: r ? r.elapsed_ms : 0,
          stdout_str: (r && r.stdout_str) || '',
          stderr_str: (r && r.stderr_str) || '',
        });
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        if (activeLiveCtrl === ctrl) activeLiveCtrl = null;
        if (myGen === activeFreestyleGen) activeFreestyleLang = null;
        const msg = err && err.message ? err.message : String(err);
        if (myGen !== activeFreestyleGen || msg === 'ABORTED') {
          resolve({ aborted: true, timed_out: false, exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: '', streamed: true });
          return;
        }
        if (msg === 'TIMEOUT') {
          const phase = (isDeferredCompile && !execStarted) ? 'Compilation' : 'Execution';
          resolve({ timed_out: true, exit_code: -1, elapsed_ms: activeTimeoutMs, stdout_str: '', stderr_str: `${phase} timed out (${activeTimeoutMs} ms limit).`, streamed: true });
          return;
        }
        resolve({ timed_out: false, exit_code: 1, elapsed_ms: 0, stdout_str: '', stderr_str: msg, streamed: true });
      },
      timer: null,
      onEvent: (msg) => {
        if (myGen !== activeFreestyleGen || settled) return;
        if (msg.type === 'term_exec_start') {
          if (!execStarted) {
            execStarted = true;
            activeTimeoutMs = execTimeoutMs;
            if (entry.timer && entry._armTimer) entry._armTimer();
          }
        } else if (msg.type === 'term_stream') {
          if (!execStarted) {
            execStarted = true;
            activeTimeoutMs = execTimeoutMs;
            if (entry.timer && entry._armTimer) entry._armTimer();
          }
          if (typeof handlers.onStream === 'function') handlers.onStream(msg.stream, msg.text || '');
        } else if (msg.type === 'term_need_input') {
          execStarted = true;
          activeTimeoutMs = execTimeoutMs;
          if (flushPending()) {
            if (entry._armTimer) entry._armTimer();
            return;
          }
          // Pause execution timeout while waiting on the user at a prompt.
          clearTimeout(entry.timer);
          entry.timer = null;
          if (typeof handlers.onNeedInput === 'function') handlers.onNeedInput();
        }
      },
    };
    const armTimer = () => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        if (lane.pending.has(id)) {
          lane.pending.delete(id);
          const timeoutErr = new Error('TIMEOUT');
          entry.reject(timeoutErr);
          const siblings = Array.from(lane.pending.values());
          lane.pending.clear();
          for (const sib of siblings) {
            if (sib.timer) clearTimeout(sib.timer);
            try { sib.reject(new Error('ABORTED')); } catch (_) {}
          }
          destroyLane(lane);
        }
      }, activeTimeoutMs);
    };
    entry._armTimer = armTimer;
    lane.pending.set(id, entry);
    armTimer();
    try {
      lane.worker.postMessage({ id, type: 'runFreestyle', sab, stdinStr: '', interactive: true, eof: false });
    } catch (err) {
      clearTimeout(entry.timer);
      lane.pending.delete(id);
      entry.reject(err);
    }
  });

  return {
    done,
    sendLine: (line) => {
      if (settled) return;
      const entry = lane.pending.get(id);
      if (entry && entry._armTimer) entry._armTimer();
      writeBytes(enc.encode(String(line) + '\n'));
    },
    sendEof: () => {
      if (settled) return;
      const entry = lane.pending.get(id);
      if (entry && entry._armTimer) entry._armTimer();
      if (Atomics.load(ctrl, 0) === 1 && pendingQueue.length === 0) {
        Atomics.store(ctrl, 0, 3);
        Atomics.notify(ctrl, 0, 1);
      } else {
        pendingQueue.push({ type: 'eof' });
      }
    },
    abort: () => {
      if (settled) return;
      try {
        Atomics.store(ctrl, 0, 4);
        Atomics.notify(ctrl, 0, 1);
      } catch (_) {}
      if (myGen === activeFreestyleGen) {
        axiomAbortFreestyle(execLang);
      }
    },
  };
}

export async function axiomExecFreestyle(lang, stdinStr, interactive, eof) {
  const execLang = lang === 'c' ? 'cpp' : lang;
  laneFor(execLang);
  const myGen = prepareFreestyleRun(execLang);
  deferredCompileLangs.delete(execLang);
  const timeoutMs = (execLang === 'cpp' || execLang === 'java') ? FREESTYLE_NATIVE_TIMEOUT_MS : FREESTYLE_TIMEOUT_MS;
  try {
    const r = await callLane(
      execLang,
      'runFreestyle',
      { stdinStr: stdinStr || '', interactive: !!interactive, eof: !!eof },
      timeoutMs
    );
    if (myGen !== activeFreestyleGen) {
      return { aborted: true, timed_out: false, needs_input: false, exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: '' };
    }
    return {
      timed_out: false,
      needs_input: !!r.needs_input,
      exit_code: r.exit_code,
      elapsed_ms: r.elapsed_ms,
      stdout_str: r.stdout_str || '',
      stderr_str: r.stderr_str || '',
    };
  } catch (e) {
    if (myGen !== activeFreestyleGen || (e && e.message === 'ABORTED')) {
      return {
        aborted: true,
        timed_out: false,
        needs_input: false,
        exit_code: -1,
        elapsed_ms: 0,
        stdout_str: '',
        stderr_str: '',
      };
    }
    if (e && e.message === 'TIMEOUT') {
      return {
        timed_out: true,
        needs_input: false,
        exit_code: -1,
        elapsed_ms: timeoutMs,
        stdout_str: '',
        stderr_str: `Execution timed out (${timeoutMs} ms limit).`,
      };
    }
    throw e;
  } finally {
    if (myGen === activeFreestyleGen) activeFreestyleLang = null;
  }
}
