// Hash routing, auth gate, level navigation, practice/drill lifecycle, and global hotkeys.

import {
  $,
  LEVELS,
  state,
  uiState,
  ALL_BS_LANGS,
  MAX_DRILL_HISTORY,
  ensureLevelState,
  ensureLangBundleForLevel,
  langDisplayName,
  langShortBadge,
  getLevelBestMs,
  setLevelBestMs,
  formatTimeHMS,
  formatCompactTime,
  firstUnsolvedIdx,
} from './state.js';
import { escapeHtml } from './markdown.js';
import { invalidateEditorMeta } from './editor.js';
import {
  cloudState,
  setGuestMode,
  showGuestWelcomeModal,
  updateCloudPillLocal,
  setCloudDirty,
  scheduleSave,
  flushCloudPushNow,
  refreshCloudUI,
  pushCloudNow,
  pullCloudOnBoot,
  syncCloudNow,
} from './cloud-sync.js';
import {
  setSolutionMode,
  isHeavyLangInstalled,
  openLangPackModal,
  selectQuestion,
  cancelActiveEval,
  closeJudgeModal,
  closeTerminal,
} from './workspace.js';
import { closeScratchpad, openDrillPicker, maybeShowMobileHint } from './scratchpad.js';
import { closeProfilePopover } from './profile.js';

export const USERNAME_CLIENT_RE = /^[A-Za-z0-9]{3,20}$/;

let isApplyingRoute = false;
let pendingRouteReapply = false;
let openLevelReqId = 0;

export function stopDrillWatchers() {
  if (state.drillTimerId) {
    clearInterval(state.drillTimerId);
    state.drillTimerId = null;
  }
  if (uiState.drillAdvanceTimer) {
    clearTimeout(uiState.drillAdvanceTimer);
    uiState.drillAdvanceTimer = null;
  }
}

export function openLevelResetModal(lvl) {
  uiState.pendingResetLevel = lvl;
  const sub = $('levelResetSub');
  if (sub) {
    sub.textContent = `Clear all solved flags, saved code, and personal best times for ${lvl.code} (${lvl.title})? This cannot be undone.`;
  }
  $('levelResetModal').classList.remove('hidden');
}

export function confirmLevelReset() {
  const lvl = uiState.pendingResetLevel;
  uiState.pendingResetLevel = null;
  $('levelResetModal').classList.add('hidden');
  if (!lvl) return;
  delete state.solved[lvl.id];
  delete state.buffers[lvl.id];
  delete state.bestTimes[lvl.id];
  delete state.drillHistory[lvl.id];
  const prefix = `${lvl.code}-`.toUpperCase();
  for (const cid of Object.keys(state.qTimes)) {
    if (cid.toUpperCase().startsWith(prefix)) delete state.qTimes[cid];
  }
  if (state.levelId === lvl.id) {
    state.levelId = null;
    state.levelMeta = null;
    state.questions = [];
  }
  scheduleSave();
  flushCloudPushNow();
  renderLevels();
}

export function renderLevels() {
  const grid = $('levelGrid');
  grid.innerHTML = '';
  LEVELS.forEach((lvl) => {
    const solvedArr = Array.isArray(state.solved[lvl.id]) ? state.solved[lvl.id] : [];
    const solvedCnt = solvedArr.filter(Boolean).length;
    const pb = getLevelBestMs(lvl.id, state.lang);
    const hasPb = typeof pb === 'number' && pb >= 0;
    const targetMs = (lvl.target_minutes || 0) * 60000;
    const underTarget = hasPb && targetMs > 0 && pb <= targetMs;
    const langBadge = langShortBadge(state.lang);
    const card = document.createElement('article');
    card.className = 'level-card';
    card.innerHTML = `
      <button type="button" class="level-card-main">
        <div class="level-card-top" style="padding-right:30px;">
          <span class="level-card-code">${escapeHtml(lvl.code)}</span>
          <span class="level-card-prog">${solvedCnt} / ${lvl.count} solved</span>
        </div>
        <div class="level-card-title">${escapeHtml(lvl.title)}</div>
        ${hasPb ? `<div class="level-card-footer"><span></span><span class="level-card-best${underTarget ? ' under' : ''}">Best (${escapeHtml(langBadge)}): ${escapeHtml(formatCompactTime(pb))}${underTarget ? ' ✓' : ''}</span></div>` : ''}
      </button>
      <button type="button" class="level-reset-btn level-card-reset" title="Master Reset ${escapeHtml(lvl.code)}" aria-label="Master Reset ${escapeHtml(lvl.code)}">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>
      </button>
    `;
    card.querySelector('.level-card-main').onclick = () => openLevel(lvl);
    card.querySelector('.level-reset-btn').onclick = (e) => {
      e.stopPropagation();
      openLevelResetModal(lvl);
    };
    grid.appendChild(card);
  });
}

