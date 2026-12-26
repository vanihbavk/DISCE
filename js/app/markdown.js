// Markdown, KaTeX math, SVG sanitization, pipe tables, timelines, and rich text rendering.

import { renderIdeCodeFrame } from './highlighter.js';

export function escapeHtml(s) {
  return (s == null ? '' : String(s))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeSvg(rawSvg) {
  const str = String(rawSvg || '');
  if (!str) return '';
  if (typeof document === 'undefined') {
    return str
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/\b(?:href|xlink:href)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, '');
  }
  const tpl = document.createElement('template');
  tpl.innerHTML = str;
  const svg = tpl.content.querySelector('svg');
  if (!svg) return '';
  svg.querySelectorAll('script, iframe, object, embed').forEach((n) => n.remove());
  const all = [svg, ...svg.querySelectorAll('*')];
  for (const el of all) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (name === 'href' || name === 'xlink:href' || name === 'src' || name === 'action' || name === 'formaction') &&
        /^(?:javascript|vbscript|data:text\/html)/i.test(val.replace(/[\u0000-\u001f\s]+/g, ''))
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return svg.outerHTML;
}

let _katexPending = false;
let _katexHooked = false;

export function renderMathInline(expr, displayMode) {
  if (typeof katex !== 'undefined') {
    return katex.renderToString(expr, { displayMode, throwOnError: false });
  }
  _katexPending = true;
  return `<span class="math-pending" data-expr="${escapeHtml(expr)}" data-display="${displayMode ? '1' : '0'}">${escapeHtml(expr)}</span>`;
}

export function flushPendingKatex() {
  if (typeof katex === 'undefined' || !_katexPending) return;
  const nodes = document.querySelectorAll('.math-pending[data-expr]');
  if (!nodes.length) {
    _katexPending = false;
    return;
  }
  nodes.forEach((node) => {
    const expr = node.getAttribute('data-expr') || '';
    const disp = node.getAttribute('data-display') === '1';
    try {
      const tmp = document.createElement('span');
      tmp.innerHTML = katex.renderToString(expr, { displayMode: disp, throwOnError: false });
      if (tmp.firstChild) node.replaceWith(tmp.firstChild);
    } catch (_) {}
  });
  _katexPending = false;
}

export function ensureKatexLoadHook() {
  if (_katexHooked) return;
  _katexHooked = true;
  if (typeof katex !== 'undefined') return;
  const script = document.querySelector('script[src*="katex.min.js"]');
  if (script) script.addEventListener('load', flushPendingKatex, { once: true });
  window.addEventListener('load', flushPendingKatex, { once: true });
}

const _inlineCache = new Map();

export function formatBaseSubscriptsHtml(escaped) {
  return escaped.replace(/\b([01]+)_2\b|\b([0-9A-Fa-f]+)_(16|8|10)\b/g, (_, b, n, base) => (
    b !== undefined ? `${b}<sub>2</sub>` : `${n}<sub>${base}</sub>`
  ));
}

// Reject comma-grouped currency values like "$30,000" or "$1,234.50" and currency spans followed by digits like "$5 to $10".
const CURRENCY_COMMA_RE = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;

