// Mobile hint, drill level picker, pane resizers, settings popover, and scratchpad IDE helpers.

import {
  $,
  LEVELS,
  state,
  uiState,
  ensureLevelState,
  getMiniBufferFor,
  setMiniBufferFor,
  langShortBadge,
  getLevelBestMs,
  formatCompactTime,
} from './state.js';
import { escapeHtml } from './markdown.js';
import { normalizeCodeLang, copyCodeText } from './highlighter.js';
import { updateEditorLayout, updateMiniEditorView } from './editor.js';
import { scheduleLocalSaveOnly } from './cloud-sync.js';
import { startDrill } from './router.js';
import {
  updateLangUI,
  isHeavyLangInstalled,
  openLangPackModal,
  runMiniIde,
} from './workspace.js';

const MOBILE_HINT_KEY = 'disce_mobile_hint_seen';

const MINI_MAX_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
const MINI_MIN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';

export function maybeShowMobileHint() {
  if (window.innerWidth > 768) return;
  try {
    if (sessionStorage.getItem(MOBILE_HINT_KEY) === '1') return;
  } catch (_) {}
  const authGate = $('authGateScreen');
  const guestModal = $('guestGateModal');
  if (authGate && !authGate.classList.contains('hidden')) return;
  if (guestModal && !guestModal.classList.contains('hidden')) return;
  const modal = $('mobileHintModal');
  if (!modal) return;
  modal.classList.remove('hidden');
}

export function dismissMobileHint() {
  const modal = $('mobileHintModal');
  if (modal) modal.classList.add('hidden');
  try { sessionStorage.setItem(MOBILE_HINT_KEY, '1'); } catch (_) {}
}

export function openDrillPicker() {
  if (state.mode === 'drill') return;
  $('drillPickerError').textContent = '';
  const grid = $('drillPickerGrid');
  grid.innerHTML = '';
  const langBadge = langShortBadge(state.lang);
  LEVELS.forEach((lvl) => {
    const pb = getLevelBestMs(lvl.id, state.lang);
    const hasPb = typeof pb === 'number' && pb >= 0;
    const targetMs = (lvl.target_minutes || 0) * 60000;
    const underTarget = hasPb && targetMs > 0 && pb <= targetMs;
    const pbStr = hasPb ? `Best (${langBadge}): ${formatCompactTime(pb)}${underTarget ? ' ✓' : ''}` : '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'drill-pick-card' + (lvl.id === state.levelId ? ' current' : '');
    btn.innerHTML = `
      <div class="drill-pick-top">
        <span class="drill-pick-code">${escapeHtml(lvl.code)}</span>
        <span style="color:var(--fg-muted);">${lvl.count} Qs</span>
      </div>
      <div class="drill-pick-title">${escapeHtml(lvl.title)}</div>
      <div class="drill-pick-top" style="margin-top:4px;">
        <span style="color:var(--ide-green);">${lvl.target_time ? `Target: ${escapeHtml(lvl.target_time)}` : ''}</span>
        <span style="color:${underTarget ? 'var(--ide-green)' : 'var(--fg-muted)'};">${escapeHtml(pbStr)}</span>
      </div>
    `;
    btn.onclick = async () => {
      $('drillPickerError').textContent = `Loading ${lvl.code}...`;
      try {
        if (state.levelId !== lvl.id || !state.questions.length) {
          const qs = await window.axiomLoadLevel(lvl.id);
          state.levelId = lvl.id;
          state.levelMeta = lvl;
          state.questions = qs;
          ensureLevelState(lvl.id, qs);
        }
        $('drillPickerError').textContent = '';
        $('drillPickerModal').classList.add('hidden');
        startDrill();
      } catch (err) {
        $('drillPickerError').textContent = `Could not load ${lvl.code}: ${err && err.message ? err.message : err}`;
      }
    };
    grid.appendChild(btn);
  });
  $('drillPickerModal').classList.remove('hidden');
}

export function initResizer(resizerEl, onDrag) {
  resizerEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    resizerEl.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    let dragRaf = 0;
    let latestEv = null;
    const onMove = (ev) => {
      latestEv = ev;
      if (dragRaf) return;
      dragRaf = requestAnimationFrame(() => {
        dragRaf = 0;
        if (latestEv) onDrag(latestEv);
      });
    };
    const onUp = () => {
      if (dragRaf) {
        cancelAnimationFrame(dragRaf);
        dragRaf = 0;
      }
      resizerEl.classList.remove('dragging');
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
      updateEditorLayout();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
  });
}

