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
} = self.DISCE_WORKER;

const JAVA_WORKER_URL = 'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/worker-java.js';
const TEAVM_BASE_URL = 'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/';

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

const ensureJavaDrivers = createDriverLoader('Java', './tests/lang/java');

let runtimePromise = null;
let cachedTestLevelId = null;
let cachedTestQid = null;
let cachedSingleSrc = null;
let cachedRun0 = null;
let cachedFreeSrc = null;

function clearTestCache() {
  cachedTestLevelId = null;
  cachedTestQid = null;
  cachedSingleSrc = null;
  cachedRun0 = null;
}

function isTimeoutError(stderr) {
  return /did not finish within/i.test(String(stderr || ''));
}

function ensureRuntime() {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    const res = await fetch(JAVA_WORKER_URL);
    if (!res.ok) throw new Error(`Failed to fetch Java worker (${res.status})`);
    let code = await res.text();
    // Patch worker-java.js so freestyle runs can pass a SharedArrayBuffer for real blocking System.in & live stdout/stderr streaming.
    const oldRead = 'v.readStdin=()=>o<s.length?s[o++]:-1,v.putcharStdout=T=>{c+=String.fromCharCode(T&65535)},v.putcharStderr=T=>{i+=String.fromCharCode(T&65535)}';
    const newRead = `let _live=globalThis.__disceLiveSab,_lc=_live?new Int32Array(_live,0,4):null,_ld=_live?new Uint8Array(_live,16):null,_lq=new Uint8Array(0),_lp=0,_leof=false,_so="",_se="",_fl=()=>{if(_so){self.postMessage({type:"term_stream",stream:"stdout",text:_so});_so=""}if(_se){self.postMessage({type:"term_stream",stream:"stderr",text:_se});_se=""}};globalThis.__disceJavaFlush=_fl;v.readStdin=()=>{if(!_live)return o<s.length?s[o++]:-1;while(_lp>=_lq.length){if(_leof)return-1;_fl();Atomics.store(_lc,0,1);self.postMessage({type:"term_need_input"});while(Atomics.load(_lc,0)===1)Atomics.wait(_lc,0,1);let st=Atomics.exchange(_lc,0,0);if(st!==2){_leof=true;return-1}let n=Math.max(0,Math.min(_ld.length,Atomics.load(_lc,1)));if(n===0)continue;_lq=_ld.slice(0,n);_lp=0}return _lq[_lp++]},v.putcharStdout=T=>{if(c.length>=${MAX_STDOUT})return;let ch=String.fromCharCode(T&65535);c+=ch;if(_live){_so+=ch;if(ch==="\\n"||ch===" "||ch===":"||_so.length>=16)_fl()}},v.putcharStderr=T=>{if(i.length>=${MAX_STDERR})return;let ch=String.fromCharCode(T&65535);i+=ch;if(_live){_se+=ch;if(ch==="\\n"||ch===" "||ch===":"||_se.length>=16)_fl()}}`;
    const oldRunAnchor = 'if(e==="run")try{let r=await pt(t.data.source,t.data.mainClass||"Main",t.data.input||"",t.data.platform||"posix");';
    const newRunAnchor = 'if(e==="run")try{globalThis.__disceLiveSab=t.data.sab||null;globalThis.__disceJavaFlush=null;let r=await pt(t.data.source,t.data.mainClass||"Main",t.data.input||"",t.data.platform||"posix");if(globalThis.__disceJavaFlush)globalThis.__disceJavaFlush();globalThis.__disceLiveSab=null;globalThis.__disceJavaFlush=null;';
    const oldTimeoutAnchor = 'if(performance.now()-w>Me)throw new Error(`program did not finish within ${Me} ms`);';
    const newTimeoutAnchor = 'if(!globalThis.__disceLiveSab&&performance.now()-w>Me)throw new Error(`program did not finish within ${Me} ms`);';

    if (!code.includes(oldRead)) {
      console.warn('[DISCE java_worker] worker-java.js readStdin/stdout patch anchor not found; live SAB stdin/stdout streaming and output caps will be unavailable.');
    } else {
      code = code.replace(oldRead, newRead);
      if (code.includes(oldRunAnchor)) {
        code = code.replace(oldRunAnchor, newRunAnchor);
      } else {
        console.warn('[DISCE java_worker] worker-java.js run-handler patch anchor not found.');
      }
      if (code.includes(oldTimeoutAnchor)) {
        code = code.replace(oldTimeoutAnchor, newTimeoutAnchor);
      } else {
        console.warn('[DISCE java_worker] worker-java.js timeout patch anchor not found.');
      }
    }
    const blob = new Blob([code], { type: 'text/javascript' });
    const blobUrl = URL.createObjectURL(blob);
    let urlRevoked = false;
    const revokeUrl = () => {
      if (!urlRevoked) {
        urlRevoked = true;
        URL.revokeObjectURL(blobUrl);
      }
    };

    let worker;
    try {
      worker = new Worker(blobUrl);
    } catch (err) {
      revokeUrl();
      throw err;
    }

    let resolveInit = null;
    let rejectInit = null;
    const runQueue = [];
    let activeRun = null;

    const failAllPending = (err) => {
      if (rejectInit) {
        rejectInit(err);
        resolveInit = null;
        rejectInit = null;
      }
      if (activeRun) {
        const done = activeRun.resolve;
        activeRun = null;
        done({ ok: false, stdout: '', stderr: err.message, exitCode: 1, timedOut: false, crashed: true });
      }
      while (runQueue.length > 0) {
        const item = runQueue.shift();
        item.resolve({ ok: false, stdout: '', stderr: err.message, exitCode: 1, timedOut: false, crashed: true });
      }
    };

    const pumpQueue = () => {
      if (activeRun || runQueue.length === 0) return;
      activeRun = runQueue.shift();
      worker.postMessage({
        cmd: 'run',
        source: activeRun.source,
        input: activeRun.options.input ?? '',
        mainClass: activeRun.options.mainClass || 'Main',
        platform: 'posix',
        sab: activeRun.options.sab || null,
      });
    };

    worker.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'initialized') {
        revokeUrl();
        if (resolveInit) resolveInit();
        resolveInit = null;
        rejectInit = null;
        return;
      }
      if (msg.type === 'init-error') {
        revokeUrl();
        try { worker.terminate(); } catch (_) {}
        failAllPending(new Error(String(msg.error || 'Java runtime init failed')));
        return;
      }
      if (msg.type === 'term_stream' || msg.type === 'term_need_input') {
        if (activeRun && activeRun.options && activeRun.options.reqId != null) {
          self.postMessage({ ...msg, id: activeRun.options.reqId });
        }
        return;
      }
      if (msg.type === 'result') {
        if (activeRun) {
          const done = activeRun.resolve;
          activeRun = null;
          const stderr = String(msg.stderr || msg.error || '');
          done({
            ok: !!msg.ok,
            stdout: String(msg.stdout || ''),
            stderr,
            exitCode: Number(msg.exitCode ?? 1),
            runMs: msg.runMs,
            timedOut: isTimeoutError(stderr),
            crashed: false,
          });
          pumpQueue();
        }
      }
    };

    worker.onerror = (err) => {
      revokeUrl();
      failAllPending(new Error((err && err.message) || 'Java inner worker crashed'));
      try { worker.terminate(); } catch (_) {}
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
          runQueue.push({ source, options, resolve });
          pumpQueue();
        });
      },
    };
  })().catch((err) => {
    runtimePromise = null;
    throw err;
  });
  return runtimePromise;
}

