export const STATE_KEY = 'disce_state_v1';
// Stored separately from the service worker's APP_CACHE so app-shell updates never evict large compiler packs.
export const PACK_CACHE = 'disce-lang-packs';
export const SESSION_KEY = 'disce_session_v1';
export const FRESH_FLAG_KEY = 'disce_v2_fresh';
export const GUEST_ID_KEY = 'disce_guest_id';

export const API_TIMEOUT_MS = 15000;
export const QUESTION_TEST_TIMEOUT_MS = 6000;
export const FREESTYLE_TIMEOUT_MS = 2000;
export const FREESTYLE_NATIVE_TIMEOUT_MS = 15000;
export const JS_COMPILE_TIMEOUT_MS = 15000;
export const PY_COMPILE_TIMEOUT_MS = 60000;
export const CPP_COMPILE_TIMEOUT_MS = 90000;
export const JAVA_COMPILE_TIMEOUT_MS = 90000;

export const VALID_LANGS = ['js', 'c', 'cpp', 'python', 'java'];

export const LANG_PACKS = {
  java: {
    id: 'java',
    name: 'Java 25',
    sizeLabel: '~8 MB',
    estBytes: 8200000,
    urls: [
      'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/worker-java.js',
      'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/compiler.wasm',
      'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/runtime-classlib-teavm.bin',
      'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/compile-classlib-teavm.bin',
      'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/compiler.wasm-deobfuscator.wasm',
      'https://cdn.jsdelivr.net/npm/@live-codes/java-wasm@0.1.0/dist/teavm/compiler.wasm-runtime.js',
    ],
  },
  python: {
    id: 'python',
    name: 'Python 3.14',
    sizeLabel: '~12 MB',
    estBytes: 12500000,
    urls: [
      'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs',
      'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.asm.mjs',
      'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.asm.wasm',
      'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/python_stdlib.zip',
      'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide-lock.json',
    ],
  },
  cpp: {
    id: 'cpp',
    name: 'C++23 / C23',
    sizeLabel: '~28 MB',
    estBytes: 29000000,
    urls: [
      'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/dist/clang-wasm.global.js',
      'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/bin/memfs.wasm.gz',
      'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/bin/clang.wasm.gz',
      'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/bin/lld.wasm.gz',
      'https://cdn.jsdelivr.net/npm/@live-codes/clang-wasm@0.3.0/assets/bin/sysroot.tar.gz',
    ],
  },
};
