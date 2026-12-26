import { LANG_PACKS, PACK_CACHE } from './constants.js';

let lifecycleHooks = {
  onPackInstalled: null,
  onPackRemoved: null,
};

export function setPackLifecycleHooks(hooks) {
  lifecycleHooks = { ...lifecycleHooks, ...hooks };
}

export async function isPackInstalled(packId) {
  const pack = LANG_PACKS[packId];
  if (!pack || typeof caches === 'undefined') return false;
  try {
    const cache = await caches.open(PACK_CACHE);
    const matches = await Promise.all(pack.urls.map((u) => cache.match(u)));
    return matches.every(Boolean);
  } catch (_) {
    return false;
  }
}

export const axiomIsPackInstalled = isPackInstalled;

export async function axiomGetLangPacks() {
  const out = [];
  for (const pack of Object.values(LANG_PACKS)) {
    const installed = await isPackInstalled(pack.id);
    out.push({ id: pack.id, name: pack.name, sizeLabel: pack.sizeLabel, installed });
  }
  return out;
}

function stripEncodingHeaders(sourceHeaders) {
  // Response body bytes from fetch() are already decompressed by the browser.
  // Storing original content-encoding/content-length headers causes decoding failures on cache replay.
  const headers = new Headers(sourceHeaders);
  headers.delete('content-encoding');
  headers.delete('content-length');
  return headers;
}

const packDownloads = new Map();
const packGenerations = new Map();

function bumpPackGeneration(langId) {
  const next = (packGenerations.get(langId) || 0) + 1;
  packGenerations.set(langId, next);
  return next;
}

export function axiomIsPackDownloading(langId) {
  return packDownloads.has(langId);
}

export function axiomDownloadLangPack(langId, onProgress) {
  const pack = LANG_PACKS[langId];
  if (!pack) return Promise.reject(new Error(`Unknown language pack: ${langId}`));
  if (typeof caches === 'undefined') {
    return Promise.reject(new Error('Cache API unavailable in this browser.'));
  }
  if (packDownloads.has(langId)) {
    return Promise.reject(new Error(`${pack.name} download already in progress.`));
  }

  const ctrl = new AbortController();
  const gen = bumpPackGeneration(langId);
  const entry = { ctrl, gen, promise: null };

  const promise = (async () => {
    const cache = await caches.open(PACK_CACHE);
    const writtenUrls = [];
    let received = 0;
    const totalEst = pack.estBytes;

    const assertActive = () => {
      if (ctrl.signal.aborted || packGenerations.get(langId) !== gen) {
        throw new DOMException('Aborted', 'AbortError');
      }
    };

    try {
      for (let idx = 0; idx < pack.urls.length; idx++) {
        assertActive();
        const url = pack.urls[idx];
        const file = url.split('/').pop();
        const res = await fetch(url, { mode: 'cors', signal: ctrl.signal });
        assertActive();
        if (res.status !== 200) throw new Error(`Failed to fetch ${file} (${res.status})`);
        const headers = stripEncodingHeaders(res.headers);

        if (res.body && typeof res.body.getReader === 'function' && typeof ReadableStream !== 'undefined') {
          const reader = res.body.getReader();
          const progressStream = new ReadableStream({
            async pull(controller) {
              try {
                if (ctrl.signal.aborted || packGenerations.get(langId) !== gen) {
                  await reader.cancel().catch(() => {});
                  controller.error(new DOMException('Aborted', 'AbortError'));
                  return;
                }
                const { done, value } = await reader.read();
                if (done) {
                  controller.close();
                  return;
                }
                if (value) {
                  received += value.byteLength;
                  if (onProgress) {
                    const pct = Math.min(99, Math.round((received / Math.max(totalEst, received)) * 100));
                    onProgress({ pct, receivedBytes: received, estTotalBytes: Math.max(totalEst, received), file });
                  }
                  controller.enqueue(value);
                }
              } catch (err) {
                controller.error(err);
              }
            },
            cancel(reason) {
              return reader.cancel(reason).catch(() => {});
            },
          });
          await cache.put(url, new Response(progressStream, { status: res.status, statusText: res.statusText, headers }));
          writtenUrls.push(url);
        } else {
          const buf = await res.arrayBuffer();
          assertActive();
          received += buf.byteLength;
          await cache.put(url, new Response(buf, { status: res.status, statusText: res.statusText, headers }));
          writtenUrls.push(url);
          if (onProgress) {
            const pct = Math.min(99, Math.round(((idx + 1) / pack.urls.length) * 100));
            onProgress({ pct, receivedBytes: received, estTotalBytes: totalEst, file });
          }
        }
        assertActive();
      }
      if (typeof lifecycleHooks.onPackInstalled === 'function') {
        lifecycleHooks.onPackInstalled(langId);
      }
      if (onProgress) onProgress({ pct: 100, receivedBytes: received, estTotalBytes: received, file: 'Done' });
      return { ok: true };
    } catch (err) {
      // Only clean up partial writes if no newer download/removal has superseded this generation.
      if (writtenUrls.length > 0 && packGenerations.get(langId) === gen) {
        await Promise.all(writtenUrls.map((u) => cache.delete(u).catch(() => {})));
      }
      throw err;
    } finally {
      if (packDownloads.get(langId) === entry) {
        packDownloads.delete(langId);
      }
    }
  })();

  entry.promise = promise;
  packDownloads.set(langId, entry);
  return promise;
}

export async function axiomRemoveLangPack(langId) {
  const pack = LANG_PACKS[langId];
  if (!pack) return { ok: false };
  bumpPackGeneration(langId);
  const active = packDownloads.get(langId);
  if (active) {
    packDownloads.delete(langId);
    try { active.ctrl.abort(); } catch (_) {}
    await active.promise.catch(() => {});
  }
  if (typeof lifecycleHooks.onPackRemoved === 'function') {
    lifecycleHooks.onPackRemoved(langId);
  }
  if (typeof caches !== 'undefined') {
    const cache = await caches.open(PACK_CACHE);
    await Promise.all(pack.urls.map((u) => cache.delete(u)));
  }
  return { ok: true };
}
