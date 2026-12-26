// Guest mode, local persistence debouncing, dirty tracking, and cloud sync.

import {
  $,
  state,
  starterCache,
  DEFAULT_MINI_BUFFERS,
  ALL_BS_LANGS,
  MAX_DRILL_HISTORY,
  isSafeKey,
  isPlainObj,
  ensureLevelState,
  ensureLangBundleForLevel,
  getStarterFor,
  getActiveBuffer,
  sanitizeSettings,
  sanitizeSelectedLangs,
  sanitizeObjectMap,
  sanitizeReadSheets,
  sanitizeDrillHistory,
  buildSavePayload,
  buildCloudPayload,
  migrateTimeMaps,
} from './state.js';
import { invalidateEditorMeta, updateEditorView } from './editor.js';
import { updateLangUI, applyIdeSettings, renderSidebar } from './workspace.js';
import { renderLevels } from './router.js';

export const CLOUD_DIRTY_KEY = 'disce_cloud_dirty';
export const GUEST_MODE_KEY = 'disce_guest_mode';
export const RESUME_PULL_THROTTLE_MS = 10000;

export const cloudState = {
  signedIn: false,
  guestMode: false,
  syncing: false,
  dirty: false,
  localEditRev: 0,
  username: '',
  lastSyncMs: 0,
  baseUpdatedAt: null,
  lastResumePullMs: 0,
  pushTimer: null,
  syncBadgeTimer: null,
  recoveryIsNewUser: false,
};

let saveTimer = null;

export function setGuestMode(active) {
  cloudState.guestMode = Boolean(active);
  try {
    if (cloudState.guestMode) sessionStorage.setItem(GUEST_MODE_KEY, '1');
    else sessionStorage.removeItem(GUEST_MODE_KEY);
  } catch (_) {}
  if (cloudState.guestMode && typeof window.axiomGuestPing === 'function') window.axiomGuestPing();
}

export function showGuestWelcomeModal(
  customTitle = 'GUEST MODE',
  customSub = 'You have full access in Guest Mode, with progress saved locally on this device. Sign-up is only to count users so we can scale servers and plan expenses, never to collect or sell data — plus it gives you cross-device sync and a profile overview.'
) {
  const titleEl = $('guestGateTitle');
  const subEl = $('guestGateSub');
  if (titleEl) titleEl.textContent = customTitle;
  if (subEl) subEl.textContent = customSub;
  $('guestGateModal').classList.remove('hidden');
}

export function formatSyncTime(ms) {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch (_) {
    return '';
  }
}

export function updateCloudPillLocal(statusOverride = null) {
  const userPill = $('cloudUserPill');
  const guestPill = $('guestUserPill');
  const nameEl = $('cloudUserName');
  const syncBtn = $('cloudSyncNowBtn');
  const signOutBtn = $('cloudSignOutBtn');
  if (!userPill) return;
  if (!cloudState.signedIn) {
    userPill.classList.add('hidden');
    if (guestPill) guestPill.classList.toggle('hidden', !cloudState.guestMode);
    return;
  }
  if (guestPill) guestPill.classList.add('hidden');
  const displayName = cloudState.username || 'user';
  const syncNote = statusOverride || (cloudState.lastSyncMs ? `Synced ${formatSyncTime(cloudState.lastSyncMs)}` : 'Sync progress');
  userPill.classList.remove('hidden');
  nameEl.textContent = displayName;
  syncBtn.title = syncNote;
  syncBtn.disabled = cloudState.syncing;
  syncBtn.classList.toggle('syncing', cloudState.syncing);
  signOutBtn.disabled = cloudState.syncing;
  userPill.title = `${displayName} · ${syncNote}`;
}