function remapCompilerLog(log, offset, maxUserLine) {
  if (!log || !offset) return String(log || '');
  return String(log).replace(/Main\.java:(\d+)/g, (_, ln) => {
    const num = Number(ln);
    if (num <= offset) return `preamble:${num}`;
    const userLn = num - offset;
    if (maxUserLine > 0 && userLn > maxUserLine) return `driver:${userLn - maxUserLine}`;
    return `Solution.java:${userLn}`;
  });
}

function sanitizeUserCodeForMainFile(src) {
  const code = String(src || '');
  const stripped = stripCommentsAndStrings(code);
  const re = /\bpublic\s+((?:final|abstract|sealed|non-sealed)\s+)?(class|interface|enum|record)\s+Solution\b/g;
  let out = '';
  let lastIdx = 0;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    out += code.slice(lastIdx, m.index);
    const matched = code.slice(m.index, m.index + m[0].length);
    out += matched.replace(/^public\s+/, '');
    lastIdx = m.index + m[0].length;
  }
  out += code.slice(lastIdx);
  return out;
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

/**
 * Replaces comments and string/char literal bodies with spaces (preserving newlines & length)
 * so declaration scans never match inside comments or strings and character offsets stay aligned.
 */
function stripCommentsAndStrings(code) {
  const out = code.split('');
  const n = code.length;
  let i = 0;
  while (i < n) {
    const c = code[i];
    const next = i + 1 < n ? code[i + 1] : '';
    if (c === '/' && next === '/') {
      out[i++] = ' ';
      out[i++] = ' ';
      while (i < n && code[i] !== '\n') out[i++] = ' ';
    } else if (c === '/' && next === '*') {
      out[i++] = ' ';
      out[i++] = ' ';
      while (i < n) {
        if (code[i] === '*' && i + 1 < n && code[i + 1] === '/') {
          out[i++] = ' ';
          out[i++] = ' ';
          break;
        }
        if (code[i] !== '\n') out[i] = ' ';
        i++;
      }
    } else if (c === '"') {
      if (next === '"' && i + 2 < n && code[i + 2] === '"') {
        out[i++] = ' ';
        out[i++] = ' ';
        out[i++] = ' ';
        while (i < n) {
          if (code[i] === '\\' && i + 1 < n) {
            if (code[i] !== '\n') out[i] = ' ';
            i++;
            if (i < n && code[i] !== '\n') out[i] = ' ';
            i++;
            continue;
          }
          if (code[i] === '"' && i + 1 < n && code[i + 1] === '"' && i + 2 < n && code[i + 2] === '"') {
            out[i++] = ' ';
            out[i++] = ' ';
            out[i++] = ' ';
            break;
          }
          if (code[i] !== '\n') out[i] = ' ';
          i++;
        }
      } else {
        out[i++] = ' ';
        while (i < n) {
          if (code[i] === '\\' && i + 1 < n) {
            if (code[i] !== '\n') out[i] = ' ';
            i++;
            if (i < n && code[i] !== '\n') out[i] = ' ';
            i++;
            continue;
          }
          const ch = code[i];
          if (ch !== '\n') out[i] = ' ';
          i++;
          if (ch === '"') break;
        }
      }
    } else if (c === "'") {
      out[i++] = ' ';
      while (i < n) {
        if (code[i] === '\\' && i + 1 < n) {
          if (code[i] !== '\n') out[i] = ' ';
          i++;
          if (i < n && code[i] !== '\n') out[i] = ' ';
          i++;
          continue;
        }
        const ch = code[i];
        if (ch !== '\n') out[i] = ' ';
        i++;
        if (ch === "'") break;
      }
    } else {
      i++;
    }
  }
  return out.join('');
}

