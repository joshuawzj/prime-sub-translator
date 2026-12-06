'use strict';

const DEFAULT_SERVER = 'http://127.0.0.1:3456';
const DEFAULT_PREFS = {
  serverUrl: DEFAULT_SERVER,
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

const memCache = new Map();
let cacheVersion = null; // server's glossary/engine version that memCache belongs to
let bingTokenCache = { ig: '', key: '', token: '', expiresAt: 0, iid: 1 };

async function getPrefs() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['prefs'], (res) => {
      const stored = res.prefs || {};
      resolve({
        ...DEFAULT_PREFS,
        ...stored,
        overlay: { ...DEFAULT_PREFS.overlay, ...(stored.overlay || {}) }
      });
    });
  });
}

async function savePrefs(patch) {
  const current = await getPrefs();
  const next = {
    ...current,
    ...patch,
    overlay: { ...current.overlay, ...(patch.overlay || {}) }
  };
  await chrome.storage.local.set({ prefs: next });
  return next;
}

function setMemCache(targetLang, text, translated, version = cacheVersion) {
  if (version !== cacheVersion) return; // glossary or engine changed while this was in flight
  const key = `${targetLang}|${text}`;
  if (memCache.size > 4000) {
    const firstKey = memCache.keys().next().value;
    memCache.delete(firstKey);
  }
  memCache.set(key, translated);
}

// --- Direct Standalone Fallback: Bing Translator -> MyMemory (Zero API Key) ---
async function getDirectBingAuth(force = false) {
  if (!force && bingTokenCache.token && Date.now() < bingTokenCache.expiresAt) {
    return bingTokenCache;
  }
  const res = await fetch('https://www.bing.com/translator');
  if (!res.ok) throw new Error(`Bing auth HTTP ${res.status}`);
  const html = await res.text();
  const ig = html.match(/IG:"([^"]+)"/)?.[1];
  const params =
    html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)"/) ||
    html.match(/params_RichTranslateHelper\s*=\s*\[(\d+),"([^"]+)"/);
  if (!ig || !params) throw new Error('Bing token unavailable');
  bingTokenCache = { ig, key: params[1], token: params[2], expiresAt: Date.now() + 8 * 60 * 1000, iid: 1 };
  return bingTokenCache;
}

async function translateDirectBing(text, targetLang, retried = false) {
  const auth = await getDirectBingAuth(retried);
  const to = targetLang === 'zh-TW' ? 'zh-Hant' : 'zh-Hans';
  const url = `https://www.bing.com/ttranslatev3?isVertical=1&&IG=${encodeURIComponent(auth.ig)}&IID=translator.5028.${auth.iid++}`;
  const body =
    `&fromLang=ja&text=${encodeURIComponent(text)}&to=${encodeURIComponent(to)}` +
    `&token=${encodeURIComponent(auth.token)}&key=${encodeURIComponent(auth.key)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  if (!res.ok) {
    if (!retried) return translateDirectBing(text, targetLang, true);
    throw new Error(`Bing HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!Array.isArray(data)) {
    if (!retried) return translateDirectBing(text, targetLang, true);
    throw new Error('Bing token expired');
  }
  return data[0]?.translations?.[0]?.text || '';
}

async function translateDirectMyMemory(text, targetLang) {
  const tl = targetLang === 'zh-TW' ? 'zh-TW' : 'zh-CN';
  const res = await fetch(
    `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=ja|${encodeURIComponent(tl)}`
  );
  if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`);
  const data = await res.json();
  const out = data?.responseData?.translatedText || '';
  if (!out || /MYMEMORY WARNING/i.test(out)) throw new Error('MyMemory limit');
  return out;
}

async function translateDirectFallback(text, targetLang) {
  try {
    const zh = await translateDirectBing(text, targetLang);
    if (zh) return { translated: zh, engine: 'bing-direct' };
  } catch {}
  const zh = await translateDirectMyMemory(text, targetLang);
  return { translated: zh, engine: 'mymemory-direct' };
}

async function translateDirectBingBatch(texts, targetLang) {
  if (!texts.length) return {};
  const singleLines = texts.map((t) => String(t).replace(/\r?\n/g, ' ⏎ '));
  const full = await translateDirectBing(singleLines.join('\n'), targetLang);
  const lines = full.split('\n');
  const map = {};
  if (lines.length === texts.length) {
    texts.forEach((src, i) => {
      const zh = lines[i].replace(/\s*⏎\s*/g, '\n').trim();
      map[src] = zh;
      setMemCache(targetLang, src, zh);
    });
    return map;
  }
  for (const src of texts) {
    try {
      const { translated } = await translateDirectFallback(src, targetLang);
      map[src] = translated;
      setMemCache(targetLang, src, translated);
    } catch {}
  }
  return map;
}

async function handlePrewarm(msg) {
  const prefs = await getPrefs();
  const serverUrl = (prefs.serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
  const targetLang = msg.targetLang || prefs.targetLang || 'zh-CN';
  const version = cacheVersion;
  const inputTexts = Array.isArray(msg.texts) ? msg.texts : [];
  if (inputTexts.length === 0) return { map: {} };

  const map = {};
  const missing = [];
  for (const raw of inputTexts) {
    const t = String(raw || '').trim();
    if (!t) continue;
    const hit = memCache.get(`${targetLang}|${t}`);
    if (hit) map[t] = hit;
    else missing.push(t);
  }
  if (missing.length === 0) return { map, cachedCount: Object.keys(map).length, translatedCount: 0 };

  // 1. Try local PrimeSub server's fast batch endpoint first
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 22000);
    const res = await fetch(`${serverUrl}/api/translate-prewarm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ texts: missing, targetLang })
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data && data.map && Object.keys(data.map).length > 0) {
        for (const [k, v] of Object.entries(data.map)) {
          if (v) {
            map[k] = v;
            setMemCache(targetLang, k, v, version);
          }
        }
        return {
          map,
          cachedCount: data.cachedCount || 0,
          translatedCount: data.translatedCount || 0,
          engine: data.engine,
          viaLocalServer: true
        };
      }
    }
  } catch {}

  // 2. Direct Bing batch fallback (gentle chunk size of 12)
  for (let i = 0; i < missing.length; i += 12) {
    const chunk = missing.slice(i, i + 12);
    try {
      const part = await translateDirectBingBatch(chunk, targetLang);
      Object.assign(map, part);
    } catch {}
  }
  return { map, engine: 'bing-direct-batch', viaLocalServer: false };
}

