// Workspace sidebar, question selection, language switching, judge evaluation, and interactive terminal.

import {
  $,
  state,
  uiState,
  ensureLangBundleForLevel,
  getStarterFor,
  getSolutionFor,
  getMiniBufferFor,
  setMiniBufferFor,
  langDisplayName,
  langShortBadge,
  getActiveBuffer,
  setActiveBuffer,
  getQuestionBestMs,
  setQuestionTime,
  formatCompactTime,
} from './state.js';
import { escapeHtml, renderRichText } from './markdown.js';
import {
  invalidateEditorMeta,
  updateEditorView,
  updateEditorLayout,
  updateMiniEditorView,
} from './editor.js';
import {
  scheduleSave,
  scheduleLocalSaveOnly,
  flushCloudPushNow,
  saveSettingsNow,
} from './cloud-sync.js';
import { syncHash, syncSidebarToggleUI, endDrill } from './router.js';
import { buildAudioPackRow } from './audio.js';

let savedPreSolutionSplit = null;
let savedPreSolutionSidebarOpen = null;
let setLangReqId = 0;
let setMiniLangReqId = 0;

export function updateLangUI() {
  document.querySelectorAll('#langToggle .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.lang === state.lang);
  });
  document.querySelectorAll('#miniLangToggle .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.lang === state.miniLang);
  });
  const s = state.settings;
  const langLabel = langDisplayName(state.lang);
  $('statusIndent').innerHTML = `${s.spacesForTab ? 'Spaces' : 'Tab'}: ${s.tabWidth} &nbsp;|&nbsp; ${langLabel}`;
}

export function applyIdeSettings() {
  const s = state.settings;
  document.documentElement.style.setProperty('--ide-font-size-base', `${s.fontSize}pt`);
  document.documentElement.style.setProperty('--ide-font-size', `${s.fontSize}pt`);
  document.documentElement.style.setProperty('--ide-tab-size', String(s.tabWidth));
  $('gutter').classList.toggle('hidden', !s.lineNumbers);
  $('miniGutter').classList.toggle('hidden', !s.lineNumbers);
  $('codeStage').classList.toggle('nowrap', !s.lineWrap);
  $('miniStage').classList.toggle('nowrap', !s.lineWrap);
  $('setFontSize').value = s.fontSize;
  document.querySelectorAll('#setTabGroup .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.tab) === s.tabWidth);
  });
  $('setSpaces').checked = s.spacesForTab;
  $('setWrap').checked = s.lineWrap;
  $('setLineNums').checked = s.lineNumbers;
  $('setSmartIndent').checked = s.smartIndent;
  $('setBrackets').checked = s.bracketCompletion;
  updateLangUI();
  invalidateEditorMeta();
  updateEditorView();
  updateMiniEditorView();
}

export function setSolutionMode(show) {
  const workspace = $('workspace');
  const codeInput = $('codeInput');
  const nextShow = show && state.mode === 'practice';
  const probPane = $('problemPane');
  const idePane = document.querySelector('.ide-pane');
  if (nextShow && !state.showingSolution) {
    savedPreSolutionSidebarOpen = !workspace.classList.contains('sidebar-collapsed');
    workspace.classList.add('sidebar-collapsed');
    syncSidebarToggleUI();
    if (window.innerWidth > 900 && probPane && idePane) {
      savedPreSolutionSplit = { prob: probPane.style.flex, ide: idePane.style.flex };
      probPane.style.flex = '1.62 1 360px';
      idePane.style.flex = '0.66 1 230px';
    }
  } else if (!nextShow && state.showingSolution) {
    if (savedPreSolutionSidebarOpen) {
      workspace.classList.remove('sidebar-collapsed');
      syncSidebarToggleUI();
    }
    savedPreSolutionSidebarOpen = null;
    if (probPane && idePane && savedPreSolutionSplit) {
      probPane.style.flex = savedPreSolutionSplit.prob;
      idePane.style.flex = savedPreSolutionSplit.ide;
      savedPreSolutionSplit = null;
    }
  }
  state.showingSolution = nextShow;
  workspace.classList.toggle('solution-focus', state.showingSolution);
  codeInput.readOnly = state.showingSolution;
  $('questionView').classList.toggle('hidden', state.showingSolution);
  $('solutionView').classList.toggle('hidden', !state.showingSolution);
  $('backToQBtn').classList.toggle('hidden', !state.showingSolution);
  $('viewSolutionBtn').classList.toggle('active', state.showingSolution);
  const problemTabBtn = document.querySelector('.mobile-pane-tab[data-pane="problem"]');
  if (problemTabBtn) problemTabBtn.textContent = state.showingSolution ? 'Solution' : 'Problem';

  const q = state.questions[state.idx];
  if (state.showingSolution) {
    renderRichText($('explBody'), q.explanation, true);
    codeInput.value = getSolutionFor(q, state.lang);
    updateEditorView();
  } else {
    codeInput.value = getActiveBuffer(state.idx);
    updateEditorView();
  }
  if (state.mode === 'practice') syncHash(true);
}

export function detectBrowserJsRuntime() {
  let es = 'ES2020+';
  try {
    if (typeof Set !== 'undefined' && typeof Set.prototype.union === 'function') es = 'ES2025';
    else if (typeof Object.groupBy === 'function') es = 'ES2024';
    else if (typeof Array.prototype.toSorted === 'function') es = 'ES2023';
    else if (typeof Array.prototype.at === 'function') es = 'ES2022';
    else if (typeof String.prototype.replaceAll === 'function') es = 'ES2021';
  } catch (_) {}
  let browser = '';
  try {
    const ua = navigator.userAgent || '';
    let m = ua.match(/Edg\/(\d+)/);
    if (m) browser = `Edge ${m[1]}`;
    else if ((m = ua.match(/Chrome\/(\d+)/))) browser = `Chrome ${m[1]}`;
    else if ((m = ua.match(/Firefox\/(\d+)/))) browser = `Firefox ${m[1]}`;
    else if ((m = ua.match(/Version\/(\d+).*Safari/))) browser = `Safari ${m[1]}`;
  } catch (_) {}
  return browser ? `${es} · ${browser}` : es;
}

