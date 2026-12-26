// Level -1 (Brief Sheets) hub, chapter reader, language filter, and global search.

import { $, state, ALL_BS_LANGS, VALID_BS_LANGS, setSheetTotals } from './state.js';
import {
  escapeHtml,
  sanitizeSvg,
  renderMathInline,
  formatInline,
  tryRenderPipeTable,
} from './markdown.js';
import { renderIdeCodeFrame } from './highlighter.js';
import { scheduleSave, flushCloudPushNow } from './cloud-sync.js';
import { stopDrillWatchers, syncHash } from './router.js';
import { cancelActiveEval } from './workspace.js';

export function initSheets() {
  const hubScreen = $('sheetsHubScreen');
  const readerScreen = $('sheetsReaderScreen');
  const globalBar = $('bsGlobalBar');
  const searchInput = $('bsGlobalSearch');
  const searchDrop = $('bsSearchDrop');
  const hubGrid = $('bsHubGrid');
  const sideTopicEl = $('bsSideTopic');
  const langFilterEl = $('bsLangFilter');
  const hideOptGlobalBtn = $('bsHideOptGlobal');
  const hideOptSideBtn = $('bsHideOptSide');
  const statsPillEl = $('bsStatsPill');
  const langsWrap = $('bsLangsWrap');
  const langsBtn = $('bsLangsBtn');
  const langsBtnLabel = $('bsLangsBtnLabel');
  const langsPop = $('bsLangsPop');
  const listEl = $('bsList');
  const readerEl = $('bsReader');

  let sections = null;
  let topics = null;
  let sheets = null;
  let topicMap = new Map();
  let searchIndex = [];
  let activeTopicId = null;
  let activeId = null;
  let activeLang = 'all';
  let hideOptional = false;
  try {
    const savedHideOpt = localStorage.getItem('axiom_hide_optional');
    hideOptional = savedHideOpt === '1' || savedHideOpt === 'true';
  } catch (_) {}
  let loading = null;
  let bsNavToken = 0;
  let sheetSelectToken = 0;

  const LANG_LABELS = { c: 'C', cpp: 'C++', 'c/cpp': 'C/C++', java: 'JAVA', py: 'PY', js: 'JS' };
  const LANG_FILTERS = [
    { id: 'all', lbl: 'All' },
    { id: 'c', lbl: 'C' },
    { id: 'cpp', lbl: 'C++' },
    { id: 'java', lbl: 'Java' },
    { id: 'py', lbl: 'Py' },
    { id: 'js', lbl: 'JS' },
  ];

  function sheetMatchesLang(sh, lf) {
    if (!lf || lf === 'all') return true;
    const l = (sh.lang || 'pseudo').toLowerCase();
    if (l === 'pseudo') return true;
    if (l === lf) return true;
    if (l === 'c/cpp' && (lf === 'c' || lf === 'cpp')) return true;
    return false;
  }

  function langTagHtml(lang) {
    const l = (lang || 'pseudo').toLowerCase();
    if (l === 'pseudo' || !LANG_LABELS[l]) return '';
    return `<span class="bs-lang-tag">${escapeHtml(LANG_LABELS[l])}</span>`;
  }

  function detectBsCalloutKind(mdText) {
    const m = String(mdText || '').match(/^\s*\*\*([^*]+?)(?::)?\*\*\s*:?/);
    if (!m) return 'note';
    const lbl = m[1].trim().toLowerCase();
    if (/^(intuition|mental model|analogy)\b/.test(lbl)) return 'intuition';
    if (/^(trap|gotcha|pitfall|warning)\b/.test(lbl)) return 'trap';
    if (/^(rule of thumb|golden rule|key rule|rule|takeaway|crucial insight)\b/.test(lbl)) return 'rule';
    if (/^(under the hood|compiler note|deep dive)\b/.test(lbl)) return 'hood';
    if (/^(note|tip|missing)\b/.test(lbl)) return 'note';
    return 'note';
  }

  function formatBsCodeBlock(item) {
    const ideHtml = renderIdeCodeFrame(item.code, item.lang, item.flags || '');
    if (ideHtml) return ideHtml;
    if (String(item.lang || '').toLowerCase() === 'pseudo') {
      return (
        `<div class="bs-pseudo">` +
          `<div class="bs-pseudo-hdr"><span>Pseudocode</span><button type="button" class="bs-copy-btn" data-copy="1">Copy</button></div>` +
          `<pre><code>${escapeHtml(item.code)}</code></pre>` +
        `</div>`
      );
    }
    return `<div class="bs-trace"><pre><code>${escapeHtml(item.code)}</code></pre></div>`;
  }

  function parseBsList(lines, startIdx) {
    const listLineRe = /^([ \t]*)([-*]|\d+\.)\s+(.*)$/;
    const items = [];
    let i = startIdx;
    const firstMatch = lines[i].match(listLineRe);
    if (!firstMatch) return { html: '', nextIdx: i };
    const baseIndent = firstMatch[1].replace(/\t/g, '  ').length;
    const isOrdered = /\d+\./.test(firstMatch[2]);
    const tag = isOrdered ? 'ol' : 'ul';
    const startNum = isOrdered ? parseInt(firstMatch[2], 10) : 1;

    while (i < lines.length) {
      const cur = lines[i];
      const trimmed = cur.trim();
      if (!trimmed) break;
      const lm = cur.match(listLineRe);
      if (!lm) break;
      const indent = lm[1].replace(/\t/g, '  ').length;
      const curOrdered = /\d+\./.test(lm[2]);
      if (indent < baseIndent) break;
      if (indent === baseIndent && curOrdered !== isOrdered) break;
      if (indent > baseIndent) {
        const nested = parseBsList(lines, i);
        if (items.length) items[items.length - 1] += nested.html;
        else items.push(nested.html);
        i = nested.nextIdx;
        continue;
      }
      items.push(formatInline(lm[3]));
      i++;
    }
    const openTag = isOrdered && startNum > 1 ? `<ol start="${startNum}">` : `<${tag}>`;
    return {
      html: openTag + items.map((it) => `<li>${it}</li>`).join('') + `</${tag}>`,
      nextIdx: i,
    };
  }

  const _bsHtmlCache = new Map();

  function renderBsBlocks(md, sharedTokens) {
    const blocks = [];
    const tokens = sharedTokens || {
      langTokens: [],
      codeTokens: [],
      svgTokens: [],
      mathTokens: [],
      detailsTokens: [],
    };
    const { langTokens, codeTokens, svgTokens, mathTokens, detailsTokens } = tokens;

    let src = String(md || '').replace(/\r\n/g, '\n');
    src = src.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, info, code) => {
      const parts = String(info || '').trim().split(/\s+/).filter(Boolean);
      const cleanLang = parts[0] || 'text';
      const flags = parts.slice(1).join(' ');
      codeTokens.push({ lang: cleanLang, flags, code: code.replace(/\n$/, '') });
      return `\n\n@@BSCODE${codeTokens.length - 1}@@\n\n`;
    });
    src = src.replace(/:::lang\[([^\]]*)\]\n([\s\S]*?)\n:::/g, (_, lbl, body) => {
      langTokens.push({ lbl: lbl.trim() || 'Language-specific', body: body.trim() });
      return `\n\n@@BSLANG${langTokens.length - 1}@@\n\n`;
    });
    src = src.replace(/<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi, (_, sum, body) => {
      detailsTokens.push({ summary: sum.trim(), body: body.trim() });
      return `\n\n@@BSDETAILS${detailsTokens.length - 1}@@\n\n`;
    });
    src = src.replace(/<svg\b[\s\S]*?<\/svg>/gi, (m) => {
      svgTokens.push(sanitizeSvg(m));
      return `\n\n@@BSSVG${svgTokens.length - 1}@@\n\n`;
    });
    src = src.replace(/(^>[ \t]*)\$\$([\s\S]+?)\$\$/gm, (_, prefix, inner) => {
      mathTokens.push(`<div class="math-block">${renderMathInline(inner.trim(), true)}</div>`);
      return `${prefix}@@BSMATH${mathTokens.length - 1}@@`;
    });
    src = src.replace(/\$\$([\s\S]+?)\$\$/g, (_, inner) => {
      mathTokens.push(`<div class="math-block">${renderMathInline(inner.trim(), true)}</div>`);
      return `\n\n@@BSMATH${mathTokens.length - 1}@@\n\n`;
    });
    src = src.replace(/([^\n])\n(\|[^\n]+\|\n\|[\s:|-]+\|)/g, '$1\n\n$2');

    const chunks = src.split(/\n{2,}/);
    for (const raw of chunks) {
      const chunk = raw.trim();
      if (!chunk) continue;
      let m;
      if ((m = chunk.match(/^@@BSLANG(\d+)@@$/))) {
        const item = langTokens[Number(m[1])];
        if (item) {
          blocks.push(
            `<div class="bs-lang-box">` +
            `<div class="bs-lang-hdr"><span class="bs-lang-pill">${escapeHtml(item.lbl)}</span><span class="bs-lang-skip">Language-specific · skip for pseudocode</span></div>` +
            `<div class="bs-lang-body">${renderBsBlocks(item.body, tokens)}</div>` +
            `</div>`
          );
        }
        continue;
      }
      if ((m = chunk.match(/^@@BSSVG(\d+)@@$/))) {
        const svg = svgTokens[Number(m[1])];
        if (svg !== undefined) blocks.push(svg);
        continue;
      }
      if ((m = chunk.match(/^@@BSMATH(\d+)@@$/))) {
        const math = mathTokens[Number(m[1])];
        if (math !== undefined) blocks.push(math);
        continue;
      }
      if ((m = chunk.match(/^@@BSCODE(\d+)@@$/))) {
        const codeItem = codeTokens[Number(m[1])];
        if (codeItem) blocks.push(formatBsCodeBlock(codeItem));
        continue;
      }
      if ((m = chunk.match(/^@@BSDETAILS(\d+)@@$/))) {
        const item = detailsTokens[Number(m[1])];
        if (item) {
          blocks.push(
            `<details class="bs-details">` +
              `<summary>${formatInline(item.summary)}</summary>` +
              `<div class="bs-details-body">${renderBsBlocks(item.body, tokens)}</div>` +
            `</details>`
          );
        }
        continue;
      }
      const tbl = tryRenderPipeTable(chunk);
      if (tbl) { blocks.push(tbl); continue; }

      const lines = raw.split('\n');
      let i = 0;
      while (i < lines.length) {
        const rawLn = lines[i];
        const ln = rawLn.trim();
        if (!ln) { i++; continue; }
        if ((m = ln.match(/^@@BSLANG(\d+)@@$/))) {
          const item = langTokens[Number(m[1])];
          if (item) {
            blocks.push(
              `<div class="bs-lang-box">` +
              `<div class="bs-lang-hdr"><span class="bs-lang-pill">${escapeHtml(item.lbl)}</span><span class="bs-lang-skip">Language-specific · skip for pseudocode</span></div>` +
              `<div class="bs-lang-body">${renderBsBlocks(item.body, tokens)}</div>` +
              `</div>`
            );
          }
          i++; continue;
        }
        if ((m = ln.match(/^@@BSSVG(\d+)@@$/))) { const svg = svgTokens[Number(m[1])]; if (svg !== undefined) blocks.push(svg); i++; continue; }
        if ((m = ln.match(/^@@BSMATH(\d+)@@$/))) { const math = mathTokens[Number(m[1])]; if (math !== undefined) blocks.push(math); i++; continue; }
        if ((m = ln.match(/^@@BSCODE(\d+)@@$/))) {
          const codeItem = codeTokens[Number(m[1])];
          if (codeItem) blocks.push(formatBsCodeBlock(codeItem));
          i++; continue;
        }
        if ((m = ln.match(/^@@BSDETAILS(\d+)@@$/))) {
          const item = detailsTokens[Number(m[1])];
          if (item) {
            blocks.push(
              `<details class="bs-details">` +
                `<summary>${formatInline(item.summary)}</summary>` +
                `<div class="bs-details-body">${renderBsBlocks(item.body, tokens)}</div>` +
              `</details>`
            );
          }
          i++; continue;
        }
        if (/^(?:-{3,}|\*{3,})$/.test(ln)) {
          blocks.push('<hr>');
          i++; continue;
        }
        if ((m = ln.match(/^####\s+(.+)$/))) {
          blocks.push(`<h4>${formatInline(m[1].trim())}</h4>`);
          i++; continue;
        }
        if ((m = ln.match(/^#{1,3}\s+(.+)$/))) {
          blocks.push(`<h3>${formatInline(m[1].trim())}</h3>`);
          i++; continue;
        }
        if (/^>/.test(ln)) {
          const bqLines = [];
          while (i < lines.length && /^>/.test(lines[i].trim())) {
            bqLines.push(lines[i].trim().replace(/^> ?/, ''));
            i++;
          }
          const inner = bqLines.join('\n');
          const kind = detectBsCalloutKind(inner);
          blocks.push(`<div class="bs-callout" data-kind="${kind}">${renderBsBlocks(inner, tokens)}</div>`);
          continue;
        }
        if (/^[ \t]*(?:[-*]|\d+\.)\s+/.test(rawLn)) {
          const listRes = parseBsList(lines, i);
          blocks.push(listRes.html);
          i = listRes.nextIdx;
          continue;
        }
        const para = [];
        while (i < lines.length) {
          const curRaw = lines[i];
          const cur = curRaw.trim();
          if (!cur || /^(?:-{3,}|\*{3,})$/.test(cur) || /^#{1,4}\s+/.test(cur) || /^>/.test(cur) || /^[ \t]*(?:[-*]|\d+\.)\s+/.test(curRaw) || /^@@BS(LANG|SVG|MATH|CODE|DETAILS)\d+@@$/.test(cur)) break;
          para.push(cur);
          i++;
        }
        if (para.length) blocks.push(`<p>${formatInline(para.join(' '))}</p>`);
      }
    }
    return blocks.join('\n');
  }

  function topicById(tid) {
    return topicMap.get(tid) || null;
  }

  const LANG_OPTIONS = [
    { id: 'c', name: 'C' },
    { id: 'cpp', name: 'C++' },
    { id: 'java', name: 'Java' },
    { id: 'py', name: 'Python' },
    { id: 'js', name: 'JavaScript' },
  ];

  function getSelectedLangSet() {
    const arr = Array.isArray(state.selectedLangs) ? state.selectedLangs : ALL_BS_LANGS;
    return new Set(arr);
  }

  function isSectionHiddenByLangs(secName) {
    const sel = getSelectedLangSet();
    if (secName === 'Object-Oriented Programming') return sel.size === 0 || (sel.size === 1 && sel.has('c'));
    if (secName === 'Language Foundations') return sel.size === 0;
    return false;
  }

  function sheetMatchesSelectedLangs(sh) {
    const tObj = topicMap && topicMap.get(sh.topic);
    if (tObj && isSectionHiddenByLangs(tObj.section || 'Foundations')) return false;
    const sel = getSelectedLangSet();
    const l = (sh.lang || 'pseudo').toLowerCase();
    if (!l || l === 'pseudo' || l === 'all') return true;
    if (l === 'c/cpp') return sel.has('c') || sel.has('cpp');
    const norm = l === 'python' ? 'py' : l;
    if (!VALID_BS_LANGS.has(norm)) return true;
    return sel.has(norm);
  }

  function sheetsForTopic(tid, applyFilter = true) {
    const all = (sheets || []).filter((s) => s.topic === tid);
    if (!applyFilter) return all;
    return all.filter((s) => (!hideOptional || !s.optional) && sheetMatchesSelectedLangs(s) && sheetMatchesLang(s, activeLang));
  }

  function renderLangsPopover() {
    if (!langsPop) return;
    const sel = getSelectedLangSet();
    const allSelected = sel.size === ALL_BS_LANGS.length;
    if (langsBtn) langsBtn.classList.toggle('active', !allSelected);
    if (langsBtnLabel) {
      if (allSelected) langsBtnLabel.textContent = 'Select Languages';
      else if (sel.size === 1) {
        const only = LANG_OPTIONS.find((o) => sel.has(o.id));
        langsBtnLabel.textContent = only ? only.name : '1 Language';
      } else {
        langsBtnLabel.textContent = `${sel.size} Languages`;
      }
    }
    langsPop.innerHTML =
      LANG_OPTIONS.map((o) => {
        const on = sel.has(o.id);
        return `<button type="button" class="bs-lang-opt${on ? '' : ' off'}" data-bs-lang="${o.id}" role="menuitemcheckbox" aria-checked="${on ? 'true' : 'false'}">` +
          `<span>${o.name}</span>` +
          `<span class="bs-lang-check" aria-hidden="true">${on ? '✓' : ''}</span>` +
        `</button>`;
      }).join('') +
      `<div class="bs-langs-foot">` +
        `<button type="button" class="bs-langs-foot-btn" data-bs-lang-all="1">Select All</button>` +
        `<button type="button" class="bs-langs-foot-btn" data-bs-lang-none="1">Clear</button>` +
      `</div>`;
  }

  function applySelectedLangsChange() {
    scheduleSave();
    renderLangsPopover();
    syncHideOptionalUI();
    if (!searchDrop.classList.contains('hidden') || (searchInput.value || '').trim()) {
      updateGlobalSearch();
    }
    if (state.mode === 'sheets-read' && activeTopicId) {
      renderLangFilter();
      renderList();
      const pool = sheetsForTopic(activeTopicId, true);
      if (!pool.length) {
        activeId = null;
        readerEl.innerHTML = '<div class="bs-empty">No chapters match your current language / optional filters.</div>';
      } else if (!pool.some((s) => s.id === activeId)) {
        selectSheet(pool[0].id, false);
      }
    }
  }

  function updateSectionProgressBars() {
    if (!hubGrid || !topics || !sheets) return;
    const sel = getSelectedLangSet();
    const secBlocks = hubGrid.querySelectorAll('.bs-sec-block[data-sec]');
    for (const blk of secBlocks) {
      const secName = blk.getAttribute('data-sec');
      blk.classList.toggle('hidden', isSectionHiddenByLangs(secName));
    }
    const cards = hubGrid.querySelectorAll('.bs-topic-card[data-topic-lang]');
    for (const card of cards) {
      const tl = (card.getAttribute('data-topic-lang') || '').toLowerCase();
      const norm = tl === 'python' ? 'py' : tl;
      card.classList.toggle('hidden', VALID_BS_LANGS.has(norm) && !sel.has(norm));
    }
    const bars = hubGrid.querySelectorAll('.bs-sec-prog[data-sec]');
    for (const bar of bars) {
      const secName = bar.getAttribute('data-sec');
      const secTopicIds = new Set(
        topics.filter((t) => (t.section || 'Foundations') === secName).map((t) => t.id)
      );
      let total = 0, read = 0, words = 0;
      for (const s of sheets) {
        if (!secTopicIds.has(s.topic)) continue;
        if (hideOptional && s.optional) continue;
        if (!sheetMatchesSelectedLangs(s)) continue;
        total++;
        words += s._wc || 0;
        if (state.readSheets && state.readSheets[s.id]) read++;
      }
      const pct = total > 0 ? Math.min(100, (read / total) * 100) : 0;
      const shEl = bar.querySelector('.bs-sec-prog-sheets');
      const wEl = bar.querySelector('.bs-sec-prog-words');
      const fillEl = bar.querySelector('.bs-sec-prog-fill');
      if (shEl) shEl.textContent = `${read} / ${total} sheets`;
      if (wEl) wEl.textContent = `${words.toLocaleString()} words`;
      if (fillEl) fillEl.style.width = `${pct.toFixed(1)}%`;
    }
  }

  function syncHideOptionalUI() {
    const btns = [hideOptGlobalBtn, hideOptSideBtn];
    for (const b of btns) {
      if (!b) continue;
      b.classList.toggle('active', hideOptional);
      b.setAttribute('aria-checked', hideOptional ? 'true' : 'false');
    }
    const inReader = state.mode === 'sheets-read' && !readerScreen.classList.contains('hidden');
    const sideOpen = inReader && !readerScreen.classList.contains('bs-sidebar-collapsed');
    const hasOpt = activeTopicId
      ? sheetsForTopic(activeTopicId, false).some((s) => !!s.optional)
      : false;
    const showSide = inReader && sideOpen && hasOpt;
    const showGlobal = !inReader || (!sideOpen && hasOpt);
    if (hideOptSideBtn) hideOptSideBtn.classList.toggle('hidden', !showSide);
    if (hideOptGlobalBtn) hideOptGlobalBtn.classList.toggle('hidden', !showGlobal);
    if (langsWrap) {
      langsWrap.classList.toggle('hidden', inReader);
      if (inReader && langsPop) {
        langsPop.classList.add('hidden');
        if (langsBtn) langsBtn.setAttribute('aria-expanded', 'false');
      }
    }
    if (statsPillEl) {
      const showStats = !inReader && Array.isArray(sheets) && sheets.length > 0;
      statsPillEl.classList.toggle('hidden', !showStats);
      if (showStats) {
        let sCount = 0, wCount = 0;
        for (const s of sheets) {
          if (hideOptional && s.optional) continue;
          if (!sheetMatchesSelectedLangs(s)) continue;
          sCount++;
          wCount += s._wc || 0;
        }
        statsPillEl.textContent = `${sCount} sheets · ${wCount.toLocaleString()} words`;
      }
    }
    renderLangsPopover();
    updateSectionProgressBars();
  }

  function toggleHideOptional() {
    hideOptional = !hideOptional;
    try { localStorage.setItem('axiom_hide_optional', hideOptional ? '1' : '0'); } catch (_) {}
    syncHideOptionalUI();
    if (!searchDrop.classList.contains('hidden') || (searchInput.value || '').trim()) {
      updateGlobalSearch();
    }
    if (state.mode === 'sheets-read' && activeTopicId) {
      renderList();
      const pool = sheetsForTopic(activeTopicId, true);
      if (!pool.length) {
        activeId = null;
        readerEl.innerHTML = '<div class="bs-empty">All chapters in this view are marked optional and currently hidden.</div>';
      } else if (!pool.some((s) => s.id === activeId)) {
        selectSheet(pool[0].id, false);
      }
    }
  }

  function applySheetsTopbar(tagText) {
    if (state.isEvaluating) cancelActiveEval();
    stopDrillWatchers();
    try { window.axiomSetFullscreen(false); } catch (_) {}
    $('authGateScreen').classList.add('hidden');
    document.querySelector('.topbar').classList.remove('hidden');
    $('settingsPopover').classList.add('hidden');
    $('judgeModal').classList.add('hidden');
    $('fsWarnModal').classList.add('hidden');
    $('resetConfirmModal').classList.add('hidden');
    $('drillPickerModal').classList.add('hidden');
    $('miniIdeModal').classList.add('hidden');
    $('levelScreen').classList.add('hidden');
    $('workspace').classList.add('hidden');
    $('resultScreen').classList.add('hidden');
    $('homeAuthBar').classList.add('hidden');
    $('topSheetsBtn').classList.add('hidden');
    $('startDrillTopBtn').classList.add('hidden');
    $('backupBtn').classList.remove('hidden');
    $('miniIdeBtn').classList.remove('hidden');
    $('toggleSidebarBtn').classList.add('hidden');
    $('timerText').classList.add('hidden');
    $('progressText').classList.add('hidden');
    $('endDrillBtn').classList.add('hidden');
    $('levelsBtn').classList.remove('hidden');
    $('levelTag').textContent = tagText;
    $('levelTag').classList.remove('hidden');
    globalBar.classList.remove('hidden');
  }

  function renderHub() {
    if (!topics || !topics.length) {
      hubGrid.innerHTML = '<div class="bs-empty">No topics found.</div>';
      return;
    }
    hubGrid.innerHTML = '';
    const secList = (sections && sections.length)
      ? sections
      : [...new Set(topics.map((t) => t.section || 'Foundations'))];

    for (const secName of secList) {
      const secTopics = topics.filter((t) => (t.section || 'Foundations') === secName);
      if (!secTopics.length) continue;
      const block = document.createElement('div');
      block.className = 'bs-sec-block';
      block.setAttribute('data-sec', secName);
      const hdr = document.createElement('div');
      hdr.className = 'bs-sec-hdr';
      hdr.textContent = secName;
      block.appendChild(hdr);
      const prog = document.createElement('div');
      prog.className = 'bs-sec-prog';
      prog.setAttribute('data-sec', secName);
      prog.innerHTML =
        `<div class="bs-sec-prog-meta">` +
          `<span class="bs-sec-prog-sheets">0 / 0 sheets</span>` +
          `<span class="bs-sec-prog-words">0 words</span>` +
        `</div>` +
        `<div class="bs-sec-prog-track"><div class="bs-sec-prog-fill"></div></div>`;
      block.appendChild(prog);
      const grid = document.createElement('div');
      grid.className = 'level-grid';
      for (const t of secTopics) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'bs-topic-card';
        if (t.lang) card.setAttribute('data-topic-lang', t.lang);
        card.innerHTML = `<span class="bs-topic-title">${escapeHtml(t.title)}</span>`;
        card.onclick = () => {
          activeLang = 'all';
          openBriefCategory(t.id, null, false);
        };
        grid.appendChild(card);
      }
      block.appendChild(grid);
      hubGrid.appendChild(block);
    }
    updateSectionProgressBars();
  }

  function renderLangFilter() {
    const topic = topicById(activeTopicId);
    const allTopicSheets = sheetsForTopic(activeTopicId, false);
    const sel = getSelectedLangSet();
    const visibleFilters = LANG_FILTERS.filter((f) => f.id === 'all' || sel.has(f.id));
    const hasLangSpecific = allTopicSheets.some((s) => (s.lang || 'pseudo') !== 'pseudo' && (s.lang || '') !== 'all');
    if ((topic && topic.lang) || !hasLangSpecific || visibleFilters.length <= 2) {
      if (activeLang !== 'all' && !sel.has(activeLang)) activeLang = 'all';
      langFilterEl.innerHTML = '';
      langFilterEl.classList.add('hidden');
      return;
    }
    if (activeLang !== 'all' && !sel.has(activeLang)) activeLang = 'all';
    langFilterEl.classList.remove('hidden');
    langFilterEl.innerHTML = visibleFilters.map((f) =>
      `<button type="button" class="bs-lf-btn${activeLang === f.id ? ' active' : ''}" data-lf="${f.id}">${f.lbl}</button>`
    ).join('');
    langFilterEl.querySelectorAll('.bs-lf-btn').forEach((btn) => {
      btn.onclick = () => {
        activeLang = btn.dataset.lf;
        renderLangFilter();
        renderList();
        const pool = sheetsForTopic(activeTopicId, true);
        if (!pool.length) {
          readerEl.innerHTML = '<div class="bs-empty">No sheets match this filter.</div>';
        } else {
          const nextId = pool.some((s) => s.id === activeId) ? activeId : pool[0].id;
          selectSheet(nextId, false);
        }
      };
    });
  }

  function selectSheet(id, skipSync = false) {
    const mySheetToken = ++sheetSelectToken;
    const pool = sheetsForTopic(activeTopicId, true);
    if (!pool.length) {
      readerEl.innerHTML = '<div class="bs-empty">No sheets match this filter.</div>';
      return;
    }
    const sh = pool.find((s) => s.id === id) || pool[0];
    if (typeof sh.body !== 'string') {
      readerEl.innerHTML = '<div class="bs-empty">Loading chapter…</div>';
      loadTopicBodies(sh.topic).then(() => {
        if (mySheetToken === sheetSelectToken && state.mode === 'sheets-read' && activeTopicId === sh.topic) {
          selectSheet(sh.id, skipSync);
        }
      }).catch((err) => {
        if (mySheetToken !== sheetSelectToken || state.mode !== 'sheets-read' || activeTopicId !== sh.topic) return;
        readerEl.innerHTML = `<div class="bs-empty">Could not load chapter: ${escapeHtml(err && err.message ? err.message : String(err))}</div>`;
      });
      return;
    }
    activeId = sh.id;
    state.bsCat = activeTopicId;
    state.bsSheetId = activeId;
    const idx = pool.findIndex((s) => s.id === activeId);
    const prevSh = idx > 0 ? pool[idx - 1] : null;
    const nextSh = idx < pool.length - 1 ? pool[idx + 1] : null;

    listEl.querySelectorAll('.bs-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.id === activeId);
    });

    const tObj = topicById(activeTopicId);
    const tLabel = tObj ? tObj.title : activeTopicId;
    const lTag = (tObj && tObj.lang) ? '' : langTagHtml(sh.lang);
    const isRead = Boolean(state.readSheets[sh.id]);
    readerEl.innerHTML =
      `<div class="bs-reader-inner">` +
        `<div class="bs-reader-bar">` +
          `<div class="bs-reader-bar-left">` +
            `<button type="button" class="bs-bar-back bs-bar-index" id="bsBarIndexBtn" aria-expanded="false">Index</button>` +
            `<button type="button" class="bs-bar-back" id="bsBarTopicsBtn">&larr; Topics</button>` +
            `<div class="bs-reader-meta">${escapeHtml(tLabel)}${lTag ? ' ' + lTag : ''}</div>` +
          `</div>` +
          `<div class="prob-header-actions">` +
            `<button type="button" class="icon-btn bs-read-btn${isRead ? ' is-read' : ''}" id="bsReadBtn" title="${isRead ? 'Marked as read (click to undo)' : 'Mark as read'}" aria-label="${isRead ? 'Marked as read' : 'Mark as read'}" aria-pressed="${isRead ? 'true' : 'false'}">` +
              `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>` +
            `</button>` +
            `<button type="button" class="icon-btn" id="bsPrevBtn" title="Previous Chapter"${prevSh ? '' : ' disabled'} aria-label="Previous Chapter">` +
              `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>` +
            `</button>` +
            `<button type="button" class="icon-btn" id="bsNextBtn" title="Next Chapter"${nextSh ? '' : ' disabled'} aria-label="Next Chapter">` +
              `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>` +
            `</button>` +
          `</div>` +
        `</div>` +
        (sh.optional
          ? `<div class="bs-doc-title-row">` +
              `<h2 class="bs-doc-title">${escapeHtml(sh.title)}</h2>` +
              `<span class="bs-opt-title-badge" title="Optional deep dive / systems or niche detail — safe to skip on a first DSA pass">Optional</span>` +
            `</div>`
          : `<h2 class="bs-doc-title">${escapeHtml(sh.title)}</h2>`) +
        (() => {
          const cacheKey = `${sh.topic}:${sh.id}`;
          if (_bsHtmlCache.has(cacheKey)) {
            const cached = _bsHtmlCache.get(cacheKey);
            _bsHtmlCache.delete(cacheKey);
            _bsHtmlCache.set(cacheKey, cached);
            return cached;
          }
          const rendered = renderBsBlocks(sh.body || '');
          if (typeof katex !== 'undefined') {
            _bsHtmlCache.set(cacheKey, rendered);
            while (_bsHtmlCache.size > 80) {
              _bsHtmlCache.delete(_bsHtmlCache.keys().next().value);
            }
          }
          return rendered;
        })() +
      `</div>`;

    const barIndexBtn = $('bsBarIndexBtn');
    if (barIndexBtn) barIndexBtn.onclick = () => toggleBsSidebar();
    const barTopicsBtn = $('bsBarTopicsBtn');
    if (barTopicsBtn) barTopicsBtn.onclick = () => openBriefHub(false);
    const readBtn = $('bsReadBtn');
    if (readBtn) {
      readBtn.onclick = () => {
        const nowRead = !state.readSheets[sh.id];
        if (nowRead) state.readSheets[sh.id] = sh.optional ? 2 : 1;
        else delete state.readSheets[sh.id];
        readBtn.classList.toggle('is-read', nowRead);
        readBtn.title = nowRead ? 'Marked as read (click to undo)' : 'Mark as read';
        readBtn.setAttribute('aria-label', nowRead ? 'Marked as read' : 'Mark as read');
        readBtn.setAttribute('aria-pressed', String(nowRead));
        const activeItem = Array.from(listEl.querySelectorAll('.bs-item')).find((el) => el.dataset.id === sh.id);
        if (activeItem) {
          let tick = activeItem.querySelector('.bs-item-read');
          if (nowRead && !tick) {
            tick = document.createElement('span');
            tick.className = 'bs-item-read';
            tick.setAttribute('aria-hidden', 'true');
            tick.textContent = '✓';
            activeItem.appendChild(tick);
          } else if (!nowRead && tick) {
            tick.remove();
          }
        }
        scheduleSave();
        flushCloudPushNow();
      };
    }
    const prevBtn = $('bsPrevBtn');
    if (prevBtn && prevSh) prevBtn.onclick = () => selectSheet(prevSh.id, false);
    const nextBtn = $('bsNextBtn');
    if (nextBtn && nextSh) nextBtn.onclick = () => selectSheet(nextSh.id, false);
    syncBsSidebarUI();
    readerEl.scrollTop = 0;
    if (window.innerWidth <= 900) {
      readerScreen.classList.add('bs-sidebar-collapsed');
      syncBsSidebarUI();
    }
    if (!skipSync) syncHash(false);
  }

  function renderList() {
    const pool = sheetsForTopic(activeTopicId, true);
    if (!pool.length) {
      listEl.innerHTML = '<div class="bs-empty">No sheets for this language.</div>';
      return;
    }
    const topic = topicById(activeTopicId);
    const showLangTag = !(topic && topic.lang);
    listEl.innerHTML = pool.map((s) =>
      `<button type="button" class="${s.id === activeId ? 'bs-item active' : 'bs-item'}" data-id="${escapeHtml(s.id)}">` +
        `<span>${escapeHtml(s.title)}</span>` +
        (showLangTag ? langTagHtml(s.lang) : '') +
        (s.optional ? `<span class="bs-opt-tag" title="Optional deep dive / systems detail — safe to skip on first DSA pass">O</span>` : '') +
        (state.readSheets[s.id] ? `<span class="bs-item-read" aria-hidden="true">✓</span>` : '') +
      `</button>`
    ).join('');
    listEl.querySelectorAll('.bs-item').forEach((btn) => {
      btn.onclick = () => selectSheet(btn.dataset.id, false);
    });
  }

  function updateGlobalSearch() {
    const q = (searchInput.value || '').trim().toLowerCase();
    if (!q || !searchIndex.length) {
      searchDrop.classList.add('hidden');
      searchDrop.innerHTML = '';
      return;
    }
    const hits = [];
    for (const entry of searchIndex) {
      if (hideOptional && entry.sheet.optional) continue;
      if (!sheetMatchesSelectedLangs(entry.sheet)) continue;
      if (entry.hay.includes(q)) {
        hits.push({ entry, score: entry.titleLower.includes(q) ? 0 : 1 });
      }
    }
    hits.sort((a, b) => a.score - b.score);
    const top = hits.slice(0, 14);
    if (!top.length) {
      searchDrop.innerHTML = '<div class="bs-empty">No results.</div>';
      searchDrop.classList.remove('hidden');
      return;
    }
    searchDrop.innerHTML = top.map((h) =>
      `<button type="button" class="bs-search-hit" data-topic="${escapeHtml(h.entry.sheet.topic)}" data-id="${escapeHtml(h.entry.sheet.id)}">` +
        `<span>${escapeHtml(h.entry.sheet.title)}</span>` +
        `<span class="bs-search-hit-sub">${escapeHtml(h.entry.subLabel)}${h.entry.sheet.optional ? ' · Optional' : ''}</span>` +
      `</button>`
    ).join('');
    searchDrop.classList.remove('hidden');
  }

  const loadedTopics = new Set();
  const topicLoading = new Map();

  async function loadSheets() {
    if (topics && sheets) return;
    if (loading) return loading;
    _bsHtmlCache.clear();
    loading = fetch('./data/sheets_index.json', { cache: 'no-cache' })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => {
        sections = Array.isArray(data && data.sections) ? data.sections : [];
        topics = Array.isArray(data && data.topics) ? data.topics : [];
        sheets = Array.isArray(data && data.sheets) ? data.sheets : [];
        topicMap = new Map(topics.map((t) => [t.id, t]));
        let coreSheets = 0;
        let optSheets = 0;
        for (const s of sheets) {
          const wc = typeof s.wc === 'number' ? s.wc : 0;
          s._wc = wc;
          if (s.optional) optSheets++;
          else coreSheets++;
        }
        setSheetTotals(coreSheets, optSheets);
        syncHideOptionalUI();
        searchIndex = sheets.map((s) => {
          const tObj = topicMap.get(s.topic);
          const tTitle = tObj ? tObj.title : s.topic;
          const titleLower = (s.title || '').toLowerCase();
          const langSuffix = s.lang && s.lang !== 'pseudo' ? ' · ' + (LANG_LABELS[s.lang] || s.lang.toUpperCase()) : '';
          return {
            sheet: s,
            titleLower,
            subLabel: tTitle + langSuffix,
            hay: `${titleLower} ${tTitle.toLowerCase()} ${(s.lang || '').toLowerCase()}`,
          };
        });
      })
      .catch((err) => {
        loading = null;
        throw err;
      });
    return loading;
  }

  async function loadTopicBodies(topicId) {
    if (!topicId) return;
    if (loadedTopics.has(topicId)) return;
    if (topicLoading.has(topicId)) return topicLoading.get(topicId);
    const p = fetch(`./data/sheets_by_topic/${encodeURIComponent(topicId)}.json`, { cache: 'no-cache' })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((bodyMap) => {
        if (Array.isArray(sheets) && bodyMap && typeof bodyMap === 'object') {
          for (const s of sheets) {
            if (s.topic === topicId && Object.prototype.hasOwnProperty.call(bodyMap, s.id)) {
              s.body = bodyMap[s.id];
            }
          }
        }
        loadedTopics.add(topicId);
        topicLoading.delete(topicId);
      })
      .catch((err) => {
        topicLoading.delete(topicId);
        throw err;
      });
    topicLoading.set(topicId, p);
    return p;
  }

  async function openBriefHub(skipSync = false) {
    if (state.mode === 'drill') return;
    const myToken = ++bsNavToken;
    sheetSelectToken++;
    state.mode = 'sheets-hub';
    applySheetsTopbar('LEVEL -1');
    syncHideOptionalUI();
    readerScreen.classList.add('hidden');
    hubScreen.classList.remove('hidden');
    if (!topics || !sheets) {
      hubGrid.innerHTML = '<div class="bs-empty">Loading Level -1…</div>';
    }
    try {
      await loadSheets();
      if (myToken !== bsNavToken || state.mode !== 'sheets-hub') return;
      renderHub();
    } catch (err) {
      if (myToken !== bsNavToken || state.mode !== 'sheets-hub') return;
      hubGrid.innerHTML = `<div class="bs-empty">Could not load topics: ${escapeHtml(err && err.message ? err.message : String(err))}</div>`;
    }
    if (myToken !== bsNavToken || state.mode !== 'sheets-hub') return;
    if (!skipSync) syncHash(false);
  }

  function syncBsSidebarUI() {
    const open = !readerScreen.classList.contains('bs-sidebar-collapsed');
    const tog = $('bsToggleSidebarBtn');
    if (tog) {
      tog.classList.toggle('active', open);
      tog.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    const mob = $('bsBarIndexBtn');
    if (mob) {
      mob.classList.toggle('active', open);
      mob.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    syncHideOptionalUI();
  }

  function toggleBsSidebar() {
    readerScreen.classList.toggle('bs-sidebar-collapsed');
    syncBsSidebarUI();
  }

  async function openBriefCategory(topicId, sheetId = null, skipSync = false) {
    if (state.mode === 'drill') return;
    const myToken = ++bsNavToken;
    sheetSelectToken++;
    state.mode = 'sheets-read';
    hubScreen.classList.add('hidden');
    readerScreen.classList.remove('hidden');
    readerScreen.classList.add('bs-sidebar-collapsed');
    syncBsSidebarUI();
    if (!topics || !sheets || !loadedTopics.has(topicId)) {
      readerEl.innerHTML = '<div class="bs-empty">Loading chapters…</div>';
    }
    try {
      await loadSheets();
      if (myToken !== bsNavToken || state.mode !== 'sheets-read') return;
      const tObj = topicById(topicId) || (topics && topics[0]);
      if (!tObj) {
        readerEl.innerHTML = '<div class="bs-empty">No topics found.</div>';
        return;
      }
      activeTopicId = tObj.id;
      state.bsCat = activeTopicId;
      applySheetsTopbar(`LEVEL -1 · ${tObj.title.toUpperCase()}`);
      sideTopicEl.textContent = tObj.title;
      activeLang = 'all';
      renderLangFilter();
      syncHideOptionalUI();
      const pool = sheetsForTopic(activeTopicId, true);
      activeId = (sheetId && pool.some((s) => s.id === sheetId)) ? sheetId : (pool[0] ? pool[0].id : null);
      renderList();
      await loadTopicBodies(tObj.id);
      if (myToken !== bsNavToken || state.mode !== 'sheets-read' || activeTopicId !== tObj.id) return;
      if (pool.length) selectSheet(activeId, skipSync);
      else readerEl.innerHTML = hideOptional ? '<div class="bs-empty">All chapters in this topic are marked optional and currently hidden.</div>' : '<div class="bs-empty">No sheets in this topic.</div>';
    } catch (err) {
      if (myToken !== bsNavToken || state.mode !== 'sheets-read') return;
      readerEl.innerHTML = `<div class="bs-empty">Could not load topic: ${escapeHtml(err && err.message ? err.message : String(err))}</div>`;
    }
  }

  window.openBriefHub = openBriefHub;
  window.openBriefCategory = openBriefCategory;
  window.syncBsSidebarUI = syncBsSidebarUI;
  window.syncBsLangsUI = () => {
    renderLangsPopover();
    syncHideOptionalUI();
    if (state.mode === 'sheets-read' && activeTopicId) {
      renderLangFilter();
      renderList();
    }
  };

  $('homeSheetsBtn').onclick = () => openBriefHub(false);
  $('topSheetsBtn').onclick = () => openBriefHub(false);
  $('bsHubBackBtn').onclick = () => openBriefHub(false);
  if (hideOptGlobalBtn) hideOptGlobalBtn.onclick = toggleHideOptional;
  if (hideOptSideBtn) hideOptSideBtn.onclick = toggleHideOptional;
  if (langsBtn && langsPop) {
    langsBtn.onclick = (e) => {
      e.stopPropagation();
      const open = langsPop.classList.toggle('hidden');
      langsBtn.setAttribute('aria-expanded', open ? 'false' : 'true');
      if (!open) renderLangsPopover();
    };
    langsPop.addEventListener('click', (e) => {
      const allBtn = e.target.closest('[data-bs-lang-all]');
      if (allBtn) {
        state.selectedLangs = [...ALL_BS_LANGS];
        applySelectedLangsChange();
        return;
      }
      const noneBtn = e.target.closest('[data-bs-lang-none]');
      if (noneBtn) {
        state.selectedLangs = [];
        applySelectedLangsChange();
        return;
      }
      const opt = e.target.closest('[data-bs-lang]');
      if (!opt) return;
      const langId = opt.getAttribute('data-bs-lang');
      const cur = new Set(Array.isArray(state.selectedLangs) ? state.selectedLangs : ALL_BS_LANGS);
      if (cur.has(langId)) cur.delete(langId);
      else cur.add(langId);
      state.selectedLangs = ALL_BS_LANGS.filter((k) => cur.has(k));
      applySelectedLangsChange();
    });
  }
  syncHideOptionalUI();
  const bsToggleSidebarBtn = $('bsToggleSidebarBtn');
  if (bsToggleSidebarBtn) bsToggleSidebarBtn.onclick = () => toggleBsSidebar();
  let _bsSearchTimer = 0;
  searchInput.oninput = () => {
    clearTimeout(_bsSearchTimer);
    _bsSearchTimer = setTimeout(updateGlobalSearch, 90);
  };
  searchInput.onfocus = updateGlobalSearch;
  searchDrop.addEventListener('click', (e) => {
    const btn = e.target.closest('.bs-search-hit');
    if (!btn || !searchDrop.contains(btn)) return;
    searchInput.value = '';
    searchDrop.classList.add('hidden');
    activeLang = 'all';
    openBriefCategory(btn.dataset.topic, btn.dataset.id, false);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.bs-search-box')) searchDrop.classList.add('hidden');
    if (langsPop && !e.target.closest('#bsLangsWrap')) {
      langsPop.classList.add('hidden');
      if (langsBtn) langsBtn.setAttribute('aria-expanded', 'false');
    }
    if (
      window.innerWidth <= 900 &&
      !readerScreen.classList.contains('hidden') &&
      !readerScreen.classList.contains('bs-sidebar-collapsed') &&
      !e.target.closest('#bsSide') &&
      !e.target.closest('#bsBarIndexBtn')
    ) {
      readerScreen.classList.add('bs-sidebar-collapsed');
      syncBsSidebarUI();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && langsPop && !langsPop.classList.contains('hidden')) {
      langsPop.classList.add('hidden');
      if (langsBtn) langsBtn.setAttribute('aria-expanded', 'false');
    }
  });
}
