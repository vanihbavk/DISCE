// Focus Audio Player — dual-deck crossfading Lo-Fi player (CC0 1.0 Public Domain Tracks).

import { $ } from './state.js';
import { escapeHtml } from './markdown.js';
import { renderLangPackList } from './workspace.js';

export function initAudio() {
  const TRACK_KEY = 'disce_lofi_track';
  const VOL_KEY = 'disce_lofi_vol';
  const LOOP_KEY = 'disce_lofi_loop';
  const CACHE_NAME = 'disce-audio-v1';
  const MAX_BLOB_URLS = 3;
  const IS_LOCAL = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  const AUDIO_BASE = IS_LOCAL
    ? './assets/audio/'
    : 'https://cdn.jsdelivr.net/gh/vanihbavk/DISCE@main/assets/audio/';

  const TRACKS = [
    { file: '2-am-debug-loop.mp3',          title: '2 AM Debug Loop',          vibe: 'Focus · Coding' },
    { file: 'dust-on-the-morning-keys.mp3', title: 'Dust on the Morning Keys', vibe: 'Chillhop · Warm Keys' },
    { file: 'candlelit-at-70-bpm.mp3',      title: 'Candlelit at 70 BPM',      vibe: 'Jazz Lounge · Brushes' },
    { file: 'after-school-rain.mp3',        title: 'After School Rain',        vibe: 'Rain · Cozy' },
    { file: 'bamboo-shadow-waltz.mp3',      title: 'Bamboo Shadow Waltz',      vibe: 'Zen · Calm' },
    { file: '3-am-echoes.mp3',              title: '3 AM Echoes',              vibe: 'Late Night · Ambient' },
    { file: 'barefoot-in-the-kitchen.mp3',  title: 'Barefoot in the Kitchen',  vibe: 'Soul · Slow Jam' },
    { file: 'cafe-da-tarde.mp3',            title: 'Cafe Da Tarde',            vibe: 'Bossa · Hybrid' },
    { file: 'almost-floating.mp3',          title: 'Almost Floating',          vibe: 'Ambient Drift' },
    { file: 'dust-and-hardcovers.mp3',      title: 'Dust and Hardcovers',      vibe: 'Bookstore Jazz' },
  ];

  let trackIdx = 0;
  let masterVol = 0.75;
  let loopCurrent = false;
  try {
    const savedIdx = parseInt(localStorage.getItem(TRACK_KEY) || '0', 10);
    if (!Number.isNaN(savedIdx) && savedIdx >= 0 && savedIdx < TRACKS.length) trackIdx = savedIdx;
    const savedVol = parseFloat(localStorage.getItem(VOL_KEY));
    if (!Number.isNaN(savedVol) && savedVol >= 0 && savedVol <= 1) masterVol = savedVol;
    loopCurrent = localStorage.getItem(LOOP_KEY) === '1';
  } catch (_) {}

  const XFADE_SEC = 3.0;
  const decks = [new Audio(), new Audio()];
  decks.forEach((a) => { a.preload = 'none'; a.volume = 0; });
  const blobUrls = new Map();
  const warmingBlobs = new Set();
  const cachedSet = new Set();

  let activeDeck = 0;
  let playing = false;
  let loading = false;
  let fadeTimer = null;
  let stallTimer = null;
  let crossfading = false;
  let playReqId = 0;
  let consecutiveErrors = 0;
  let audioErrLabel = '';

  const wrap = $('lofiWrap');
  const btn = $('lofiBtn');
  const menuBtn = $('lofiMenuBtn');
  const pop = $('lofiPopover');
  const listEl = $('lofiTrackList');
  const stateLbl = $('lofiStateLbl');
  const volSlider = $('lofiVolSlider');
  const volPct = $('lofiVolPct');
  const autoBtn = $('lofiAutoBtn');
  const loopBtn = $('lofiLoopBtn');

  if (listEl) {
    listEl.innerHTML = TRACKS.map((tr, i) =>
      '<button type="button" class="lofi-mode-btn" data-track-idx="' + i + '" role="menuitemradio">' +
        '<span class="lofi-track-meta"><span>' + escapeHtml(tr.title) + '</span>' +
        '<span class="lofi-track-sub">' + escapeHtml(tr.vibe) + '</span></span>' +
        '<span class="lofi-mode-dot"></span>' +
      '</button>'
    ).join('');
  }
  const trackBtns = listEl ? Array.from(listEl.querySelectorAll('.lofi-mode-btn')) : [];

  function trackUrl(idx) {
    return AUDIO_BASE + TRACKS[idx].file;
  }

  // Audio preferences are intentionally local-only (never synced to cloud).
  function persistPrefs() {
    try {
      localStorage.setItem(TRACK_KEY, String(trackIdx));
      localStorage.setItem(VOL_KEY, String(masterVol));
      localStorage.setItem(LOOP_KEY, loopCurrent ? '1' : '0');
    } catch (_) {}
  }

  function clearStallTimer() {
    if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
  }

  function stopFade() {
    if (fadeTimer) { clearInterval(fadeTimer); fadeTimer = null; }
  }

  function isUrlInUseByDeck(objUrl) {
    return decks.some((d) => d.src === objUrl);
  }

  function getCachedBlobSync(idx) {
    if (!blobUrls.has(idx)) return null;
    const u = blobUrls.get(idx);
    blobUrls.delete(idx);
    blobUrls.set(idx, u);
    return u;
  }

  function setCachedBlob(idx, objUrl) {
    if (blobUrls.has(idx)) {
      const prev = blobUrls.get(idx);
      blobUrls.delete(idx);
      if (prev !== objUrl && !isUrlInUseByDeck(prev)) {
        try { URL.revokeObjectURL(prev); } catch (_) {}
      }
    }
    blobUrls.set(idx, objUrl);
    if (blobUrls.size > MAX_BLOB_URLS) {
      for (const [k, u] of Array.from(blobUrls.entries())) {
        if (blobUrls.size <= MAX_BLOB_URLS) break;
        if (k === idx) continue;
        if (u && isUrlInUseByDeck(u)) continue;
        blobUrls.delete(k);
        if (u) {
          try { URL.revokeObjectURL(u); } catch (_) {}
        }
      }
    }
  }

  function warmBlobFromCache(idx) {
    if (!('caches' in window) || blobUrls.has(idx) || warmingBlobs.has(idx)) return;
    warmingBlobs.add(idx);
    const url = trackUrl(idx);
    caches.open(CACHE_NAME).then((cache) => cache.match(url)).then((hit) => {
      if (!hit) return;
      cachedSet.add(idx);
      return hit.blob().then((blob) => {
        if (!blobUrls.has(idx)) {
          setCachedBlob(idx, URL.createObjectURL(blob));
        }
      });
    }).catch(() => {}).finally(() => {
      warmingBlobs.delete(idx);
    });
  }

  function fadeOutDecks(ms = 260) {
    stopFade();
    crossfading = false;
    clearStallTimer();
    if (document.hidden || ms <= 0) {
      decks.forEach((d) => { d.pause(); d.volume = 0; });
      return;
    }
    const startVols = decks.map((d) => d.volume);
    const t0 = Date.now();
    fadeTimer = setInterval(() => {
      const k = Math.min(1, (Date.now() - t0) / ms);
      decks.forEach((d, i) => { d.volume = Math.max(0, startVols[i] * (1 - k)); });
      if (k >= 1 || document.hidden) {
        decks.forEach((d) => { d.pause(); d.volume = 0; });
        stopFade();
      }
    }, 50);
  }

  function crossfadeTo(inDeck, outDeck, durMs, myReqId) {
    stopFade();
    if (document.hidden || durMs <= 0 || outDeck === inDeck || outDeck.paused) {
      if (outDeck !== inDeck && !outDeck.paused) {
        outDeck.pause();
        try { outDeck.currentTime = 0; } catch (_) {}
      }
      outDeck.volume = 0;
      inDeck.volume = masterVol;
      crossfading = false;
      return;
    }
    const outStart = outDeck.volume;
    const t0 = Date.now();
    fadeTimer = setInterval(() => {
      if (myReqId !== playReqId) { stopFade(); return; }
      const k = document.hidden ? 1 : Math.min(1, (Date.now() - t0) / durMs);
      inDeck.volume = Math.max(0, Math.min(1, masterVol * k));
      if (!outDeck.paused && outDeck !== inDeck) {
        outDeck.volume = Math.max(0, outStart * (1 - k));
      }
      if (k >= 1) {
        if (!outDeck.paused && outDeck !== inDeck) {
          outDeck.pause();
          try { outDeck.currentTime = 0; } catch (_) {}
        }
        outDeck.volume = 0;
        inDeck.volume = masterVol;
        stopFade();
        crossfading = false;
      }
    }, 50);
  }

  function advanceAfterError(failedIdx, myReqId) {
    if (myReqId !== playReqId || !playing) return;
    consecutiveErrors++;
    if (consecutiveErrors >= TRACKS.length) {
      playing = false;
      loading = false;
      crossfading = false;
      audioErrLabel = 'Unavailable';
      decks.forEach((d) => { d.pause(); d.volume = 0; });
      syncLofiUI();
      return;
    }
    const nextIdx = (failedIdx + 1) % TRACKS.length;
    playTrack(nextIdx, true, false);
  }

  function playTrack(idx, autoAdvance = false, persistChoice = true) {
    const tr = TRACKS[idx];
    if (!tr) return;

    const myReqId = ++playReqId;
    stopFade();
    clearStallTimer();
    playing = true;
    loading = true;
    crossfading = autoAdvance;
    trackIdx = idx;
    if (persistChoice) persistPrefs();
    syncLofiUI();

    const outDeckIdx = activeDeck;
    const outDeck = decks[outDeckIdx];
    const nextDeckIdx = 1 - outDeckIdx;
    const inDeck = decks[nextDeckIdx];

    const src = getCachedBlobSync(idx) || trackUrl(idx);
    const resolvedSrc = new URL(src, location.href).href;

    inDeck.pause();
    inDeck.volume = 0;
    const sameSrc = inDeck.src === resolvedSrc;
    if (!sameSrc) {
      inDeck.src = src;
    } else if (inDeck.readyState >= 1) {
      try { inDeck.currentTime = 0; } catch (_) {}
    }

    warmBlobFromCache(idx);
    warmBlobFromCache((idx + 1) % TRACKS.length);

    const onStarted = () => {
      if (myReqId !== playReqId || !playing) {
        inDeck.pause();
        inDeck.volume = 0;
        return;
      }
      activeDeck = nextDeckIdx;
      loading = false;
      consecutiveErrors = 0;
      audioErrLabel = '';
      syncLofiUI();
      crossfadeTo(inDeck, outDeck, autoAdvance ? XFADE_SEC * 1000 : 420, myReqId);
    };

    const playPromise = inDeck.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise.then(onStarted).catch((err) => {
        if (myReqId !== playReqId) return;
        if (err && err.name === 'NotAllowedError') {
          loading = false;
          playing = false;
          crossfading = false;
          audioErrLabel = 'Blocked';
          outDeck.pause();
          outDeck.volume = 0;
          syncLofiUI();
          return;
        }
        if (err && err.name === 'AbortError') return;
        advanceAfterError(idx, myReqId);
      });
    } else {
      onStarted();
    }
  }

  decks.forEach((deck, di) => {
    deck.addEventListener('timeupdate', () => {
      if (!playing || loading || di !== activeDeck || crossfading) return;
      clearStallTimer();
      if (deck.duration && isFinite(deck.duration) && deck.duration - deck.currentTime <= XFADE_SEC + 0.2) {
        crossfading = true;
        const nextIdx = loopCurrent ? trackIdx : (trackIdx + 1) % TRACKS.length;
        playTrack(nextIdx, true, !loopCurrent);
      }
    });
    deck.addEventListener('ended', () => {
      if (!playing || di !== activeDeck) return;
      clearStallTimer();
      crossfading = false;
      const nextIdx = loopCurrent ? trackIdx : (trackIdx + 1) % TRACKS.length;
      playTrack(nextIdx, true, !loopCurrent);
    });
    deck.addEventListener('error', () => {
      if (!playing || di !== activeDeck) return;
      clearStallTimer();
      advanceAfterError(trackIdx, playReqId);
    });
    deck.addEventListener('stalled', () => {
      if (!playing || di !== activeDeck) return;
      clearStallTimer();
      const myReqId = playReqId;
      const stuckAt = deck.currentTime;
      stallTimer = setTimeout(() => {
        stallTimer = null;
        if (!playing || di !== activeDeck || myReqId !== playReqId) return;
        if (deck.paused || Math.abs(deck.currentTime - stuckAt) < 0.1) {
          advanceAfterError(trackIdx, myReqId);
        }
      }, 6000);
    });
    deck.addEventListener('playing', () => {
      if (di === activeDeck) clearStallTimer();
    });
  });

  function syncLofiUI() {
    if (wrap) wrap.classList.toggle('active', playing);
    btn.classList.toggle('active', playing);
    btn.setAttribute('aria-pressed', String(playing));
    if (stateLbl) {
      stateLbl.textContent = audioErrLabel || (playing ? (loading ? 'Loading...' : 'Playing') : 'Off');
    }
    trackBtns.forEach((b, i) => {
      b.classList.toggle('active', i === trackIdx);
      b.setAttribute('aria-checked', String(i === trackIdx));
    });
    if (volSlider) volSlider.value = String(Math.round(masterVol * 100));
    if (volPct) volPct.textContent = Math.round(masterVol * 100) + '%';
    if (autoBtn) {
      autoBtn.classList.toggle('active', !loopCurrent);
      autoBtn.setAttribute('aria-checked', String(!loopCurrent));
    }
    if (loopBtn) {
      loopBtn.classList.toggle('active', loopCurrent);
      loopBtn.setAttribute('aria-checked', String(loopCurrent));
    }
  }

  async function isAudioPackInstalled() {
    if (!('caches' in window)) return false;
    try {
      const cache = await caches.open(CACHE_NAME);
      for (let i = 0; i < TRACKS.length; i++) {
        const hit = await cache.match(trackUrl(i));
        if (!hit) return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  window.disceAudioPackInstalled = isAudioPackInstalled;

  window.disceDownloadAudioPack = async (onProgress) => {
    if (!('caches' in window)) throw new Error('Cache Storage not available');
    const cache = await caches.open(CACHE_NAME);
    for (let i = 0; i < TRACKS.length; i++) {
      const url = trackUrl(i);
      const already = await cache.match(url);
      if (!already) {
        const res = await fetch(url, { mode: 'cors' });
        if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 'error'} on ${TRACKS[i].file}`);
        await cache.put(url, res.clone());
      }
      cachedSet.add(i);
      if (typeof onProgress === 'function') {
        onProgress({ pct: Math.round(((i + 1) / TRACKS.length) * 100), done: i + 1, total: TRACKS.length, file: TRACKS[i].title });
      }
    }
  };

  window.disceRemoveAudioPack = async () => {
    playReqId++;
    playing = false;
    loading = false;
    crossfading = false;
    audioErrLabel = '';
    stopFade();
    clearStallTimer();
    for (const d of decks) {
      d.pause();
      d.volume = 0;
      d.removeAttribute('src');
      try { d.load(); } catch (_) {}
    }
    syncLofiUI();
    for (const u of blobUrls.values()) {
      try { URL.revokeObjectURL(u); } catch (_) {}
    }
    blobUrls.clear();
    cachedSet.clear();
    if ('caches' in window) {
      await caches.delete(CACHE_NAME);
    }
  };

  function setPlaying(next) {
    if (next) {
      audioErrLabel = '';
      consecutiveErrors = 0;
      playTrack(trackIdx, false, true);
    } else {
      playReqId++;
      playing = false;
      loading = false;
      crossfading = false;
      audioErrLabel = '';
      fadeOutDecks(260);
      syncLofiUI();
    }
  }

  function togglePopover(force) {
    if (!pop || !menuBtn) return;
    const open = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
    pop.classList.toggle('hidden', !open);
    menuBtn.classList.toggle('open', open);
    menuBtn.setAttribute('aria-expanded', String(open));
  }

  btn.onclick = () => setPlaying(!playing);
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    togglePopover();
  });
  if (menuBtn) {
    menuBtn.onclick = (e) => {
      e.stopPropagation();
      togglePopover();
    };
  }
  trackBtns.forEach((b, i) => {
    b.onclick = (e) => {
      e.stopPropagation();
      audioErrLabel = '';
      consecutiveErrors = 0;
      playTrack(i, false, true);
    };
  });
  if (autoBtn) {
    autoBtn.onclick = (e) => {
      e.stopPropagation();
      loopCurrent = false;
      persistPrefs();
      syncLofiUI();
    };
  }
  if (loopBtn) {
    loopBtn.onclick = (e) => {
      e.stopPropagation();
      loopCurrent = true;
      persistPrefs();
      syncLofiUI();
    };
  }
  if (volSlider) {
    volSlider.oninput = () => {
      stopFade();
      crossfading = false;
      masterVol = Math.max(0, Math.min(1, parseFloat(volSlider.value) / 100));
      if (volPct) volPct.textContent = Math.round(masterVol * 100) + '%';
      if (playing) {
        const d = decks[activeDeck];
        if (d && !d.paused) d.volume = masterVol;
        const other = decks[1 - activeDeck];
        if (other && !other.paused) { other.pause(); other.volume = 0; }
      }
      persistPrefs();
    };
  }
  document.addEventListener('click', (e) => {
    if (!pop || pop.classList.contains('hidden')) return;
    if (!e.target.closest('#lofiWrap')) togglePopover(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pop && !pop.classList.contains('hidden')) togglePopover(false);
  });

  warmBlobFromCache(trackIdx);
  syncLofiUI();
}

export async function buildAudioPackRow() {
  if (typeof window.disceAudioPackInstalled !== 'function') return null;
  const installed = await window.disceAudioPackInstalled();
  const row = document.createElement('div');
  row.className = 'pack-row';
  row.innerHTML = `
    <div class="pack-row-top">
      <div><span class="pack-name">Focus Audio (Lo-Fi)</span><span class="pack-size">~31 MB · 10 CC0 tracks</span></div>
      <div class="pack-actions">
        ${installed
          ? `<span class="pack-badge">Cached ✓</span><button type="button" class="term-btn" id="audioPackRemoveBtn">Remove</button>`
          : `<button type="button" class="mini-ide-btn" id="audioPackDlBtn">Download</button>`}
      </div>
    </div>
    <div class="pack-prog-wrap hidden" id="packProgWrap-audio"><div class="pack-prog-bar" id="packProgBar-audio"></div></div>
    <div class="pack-prog-lbl hidden" id="packProgLbl-audio"></div>
  `;
  const dlBtn = row.querySelector('#audioPackDlBtn');
  if (dlBtn) {
    dlBtn.onclick = async () => {
      dlBtn.disabled = true;
      dlBtn.textContent = 'Downloading...';
      const wrap = row.querySelector('#packProgWrap-audio');
      const bar = row.querySelector('#packProgBar-audio');
      const lbl = row.querySelector('#packProgLbl-audio');
      wrap.classList.remove('hidden');
      lbl.classList.remove('hidden');
      try {
        await window.disceDownloadAudioPack((p) => {
          bar.style.width = `${p.pct}%`;
          lbl.textContent = `${p.pct}% · ${p.done}/${p.total} (${p.file})`;
        });
        await renderLangPackList();
      } catch (err) {
        dlBtn.disabled = false;
        dlBtn.textContent = 'Retry';
        lbl.textContent = `Download failed: ${err && err.message ? err.message : err}`;
      }
    };
  }
  const remBtn = row.querySelector('#audioPackRemoveBtn');
  if (remBtn) {
    remBtn.onclick = async () => {
      remBtn.disabled = true;
      try {
        await window.disceRemoveAudioPack();
        await renderLangPackList();
      } catch (err) {
        remBtn.disabled = false;
        const lbl = row.querySelector('#packProgLbl-audio');
        lbl.classList.remove('hidden');
        lbl.textContent = `Remove failed: ${err && err.message ? err.message : err}`;
      }
    };
  }
  return row;
}