export function packIdForLang(lang) {
  return lang === 'c' ? 'cpp' : lang;
}

export async function isHeavyLangInstalled(lang) {
  if (lang !== 'python' && lang !== 'cpp' && lang !== 'c' && lang !== 'java') return true;
  const packs = await window.axiomGetLangPacks();
  const p = packs.find((x) => x.id === packIdForLang(lang));
  return Boolean(p && p.installed);
}

export async function renderLangPackList() {
  const list = $('langPackList');
  list.innerHTML = '';

  const jsRow = document.createElement('div');
  jsRow.className = 'pack-row';
  jsRow.innerHTML = `
    <div class="pack-row-top">
      <div>
        <span class="pack-name">JavaScript</span>
        <span class="pack-size">${escapeHtml(detectBrowserJsRuntime())}</span>
      </div>
      <div class="pack-actions">
        <span class="pack-badge">Built-in ✓</span>
      </div>
    </div>
    <div class="pack-prog-lbl" style="margin-top:4px;opacity:0.78;">Your browser runs JavaScript natively. No download required.</div>
  `;
  list.appendChild(jsRow);

  const packs = await window.axiomGetLangPacks();
  const audioRow = await buildAudioPackRow(list);
  if (audioRow) list.appendChild(audioRow);
  packs.forEach((pk) => {
    const row = document.createElement('div');
    row.className = 'pack-row';
    row.innerHTML = `
      <div class="pack-row-top">
        <div><span class="pack-name">${escapeHtml(pk.name)}</span><span class="pack-size">${escapeHtml(pk.sizeLabel)}</span></div>
        <div class="pack-actions">
          ${pk.installed
            ? `<span class="pack-badge">Cached ✓</span><button type="button" class="term-btn" data-remove="${escapeHtml(pk.id)}">Remove</button>`
            : (typeof window.axiomIsPackDownloading === 'function' && window.axiomIsPackDownloading(pk.id)
                ? `<button type="button" class="mini-ide-btn" data-dl="${escapeHtml(pk.id)}" disabled>Downloading...</button>`
                : `<button type="button" class="mini-ide-btn" data-dl="${escapeHtml(pk.id)}">Download</button>`)}
        </div>
      </div>
      <div class="pack-prog-wrap hidden" id="packProgWrap-${escapeHtml(pk.id)}"><div class="pack-prog-bar" id="packProgBar-${escapeHtml(pk.id)}"></div></div>
      <div class="pack-prog-lbl hidden" id="packProgLbl-${escapeHtml(pk.id)}"></div>
    `;
    const dlBtn = row.querySelector('[data-dl]');
    if (dlBtn) {
      dlBtn.onclick = async () => {
        dlBtn.disabled = true;
        dlBtn.textContent = 'Downloading...';
        const wrap = $(`packProgWrap-${pk.id}`);
        const bar = $(`packProgBar-${pk.id}`);
        const lbl = $(`packProgLbl-${pk.id}`);
        wrap.classList.remove('hidden');
        lbl.classList.remove('hidden');
        try {
          await window.axiomDownloadLangPack(pk.id, (p) => {
            bar.style.width = `${p.pct}%`;
            const mb = (p.receivedBytes / (1024 * 1024)).toFixed(1);
            lbl.textContent = `${p.pct}% · ${mb} MB (${p.file})`;
          });
          const req = uiState.pendingPackSwitch && packIdForLang(uiState.pendingPackSwitch.lang) === pk.id
            ? uiState.pendingPackSwitch
            : null;
          if (req) uiState.pendingPackSwitch = null;
          const actions = row.querySelector('.pack-actions');
          if (actions) actions.innerHTML = `<span class="pack-badge">Cached ✓</span><button type="button" class="term-btn" data-remove="${escapeHtml(pk.id)}">Remove</button>`;
          wrap.classList.add('hidden');
          lbl.classList.add('hidden');
          const anyBusy = Boolean(list.querySelector('[data-dl]:disabled'));
          if (!anyBusy) await renderLangPackList();
          if (req) {
            $('backupModal').classList.add('hidden');
            if (req.target === 'mini') {
              await setMiniLang(req.lang, true);
              if (req.openAndRun) {
                $('miniIdeModal').classList.remove('hidden');
                updateMiniEditorView();
                await runMiniIde();
              }
            } else {
              await setLang(req.lang, true);
            }
          }
        } catch (err) {
          dlBtn.disabled = false;
          dlBtn.textContent = 'Retry';
          lbl.textContent = `Download failed: ${err && err.message ? err.message : err}`;
        }
      };
    }
    list.appendChild(row);
  });
}

export async function openLangPackModal(pending = null) {
  uiState.pendingPackSwitch = pending;
  await renderLangPackList();
  $('backupModal').classList.remove('hidden');
}

