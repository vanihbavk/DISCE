// Profile popover and application boot sequence.

import {
  $,
  LEVELS,
  state,
  MAX_DRILL_HISTORY,
  CORE_SHEETS_TOTAL,
  OPT_SHEETS_TOTAL,
  isPlainObj,
  langShortBadge,
  getLevelBestMs,
  loadSavedState,
  formatCompactTime,
} from './state.js';
import { escapeHtml } from './markdown.js';
import {
  cloudState,
  GUEST_MODE_KEY,
  setGuestMode,
  showGuestWelcomeModal,
  updateCloudPillLocal,
  refreshCloudUI,
  pullCloudOnBoot,
} from './cloud-sync.js';
import { applyRouteFromHash, showAuthGate } from './router.js';
import { applyIdeSettings } from './workspace.js';

let profileSelectedLevel = null;
let profilePinned = false;
let profileOpenTimer = null;
let profileCloseTimer = null;

function setProfileExpanded(open) {
  const cloudUserNameBtn = $('cloudUserName');
  if (cloudUserNameBtn) cloudUserNameBtn.setAttribute('aria-expanded', String(open));
}

export function closeProfilePopover() {
  if (profileOpenTimer) { clearTimeout(profileOpenTimer); profileOpenTimer = null; }
  if (profileCloseTimer) { clearTimeout(profileCloseTimer); profileCloseTimer = null; }
  profilePinned = false;
  const profilePopover = $('profilePopover');
  if (profilePopover) profilePopover.classList.add('hidden');
  setProfileExpanded(false);
}

export function getBestAcrossLangs(lvlId) {
  const raw = state.bestTimes[lvlId];
  if (typeof raw === 'number' && Number.isFinite(raw)) return { ms: raw, lang: 'c' };
  if (!isPlainObj(raw)) return null;
  let best = null;
  for (const [lang, ms] of Object.entries(raw)) {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
      if (!best || ms < best.ms) best = { ms, lang };
    }
  }
  return best;
}