function findTopLevelClasses(stripped) {
  const classes = [];
  const re = /\b(?:(public)\s+)?(?:(?:final|abstract|sealed|non-sealed)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let depth = 0;
  let cursor = 0;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    while (cursor < match.index) {
      if (stripped[cursor] === '{') depth++;
      else if (stripped[cursor] === '}') depth--;
      cursor++;
    }
    if (depth !== 0) continue;
    const openBrace = stripped.indexOf('{', match.index + match[0].length);
    if (openBrace === -1) continue;
    let bodyDepth = 1;
    let j = openBrace + 1;
    while (j < stripped.length && bodyDepth > 0) {
      if (stripped[j] === '{') bodyDepth++;
      else if (stripped[j] === '}') bodyDepth--;
      j++;
    }
    re.lastIndex = j;
    cursor = j;
    depth = 0;
    const body = stripped.slice(openBrace, j);
    const hasMain = /\bstatic\s+void\s+main\s*\(\s*String(?:\s*\[\s*\]|\s*\.\.\.)\s*[A-Za-z_$][A-Za-z0-9_$]*\s*(?:\[\s*\])?\s*\)/.test(body)
      || /\bstatic\s+void\s+main\s*\(\s*String\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\[\s*\]\s*\)/.test(body);
    classes.push({
      isPublic: Boolean(match[1]),
      name: match[2],
      index: match.index,
      hasMain,
    });
  }
  return classes;
}