export async function setLang(lang, skipPackCheck = false) {
  if (lang !== 'c' && lang !== 'js' && lang !== 'cpp' && lang !== 'java' && lang !== 'python') return;
  if (state.lang === lang) return;
  const myReqId = ++setLangReqId;
  if (!skipPackCheck && !(await isHeavyLangInstalled(lang))) {
    if (myReqId !== setLangReqId) return;
    await openLangPackModal({ target: 'main', lang });
    return;
  }
  if (myReqId !== setLangReqId) return;
  const codeInput = $('codeInput');
  if (!state.showingSolution && state.questions.length > 0) {
    setActiveBuffer(state.idx, codeInput.value);
  }
  if (state.levelId && state.questions.length > 0) {
    await ensureLangBundleForLevel(lang, state.levelId, state.questions);
    if (myReqId !== setLangReqId) return;
  }
  state.lang = lang;
  updateLangUI();
  if (state.questions.length > 0) {
    const q = state.questions[state.idx];
    codeInput.value = state.showingSolution
      ? getSolutionFor(q, lang)
      : getActiveBuffer(state.idx);
    updateEditorView();
    renderSidebar();
  }
  if (state.mode === 'drill' && state.levelMeta) {
    $('levelTag').textContent = `${state.levelMeta.code} · DRILL · ${langShortBadge(lang)}`;
  }
  scheduleSave();
  flushCloudPushNow();
}

export async function setMiniLang(lang, skipPackCheck = false) {
  const miniInput = $('miniInput');
  if (lang !== 'c' && lang !== 'js' && lang !== 'cpp' && lang !== 'java' && lang !== 'python') return;
  if (state.miniLang === lang) {
    if (!uiState.miniInputLoaded) {
      miniInput.value = getMiniBufferFor(lang);
      uiState.miniInputLoaded = true;
      updateMiniEditorView();
    }
    return;
  }
  const myReqId = ++setMiniLangReqId;
  if (!skipPackCheck && !(await isHeavyLangInstalled(lang))) {
    if (myReqId !== setMiniLangReqId) return;
    await openLangPackModal({ target: 'mini', lang });
    return;
  }
  if (myReqId !== setMiniLangReqId) return;
  if (uiState.miniInputLoaded) setMiniBufferFor(state.miniLang, miniInput.value);
  state.miniLang = lang;
  updateLangUI();
  miniInput.value = getMiniBufferFor(lang);
  uiState.miniInputLoaded = true;
  updateMiniEditorView();
  if (typeof window.axiomWarmupCompiler === 'function') window.axiomWarmupCompiler(lang, true);
  scheduleLocalSaveOnly();
}

export function renderSidebar() {
  const workspace = $('workspace');
  const qs = state.questions;
  if (state.mode === 'drill') {
    $('progressText').textContent = `${state.drillSolved} / ${qs.length}`;
    return;
  }
  const solvedArr = state.solved[state.levelId] || [];
  let solvedCount = 0;
  const listEl = $('sidebarList');
  listEl.innerHTML = '';
  const qLower = state.filterQuery.trim().toLowerCase();
  let shown = 0;
  qs.forEach((q, i) => {
    if (solvedArr[i]) solvedCount++;
    if (state.filterUnsolved && solvedArr[i]) return;
    if (state.filterDiff !== 'all' && q.difficulty !== state.filterDiff) return;
    if (qLower) {
      const hay = `${q.code_id} ${q.title} ${q.topic}`.toLowerCase();
      if (!hay.includes(qLower)) return;
    }
    shown++;
    const bestMs = getQuestionBestMs(q.code_id, state.lang);
    const timeBadge = (typeof bestMs === 'number') ? `<span class="q-time">${escapeHtml(formatCompactTime(bestMs))}</span>` : '';
    const div = document.createElement('button');
    div.type = 'button';
    div.className = 'q-item' + (i === state.idx ? ' active' : '') + (solvedArr[i] ? ' solved' : '');
    div.innerHTML = `
      <div class="q-item-left">
        <span class="q-num">${escapeHtml(q.code_id)}</span>
        <span class="q-title">${escapeHtml(q.title)}</span>
      </div>
      ${timeBadge}
      <svg class="q-check" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
    `;
    div.onclick = () => {
      selectQuestion(i);
      if (window.innerWidth <= 900) {
        workspace.classList.add('sidebar-collapsed');
        syncSidebarToggleUI();
      }
    };
    listEl.appendChild(div);
  });
  if (shown === 0) {
    const empty = document.createElement('div');
    empty.className = 'sidebar-empty';
    empty.textContent = 'No matching questions.';
    listEl.appendChild(empty);
  }
  $('progressText').textContent = `${solvedCount} / ${qs.length}`;
  const isSolved = Boolean(solvedArr[state.idx]);
  const markBtn = $('markCompleteBtn');
  markBtn.classList.toggle('active', isSolved);
  markBtn.title = isSolved ? 'Marked as complete (click to undo)' : 'Mark as Complete';
  markBtn.setAttribute('aria-label', isSolved ? 'Marked as complete' : 'Mark as Complete');
  markBtn.setAttribute('aria-pressed', isSolved ? 'true' : 'false');
}

export function selectQuestion(i) {
  const qs = state.questions;
  if (!qs.length) return;
  if (state.isEvaluating) cancelActiveEval();
  state.idx = (i + qs.length) % qs.length;
  const q = qs[state.idx];
  const probPane = $('problemPane');
  if (probPane) probPane.scrollTop = 0;
  $('codeInput').scrollTop = 0;

  if (state.mode === 'drill') {
    $('probMeta').textContent = `Q${state.drillPos + 1} / ${qs.length}  ·  ${q.difficulty}  ·  ${q.topic}`;
    $('sampleExpl').innerHTML = '';
    $('sampleExpl').classList.add('hidden');
  } else {
    $('probMeta').textContent = `${q.code_id}  ·  ${q.difficulty}  ·  ${q.topic}`;
    if (q.sample_explanation) {
      renderRichText($('sampleExpl'), q.sample_explanation);
      $('sampleExpl').classList.remove('hidden');
    } else {
      $('sampleExpl').innerHTML = '';
      $('sampleExpl').classList.add('hidden');
    }
  }
  $('probTitle').textContent = q.title;
  renderRichText($('probBody'), q.description);
  renderRichText($('probConstraints'), q.constraints);
  $('sampleIn').textContent = q.sample_input;
  $('sampleOut').textContent = q.sample_output;

  $('judgeModal').classList.add('hidden');
  const compileBanner = $('compileBanner');
  compileBanner.className = 'compile-banner';
  compileBanner.textContent = '';
  $('sampleOutPre').textContent = '';
  $('sampleOutPre').className = '';
  $('sampleStatus').textContent = '';
  $('sampleTimeLbl').textContent = '';

  setSolutionMode(false);
  renderSidebar();
}