function formatShortDate(ms) {
  try {
    return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch (_) {
    return '';
  }
}

function pickDefaultProfileLevel() {
  if (state.levelId && LEVELS.some((l) => l.id === state.levelId)) return state.levelId;
  for (const l of LEVELS) {
    const h = state.drillHistory[l.id];
    if ((Array.isArray(h) && h.length > 0) || getBestAcrossLangs(l.id)) return l.id;
  }
  return LEVELS[0].id;
}

export function renderProfilePopover() {
  const profilePopover = $('profilePopover');
  if (!profilePopover) return;
  if (!profileSelectedLevel || !LEVELS.some((l) => l.id === profileSelectedLevel)) {
    profileSelectedLevel = pickDefaultProfileLevel();
  }
  const dsaTotal = LEVELS.reduce((acc, l) => acc + l.count, 0);
  const dsaSolved = LEVELS.reduce((acc, l) => {
    const arr = state.solved[l.id];
    return acc + (Array.isArray(arr) ? arr.filter(Boolean).length : 0);
  }, 0);
  let coreRead = 0;
  let optRead = 0;
  for (const sid of Object.keys(state.readSheets || {})) {
    if (state.readSheets[sid] === 2) optRead++;
    else if (state.readSheets[sid] === 1) coreRead++;
  }
  const dsaPct = dsaTotal > 0 ? Math.min(100, (dsaSolved / dsaTotal) * 100) : 0;
  const corePct = CORE_SHEETS_TOTAL > 0 ? Math.min(100, (coreRead / CORE_SHEETS_TOTAL) * 100) : 0;
  const optPct = OPT_SHEETS_TOTAL > 0 ? Math.min(100, (optRead / OPT_SHEETS_TOTAL) * 100) : 0;

  const lvl = LEVELS.find((l) => l.id === profileSelectedLevel) || LEVELS[0];
  const best = getBestAcrossLangs(lvl.id);
  const targetMs = (lvl.target_minutes || 0) * 60000;
  const beatTarget = Boolean(best && targetMs > 0 && best.ms <= targetMs);
  const hist = Array.isArray(state.drillHistory[lvl.id]) ? state.drillHistory[lvl.id] : [];
  const avgMs = hist.length > 0 ? Math.round(hist.reduce((s, r) => s + r.ms, 0) / hist.length) : null;

  const displayName = cloudState.signedIn ? (cloudState.username || 'user') : 'Guest';
  const tagText = cloudState.signedIn ? 'Synced' : 'Local';

  const tabsHtml = LEVELS.map((l) => {
    const hasData = (Array.isArray(state.drillHistory[l.id]) && state.drillHistory[l.id].length > 0) || Boolean(getBestAcrossLangs(l.id));
    return `<button type="button" class="prof-lvl-tab${l.id === lvl.id ? ' active' : ''}${hasData ? ' has-data' : ''}" data-prof-lvl="${l.id}">${escapeHtml(l.code)}</button>`;
  }).join('');

  const listHtml = hist.length > 0
    ? hist.map((r) => {
        const langBest = getLevelBestMs(lvl.id, r.lang);
        const isPb = r.solved === r.total && typeof langBest === 'number' && r.ms <= langBest;
        return `<div class="prof-drill-row">` +
          `<span class="prof-drill-date">${escapeHtml(formatShortDate(r.at))}</span>` +
          `<span class="prof-drill-lang">${escapeHtml(langShortBadge(r.lang))}</span>` +
          `<span class="prof-drill-score">${r.solved}/${r.total}</span>` +
          `<span class="prof-drill-time">${isPb ? '<span class="prof-pb-tag">PB</span>' : ''}${escapeHtml(formatCompactTime(r.ms))}</span>` +
        `</div>`;
      }).join('')
    : `<div class="prof-drill-empty">No drills yet for ${escapeHtml(lvl.code)}.</div>`;

  profilePopover.innerHTML =
    `<div class="prof-head">` +
      `<span class="prof-head-name">${escapeHtml(displayName)}</span>` +
      `<span class="prof-head-tag">${tagText}</span>` +
    `</div>` +
    `<div class="prof-bars">` +
      `<div class="prof-bar-row">` +
        `<div class="prof-bar-head"><span class="prof-bar-lbl">DSA Problems</span><span class="prof-bar-val">${dsaSolved} / ${dsaTotal}</span></div>` +
        `<div class="prof-bar-track"><div class="prof-bar-fill" style="width:${dsaPct.toFixed(1)}%"></div></div>` +
      `</div>` +
      `<div class="prof-bar-row">` +
        `<div class="prof-bar-head"><span class="prof-bar-lbl">Level -1 Core</span><span class="prof-bar-val">${coreRead} / ${CORE_SHEETS_TOTAL}</span></div>` +
        `<div class="prof-bar-track"><div class="prof-bar-fill" style="width:${corePct.toFixed(1)}%"></div></div>` +
      `</div>` +
      `<div class="prof-bar-row">` +
        `<div class="prof-bar-head"><span class="prof-bar-lbl">Level -1 Optional</span><span class="prof-bar-val">${optRead} / ${OPT_SHEETS_TOTAL}</span></div>` +
        `<div class="prof-bar-track"><div class="prof-bar-fill" style="width:${optPct.toFixed(1)}%"></div></div>` +
      `</div>` +
    `</div>` +
    `<div class="prof-sec-lbl">Drill History (Last ${MAX_DRILL_HISTORY} / level)</div>` +
    `<div class="prof-lvl-tabs">${tabsHtml}</div>` +
    `<div class="prof-drill-stats">` +
      `<div class="prof-stat"><span class="prof-stat-lbl">Personal Best</span><span class="prof-stat-val${beatTarget ? ' beat' : ''}">${best ? `${escapeHtml(formatCompactTime(best.ms))} (${escapeHtml(langShortBadge(best.lang))})${beatTarget ? ' ✓' : ''}` : '—'}</span></div>` +
      `<div class="prof-stat"><span class="prof-stat-lbl">Avg Time</span><span class="prof-stat-val">${avgMs !== null ? `${escapeHtml(formatCompactTime(avgMs))} (${hist.length})` : '—'}</span></div>` +
    `</div>` +
    `<div class="prof-drill-list">${listHtml}</div>`;

  profilePopover.querySelectorAll('.prof-lvl-tab').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      profileSelectedLevel = btn.dataset.profLvl;
      renderProfilePopover();
    };
  });
}

export function openProfilePopover(pin = false) {
  const profilePopover = $('profilePopover');
  if (!profilePopover || !cloudState.signedIn) return;
  if (profileOpenTimer) { clearTimeout(profileOpenTimer); profileOpenTimer = null; }
  if (profileCloseTimer) { clearTimeout(profileCloseTimer); profileCloseTimer = null; }
  if (pin) profilePinned = true;
  renderProfilePopover();
  profilePopover.classList.remove('hidden');
  setProfileExpanded(true);
}

