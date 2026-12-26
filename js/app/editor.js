// Code editor layout, wrapped-line measurement, gutter/cursor/scroll sync, and smart editing.

import { $, state, setActiveBuffer, setMiniBufferFor } from './state.js';
import { escapeHtml } from './markdown.js';
import { highlightByLang } from './highlighter.js';
import { scheduleSave, scheduleLocalSaveOnly } from './cloud-sync.js';
import { runCurrent, runMiniIde } from './workspace.js';

export const editorMeta = {
  main: { lineTops: [0], lineHeights: [], mirrorKey: '', layout: null, curTop: 12, curHeight: 21, lastGutCount: 0, lastGutWrap: null, lastGutHeights: [], skipNextKeyup: false },
  mini: { lineTops: [0], lineHeights: [], mirrorKey: '', layout: null, curTop: 12, curHeight: 21, lastGutCount: 0, lastGutWrap: null, lastGutHeights: [], skipNextKeyup: false },
};

export function invalidateEditorMeta() {
  editorMeta.main.layout = null;
  editorMeta.main.mirrorKey = '';
  editorMeta.mini.layout = null;
  editorMeta.mini.mirrorKey = '';
}

function fastTextHash(str) {
  let h = 2166136261;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${len}:${h >>> 0}`;
}

function getEditorLayout(inp, meta) {
  if (meta && meta.layout) return meta.layout;
  const cs = getComputedStyle(inp);
  const layout = {
    fontSize: cs.fontSize,
    lh: parseFloat(cs.lineHeight) || 21,
    padTop: parseFloat(cs.paddingTop) || 12,
    padLeft: parseFloat(cs.paddingLeft) || 16,
    padRight: parseFloat(cs.paddingRight) || 16,
  };
  if (meta) meta.layout = layout;
  return layout;
}

export function measureWrappedLines(inp, mirror, val, meta) {
  const lines = val.split('\n');
  const layout = getEditorLayout(inp, meta);
  const { lh, padTop, padLeft, padRight, fontSize } = layout;

  if (!state.settings.lineWrap || !mirror || inp.clientWidth <= 0) {
    const tops = new Array(lines.length);
    const heights = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      tops[i] = i * lh;
      heights[i] = lh;
    }
    if (meta) meta.mirrorKey = '';
    return { tops, heights, lh, padTop };
  }

  const mKey = `${inp.clientWidth}|${fontSize}|${lh}|${padLeft}|${padRight}|${state.settings.tabWidth}|${fastTextHash(val)}`;
  if (meta && meta.mirrorKey === mKey && meta.lineHeights.length === lines.length) {
    return { tops: meta.lineTops, heights: meta.lineHeights, lh, padTop };
  }

  mirror.style.width = `${inp.clientWidth}px`;
  mirror.style.padding = `0 ${padRight}px 0 ${padLeft}px`;
  const children = mirror.children;
  while (children.length > lines.length) {
    mirror.removeChild(mirror.lastChild);
  }
  if (children.length < lines.length) {
    const frag = document.createDocumentFragment();
    for (let i = children.length; i < lines.length; i++) {
      const div = document.createElement('div');
      div.textContent = lines[i].length ? lines[i] : '\u200b';
      frag.appendChild(div);
    }
    mirror.appendChild(frag);
  }
  for (let i = 0; i < lines.length; i++) {
    const nextText = lines[i].length ? lines[i] : '\u200b';
    if (children[i].textContent !== nextText) {
      children[i].textContent = nextText;
    }
  }

  const tops = new Array(lines.length);
  const heights = new Array(lines.length);
  let y = 0;
  for (let i = 0; i < lines.length; i++) {
    const h = children[i].getBoundingClientRect().height || lh;
    tops[i] = y;
    heights[i] = h;
    y += h;
  }
  if (meta) meta.mirrorKey = mKey;
  return { tops, heights, lh, padTop };
}

function syncEditorGutter(gut, meta, measured, curLine) {
  const totalLines = measured.heights.length;
  const isWrap = Boolean(state.settings.lineWrap);
  let needsRewrite = meta.lastGutCount !== totalLines || meta.lastGutWrap !== isWrap || gut.children.length !== totalLines;
  if (!needsRewrite && isWrap) {
    for (let i = 0; i < totalLines; i++) {
      if (meta.lastGutHeights[i] !== measured.heights[i]) {
        needsRewrite = true;
        break;
      }
    }
  }
  if (!needsRewrite) return;

  let gHtml = '';
  for (let i = 1; i <= totalLines; i++) {
    const hStyle = isWrap ? ` style="height:${measured.heights[i - 1]}px"` : '';
    gHtml += `<div class="gutter-line${i === curLine ? ' cur' : ''}"${hStyle}>${i}</div>`;
  }
  gut.innerHTML = gHtml;
  meta.lastGutCount = totalLines;
  meta.lastGutWrap = isWrap;
  meta.lastGutHeights = isWrap ? measured.heights.slice() : [];
}

function renderEditorLayout(inp, gut, curBg, mirror, meta, posEl) {
  const val = inp.value;
  const measured = measureWrappedLines(inp, mirror, val, meta);
  meta.lineTops = measured.tops;
  meta.lineHeights = measured.heights;
  meta.lh = measured.lh;
  meta.padTop = measured.padTop;

  const pos = inp.selectionStart || 0;
  const before = val.slice(0, pos);
  const curLine = before.split('\n').length;
  syncEditorGutter(gut, meta, measured, curLine);
  renderEditorCursor(inp, gut, curBg, meta, posEl);
}

function renderEditorContent(inp, hi, gut, curBg, mirror, meta, posEl, lang) {
  const val = inp.value;
  const hiHtml = highlightByLang(val, lang);
  hi.innerHTML = hiHtml !== null ? hiHtml : escapeHtml(val);
  renderEditorLayout(inp, gut, curBg, mirror, meta, posEl);
}

function renderEditorCursor(inp, gut, curBg, meta, posEl) {
  const val = inp.value;
  const pos = Math.min(inp.selectionStart || 0, val.length);
  let curLine = 1;
  let lastNl = -1;
  for (let i = 0; i < pos; i++) {
    if (val.charCodeAt(i) === 10) {
      curLine++;
      lastNl = i;
    }
  }
  const col = pos - lastNl;
  if (posEl) posEl.textContent = `Ln ${curLine}, Col ${col}`;

  const prevCur = gut.querySelector('.gutter-line.cur');
  if (prevCur) prevCur.classList.remove('cur');
  const target = gut.children[curLine - 1];
  if (target) target.classList.add('cur');

  const idx = Math.max(0, Math.min(curLine - 1, meta.lineTops.length - 1));
  meta.curTop = (meta.lineTops[idx] ?? 0) + (meta.padTop ?? 12);
  meta.curHeight = meta.lineHeights[idx] ?? meta.lh ?? 21;
  curBg.style.height = `${meta.curHeight}px`;
  curBg.style.transform = `translateY(${meta.curTop - inp.scrollTop}px)`;
}

export function updateEditorView() {
  renderEditorContent($('codeInput'), $('codeHighlight'), $('gutter'), $('curLineBg'), $('codeMirror'), editorMeta.main, $('statusPos'), state.lang);
}

export function updateEditorLayout() {
  renderEditorLayout($('codeInput'), $('gutter'), $('curLineBg'), $('codeMirror'), editorMeta.main, $('statusPos'));
}

export function updateEditorCursor() {
  renderEditorCursor($('codeInput'), $('gutter'), $('curLineBg'), editorMeta.main, $('statusPos'));
}

export function updateMiniEditorView() {
  renderEditorContent($('miniInput'), $('miniHighlight'), $('miniGutter'), $('miniCurLineBg'), $('miniMirror'), editorMeta.mini, null, state.miniLang);
}

export function updateMiniEditorLayout() {
  renderEditorLayout($('miniInput'), $('miniGutter'), $('miniCurLineBg'), $('miniMirror'), editorMeta.mini, null);
}

export function updateMiniEditorCursor() {
  renderEditorCursor($('miniInput'), $('miniGutter'), $('miniCurLineBg'), editorMeta.mini, null);
}

export function syncScroll() {
  const codeInput = $('codeInput');
  const codeHighlight = $('codeHighlight');
  const gutter = $('gutter');
  const curLineBg = $('curLineBg');
  const st = codeInput.scrollTop;
  codeHighlight.scrollTop = st;
  codeHighlight.scrollLeft = codeInput.scrollLeft;
  gutter.scrollTop = st;
  curLineBg.style.transform = `translateY(${editorMeta.main.curTop - st}px)`;
}

export function syncMiniScroll() {
  const miniInput = $('miniInput');
  const st = miniInput.scrollTop;
  $('miniHighlight').scrollTop = st;
  $('miniHighlight').scrollLeft = miniInput.scrollLeft;
  $('miniGutter').scrollTop = st;
  $('miniCurLineBg').style.transform = `translateY(${editorMeta.mini.curTop - st}px)`;
}

const PAIRS = { '(': ')', '{': '}', '[': ']', '"': '"', "'": "'" };
const CLOSERS = new Set([')', '}', ']', '"', "'"]);

function applyEdit(inp, text, start, end, newStart, newEnd) {
  inp.focus();
  inp.setSelectionRange(start, end);
  let ok = false;
  try {
    ok = document.execCommand('insertText', false, text);
  } catch (_) {
    ok = false;
  }
  if (!ok) {
    inp.setRangeText(text, start, end, 'end');
  }
  if (typeof newStart === 'number') {
    inp.setSelectionRange(newStart, typeof newEnd === 'number' ? newEnd : newStart);
  }
  return ok;
}

export function handleSmartKeydown(e, inp, lang, onUpdate, onCtrlEnter, onCtrlShiftEnter) {
  if (e.isComposing || e.keyCode === 229) return;
  const start = inp.selectionStart;
  const end = inp.selectionEnd;
  const val = inp.value;
  const indentUnit = state.settings.spacesForTab ? ' '.repeat(state.settings.tabWidth) : '\t';

  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    if (e.shiftKey && onCtrlShiftEnter) onCtrlShiftEnter();
    else if (onCtrlEnter) onCtrlEnter();
    return;
  }

  if ((e.ctrlKey || e.metaKey) && e.key === '/') {
    e.preventDefault();
    const prefix = lang === 'python' ? '# ' : '// ';
    const prefixShort = lang === 'python' ? '#' : '//';
    const lineStart = start === 0 ? 0 : val.lastIndexOf('\n', start - 1) + 1;
    const adjEnd = (end > start && val[end - 1] === '\n') ? end - 1 : end;
    const lineEndIdx = val.indexOf('\n', adjEnd);
    const blockEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
    const lines = val.slice(lineStart, blockEnd).split('\n');
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const allCommented = nonEmpty.length > 0 && nonEmpty.every((l) => l.trimStart().startsWith(prefixShort));
    let deltaStart = 0;
    let deltaEnd = 0;
    const updated = lines.map((line, i) => {
      if (!allCommented) {
        if (i === 0) deltaStart += prefix.length;
        deltaEnd += prefix.length;
        return prefix + line;
      }
      const m = line.match(new RegExp(`^([ \\t]*)${prefixShort === '//' ? '\\/\\/' : '#'} ?`));
      if (!m) return line;
      const removed = m[0].length - m[1].length;
      if (i === 0) deltaStart -= removed;
      deltaEnd -= removed;
      return m[1] + line.slice(m[0].length);
    });
    const rep = updated.join('\n');
    const ns = Math.max(lineStart, start + deltaStart);
    const ne = Math.max(ns, end + deltaEnd);
    if (!applyEdit(inp, rep, lineStart, blockEnd, ns, ne)) onUpdate();
    return;
  }

  if (e.key === 'Tab') {
    e.preventDefault();
    const hasMultiLine = start !== end && val.slice(start, end).includes('\n');
    let firedInput = false;
    if (!e.shiftKey && !hasMultiLine) {
      firedInput = applyEdit(inp, indentUnit, start, end, start + indentUnit.length, start + indentUnit.length);
    } else {
      const lineStart = start === 0 ? 0 : val.lastIndexOf('\n', start - 1) + 1;
      const adjEnd = (end > start && val[end - 1] === '\n') ? end - 1 : end;
      const lineEndIdx = val.indexOf('\n', adjEnd);
      const blockEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
      const lines = val.slice(lineStart, blockEnd).split('\n');
      let firstDelta = 0;
      let totalDelta = 0;
      const updated = lines.map((line, i) => {
        if (!e.shiftKey) {
          if (i === 0) firstDelta += indentUnit.length;
          totalDelta += indentUnit.length;
          return indentUnit + line;
        }
        let rem = 0;
        if (line.startsWith('\t')) rem = 1;
        else {
          const sp = line.match(new RegExp(`^ {1,${state.settings.tabWidth}}`));
          if (sp) rem = sp[0].length;
        }
        if (i === 0) firstDelta -= rem;
        totalDelta -= rem;
        return line.slice(rem);
      });
      const rep = updated.join('\n');
      const ns = Math.max(lineStart, start + firstDelta);
      const ne = start === end ? ns : Math.max(ns, end + totalDelta);
      firedInput = applyEdit(inp, rep, lineStart, blockEnd, ns, ne);
    }
    if (!firedInput) onUpdate();
    return;
  }

  if (e.key === 'Backspace' && start === end && start > 0) {
    const prev = val[start - 1];
    const next = val[start];
    if (state.settings.bracketCompletion && PAIRS[prev] && PAIRS[prev] === next) {
      e.preventDefault();
      if (!applyEdit(inp, '', start - 1, start + 1, start - 1, start - 1)) onUpdate();
      return;
    }
    if (state.settings.spacesForTab) {
      const lineStart = val.lastIndexOf('\n', start - 1) + 1;
      const beforeCursor = val.slice(lineStart, start);
      const tw = state.settings.tabWidth;
      if (/^ +$/.test(beforeCursor) && beforeCursor.length >= tw && beforeCursor.length % tw === 0) {
        e.preventDefault();
        if (!applyEdit(inp, '', start - tw, start, start - tw, start - tw)) onUpdate();
        return;
      }
    }
  }

  if (e.key === 'Enter' && state.settings.smartIndent) {
    e.preventDefault();
    const lineStart = start === 0 ? 0 : val.lastIndexOf('\n', start - 1) + 1;
    const currentLine = val.slice(lineStart, start);
    const baseIndent = (currentLine.match(/^[ \t]*/) || [''])[0];
    const prevChar = val.slice(0, start).trimEnd().slice(-1);
    const nextChar = val.slice(end).trimStart()[0];

    let firedInput = false;
    if (prevChar === '{' && nextChar === '}') {
      const inner = '\n' + baseIndent + indentUnit;
      const outer = '\n' + baseIndent;
      firedInput = applyEdit(inp, inner + outer, start, end, start + inner.length, start + inner.length);
    } else {
      const extra = (prevChar === '{' || prevChar === ':') ? indentUnit : '';
      const ins = '\n' + baseIndent + extra;
      firedInput = applyEdit(inp, ins, start, end, start + ins.length, start + ins.length);
    }
    if (!firedInput) onUpdate();
    return;
  }

  if (state.settings.bracketCompletion && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (CLOSERS.has(e.key) && start === end && val[start] === e.key) {
      e.preventDefault();
      inp.setSelectionRange(start + 1, start + 1);
      onUpdate();
      return;
    }
    if (PAIRS[e.key]) {
      const isQuote = e.key === '"' || e.key === "'";
      if (isQuote && start === end && start > 0 && /[A-Za-z0-9_]/.test(val[start - 1])) {
        return;
      }
      e.preventDefault();
      const close = PAIRS[e.key];
      const selected = val.slice(start, end);
      if (!applyEdit(inp, e.key + selected + close, start, end, start + 1, end + 1)) onUpdate();
      return;
    }
  }
}

export function initEditor() {
  const codeInput = $('codeInput');
  const miniInput = $('miniInput');
  const codeStage = $('codeStage');
  const workspace = $('workspace');
  const miniIdeModal = $('miniIdeModal');

  let mainScrollRaf = 0;
  let miniScrollRaf = 0;

  codeInput.addEventListener('keydown', (e) => {
    if (state.showingSolution) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        runCurrent();
      }
      return;
    }
    handleSmartKeydown(e, codeInput, state.lang, () => {
      setActiveBuffer(state.idx, codeInput.value);
      if (state.mode === 'practice') scheduleSave();
      updateEditorView();
    }, runCurrent, null);
  });
  codeInput.addEventListener('input', () => {
    if (state.showingSolution) return;
    editorMeta.main.skipNextKeyup = true;
    setActiveBuffer(state.idx, codeInput.value);
    if (state.mode === 'practice') scheduleSave();
    updateEditorView();
  });
  codeInput.addEventListener('scroll', () => {
    if (mainScrollRaf) return;
    mainScrollRaf = requestAnimationFrame(() => {
      mainScrollRaf = 0;
      syncScroll();
    });
  }, { passive: true });
  codeInput.addEventListener('click', updateEditorCursor);
  codeInput.addEventListener('keyup', () => {
    if (editorMeta.main.skipNextKeyup) {
      editorMeta.main.skipNextKeyup = false;
      return;
    }
    updateEditorCursor();
  });
  codeInput.addEventListener('paste', (e) => {
    if (state.mode === 'drill') e.preventDefault();
  });

  miniInput.addEventListener('keydown', (e) => {
    handleSmartKeydown(e, miniInput, state.miniLang, () => {
      setMiniBufferFor(state.miniLang, miniInput.value);
      scheduleLocalSaveOnly();
      updateMiniEditorView();
    }, runMiniIde, null);
  });
  miniInput.addEventListener('input', () => {
    editorMeta.mini.skipNextKeyup = true;
    setMiniBufferFor(state.miniLang, miniInput.value);
    scheduleLocalSaveOnly();
    updateMiniEditorView();
  });
  miniInput.addEventListener('scroll', () => {
    if (miniScrollRaf) return;
    miniScrollRaf = requestAnimationFrame(() => {
      miniScrollRaf = 0;
      syncMiniScroll();
    });
  }, { passive: true });
  miniInput.addEventListener('click', updateMiniEditorCursor);
  miniInput.addEventListener('keyup', () => {
    if (editorMeta.mini.skipNextKeyup) {
      editorMeta.mini.skipNextKeyup = false;
      return;
    }
    updateMiniEditorCursor();
  });

  if (typeof ResizeObserver !== 'undefined') {
    let _roMainRaf = 0;
    new ResizeObserver(() => {
      if (!state.settings.lineWrap || workspace.classList.contains('hidden') || _roMainRaf) return;
      _roMainRaf = requestAnimationFrame(() => { _roMainRaf = 0; updateEditorLayout(); });
    }).observe(codeStage);
    let _roMiniRaf = 0;
    new ResizeObserver(() => {
      if (!state.settings.lineWrap || miniIdeModal.classList.contains('hidden') || _roMiniRaf) return;
      _roMiniRaf = requestAnimationFrame(() => { _roMiniRaf = 0; updateMiniEditorLayout(); });
    }).observe($('miniStage'));
  }
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      invalidateEditorMeta();
      if (!workspace.classList.contains('hidden')) updateEditorLayout();
      if (!miniIdeModal.classList.contains('hidden')) updateMiniEditorLayout();
    }).catch(() => {});
  }
}
