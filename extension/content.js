'use strict';

(function () {
  if (window.__primeSubInjected) return;
  window.__primeSubInjected = true;

  const BRIDGE_ID = 'ext-' + Math.random().toString(36).slice(2, 10);
  const CONTEXT_HISTORY = [];
  const PRETRANSLATE_CACHE = new Map(); // `${lang}|${exactOrNormalizedJp}` -> zh
  const PREWARM_INFLIGHT = new Set(); // `${lang}|${normalizedJp}`

  let prefs = {
    targetLang: 'zh-CN',
    overlay: {
      enabled: true,
      mode: 'dual',
      hideOriginal: false,
      fontSize: 24,
      jpFontSize: 16,
      zhColor: '#ffffff',
      jpColor: '#cbd5e1',
      bgOpacity: 0.72,
      bottomOffset: 56,
      fontWeight: 600,
      textShadow: true
    }
  };

  let overlayEl = null;
  let zhEl = null;
  let jpEl = null;

  let networkCues = []; // Parsed full-episode cues from TTML2 / VTT / PlaybackResources
  let lastCaption = '';
  let lastTranslated = '';
  let lastSource = 'idle';
  let lastLatencyMs = 0;
  let cacheHits = 0;
  let totalShown = 0;
  let lastError = '';
  let localServerConnected = false;
  let translateSeq = 0;
  let prewarmBusy = false;
  let contextDead = false; // extension was reloaded/updated while this page stayed open
  const timers = [];
  let cacheVersion = null; // server's glossary/engine version our cache belongs to
  let lastSeekAt = -Infinity;
  let prewarmComplete = false; // whole episode cached for current lang
  let prewarmRetryAt = 0; // backoff after a failed batch (avoid hammering free APIs)
  let domModeActive = false; // once Prime's native DOM captions are observed, lock timing strictly to DOM (100% audio synced!)
  let ttmlOffsetMs = 0; // video.currentTime*1000 - cue.startMs (accounts for Prime Video pre-roll/mid-roll ads & DASH offset)

  // --- Chrome Built-in On-Device AI Translator (15-40ms local on Mac, 0 network, 0 rate limit!) ---
  const onDeviceTranslators = new Map(); // 'zh-CN' | 'zh-TW' -> Translator instance
  const onDeviceInitPromises = new Map();
  let onDeviceState = 'checking'; // 'checking' | 'ready' | 'downloadable' | 'downloading' | 'unavailable'

  function getChromeTargetLang(lang) {
    return lang === 'zh-TW' ? 'zh-Hant' : 'zh';
  }

  async function initOnDeviceTranslator(lang = prefs.targetLang || 'zh-CN', fromUserGesture = false) {
    if (onDeviceTranslators.has(lang)) {
      onDeviceState = 'ready';
      return onDeviceTranslators.get(lang);
    }
    if (onDeviceInitPromises.has(lang)) return onDeviceInitPromises.get(lang);

    const api = typeof window.Translator !== 'undefined' ? window.Translator : (self.ai && self.ai.translator);
    if (!api) {
      onDeviceState = 'unavailable';
      return null;
    }

    onDeviceState = 'checking';
    const p = (async () => {
      try {
        const opts = { sourceLanguage: 'ja', targetLanguage: getChromeTargetLang(lang) };
        let avail = 'available';
        if (typeof api.availability === 'function') {
          avail = await api.availability(opts);
        } else if (typeof api.capabilities === 'function') {
          const cap = await api.capabilities();
          avail = cap.languagePairAvailable ? cap.languagePairAvailable(opts.sourceLanguage, opts.targetLanguage) : 'no';
        }

        if (avail === 'unavailable' || avail === 'no') {
          onDeviceState = 'unavailable';
          return null;
        }
        if ((avail === 'downloadable' || avail === 'after-download') && !fromUserGesture) {
          // Wait for a click/keypress on the video player so Chrome permits downloading the on-device pack
          onDeviceState = 'downloadable';
          return null;
        }

        onDeviceState = avail === 'available' || avail === 'readily' ? 'ready' : 'downloading';
        const instance = await api.create(opts);
        onDeviceTranslators.set(lang, instance);
        onDeviceState = 'ready';
        console.info(`[PrimeSub] Chrome on-device Translator ready (${opts.sourceLanguage} -> ${opts.targetLanguage})`);
        return instance;
      } catch (err) {
        if (onDeviceState !== 'ready') onDeviceState = 'unavailable';
        return null;
      } finally {
        onDeviceInitPromises.delete(lang);
      }
    })();

    onDeviceInitPromises.set(lang, p);
    return p;
  }

  // Trigger on-device model download silently on first click/play if Chrome reports 'downloadable'
  const triggerOnDeviceOnGesture = () => {
    const lang = prefs.targetLang || 'zh-CN';
    if (!onDeviceTranslators.has(lang) && (onDeviceState === 'downloadable' || onDeviceState === 'checking')) {
      initOnDeviceTranslator(lang, true);
    }
  };
  document.addEventListener('pointerdown', triggerOnDeviceOnGesture, { passive: true });
  document.addEventListener('keydown', triggerOnDeviceOnGesture, { passive: true });
  initOnDeviceTranslator(prefs.targetLang || 'zh-CN', false);

  // --- Extension context guard ---
  // Reloading the extension orphans this script: every chrome.runtime call then throws
  // "Extension context invalidated". Detect it once and shut this copy down quietly.
  function isContextAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function teardown() {
    if (contextDead) return;
    contextDead = true;
    timers.forEach((id) => clearInterval(id));
    try { observer.disconnect(); } catch {}
    if (overlayEl) overlayEl.remove();
    document.documentElement.classList.remove('primesub-hide-native');
    window.__primeSubInjected = false;
    console.info('[PrimeSub] extension was reloaded - refresh this page to re-enable subtitles');
  }

  function sendToBackground(msg, cb) {
    if (contextDead) return;
    if (!isContextAlive()) return teardown();
    try {
      if (cb) chrome.runtime.sendMessage(msg, cb);
      else chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (err) {
      if (!isContextAlive() || /context invalidated/i.test(String(err && err.message))) teardown();
    }
  }

  // --- Normalized Cache Helpers (matches even if DOM whitespace differs from TTML2) ---
  function normalizeJpKey(text) {
    return String(text || '')
      .replace(/[\s\u3000\u200B]+/g, '')
      .trim();
  }

  function cacheGet(lang, jpText) {
    const exact = PRETRANSLATE_CACHE.get(`${lang}|${jpText}`);
    if (exact) return exact;
    const norm = normalizeJpKey(jpText);
    return norm ? PRETRANSLATE_CACHE.get(`${lang}|~${norm}`) : undefined;
  }

  function cacheSet(lang, jpText, zhText) {
    if (!jpText || !zhText) return;
    PRETRANSLATE_CACHE.set(`${lang}|${jpText}`, zhText);
    const norm = normalizeJpKey(jpText);
    if (norm) PRETRANSLATE_CACHE.set(`${lang}|~${norm}`, zhText);
  }

  // Looser key: also ignores punctuation/brackets so DOM text and TTML text still match
  function looseJpKey(text) {
    return normalizeJpKey(text).replace(/[、。，,．.・…‥！？!?「」『』【】（）()［］\[\]〈〉《》\-－―—~～〜♪☆★※:：;；"'”“’‘]/g, '');
  }

  function activeCuesAt(nowMs) {
    const active = [];
    for (let i = 0; i < networkCues.length; i++) {
      const c = networkCues[i];
      if (nowMs >= c.startMs - 80 && nowMs <= c.endMs + 120) {
        if (!active.some((a) => a.text === c.text)) active.push(c);
      } else if (c.startMs > nowMs + 200) {
        break;
      }
    }
    return active;
  }

  function calibrateTtmlOffset(domText, video) {
    if (!video || !Number.isFinite(video.currentTime) || networkCues.length === 0) return;
    const targetKey = looseJpKey(domText);
    if (!targetKey || targetKey.length < 3) return;
    const rawNowMs = video.currentTime * 1000;
    const expectedMs = rawNowMs - ttmlOffsetMs;

    let bestCue = null;
    let bestDist = Infinity;
    for (let i = 0; i < networkCues.length; i++) {
      const c = networkCues[i];
      const ck = looseJpKey(c.text);
      if (!ck) continue;
      if (ck === targetKey || (targetKey.length >= 6 && (targetKey.includes(ck) || ck.includes(targetKey)))) {
        const dist = Math.abs(c.startMs - expectedMs);
        if (dist < bestDist) {
          bestDist = dist;
          bestCue = c;
        }
      }
    }
    if (bestCue && bestDist < 180000) {
      const observedOffset = rawNowMs - bestCue.startMs;
      if (Math.abs(observedOffset - ttmlOffsetMs) > 1200) {
        ttmlOffsetMs = observedOffset;
        console.info(`[PrimeSub] calibrated TTML clock offset: ${Math.round(ttmlOffsetMs / 1000)}s`);
      }
    }
  }

  // Multi-strategy cache lookup so a DOM caption that differs slightly from the TTML
  // (merged cues, different line breaks, punctuation) still hits the pre-translated cache.
  function lookupCached(lang, text, video) {
    const whole = cacheGet(lang, text);
    if (whole) return whole;

    // 1. Per-line: DOM often shows two TTML cues merged into one block
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length > 1) {
      const parts = lines.map((l) => cacheGet(lang, l));
      if (parts.every(Boolean)) return parts.join('\n');
    }

    // 2. Timeline: use whichever TTML cues are active right now (adjusted by ttmlOffsetMs) if text matches loosely
    if (video && networkCues.length > 0) {
      const active = activeCuesAt(Math.max(0, video.currentTime * 1000 - ttmlOffsetMs));
      if (active.length > 0) {
        const domKey = looseJpKey(text);
        const cueKey = looseJpKey(active.map((c) => c.text).join(''));
        if (domKey && domKey === cueKey) {
          const parts = active.map((c) => cacheGet(lang, c.text));
          if (parts.every(Boolean)) {
            const zh = parts.join('\n');
            cacheSet(lang, text, zh);
            return zh;
          }
        }
      }
    }
    return undefined;
  }

  // --- Subtitle track selection ---
  // The player may preload the next episode, so a newly captured track must not replace one
  // that is matching what is on screen. It waits as a candidate until the captions match it.
  const knownTracks = new Map(); // fingerprint -> cues
  let activeTrackId = '';
  let trackConfirmed = false;
  let missedKeys = [];

  function trackFingerprint(cues) {
    const pick = (c) => `${c.startMs}|${c.text}`;
    return [cues.length, pick(cues[0]), pick(cues[cues.length >> 1]), pick(cues[cues.length - 1])].join('#');
  }

  function trackHasLine(cues, key) {
    return cues.some((c) => looseJpKey(c.text).includes(key));
  }

  function activateTrack(id) {
    console.info(`[PrimeSub] using subtitle track: ${knownTracks.get(id).length} cues`);
    activeTrackId = id;
    networkCues = knownTracks.get(id).slice();
    ttmlOffsetMs = 0;
    trackConfirmed = false;
    missedKeys = [];
    prewarmComplete = false;
    triggerPrewarmBatch(12);
  }

  function matchTrackToCaption(domText) {
    if (networkCues.length === 0) return;
    for (const line of domText.split('\n')) {
      const key = looseJpKey(line);
      if (key.length < 4) continue;
      if (trackHasLine(networkCues, key)) {
        trackConfirmed = true;
        missedKeys = [];
        return;
      }
      if (!missedKeys.includes(key)) missedKeys.push(key);
    }
    missedKeys = missedKeys.slice(-2);
    if (missedKeys.length < 2) return;
    for (const [id, cues] of knownTracks) {
      if (id !== activeTrackId && missedKeys.every((key) => trackHasLine(cues, key))) {
        activateTrack(id);
        trackConfirmed = true;
        return;
      }
    }
  }

  function countPretranslatedCues() {
    if (networkCues.length === 0) return 0;
    const lang = prefs.targetLang || 'zh-CN';
    let count = 0;
    for (let i = 0; i < networkCues.length; i++) {
      if (cacheGet(lang, networkCues[i].text)) count++;
    }
    return count;
  }

  // --- TTML2 / WebVTT Inline Parser ---
  function decodeEntities(str) {
    return String(str || '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)));
  }

  function parseTimeMs(raw, tickRate = 10000000) {
    if (!raw) return 0;
    const s = String(raw).trim();
    if (/^\d+t$/i.test(s)) return Math.round((parseInt(s.slice(0, -1), 10) / tickRate) * 1000);
    const off = s.match(/^([\d.]+)(h|m|s|ms)$/i);
    if (off) {
      const v = parseFloat(off[1]);
      const u = off[2].toLowerCase();
      if (u === 'h') return Math.round(v * 3600000);
      if (u === 'm') return Math.round(v * 60000);
      if (u === 's') return Math.round(v * 1000);
      return Math.round(v);
    }
    const parts = s.replace(',', '.').split(':');
    if (parts.length === 4) {
      return Math.round(
        ((parseInt(parts[0], 10) || 0) * 3600 +
          (parseInt(parts[1], 10) || 0) * 60 +
          (parseInt(parts[2], 10) || 0)) *
          1000 +
          ((parseInt(parts[3], 10) || 0) / 24) * 1000
      );
    }
    if (parts.length === 3) {
      return Math.round(
        ((parseInt(parts[0], 10) || 0) * 3600 +
          (parseInt(parts[1], 10) || 0) * 60 +
          (parseFloat(parts[2]) || 0)) *
          1000
      );
    }
    if (parts.length === 2) {
      return Math.round(((parseInt(parts[0], 10) || 0) * 60 + (parseFloat(parts[1]) || 0)) * 1000);
    }
    return 0;
  }

  function parseCapturedSubtitles(body) {
    const trimmed = String(body || '').trim();
    const cues = [];

    if (/^\uFEFF?WEBVTT/i.test(trimmed)) {
      const blocks = trimmed
        .replace(/^\uFEFF?WEBVTT[^\n]*\n+/i, '')
        .replace(/\r\n/g, '\n')
        .split(/\n{2,}/);
      for (const block of blocks) {
        const lines = block.split('\n').filter((l) => l.trim());
        const tIdx = lines.findIndex((l) => l.includes('-->'));
        if (tIdx === -1) continue;
        const [a, b] = lines[tIdx].split('-->');
        const startMs = parseTimeMs(a.trim());
        const endMs = parseTimeMs(b.trim().split(/\s+/)[0]);
        const text = lines
          .slice(tIdx + 1)
          .join('\n')
          .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
          .replace(/<[^>]+>/g, '')
          .trim();
        if (text) cues.push({ startMs, endMs, text });
      }
      return cues;
    }

    const tickMatch = trimmed.match(/ttp:tickRate=["'](\d+)["']/i);
    const tickRate = tickMatch ? parseInt(tickMatch[1], 10) : 10000000;
    const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = pRegex.exec(trimmed)) !== null) {
      const attrs = m[1];
      const beginM = attrs.match(/\bbegin=["']([^"']+)["']/i);
      if (!beginM) continue;
      const endM = attrs.match(/\bend=["']([^"']+)["']/i);
      const durM = attrs.match(/\bdur=["']([^"']+)["']/i);
      const startMs = parseTimeMs(beginM[1], tickRate);
      let endMs = endM ? parseTimeMs(endM[1], tickRate) : startMs + 3000;
      if (!endM && durM) endMs = startMs + parseTimeMs(durM[1], tickRate);

      let text = m[2]
        .replace(/<span[^>]*tts:ruby=["']text["'][^>]*>[\s\S]*?<\/span>/gi, '')
        .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
        .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '');
      text = decodeEntities(text)
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
        .trim();

      if (text) cues.push({ startMs, endMs, text });
    }
    return cues;
  }

  // --- Batch Lookahead Pre-Translation Scheduler (0ms Playback Latency!) ---
  function triggerPrewarmBatch(batchSize = 40) {
    if (prewarmBusy || networkCues.length === 0) return;
    if (performance.now() < prewarmRetryAt) return;

    const lang = prefs.targetLang || 'zh-CN';
    const version = cacheVersion;
    const video = findActiveVideo();
    const nowMs = video ? Math.max(0, video.currentTime * 1000 - ttmlOffsetMs) : 0;

    // Prioritize cues starting from (currentTime - 3s) forward, then wrap to earlier cues
    let startIdx = networkCues.findIndex((c) => c.endMs >= nowMs - 3000);
    if (startIdx === -1) startIdx = 0;

    const toTranslate = [];
    const seenNorm = new Set();

    const collectFrom = (from, to) => {
      for (let i = from; i < to && toTranslate.length < batchSize; i++) {
        const txt = networkCues[i].text;
        const norm = normalizeJpKey(txt);
        if (!norm || seenNorm.has(norm)) continue;
        if (cacheGet(lang, txt)) continue;
        if (PREWARM_INFLIGHT.has(`${lang}|${norm}`)) continue;
        seenNorm.add(norm);
        toTranslate.push(txt);
      }
    };

    collectFrom(startIdx, networkCues.length);
    if (toTranslate.length < batchSize && startIdx > 0) {
      collectFrom(0, startIdx);
    }

    if (toTranslate.length === 0) {
      prewarmComplete = PREWARM_INFLIGHT.size === 0;
      return;
    }

    prewarmBusy = true;
    toTranslate.forEach((t) => PREWARM_INFLIGHT.add(`${lang}|${normalizeJpKey(t)}`));

    sendToBackground(
      {
        type: 'PRIMESUB_PREWARM',
        texts: toTranslate,
        targetLang: lang
      },
      (res) => {
        prewarmBusy = false;
        toTranslate.forEach((t) => PREWARM_INFLIGHT.delete(`${lang}|${normalizeJpKey(t)}`));
        if (res && res.rateLimitedUntil) {
          // Google is rate-limiting: wait out the cooldown the background chose
          prewarmRetryAt = performance.now() + Math.max(5000, res.rateLimitedUntil - Date.now());
        }
        if (chrome.runtime.lastError || !res || !res.ok || !res.map || Object.keys(res.map).length === 0) {
          prewarmRetryAt = Math.max(prewarmRetryAt, performance.now() + 4000);
          return;
        }

        if (version !== cacheVersion) return; // translated with an outdated glossary or engine
        for (const [jp, zh] of Object.entries(res.map)) {
          cacheSet(lang, jp, zh);
        }

        // If the currently displayed caption was waiting, update it immediately!
        if (lastCaption) {
          const hit = lookupCached(lang, lastCaption, findActiveVideo());
          if (hit && zhEl && zhEl.textContent !== hit) {
            lastTranslated = hit;
            zhEl.textContent = hit;
            applyStyles();
          }
        }

        // Keep trickling remaining cues gently in the background (15 lines every 1.8s) to avoid 429 bans
        const remaining = networkCues.length - countPretranslatedCues();
        if (remaining > 0 && !res.rateLimitedUntil) {
          prewarmRetryAt = performance.now() + 1800;
          setTimeout(() => triggerPrewarmBatch(15), 1850);
        }
      }
    );
  }

  // Receive intercepted TTML2 / VTT subtitle tracks from interceptor.js (MAIN world)
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || !event.data.__primesub) return;
    if (event.data.type === 'SUBTITLE_TRACK_CAPTURED' && event.data.isJapanese) {
      const parsed = parseCapturedSubtitles(event.data.body);
      if (parsed.length > 0) {
        if (parsed.length < 30 && networkCues.length > 0) {
          const existing = new Set(networkCues.map((c) => `${c.startMs}|${c.text}`));
          for (const cue of parsed) {
            const key = `${cue.startMs}|${cue.text}`;
            if (!existing.has(key)) {
              networkCues.push(cue);
              existing.add(key);
            }
          }
          networkCues.sort((a, b) => a.startMs - b.startMs);
        } else {
          const sorted = parsed.sort((a, b) => a.startMs - b.startMs);
          const id = trackFingerprint(sorted);
          if (id === activeTrackId || (event.data.replay && knownTracks.has(id))) return;
          knownTracks.delete(id);
          knownTracks.set(id, sorted);
          if (knownTracks.size > 12) {
            const oldest = [...knownTracks.keys()].find((k) => k !== activeTrackId && k !== id);
            knownTracks.delete(oldest);
          }
          if (!trackConfirmed) activateTrack(id);
          return;
        }
        prewarmComplete = false;
        // Small first batch = upcoming lines come back in one fast round trip
        triggerPrewarmBatch(12);
      }
    }
  });

  // --- Video & Player Detection ---
  function findActiveVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) return null;
    let best = null;
    let bestScore = -1;
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const area = rect.width * rect.height;
      const playingBonus = !v.paused && v.currentTime > 0 ? 1e9 : 0;
      const score = playingBonus + area;
      if (score > bestScore && (area > 40000 || v.currentTime > 0)) {
        best = v;
        bestScore = score;
      }
    }
    return best;
  }

  const PLAYER_SELECTOR = '#dv-web-player, .webPlayerSDKContainer, .atvwebplayersdk-player-container';

  // Stricter than isVideoPage(): shopping pages have product videos and "caption" classes too
  function isPrimePlayer(video) {
    if (!video) return false;
    return (
      /(^|\.)primevideo\.com$/i.test(location.hostname) ||
      location.pathname.toLowerCase().includes('/gp/video') ||
      Boolean(document.querySelector(PLAYER_SELECTOR))
    );
  }

  function isVideoPage() {
    if (findActiveVideo()) return true;
    const url = location.href.toLowerCase();
    return (
      url.includes('primevideo.com') ||
      url.includes('/gp/video') ||
      url.includes('/dp/') ||
      Boolean(document.querySelector('#dv-web-player, .webPlayerSDKContainer, .atvwebplayersdk-player-container'))
    );
  }

  function getShowTitle() {
    const el = document.querySelector(
      '.atvwebplayersdk-title-text, h1[data-automation-id="title"], .atvwebplayersdk-subtitle-text'
    );
    return (
      (el && el.textContent ? el.textContent.trim() : '') ||
      document.title.replace(/\s*[-|]\s*(Amazon\s*)?Prime Video.*/i, '').trim() ||
      'Amazon Prime Video'
    );
  }

  function getVideoTimestamp() {
    const video = findActiveVideo();
    if (!video || !Number.isFinite(video.currentTime)) return '';
    const total = Math.floor(video.currentTime);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
      ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  // --- Overlay Mounting & Styling ---
  function ensureOverlay() {
    const playerContainer =
      document.fullscreenElement ||
      document.querySelector(
        '.webPlayerSDKContainer, #dv-web-player, .atvwebplayersdk-player-container, .webPlayerSDKUiContainer'
      ) ||
      document.body;

    if (!overlayEl) {
      overlayEl = document.createElement('div');
      overlayEl.id = 'prime-sub-zh-overlay';

      zhEl = document.createElement('div');
      zhEl.className = 'primesub-zh';
      jpEl = document.createElement('div');
      jpEl.className = 'primesub-jp';

      overlayEl.appendChild(zhEl);
      overlayEl.appendChild(jpEl);
    }

    if (playerContainer && overlayEl.parentElement !== playerContainer) {
      playerContainer.appendChild(overlayEl);
    }
    applyStyles();
  }

  function applyStyles() {
    const ov = prefs.overlay || {};
    document.documentElement.classList.toggle('primesub-hide-native', Boolean(ov.enabled && ov.hideOriginal));

    if (!overlayEl) return;
    const shouldShow = ov.enabled !== false && Boolean(lastCaption);
    overlayEl.style.display = shouldShow ? 'block' : 'none';
    overlayEl.style.bottom = `${ov.bottomOffset ?? 56}px`;
    overlayEl.style.background = `rgba(8, 12, 20, ${ov.bgOpacity ?? 0.72})`;

    zhEl.style.fontSize = `${ov.fontSize ?? 24}px`;
    zhEl.style.color = ov.zhColor || '#ffffff';
    zhEl.style.fontWeight = String(ov.fontWeight ?? 600);
    zhEl.style.textShadow = ov.textShadow === false ? 'none' : '0 2px 8px rgba(0, 0, 0, 0.92)';

    jpEl.style.fontSize = `${ov.jpFontSize ?? 16}px`;
    jpEl.style.color = ov.jpColor || '#cbd5e1';
    jpEl.style.display = ov.mode === 'zh-only' ? 'none' : 'block';
  }

  // --- 3-Layer Subtitle Extraction ---
  function extractFromNetworkCues(video) {
    if (!video || networkCues.length === 0) return null;
    const active = activeCuesAt(Math.max(0, video.currentTime * 1000 - ttmlOffsetMs));
    return active.length > 0 ? { text: active.map((c) => c.text).join('\n'), source: 'network-ttml' } : null;
  }

  function extractFromTextTracks(video) {
    if (!video || !video.textTracks || video.textTracks.length === 0) return null;
    const lines = [];
    for (let i = 0; i < video.textTracks.length; i++) {
      const track = video.textTracks[i];
      if (track.mode === 'disabled') continue;
      if (track.activeCues && track.activeCues.length > 0) {
        for (let j = 0; j < track.activeCues.length; j++) {
          const cue = track.activeCues[j];
          const text = String(cue.text || '')
            .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
            .replace(/<[^>]+>/g, '')
            .trim();
          if (text && !lines.includes(text)) lines.push(text);
        }
      }
    }
    return lines.length > 0 ? { text: lines.join('\n'), source: 'text-track' } : null;
  }

  function cleanNodeText(node) {
    const clone = node.cloneNode(true);
    clone.querySelectorAll('rt, rp, style, script').forEach((n) => n.remove());
    // textContent drops <br>, which turned two-line captions into one line
    clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    return (clone.textContent || '')
      .replace(/\u200B/g, '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join('\n');
  }

  function collectRoots(root, out = []) {
    out.push(root);
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) collectRoots(all[i].shadowRoot, out);
    }
    return out;
  }

  let cachedRoots = null;
  let cachedRootsAt = 0;
  function getRoots() {
    const now = performance.now();
    if (!cachedRoots || now - cachedRootsAt > 2000) {
      cachedRoots = collectRoots(document);
      cachedRootsAt = now;
    }
    return cachedRoots;
  }

  function extractFromDOM(video) {
    const roots = getRoots();
    const strictSelectors = [
      '.atvwebplayersdk-captions-text',
      '[class*="captions-text"]',
      '.atvwebplayersdk-captions-overlay span',
      '.atvwebplayersdk-captions-overlay p',
      '[class*="captions-overlay"] span'
    ];
    // Loose guesses: only inside the player, and only for Japanese text
    const looseSelectors = [
      '[class*="caption"] span',
      '.persistentPanel span',
      '.f35bt6a',
      '.f1658145'
    ];

    for (const root of roots) {
      for (const sel of [...strictSelectors, ...looseSelectors]) {
        const loose = looseSelectors.includes(sel);
        const nodes = root.querySelectorAll(sel);
        if (nodes.length === 0) continue;

        const lines = [];
        nodes.forEach((node) => {
          if (node.closest && node.closest('#prime-sub-zh-overlay')) return;
          if (loose && root === document && !node.closest(PLAYER_SELECTOR)) return;
          const st = getComputedStyle(node);
          if (st.display === 'none' || st.visibility === 'hidden') return;
          const txt = cleanNodeText(node);
          if (loose && !/[\u3041-\u30FA\u4E00-\u9FFF]/.test(txt)) return;
          if (txt && txt.length <= 200 && !lines.includes(txt)) {
            lines.push(txt);
          }
        });

        const merged = lines.join('\n').trim();
        if (merged) return { text: merged, source: 'dom' };
      }
    }

    if (video) {
      const vRect = video.getBoundingClientRect();
      const playerRoot =
        document.fullscreenElement ||
        document.querySelector('#dv-web-player, .webPlayerSDKContainer, .atvwebplayersdk-player-container') ||
        video.parentElement?.parentElement;

      if (playerRoot && vRect.width > 200 && vRect.height > 150) {
        const jpChars = /[\u3040-\u309F\u30A0-\u30FF]/;
        const candidates = [];
        const walker = document.createTreeWalker(playerRoot, NodeFilter.SHOW_TEXT);
        let textNode;
        while ((textNode = walker.nextNode())) {
          const val = (textNode.nodeValue || '').trim();
          if (!val || val.length > 140 || !jpChars.test(val)) continue;
          const el = textNode.parentElement;
          if (!el || el.closest('#prime-sub-zh-overlay, button, [role="button"], [role="menu"], [role="dialog"], nav, header, input, select')) {
            continue;
          }
          const cls = String(el.className || '');
          if (/title|header|control|menu|button|badge|xray|tooltip|time|seek/i.test(cls)) continue;
          const rect = el.getBoundingClientRect();
          const insideX = rect.width > 0 && rect.left >= vRect.left - 10 && rect.right <= vRect.right + 10;
          const insideY = rect.height > 0 && rect.top >= vRect.top + vRect.height * 0.52 && rect.bottom <= vRect.bottom - 16;
          if (insideX && insideY && !candidates.includes(val)) {
            candidates.push(val);
          }
        }
        if (candidates.length > 0) {
          return { text: candidates.join('\n'), source: 'dom-heuristic' };
        }
      }
    }

    return null;
  }

  function requestTranslation(jpText, sourceTag) {
    ensureOverlay();
    const mySeq = ++translateSeq;
    const startedAt = performance.now();
    const lang = prefs.targetLang || 'zh-CN';
    lastSource = sourceTag || lastSource;
    totalShown++;
    jpEl.textContent = jpText;

    // 0ms Instant Memory Hit!
    const cachedZh = lookupCached(lang, jpText, findActiveVideo());
    if (cachedZh) {
      cacheHits++;
      lastLatencyMs = 0;
      lastTranslated = cachedZh;
      zhEl.textContent = cachedZh;
      applyStyles();
      // Sync to Web App live transcript asynchronously without re-calling cloud translator
      sendToBackground({
        type: 'PRIMESUB_TRANSLATE',
        text: jpText,
        pretranslated: cachedZh,
        engine: 'cache',
        latencyMs: 0,
        context: CONTEXT_HISTORY.slice(-4),
        targetLang: lang,
        title: getShowTitle(),
        timestamp: getVideoTimestamp(),
        pushToLive: true
      });
      return;
    }

    // Fast Path 2: Chrome Built-in On-Device AI Translator (~15-40ms on Mac, zero network!)
    const localTranslator = onDeviceTranslators.get(lang);
    if (localTranslator) {
      localTranslator
        .translate(jpText)
        .then((zh) => {
          if (mySeq !== translateSeq || jpText !== lastCaption) return;
          const cleanZh = String(zh || '').trim();
          if (cleanZh) {
            lastError = '';
            lastLatencyMs = Math.round(performance.now() - startedAt);
            lastTranslated = cleanZh;
            cacheSet(lang, jpText, cleanZh);
            zhEl.textContent = cleanZh;
            jpEl.textContent = jpText;
            applyStyles();
            // Log to local Web App Live Transcript asynchronously without re-translating
            sendToBackground({
              type: 'PRIMESUB_TRANSLATE',
              text: jpText,
              pretranslated: cleanZh,
              engine: 'chrome-on-device',
              latencyMs: lastLatencyMs,
              targetLang: lang,
              title: getShowTitle(),
              timestamp: getVideoTimestamp(),
              pushToLive: true
            });
            return;
          }
          fallbackCloudTranslate(jpText, lang, mySeq, startedAt);
        })
        .catch(() => fallbackCloudTranslate(jpText, lang, mySeq, startedAt));
      return;
    }

    fallbackCloudTranslate(jpText, lang, mySeq, startedAt);
  }

  function fallbackCloudTranslate(jpText, lang, mySeq, startedAt) {
    zhEl.textContent = lastTranslated ? '…' : '翻译中…';
    applyStyles();

    sendToBackground(
      {
        type: 'PRIMESUB_TRANSLATE',
        text: jpText,
        context: CONTEXT_HISTORY.slice(-4),
        targetLang: lang,
        title: getShowTitle(),
        timestamp: getVideoTimestamp(),
        pushToLive: true
      },
      (response) => {
        if (chrome.runtime.lastError) {
          lastError = chrome.runtime.lastError.message;
          return;
        }
        if (mySeq !== translateSeq || jpText !== lastCaption) return;
        if (response && response.ok && response.translated) {
          lastError = '';
          lastLatencyMs = Math.round(performance.now() - startedAt);
          lastTranslated = response.translated;
          cacheSet(lang, jpText, response.translated);
          zhEl.textContent = response.translated;
          jpEl.textContent = jpText;
          applyStyles();
        } else if (response && response.error) {
          lastError = response.error;
          zhEl.textContent = `[翻译失败] ${response.error}`;
          applyStyles();
        }
      }
    );
  }

  function scanCaptions() {
    if (contextDead) return;
    if (!isContextAlive()) return teardown();
    if (prefs.overlay && prefs.overlay.enabled === false) {
      if (overlayEl) overlayEl.style.display = 'none';
      return;
    }

    const video = findActiveVideo();
    const inPlayer = isPrimePlayer(video);
    // Always keep lookahead pre-translation alive gently if we have network cues
    if (inPlayer && networkCues.length > 0 && !prewarmBusy && !prewarmComplete) {
      triggerPrewarmBatch(15);
    }

    // Lock timing strictly to Prime Video's native DOM captions once observed!
    // Prime Video's video.currentTime includes pre-roll/mid-roll ad offsets & DASH PTO,
    // so falling back to raw networkCues during gaps between dialogue caused early/out-of-sync lines.
    const domFound = inPlayer ? extractFromDOM(video) : null;
    let found = null;
    if (domFound && domFound.text) {
      domModeActive = true;
      found = domFound;
    } else if (inPlayer && !domModeActive) {
      found = extractFromTextTracks(video) || extractFromNetworkCues(video);
    }

    if (!found || !found.text) {
      if (lastCaption && lastSource !== 'test') {
        lastCaption = '';
        if (overlayEl) overlayEl.style.display = 'none';
      }
      return;
    }

    if (found.text !== lastCaption) {
      // Same line read from another source (subtitle file vs. Prime's DOM) with different
      // spacing or line breaks: keep what is already on screen instead of redrawing it.
      if (lastCaption && normalizeJpKey(found.text) === normalizeJpKey(lastCaption)) return;
      if (lastCaption && lastSource !== 'test') {
        CONTEXT_HISTORY.push(lastCaption);
        if (CONTEXT_HISTORY.length > 6) CONTEXT_HISTORY.shift();
      }
      if (found === domFound) {
        matchTrackToCaption(found.text);
        // Only when a line first appears: later it would add the time already on screen.
        // After a seek we may land mid-line, so skip that one.
        if (performance.now() - lastSeekAt > 1500) calibrateTtmlOffset(found.text, video);
      }
      lastCaption = found.text;
      requestTranslation(found.text, found.source);
    }
  }

  function applyPrefs(next) {
    const langChanged = next.targetLang !== prefs.targetLang;
    prefs = next;
    applyStyles();
    if (!langChanged) return;
    prewarmComplete = false;
    initOnDeviceTranslator(prefs.targetLang, false);
    if (networkCues.length > 0) triggerPrewarmBatch(12);
    if (lastCaption) requestTranslation(lastCaption, lastSource);
  }

  function applyCacheVersion(next) {
    if (!next || next === cacheVersion) return;
    const outdated = cacheVersion !== null;
    cacheVersion = next;
    if (!outdated) return;
    PRETRANSLATE_CACHE.clear();
    prewarmComplete = false;
    if (networkCues.length > 0) triggerPrewarmBatch(12);
  }

  function syncHeartbeat() {
    if (!isVideoPage()) return;
    sendToBackground(
      {
        type: 'PRIMESUB_HEARTBEAT',
        bridgeId: BRIDGE_ID,
        title: getShowTitle(),
        url: location.href
      },
      (res) => {
        if (chrome.runtime.lastError || !res) return;
        localServerConnected = Boolean(res.connected);
        applyCacheVersion(res.cacheVersion);
        if (res.prefs) applyPrefs(res.prefs);
      }
    );
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;

    if (msg.type === 'PRIMESUB_PREFS_PUSH' && msg.prefs) {
      applyPrefs(msg.prefs);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'PRIMESUB_GET_STATUS') {
      const video = findActiveVideo();
      // All frames receive this; the first sendResponse wins. Empty ad/iframe frames must stay
      // silent or the popup shows "no subtitles" while the player frame is working fine.
      const isTop = window === window.top;
      if (!isTop && !video && networkCues.length === 0 && !lastCaption) return;
      sendResponse({
        ok: true,
        isTopFrame: window === window.top,
        hasVideo: Boolean(video),
        videoPlaying: Boolean(video && !video.paused),
        networkCueCount: networkCues.length,
        pretranslatedCount: countPretranslatedCues(),
        cacheHits,
        totalShown,
        lastLatencyMs,
        onDeviceState,
        source: lastSource,
        lastCaption,
        lastTranslated,
        lastError,
        localServerConnected,
        title: getShowTitle(),
        url: location.href
      });
      return;
    }

    if (msg.type === 'PRIMESUB_TEST_OVERLAY') {
      lastCaption = '先輩、このアニメすごく面白いですね！';
      requestTranslation(lastCaption, 'test');
      setTimeout(() => {
        if (lastSource === 'test') {
          lastSource = 'idle';
          lastCaption = '';
          if (overlayEl) overlayEl.style.display = 'none';
        }
      }, 6000);
      sendResponse({ ok: true });
      return;
    }
  });

  sendToBackground({ type: 'PRIMESUB_GET_PREFS' }, (res) => {
    if (!chrome.runtime.lastError && res && res.prefs) {
      applyPrefs(res.prefs);
    }
  });

  // Reset captured cues when switching episodes in SPA
  // Prime rewrites the URL during playback (ref= / query params) without changing the episode.
  // The old code wiped networkCues here, and since the page never re-downloads the subtitle
  // file, every later line fell back to slow live translation. Now we only ask the interceptor
  // to replay what it captured; a genuinely new episode's track replaces the cues when it arrives.
  function requestCapturedTracks() {
    window.postMessage({ __primesub: true, type: 'REQUEST_CAPTURED_TRACKS' }, '*');
  }
  requestCapturedTracks(); // interceptor (document_start) may have captured before we loaded (document_idle)

  let lastUrl = location.href;
  timers.push(setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      requestCapturedTracks();
      syncHeartbeat();
    }
  }, 1000));

  // Coalesce MutationObserver storms (Prime's UI mutates constantly) into one scan per frame
  let scanQueued = false;
  function scheduleScan() {
    if (scanQueued) return;
    scanQueued = true;
    requestAnimationFrame(() => {
      scanQueued = false;
      scanCaptions();
    });
  }

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  document.addEventListener('fullscreenchange', ensureOverlay);
  // Media events don't bubble, but capture-phase listeners on document still see them.
  // After a seek, immediately pre-translate the lines around the new position.
  document.addEventListener(
    'seeked',
    () => {
      lastSeekAt = performance.now();
      prewarmRetryAt = 0;
      triggerPrewarmBatch(12);
      scheduleScan();
    },
    true
  );
  timers.push(setInterval(scanCaptions, 100));
  timers.push(setInterval(syncHeartbeat, 7000));
  syncHeartbeat();
})();
