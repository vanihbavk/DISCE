// Syntax highlighters for C, C++, Java, Python, and JavaScript plus IDE code frame rendering.

import { escapeHtml } from './markdown.js';

const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'const', 'continue', 'default', 'do', 'else', 'enum', 'extern',
  'for', 'goto', 'if', 'inline', 'register', 'restrict', 'return', 'sizeof', 'static',
  'struct', 'switch', 'typedef', 'union', 'volatile', 'while', 'true', 'false', 'NULL',
]);

const C_TYPES = new Set([
  'char', 'double', 'float', 'int', 'long', 'short', 'signed', 'unsigned', 'void', '_Bool', 'bool',
  'size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t',
  'int8_t', 'int16_t', 'int32_t', 'int64_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'FILE', 'EOF', 'stdin', 'stdout', 'stderr',
  'INT_MIN', 'INT_MAX', 'UINT_MAX', 'LONG_MIN', 'LONG_MAX', 'LLONG_MIN', 'LLONG_MAX', 'ULLONG_MAX',
  'CHAR_BIT', 'DBL_MAX', 'FLT_MAX',
]);

const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'do',
  'else', 'enum', 'extends', 'final', 'finally', 'for', 'goto', 'if', 'implements', 'import',
  'instanceof', 'interface', 'native', 'new', 'package', 'private', 'protected', 'public',
  'record', 'return', 'sealed', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this',
  'throw', 'throws', 'transient', 'try', 'var', 'volatile', 'while', 'yield', 'permits',
  'non-sealed', 'true', 'false', 'null',
]);

const JAVA_TYPES = new Set([
  'boolean', 'byte', 'char', 'double', 'float', 'int', 'long', 'short', 'void',
  'String', 'Integer', 'Long', 'Double', 'Float', 'Boolean', 'Character', 'Byte', 'Short', 'Number',
  'Object', 'Class', 'Math', 'Arrays', 'Collections', 'Comparator', 'Comparable', 'Iterable', 'Iterator',
  'List', 'ArrayList', 'LinkedList', 'Map', 'HashMap', 'TreeMap', 'LinkedHashMap',
  'Set', 'HashSet', 'TreeSet', 'LinkedHashSet', 'Queue', 'Deque', 'ArrayDeque', 'PriorityQueue',
  'Stack', 'StringBuilder', 'StringBuffer', 'BigInteger', 'BigDecimal', 'Optional', 'Stream', 'Collectors',
  'Scanner', 'BufferedReader', 'InputStreamReader', 'PrintWriter', 'StringTokenizer', 'System',
  'Exception', 'RuntimeException', 'NullPointerException', 'IllegalArgumentException',
  'IndexOutOfBoundsException', 'ArrayIndexOutOfBoundsException', 'ArithmeticException',
  'IOException', 'StackOverflowError',
]);

const CPP_KEYWORDS = new Set([
  ...C_KEYWORDS,
  'alignas', 'alignof', 'and', 'and_eq', 'asm', 'bitand', 'bitor', 'catch', 'class',
  'co_await', 'co_return', 'co_yield', 'compl', 'concept', 'consteval', 'constexpr', 'constinit',
  'const_cast', 'decltype', 'delete', 'dynamic_cast', 'explicit', 'export', 'friend', 'mutable',
  'namespace', 'new', 'noexcept', 'not', 'not_eq', 'nullptr', 'operator', 'or', 'or_eq',
  'private', 'protected', 'public', 'reinterpret_cast', 'requires', 'static_assert', 'static_cast',
  'template', 'this', 'thread_local', 'throw', 'try', 'typeid', 'typename', 'using', 'virtual',
  'xor', 'xor_eq',
]);

const CPP_TYPES = new Set([
  ...C_TYPES,
  'wchar_t', 'char8_t', 'char16_t', 'char32_t',
  'std', 'vector', 'string', 'string_view', 'array', 'list', 'forward_list', 'deque', 'queue',
  'priority_queue', 'stack', 'map', 'multimap', 'set', 'multiset', 'unordered_map', 'unordered_set',
  'pair', 'tuple', 'optional', 'variant', 'any', 'span', 'bitset',
  'unique_ptr', 'shared_ptr', 'weak_ptr', 'function',
  'istream', 'ostream', 'ifstream', 'ofstream', 'stringstream', 'istringstream', 'ostringstream',
  'cout', 'cin', 'cerr', 'endl', 'sort', 'stable_sort', 'swap', 'min', 'max', 'move', 'forward',
  'make_pair', 'make_tuple', 'make_unique', 'make_shared', 'lower_bound', 'upper_bound',
  'binary_search', 'reverse', 'accumulate', 'numeric_limits',
  'exception', 'runtime_error', 'invalid_argument', 'out_of_range',
]);

