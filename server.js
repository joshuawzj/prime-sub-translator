'use strict';

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const { Store } = require('./lib/store');
const { translateSubtitle, translatePrewarmBatch, prewarmBingAuth } = require('./lib/translator');
const { parseSubtitles, exportSubtitles } = require('./lib/subtitle-parser');

const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const EXTENSION_DIR = path.join(__dirname, 'extension');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8'
};

// Pages on these sites may only use the subtitle bridge, never settings or history
const VIDEO_ORIGIN_RE =
  /^https?:\/\/([a-z0-9-]+\.)*(primevideo\.com|amazon\.(com|co\.jp|co\.uk|de|ca|fr|it|es|in|com\.au))$/i;
const BRIDGE_PATHS = new Set(['/api/bridge/heartbeat', '/api/translate', '/api/translate-prewarm']);
const ALLOWED_HOSTS = new Set(
  ['localhost', HOST, ...(process.env.ALLOWED_HOSTS || '').split(',')].map((h) => h.trim().toLowerCase()).filter(Boolean)
);

// DNS rebinding needs a domain name, so IP literals are safe to accept
function isAllowedHost(hostHeader) {
  const hostname = String(hostHeader || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return net.isIP(hostname) !== 0 || ALLOWED_HOSTS.has(hostname);
}

function isAllowedOrigin(origin, host, pathname) {
  if (!origin) return true; // same-origin GETs and non-browser clients
  if (origin === `http://${host}`) return true;
  if (/^(chrome|moz)-extension:\/\/[a-z0-9-]+$/i.test(origin)) return true;
  return VIDEO_ORIGIN_RE.test(origin) && BRIDGE_PATHS.has(pathname);
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function createAppServer(customStore = null) {
  const store = customStore || new Store();
  const sseClients = new Set();
  const activeBridges = new Map(); // bridgeId -> { bridgeId, title, url, lastSeen }

  function broadcastSSE(event, payload) {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function getActiveBridges() {
    const now = Date.now();
    const list = [];
    for (const [id, info] of activeBridges.entries()) {
      if (now - info.lastSeen > 35000) {
        activeBridges.delete(id);
      } else {
        list.push(info);
      }
    }
    return list;
  }

  function setCors(res) {
    res.setHeader('Vary', 'Origin');
    if (!res.allowedOrigin) return;
    res.setHeader('Access-Control-Allow-Origin', res.allowedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }

  function sendJson(res, status, data) {
    setCors(res);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }

  function sendText(res, status, content, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
    setCors(res);
    res.writeHead(status, { 'Content-Type': contentType, ...extraHeaders });
    res.end(content);
  }

  function readBody(req, maxBytes = 5 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          chunks.length = 0;
          reject(httpError(413, 'Request payload too large'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        // Decode once: a multi-byte character may be split across chunks
        const body = Buffer.concat(chunks).toString('utf8');
        if (!body) return resolve({});
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(httpError(400, 'Invalid JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  function generateUserscript(origin) {
    return `// ==UserScript==
// @name         Prime Video Auto Translate JP -> ZH (Dual Subtitles)
// @namespace    http://localhost:3456/
// @version      1.0.0
// @description  Auto-translates Amazon Prime Video Japanese subtitles to Simplified/Traditional Chinese with dual-language overlay synced to your local PrimeSub Web App.
// @match        *://*.primevideo.com/*
// @match        *://*.amazon.co.jp/gp/video/*
// @match        *://*.amazon.co.jp/dp/*
// @match        *://*.amazon.com/gp/video/*
// @match        *://*.amazon.com/dp/*
// @match        *://*.amazon.co.uk/gp/video/*
// @match        *://*.amazon.de/gp/video/*
// @grant        GM_xmlhttpRequest
// @connect      localhost
// @connect      127.0.0.1
// @connect      translate.googleapis.com
// ==/UserScript==

(function () {
  'use strict';

  const SERVER_ORIGIN = ${JSON.stringify(origin)};
  const BRIDGE_ID = 'tm-' + Math.random().toString(36).slice(2, 10);
  const CONTEXT_HISTORY = [];
  let lastCaption = '';
  let lastTranslated = '';
  let overlayEl = null;
  let zhEl = null;
  let jpEl = null;
  let settings = {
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

  function gmPost(url, payload) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(payload),
        timeout: 8000,
        onload: (res) => {
          try {
            resolve(JSON.parse(res.responseText));
          } catch (e) {
            reject(e);
          }
        },
        onerror: reject,
        ontimeout: () => reject(new Error('timeout'))
      });
    });
  }

  function gmGet(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: 6000,
        onload: (res) => {
          try {
            resolve(JSON.parse(res.responseText));
          } catch (e) {
            reject(e);
          }
        },
        onerror: reject,
        ontimeout: () => reject(new Error('timeout'))
      });
    });
  }

  function ensureOverlay() {
    const mountParent =
      document.fullscreenElement ||
      document.querySelector('.webPlayerSDKContainer, #dv-web-player, .atvwebplayersdk-player-container') ||
      document.body;

    if (!overlayEl) {
      overlayEl = document.createElement('div');
      overlayEl.id = 'prime-sub-zh-overlay';
      overlayEl.style.cssText =
        'position:fixed;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;' +
        'max-width:82vw;text-align:center;padding:8px 18px;border-radius:10px;transition:opacity 120ms ease;' +
        'font-family:"PingFang SC","Microsoft YaHei","Noto Sans SC","Hiragino Sans",sans-serif;line-height:1.45;';

      zhEl = document.createElement('div');
      jpEl = document.createElement('div');
      jpEl.style.marginTop = '4px';
      overlayEl.appendChild(zhEl);
      overlayEl.appendChild(jpEl);
    }
    if (overlayEl.parentElement !== mountParent) {
      mountParent.appendChild(overlayEl);
    }
    applyOverlayStyles();
  }

  function applyOverlayStyles() {
    if (!overlayEl) return;
    const ov = settings.overlay || {};
    overlayEl.style.bottom = (ov.bottomOffset ?? 56) + 'px';
    overlayEl.style.background = 'rgba(8, 12, 20, ' + (ov.bgOpacity ?? 0.72) + ')';
    overlayEl.style.backdropFilter = 'blur(6px)';
    overlayEl.style.display = ov.enabled === false || !lastCaption ? 'none' : 'block';
    zhEl.style.fontSize = (ov.fontSize ?? 24) + 'px';
    zhEl.style.color = ov.zhColor || '#ffffff';
    zhEl.style.fontWeight = String(ov.fontWeight ?? 600);
    zhEl.style.textShadow = ov.textShadow ? '0 2px 6px rgba(0,0,0,0.9)' : 'none';
    jpEl.style.fontSize = (ov.jpFontSize ?? 16) + 'px';
    jpEl.style.color = ov.jpColor || '#cbd5e1';
    jpEl.style.display = ov.mode === 'zh-only' ? 'none' : 'block';
  }

  function extractCaptionText() {
    const selectors = [
      '.atvwebplayersdk-captions-text',
      '[class*="captions-text"]',
      '.atvwebplayersdk-captions-overlay span',
      '.persistentPanel span'
    ];
    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      if (nodes.length > 0) {
        const parts = [];
        nodes.forEach((el) => {
          if (el.closest('#prime-sub-zh-overlay')) return;
          const clone = el.cloneNode(true);
          clone.querySelectorAll('rt, rp').forEach((n) => n.remove());
          const t = (clone.textContent || '').trim();
          if (t && !parts.includes(t)) parts.push(t);
        });
        const joined = parts.join('\\n').trim();
        if (joined) return joined;
      }
    }
    return '';
  }

  async function translateLine(jpText) {
    ensureOverlay();
    zhEl.textContent = lastTranslated || '…';
    jpEl.textContent = jpText;
    applyOverlayStyles();

    try {
      const titleEl = document.querySelector('.atvwebplayersdk-title-text, h1[data-automation-id="title"]');
      const data = await gmPost(SERVER_ORIGIN + '/api/translate', {
        text: jpText,
        context: CONTEXT_HISTORY.slice(-4),
        source: 'prime-userscript',
        title: titleEl ? titleEl.textContent.trim() : document.title,
        pushToLive: true
      });
      if (jpText === lastCaption && data.translated) {
        lastTranslated = data.translated;
        zhEl.textContent = data.translated;
        jpEl.textContent = jpText;
        applyOverlayStyles();
      }
    } catch {
      // Direct Google Translate fallback when local server is offline
      try {
        const tl = settings.targetLang === 'zh-TW' ? 'zh-TW' : 'zh-CN';
        const data = await gmGet(
          'https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=' + tl + '&dt=t&q=' + encodeURIComponent(jpText)
        );
        const translated = (data[0] || []).map((s) => s[0]).join('');
        if (jpText === lastCaption && translated) {
          lastTranslated = translated;
          zhEl.textContent = translated;
          jpEl.textContent = jpText;
          applyOverlayStyles();
        }
      } catch (err) {
        console.warn('[PrimeSub] Translation failed:', err);
      }
    }
  }

  function pollCaptions() {
    const text = extractCaptionText();
    if (!text) {
      if (lastCaption) {
        lastCaption = '';
        if (overlayEl) overlayEl.style.display = 'none';
      }
      return;
    }
    if (text !== lastCaption) {
      if (lastCaption) {
        CONTEXT_HISTORY.push(lastCaption);
        if (CONTEXT_HISTORY.length > 6) CONTEXT_HISTORY.shift();
      }
      lastCaption = text;
      translateLine(text);
    }
  }

  async function syncSettingsAndHeartbeat() {
    try {
      const titleEl = document.querySelector('.atvwebplayersdk-title-text, h1[data-automation-id="title"]');
      const res = await gmPost(SERVER_ORIGIN + '/api/bridge/heartbeat', {
        bridgeId: BRIDGE_ID,
        kind: 'userscript',
        title: titleEl ? titleEl.textContent.trim() : document.title,
        url: location.href
      });
      if (res && res.settings) {
        settings = res.settings;
        applyOverlayStyles();
      }
    } catch {}
  }

  const observer = new MutationObserver(() => pollCaptions());
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  document.addEventListener('fullscreenchange', ensureOverlay);
  setInterval(pollCaptions, 350);
  setInterval(syncSettingsAndHeartbeat, 8000);
  syncSettingsAndHeartbeat();
})();
`;
  }

  const server = http.createServer(async (req, res) => {
    let pathname;
    try {
      pathname = new URL(`http://localhost${req.url}`).pathname;
    } catch {
      return sendJson(res, 400, { error: 'Bad request URL' });
    }
    const { host, origin } = req.headers;
    if (!isAllowedHost(host)) return sendJson(res, 403, { error: 'Host not allowed' });
    if (!isAllowedOrigin(origin, host, pathname)) return sendJson(res, 403, { error: 'Origin not allowed' });
    res.allowedOrigin = origin;
    const method = req.method.toUpperCase();

    if (method === 'OPTIONS') {
      setCors(res);
      res.writeHead(204);
      return res.end();
    }

    try {
      // --- API Routes ---
      if (pathname === '/api/health' && method === 'GET') {
        const settings = store.getSettings(true);
        return sendJson(res, 200, {
          ok: true,
          service: 'prime-sub-translator',
          engine: settings.engine,
          targetLang: settings.targetLang,
          cacheCount: store.getCacheCount(),
          glossaryCount: store.getGlossary().filter((g) => g.enabled).length,
          vocabCount: store.getVocab().length,
          bridges: getActiveBridges()
        });
      }

      if (pathname === '/api/settings' && method === 'GET') {
        return sendJson(res, 200, { settings: store.getSettings(true) });
      }

      if (pathname === '/api/settings' && (method === 'POST' || method === 'PUT')) {
        const body = await readBody(req);
        const updated = store.updateSettings(body);
        broadcastSSE('settings_updated', updated);
        return sendJson(res, 200, { settings: updated });
      }

      if (pathname === '/api/bridge/heartbeat' && method === 'POST') {
        const body = await readBody(req);
        const bridgeId = String(body.bridgeId || 'bridge-default').slice(0, 64);
        const info = {
          bridgeId,
          kind: String(body.kind || 'extension'),
          title: String(body.title || 'Amazon Prime Video').slice(0, 140),
          url: String(body.url || '').slice(0, 300),
          lastSeen: Date.now()
        };
        activeBridges.set(bridgeId, info);
        broadcastSSE('bridge_status', { bridges: getActiveBridges() });
        return sendJson(res, 200, {
          ok: true,
          cacheVersion: store.getCacheVersion(),
          settings: store.getSettings(true)
        });
      }

      if (pathname === '/api/translate' && method === 'POST') {
        const body = await readBody(req);
        const text = String(body.text || '').trim();
        if (!text) {
          return sendJson(res, 400, { error: 'Missing "text" field' });
        }

        let result;
        if (body.pretranslated) {
          const lang = body.targetLang || store.getSettings(false).targetLang || 'zh-CN';
          const eng = String(body.engine || 'chrome-on-device');
          result = {
            text,
            translated: String(body.pretranslated),
            engine: eng,
            targetLang: lang,
            cached: false,
            offlineFallback: false,
            latencyMs: Number(body.latencyMs) || 0
          };
        } else {
          result = await translateSubtitle({
            text,
            context: Array.isArray(body.context) ? body.context : [],
            targetLang: body.targetLang,
            engineOverride: body.engine,
            store
          });
        }

        let liveEntry = null;
        if (body.pushToLive !== false) {
          liveEntry = store.appendLiveEntry({
            jp: result.text,
            zh: result.translated,
            targetLang: result.targetLang,
            engine: result.engine,
            cached: result.cached,
            offlineFallback: result.offlineFallback,
            latencyMs: result.latencyMs,
            source: String(body.source || 'web'),
            title: String(body.title || ''),
            timestamp: String(body.timestamp || '')
          });
          broadcastSSE('subtitle', liveEntry);
        }

        return sendJson(res, 200, { ...result, liveEntry });
      }

      if (pathname === '/api/translate-prewarm' && method === 'POST') {
        const body = await readBody(req);
        const texts = Array.isArray(body.texts) ? body.texts.slice(0, 200) : [];
        if (texts.length === 0) {
          return sendJson(res, 400, { error: 'Expected non-empty "texts" array' });
        }
        const result = await translatePrewarmBatch({
          texts,
          targetLang: body.targetLang,
          engineOverride: body.engine,
          store
        });
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/translate-batch' && method === 'POST') {
        const body = await readBody(req);
        const cues = Array.isArray(body.cues) ? body.cues : [];
        if (cues.length === 0) {
          return sendJson(res, 400, { error: 'Expected non-empty "cues" array' });
        }

        const targetLang = body.targetLang || store.getSettings(false).targetLang;
        const results = [];
        const rollingContext = [];

        for (const cue of cues) {
          const text = String(cue.text || '').trim();
          const resItem = await translateSubtitle({
            text,
            context: rollingContext.slice(-3),
            targetLang,
            engineOverride: body.engine,
            store
          });
          rollingContext.push(text);
          results.push({
            ...cue,
            translated: resItem.translated,
            engine: resItem.engine,
            cached: resItem.cached,
            offlineFallback: resItem.offlineFallback
          });
        }

        return sendJson(res, 200, {
          targetLang,
          count: results.length,
          cues: results
        });
      }

      if (pathname === '/api/subtitles/parse' && method === 'POST') {
        const body = await readBody(req);
        const content = String(body.content || '');
        if (!content.trim()) {
          return sendJson(res, 400, { error: 'Subtitle content is empty' });
        }
        const parsed = parseSubtitles(content, body.filename || '');
        return sendJson(res, 200, parsed);
      }

      if (pathname === '/api/subtitles/export' && method === 'POST') {
        const body = await readBody(req);
        const cues = Array.isArray(body.cues) ? body.cues : [];
        const format = body.format === 'vtt' ? 'vtt' : 'srt';
        const mode = body.mode === 'zh-only' ? 'zh-only' : 'bilingual';
        const output = exportSubtitles(cues, { format, mode });
        return sendJson(res, 200, { format, mode, content: output });
      }

      if (pathname === '/api/live/stream' && method === 'GET') {
        setCors(res);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ bridges: getActiveBridges(), settings: store.getSettings(true) })}\n\n`);
        sseClients.add(res);
        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAlive);
          }
        }, 20000);
        req.on('close', () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        });
        return;
      }

      if (pathname === '/api/live/history' && method === 'GET') {
        return sendJson(res, 200, { history: store.getLiveHistory() });
      }

      if (pathname === '/api/live/history' && method === 'DELETE') {
        store.clearLiveHistory();
        broadcastSSE('history_cleared', {});
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/glossary' && method === 'GET') {
        return sendJson(res, 200, { glossary: store.getGlossary() });
      }

      if (pathname === '/api/glossary' && method === 'POST') {
        const body = await readBody(req);
        const item = store.addGlossary(body);
        return sendJson(res, 201, { item, glossary: store.getGlossary() });
      }

      if (pathname.startsWith('/api/glossary/') && method === 'PATCH') {
        const id = decodeURIComponent(pathname.slice('/api/glossary/'.length));
        const body = await readBody(req);
        const item = store.toggleGlossary(id, body.enabled);
        if (!item) return sendJson(res, 404, { error: 'Glossary item not found' });
        return sendJson(res, 200, { item, glossary: store.getGlossary() });
      }

      if (pathname.startsWith('/api/glossary/') && method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/glossary/'.length));
        const removed = store.deleteGlossary(id);
        return sendJson(res, removed ? 200 : 404, { ok: removed, glossary: store.getGlossary() });
      }

      if (pathname === '/api/vocab' && method === 'GET') {
        return sendJson(res, 200, { vocab: store.getVocab() });
      }

      if (pathname === '/api/vocab' && method === 'POST') {
        const body = await readBody(req);
        const item = store.addVocab(body);
        return sendJson(res, 201, { item, vocab: store.getVocab() });
      }

      if (pathname.startsWith('/api/vocab/') && method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/vocab/'.length));
        const removed = store.deleteVocab(id);
        return sendJson(res, removed ? 200 : 404, { ok: removed, vocab: store.getVocab() });
      }

      if (pathname === '/api/cache' && method === 'DELETE') {
        store.clearCache();
        return sendJson(res, 200, { ok: true, cacheCount: 0 });
      }

      if (pathname === '/api/userscript/prime-jp-zh.user.js' && method === 'GET') {
        const origin = `http://${req.headers.host || `${HOST}:${PORT}`}`;
        const script = generateUserscript(origin);
        return sendText(res, 200, script, 'application/javascript; charset=utf-8', {
          'Content-Disposition': 'attachment; filename="prime-jp-zh.user.js"'
        });
      }

      if (pathname === '/api/extension/info' && method === 'GET') {
        return sendJson(res, 200, {
          extensionPath: EXTENSION_DIR,
          serverOrigin: `http://${req.headers.host || `${HOST}:${PORT}`}`,
          supportedDomains: [
            'https://www.primevideo.com/*',
            'https://www.amazon.co.jp/gp/video/*',
            'https://www.amazon.com/gp/video/*',
            'https://www.amazon.co.uk/gp/video/*',
            'https://www.amazon.de/gp/video/*'
          ]
        });
      }

      // --- Static File Serving ---
      const reqPath = pathname === '/' ? '/index.html' : pathname;
      const safeRel = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
      const filePath = path.join(PUBLIC_DIR, safeRel);

      if (!filePath.startsWith(PUBLIC_DIR)) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }

      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        const data = fs.readFileSync(filePath);
        res.writeHead(200, { 'Content-Type': mime });
        return res.end(data);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!err.status) console.error('[server] Error:', err);
      return sendJson(res, err.status || 500, { error: err.message || 'Internal server error' });
    }
  });

  return { server, store };
}

if (require.main === module) {
  const { server } = createAppServer();
  server.listen(PORT, HOST, () => {
    console.log(`\n  PrimeSub JP -> ZH Translator Web App running at:`);
    console.log(`  http://${HOST}:${PORT}\n`);
    console.log(`  Chrome Extension folder: ${EXTENSION_DIR}\n`);
    // Proactively warm Bing auth token & refresh every 7 minutes so live requests never stall
    prewarmBingAuth();
    setInterval(prewarmBingAuth, 7 * 60 * 1000).unref();
  });
}

module.exports = { createAppServer };
