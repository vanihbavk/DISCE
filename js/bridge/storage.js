import { FRESH_FLAG_KEY, STATE_KEY } from './constants.js';

export function readJsonStorage(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

export function writeJsonStorage(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {}
}

// One-time legacy cleanup (clears old Google Drive / v1 keys without ever touching active STATE_KEY).
export function runLegacyMigration() {
  try {
    if (localStorage.getItem(FRESH_FLAG_KEY) !== '1') {
      const legacyLocal = [
        'disce_gdrive_auth_v1',
        'disce_gdrive_profile_v1',
        'disce_cloud_auth',
        'disce_cloud_profile',
        'disce_state',
        'axiom_state_v1',
      ];
      legacyLocal.forEach((k) => {
        try { localStorage.removeItem(k); } catch (_) {}
      });
      const legacySession = [
        'disce_gdrive_nonce_v1',
        'disce_gdrive_hash_v1',
        'disce_gdrive_just_auth_v1',
        'disce_gate_entered',
      ];
      legacySession.forEach((k) => {
        try { sessionStorage.removeItem(k); } catch (_) {}
      });
      localStorage.setItem(FRESH_FLAG_KEY, '1');
    }
  } catch (_) {}
}

export async function axiomLoadState() {
  return readJsonStorage(STATE_KEY);
}

export async function axiomSaveState(jsonStr) {
  try {
    localStorage.setItem(STATE_KEY, jsonStr);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : 'Storage quota exceeded' };
  }
}

export function axiomClearLocalState() {
  try {
    localStorage.removeItem(STATE_KEY);
  } catch (_) {}
}