export function highlightCFamily(src, kwSet, typeSet, allowPreproc) {
  let out = '';
  let plain = '';
  let i = 0;
  const n = src.length;
  const flushPlain = () => {
    if (plain) {
      out += escapeHtml(plain);
      plain = '';
    }
  };
  while (i < n) {
    if (src[i] === '/' && src[i + 1] === '/') {
      flushPlain();
      const end = src.indexOf('\n', i);
      const seg = end === -1 ? src.slice(i) : src.slice(i, end);
      out += `<span class="tok-cmt">${escapeHtml(seg)}</span>`;
      i += seg.length;
      continue;
    }
    if (src[i] === '/' && src[i + 1] === '*') {
      flushPlain();
      const end = src.indexOf('*/', i + 2);
      const seg = end === -1 ? src.slice(i) : src.slice(i, end + 2);
      out += `<span class="tok-cmt">${escapeHtml(seg)}</span>`;
      i += seg.length;
      continue;
    }
    if (allowPreproc && src[i] === '#' && (i === 0 || src[i - 1] === '\n' || /^[ \t]*$/.test(src.slice(src.lastIndexOf('\n', i - 1) + 1, i)))) {
      flushPlain();
      const end = src.indexOf('\n', i);
      const seg = end === -1 ? src.slice(i) : src.slice(i, end);
      const incM = seg.match(/^([ \t]*#[ \t]*include)([ \t]+)(<[^>\n]+>|"[^"\n]+")([\s\S]*)$/);
      if (incM) {
        out += `<span class="tok-pp">${escapeHtml(incM[1])}</span>${escapeHtml(incM[2])}<span class="tok-str">${escapeHtml(incM[3])}</span>${escapeHtml(incM[4])}`;
      } else {
        out += `<span class="tok-pp">${escapeHtml(seg)}</span>`;
      }
      i += seg.length;
      continue;
    }
    if (!allowPreproc && src[i] === '@') {
      flushPlain();
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.]/.test(src[j])) j++;
      out += `<span class="tok-pp">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (!allowPreproc && src.slice(i, i + 3) === '"""') {
      flushPlain();
      let j = i + 3;
      while (j < n) {
        if (src[j] === '\\' && j + 1 < n) { j += 2; continue; }
        if (src.slice(j, j + 3) === '"""') { j += 3; break; }
        j++;
      }
      out += `<span class="tok-str">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (allowPreproc && src[i] === 'R' && src[i + 1] === '"' && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]))) {
      let dEnd = i + 2;
      while (dEnd < n && dEnd - (i + 2) <= 16 && src[dEnd] !== '(' && !/[\s)\\\n]/.test(src[dEnd])) dEnd++;
      if (dEnd < n && src[dEnd] === '(') {
        flushPlain();
        const delim = src.slice(i + 2, dEnd);
        const closeSeq = ')' + delim + '"';
        const closeIdx = src.indexOf(closeSeq, dEnd + 1);
        const endIdx = closeIdx === -1 ? n : closeIdx + closeSeq.length;
        out += `<span class="tok-str">${escapeHtml(src.slice(i, endIdx))}</span>`;
        i = endIdx;
        continue;
      }
    }
    if (src[i] === '"' || src[i] === "'") {
      flushPlain();
      const q = src[i];
      let j = i + 1;
      while (j < n && src[j] !== q && src[j] !== '\n') {
        if (src[j] === '\\' && j + 1 < n) j += 2;
        else j++;
      }
      if (j < n && src[j] === q) j++;
      out += `<span class="tok-str">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (/[0-9]/.test(src[i]) && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]))) {
      flushPlain();
      let j = i;
      while (j < n) {
        const ch = src[j];
        if (ch === "'" && j + 1 < n && /[0-9a-fA-F]/.test(src[j + 1])) { j++; continue; }
        if ((ch === '+' || ch === '-') && (src[j - 1] === 'e' || src[j - 1] === 'E' || src[j - 1] === 'p' || src[j - 1] === 'P')) { j++; continue; }
        if (/[0-9a-fA-FbBoOxXuUlLdDeEpP._]/.test(ch)) { j++; continue; }
        break;
      }
      out += `<span class="tok-num">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(src[i])) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      const word = src.slice(i, j);
      if (kwSet.has(word)) {
        flushPlain();
        out += `<span class="tok-kw">${word}</span>`;
      } else if (typeSet && typeSet.has(word)) {
        flushPlain();
        out += `<span class="tok-type">${word}</span>`;
      } else {
        let k = j;
        while (k < n && src[k] === ' ') k++;
        if (src[k] === '(') {
          flushPlain();
          out += `<span class="tok-fn">${word}</span>`;
        } else {
          plain += word;
        }
      }
      i = j;
      continue;
    }
    plain += src[i];
    i++;
  }
  flushPlain();
  if (src.endsWith('\n')) out += ' ';
  return out;
}

