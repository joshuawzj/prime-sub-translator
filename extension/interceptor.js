'use strict';

/**
 * Runs in MAIN world at document_start on Amazon Prime Video pages.
 * Captures Japanese TTML2 / DFXP / WebVTT subtitle tracks via:
 *   1. Intercepting Prime Video's GetPlaybackResources JSON (fetch + XHR incl. responseType='json'/'blob')
 *   2. Intercepting fetch() and XMLHttpRequest responses for TTML2 / XML / WebVTT across any CDN
 *   3. PerformanceObserver('resource') + periodic scan to catch post-play & worker subtitle downloads
 */
(function () {
  if (window.__primeSubInterceptorLoaded) return;
  window.__primeSubInterceptorLoaded = true;

  // Excludes ・ and ー, which also turn up in Chinese text
  const JP_KANA_G = /[\u3041-\u3096\u30A1-\u30FA]/g;
  const CJK_G = /[\u3041-\u3096\u30A1-\u30FA\u4E00-\u9FFF]/g;
  const FETCHED_URLS = new Set();
  const CAPTURED_TRACKS = new Map();

  const SKIP_EXT_RE = /\.(mp4|m4s|m4a|m4v|ts|webm|mkv|mp3|aac|jpg|jpeg|png|webp|gif|svg|ico|woff|woff2|ttf|otf|css)(\?|$)/i;
  const SUB_URL_EXT_RE = /\.(ttml2?|dfxp|vtt)(\?|$)/i;

  function shouldSkipUrl(url) {
    if (!url || typeof url !== 'string') return true;
    if (url.startsWith('data:') || url.startsWith('blob:')) return true;
    return SKIP_EXT_RE.test(url);
  }

  function looksLikeSubtitleBody(text) {
    if (!text || text.length < 40 || text.length > 5 * 1024 * 1024) return false;
    const head = text.slice(0, 1500);
    if (/^\uFEFF?WEBVTT/i.test(head.trim())) return true;
    if (/<tt\b/i.test(head) || /<p\b[^>]*begin=/i.test(text.slice(0, 12000))) return true;
    return false;
  }

  function isJapaneseTrack(text, url) {
    const lang = (text.slice(0, 800).match(/xml:lang=["']([a-z]+)/i)?.[1] || '').toLowerCase();
    if (lang === 'ja') return true;
    if (lang === 'zh' || lang === 'cmn' || lang === 'yue' || lang === 'ko') return false;
    const lowerUrl = String(url || '').toLowerCase();
    if (/[._/=-](ja|jpn|ja-jp)[._/=&-]/i.test(lowerUrl)) return true;
    const sample = text.slice(0, 16000);
    const kana = (sample.match(JP_KANA_G) || []).length;
    const cjk = (sample.match(CJK_G) || []).length;
    return kana > 0 && kana / cjk > 0.1;
  }

  function emitSubtitlePayload(url, body) {
    if (!looksLikeSubtitleBody(body)) return;
    if (!isJapaneseTrack(body, url)) return;

    const key = String(url || '');
    CAPTURED_TRACKS.delete(key);
    CAPTURED_TRACKS.set(key, body);
    if (CAPTURED_TRACKS.size > 60) CAPTURED_TRACKS.delete(CAPTURED_TRACKS.keys().next().value);

    postTrack(key, body, false);
  }

  function postTrack(url, body, replay) {
    window.postMessage(
      {
        __primesub: true,
        type: 'SUBTITLE_TRACK_CAPTURED',
        url: String(url || ''),
        isJapanese: true,
        replay,
        body
      },
      '*'
    );
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || !event.data.__primesub) return;
    if (event.data.type === 'REQUEST_CAPTURED_TRACKS') {
      for (const [url, body] of CAPTURED_TRACKS) postTrack(url, body, true);
      scanPerformanceResources();
    }
  });

  const origFetch = window.fetch;

  function fetchSubtitleUrlDirectly(subUrl) {
    if (!subUrl || FETCHED_URLS.has(subUrl) || typeof origFetch !== 'function') return;
    FETCHED_URLS.add(subUrl);
    origFetch(subUrl, { credentials: 'omit' })
      .then((res) => (res.ok ? res.text() : ''))
      .then((text) => {
        if (text) emitSubtitlePayload(subUrl, text);
      })
      .catch(() => {
        origFetch(subUrl, { credentials: 'include' })
          .then((res) => (res.ok ? res.text() : ''))
          .then((text) => {
            if (text) emitSubtitlePayload(subUrl, text);
          })
          .catch(() => {});
      });
  }

  // Deeply extract Japanese subtitle track objects or direct TTML/VTT URLs from any playback JSON
  function collectSubtitleCandidates(obj, candidates = [], depth = 0) {
    if (!obj || depth > 8) return candidates;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) collectSubtitleCandidates(obj[i], candidates, depth + 1);
      return candidates;
    }
    if (typeof obj === 'object') {
      if (typeof obj.url === 'string' && (SUB_URL_EXT_RE.test(obj.url) || obj.languageCode || obj.locale || obj.timedTextTrackId)) {
        candidates.push(obj);
      }
      for (const key of Object.keys(obj)) {
        const val = obj[key];
        if (typeof val === 'string' && SUB_URL_EXT_RE.test(val) && val.startsWith('http')) {
          candidates.push({ url: val, languageCode: obj.languageCode || obj.locale || '', displayName: obj.displayName || '' });
        } else if (val && typeof val === 'object') {
          collectSubtitleCandidates(val, candidates, depth + 1);
        }
      }
    }
    return candidates;
  }

  function inspectPlaybackResourcesObject(data) {
    if (!data || typeof data !== 'object') return;
    const candidates = collectSubtitleCandidates(data);
    if (candidates.length === 0) return;

    const jpTracks = candidates.filter((item) => {
      if (!item || !item.url) return false;
      const lang = String(item.languageCode || item.locale || '').toLowerCase();
      const name = String(item.displayName || '').toLowerCase();
      const urlL = String(item.url || '').toLowerCase();
      return (
        lang.startsWith('ja') ||
        lang === 'jpn' ||
        name.includes('日本') ||
        name.includes('japanese') ||
        /[._/=-](ja|jpn|ja-jp)[._/=&-]/i.test(urlL)
      );
    });

    jpTracks.sort((a, b) => {
      const score = (x) =>
        (x.type === 'Subtitle' || x.type === 'SDH' ? 4 : 0) +
        (String(x.format || '').toLowerCase().includes('ttml') ? 2 : 0) +
        (SUB_URL_EXT_RE.test(x.url) ? 1 : 0);
      return score(b) - score(a);
    });

    if (jpTracks.length > 0) {
      fetchSubtitleUrlDirectly(jpTracks[0].url);
    }
  }

  function inspectPlaybackResourcesJson(text) {
    if (!text || text.length < 50) return;
    if (!text.includes('subtitleUrls') && !text.includes('timedText') && !text.includes('.ttml') && !text.includes('.dfxp')) {
      return;
    }
    try {
      inspectPlaybackResourcesObject(JSON.parse(text));
    } catch {}
  }

  function looksInterestingUrl(url) {
    const lower = String(url || '').toLowerCase();
    return (
      lower.includes('getplaybackresources') ||
      lower.includes('playbackresources') ||
      lower.includes('playback') ||
      lower.includes('.ttml') ||
      lower.includes('.dfxp') ||
      lower.includes('.vtt') ||
      lower.includes('.xml') ||
      lower.includes('timedtext') ||
      lower.includes('subtitle') ||
      lower.includes('caption') ||
      lower.includes('aiv-cdn') ||
      lower.includes('cloudfront.net') ||
      lower.includes('akamaihd.net') ||
      lower.includes('pv-cdn') ||
      lower.includes('amazonaws.com') ||
      lower.includes('atv-ps') ||
      lower.includes('atv-ext')
    );
  }

  // Hook window.fetch
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
      const promise = origFetch.apply(this, args);

      if (!shouldSkipUrl(reqUrl)) {
        promise
          .then((response) => {
            try {
              const ct = ((response.headers && response.headers.get('content-type')) || '').toLowerCase();
              const isJsonPlayback = ct.includes('json') && looksInterestingUrl(reqUrl);
              const isTextSub =
                ct.includes('xml') || ct.includes('ttml') || ct.includes('vtt') || ct.includes('text/plain');

              if (!isJsonPlayback && !isTextSub && !looksInterestingUrl(reqUrl)) return;
              if (ct.includes('video/') || ct.includes('audio/') || ct.includes('image/')) return;

              response
                .clone()
                .text()
                .then((text) => {
                  if (isJsonPlayback || text.includes('"subtitleUrls"') || text.includes('timedText')) {
                    inspectPlaybackResourcesJson(text);
                  } else {
                    emitSubtitlePayload(reqUrl, text);
                  }
                })
                .catch(() => {});
            } catch {}
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  // Hook XMLHttpRequest (supports text, json, arraybuffer, blob, document)
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__primeSubUrl = typeof url === 'string' ? url : String(url || '');
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    const reqUrl = this.__primeSubUrl || '';
    if (!shouldSkipUrl(reqUrl)) {
      this.addEventListener('load', function () {
        try {
          const ct = (this.getResponseHeader('content-type') || '').toLowerCase();
          if (ct.includes('video/') || ct.includes('audio/') || ct.includes('image/')) return;

          const isInteresting =
            ct.includes('xml') ||
            ct.includes('ttml') ||
            ct.includes('vtt') ||
            (ct.includes('json') && looksInterestingUrl(reqUrl)) ||
            looksInterestingUrl(reqUrl);
          if (!isInteresting) return;

          if (this.responseType === 'json' && this.response && typeof this.response === 'object') {
            inspectPlaybackResourcesObject(this.response);
            return;
          }

          if (this.responseType === 'blob' && this.response instanceof Blob && this.response.size < 3 * 1024 * 1024) {
            this.response.text().then((text) => {
              if (text.includes('"subtitleUrls"') || text.includes('timedText')) inspectPlaybackResourcesJson(text);
              else emitSubtitlePayload(reqUrl, text);
            }).catch(() => {});
            return;
          }

          let text = '';
          if (!this.responseType || this.responseType === 'text') {
            text = this.responseText || '';
          } else if (this.responseType === 'document' && this.responseXML) {
            text = new XMLSerializer().serializeToString(this.responseXML);
          } else if (this.responseType === 'arraybuffer' && this.response && this.response.byteLength < 3 * 1024 * 1024) {
            text = new TextDecoder('utf-8').decode(this.response);
          }

          if (!text) return;
          if (text.includes('"subtitleUrls"') || text.includes('timedText')) {
            inspectPlaybackResourcesJson(text);
          } else {
            emitSubtitlePayload(reqUrl, text);
          }
        } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };

  // Continuous resource observer catches post-play & Web Worker subtitle downloads!
  function checkResourceUrl(u) {
    if (!u || FETCHED_URLS.has(u) || shouldSkipUrl(u)) return;
    if (SUB_URL_EXT_RE.test(u) || (/timedtext|subtitle|caption/i.test(u) && !u.includes('.js'))) {
      fetchSubtitleUrlDirectly(u);
    }
  }

  function scanPerformanceResources() {
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (let i = 0; i < entries.length; i++) {
        checkResourceUrl(entries[i].name);
      }
    } catch {}
  }

  try {
    const po = new PerformanceObserver((list) => {
      const entries = list.getEntries();
      for (let i = 0; i < entries.length; i++) {
        checkResourceUrl(entries[i].name);
      }
    });
    po.observe({ type: 'resource', buffered: true });
  } catch {}

  setTimeout(scanPerformanceResources, 1500);
  setInterval(scanPerformanceResources, 5000);
})();