export function formatInline(text) {
  const key = String(text || '');
  if (key.length <= 400 && _inlineCache.has(key)) {
    const cached = _inlineCache.get(key);
    _inlineCache.delete(key);
    _inlineCache.set(key, cached);
    return cached;
  }
  const codeTokens = [];
  const mathTokens = [];
  let s = key.replace(/``([^\n]+?)``/g, (_, inner) => {
    codeTokens.push(`<code>${formatBaseSubscriptsHtml(escapeHtml(inner.trim()))}</code>`);
    return `@@AXCODE${codeTokens.length - 1}@@`;
  });
  s = s.replace(/`([^`\n]+)`/g, (_, inner) => {
    codeTokens.push(`<code>${formatBaseSubscriptsHtml(escapeHtml(inner))}</code>`);
    return `@@AXCODE${codeTokens.length - 1}@@`;
  });
  s = s.replace(/(\$\$[\s\S]+?\$\$|\$(?:[^\s$]|\S[^$\n]*?\S)\$(?!\d))/g, (m, _grp, offset, fullStr) => {
    const isDisp = m.startsWith('$$');
    if (!isDisp && offset > 0 && fullStr[offset - 1] === '\\') {
      return m;
    }
    const inner = isDisp ? m.slice(2, -2) : m.slice(1, -1);
    if (!isDisp && CURRENCY_COMMA_RE.test(inner)) {
      return m;
    }
    mathTokens.push(renderMathInline(inner, isDisp));
    return `@@AXMATH${mathTokens.length - 1}@@`;
  });
  let html = escapeHtml(s)
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  html = html.replace(/@@AXMATH(\d+)@@/g, (_, i) => mathTokens[Number(i)]);
  html = html.replace(/@@AXCODE(\d+)@@/g, (_, i) => codeTokens[Number(i)]);
  if (key.length <= 400 && (!mathTokens.length || typeof katex !== 'undefined')) {
    if (_inlineCache.size >= 1500) {
      const oldestKey = _inlineCache.keys().next().value;
      if (oldestKey !== undefined) _inlineCache.delete(oldestKey);
    }
    _inlineCache.set(key, html);
  }
  return html;
}

export function formatTraceLine(line) {
  let html = formatBaseSubscriptsHtml(escapeHtml(line));
  html = html
    .replace(/-&gt;/g, '<span class="tr-arrow">→</span>')
    .replace(/&lt;-/g, '<span class="tr-arrow">←</span>')
    .replace(/=&gt;/g, '<span class="tr-arrow">⇒</span>')
    .replace(/!=/g, '≠')
    .replace(/&lt;=/g, '≤')
    .replace(/&gt;=/g, '≥');
  html = html.replace(/^(\s*(?:Step|Iter|Pass|Round|Query|Op)\s+\d+(?:\s*\([^)]*\))?:)/i, '<span class="tr-step">$1</span>');
  html = html.replace(/^(\s*(?:Start|Init|Initial|Invariant|Array|Index|Grid|Input|Tickets|Split|Popcount loop|pw2 test|Memoized[^:]*):)/i, '<span class="tr-lbl">$1</span>');
  const isResult = /^\s*(?:Result|Answer|Final|Output|Global maximum|Reversed(?:\s+output)?)\s*[:=]/i.test(line);
  return `<span class="tr-line${isResult ? ' tr-result' : ''}">${html.length ? html : ' '}</span>`;
}

export function splitPipeRow(row) {
  let s = String(row || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) {
    let bs = 0;
    for (let k = s.length - 2; k >= 0 && s[k] === '\\'; k--) bs++;
    if (bs % 2 === 0) s = s.slice(0, -1);
  }
  const cells = [];
  let cur = '';
  let i = 0;
  let inBackticks = 0;
  let inMath = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && inBackticks && s[i + 1] === '|') {
      cur += '|';
      i += 2;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length && !inBackticks) {
      if (s[i + 1] === '|') {
        cur += '|';
        i += 2;
        continue;
      }
      cur += ch + s[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`' && !inMath) {
      let count = 0;
      while (i + count < s.length && s[i + count] === '`') count++;
      cur += s.slice(i, i + count);
      if (inBackticks === 0) inBackticks = count;
      else if (inBackticks === count) inBackticks = 0;
      i += count;
      continue;
    }
    if (ch === '$' && !inBackticks) {
      if (s[i + 1] === '$') {
        cur += '$$';
        if (inMath === 0) inMath = 2;
        else if (inMath === 2) inMath = 0;
        i += 2;
        continue;
      }
      cur += '$';
      if (inMath === 0) inMath = 1;
      else if (inMath === 1) inMath = 0;
      i++;
      continue;
    }
    if (ch === '|' && !inBackticks && !inMath) {
      cells.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  cells.push(cur.trim());
  return cells;
}