const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class',
  'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global',
  'if', 'import', 'in', 'is', 'lambda', 'match', 'nonlocal', 'not', 'or', 'pass', 'raise',
  'return', 'try', 'while', 'with', 'yield',
]);

const PY_TYPES = new Set([
  'int', 'float', 'str', 'bool', 'bytes', 'bytearray', 'complex', 'list', 'dict', 'set', 'frozenset',
  'tuple', 'range', 'len', 'print', 'input', 'enumerate', 'zip', 'map', 'filter', 'sorted', 'reversed',
  'sum', 'min', 'max', 'abs', 'round', 'pow', 'divmod', 'any', 'all', 'chr', 'ord', 'hex', 'bin', 'oct',
  'id', 'hash', 'iter', 'next', 'open', 'isinstance', 'issubclass', 'type', 'self', 'cls', 'super', 'object',
  'Exception', 'BaseException', 'ValueError', 'TypeError', 'KeyError', 'IndexError', 'AttributeError',
  'RuntimeError', 'ZeroDivisionError', 'StopIteration', 'RecursionError', 'MemoryError',
  'deque', 'defaultdict', 'Counter', 'OrderedDict', 'namedtuple', 'heapq', 'bisect',
  'math', 'sys', 'functools', 'itertools', 'collections', 'typing',
  'Optional', 'List', 'Dict', 'Set', 'Tuple', 'Any', 'Callable',
]);