export function syncHash(replace = false) {
  if (isApplyingRoute) return;
  let target = '#/';
  if (state.mode === 'sheets-hub') {
    target = '#/l-1';
  } else if (state.mode === 'sheets-read') {
    const cat = state.bsCat || 'all';
    const sid = state.bsSheetId || '';
    target = sid ? `#/l-1/${cat}/${sid}` : `#/l-1/${cat}`;
  } else if (state.mode === 'practice' && state.levelId && state.questions.length) {
    const q = state.questions[state.idx];
    target = `#/${state.levelId}/practice/${q ? q.id : 1}${state.showingSolution ? '/solution' : ''}`;
  } else if ((state.mode === 'drill' || state.mode === 'result') && state.levelId) {
    target = `#/${state.levelId}`;
  }
  if (location.hash === target) return;
  if (replace) history.replaceState(null, '', target);
  else location.hash = target;
}

export async function applyRouteFromHash() {
  if (isApplyingRoute) {
    pendingRouteReapply = true;
    return;
  }
  isApplyingRoute = true;
  openLevelReqId++;
  try {
    const raw = (location.hash || '').replace(/^#/, '');
    const bm = raw.match(/^\/?l-1(?:\/([a-z0-9_-]+)(?:\/([a-z0-9_-]+))?)?\/?$/i);
    if (bm) {
      if (bm[1]) {
        await window.openBriefCategory(bm[1].toLowerCase(), bm[2] ? bm[2].toLowerCase() : null, true);
      } else {
        await window.openBriefHub(true);
      }
      return;
    }
    const m = raw.match(/^\/?(l[0-7])(?:\/(practice)(?:\/(\d+)(?:\/(solution))?)?)?\/?$/i);
    if (!m) {
      showLevels();
      return;
    }
    const lvlId = m[1].toLowerCase();
    const lvl = LEVELS.find((l) => l.id === lvlId);
    if (!lvl) {
      showLevels();
      return;
    }
    if (state.levelId !== lvlId || !state.questions.length) {
      const qs = await window.axiomLoadLevel(lvlId);
      state.levelId = lvlId;
      state.levelMeta = lvl;
      state.questions = qs;
      ensureLevelState(lvlId, qs);
    }
    await ensureLangBundleForLevel(state.lang, lvlId, state.questions);
    if (m[2] === 'practice') {
      const qid = m[3] ? Number(m[3]) : null;
      let idx = qid !== null ? state.questions.findIndex((q) => Number(q.id) === qid) : 0;
      if (idx < 0) idx = 0;
      startPractice(idx);
      if (m[4] === 'solution') setSolutionMode(true);
    } else {
      startPractice(firstUnsolvedIdx(lvlId, state.questions.length));
    }
  } catch (_) {
    showLevels();
  } finally {
    isApplyingRoute = false;
    if (pendingRouteReapply) {
      pendingRouteReapply = false;
      if (state.mode !== 'drill') {
        applyRouteFromHash();
      }
    }
  }
}

export function setAuthGateMode(mode) {
  $('gateError').textContent = '';
  const isLogin = mode === 'login';
  const isReg = mode === 'register';
  const isRec = mode === 'recover';
  const isShow = mode === 'recoveryShow';
  $('authTabs').classList.toggle('hidden', isRec || isShow);
  $('authTabLogin').classList.toggle('active', isLogin);
  $('authTabLogin').setAttribute('aria-selected', String(isLogin));
  $('authTabRegister').classList.toggle('active', isReg);
  $('authTabRegister').setAttribute('aria-selected', String(isReg));
  $('authLoginForm').classList.toggle('hidden', !isLogin);
  $('authRegisterForm').classList.toggle('hidden', !isReg);
  $('authRecoverForm').classList.toggle('hidden', !isRec);
  $('authRecoveryShow').classList.toggle('hidden', !isShow);
  const guestBlock = $('authGuestBlock');
  if (guestBlock) guestBlock.classList.toggle('hidden', isRec || isShow);
}

export function showAuthGate(mode = 'login', errMsg = '') {
  if (state.isEvaluating) cancelActiveEval();
  stopDrillWatchers();
  closeProfilePopover();
  setAuthGateMode(mode);
  if (errMsg) $('gateError').textContent = errMsg;
  document.querySelector('.topbar').classList.add('hidden');
  $('levelScreen').classList.add('hidden');
  $('sheetsHubScreen').classList.add('hidden');
  $('sheetsReaderScreen').classList.add('hidden');
  $('bsGlobalBar').classList.add('hidden');
  $('workspace').classList.add('hidden');
  $('resultScreen').classList.add('hidden');
  $('miniIdeModal').classList.add('hidden');
  $('guestGateModal').classList.add('hidden');
  $('authGateScreen').classList.remove('hidden');
}

export function resetInMemoryProgress() {
  state.solved = {};
  state.buffers = {};
  state.bestTimes = {};
  state.qTimes = {};
  state.readSheets = {};
  state.selectedLangs = [...ALL_BS_LANGS];
  state.drillHistory = {};
  state.drillBuffers = { c: [], js: [], cpp: [], java: [], py: [] };
  state.drillOrder = [];
  state.drillPos = 0;
  state.drillSolved = 0;
  state.drillQLog = [];
  state.showingSolution = false;
  state.questions = [];
  state.levelId = null;
  state.levelMeta = null;
  cloudState.localEditRev = 0;
  cloudState.lastSyncMs = 0;
  cloudState.baseUpdatedAt = null;
  setCloudDirty(false);
  if (typeof window.axiomCloudResetCache === 'function') window.axiomCloudResetCache();
}

export async function enterAfterAuth(isNewUser = false) {
  const wasGuest = cloudState.guestMode;
  cloudState.signedIn = true;
  setGuestMode(false);
  cloudState.baseUpdatedAt = null;
  $('guestGateModal').classList.add('hidden');
  $('authGateScreen').classList.add('hidden');
  document.querySelector('.topbar').classList.remove('hidden');
  if (isNewUser) {
    if (wasGuest) {
      showLevels();
      await refreshCloudUI();
      await pushCloudNow();
    } else {
      resetInMemoryProgress();
      if (typeof window.axiomClearLocalState === 'function') window.axiomClearLocalState();
      showLevels();
      await refreshCloudUI();
    }
  } else {
    await refreshCloudUI();
    await pullCloudOnBoot();
    await applyRouteFromHash();
  }
}

export function showLevels() {
  openLevelReqId++;
  if (state.isEvaluating) cancelActiveEval();
  stopDrillWatchers();
  try { window.axiomSetFullscreen(false); } catch (_) {}
  state.mode = 'levels';
  $('authGateScreen').classList.add('hidden');
  document.querySelector('.topbar').classList.remove('hidden');
  $('settingsPopover').classList.add('hidden');
  $('judgeModal').classList.add('hidden');
  $('fsWarnModal').classList.add('hidden');
  $('resetConfirmModal').classList.add('hidden');
  $('drillPickerModal').classList.add('hidden');
  $('sheetsHubScreen').classList.add('hidden');
  $('sheetsReaderScreen').classList.add('hidden');
  $('bsGlobalBar').classList.add('hidden');
  $('miniIdeModal').classList.add('hidden');
  $('levelError').textContent = '';
  $('levelScreen').classList.remove('hidden');
  $('workspace').classList.add('hidden');
  $('resultScreen').classList.add('hidden');
  $('homeAuthBar').classList.remove('hidden');
  $('topSheetsBtn').classList.add('hidden');
  $('startDrillTopBtn').classList.add('hidden');
  $('backupBtn').classList.remove('hidden');
  $('miniIdeBtn').classList.remove('hidden');
  $('toggleSidebarBtn').classList.add('hidden');
  $('timerText').classList.add('hidden');
  $('progressText').classList.add('hidden');
  $('endDrillBtn').classList.add('hidden');
  $('levelsBtn').classList.add('hidden');
  $('levelTag').textContent = '';
  $('levelTag').classList.add('hidden');
  updateCloudPillLocal();
  renderLevels();
  syncHash(false);
}

export async function openLevel(lvl) {
  const myReqId = ++openLevelReqId;
  $('levelError').textContent = `Loading ${lvl.code}...`;
  try {
    const qs = await window.axiomLoadLevel(lvl.id);
    if (myReqId !== openLevelReqId) return;
    state.levelId = lvl.id;
    state.levelMeta = lvl;
    state.questions = qs;
    ensureLevelState(lvl.id, qs);
    await ensureLangBundleForLevel(state.lang, lvl.id, qs);
    if (myReqId !== openLevelReqId) return;
    $('levelError').textContent = '';
    startPractice(firstUnsolvedIdx(lvl.id, qs.length));
  } catch (err) {
    if (myReqId !== openLevelReqId) return;
    $('levelError').textContent = `Could not load ${lvl.code}: ${err && err.message ? err.message : err}`;
  }
}

export function endDrill(reason) {
  if (state.mode !== 'drill') return;
  if (state.isEvaluating) cancelActiveEval();
  stopDrillWatchers();
  try { window.axiomSetFullscreen(false); } catch (_) {}
  const elapsed = Date.now() - state.drillStartMs;
  state.mode = 'result';
  $('settingsPopover').classList.add('hidden');
  $('judgeModal').classList.add('hidden');
  $('fsWarnModal').classList.add('hidden');
  $('resetConfirmModal').classList.add('hidden');
  $('drillPickerModal').classList.add('hidden');
  $('miniIdeModal').classList.add('hidden');
  $('workspace').classList.add('hidden');
  $('levelScreen').classList.add('hidden');
  $('sheetsHubScreen').classList.add('hidden');
  $('sheetsReaderScreen').classList.add('hidden');
  $('bsGlobalBar').classList.add('hidden');
  $('authGateScreen').classList.add('hidden');
  document.querySelector('.topbar').classList.remove('hidden');
  $('resultScreen').classList.remove('hidden');
  $('homeAuthBar').classList.add('hidden');
  $('topSheetsBtn').classList.remove('hidden');
  $('startDrillTopBtn').classList.remove('hidden');
  $('backupBtn').classList.remove('hidden');
  $('miniIdeBtn').classList.remove('hidden');
  $('toggleSidebarBtn').classList.add('hidden');
  $('timerText').classList.add('hidden');
  $('progressText').classList.add('hidden');
  $('endDrillBtn').classList.add('hidden');
  $('levelsBtn').classList.add('hidden');
  $('resSolved').textContent = `${state.drillSolved} / ${state.questions.length}`;
  $('resTime').textContent = formatTimeHMS(elapsed);
  const meta = state.levelMeta || {};
  const targetMs = (meta.target_minutes || 0) * 60000;
  const allSolved = state.drillSolved === state.questions.length;
  let isNewPb = false;
  if (allSolved) {
    const prevPb = getLevelBestMs(state.levelId, state.lang);
    if (typeof prevPb !== 'number' || elapsed < prevPb) {
      setLevelBestMs(state.levelId, state.lang, elapsed);
      isNewPb = true;
      scheduleSave();
    }
  }
  if (state.levelId && state.questions.length > 0 && elapsed > 0) {
    if (!Array.isArray(state.drillHistory[state.levelId])) state.drillHistory[state.levelId] = [];
    state.drillHistory[state.levelId].unshift({
      ms: Math.round(elapsed),
      lang: state.lang,
      solved: state.drillSolved,
      total: state.questions.length,
      at: Date.now(),
    });
    if (state.drillHistory[state.levelId].length > MAX_DRILL_HISTORY) {
      state.drillHistory[state.levelId].length = MAX_DRILL_HISTORY;
    }
    scheduleSave();
  }
  flushCloudPushNow();
  const pb = getLevelBestMs(state.levelId, state.lang);
  $('resBest').textContent = (typeof pb === 'number' && pb >= 0) ? formatTimeHMS(pb) : '-';
  const beatTarget = targetMs > 0 && allSolved && elapsed <= targetMs;
  const mainLine = [reason, isNewPb ? 'New Personal Best!' : ''].filter(Boolean).join(' · ');
  const reasonLines = [];
  if (mainLine) {
    reasonLines.push(`<div class="result-reason-main">${escapeHtml(mainLine)}</div>`);
  }
  if (targetMs > 0) {
    const targetLabel = beatTarget
      ? `Target Time: ${meta.target_time} ✓`
      : `Target Time: ${meta.target_time}`;
    const ctaText = beatTarget
      ? 'Level mastered. You outran the clock. Time to claim the next tier.'
      : 'Continue trying. Keep drilling to beat the clock.';
    reasonLines.push(`<div class="result-reason-target${beatTarget ? ' beat' : ''}">${escapeHtml(targetLabel)}</div>`);
    reasonLines.push(`<div class="result-reason-cta${beatTarget ? ' beat' : ''}">${escapeHtml(ctaText)}</div>`);
  }
  $('resReason').innerHTML = reasonLines.join('');
  const slowestEl = $('resSlowest');
  if (state.drillQLog.length > 0) {
    const slowest = [...state.drillQLog].sort((a, b) => b.ms - a.ms).slice(0, 3);
    slowestEl.innerHTML = `<div class="result-slowest-hdr">Slowest This Run</div>` +
      slowest.map((item) => `<div class="result-slowest-row"><span>${escapeHtml(item.code_id)} ${escapeHtml(item.title)}</span><span>${escapeHtml(formatCompactTime(item.ms))}</span></div>`).join('');
    slowestEl.classList.remove('hidden');
  } else {
    slowestEl.innerHTML = '';
    slowestEl.classList.add('hidden');
  }
  syncHash(false);
}

export function syncSidebarToggleUI() {
  const workspace = $('workspace');
  const isOpen = !workspace.classList.contains('sidebar-collapsed') && state.mode === 'practice';
  $('toggleSidebarBtn').classList.toggle('active', isOpen);
  $('toggleSidebarBtn').setAttribute('aria-expanded', String(isOpen));
  $('mobileListBtn').classList.toggle('active', isOpen);
  $('mobileListBtn').setAttribute('aria-expanded', String(isOpen));
}

export function startPractice(initialIdx = 0) {
  stopDrillWatchers();
  try { window.axiomSetFullscreen(false); } catch (_) {}
  state.mode = 'practice';
  state.showingSolution = false;
  const _pt1 = document.querySelector('.mobile-pane-tab[data-pane="problem"]');
  if (_pt1) _pt1.textContent = 'Problem';
  $('authGateScreen').classList.add('hidden');
  document.querySelector('.topbar').classList.remove('hidden');
  $('levelScreen').classList.add('hidden');
  $('sheetsHubScreen').classList.add('hidden');
  $('sheetsReaderScreen').classList.add('hidden');
  $('bsGlobalBar').classList.add('hidden');
  $('resultScreen').classList.add('hidden');
  $('drillPickerModal').classList.add('hidden');
  const workspace = $('workspace');
  workspace.classList.remove('hidden');
  workspace.classList.remove('drill-mode');
  workspace.classList.add('sidebar-collapsed');
  $('homeAuthBar').classList.add('hidden');
  $('topSheetsBtn').classList.remove('hidden');
  $('startDrillTopBtn').classList.remove('hidden');
  $('backupBtn').classList.remove('hidden');
  $('miniIdeBtn').classList.remove('hidden');
  $('toggleSidebarBtn').classList.remove('hidden');
  syncSidebarToggleUI();
  $('probPrevBtn').classList.remove('hidden');
  $('probNextBtn').classList.remove('hidden');
  $('markCompleteBtn').classList.remove('hidden');
  $('viewSolutionBtn').classList.remove('hidden');
  $('sampleDrawerBtn').classList.remove('hidden');
  $('timerText').classList.add('hidden');
  $('endDrillBtn').classList.add('hidden');
  $('progressText').classList.remove('hidden');
  $('levelsBtn').classList.remove('hidden');
  $('levelTag').textContent = `${state.levelMeta.code} · PRACTICE`;
  $('levelTag').classList.remove('hidden');
  const qInit = state.questions[Math.max(0, Math.min(state.questions.length - 1, initialIdx))];
  if (qInit) {
    state.idx = Math.max(0, Math.min(state.questions.length - 1, initialIdx));
    syncHash(false);
  }
  selectQuestion(initialIdx);
}

export async function startDrill() {
  if (!state.levelMeta || !state.questions.length) return;
  if (!(await isHeavyLangInstalled(state.lang))) {
    await openLangPackModal({ target: 'main', lang: state.lang });
    return;
  }
  try {
    await ensureLangBundleForLevel(state.lang, state.levelId, state.questions);
  } catch (err) {
    $('drillPickerError').textContent = `Could not load ${langDisplayName(state.lang)} bundle: ${err && err.message ? err.message : err}`;
    return;
  }
  closeProfilePopover();
  if (state.isEvaluating) cancelActiveEval();
  stopDrillWatchers();
  state.mode = 'drill';
  state.showingSolution = false;
  const _pt2 = document.querySelector('.mobile-pane-tab[data-pane="problem"]');
  if (_pt2) _pt2.textContent = 'Problem';
  state.drillBuffers = {
    c: state.questions.map((q) => q.starter_code),
    js: state.questions.map((q) => q.js_starter_code || ''),
    cpp: state.questions.map((q) => q.cpp_starter_code || ''),
    java: state.questions.map((q) => q.java_starter_code || ''),
    py: state.questions.map((q) => q.py_starter_code),
  };
  state.drillOrder = state.questions.map((_, i) => i);
  for (let i = state.drillOrder.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [state.drillOrder[i], state.drillOrder[j]] = [state.drillOrder[j], state.drillOrder[i]];
  }
  state.drillPos = 0;
  state.drillSolved = 0;
  state.drillQLog = [];
  state.drillStartMs = Date.now();
  state.drillQStartMs = state.drillStartMs;
  uiState.drillEnteredFs = false;

  try { window.axiomSetFullscreen(true); } catch (_) {}

  $('authGateScreen').classList.add('hidden');
  document.querySelector('.topbar').classList.remove('hidden');
  $('levelScreen').classList.add('hidden');
  $('sheetsHubScreen').classList.add('hidden');
  $('sheetsReaderScreen').classList.add('hidden');
  $('bsGlobalBar').classList.add('hidden');
  $('resultScreen').classList.add('hidden');
  $('miniIdeModal').classList.add('hidden');
  const workspace = $('workspace');
  workspace.classList.remove('hidden');
  workspace.classList.add('drill-mode');
  $('homeAuthBar').classList.add('hidden');
  $('topSheetsBtn').classList.add('hidden');
  $('startDrillTopBtn').classList.add('hidden');
  $('backupBtn').classList.add('hidden');
  $('backupModal').classList.add('hidden');
  $('miniIdeBtn').classList.add('hidden');
  $('toggleSidebarBtn').classList.add('hidden');
  $('probPrevBtn').classList.add('hidden');
  $('probNextBtn').classList.add('hidden');
  $('markCompleteBtn').classList.add('hidden');
  $('viewSolutionBtn').classList.add('hidden');
  $('sampleDrawerBtn').classList.add('hidden');
  $('sampleDrawer').classList.remove('visible');
  $('sampleDrawerBtn').classList.remove('active');
  $('backToQBtn').classList.add('hidden');
  $('levelsBtn').classList.add('hidden');
  $('timerText').classList.remove('hidden');
  $('progressText').classList.remove('hidden');
  $('endDrillBtn').classList.remove('hidden');
  $('levelTag').textContent = `${state.levelMeta.code} · DRILL · ${langShortBadge(state.lang)}`;
  $('levelTag').classList.remove('hidden');
  $('timerText').textContent = '00:00:00';
  $('progressText').textContent = `0 / ${state.questions.length}`;

  let lastTimerStr = '00:00:00';
  state.drillTimerId = setInterval(() => {
    const nextStr = formatTimeHMS(Date.now() - state.drillStartMs);
    if (nextStr !== lastTimerStr) {
      lastTimerStr = nextStr;
      $('timerText').textContent = nextStr;
    }
  }, 500);

  selectQuestion(state.drillOrder[0]);
  syncHash(false);
}

export function initRouter() {
  const workspace = $('workspace');
  const settingsPopover = $('settingsPopover');
  const judgeModal = $('judgeModal');

  window.addEventListener('hashchange', () => {
    const isLocalTest = (location.hostname === 'localhost' || location.hostname === '127.0.0.1') && !new URLSearchParams(location.search).has('auth');
    let enteredGuest = false;
    if (!cloudState.signedIn && !cloudState.guestMode && !isLocalTest) {
      if (/^#\/?l-1(?:\/|$)/i.test(location.hash || '')) {
        setGuestMode(true);
        enteredGuest = true;
        updateCloudPillLocal();
      } else {
        showAuthGate('login');
        return;
      }
    }
    if (state.mode !== 'drill') {
      if (isApplyingRoute) {
        pendingRouteReapply = true;
      } else {
        applyRouteFromHash();
      }
    }
    if (enteredGuest) showGuestWelcomeModal();
  });

  document.addEventListener('fullscreenchange', () => {
    if (state.mode !== 'drill') { uiState.drillEnteredFs = false; return; }
    if (document.fullscreenElement) {
      uiState.drillEnteredFs = true;
      $('fsWarnModal').classList.add('hidden');
    } else if (uiState.drillEnteredFs) {
      $('fsWarnModal').classList.remove('hidden');
    }
  });
  $('fsResumeBtn').onclick = async () => {
    $('fsWarnModal').classList.add('hidden');
    try { await window.axiomSetFullscreen(true); } catch (_) {}
  };
  $('fsEndDrillBtn').onclick = () => {
    $('fsWarnModal').classList.add('hidden');
    uiState.drillEnteredFs = false;
    endDrill('Ended: Exited fullscreen');
  };

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('guestGateModal').classList.contains('hidden')) {
        $('guestGateModal').classList.add('hidden');
        return;
      }
      if (!$('termModal').classList.contains('hidden')) {
        closeTerminal();
        return;
      }
      if (!$('shortcutsModal').classList.contains('hidden')) {
        $('shortcutsModal').classList.add('hidden');
        return;
      }
      if (!$('backupModal').classList.contains('hidden')) {
        uiState.pendingPackSwitch = null;
        $('backupModal').classList.add('hidden');
        return;
      }
      if (!$('drillPickerModal').classList.contains('hidden')) {
        $('drillPickerModal').classList.add('hidden');
        return;
      }
      if (!$('resetConfirmModal').classList.contains('hidden')) {
        $('resetConfirmModal').classList.add('hidden');
        return;
      }
      if (!$('levelResetModal').classList.contains('hidden')) {
        uiState.pendingResetLevel = null;
        $('levelResetModal').classList.add('hidden');
        return;
      }
      if (!judgeModal.classList.contains('hidden')) {
        closeJudgeModal();
        return;
      }
      const bsDrop = $('bsSearchDrop');
      if (bsDrop && !bsDrop.classList.contains('hidden')) {
        bsDrop.classList.add('hidden');
        return;
      }
      const bsReader = $('sheetsReaderScreen');
      if (bsReader && !bsReader.classList.contains('hidden') && !bsReader.classList.contains('bs-sidebar-collapsed')) {
        bsReader.classList.add('bs-sidebar-collapsed');
        if (typeof window.syncBsSidebarUI === 'function') window.syncBsSidebarUI();
        return;
      }
      if (window.innerWidth <= 900 && state.mode === 'practice' && !workspace.classList.contains('sidebar-collapsed')) {
        workspace.classList.add('sidebar-collapsed');
        syncSidebarToggleUI();
        return;
      }
      closeScratchpad();
      settingsPopover.classList.add('hidden');
      return;
    }
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
    const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (!isInput && e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      $('shortcutsModal').classList.toggle('hidden');
      return;
    }
    if (!isInput && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && state.mode === 'practice') {
      if (e.key === 'ArrowLeft') { e.preventDefault(); selectQuestion(state.idx - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); selectQuestion(state.idx + 1); }
    }
  });

  document.addEventListener('click', (e) => {
    if (
      !settingsPopover.classList.contains('hidden') &&
      !settingsPopover.contains(e.target) &&
      !$('settingsBtn').contains(e.target) &&
      !$('miniSettingsBtn').contains(e.target)
    ) {
      settingsPopover.classList.add('hidden');
    }
  });

  $('themeToggle').onclick = () => {
    state.dark = !state.dark;
    document.documentElement.setAttribute('data-theme', state.dark ? 'dark' : 'light');
    const tc = $('themeColorMeta');
    if (tc) tc.content = state.dark ? '#181817' : '#f6f3eb';
    invalidateEditorMeta();
    scheduleSave();
    flushCloudPushNow();
  };
  $('shortcutsBtn').onclick = () => $('shortcutsModal').classList.toggle('hidden');
  $('shortcutsCloseBtn').onclick = () => $('shortcutsModal').classList.add('hidden');
  $('shortcutsModal').onclick = (e) => { if (e.target === $('shortcutsModal')) $('shortcutsModal').classList.add('hidden'); };
  $('backupBtn').onclick = () => {
    if (!$('backupModal').classList.contains('hidden')) {
      uiState.pendingPackSwitch = null;
      $('backupModal').classList.add('hidden');
    } else {
      openLangPackModal(null);
    }
  };
  $('backupCloseBtn').onclick = () => { uiState.pendingPackSwitch = null; $('backupModal').classList.add('hidden'); };
  $('backupModal').onclick = (e) => {
    if (e.target === $('backupModal')) {
      uiState.pendingPackSwitch = null;
      $('backupModal').classList.add('hidden');
    }
  };

  $('authTabLogin').onclick = () => setAuthGateMode('login');
  $('authTabRegister').onclick = () => setAuthGateMode('register');
  $('openRecoverBtn').onclick = () => setAuthGateMode('recover');
  $('backToLoginBtn').onclick = () => setAuthGateMode('login');

  $('guestModeBtn').onclick = () => {
    setGuestMode(true);
    updateCloudPillLocal();
    showLevels();
    showGuestWelcomeModal();
  };
  $('guestSignUpTopBtn').onclick = () => showAuthGate('register');
  $('guestSignInTopBtn').onclick = () => showAuthGate('login');
  $('guestGateCancelBtn').onclick = () => {
    $('guestGateModal').classList.add('hidden');
    maybeShowMobileHint();
  };
  $('guestGateModal').onclick = (e) => {
    if (e.target === $('guestGateModal')) {
      $('guestGateModal').classList.add('hidden');
      maybeShowMobileHint();
    }
  };
  $('guestGateSignUpBtn').onclick = () => {
    $('guestGateModal').classList.add('hidden');
    showAuthGate('register');
  };
  $('guestGateSignInBtn').onclick = () => {
    $('guestGateModal').classList.add('hidden');
    showAuthGate('login');
  };

  $('regUsername').oninput = () => {
    const val = $('regUsername').value.trim();
    const hint = $('regUsernameHint');
    if (!val) {
      hint.textContent = 'Letters and numbers only (no spaces, underscores, or symbols).';
      hint.className = 'auth-hint';
    } else if (USERNAME_CLIENT_RE.test(val)) {
      hint.textContent = 'Looks good!';
      hint.className = 'auth-hint ok';
    } else {
      hint.textContent = 'Must be 3-20 letters and numbers only (no spaces, underscores, or symbols).';
      hint.className = 'auth-hint bad';
    }
  };

  $('authLoginForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('loginSubmitBtn');
    const errEl = $('gateError');
    errEl.textContent = '';
    const u = $('loginUsername').value.trim();
    const p = $('loginPassword').value;
    if (!u || !p) { errEl.textContent = 'Enter both username and password.'; return; }
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    try {
      await window.axiomCloudLogin(u, p);
      $('loginPassword').value = '';
      await enterAfterAuth(false);
    } catch (err) {
      errEl.textContent = err && err.message ? err.message : 'Sign in failed.';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign In';
    }
  };

  $('authRegisterForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('regSubmitBtn');
    const errEl = $('gateError');
    errEl.textContent = '';
    const u = $('regUsername').value.trim();
    const p = $('regPassword').value;
    const p2 = $('regPassword2').value;
    if (!USERNAME_CLIENT_RE.test(u)) {
      errEl.textContent = 'Username must be 3 to 20 letters and numbers only (no spaces, underscores, or symbols).';
      return;
    }
    if (p.length < 6) { errEl.textContent = 'Password must be at least 6 characters.'; return; }
    if (p !== p2) { errEl.textContent = 'Passwords do not match.'; return; }
    btn.disabled = true;
    btn.textContent = 'Creating...';
    try {
      const data = await window.axiomCloudRegister(u, p);
      $('regPassword').value = '';
      $('regPassword2').value = '';
      $('recoveryCodeDisplay').textContent = data.recoveryCode || '';
      cloudState.recoveryIsNewUser = true;
      setAuthGateMode('recoveryShow');
    } catch (err) {
      errEl.textContent = err && err.message ? err.message : 'Could not create account.';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create Account';
    }
  };

  $('authRecoverForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('recSubmitBtn');
    const errEl = $('gateError');
    errEl.textContent = '';
    const u = $('recUsername').value.trim();
    const code = $('recCode').value.trim();
    const np = $('recNewPassword').value;
    if (!u || !code || np.length < 6) {
      errEl.textContent = 'Fill in username, recovery code, and a 6+ char password.';
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Resetting...';
    try {
      const data = await window.axiomCloudRecover(u, code, np);
      $('recCode').value = '';
      $('recNewPassword').value = '';
      $('recoveryCodeDisplay').textContent = data.recoveryCode || '';
      cloudState.recoveryIsNewUser = false;
      setAuthGateMode('recoveryShow');
    } catch (err) {
      errEl.textContent = err && err.message ? err.message : 'Recovery failed.';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Reset Password';
    }
  };

  $('copyRecoveryBtn').onclick = async () => {
    const code = $('recoveryCodeDisplay').textContent.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      $('copyRecoveryBtn').textContent = 'Copied!';
      setTimeout(() => { $('copyRecoveryBtn').textContent = 'Copy recovery code'; }, 1800);
    } catch (_) {}
  };

  $('continueAfterRecoveryBtn').onclick = async () => {
    await enterAfterAuth(cloudState.recoveryIsNewUser);
  };

  $('cloudSyncNowBtn').onclick = () => { syncCloudNow(); };
  $('cloudSignOutBtn').onclick = async () => {
    closeProfilePopover();
    if (cloudState.pushTimer) { clearTimeout(cloudState.pushTimer); cloudState.pushTimer = null; }
    setCloudDirty(false);
    cloudState.signedIn = false;
    await window.axiomCloudSignOut();
    resetInMemoryProgress();
    if (typeof window.axiomClearLocalState === 'function') window.axiomClearLocalState();
    showAuthGate('login');
  };

  window.addEventListener('disce-auth-expired', () => {
    if (!cloudState.signedIn) return;
    if (cloudState.pushTimer) { clearTimeout(cloudState.pushTimer); cloudState.pushTimer = null; }
    setCloudDirty(false);
    cloudState.signedIn = false;
    resetInMemoryProgress();
    if (typeof window.axiomClearLocalState === 'function') window.axiomClearLocalState();
    showAuthGate('login', 'Session expired. Please sign in again.');
  });

  $('levelsBtn').onclick = showLevels;
  $('resultLevelsBtn').onclick = showLevels;
  $('startDrillTopBtn').onclick = openDrillPicker;
  $('homeDrillBtn').onclick = openDrillPicker;
  $('drillPickerCloseBtn').onclick = () => $('drillPickerModal').classList.add('hidden');
  $('drillPickerModal').onclick = (e) => { if (e.target === $('drillPickerModal')) $('drillPickerModal').classList.add('hidden'); };
  $('endDrillBtn').onclick = () => endDrill('Ended by user');
  $('resultPracticeBtn').onclick = () => startPractice(firstUnsolvedIdx(state.levelId, state.questions.length));
  $('resultRetryBtn').onclick = startDrill;
  $('levelResetCancelBtn').onclick = () => {
    uiState.pendingResetLevel = null;
    $('levelResetModal').classList.add('hidden');
  };
  $('levelResetModal').onclick = (e) => {
    if (e.target === $('levelResetModal')) {
      uiState.pendingResetLevel = null;
      $('levelResetModal').classList.add('hidden');
    }
  };
  $('levelResetConfirmBtn').onclick = confirmLevelReset;
}