export function tryRenderPipeTable(rawBlock) {
  const lines = rawBlock.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  if (!lines[0].startsWith('|') || !lines[1].startsWith('|')) return null;
  const sepCells = splitPipeRow(lines[1]);
  if (!sepCells.length || !sepCells.every((c) => /^:?-{1,}:?$/.test(c))) return null;
  const aligns = sepCells.map((c) => {
    if (c.startsWith(':') && c.endsWith(':')) return 'center';
    if (c.endsWith(':')) return 'right';
    return '';
  });
  const styleFor = (idx) => (aligns[idx] ? ` style="text-align:${aligns[idx]}"` : '');
  const stripMdPlain = (s) => String(s || '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\$([^$]+)\$/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim();
  const headers = splitPipeRow(lines[0]);
  const plainHeaders = headers.map(stripMdPlain);
  const colCount = headers.length;
  const rows = lines.slice(2).filter((l) => l.startsWith('|')).map((r) => {
    const cells = splitPipeRow(r);
    while (cells.length < colCount) cells.push('');
    return cells.slice(0, colCount);
  });
  const thead = '<thead><tr>' + headers.map((h, idx) => `<th${styleFor(idx)}>${formatInline(h)}</th>`).join('') + '</tr></thead>';
  const tbody = '<tbody>' + rows.map((r) => '<tr>' + r.map((c, idx) => `<td${styleFor(idx)} data-label="${escapeHtml(plainHeaders[idx] || '')}"><span class="td-val">${formatInline(c)}</span></td>`).join('') + '</tr>').join('') + '</tbody>';
  return `<div class="expl-table-wrap"><table class="expl-table" data-cols="${colCount}">${thead}${tbody}</table></div>`;
}

const ASCII_ART_RE = /[┌┐└┘│─┬┴├┤┼╔╗╚╝║═]|\+---|\/\\|\\\s*\//;

function formatTraceBody(s) {
  let html = escapeHtml(s);
  html = html.replace(/(\[[^\]\n]+\])/g, '<span class="tl-arr">$1</span>');
  html = html.replace(/(-&gt;|&lt;-|=&gt;)/g, '<span class="tr-arrow">$1</span>');
  return html;
}

export function tryRenderTimeline(clean) {
  const rawLines = clean.split('\n');
  const nonEmpty = rawLines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length < 2) return null;
  if (ASCII_ART_RE.test(clean)) return null;

  const returnColonRe = /^Return(?:\s+([^:=]+?))?\s*[:=]\s*(.+)$/i;
  const returnBareRe = /^Return\s+(.+)$/i;
  const finalSubRe = /^Final\s+([^:=]+?)\s*:\s*(.*)$/i;
  const finalBareRe = /^Final\s*[:=]\s*(.*)$/i;
  const resRe = /^(Result|Answer|Output|Total(?:\s+[^:=]+)?|Global\s+max(?:imum)?(?:\s+[^:=]+)?|Reversed(?:\s+output)?)\s*[:=]\s*(.*)$/i;
  const initLblRe = /^(Start|Init|Initial|Input|Bounds|Idx|Index|Val|Array|Bar|Invariant|Tickets|Memoized[^:=]*|Grid)\s*[:=]\s*(.*)$/i;
  const initPhraseRe = /^(Set\s+[^:]+|Sorted\s+[^:]+|Start\s+at\s+[^:]+)\s*:\s*(.*)$/i;
  const stepPrefixRe = /^((?:Step|Iter|Pass|Round|Query|Op|Case)\s+[^:]+)\s*:\s*(.*)$/i;
  const numStepRe = /^(\d+)\.\s+(.*)$/;
  const colonStepRe = /^([^:]{1,24})\s*:\s*(.*)$/;
  const varCondRe = /^([a-zA-Z_][\w[\]]*\s*=\s*[^(\s]+)\s+(\([^)]+\))$/;

  const items = [];
  let seqNum = 1;
  for (let idx = 0; idx < nonEmpty.length; idx++) {
    const raw = nonEmpty[idx];
    if (items.length > 0 && /^\s{2,}/.test(raw)) {
      items[items.length - 1].body += (items[items.length - 1].body ? '\n' : '') + raw.trim();
      continue;
    }
    const line = raw.trim();
    const isLast = idx === nonEmpty.length - 1;
    let m;

    if ((m = line.match(returnColonRe))) {
      const rhs = m[2].trim();
      const body = m[1] ? `${m[1].trim()} = ${rhs}` : rhs;
      items.push({ badge: 'Return', body, kind: 'result' });
      continue;
    }
    if ((m = line.match(returnBareRe))) {
      items.push({ badge: 'Return', body: m[1].trim(), kind: 'result' });
      continue;
    }
    if ((m = line.match(finalSubRe))) {
      const sub = m[1].trim();
      const rest = m[2].trim();
      const body = rest
        ? (/^(?:->|=>|<-)/.test(rest) ? `${sub} ${rest}` : `${sub}: ${rest}`)
        : sub;
      items.push({ badge: 'Final', body, kind: isLast ? 'result' : 'step' });
      continue;
    }
    if ((m = line.match(finalBareRe))) {
      items.push({ badge: 'Final', body: m[1].trim(), kind: 'result' });
      continue;
    }
    if ((m = line.match(resRe)) && !(idx === 0 && /^total\s*=/i.test(line))) {
      items.push({ badge: m[1].trim(), body: m[2].trim(), kind: 'result' });
      continue;
    }
    if ((m = line.match(initLblRe))) {
      items.push({ badge: m[1].trim(), body: m[2].trim(), kind: 'init' });
      continue;
    }
    if ((m = line.match(initPhraseRe)) && m[1].trim().length <= 24) {
      items.push({ badge: m[1].trim(), body: m[2].trim(), kind: 'init' });
      continue;
    }
    if ((m = line.match(stepPrefixRe)) && m[1].trim().length <= 28) {
      items.push({ badge: m[1].trim(), body: m[2].trim(), kind: 'step' });
      continue;
    }
    if ((m = line.match(numStepRe))) {
      items.push({ badge: `Step ${m[1]}`, body: m[2].trim(), kind: 'step' });
      continue;
    }
    if ((m = line.match(colonStepRe)) && !m[1].includes('->') && !m[1].includes('=>')) {
      const prefix = m[1].trim();
      const rest = m[2].trim();
      const vc = prefix.match(varCondRe);
      if (vc) {
        const badge = vc[1].replace(/\s*=\s*/, '=');
        const body = vc[2] + (rest ? `  ${rest}` : '');
        items.push({ badge, body, kind: 'step' });
      } else {
        items.push({ badge: prefix, body: rest, kind: 'step' });
      }
      continue;
    }
    if (idx === 0 && line.includes('=') && !line.includes('->') && !line.includes('=>')) {
      items.push({ badge: 'Init', body: line, kind: 'init' });
      continue;
    }
    items.push({ badge: String(seqNum++).padStart(2, '0'), body: line, kind: 'step', muted: true });
  }

  if (items.length < 1) return null;

  const rowsHtml = items.map((it) => {
    const isMuted = it.kind === 'init' || it.muted;
    const isResult = it.kind === 'result';
    const badgeHtml = it.badge
      ? `<span class="tl-badge${isMuted ? ' tl-badge-muted' : ''}">${escapeHtml(it.badge)}</span>`
      : '';
    const cls = `tl-item${isResult ? ' tl-is-result' : ''}`;
    return `<div class="${cls}">${badgeHtml}<span class="tl-body">${formatTraceBody(it.body)}</span></div>`;
  }).join('');
  return `<div class="expl-timeline"><div class="expl-tl-hdr"><span>Walkthrough</span><span>${items.length} steps</span></div><div class="expl-tl-list">${rowsHtml}</div></div>`;
}