export function highlightPython(src) {
  let out = '';
  let plain = '';
  let i = 0;
  const n = src.length;
  const flushPlain = () => {
    if (plain) {
      out += escapeHtml(plain);
      plain = '';
    }
  };
  const isPyStrPrefixAt = (idx) => {
    if (idx > 0 && /[A-Za-z0-9_]/.test(src[idx - 1])) return 0;
    const c1 = src[idx];
    const c2 = src[idx + 1];
    const c3 = src[idx + 2];
    if ((c2 === '"' || c2 === "'") && /^[fFrRbBuU]$/.test(c1)) return 1;
    if ((c3 === '"' || c3 === "'") && /^(?:rf|fr|rb|br)$/i.test(c1 + c2)) return 2;
    return 0;
  };
  while (i < n) {
    if (src[i] === '#') {
      flushPlain();
      const end = src.indexOf('\n', i);
      const seg = end === -1 ? src.slice(i) : src.slice(i, end);
      out += `<span class="tok-cmt">${escapeHtml(seg)}</span>`;
      i += seg.length;
      continue;
    }
    if (src[i] === '@' && (i === 0 || src[i - 1] === '\n' || /^[ \t]*$/.test(src.slice(src.lastIndexOf('\n', i - 1) + 1, i)))) {
      flushPlain();
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.]/.test(src[j])) j++;
      out += `<span class="tok-pp">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    const pfxLen = (src[i] === '"' || src[i] === "'") ? 0 : isPyStrPrefixAt(i);
    if (src[i] === '"' || src[i] === "'" || pfxLen > 0) {
      flushPlain();
      let j = i + pfxLen;
      const q = src[j];
      if (src.slice(j, j + 3) === q + q + q) {
        let k = j + 3;
        while (k < n) {
          if (src[k] === '\\' && k + 1 < n) { k += 2; continue; }
          if (src.slice(k, k + 3) === q + q + q) { k += 3; break; }
          k++;
        }
        out += `<span class="tok-str">${escapeHtml(src.slice(i, k))}</span>`;
        i = k;
        continue;
      }
      j++;
      while (j < n && src[j] !== q && src[j] !== '\n') {
        if (src[j] === '\\' && j + 1 < n) j += 2;
        else j++;
      }
      if (j < n && src[j] === q) j++;
      out += `<span class="tok-str">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (/[0-9]/.test(src[i]) && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]))) {
      flushPlain();
      let j = i;
      while (j < n && /[0-9a-fA-FbBoOxX._eEjJ+-]/.test(src[j])) {
        if ((src[j] === '+' || src[j] === '-') && src[j - 1] !== 'e' && src[j - 1] !== 'E') break;
        j++;
      }
      out += `<span class="tok-num">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(src[i])) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      const word = src.slice(i, j);
      if (PY_KEYWORDS.has(word)) {
        flushPlain();
        out += `<span class="tok-kw">${word}</span>`;
      } else if (PY_TYPES.has(word)) {
        flushPlain();
        out += `<span class="tok-type">${word}</span>`;
      } else {
        let k = j;
        while (k < n && src[k] === ' ') k++;
        if (src[k] === '(') {
          flushPlain();
          out += `<span class="tok-fn">${word}</span>`;
        } else {
          plain += word;
        }
      }
      i = j;
      continue;
    }
    plain += src[i];
    i++;
  }
  flushPlain();
  if (src.endsWith('\n')) out += ' ';
  return out;
}

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return',
  'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined',
  'var', 'void', 'while', 'with', 'yield',
]);

const JS_TYPES = new Set([
  'Math', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Array', 'Object', 'Number', 'String', 'Boolean',
  'BigInt', 'Symbol', 'Promise', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'RegExp', 'Date', 'console', 'JSON', 'Int8Array', 'Uint8Array', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'ArrayBuffer',
  'DataView', 'URL', 'Proxy', 'Reflect', 'globalThis', 'window', 'document',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'NaN', 'Infinity',
]);

export function highlightJS(src, _noTrailSpace = false) {
  let out = '';
  let plain = '';
  let i = 0;
  const n = src.length;
  const flushPlain = () => {
    if (plain) {
      out += escapeHtml(plain);
      plain = '';
    }
  };
  while (i < n) {
    if (src[i] === '/' && src[i + 1] === '/') {
      flushPlain();
      const end = src.indexOf('\n', i);
      const seg = end === -1 ? src.slice(i) : src.slice(i, end);
      out += `<span class="tok-cmt">${escapeHtml(seg)}</span>`;
      i += seg.length;
      continue;
    }
    if (src[i] === '/' && src[i + 1] === '*') {
      flushPlain();
      const end = src.indexOf('*/', i + 2);
      const seg = end === -1 ? src.slice(i) : src.slice(i, end + 2);
      out += `<span class="tok-cmt">${escapeHtml(seg)}</span>`;
      i += seg.length;
      continue;
    }
    if (src[i] === '`') {
      flushPlain();
      let segStart = i;
      let j = i + 1;
      while (j < n && src[j] !== '`') {
        if (src[j] === '\\' && j + 1 < n) { j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') {
          if (j > segStart) out += `<span class="tok-str">${escapeHtml(src.slice(segStart, j))}</span>`;
          out += `<span class="tok-op">\${</span>`;
          j += 2;
          const exprStart = j;
          let depth = 1;
          while (j < n && depth > 0) {
            if (src[j] === '\\' && j + 1 < n) { j += 2; continue; }
            if (src[j] === '"' || src[j] === "'") {
              const sq = src[j++];
              while (j < n && src[j] !== sq && src[j] !== '\n') {
                if (src[j] === '\\' && j + 1 < n) j += 2;
                else j++;
              }
              if (j < n && src[j] === sq) j++;
              continue;
            }
            if (src[j] === '`') {
              j++;
              while (j < n && src[j] !== '`') {
                if (src[j] === '\\' && j + 1 < n) j += 2;
                else j++;
              }
              if (j < n && src[j] === '`') j++;
              continue;
            }
            if (src[j] === '{') depth++;
            else if (src[j] === '}') depth--;
            if (depth > 0) j++;
          }
          const innerExpr = src.slice(exprStart, j);
          out += highlightJS(innerExpr, true);
          if (j < n && src[j] === '}') {
            out += `<span class="tok-op">}</span>`;
            j++;
          }
          segStart = j;
          continue;
        }
        j++;
      }
      if (j < n && src[j] === '`') j++;
      if (j > segStart) out += `<span class="tok-str">${escapeHtml(src.slice(segStart, j))}</span>`;
      i = j;
      continue;
    }
    if (src[i] === '"' || src[i] === "'") {
      flushPlain();
      const q = src[i];
      let j = i + 1;
      while (j < n && src[j] !== q && src[j] !== '\n') {
        if (src[j] === '\\' && j + 1 < n) j += 2;
        else j++;
      }
      if (j < n && src[j] === q) j++;
      out += `<span class="tok-str">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (src[i] === '#' && i + 1 < n && /[A-Za-z_$]/.test(src[i + 1])) {
      flushPlain();
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      out += `<span class="tok-pp">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (/[0-9]/.test(src[i]) && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
      flushPlain();
      let j = i;
      while (j < n && /[0-9a-fA-FbBoOxX._eEn+-]/.test(src[j])) {
        if ((src[j] === '+' || src[j] === '-') && src[j - 1] !== 'e' && src[j - 1] !== 'E') break;
        j++;
      }
      out += `<span class="tok-num">${escapeHtml(src.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(src[i])) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      if (JS_KEYWORDS.has(word)) {
        flushPlain();
        out += `<span class="tok-kw">${word}</span>`;
      } else if (JS_TYPES.has(word)) {
        flushPlain();
        out += `<span class="tok-type">${word}</span>`;
      } else {
        let k = j;
        while (k < n && src[k] === ' ') k++;
        if (src[k] === '(') {
          flushPlain();
          out += `<span class="tok-fn">${word}</span>`;
        } else {
          plain += word;
        }
      }
      i = j;
      continue;
    }
    plain += src[i];
    i++;
  }
  flushPlain();
  if (!_noTrailSpace && src.endsWith('\n')) out += ' ';
  return out;
}

export function normalizeCodeLang(lang) {
  const l = String(lang || '').trim().toLowerCase();
  if (l === 'c') return 'c';
  if (l === 'cpp' || l === 'c++' || l === 'cc' || l === 'cxx') return 'cpp';
  if (l === 'java') return 'java';
  if (l === 'py' || l === 'python' || l === 'python3') return 'python';
  if (l === 'js' || l === 'javascript') return 'js';
  return null;
}

export function highlightByLang(code, lang) {
  const norm = normalizeCodeLang(lang);
  if (norm === 'c') return highlightCFamily(code, C_KEYWORDS, C_TYPES, true);
  if (norm === 'cpp') return highlightCFamily(code, CPP_KEYWORDS, CPP_TYPES, true);
  if (norm === 'java') return highlightCFamily(code, JAVA_KEYWORDS, JAVA_TYPES, false);
  if (norm === 'python') return highlightPython(code);
  if (norm === 'js') return highlightJS(code);
  return null;
}

export const IDE_LANG_BADGES = { c: 'C', cpp: 'C++', java: 'JAVA', python: 'PYTHON', js: 'JS' };

export function renderIdeCodeFrame(rawCode, lang, flags = '') {
  const norm = normalizeCodeLang(lang);
  if (!norm) return null;
  const noRun = /\bnorun\b/i.test(String(flags || ''));
  const clean = String(rawCode || '').replace(/\n$/, '');
  const hiHtml = highlightByLang(clean, norm);
  const lines = clean.split('\n');
  const gutterHtml = lines.length >= 4
    ? `<div class="bs-code-lines" aria-hidden="true">${lines.map((_, idx) => idx + 1).join('\n')}</div>`
    : '';
  const badge = IDE_LANG_BADGES[norm] || norm.toUpperCase();
  const runBtnHtml = noRun
    ? ''
    : `<button type="button" class="bs-run-btn" data-run-lang="${norm}" title="Open and run in Scratchpad">` +
        `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>` +
        `<span>Run</span>` +
      `</button>`;
  return (
    `<div class="bs-code-ide" data-lang="${norm}">` +
      `<div class="bs-code-ide-hdr">` +
        `<span class="bs-code-lang">${badge}</span>` +
        `<div class="bs-code-actions">` +
          `<button type="button" class="bs-copy-btn" data-copy="1">Copy</button>` +
          runBtnHtml +
        `</div>` +
      `</div>` +
      `<div class="bs-code-body">` +
        gutterHtml +
        `<pre class="bs-code-pre"><code>${hiHtml}</code></pre>` +
      `</div>` +
    `</div>`
  );
}

export function copyCodeText(text, btn) {
  const flash = (label, ok) => {
    btn.textContent = label;
    btn.classList.toggle('copied', ok);
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn.textContent = 'Copy';
      btn.classList.remove('copied');
    }, 1200);
  };
  const fallbackCopy = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.setAttribute('aria-hidden', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    document.body.removeChild(ta);
    flash(ok ? 'Copied' : 'Failed', ok);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => flash('Copied', true)).catch(fallbackCopy);
  } else {
    fallbackCopy();
  }
}
