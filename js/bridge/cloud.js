import { API_TIMEOUT_MS, GUEST_ID_KEY, SESSION_KEY } from './constants.js';
import { readJsonStorage, writeJsonStorage } from './storage.js';

function readSessionAuth() {
  const parsed = readJsonStorage(SESSION_KEY);
  if (!parsed || !parsed.token || !parsed.username) return null;
  return parsed;
}

function writeSessionAuth(obj) {
  writeJsonStorage(SESSION_KEY, obj || null);
}

function clearExpiredSession(sentToken) {
  const cur = readSessionAuth();
  if (!cur || cur.token === sentToken) {
    writeSessionAuth(null);
    try { window.dispatchEvent(new CustomEvent('disce-auth-expired')); } catch (_) {}
  }
}

async function apiFetch(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let sentToken = null;
  if (opts.auth) {
    const sess = readSessionAuth();
    if (!sess) throw new Error('Not signed in');
    sentToken = sess.token;
    headers.Authorization = `Bearer ${sentToken}`;
  }
  if (opts.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = ctrl
    ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, opts.timeoutMs || API_TIMEOUT_MS)
    : null;
  let res;
  try {
    res = await fetch(path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
      cache: 'no-store',
      keepalive: Boolean(opts.keepalive),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('Request timed out');
    }
    throw err;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (res.status === 401 && opts.auth) {
    clearExpiredSession(sentToken);
    throw new Error((data && data.error) || 'Session expired');
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data || {};
}

async function gzipToBase64(text) {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('Cloud sync requires CompressionStream (gzip) support in this browser.');
  }
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function base64ToUngzip(b64) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Cloud sync requires DecompressionStream (gzip) support in this browser.');
  }
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

let lastPushedJson = null;
let pushQueue = Promise.resolve();

export async function axiomCloudStatus() {
  const sess = readSessionAuth();
  if (!sess) {
    return { configured: true, signedIn: false, username: '', lastSyncMs: 0 };
  }
  try {
    const data = await apiFetch('/api/auth/me', { auth: true });
    const cur = readSessionAuth();
    if (!cur) {
      return { configured: true, signedIn: false, username: '', lastSyncMs: 0 };
    }
    if (cur.token !== sess.token) {
      return {
        configured: true,
        signedIn: true,
        username: cur.username,
        lastSyncMs: cur.lastSyncMs || 0,
      };
    }
    const updated = {
      token: sess.token,
      username: (data.user && data.user.username) || sess.username,
      lastSyncMs: data.lastSyncMs || sess.lastSyncMs || 0,
    };
    writeSessionAuth(updated);
    return {
      configured: true,
      signedIn: true,
      username: updated.username,
      lastSyncMs: updated.lastSyncMs,
    };
  } catch (_) {
    // Only sign out on explicit 401 (handled by apiFetch). If offline, keep cached session.
    const stillThere = readSessionAuth();
    if (!stillThere) {
      return { configured: true, signedIn: false, username: '', lastSyncMs: 0 };
    }
    return {
      configured: true,
      signedIn: true,
      username: stillThere.username,
      lastSyncMs: stillThere.lastSyncMs || 0,
      offline: true,
    };
  }
}

export async function axiomCloudRegister(username, password) {
  const data = await apiFetch('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  });
  lastPushedJson = null;
  writeSessionAuth({
    token: data.token,
    username: data.user.username,
    lastSyncMs: data.lastSyncMs || Date.now(),
  });
  return data;
}

export async function axiomCloudLogin(username, password) {
  const data = await apiFetch('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  });
  lastPushedJson = null;
  writeSessionAuth({
    token: data.token,
    username: data.user.username,
    lastSyncMs: data.lastSyncMs || 0,
  });
  return data;
}

export async function axiomCloudRecover(username, recoveryCode, newPassword) {
  const data = await apiFetch('/api/auth/recover', {
    method: 'POST',
    body: JSON.stringify({ username, recoveryCode, newPassword }),
  });
  lastPushedJson = null;
  writeSessionAuth({
    token: data.token,
    username: data.user.username,
    lastSyncMs: data.lastSyncMs || 0,
  });
  return data;
}

export async function axiomCloudSignOut() {
  const sess = readSessionAuth();
  lastPushedJson = null;
  writeSessionAuth(null);
  if (sess && sess.token) {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${sess.token}` },
        cache: 'no-store',
        keepalive: true,
      });
    } catch (_) {}
  }
  return { ok: true };
}

export async function axiomCloudPullWithMeta() {
  const sess = readSessionAuth();
  if (!sess) return { data: null, updatedAt: 0 };
  const data = await apiFetch('/api/progress', { auth: true });
  const updatedAt = Number(data.updatedAt || 0);
  const cur = readSessionAuth();
  if (!cur || cur.token !== sess.token) {
    return { data: null, updatedAt: 0 };
  }
  if (updatedAt) {
    cur.lastSyncMs = updatedAt;
    writeSessionAuth(cur);
  }
  if (!data.gz) return { data: null, updatedAt };
  try {
    const jsonText = await base64ToUngzip(data.gz);
    const curAfter = readSessionAuth();
    if (!curAfter || curAfter.token !== sess.token) {
      return { data: null, updatedAt: 0 };
    }
    lastPushedJson = jsonText;
    return { data: JSON.parse(jsonText), updatedAt };
  } catch (_) {
    return { data: null, updatedAt };
  }
}

export async function axiomCloudPull() {
  const res = await axiomCloudPullWithMeta();
  return res.data;
}

export function axiomCloudResetCache() {
  lastPushedJson = null;
}

async function doCloudPush(jsonStr, opts = {}) {
  const sess = readSessionAuth();
  if (!sess) return { ok: false, error: 'Not signed in' };
  const hasExpected = opts && typeof opts.expectedUpdatedAt === 'number' && Number.isFinite(opts.expectedUpdatedAt);
  if (!opts.force && jsonStr === lastPushedJson) {
    return { ok: true, lastSyncMs: sess.lastSyncMs || Date.now(), skipped: true };
  }
  const gz = await gzipToBase64(jsonStr);
  const payload = hasExpected
    ? { gz, expectedUpdatedAt: Math.trunc(opts.expectedUpdatedAt) }
    : { gz };
  const bodyStr = JSON.stringify(payload);
  const useKeepalive = Boolean(opts && opts.keepalive) && bodyStr.length <= 60000;
  try {
    const data = await apiFetch('/api/progress', {
      method: 'PUT',
      auth: true,
      body: bodyStr,
      keepalive: useKeepalive,
    });
    const cur = readSessionAuth();
    if (cur && cur.token === sess.token) {
      lastPushedJson = jsonStr;
      cur.lastSyncMs = data.lastSyncMs || Date.now();
      writeSessionAuth(cur);
      return { ok: true, lastSyncMs: cur.lastSyncMs };
    }
    return { ok: false, error: 'Session changed during upload' };
  } catch (err) {
    if (err && err.status === 409) {
      const d = err.data || {};
      const updatedAt = Number(d.updatedAt || 0);
      let remote = null;
      let remoteText = null;
      if (typeof d.gz === 'string' && d.gz) {
        try {
          remoteText = await base64ToUngzip(d.gz);
          remote = JSON.parse(remoteText);
        } catch (_) {
          remoteText = null;
        }
      }
      const cur = readSessionAuth();
      if (cur && cur.token === sess.token) {
        lastPushedJson = remoteText;
        if (updatedAt) {
          cur.lastSyncMs = updatedAt;
          writeSessionAuth(cur);
        }
      }
      return { ok: false, conflict: true, remote, updatedAt };
    }
    throw err;
  }
}

export function axiomCloudPush(jsonStr, opts = {}) {
  const run = () => doCloudPush(jsonStr, opts);
  const next = pushQueue.then(run, run);
  pushQueue = next.catch(() => {});
  return next;
}

let guestPinged = false;

function getOrCreateGuestId() {
  try {
    const existing = localStorage.getItem(GUEST_ID_KEY) || '';
    if (/^[0-9a-f]{16,64}$/i.test(existing)) return existing.toLowerCase();
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(GUEST_ID_KEY, id);
    return id;
  } catch (_) {
    return '';
  }
}

export function axiomGuestPing() {
  if (guestPinged) return;
  const isLocal =
    (location.hostname === 'localhost' || location.hostname === '127.0.0.1') &&
    !new URLSearchParams(location.search).has('auth');
  if (isLocal) return;
  const guestId = getOrCreateGuestId();
  if (!guestId) return;
  guestPinged = true;
  fetch('/api/guest/ping', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guestId }),
    cache: 'no-store',
    keepalive: true,
  }).catch(() => {});
}