function renderCodeBlock(inner, isExplanation, lang = '', flags = '') {
  const clean = inner.replace(/\n$/, '');
  const ideHtml = renderIdeCodeFrame(clean, lang, flags);
  if (ideHtml) return ideHtml;
  if (!isExplanation) {
    return `<pre class="expl-pre">${escapeHtml(clean)}</pre>`;
  }
  const tableHtml = tryRenderPipeTable(clean);
  if (tableHtml) return tableHtml;
  const timelineHtml = tryRenderTimeline(clean);
  if (timelineHtml) return timelineHtml;
  const linesHtml = clean.split('\n').map(formatTraceLine).join('');
  const hdrLabel = ASCII_ART_RE.test(clean) ? 'Diagram' : 'Trace';
  return `<div class="expl-trace"><div class="expl-trace-hdr"><span>${hdrLabel}</span></div><div class="expl-trace-body">${linesHtml}</div></div>`;
}

function classifySection(title) {
  const t = title.toLowerCase();
  if (t.includes('intuition') || t.includes('core idea')) return 'intuition';
  if (t.includes('mechanic') || t.includes('state') || t.includes('operation') || t.includes('recurrence')) return 'mechanics';
  if (t.includes('walkthrough') || t.includes('trace') || t.includes('example')) return 'walkthrough';
  if (t.includes('edge') || t.includes('pitfall')) return 'pitfalls';
  if (t.includes('complexity')) return 'complexity';
  return 'other';
}

function parseSectionHeader(line) {
  const trimmed = line.trim();
  const m = trimmed.match(/^\*\*([^*\n]+?)\*\*:?(.*)$/);
  if (!m) return null;
  const rawTitle = m[1].trim();
  const after = m[2].trim();
  const looksLikeHdr = rawTitle.endsWith(':') || trimmed.endsWith(':**') || trimmed.endsWith('**:') ||
    /^(Intuition|Step-by-Step|State|Walkthrough|Edge Cases|Complexity|Mechanics|Operations)/i.test(rawTitle);
  if (!looksLikeHdr) return null;

  let cleanTitle = rawTitle.replace(/:$/, '').trim();
  let tag = '';
  const paren = cleanTitle.match(/^(.*?)\s*\(([^()]+)\)$/);
  if (paren) {
    cleanTitle = paren[1].trim();
    tag = paren[2].trim();
  }
  let rest = '';
  if (after && cleanTitle.toLowerCase().startsWith('walkthrough')) {
    const colonIdx = after.indexOf(':');
    if (colonIdx !== -1) {
      tag = after.slice(0, colonIdx).replace(/^on\s+/i, '').trim();
      rest = after.slice(colonIdx + 1).trim();
    } else {
      tag = after;
    }
  } else if (after) {
    rest = after;
  }
  return { title: cleanTitle, tag, kind: classifySection(cleanTitle), rest };
}