async function handleTranslate(msg) {
  const prefs = await getPrefs();
  const serverUrl = (prefs.serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
  const targetLang = msg.targetLang || prefs.targetLang || 'zh-CN';
  const version = cacheVersion;
  const text = String(msg.text || '').trim();
  if (!text) return { translated: '' };

  // If already translated on-device by Chrome Translator API, cache and log asynchronously!
  if (msg.pretranslated) {
    setMemCache(targetLang, text, msg.pretranslated);
    if (msg.pushToLive !== false) {
      fetch(`${serverUrl}/api/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          pretranslated: msg.pretranslated,
          engine: msg.engine || 'chrome-on-device',
          latencyMs: msg.latencyMs ?? 0,
          targetLang,
          source: 'chrome-extension',
          title: msg.title || 'Amazon Prime Video',
          timestamp: msg.timestamp || '',
          pushToLive: true
        })
      }).catch(() => {});
    }
    return { translated: msg.pretranslated, engine: msg.engine || 'chrome-on-device', cached: false, viaLocalServer: true };
  }

  const memHit = memCache.get(`${targetLang}|${text}`);
  if (memHit) {
    if (msg.pushToLive !== false) {
      fetch(`${serverUrl}/api/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          pretranslated: memHit,
          engine: 'cache',
          targetLang,
          source: 'chrome-extension',
          title: msg.title || 'Amazon Prime Video',
          timestamp: msg.timestamp || '',
          pushToLive: true
        })
      }).catch(() => {});
    }
    return { translated: memHit, engine: 'cache', cached: true, viaLocalServer: true };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    const res = await fetch(`${serverUrl}/api/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        text,
        context: msg.context || [],
        targetLang,
        source: 'chrome-extension',
        title: msg.title || 'Amazon Prime Video',
        timestamp: msg.timestamp || '',
        pushToLive: msg.pushToLive !== false
      })
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data.translated && !data.offlineFallback) {
        setMemCache(targetLang, text, data.translated, version);
        return {
          translated: data.translated,
          engine: data.engine,
          cached: Boolean(data.cached),
          viaLocalServer: true
        };
      }
    }
  } catch {}

  const { translated, engine } = await translateDirectFallback(text, targetLang);
  setMemCache(targetLang, text, translated, version);
  return { translated, engine, cached: false, viaLocalServer: false };
}

async function handleHeartbeat(msg) {
  const prefs = await getPrefs();
  const serverUrl = (prefs.serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(`${serverUrl}/api/bridge/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        bridgeId: msg.bridgeId,
        kind: 'chrome-extension',
        title: msg.title || 'Amazon Prime Video',
        url: msg.url || ''
      })
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data.settings) {
        if (data.cacheVersion !== cacheVersion) {
          if (cacheVersion !== null) memCache.clear();
          cacheVersion = data.cacheVersion;
        }
        const synced = await savePrefs({
          targetLang: data.settings.targetLang,
          overlay: data.settings.overlay
        });
        return { connected: true, prefs: synced, cacheVersion };
      }
    }
  } catch {}
  return { connected: false, prefs };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'PRIMESUB_PREWARM') {
    handlePrewarm(msg)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'PRIMESUB_TRANSLATE') {
    handleTranslate(msg)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'PRIMESUB_HEARTBEAT') {
    handleHeartbeat(msg)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'PRIMESUB_GET_PREFS') {
    getPrefs().then((prefs) => sendResponse({ ok: true, prefs }));
    return true;
  }

  if (msg.type === 'PRIMESUB_UPDATE_PREFS') {
    savePrefs(msg.patch || {}).then(async (prefs) => {
      try {
        const serverUrl = (prefs.serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
        await fetch(`${serverUrl}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetLang: prefs.targetLang, overlay: prefs.overlay })
        });
      } catch {}
      sendResponse({ ok: true, prefs });
    });
    return true;
  }
});
