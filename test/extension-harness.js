'use strict';

// Runs extension/content.js or interceptor.js in a vm with a minimal fake page.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT_DIR = path.join(__dirname, '..', 'extension');

function makeElement() {
  const classes = new Set();
  return {
    style: {},
    children: [],
    textContent: '',
    classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), remove: (c) => classes.delete(c) },
    appendChild(child) {
      this.children.push(child);
      child.parentElement = this;
    },
    querySelectorAll: () => [],
    closest: () => null,
    cloneNode() {
      return this;
    },
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    remove() {}
  };
}

function loadContentScript({ url, video = null, player = false, prefs = null }) {
  const sent = [];
  const listeners = [];
  const docListeners = {};
  const intervals = [];
  const translatorTargets = [];
  const clock = { now: 10000 };
  let captions = {}; // selector -> text
  let heartbeat = {};

  const document = {
    documentElement: makeElement(),
    body: makeElement(),
    title: 'Test',
    fullscreenElement: null,
    createElement: makeElement,
    createTreeWalker: () => ({ nextNode: () => null }),
    addEventListener: (type, fn) => (docListeners[type] = fn),
    querySelector: (sel) => (player && sel.includes('#dv-web-player') ? document.body : null),
    querySelectorAll(sel) {
      if (sel === 'video') return video ? [video] : [];
      if (sel === '*' || !captions[sel]) return [];
      const el = makeElement();
      el.textContent = captions[sel];
      return [el];
    }
  };
  const window = {
    addEventListener: (type, fn) => listeners.push(fn),
    postMessage() {},
    Translator: {
      availability: async () => 'available',
      create: async (opts) => {
        translatorTargets.push(opts.targetLanguage);
        return { translate: () => new Promise(() => {}) };
      }
    }
  };
  window.top = window;
  const chrome = {
    runtime: {
      id: 'test',
      onMessage: { addListener() {} },
      sendMessage(msg, cb) {
        sent.push(msg);
        if (msg.type === 'PRIMESUB_GET_PREFS' && cb) cb({ ok: true, prefs });
        if (msg.type === 'PRIMESUB_HEARTBEAT' && cb) cb({ ok: true, connected: true, ...heartbeat });
        if (msg.type === 'PRIMESUB_PREWARM' && cb) {
          cb({ ok: true, map: Object.fromEntries(msg.texts.map((t) => [t, '译' + t])) });
        }
        return Promise.resolve();
      }
    }
  };

  vm.runInNewContext(fs.readFileSync(path.join(EXT_DIR, 'content.js'), 'utf8'), {
    window,
    self: window,
    document,
    chrome,
    location: new URL(url),
    performance: { now: () => clock.now },
    console: { info() {}, warn() {} },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    requestAnimationFrame() {},
    setTimeout() {},
    setInterval: (fn, ms) => intervals.push({ fn, ms }),
    clearInterval() {}
  });

  const tick = (ms) => intervals.filter((t) => t.ms === ms).forEach((t) => t.fn());
  return {
    sent,
    translatorTargets,
    scan: () => tick(100),
    heartbeat(reply) {
      heartbeat = reply;
      tick(7000);
    },
    advance: (ms) => (clock.now += ms),
    showCaption: (text, sel = '.atvwebplayersdk-captions-text') => (captions = { [sel]: text }),
    seek: () => docListeners.seeked(),
    sendTrack: (cues, extra = {}) =>
      listeners.forEach((fn) =>
        fn({
          source: window,
          data: {
            __primesub: true,
            type: 'SUBTITLE_TRACK_CAPTURED',
            isJapanese: true,
            body: '<tt>' + cues.map((t, i) => `<p begin="${i * 5}s" end="${i * 5 + 4}s">${t}</p>`).join('') + '</tt>',
            ...extra
          }
        })
      ),
    prewarmed: () => sent.filter((m) => m.type === 'PRIMESUB_PREWARM').flatMap((m) => m.texts),
    translations: () => sent.filter((m) => m.type === 'PRIMESUB_TRANSLATE')
  };
}

// Returns the tracks the interceptor forwards for the given fetch responses
async function runInterceptor(responses) {
  const posted = [];
  const window = {
    fetch: async (url) => new Response(responses[url], { headers: { 'content-type': 'text/xml' } }),
    postMessage: (msg) => posted.push(msg),
    addEventListener() {}
  };
  vm.runInNewContext(fs.readFileSync(path.join(EXT_DIR, 'interceptor.js'), 'utf8'), {
    window,
    XMLHttpRequest: class {
      open() {}
      send() {}
    },
    performance: { getEntriesByType: () => [] },
    PerformanceObserver: class {
      observe() {}
    },
    setTimeout() {},
    setInterval() {}
  });
  for (const url of Object.keys(responses)) await window.fetch(url);
  await new Promise((r) => setTimeout(r, 30));
  return posted.map((m) => m.url);
}

module.exports = { loadContentScript, runInterceptor };