export function toggleSettingsIn(container) {
  if (!container) return;
  const settingsPopover = $('settingsPopover');
  if (settingsPopover.parentElement !== container) {
    container.appendChild(settingsPopover);
    settingsPopover.classList.remove('hidden');
  } else {
    settingsPopover.classList.toggle('hidden');
  }
}

export function closeScratchpad() {
  $('miniIdeModal').classList.add('hidden');
  $('settingsPopover').classList.add('hidden');
}

export function autoPrintTail(lang, code) {
  // Only add hidden print statements when snippet has NO output call and declares safe initialized primitives.
  if (lang === 'c') {
    if (/\b(printf|puts|putchar|fprintf|perror)\s*\(/.test(code)) return '';
    if (/\b(scanf|getchar|fgets)\s*\(/.test(code)) return '';
    const out = [];
    const re = /^[ \t]*(?:const\s+)?(int|long(?:\s+long)?|short|unsigned(?:\s+int|\s+long(?:\s+long)?)?|size_t|double|float|char|bool|_Bool)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;]+);/gm;
    let m;
    while ((m = re.exec(code)) !== null) {
      const type = m[1].replace(/\s+/g, ' ');
      const name = m[2];
      const init = m[3].trim();
      if (!init || init.startsWith('{') || init.includes('scanf')) continue;
      let fmt = '%d';
      if (type === 'double' || type === 'float') fmt = '%g';
      else if (type === 'char') fmt = '%c';
      else if (type === 'size_t') fmt = '%zu';
      else if (type.includes('unsigned long long')) fmt = '%llu';
      else if (type.includes('long long')) fmt = '%lld';
      else if (type.includes('unsigned long')) fmt = '%lu';
      else if (type.includes('unsigned')) fmt = '%u';
      else if (type.includes('long')) fmt = '%ld';
      out.push(`    printf("${name} = ${fmt}\\n", ${name});`);
    }
    return out.length ? '\n' + out.join('\n') : '';
  }
  if (lang === 'cpp') {
    if (/\b(cout|cerr|printf|puts|putchar|std::print|std::println)\b/.test(code)) return '';
    if (/\b(cin|scanf|getline)\b/.test(code)) return '';
    const out = [];
    const re = /^[ \t]*(?:const\s+|constexpr\s+)?(int|long(?:\s+long)?|short|unsigned|size_t|double|float|char|bool|auto|std::string|string)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;]+);/gm;
    let m;
    while ((m = re.exec(code)) !== null) {
      const name = m[2];
      const init = m[3].trim();
      if (!init || init.startsWith('{') || init.includes('cin')) continue;
      out.push(`    std::cout << "${name} = " << ${name} << '\\n';`);
    }
    return out.length ? '\n' + out.join('\n') : '';
  }
  if (lang === 'java') {
    if (/\b(System\.out|System\.err)\./.test(code)) return '';
    if (/\b(Scanner|BufferedReader|System\.in)\b/.test(code)) return '';
    const out = [];
    const re = /^[ \t]*(?:final\s+)?(int|long|short|byte|double|float|char|boolean|String|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([^;]+);/gm;
    let m;
    while ((m = re.exec(code)) !== null) {
      const name = m[2];
      const init = m[3].trim();
      if (!init || init.startsWith('{') || init.startsWith('new Scanner')) continue;
      out.push(`        System.out.println("${name} = " + ${name});`);
    }
    return out.length ? '\n' + out.join('\n') : '';
  }
  if (lang === 'python') {
    if (/\bprint\s*\(/.test(code)) return '';
    if (/\binput\s*\(/.test(code)) return '';
    if (/^\s*(def|class)\s+/m.test(code)) return '';
    const out = [];
    const re = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/gm;
    let m;
    while ((m = re.exec(code)) !== null) {
      const name = m[1];
      if (/^[A-Z0-9_]+$/.test(name) && name.length > 1) continue;
      out.push(`print("${name} =", ${name})`);
    }
    return out.length ? '\n' + out.join('\n') + '\n' : '';
  }
  if (lang === 'js') {
    if (/\bconsole\.(log|warn|error|info|table|dir)\s*\(/.test(code)) return '';
    if (/^\s*(?:async\s+)?function\s+|^\s*class\s+/m.test(code)) return '';
    const out = [];
    const re = /^[ \t]*(?:let|const|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([^;]+);?/gm;
    let m;
    while ((m = re.exec(code)) !== null) {
      out.push(`console.log("${m[1]} =", ${m[1]});`);
    }
    return out.length ? '\n' + out.join('\n') + '\n' : '';
  }
  return '';
}

export function wrapSnippetForScratchpad(lang, rawCode) {
  const code = String(rawCode || '');
  if (lang === 'c') {
    const present = new Set([...code.matchAll(/#\s*include\s*<([^>]+)>/g)].map((m) => m[1]));
    const hdrs = ['stdio.h', 'stdlib.h', 'string.h', 'stdbool.h', 'stdint.h', 'stddef.h', 'limits.h', 'ctype.h', 'math.h', 'inttypes.h', 'float.h', 'assert.h', 'errno.h'];
    const needed = hdrs.filter((h) => !present.has(h)).map((h) => `#include <${h}>`);
    if (/\bmain\s*\(/.test(code)) {
      return (needed.length ? needed.join('\n') + '\n' : '') + code;
    }
    const lines = code.split('\n');
    const top = [];
    const body = [];
    let brace = 0;
    for (const ln of lines) {
      const s = ln.trim();
      if (!body.length && (s.startsWith('#include') || s.startsWith('#define') || s.startsWith('typedef ') || s.startsWith('struct ') || s === '')) {
        top.push(ln);
        brace += (ln.match(/\{/g) || []).length - (ln.match(/\}/g) || []).length;
        continue;
      }
      if (brace > 0) {
        top.push(ln);
        brace += (ln.match(/\{/g) || []).length - (ln.match(/\}/g) || []).length;
        continue;
      }
      body.push(ln);
    }
    if (!body.length) return (needed.length ? needed.join('\n') + '\n' : '') + code;
    const bodyStr = body.join('\n');
    const indented = body.map((ln) => (ln.trim() ? '    ' + ln : '')).join('\n');
    const tail = autoPrintTail('c', bodyStr);
    return (needed.length ? needed.join('\n') + '\n' : '') + top.join('\n') + '\nint main(void) {\n' + indented + tail + '\n    return 0;\n}\n';
  }
  if (lang === 'cpp') {
    const present = new Set([...code.matchAll(/#\s*include\s*<([^>]+)>/g)].map((m) => m[1]));
    const hdrs = ['iostream', 'vector', 'string', 'algorithm', 'unordered_map', 'unordered_set', 'map', 'set', 'queue', 'stack', 'deque', 'cmath', 'climits', 'cstdint', 'cstring', 'cstddef', 'numeric', 'functional', 'utility', 'sstream', 'iomanip', 'optional', 'memory', 'array', 'tuple', 'bit', 'limits'];
    const needed = hdrs.filter((h) => !present.has(h)).map((h) => `#include <${h}>`);
    if (/\bmain\s*\(/.test(code)) {
      return (needed.length ? needed.join('\n') + '\n' : '') + code;
    }
    const lines = code.split('\n');
    const top = [];
    const body = [];
    for (const ln of lines) {
      const s = ln.trim();
      if (!body.length && (s.startsWith('#include') || s.startsWith('#define') || s.startsWith('using ') || s === '')) {
        top.push(ln);
        continue;
      }
      body.push(ln);
    }
    if (!body.length) return (needed.length ? needed.join('\n') + '\n' : '') + code;
    const bodyStr = body.join('\n');
    const indented = body.map((ln) => (ln.trim() ? '    ' + ln : '')).join('\n');
    const tail = autoPrintTail('cpp', bodyStr);
    return (needed.length ? needed.join('\n') + '\n' : '') + top.join('\n') + '\nint main() {\n' + indented + tail + '\n    return 0;\n}\n';
  }
  if (lang === 'java') {
    const imports = [];
    if (!/\bimport\s+java\.util\./.test(code)) imports.push('import java.util.*;');
    if (/\b(IOException|BufferedReader|InputStreamReader|File|PrintWriter|Scanner)\b/.test(code) && !/\bimport\s+java\.io\./.test(code)) {
      imports.push('import java.io.*;');
    }
    const prefix = imports.length ? imports.join('\n') + '\n' : '';
    if (/\b(class|interface|enum|record)\s+\w+/.test(code)) return prefix + code;
    const indented = code.split('\n').map((ln) => (ln.trim() ? '        ' + ln : '')).join('\n');
    const tail = autoPrintTail('java', code);
    return prefix + 'public class Main {\n    public static void main(String[] args) {\n' + indented + tail + '\n    }\n}\n';
  }
  if (lang === 'python' || lang === 'js') {
    return code + autoPrintTail(lang, code);
  }
  return code;
}

export async function openAndRunInScratchpad(lang, rawCode) {
  if (state.mode === 'drill') return;
  const norm = normalizeCodeLang(lang);
  if (!norm) return;
  const code = wrapSnippetForScratchpad(norm, String(rawCode || ''));
  if (!(await isHeavyLangInstalled(norm))) {
    setMiniBufferFor(norm, code);
    scheduleLocalSaveOnly();
    await openLangPackModal({ target: 'mini', lang: norm, openAndRun: true });
    return;
  }
  const miniInput = $('miniInput');
  if (state.miniLang !== norm) {
    if (uiState.miniInputLoaded) setMiniBufferFor(state.miniLang, miniInput.value);
    state.miniLang = norm;
  }
  setMiniBufferFor(norm, code);
  miniInput.value = code;
  uiState.miniInputLoaded = true;
  updateLangUI();
  $('miniIdeModal').classList.remove('hidden');
  updateMiniEditorView();
  scheduleLocalSaveOnly();
  await runMiniIde();
}

export function initScratchpad() {
  const workspace = $('workspace');
  const miniIdeModal = $('miniIdeModal');
  const miniInput = $('miniInput');

  $('mobileHintOkBtn').onclick = dismissMobileHint;
  $('mobileHintModal').onclick = (e) => { if (e.target === $('mobileHintModal')) dismissMobileHint(); };
  setTimeout(maybeShowMobileHint, 450);

  initResizer($('resizer1'), (ev) => {
    const wsRect = workspace.getBoundingClientRect();
    const w = Math.max(140, Math.min(420, ev.clientX - wsRect.left));
    $('sidebar').style.width = `${w}px`;
  });

  initResizer($('resizer2'), (ev) => {
    const probPane = $('problemPane');
    const idePane = document.querySelector('.ide-pane');
    const leftEdge = probPane.getBoundingClientRect().left;
    const rightEdge = idePane.getBoundingClientRect().right;
    const total = rightEdge - leftEdge - 5;
    if (total < 460) return;
    const probW = Math.max(220, Math.min(total - 220, ev.clientX - leftEdge));
    const ideW = total - probW;
    probPane.style.flex = `${(probW / total * 2.2).toFixed(3)} 1 220px`;
    idePane.style.flex = `${(ideW / total * 2.2).toFixed(3)} 1 220px`;
    updateEditorLayout();
  });

  $('miniIdeBtn').onclick = () => {
    if (state.mode === 'drill') return;
    miniInput.value = getMiniBufferFor(state.miniLang);
    uiState.miniInputLoaded = true;
    updateLangUI();
    miniIdeModal.classList.remove('hidden');
    updateMiniEditorView();
    miniInput.focus();
    if (typeof window.axiomWarmupCompiler === 'function') window.axiomWarmupCompiler(state.miniLang, true);
  };

  $('miniCloseBtn').onclick = closeScratchpad;
  let miniMouseDownOnBackdrop = false;
  miniIdeModal.addEventListener('pointerdown', (e) => { miniMouseDownOnBackdrop = (e.target === miniIdeModal); });
  miniIdeModal.onclick = (e) => {
    if (miniMouseDownOnBackdrop && e.target === miniIdeModal) closeScratchpad();
    miniMouseDownOnBackdrop = false;
  };
  $('miniExpandBtn').onclick = () => {
    const modal = document.querySelector('.mini-modal');
    const expanded = modal.classList.toggle('expanded');
    $('miniExpandBtn').innerHTML = expanded ? MINI_MIN_ICON : MINI_MAX_ICON;
    $('miniExpandBtn').title = expanded ? 'Restore Size' : 'Maximize Scratchpad';
    updateMiniEditorView();
  };
  $('miniClearBtn').onclick = () => {
    setMiniBufferFor(state.miniLang, '');
    miniInput.value = '';
    updateMiniEditorView();
    scheduleLocalSaveOnly();
    miniInput.focus();
  };
  $('miniRunBtn').onclick = runMiniIde;

  document.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('.bs-copy-btn');
    if (copyBtn) {
      const box = copyBtn.closest('.bs-code-ide, .bs-pseudo, .bs-trace');
      const codeEl = box ? box.querySelector('pre code') : null;
      if (codeEl) copyCodeText(codeEl.textContent || '', copyBtn);
      return;
    }
    const runBtn = e.target.closest('.bs-run-btn');
    if (runBtn) {
      const box = runBtn.closest('.bs-code-ide');
      const codeEl = box ? box.querySelector('pre code') : null;
      if (codeEl) openAndRunInScratchpad(runBtn.dataset.runLang, codeEl.textContent || '');
    }
  });

  $('settingsBtn').onclick = () => toggleSettingsIn(document.querySelector('.ide-pane'));
  $('miniSettingsBtn').onclick = () => toggleSettingsIn(document.querySelector('.mini-modal'));
}