function renderComplexityCards(lines) {
  const joined = lines.join('\n').trim();
  const cards = [];
  const bulletItems = [];
  for (const l of lines) {
    const m = l.trim().match(/^-\s+\*\*(Time|Space):?\*\*:?\s*(.*)$/i) || l.trim().match(/^-\s+(Time|Space):\s*(.*)$/i);
    if (m) bulletItems.push({ lbl: m[1].toUpperCase(), val: m[2].trim() });
  }
  if (bulletItems.length >= 2) {
    for (const it of bulletItems) {
      cards.push(`<div class="expl-cx-card"><div class="expl-cx-lbl">${escapeHtml(it.lbl)}</div><div class="expl-cx-val">${formatInline(it.val)}</div></div>`);
    }
    return `<div class="expl-cx-grid">${cards.join('')}</div>`;
  }
  const inlineMatch = joined.match(/Time:?\s*([\s\S]+?)(?:,\s*|\s+)Space:?\s*([\s\S]+)$/i);
  if (inlineMatch) {
    cards.push(`<div class="expl-cx-card"><div class="expl-cx-lbl">TIME</div><div class="expl-cx-val">${formatInline(inlineMatch[1].replace(/,\s*$/, '').trim())}</div></div>`);
    cards.push(`<div class="expl-cx-card"><div class="expl-cx-lbl">SPACE</div><div class="expl-cx-val">${formatInline(inlineMatch[2].trim())}</div></div>`);
    return `<div class="expl-cx-grid">${cards.join('')}</div>`;
  }
  return null;
}

export function renderBlockLines(lines, blockTokens, kind) {
  if (kind === 'complexity') {
    const cxHtml = renderComplexityCards(lines);
    if (cxHtml) return cxHtml;
  }
  let out = '';
  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) { i++; continue; }

    const blkMatch = trimmed.match(/^@@AXBLK(\d+)@@$/);
    if (blkMatch) {
      out += blockTokens[Number(blkMatch[1])];
      i++;
      continue;
    }

    if (trimmed.startsWith('|')) {
      const tblLines = [];
      let j = i;
      while (j < lines.length && lines[j].trim().startsWith('|')) {
        tblLines.push(lines[j]);
        j++;
      }
      if (tblLines.length >= 2) {
        const tblHtml = tryRenderPipeTable(tblLines.join('\n'));
        if (tblHtml) {
          out += tblHtml;
          i = j;
          continue;
        }
      }
    }

    if (/^#{1,4}\s+/.test(trimmed)) {
      const text = trimmed.replace(/^#{1,4}\s+/, '');
      out += `<h4 class="expl-subhdr" style="margin:14px 0 6px;font-size:13.5px;font-weight:700;color:var(--fg)">${formatInline(text)}</h4>`;
      i++;
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const startNum = parseInt(trimmed, 10);
      out += startNum > 1
        ? `<ol class="expl-ol" start="${startNum}" style="counter-reset: expl-step ${startNum - 1};">`
        : '<ol class="expl-ol">';
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().replace(/^\d+\.\s+/, '');
        let liHtml = `<li>${formatInline(itemText)}`;
        i++;
        if (i < lines.length && /^[ \t]{2,}-\s+/.test(lines[i])) {
          liHtml += '<ul class="expl-sub-ul">';
          while (i < lines.length && /^[ \t]{2,}-\s+/.test(lines[i])) {
            liHtml += `<li>${formatInline(lines[i].trim().slice(2))}</li>`;
            i++;
          }
          liHtml += '</ul>';
        }
        liHtml += '</li>';
        out += liHtml;
      }
      out += '</ol>';
      continue;
    }

    if (/^-\s+/.test(trimmed)) {
      const cls = kind === 'pitfalls' ? 'expl-ul expl-pitfalls' : 'expl-ul';
      out += `<ul class="${cls}">`;
      while (i < lines.length && /^-\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().slice(2);
        let liHtml = `<li>${formatInline(itemText)}`;
        i++;
        if (i < lines.length && /^[ \t]{2,}-\s+/.test(lines[i])) {
          liHtml += '<ul class="expl-sub-ul">';
          while (i < lines.length && /^[ \t]{2,}-\s+/.test(lines[i])) {
            liHtml += `<li>${formatInline(lines[i].trim().slice(2))}</li>`;
            i++;
          }
          liHtml += '</ul>';
        }
        liHtml += '</li>';
        out += liHtml;
      }
      out += '</ul>';
      continue;
    }

    const paraLines = [];
    while (i < lines.length) {
      const t = lines[i].trim();
      if (!t || /^@@AXBLK\d+@@$/.test(t) || /^#{1,4}\s+/.test(t) || /^\d+\.\s+/.test(t) || /^-\s+/.test(t) || t.startsWith('|')) break;
      paraLines.push(formatInline(lines[i]));
      i++;
    }
    if (paraLines.length) {
      out += `<p>${paraLines.join('<br>')}</p>`;
    }
  }
  return out;
}