export function setSyncBadge(mode, titleText) {
  const syncBtn = $('cloudSyncNowBtn');
  if (!syncBtn) return;
  if (cloudState.syncBadgeTimer) {
    clearTimeout(cloudState.syncBadgeTimer);
    cloudState.syncBadgeTimer = null;
  }
  if (mode === 'syncing') {
    syncBtn.dataset.syncState = 'syncing';
    syncBtn.classList.add('syncing');
    if (titleText) syncBtn.title = titleText;
  } else if (mode === 'saved') {
    syncBtn.dataset.syncState = 'saved';
    syncBtn.classList.remove('syncing');
    syncBtn.title = titleText || 'Saved';
    cloudState.syncBadgeTimer = setTimeout(() => {
      cloudState.syncBadgeTimer = null;
      if (syncBtn.dataset.syncState === 'saved') delete syncBtn.dataset.syncState;
    }, 1600);
  } else if (mode === 'offline') {
    syncBtn.dataset.syncState = 'offline';
    syncBtn.classList.remove('syncing');
    syncBtn.title = titleText || 'Offline - will retry';
  } else {
    delete syncBtn.dataset.syncState;
    syncBtn.classList.remove('syncing');
  }
}

export function isCloudDirty() {
  try { return localStorage.getItem(CLOUD_DIRTY_KEY) === '1'; } catch (_) { return false; }
}

export function setCloudDirty(val) {
  try {
    if (val) localStorage.setItem(CLOUD_DIRTY_KEY, '1');
    else localStorage.removeItem(CLOUD_DIRTY_KEY);
  } catch (_) {}
}

export function scheduleLocalSaveOnly() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const res = await window.axiomSaveState(buildSavePayload());
      $('storageWarn').classList.toggle('hidden', !res || res.ok !== false);
    } catch (_) {}
  }, 250);
}

export function flushCloudPushNow(opts = {}) {
  if (cloudState.pushTimer) {
    clearTimeout(cloudState.pushTimer);
    cloudState.pushTimer = null;
  }
  if (!cloudState.signedIn || typeof window.axiomCloudPush !== 'function') return;
  setCloudDirty(true);
  if (opts && opts.keepalive) {
    // Never send an unversioned keepalive blind-overwrite when base version is unknown.
    if (typeof cloudState.baseUpdatedAt !== 'number' || cloudState.syncing) return;
    const sentRev = cloudState.localEditRev;
    try {
      const p = window.axiomCloudPush(buildCloudPayload(), {
        keepalive: true,
        expectedUpdatedAt: cloudState.baseUpdatedAt,
      });
      if (p && typeof p.then === 'function') {
        p.then((r) => {
          if (r && r.ok !== false && r.lastSyncMs) {
            cloudState.baseUpdatedAt = r.lastSyncMs;
            cloudState.lastSyncMs = r.lastSyncMs;
            if (cloudState.localEditRev === sentRev && !cloudState.dirty) setCloudDirty(false);
          }
        }).catch(() => {});
      }
    } catch (_) {}
    return;
  }
  if (cloudState.syncing) {
    cloudState.dirty = true;
    return;
  }
  pushCloudNow();
}

export function scheduleSave() {
  cloudState.localEditRev++;
  scheduleLocalSaveOnly();
  if (!cloudState.signedIn) return;
  setCloudDirty(true);
  if (typeof window.axiomCloudPush === 'function') {
    if (cloudState.syncing) cloudState.dirty = true;
    if (cloudState.pushTimer) clearTimeout(cloudState.pushTimer);
    cloudState.pushTimer = setTimeout(() => {
      cloudState.pushTimer = null;
      flushCloudPushNow();
    }, 5000);
  }
}

export function saveSettingsNow() {
  scheduleSave();
  if (cloudState.signedIn) flushCloudPushNow();
}

export function flushLocalSaveNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    const payload = buildSavePayload();
    localStorage.setItem('disce_state_v1', payload);
    $('storageWarn').classList.add('hidden');
  } catch (_) {
    $('storageWarn').classList.remove('hidden');
  }
}