export function showJudgePopup(scoreText, subText, isPassed, detailHtml = '') {
  $('judgeScore').textContent = scoreText;
  $('judgeScore').className = 'judge-modal-score' + (isPassed ? ' passed' : '');
  $('judgeSub').textContent = subText;
  const det = $('judgeDetail');
  if (detailHtml) {
    det.innerHTML = detailHtml;
    det.classList.remove('hidden');
  } else {
    det.innerHTML = '';
    det.classList.add('hidden');
  }
  $('judgeModal').classList.remove('hidden');
}

function normalizeCodeForEmptyCheck(s, lang) {
  let out = s || '';
  if (lang === 'python') {
    out = out.replace(/#[^\n]*/g, '');
  } else {
    out = out.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  }
  return out.replace(/\s+/g, '');
}

export function cancelActiveEval() {
  uiState.activeEvalId++;
  state.isEvaluating = false;
  if (typeof window.axiomAbortEval === 'function') window.axiomAbortEval();
}

export function closeJudgeModal() {
  $('judgeModal').classList.add('hidden');
  if (state.isEvaluating) cancelActiveEval();
}

function renderJudgeDetailHtml(res) {
  const f = res.first_failure;
  if (!f) return '';
  const testNum = f.idx + 1;
  const label = f.status === 'TLE' ? 'Time Limit Exceeded' : (f.status === 'RE' ? 'Runtime Error' : 'Wrong Answer');
  if (f.is_sample && f.expected != null) {
    const inHtml = f.stdin != null
      ? `<div class="judge-in-box"><span style="color:var(--fg-muted)">IN:</span> ${escapeHtml(f.stdin.trimEnd())}</div>`
      : '';
    const errHtml = f.stderr_str && f.stderr_str.trim()
      ? `<div class="judge-err-note">${escapeHtml(f.stderr_str.trim())}</div>`
      : '';
    return `${inHtml}<div class="judge-diff-grid"><div class="judge-diff-col"><div class="judge-diff-lbl exp">Expected</div><pre>${escapeHtml(f.expected)}</pre></div><div class="judge-diff-col"><div class="judge-diff-lbl got">Got</div><pre>${escapeHtml(f.actual || '(empty)')}</pre></div></div>${errHtml}`;
  }
  const errPart = f.stderr_str && f.stderr_str.trim() ? `\n${f.stderr_str.trim()}` : '';
  return `<div class="judge-err-note">Test #${testNum} · ${escapeHtml(label)}${escapeHtml(errPart)}</div>`;
}

export async function runCurrent() {
  if (!state.questions.length) return;
  if (state.isEvaluating) cancelActiveEval();
  const myEvalId = ++uiState.activeEvalId;
  const evalLevelId = state.levelId;
  const evalIdx = state.idx;
  const evalWasSolution = Boolean(state.showingSolution);
  const q = state.questions[evalIdx];
  const lang = state.lang;
  const src = $('codeInput').value;
  const starter = getStarterFor(q, lang);
  const compileBanner = $('compileBanner');
  compileBanner.className = 'compile-banner';
  compileBanner.textContent = '';

  const normSrc = normalizeCodeForEmptyCheck(src, lang);
  if (!normSrc || normSrc === normalizeCodeForEmptyCheck(starter, lang)) {
    showJudgePopup('-', 'WRITE YOUR SOLUTION FIRST', false);
    return;
  }

  if (!(await isHeavyLangInstalled(lang))) {
    await openLangPackModal({ target: 'main', lang });
    return;
  }
  if (myEvalId !== uiState.activeEvalId) return;

  state.isEvaluating = true;
  const coldLang = (lang === 'python' || lang === 'java' || lang === 'cpp' || lang === 'c') &&
    typeof window.axiomIsLangReady === 'function' && !window.axiomIsLangReady(lang);
  const coldMsg = coldLang ? `LOADING ${langDisplayName(lang).toUpperCase()} RUNTIME...` : 'RUNNING';
  showJudgePopup('...', coldMsg, false);

  try {
    const res = await window.axiomEvaluate(evalLevelId, q.id, lang, src);
    if (myEvalId !== uiState.activeEvalId || (res && res.aborted)) return;
    if (!res.compiled) {
      $('judgeModal').classList.add('hidden');
      compileBanner.className = 'compile-banner visible';
      compileBanner.textContent = res.compiler_log;
      return;
    }
    if (res.all_passed) {
      const fromSolution = Boolean(evalWasSolution || state.showingSolution);
      showJudgePopup(
        `${res.passed_count} / ${res.total_count}`,
        fromSolution ? 'SOLUTION VERIFIED (NOT MARKED SOLVED)' : 'ALL CASES PASSED',
        true
      );
      if (state.mode === 'drill') {
        if (state.drillSolved > state.drillPos) return;
        const qMs = Math.max(0, Date.now() - state.drillQStartMs);
        state.drillQLog.push({ code_id: q.code_id, title: q.title, ms: qMs });
        setQuestionTime(q.code_id, lang, qMs);
        scheduleSave();
        flushCloudPushNow();
        state.drillSolved++;
        renderSidebar();
        if (uiState.drillAdvanceTimer) clearTimeout(uiState.drillAdvanceTimer);
        uiState.drillAdvanceTimer = setTimeout(() => {
          uiState.drillAdvanceTimer = null;
          $('judgeModal').classList.add('hidden');
          if (state.mode !== 'drill') return;
          if (state.drillPos + 1 < state.drillOrder.length) {
            state.drillPos++;
            state.drillQStartMs = Date.now();
            selectQuestion(state.drillOrder[state.drillPos]);
          } else {
            endDrill(`All ${state.questions.length} questions solved`);
          }
        }, 700);
      } else if (!fromSolution && Array.isArray(state.solved[evalLevelId])) {
        state.solved[evalLevelId][evalIdx] = true;
        scheduleSave();
        flushCloudPushNow();
        renderSidebar();
      }
    } else {
      const verdict = res.tle_count > 0
        ? 'TIME LIMIT EXCEEDED'
        : (res.re_count > 0 ? 'RUNTIME ERROR' : 'WRONG ANSWER');
      showJudgePopup(`${res.passed_count} / ${res.total_count}`, verdict, false, renderJudgeDetailHtml(res));
    }
  } catch (err) {
    console.error('[DISCE] runCurrent failed:', err);
    if (myEvalId !== uiState.activeEvalId) return;
    showJudgePopup('ERROR', 'EXECUTION FAILED', false);
  } finally {
    if (myEvalId === uiState.activeEvalId) state.isEvaluating = false;
  }
}

export async function runCustomCurrent() {
  if (state.mode !== 'practice' || !state.questions.length) return;
  if (state.isEvaluating) cancelActiveEval();
  const myEvalId = ++uiState.activeEvalId;
  const q = state.questions[state.idx];
  const lang = state.lang;
  const src = $('codeInput').value;
  $('sampleDrawer').classList.add('visible');
  $('sampleDrawerBtn').classList.add('active');
  const compileBanner = $('compileBanner');
  compileBanner.className = 'compile-banner';
  compileBanner.textContent = '';

  const outPre = $('sampleOutPre');
  const stEl = $('sampleStatus');
  const timeEl = $('sampleTimeLbl');
  outPre.className = '';
  timeEl.textContent = '';

  if (!(await isHeavyLangInstalled(lang))) {
    await openLangPackModal({ target: 'main', lang });
    return;
  }
  if (myEvalId !== uiState.activeEvalId) return;

  const coldLang = (lang === 'python' || lang === 'java' || lang === 'cpp' || lang === 'c') &&
    typeof window.axiomIsLangReady === 'function' && !window.axiomIsLangReady(lang);
  stEl.textContent = coldLang ? `Loading ${langDisplayName(lang)}...` : 'Running...';
  stEl.className = 'term-status wait';
  outPre.textContent = '';

  state.isEvaluating = true;
  try {
    const customStdin = $('sampleCustomIn').value;
    const res = await window.axiomRunCustom(state.levelId, q.id, lang, src, customStdin);
    if (myEvalId !== uiState.activeEvalId || (res && res.aborted)) return;
    if (!res.compiled) {
      stEl.textContent = lang === 'python' ? 'Syntax Error' : 'Compile Error';
      stEl.className = 'term-status err';
      outPre.textContent = res.compiler_log || 'Compilation failed.';
      outPre.className = 'err';
      return;
    }
    timeEl.textContent = typeof res.elapsed_ms === 'number' ? `${res.elapsed_ms} ms` : '';
    if (res.timed_out) {
      stEl.textContent = 'TLE';
      stEl.className = 'term-status err';
      outPre.textContent = res.stderr_str || 'Timed out.';
      outPre.className = 'err';
      return;
    }
    const combined = [
      res.stdout_str || '',
      res.stderr_str ? `[stderr]\n${res.stderr_str}` : '',
    ].filter(Boolean).join('\n');
    outPre.textContent = combined || '(no output)';
    if (res.status === 'OK') {
      stEl.textContent = 'Exited 0';
      stEl.className = 'term-status wait';
      outPre.className = 'ok';
    } else {
      stEl.textContent = `Runtime Error (${res.exit_code})`;
      stEl.className = 'term-status err';
      outPre.className = 'err';
    }
  } catch (err) {
    if (myEvalId !== uiState.activeEvalId) return;
    stEl.textContent = 'Error';
    stEl.className = 'term-status err';
    outPre.textContent = String(err && err.message ? err.message : err);
    outPre.className = 'err';
  } finally {
    if (myEvalId === uiState.activeEvalId) state.isEvaluating = false;
  }
}

export const termSession = {
  active: false,
  stepping: false,
  lang: 'c',
  runId: 0,
  stdinBuf: '',
  prevOutLen: 0,
  prevErrLen: 0,
  coldTimer: null,
  live: null,
  waitingLive: false,
};

function updateTermPromptCaret() {
  const caret = document.querySelector('#termInputRow .term-prompt-caret');
  if (!caret) return;
  const txt = $('termLog').textContent || '';
  caret.classList.toggle('hidden', txt.length > 0 && !txt.endsWith('\n'));
}

function resizeTermInput() {
  const inp = $('termInput');
  if (!inp) return;
  inp.size = Math.max(12, Math.min(80, (inp.value || '').length + 2));
}

function appendTermSpan(text, cls) {
  if (!text) return;
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = text;
  $('termLog').appendChild(span);
  $('termBody').scrollTop = $('termBody').scrollHeight;
}

function setTermStatus(text, cls) {
  const el = $('termStatus');
  el.textContent = text;
  el.className = 'term-status' + (cls ? ' ' + cls : '');
}

export function closeTerminal() {
  termSession.active = false;
  termSession.stepping = false;
  termSession.runId++;
  if (termSession.coldTimer) {
    clearTimeout(termSession.coldTimer);
    termSession.coldTimer = null;
  }
  if (termSession.live) {
    try { termSession.live.abort(); } catch (_) {}
    termSession.live = null;
  }
  termSession.waitingLive = false;
  try {
    if (typeof window.axiomAbortFreestyle === 'function') window.axiomAbortFreestyle();
    else if (typeof window.axiomAbortEval === 'function') window.axiomAbortEval();
  } catch (_) {}
  $('termModal').classList.add('hidden');
  $('termInputRow').classList.add('hidden');
  $('termEofBtn').classList.add('hidden');
}

async function stepTerminal(eof) {
  const myRunId = termSession.runId;
  if (!termSession.active || termSession.stepping) return;
  termSession.stepping = true;
  $('termInputRow').classList.add('hidden');
  $('termEofBtn').classList.add('hidden');
  setTermStatus('', '');
  try {
    const res = await window.axiomExecFreestyle(termSession.lang, termSession.stdinBuf, true, eof);
    if (!termSession.active || myRunId !== termSession.runId) return;

    const newOut = res.stdout_str.slice(termSession.prevOutLen);
    termSession.prevOutLen = res.stdout_str.length;
    if (newOut) appendTermSpan(newOut, '');

    const newErr = res.stderr_str.slice(termSession.prevErrLen);
    termSession.prevErrLen = res.stderr_str.length;
    if (newErr) appendTermSpan((newOut && !newOut.endsWith('\n') ? '\n' : '') + newErr, 'term-err');

    if (res.timed_out) {
      setTermStatus('Timed out', 'err');
      appendTermSpan('\n[timed out]\n', 'term-meta');
      return;
    }
    if (res.needs_input) {
      setTermStatus('Waiting for input', 'wait');
      $('termInputRow').classList.remove('hidden');
      $('termEofBtn').classList.remove('hidden');
      $('termInput').value = '';
      updateTermPromptCaret();
      resizeTermInput();
      $('termInput').focus();
      $('termBody').scrollTop = $('termBody').scrollHeight;
      return;
    }
    setTermStatus('', '');
    appendTermSpan(`\n[process exited with code ${res.exit_code}]\n`, 'term-meta');
  } catch (err) {
    if (!termSession.active || myRunId !== termSession.runId) return;
    setTermStatus('Error', 'err');
    appendTermSpan(`\n[error: ${err && err.message ? err.message : err}]\n`, 'term-err');
  } finally {
    if (myRunId === termSession.runId) termSession.stepping = false;
  }
}

export async function runMiniIde() {
  const miniInput = $('miniInput');
  const lang = state.miniLang;
  const rawCode = String(miniInput.value || '');
  if (!rawCode.trim()) {
    termSession.runId++;
    if (termSession.live) {
      try { termSession.live.abort(); } catch (_) {}
      termSession.live = null;
    }
    termSession.waitingLive = false;
    termSession.active = false;
    termSession.stepping = false;
    $('termLog').textContent = '';
    $('termInputRow').classList.add('hidden');
    $('termEofBtn').classList.add('hidden');
    $('termModal').classList.remove('hidden');
    setTermStatus('Error', 'err');
    appendTermSpan('No Code', 'term-err');
    return;
  }
  termSession.runId++;
  const myRunId = termSession.runId;
  if (!(await isHeavyLangInstalled(lang))) {
    if (myRunId !== termSession.runId) return;
    await openLangPackModal({ target: 'mini', lang, openAndRun: true });
    return;
  }
  if (myRunId !== termSession.runId) return;
  if (termSession.live) {
    try { termSession.live.abort(); } catch (_) {}
    termSession.live = null;
  }
  termSession.waitingLive = false;
  termSession.active = true;
  termSession.stepping = false;
  termSession.lang = lang;
  termSession.stdinBuf = '';
  termSession.prevOutLen = 0;
  termSession.prevErrLen = 0;

  $('termLog').textContent = '';
  $('termInputRow').classList.add('hidden');
  $('termEofBtn').classList.add('hidden');
  $('termModal').classList.remove('hidden');
  setTermStatus('Compiling...', 'wait');
  if (termSession.coldTimer) clearTimeout(termSession.coldTimer);
  termSession.coldTimer = setTimeout(() => {
    termSession.coldTimer = null;
    if (!termSession.active || myRunId !== termSession.runId) return;
    setTermStatus('Loading compiler...', 'wait');
  }, 1500);

  try {
    const comp = await window.axiomCompileFreestyle(lang, miniInput.value);
    if (termSession.coldTimer) {
      clearTimeout(termSession.coldTimer);
      termSession.coldTimer = null;
    }
    if (!termSession.active || myRunId !== termSession.runId) return;
    if (!comp.compiled) {
      setTermStatus(lang === 'python' ? 'Syntax Error' : 'Compile Error', 'err');
      appendTermSpan(comp.compiler_log || 'Compilation failed.', 'term-err');
      return;
    }
    setTermStatus('Running...', 'wait');
    if (typeof window.axiomLiveSupported === 'function' && window.axiomLiveSupported() && typeof window.axiomExecFreestyleLive === 'function') {
      let streamedOut = '';
      let streamedErr = '';
      const live = window.axiomExecFreestyleLive(lang, {
        onStream: (stream, text) => {
          if (!termSession.active || myRunId !== termSession.runId || !text) return;
          if (stream === 'stderr') streamedErr += text;
          else streamedOut += text;
          appendTermSpan(text, stream === 'stderr' ? 'term-err' : '');
        },
        onNeedInput: () => {
          if (!termSession.active || myRunId !== termSession.runId) return;
          termSession.waitingLive = true;
          setTermStatus('Waiting for input', 'wait');
          $('termInputRow').classList.remove('hidden');
          $('termEofBtn').classList.remove('hidden');
          $('termInput').value = '';
          updateTermPromptCaret();
          resizeTermInput();
          $('termInput').focus();
          $('termBody').scrollTop = $('termBody').scrollHeight;
        },
      });
      termSession.live = live;
      const res = await live.done;
      if (!termSession.active || myRunId !== termSession.runId) return;
      termSession.live = null;
      termSession.waitingLive = false;
      $('termInputRow').classList.add('hidden');
      $('termEofBtn').classList.add('hidden');
      if (res.aborted) return;
      if (res.compile_error) {
        setTermStatus('Compile Error', 'err');
        appendTermSpan(res.compiler_log || res.stderr_str || 'Compilation failed.', 'term-err');
        return;
      }
      const fullOut = res.stdout_str || '';
      const fullErr = res.stderr_str || '';
      if (fullOut.length > streamedOut.length && fullOut.startsWith(streamedOut)) {
        appendTermSpan(fullOut.slice(streamedOut.length), '');
      } else if (fullOut && !streamedOut) {
        appendTermSpan(fullOut, '');
      }
      if (fullErr.length > streamedErr.length && fullErr.startsWith(streamedErr)) {
        const tailErr = fullErr.slice(streamedErr.length);
        appendTermSpan((fullOut && !fullOut.endsWith('\n') && !streamedErr ? '\n' : '') + tailErr, 'term-err');
      } else if (fullErr && !streamedErr) {
        appendTermSpan((fullOut && !fullOut.endsWith('\n') ? '\n' : '') + fullErr, 'term-err');
      }
      if (res.timed_out) {
        setTermStatus('Timed out', 'err');
        appendTermSpan('\n[timed out]\n', 'term-meta');
        return;
      }
      setTermStatus('', '');
      appendTermSpan(`\n[process exited with code ${res.exit_code}]\n`, 'term-meta');
    } else {
      await stepTerminal(false);
    }
  } catch (err) {
    if (termSession.coldTimer) {
      clearTimeout(termSession.coldTimer);
      termSession.coldTimer = null;
    }
    if (!termSession.active || myRunId !== termSession.runId) return;
    setTermStatus('Error', 'err');
    appendTermSpan(String(err && err.message ? err.message : err), 'term-err');
  }
}

export function performResetCode() {
  setSolutionMode(false);
  const q = state.questions[state.idx];
  const starter = getStarterFor(q, state.lang);
  setActiveBuffer(state.idx, starter);
  $('codeInput').value = starter;
  $('judgeModal').classList.add('hidden');
  $('compileBanner').className = 'compile-banner';
  if (state.mode === 'practice') {
    scheduleSave();
    flushCloudPushNow();
  }
  updateEditorView();
}

export function handleToggleSidebar() {
  if (state.mode !== 'practice') return;
  $('workspace').classList.toggle('sidebar-collapsed');
  syncSidebarToggleUI();
  updateEditorView();
}

export function initWorkspace() {
  const workspace = $('workspace');
  const codeInput = $('codeInput');
  const judgeModal = $('judgeModal');

  const langPackListEl = $('langPackList');
  if (langPackListEl) {
    langPackListEl.addEventListener('click', async (e) => {
      const remBtn = e.target.closest('[data-remove]');
      if (!remBtn || !langPackListEl.contains(remBtn) || remBtn.disabled) return;
      const pkId = remBtn.dataset.remove;
      remBtn.disabled = true;
      try {
        await window.axiomRemoveLangPack(pkId);
        if (packIdForLang(state.lang) === pkId) await setLang('js', true);
        if (packIdForLang(state.miniLang) === pkId) await setMiniLang('js', true);
        await renderLangPackList();
      } catch (err) {
        remBtn.disabled = false;
        const lbl = $(`packProgLbl-${pkId}`);
        if (lbl) {
          lbl.classList.remove('hidden');
          lbl.textContent = `Remove failed: ${err && err.message ? err.message : err}`;
        }
      }
    });
  }

  $('termCloseBtn').onclick = closeTerminal;
  let termMouseDownOnBackdrop = false;
  $('termModal').addEventListener('pointerdown', (e) => { termMouseDownOnBackdrop = (e.target === $('termModal')); });
  $('termModal').onclick = (e) => {
    if (termMouseDownOnBackdrop && e.target === $('termModal')) closeTerminal();
    termMouseDownOnBackdrop = false;
  };
  $('termRerunBtn').onclick = runMiniIde;
  $('termEofBtn').onclick = () => {
    if (termSession.live && termSession.waitingLive) {
      termSession.waitingLive = false;
      $('termInputRow').classList.add('hidden');
      $('termEofBtn').classList.add('hidden');
      setTermStatus('Running...', 'wait');
      termSession.live.sendEof();
      return;
    }
    stepTerminal(true);
  };
  $('termBody').onclick = () => {
    if (!$('termInputRow').classList.contains('hidden')) $('termInput').focus();
  };
  $('termInput').addEventListener('input', resizeTermInput);
  $('termInput').addEventListener('keydown', (e) => {
    if (termSession.live) {
      if (!termSession.waitingLive) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        const line = $('termInput').value;
        $('termInput').value = '';
        termSession.waitingLive = false;
        $('termInputRow').classList.add('hidden');
        $('termEofBtn').classList.add('hidden');
        appendTermSpan(line + '\n', 'term-echo');
        setTermStatus('Running...', 'wait');
        termSession.live.sendLine(line);
      } else if (e.ctrlKey && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        termSession.waitingLive = false;
        $('termInputRow').classList.add('hidden');
        $('termEofBtn').classList.add('hidden');
        setTermStatus('Running...', 'wait');
        termSession.live.sendEof();
      }
      return;
    }
    if (termSession.stepping) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      const line = $('termInput').value;
      $('termInput').value = '';
      resizeTermInput();
      appendTermSpan(line + '\n', 'term-echo');
      termSession.stdinBuf += line + '\n';
      stepTerminal(false);
    } else if (e.ctrlKey && (e.key === 'd' || e.key === 'D')) {
      e.preventDefault();
      stepTerminal(true);
    }
  });

  $('sidebarSearch').oninput = (e) => {
    state.filterQuery = e.target.value;
    renderSidebar();
  };
  document.querySelectorAll('#diffFilterGroup .filter-pill').forEach((btn) => {
    btn.onclick = () => {
      state.filterDiff = btn.dataset.diff;
      document.querySelectorAll('#diffFilterGroup .filter-pill').forEach((b) => b.classList.toggle('active', b === btn));
      renderSidebar();
    };
  });
  $('filterUnsolvedBtn').onclick = () => {
    state.filterUnsolved = !state.filterUnsolved;
    $('filterUnsolvedBtn').classList.toggle('active', state.filterUnsolved);
    renderSidebar();
  };

  document.querySelectorAll('#mobilePaneTabs .mobile-pane-tab').forEach((btn) => {
    btn.onclick = () => {
      const isCode = btn.dataset.pane === 'code';
      workspace.classList.toggle('mobile-code', isCode);
      document.querySelectorAll('#mobilePaneTabs .mobile-pane-tab').forEach((b) => b.classList.toggle('active', b === btn));
      if (isCode) {
        updateEditorView();
        requestAnimationFrame(() => updateEditorLayout());
      }
    };
  });

  $('markCompleteBtn').onclick = () => {
    if (state.mode === 'drill') return;
    state.solved[state.levelId][state.idx] = !state.solved[state.levelId][state.idx];
    scheduleSave();
    flushCloudPushNow();
    renderSidebar();
  };
  $('viewSolutionBtn').onclick = () => setSolutionMode(!state.showingSolution);
  $('backToQBtn').onclick = () => setSolutionMode(false);

  $('resetBtn').onclick = () => {
    if (!state.questions.length) return;
    const q = state.questions[state.idx];
    const starter = getStarterFor(q, state.lang);
    if (codeInput.value === starter) {
      performResetCode();
      return;
    }
    $('resetConfirmModal').classList.remove('hidden');
  };
  $('resetCancelBtn').onclick = () => $('resetConfirmModal').classList.add('hidden');
  $('resetConfirmModal').onclick = (e) => { if (e.target === $('resetConfirmModal')) $('resetConfirmModal').classList.add('hidden'); };
  $('resetConfirmBtn').onclick = () => {
    $('resetConfirmModal').classList.add('hidden');
    performResetCode();
  };

  $('runBtn').onclick = runCurrent;
  $('sampleExecBtn').onclick = runCustomCurrent;
  $('sampleCustomIn').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runCustomCurrent();
    }
  });
  $('sampleDrawerBtn').onclick = () => {
    const vis = $('sampleDrawer').classList.toggle('visible');
    $('sampleDrawerBtn').classList.toggle('active', vis);
    if (vis) $('sampleCustomIn').focus();
  };
  $('sampleCloseBtn').onclick = () => {
    $('sampleDrawer').classList.remove('visible');
    $('sampleDrawerBtn').classList.remove('active');
  };
  $('judgeCloseBtn').onclick = closeJudgeModal;
  judgeModal.onclick = (e) => { if (e.target === judgeModal) closeJudgeModal(); };

  document.querySelectorAll('#langToggle .seg-btn').forEach((btn) => {
    btn.onclick = () => setLang(btn.dataset.lang);
  });
  document.querySelectorAll('#miniLangToggle .seg-btn').forEach((btn) => {
    btn.onclick = () => setMiniLang(btn.dataset.lang);
  });

  $('toggleSidebarBtn').onclick = handleToggleSidebar;
  $('mobileListBtn').onclick = handleToggleSidebar;
  $('probPrevBtn').onclick = () => { if (state.mode === 'practice') selectQuestion(state.idx - 1); };
  $('probNextBtn').onclick = () => { if (state.mode === 'practice') selectQuestion(state.idx + 1); };

  $('setFontSize').onchange = (e) => {
    state.settings.fontSize = Math.max(8, Math.min(24, Number(e.target.value) || 8));
    applyIdeSettings();
    saveSettingsNow();
  };
  document.querySelectorAll('#setTabGroup .seg-btn').forEach((btn) => {
    btn.onclick = () => {
      state.settings.tabWidth = Number(btn.dataset.tab) || 4;
      applyIdeSettings();
      saveSettingsNow();
    };
  });
  $('setSpaces').onchange = (e) => {
    state.settings.spacesForTab = e.target.checked;
    applyIdeSettings();
    saveSettingsNow();
  };
  $('setWrap').onchange = (e) => {
    state.settings.lineWrap = e.target.checked;
    applyIdeSettings();
    saveSettingsNow();
  };
  $('setLineNums').onchange = (e) => {
    state.settings.lineNumbers = e.target.checked;
    applyIdeSettings();
    saveSettingsNow();
  };
  $('setSmartIndent').onchange = (e) => {
    state.settings.smartIndent = e.target.checked;
    saveSettingsNow();
  };
  $('setBrackets').onchange = (e) => {
    state.settings.bracketCompletion = e.target.checked;
    saveSettingsNow();
  };
}