const _richHtmlCache = new Map();
const MAX_RICH_CACHE = 80;

export function renderRichText(el, raw, isExplanation = false) {
  const rawStr = String(raw || '');
  const cacheKey = `${isExplanation ? 'E' : 'P'}:${rawStr}`;
  if (_richHtmlCache.has(cacheKey)) {
    const cached = _richHtmlCache.get(cacheKey);
    _richHtmlCache.delete(cacheKey);
    _richHtmlCache.set(cacheKey, cached);
    el.innerHTML = cached;
    return;
  }

  const blockTokens = [];
  let staged = rawStr.replace(/\r\n/g, '\n').replace(/```([a-zA-Z0-9_+-]*)([^\n]*)\n([\s\S]*?)```/g, (_, lang, flags, inner) => {
    blockTokens.push(renderCodeBlock(inner, isExplanation, lang, flags));
    return `\n\n@@AXBLK${blockTokens.length - 1}@@\n\n`;
  });
  staged = staged.replace(/<svg\b[\s\S]*?<\/svg>/gi, (m) => {
    const safeSvg = sanitizeSvg(m);
    blockTokens.push(isExplanation ? `<div class="expl-fig">${safeSvg}</div>` : safeSvg);
    return `\n\n@@AXBLK${blockTokens.length - 1}@@\n\n`;
  });
  staged = staged.replace(/\$\$([\s\S]+?)\$\$/g, (_, inner) => {
    blockTokens.push(`<div class="math-block">${renderMathInline(inner.trim(), true)}</div>`);
    return `\n\n@@AXBLK${blockTokens.length - 1}@@\n\n`;
  });

  let html;
  if (!isExplanation) {
    html = renderBlockLines(staged.split('\n'), blockTokens, 'other');
  } else {
    const allLines = staged.split('\n');
    const sections = [];
    let cur = { title: '', tag: '', kind: 'other', lines: [] };
    for (const line of allLines) {
      const hdr = parseSectionHeader(line);
      if (hdr) {
        if (cur.title || cur.lines.some((l) => l.trim())) sections.push(cur);
        cur = { title: hdr.title, tag: hdr.tag, kind: hdr.kind, lines: hdr.rest ? [hdr.rest] : [] };
      } else {
        cur.lines.push(line);
      }
    }
    if (cur.title || cur.lines.some((l) => l.trim())) sections.push(cur);

    let secNum = 0;
    html = sections.map((sec) => {
      const bodyHtml = renderBlockLines(sec.lines, blockTokens, sec.kind);
      if (!sec.title) return bodyHtml;
      secNum++;
      const numStr = String(secNum).padStart(2, '0');
      const tagHtml = sec.tag ? `<span class="expl-sec-tag">${formatInline(sec.tag)}</span>` : '';
      return `<section class="expl-sec" data-kind="${sec.kind}"><div class="expl-sec-hdr"><span class="expl-sec-num">${numStr}</span><span>${formatInline(sec.title)}</span>${tagHtml}</div>${bodyHtml}</section>`;
    }).join('');
  }
  if (typeof katex !== 'undefined') {
    _richHtmlCache.set(cacheKey, html);
    while (_richHtmlCache.size > MAX_RICH_CACHE) {
      _richHtmlCache.delete(_richHtmlCache.keys().next().value);
    }
  }
  el.innerHTML = html;
}