function scheduleProfileOpen() {
  const profilePopover = $('profilePopover');
  if (!cloudState.signedIn) return;
  if (profileCloseTimer) { clearTimeout(profileCloseTimer); profileCloseTimer = null; }
  if (profilePopover && !profilePopover.classList.contains('hidden')) return;
  if (profileOpenTimer) clearTimeout(profileOpenTimer);
  profileOpenTimer = setTimeout(() => {
    profileOpenTimer = null;
    openProfilePopover(false);
  }, 320);
}

function scheduleProfileClose() {
  if (profileOpenTimer) { clearTimeout(profileOpenTimer); profileOpenTimer = null; }
  if (profilePinned) return;
  if (profileCloseTimer) clearTimeout(profileCloseTimer);
  profileCloseTimer = setTimeout(() => {
    profileCloseTimer = null;
    closeProfilePopover();
  }, 200);
}

export function initProfile() {
  const profilePopover = $('profilePopover');
  const cloudUserNameBtn = $('cloudUserName');

  if (cloudUserNameBtn) {
    cloudUserNameBtn.addEventListener('mouseenter', scheduleProfileOpen);
    cloudUserNameBtn.addEventListener('mouseleave', scheduleProfileClose);
    cloudUserNameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = profilePopover && !profilePopover.classList.contains('hidden');
      if (isOpen && profilePinned) closeProfilePopover();
      else openProfilePopover(true);
    });
  }

  if (profilePopover) {
    profilePopover.addEventListener('mouseenter', () => {
      if (profileCloseTimer) { clearTimeout(profileCloseTimer); profileCloseTimer = null; }
    });
    profilePopover.addEventListener('mouseleave', scheduleProfileClose);
    profilePopover.addEventListener('click', (e) => e.stopPropagation());
  }

  document.addEventListener('click', (e) => {
    if (!profilePopover || profilePopover.classList.contains('hidden')) return;
    if (!e.target.closest('#homeAuthBar')) closeProfilePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && profilePopover && !profilePopover.classList.contains('hidden')) {
      closeProfilePopover();
    }
  });
}

export async function bootApp() {
  await loadSavedState();
  applyIdeSettings();
  let st = null;
  if (typeof window.axiomCloudStatus === 'function') {
    try {
      st = await window.axiomCloudStatus();
      cloudState.signedIn = Boolean(st && st.signedIn);
    } catch (_) {}
  }
  const scheduleWarmup = () => {
    if (typeof window.axiomWarmupInstalledRuntimes !== 'function') return;
    const run = () => {
      try { window.axiomWarmupInstalledRuntimes(state.lang); } catch (_) {}
    };
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(run, { timeout: 2500 });
    } else {
      setTimeout(run, 1200);
    }
  };

  // Local dev bypass: skip sign-in strictly on localhost/127.0.0.1 (unless ?auth=1 is passed).
  const isLocalTest = (location.hostname === 'localhost' || location.hostname === '127.0.0.1') && !new URLSearchParams(location.search).has('auth');
  if (!cloudState.signedIn && isLocalTest) {
    cloudState.signedIn = false;
    setGuestMode(false);
    await applyRouteFromHash();
    await refreshCloudUI();
    scheduleWarmup();
    return;
  }

  // Unauthenticated visitor: allow Guest Mode (Practice & Level -1 free) if resumed or opening a Level -1 link; otherwise show auth gate with Guest Mode button.
  if (!cloudState.signedIn) {
    if (typeof window.axiomGuestPing === 'function') window.axiomGuestPing();
    let resumeGuest = false;
    try { resumeGuest = sessionStorage.getItem(GUEST_MODE_KEY) === '1'; } catch (_) {}
    const isLevelMinus1Hash = /^#\/?l-1(?:\/|$)/i.test(location.hash || '');
    if (resumeGuest || isLevelMinus1Hash) {
      setGuestMode(true);
      await applyRouteFromHash();
      updateCloudPillLocal();
      showGuestWelcomeModal();
      scheduleWarmup();
      return;
    }
    showAuthGate('login');
    scheduleWarmup();
    return;
  }

  setGuestMode(false);
  await applyRouteFromHash();
  await refreshCloudUI();
  pullCloudOnBoot();
  scheduleWarmup();
}