export function mergeCloudState(remote) {
  if (!isPlainObj(remote)) return;
  if (isPlainObj(remote.solved)) {
    for (const lvlId of Object.keys(remote.solved)) {
      if (!isSafeKey(lvlId)) continue;
      const rArr = remote.solved[lvlId];
      if (!Array.isArray(rArr)) continue;
      const lArr = Array.isArray(state.solved[lvlId]) ? state.solved[lvlId] : [];
      const len = Math.max(lArr.length, rArr.length);
      const merged = new Array(len);
      for (let i = 0; i < len; i++) merged[i] = Boolean(lArr[i] || rArr[i]);
      state.solved[lvlId] = merged;
    }
  }
  if (isPlainObj(remote.bestTimes)) {
    for (const lvlId of Object.keys(remote.bestTimes)) {
      if (!isSafeKey(lvlId)) continue;
      const rv = remote.bestTimes[lvlId];
      const rObj = typeof rv === 'number' ? { c: rv } : (isPlainObj(rv) ? rv : null);
      if (!rObj) continue;
      const lv = state.bestTimes[lvlId];
      if (typeof lv === 'number') state.bestTimes[lvlId] = { c: lv };
      else if (!isPlainObj(lv)) state.bestTimes[lvlId] = {};
      for (const [lang, ms] of Object.entries(rObj)) {
        if (!isSafeKey(lang) || typeof ms !== 'number' || !Number.isFinite(ms)) continue;
        const cur = state.bestTimes[lvlId][lang];
        state.bestTimes[lvlId][lang] = typeof cur === 'number' ? Math.min(cur, ms) : ms;
      }
    }
  }
  if (isPlainObj(remote.qTimes)) {
    for (const cid of Object.keys(remote.qTimes)) {
      if (!isSafeKey(cid)) continue;
      const rv = remote.qTimes[cid];
      const rObj = (isPlainObj(rv) && typeof rv.bestMs === 'number' && !rv.c && !rv.python)
        ? { c: rv }
        : (isPlainObj(rv) ? rv : null);
      if (!rObj) continue;
      const lv = state.qTimes[cid];
      if (isPlainObj(lv) && typeof lv.bestMs === 'number' && !lv.c && !lv.python) {
        state.qTimes[cid] = { c: { bestMs: lv.bestMs, lastMs: lv.lastMs } };
      } else if (!isPlainObj(lv)) {
        state.qTimes[cid] = {};
      }
      for (const [lang, rSub] of Object.entries(rObj)) {
        if (!isSafeKey(lang) || !isPlainObj(rSub) || typeof rSub.bestMs !== 'number' || !Number.isFinite(rSub.bestMs)) continue;
        const lSub = state.qTimes[cid][lang];
        if (isPlainObj(lSub) && typeof lSub.bestMs === 'number') {
          state.qTimes[cid][lang] = {
            bestMs: Math.min(lSub.bestMs, rSub.bestMs),
            lastMs: typeof lSub.lastMs === 'number' ? lSub.lastMs : rSub.lastMs,
          };
        } else {
          state.qTimes[cid][lang] = {
            bestMs: rSub.bestMs,
            lastMs: typeof rSub.lastMs === 'number' ? rSub.lastMs : rSub.bestMs,
          };
        }
      }
    }
  }
  if (isPlainObj(remote.buffers)) {
    const keyToLang = { c: 'c', js: 'js', cpp: 'cpp', java: 'java', py: 'python' };
    for (const lvlId of Object.keys(remote.buffers)) {
      if (!isSafeKey(lvlId)) continue;
      const rBuf = remote.buffers[lvlId];
      if (!isPlainObj(rBuf)) continue;
      if (!isPlainObj(state.buffers[lvlId])) {
        state.buffers[lvlId] = {};
      }
      const lBuf = state.buffers[lvlId];
      const isCurrentLvl = lvlId === state.levelId && state.questions.length > 0;
      const cachedStarters = starterCache[lvlId];
      for (const langKey of Object.keys(keyToLang)) {
        const rArr = rBuf[langKey];
        if (!Array.isArray(rArr)) continue;
        const lArr = Array.isArray(lBuf[langKey]) ? lBuf[langKey].slice() : [];
        const starterArr = cachedStarters && Array.isArray(cachedStarters[langKey]) ? cachedStarters[langKey] : null;
        const len = Math.max(lArr.length, rArr.length);
        for (let i = 0; i < len; i++) {
          const rVal = rArr[i];
          if (typeof rVal !== 'string' || !rVal.trim()) continue;
          const lVal = lArr[i];
          if (typeof lVal !== 'string' || !lVal.trim()) {
            lArr[i] = rVal;
          } else {
            const starter = (starterArr && starterArr[i])
              || (isCurrentLvl && state.questions[i] ? getStarterFor(state.questions[i], keyToLang[langKey]) : null);
            if (starter && lVal === starter) lArr[i] = rVal;
          }
        }
        lBuf[langKey] = lArr;
      }
    }
  }
  if (isPlainObj(remote.readSheets)) {
    const rRead = sanitizeReadSheets(remote.readSheets);
    for (const sid of Object.keys(rRead)) {
      if (!state.readSheets[sid]) state.readSheets[sid] = rRead[sid];
    }
  }
  if (Array.isArray(remote.selectedLangs)) {
    const localIsAll = !Array.isArray(state.selectedLangs) || state.selectedLangs.length === ALL_BS_LANGS.length;
    if (localIsAll) state.selectedLangs = sanitizeSelectedLangs(remote.selectedLangs);
  }
  if (isPlainObj(remote.drillHistory)) {
    const rHist = sanitizeDrillHistory(remote.drillHistory);
    for (const lvlId of Object.keys(rHist)) {
      const lArr = Array.isArray(state.drillHistory[lvlId]) ? state.drillHistory[lvlId] : [];
      const seen = new Set();
      const merged = [];
      for (const e of [...lArr, ...rHist[lvlId]]) {
        const key = `${e.at}|${e.ms}|${e.lang}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(e);
      }
      merged.sort((a, b) => b.at - a.at);
      state.drillHistory[lvlId] = merged.slice(0, MAX_DRILL_HISTORY);
    }
  }
  for (const key of ['miniBufferC', 'miniBufferJs', 'miniBufferCpp', 'miniBufferJava', 'miniBufferPy']) {
    const rVal = remote[key];
    const defVal = DEFAULT_MINI_BUFFERS[key] || '';
    const localVal = state[key] || '';
    const localIsDefault = !localVal.trim() || localVal === defVal;
    const remoteIsDefault = !rVal || !rVal.trim() || rVal === defVal;
    if (typeof rVal === 'string' && !remoteIsDefault && localIsDefault) {
      state[key] = rVal;
    }
  }
  migrateTimeMaps();
}

export async function refreshCloudUI(statusOverride = null) {
  const userPill = $('cloudUserPill');
  if (!userPill || typeof window.axiomCloudStatus !== 'function') return;
  try {
    const st = await window.axiomCloudStatus();
    cloudState.signedIn = Boolean(st && st.signedIn);
    if (!cloudState.signedIn) {
      cloudState.username = '';
      cloudState.lastSyncMs = 0;
      updateCloudPillLocal();
      return;
    }
    cloudState.username = st.username || cloudState.username || 'user';
    if (st.lastSyncMs) cloudState.lastSyncMs = st.lastSyncMs;
    updateCloudPillLocal(statusOverride || (st.offline ? 'Offline (local changes queued)' : null));
  } catch (_) {}
}

export function applyCloudSnapshot(remote) {
  if (!isPlainObj(remote)) return;
  if (typeof remote.dark === 'boolean') {
    state.dark = remote.dark;
    document.documentElement.setAttribute('data-theme', state.dark ? 'dark' : 'light');
    const tc = $('themeColorMeta');
    if (tc) tc.content = state.dark ? '#181817' : '#f6f3eb';
    invalidateEditorMeta();
  }
  if (remote.lang === 'c' || remote.lang === 'js' || remote.lang === 'cpp' || remote.lang === 'java' || remote.lang === 'python') {
    state.lang = remote.lang;
  }
  state.solved = isPlainObj(remote.solved) ? sanitizeObjectMap(remote.solved) : {};
  state.bestTimes = isPlainObj(remote.bestTimes) ? sanitizeObjectMap(remote.bestTimes) : {};
  state.qTimes = isPlainObj(remote.qTimes) ? sanitizeObjectMap(remote.qTimes) : {};
  state.readSheets = isPlainObj(remote.readSheets) ? sanitizeReadSheets(remote.readSheets) : {};
  state.selectedLangs = Array.isArray(remote.selectedLangs) ? sanitizeSelectedLangs(remote.selectedLangs) : [...ALL_BS_LANGS];
  state.drillHistory = isPlainObj(remote.drillHistory) ? sanitizeDrillHistory(remote.drillHistory) : {};
  state.buffers = isPlainObj(remote.buffers) ? sanitizeObjectMap(remote.buffers) : {};
  if (isPlainObj(remote.settings)) {
    sanitizeSettings(remote.settings);
    applyIdeSettings();
  }
  // Scratchpad (miniLang, miniBuffer*) stays 100% local-only.
  migrateTimeMaps();
  updateLangUI();
}

export async function refreshUIAfterCloudSync() {
  const codeInput = $('codeInput');
  if (state.questions.length > 0 && state.levelId) {
    try {
      await ensureLangBundleForLevel(state.lang, state.levelId, state.questions);
    } catch (_) {}
    ensureLevelState(state.levelId, state.questions);
    if (!state.showingSolution && document.activeElement !== codeInput) {
      const nextBuf = getActiveBuffer(state.idx);
      if (codeInput.value !== nextBuf) {
        codeInput.value = nextBuf;
        updateEditorView();
      }
    }
    renderSidebar();
  }
  if (state.mode === 'levels') renderLevels();
  if (typeof window.syncBsLangsUI === 'function') window.syncBsLangsUI();
}

export async function pullCloudRawWithMeta() {
  if (typeof window.axiomCloudPullWithMeta === 'function') {
    return await window.axiomCloudPullWithMeta();
  }
  const data = await window.axiomCloudPull();
  return { data, updatedAt: 0 };
}

export async function pushCloudNow() {
  if (cloudState.syncing || typeof window.axiomCloudPush !== 'function' || !cloudState.signedIn) return;
  if (cloudState.pushTimer) {
    clearTimeout(cloudState.pushTimer);
    cloudState.pushTimer = null;
  }
  cloudState.syncing = true;
  cloudState.dirty = false;
  setSyncBadge('syncing', 'Syncing...');
  updateCloudPillLocal('Syncing...');
  let allOk = false;
  let remainingDirty = false;
  let mergedRemote = false;
  try {
    await window.axiomSaveState(buildSavePayload());

    // Never blind-push if we haven't pulled the server's current updatedAt version yet.
    if (typeof cloudState.baseUpdatedAt !== 'number') {
      const startRev = cloudState.localEditRev;
      const meta = await pullCloudRawWithMeta();
      if (typeof meta.updatedAt === 'number') {
        cloudState.baseUpdatedAt = meta.updatedAt;
        if (meta.updatedAt > 0) cloudState.lastSyncMs = meta.updatedAt;
      }
      if (isPlainObj(meta.data)) {
        mergeCloudState(meta.data);
        mergedRemote = true;
        await window.axiomSaveState(buildSavePayload());
      }
      if (cloudState.localEditRev !== startRev) cloudState.dirty = true;
    }

    let pushCount = 0;
    do {
      const sentRev = cloudState.localEditRev;
      cloudState.dirty = false;
      const r = await window.axiomCloudPush(buildCloudPayload(), {
        expectedUpdatedAt: cloudState.baseUpdatedAt,
      });
      if (r && r.conflict) {
        if (typeof r.updatedAt === 'number') {
          cloudState.baseUpdatedAt = r.updatedAt;
          if (r.updatedAt > 0) cloudState.lastSyncMs = r.updatedAt;
        }
        if (isPlainObj(r.remote)) {
          mergeCloudState(r.remote);
          mergedRemote = true;
          await window.axiomSaveState(buildSavePayload());
        }
        allOk = false;
        remainingDirty = true;
      } else if (r && r.ok !== false) {
        if (r.lastSyncMs) {
          cloudState.lastSyncMs = r.lastSyncMs;
          if (!r.skipped) cloudState.baseUpdatedAt = r.lastSyncMs;
        }
        if (cloudState.localEditRev === sentRev && !cloudState.dirty) {
          setCloudDirty(false);
          allOk = true;
          remainingDirty = false;
        } else {
          remainingDirty = true;
        }
      } else {
        allOk = false;
        remainingDirty = true;
        break;
      }
      pushCount++;
    } while ((cloudState.dirty || remainingDirty) && cloudState.signedIn && pushCount < 4);

    if (mergedRemote) await refreshUIAfterCloudSync();
    cloudState.syncing = false;
    if (allOk && !remainingDirty) {
      setSyncBadge('saved', 'Saved');
      updateCloudPillLocal();
    } else {
      setCloudDirty(true);
      setSyncBadge('offline', 'Offline - will retry');
      updateCloudPillLocal(allOk ? 'More changes queued' : 'Offline (local changes queued)');
    }
  } catch (err) {
    if (mergedRemote) await refreshUIAfterCloudSync();
    setCloudDirty(true);
    cloudState.syncing = false;
    setSyncBadge('offline', 'Offline - will retry');
    updateCloudPillLocal(`Sync failed: ${err && err.message ? err.message : err}`);
  }
}

export async function pullCloudOnBoot() {
  if (cloudState.syncing || typeof window.axiomCloudPull !== 'function' || !cloudState.signedIn) return;
  const hadDirty = isCloudDirty();
  const startRev = cloudState.localEditRev;
  cloudState.syncing = true;
  cloudState.dirty = false;
  setSyncBadge('syncing', 'Syncing...');
  updateCloudPillLocal('Syncing...');
  let needPush = hadDirty;
  try {
    const meta = await pullCloudRawWithMeta();
    const remoteUpdatedAt = typeof meta.updatedAt === 'number' ? meta.updatedAt : 0;
    const versionChanged = cloudState.baseUpdatedAt === null || remoteUpdatedAt !== cloudState.baseUpdatedAt;
    if (typeof meta.updatedAt === 'number') {
      cloudState.baseUpdatedAt = meta.updatedAt;
      if (meta.updatedAt > 0) cloudState.lastSyncMs = meta.updatedAt;
    }
    const editedDuringPull = cloudState.localEditRev !== startRev || cloudState.dirty;
    if (isPlainObj(meta.data) && (hadDirty || editedDuringPull || versionChanged)) {
      if (hadDirty || editedDuringPull) {
        mergeCloudState(meta.data);
        needPush = true;
      } else {
        applyCloudSnapshot(meta.data);
      }
      await window.axiomSaveState(buildSavePayload());
      await refreshUIAfterCloudSync();
    } else if (editedDuringPull) {
      needPush = true;
    }
    cloudState.syncing = false;
    if (needPush) {
      await pushCloudNow();
    } else {
      setSyncBadge('saved', 'Saved');
      updateCloudPillLocal();
    }
  } catch (err) {
    cloudState.syncing = false;
    setSyncBadge('offline', 'Offline - will retry');
    updateCloudPillLocal(`Sync failed: ${err && err.message ? err.message : err}`);
  }
}

export async function syncCloudNow() {
  if (cloudState.syncing) return;
  cloudState.lastResumePullMs = Date.now();
  await pullCloudOnBoot();
}

export function initCloudSync() {
  window.__disceInDrill = () => state.mode === 'drill';
  window.__disceFlushSave = () => {
    flushLocalSaveNow();
    if (cloudState.pushTimer || (cloudState.signedIn && isCloudDirty())) {
      flushCloudPushNow({ keepalive: true });
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushLocalSaveNow();
      if (cloudState.pushTimer || (cloudState.signedIn && isCloudDirty())) {
        flushCloudPushNow({ keepalive: true });
      }
    } else if (document.visibilityState === 'visible') {
      if (
        cloudState.signedIn &&
        !cloudState.syncing &&
        state.mode !== 'drill' &&
        Date.now() - cloudState.lastResumePullMs > RESUME_PULL_THROTTLE_MS
      ) {
        cloudState.lastResumePullMs = Date.now();
        pullCloudOnBoot();
      }
    }
  });
  window.addEventListener('online', () => {
    if (cloudState.signedIn && !cloudState.syncing && state.mode !== 'drill') {
      cloudState.lastResumePullMs = Date.now();
      pullCloudOnBoot();
    }
  });
  window.addEventListener('pagehide', () => {
    flushLocalSaveNow();
    if (cloudState.pushTimer || (cloudState.signedIn && isCloudDirty())) {
      flushCloudPushNow({ keepalive: true });
    }
  });
}