const JAVA_LINE_IN_HELPER = [
  '',
  'class _DisceLineIn extends java.io.InputStream {',
  '    private static _DisceLineIn INST;',
  '    static java.io.InputStream get() {',
  '        if (INST == null) INST = new _DisceLineIn(System.in);',
  '        return INST;',
  '    }',
  '    private final java.io.InputStream in;',
  '    private _DisceLineIn(java.io.InputStream in) { this.in = in; }',
  '    public int read() throws java.io.IOException { System.out.flush(); System.err.flush(); return in.read(); }',
  '    public int read(byte[] b, int off, int len) throws java.io.IOException {',
  '        if (len == 0) return 0;',
  '        System.out.flush();',
  '        System.err.flush();',
  '        int c = in.read();',
  '        if (c == -1) return -1;',
  '        b[off] = (byte) c;',
  '        if (c == 10) return 1;',
  '        int i = 1;',
  '        while (i < len) {',
  '            c = in.read();',
  '            if (c == -1) break;',
  '            b[off + i++] = (byte) c;',
  '            if (c == 10) break;',
  '        }',
  '        return i;',
  '    }',
  '}',
  'class _DisceScanner implements java.io.Closeable {',
  '    private final java.io.InputStream in;',
  '    private String line = null;',
  '    private int pos = 0;',
  '    private boolean hasBufferedLine = false;',
  '    private boolean eof = false;',
  '    private String delimRegex = null;',
  '    _DisceScanner(java.io.InputStream in) { this.in = in; }',
  '    private String readRawLine() {',
  '        if (eof) return null;',
  '        System.out.flush();',
  '        System.err.flush();',
  '        java.io.ByteArrayOutputStream baos = new java.io.ByteArrayOutputStream();',
  '        try {',
  '            int c;',
  '            while ((c = in.read()) != -1) {',
  '                if (c == 10) return new String(baos.toByteArray(), java.nio.charset.StandardCharsets.UTF_8);',
  '                if (c != 13) baos.write(c);',
  '            }',
  '        } catch (java.io.IOException e) { eof = true; }',
  '        eof = true;',
  '        return baos.size() > 0 ? new String(baos.toByteArray(), java.nio.charset.StandardCharsets.UTF_8) : null;',
  '    }',
  '    private boolean isDelim(char ch) {',
  '        if (delimRegex == null) return Character.isWhitespace(ch);',
  '        return java.util.regex.Pattern.matches(delimRegex, String.valueOf(ch));',
  '    }',
  '    private boolean ensureToken() {',
  '        while (true) {',
  '            if (line == null || pos >= line.length()) {',
  '                line = readRawLine();',
  '                pos = 0;',
  '                hasBufferedLine = (line != null);',
  '                if (line == null) return false;',
  '            }',
  '            while (pos < line.length() && isDelim(line.charAt(pos))) pos++;',
  '            if (pos < line.length()) return true;',
  '            line = null;',
  '            hasBufferedLine = false;',
  '        }',
  '    }',
  '    public boolean hasNext() { return ensureToken(); }',
  '    public boolean hasNextLine() {',
  '        if (hasBufferedLine) return true;',
  '        if (eof) return false;',
  '        line = readRawLine();',
  '        pos = 0;',
  '        hasBufferedLine = (line != null);',
  '        return hasBufferedLine;',
  '    }',
  '    public String next() {',
  '        if (!ensureToken()) throw new java.util.NoSuchElementException();',
  '        int start = pos;',
  '        while (pos < line.length() && !isDelim(line.charAt(pos))) pos++;',
  '        return line.substring(start, pos);',
  '    }',
  '    public String nextLine() {',
  '        if (hasBufferedLine) {',
  '            String rest = line.substring(pos);',
  '            line = null;',
  '            pos = 0;',
  '            hasBufferedLine = false;',
  '            return rest;',
  '        }',
  '        line = null;',
  '        pos = 0;',
  '        String s = readRawLine();',
  '        if (s == null) throw new java.util.NoSuchElementException();',
  '        return s;',
  '    }',
  '    public _DisceScanner useDelimiter(String pattern) { this.delimRegex = pattern; return this; }',
  '    public int nextInt() { return Integer.parseInt(next()); }',
  '    public long nextLong() { return Long.parseLong(next()); }',
  '    public byte nextByte() { return Byte.parseByte(next()); }',
  '    public short nextShort() { return Short.parseShort(next()); }',
  '    public double nextDouble() { return Double.parseDouble(next()); }',
  '    public float nextFloat() { return Float.parseFloat(next()); }',
  '    public boolean nextBoolean() { return Boolean.parseBoolean(next()); }',
  '    private String peekToken() {',
  '        if (!ensureToken()) return null;',
  '        int start = pos, end = pos;',
  '        while (end < line.length() && !isDelim(line.charAt(end))) end++;',
  '        return line.substring(start, end);',
  '    }',
  '    public boolean hasNextDouble() {',
  '        String tok = peekToken();',
  '        if (tok == null) return false;',
  '        try { Double.parseDouble(tok); return true; } catch (Exception e) { return false; }',
  '    }',
  '    public boolean hasNextBoolean() {',
  '        String tok = peekToken();',
  '        if (tok == null) return false;',
  '        return tok.equalsIgnoreCase("true") || tok.equalsIgnoreCase("false");',
  '    }',
  '    public boolean hasNextInt() {',
  '        String tok = peekToken();',
  '        if (tok == null) return false;',
  '        try { Integer.parseInt(tok); return true; } catch (Exception e) { return false; }',
  '    }',
  '    public boolean hasNextLong() {',
  '        String tok = peekToken();',
  '        if (tok == null) return false;',
  '        try { Long.parseLong(tok); return true; } catch (Exception e) { return false; }',
  '    }',
  '    public void close() {}',
  '}',
].join('\n');

function wrapJavaLiveStdin(source) {
  const code = String(source || '');
  if (code.includes('_DisceLineIn')) return code;
  let stripped = stripCommentsAndStrings(code);
  // First rewrite `Scanner <name> = new Scanner(System.in)` -> `_DisceScanner <name> = new _DisceScanner(_DisceLineIn.get())`
  let out = '';
  let lastIdx = 0;
  let changed = false;
  const scRe = /\b(?:(?:java\.util\.)?Scanner|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*new\s+(?:java\.util\.)?Scanner\s*\(\s*System\s*\.\s*in\s*\)/g;
  let m;
  while ((m = scRe.exec(stripped)) !== null) {
    out += code.slice(lastIdx, m.index) + `_DisceScanner ${m[1]} = new _DisceScanner(_DisceLineIn.get())`;
    lastIdx = m.index + m[0].length;
    changed = true;
  }
  let cur = out + code.slice(lastIdx);

  // Also rewrite split declarations like `Scanner sc; ... sc = new Scanner(System.in);`
  stripped = stripCommentsAndStrings(cur);
  const splitAssignRe = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*new\s+(?:java\.util\.)?Scanner\s*\(\s*System\s*\.\s*in\s*\)/g;
  const splitVars = new Set();
  while ((m = splitAssignRe.exec(stripped)) !== null) {
    splitVars.add(m[1]);
  }
  if (splitVars.size > 0) {
    out = '';
    lastIdx = 0;
    splitAssignRe.lastIndex = 0;
    while ((m = splitAssignRe.exec(stripped)) !== null) {
      out += cur.slice(lastIdx, m.index) + `${m[1]} = new _DisceScanner(_DisceLineIn.get())`;
      lastIdx = m.index + m[0].length;
      changed = true;
    }
    cur = out + cur.slice(lastIdx);
    for (const vn of splitVars) {
      const escapedVn = vn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const declRe = new RegExp(`\\b(?:java\\.util\\.)?Scanner\\s+(${escapedVn})\\b`, 'g');
      stripped = stripCommentsAndStrings(cur);
      out = '';
      lastIdx = 0;
      while ((m = declRe.exec(stripped)) !== null) {
        out += cur.slice(lastIdx, m.index) + `_DisceScanner ${m[1]}`;
        lastIdx = m.index + m[0].length;
        changed = true;
      }
      cur = out + cur.slice(lastIdx);
    }
  }

  // Then rewrite any remaining `System.in` references to `_DisceLineIn.get()`
  stripped = stripCommentsAndStrings(cur);
  out = '';
  lastIdx = 0;
  const inRe = /\bSystem\s*\.\s*in\b/g;
  while ((m = inRe.exec(stripped)) !== null) {
    out += cur.slice(lastIdx, m.index) + '_DisceLineIn.get()';
    lastIdx = m.index + m[0].length;
    changed = true;
  }
  if (!changed) return code;
  out += cur.slice(lastIdx);
  return out + JAVA_LINE_IN_HELPER;
}

function prepareFreestyleSource(rawCode) {
  const code = String(rawCode || '');
  const stripped = stripCommentsAndStrings(code);
  const classes = findTopLevelClasses(stripped);

  const mainClassInfo = classes.find((c) => c.hasMain) || classes.find((c) => c.isPublic) || null;
  if (!mainClassInfo) {
    return { source: code, mainClass: 'Main' };
  }

  let source = code;
  // Strip `public ` from top-level public classes whose name != 'Main' so javac in Main.java accepts them.
  const toStrip = classes
    .filter((c) => c.isPublic && c.name !== 'Main')
    .sort((a, b) => b.index - a.index);
  for (const cls of toStrip) {
    if (source.slice(cls.index, cls.index + 6) === 'public') {
      source = source.slice(0, cls.index) + source.slice(cls.index + 6).replace(/^\s+/, '');
    }
  }

  return { source, mainClass: mainClassInfo.name };
}

self.onmessage = async (ev) => {
  const { id, type } = ev.data || {};
  try {
    if (type === 'warmup') {
      await ensureRuntime();
      self.postMessage({ id, ok: true, res: { warmed: true } });
      return;
    }

    if (type === 'compileQuestion') {
      const [testsMap, drvMap, runtime] = await Promise.all([
        ensureLevelTests(ev.data.levelId),
        ensureJavaDrivers(ev.data.levelId),
        ensureRuntime(),
      ]);
      const q = testsMap.get(ev.data.qid);
      const drv = drvMap.get(ev.data.qid);
      if (!q || !drv) {
        clearTestCache();
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: 'Unknown question ID or missing Java driver.', testCount: 0 } });
        return;
      }
      const userSrc = String(ev.data.src || '');
      const userLineCount = userSrc.split('\n').length;
      const singleSrc = buildSingleHarness(userSrc, drv);
      const sampleInp = q.tests.length > 0 ? xorDecodeB64(q.tests[0][0], XOR_IN) : '';
      const run0 = await runtime.run(singleSrc, { input: sampleInp, mainClass: 'Main' });

      // Note: run0.timedOut occurs during execution *after* javac succeeded, so let
      // runQuestionTest(0) report TLE cleanly instead of misclassifying as a compile error.
      if (run0.crashed || (!run0.timedOut && !run0.ok && run0.runMs == null)) {
        clearTestCache();
        const fallback = run0.crashed ? 'Java runtime crashed.' : 'Compilation failed.';
        const log = remapCompilerLog(run0.stderr || fallback, PREAMBLE_LINE_OFFSET, userLineCount);
        self.postMessage({ id, ok: true, res: { compiled: false, compiler_log: log, testCount: q.tests.length } });
        return;
      }

      cachedTestLevelId = ev.data.levelId;
      cachedTestQid = q.id;
      cachedSingleSrc = singleSrc;
      cachedRun0 = q.tests.length > 0 ? run0 : null;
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
        run = await (await ensureRuntime()).run(cachedSingleSrc, { input: inp, mainClass: 'Main' });
      }
      const stdout = (run.stdout || '').slice(0, MAX_STDOUT);
      const actual = normalizeOutput(stdout);
      const tle = Boolean(run.timedOut);
      const exitCode = run.exitCode;
      const passed = !tle && exitCode === 0 && outputsMatch(actual, exp);
      const status = tle ? 'TLE' : (passed ? 'AC' : (exitCode !== 0 ? 'RE' : 'WA'));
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
          status,
        }),
      });
      return;
    }

    if (type === 'runQuestionCustom') {
      if (cachedTestLevelId !== ev.data.levelId || cachedTestQid !== ev.data.qid || !cachedSingleSrc) {
        self.postMessage({ id, ok: true, res: { status: 'RE', exit_code: -1, elapsed_ms: 0, stdout_str: '', stderr_str: 'No compiled Java class loaded.' } });
        return;
      }
      const runtime = await ensureRuntime();
      const run = await runtime.run(cachedSingleSrc, { input: String(ev.data.customStdin || ''), mainClass: 'Main' });
      const tle = Boolean(run.timedOut);
      const status = tle ? 'TLE' : (run.exitCode !== 0 ? 'RE' : 'OK');
      self.postMessage({
        id,
        ok: true,
        res: shapeCustomResult({
          exitCode: run.exitCode,
          elapsedMs: run.runMs,
          stdout: run.stdout,
          stderr: run.stderr,
          status,
        }),
      });
      return;
    }

    if (type === 'compileFreestyle') {
      const runtime = await ensureRuntime();
      const { source, mainClass } = prepareFreestyleSource(ev.data.code);
      if (ev.data.deferCompile ?? ev.data.deferJavaCompile) {
        cachedFreeSrc = { source, mainClass };
        self.postMessage({ id, ok: true, res: { compiled: true, deferred: true, compiler_log: '' } });
        return;
      }
      const run0 = await runtime.run(source, { input: '', mainClass });
      if (run0.crashed || (!run0.timedOut && !run0.ok && run0.runMs == null)) {
        cachedFreeSrc = null;
        const fallback = run0.crashed ? 'Java runtime crashed.' : 'Compilation failed.';
        self.postMessage({
          id,
          ok: true,
          res: {
            compiled: false,
            compiler_log: run0.stderr || fallback,
          },
        });
        return;
      }
      cachedFreeSrc = { source, mainClass };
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
      const hasSab = Boolean(ev.data.sab);
      const runSource = hasSab ? wrapJavaLiveStdin(cachedFreeSrc.source) : cachedFreeSrc.source;
      const run = await (await ensureRuntime()).run(runSource, {
        input: stdinStr,
        mainClass: cachedFreeSrc.mainClass,
        sab: ev.data.sab || null,
        reqId: id,
      });
      const tle = Boolean(run.timedOut);
      const isCompErr = Boolean(run.crashed || (!tle && !run.ok && run.runMs == null && run.stderr));
      const status = isCompErr ? 'CE' : (tle ? 'TLE' : (run.exitCode !== 0 ? 'RE' : 'OK'));
      self.postMessage({
        id,
        ok: true,
        res: shapeFreestyleResult({
          status,
          compileError: isCompErr,
          compilerLog: isCompErr ? (run.stderr || 'Compilation failed.') : '',
          streamed: hasSab,
          needsInput: false,
          exitCode: run.exitCode,
          elapsedMs: run.runMs,
          stdout: run.stdout,
          stderr: run.stderr,
        }),
      });
      return;
    }

    self.postMessage({ id, ok: false, error: 'Unknown message type: ' + type });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
