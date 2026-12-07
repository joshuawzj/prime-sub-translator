'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseSubtitles, exportSubtitles, parseTimeToMs } = require('../lib/subtitle-parser');
const { Store } = require('../lib/store');
const http = require('http');
const { loadContentScript, runInterceptor } = require('./extension-harness');
const { applyGlossaryPlaceholders, restoreGlossaryPlaceholders, translateSubtitle, translatePrewarmBatch } = require('../lib/translator');
const { createAppServer } = require('../server');

// Replaces the translation services so tests never touch the network
async function withFakeEngines(engines, fn) {
  const realFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    url = String(url);
    if (/^http:\/\/(127\.0\.0\.1|localhost)/.test(url)) return realFetch(url, opts);
    if (url.endsWith('bing.com/translator')) return new Response('IG:"a" params_AbusePreventionHelper = [1,"t",3600000]');
    if (url.includes('ttranslatev3') && engines.bing) {
      const text = await engines.bing(new URLSearchParams(opts.body).get('text'));
      if (text != null) return Response.json([{ translations: [{ text }] }]);
    }
    if (url.includes('generativelanguage') && engines.gemini) {
      const text = engines.gemini(JSON.parse(opts.body));
      if (text != null) return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
    }
    return new Response('', { status: 500 });
  };
  try {
    return await fn();
  } finally {
    global.fetch = realFetch;
  }
}

function memoryStore() {
  const store = new Store(path.join(os.tmpdir(), `primesub-none-${Math.random()}.json`));
  store.scheduleSave = () => {};
  return store;
}

async function withServer(store, fn) {
  const { server } = createAppServer(store);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`, port);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function rawRequest(port, options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...options }, (res) => {
      res.resume();
      res.on('end', () => resolve(res));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function run() {
  let passed = 0;
  async function test(name, fn) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  console.log('\nRunning PrimeSub test suite...\n');

  await test('TTML2 parser strips Japanese ruby furigana and parses tick & clock timecodes', () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8"?>
      <tt xmlns="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling" ttp:tickRate="10000000">
        <body><div>
          <p begin="00:00:01.250" end="00:00:04.500">今日はいい<span tts:ruby="container"><span tts:ruby="base">天気</span><span tts:ruby="text">てんき</span></span>ですね。</p>
          <p begin="50000000t" end="85000000t">行こう！<br/>急いで！</p>
        </div></body>
      </tt>`;
    const { format, cues } = parseSubtitles(ttml, 'episode1.ttml');
    assert.strictEqual(format, 'ttml');
    assert.strictEqual(cues.length, 2);
    assert.strictEqual(cues[0].text, '今日はいい天気ですね。');
    assert.strictEqual(cues[0].startMs, 1250);
    assert.strictEqual(cues[0].endMs, 4500);
    assert.strictEqual(cues[1].startMs, 5000);
    assert.strictEqual(cues[1].endMs, 8500);
    assert.strictEqual(cues[1].text, '行こう！\n急いで！');
  });

  await test('SRT and WebVTT parsing & Bilingual export round-trip', () => {
    const srt = `1\n00:00:01,000 --> 00:00:03,500\n雨が降ってきた。\n\n2\n00:00:04,000 --> 00:00:06,000\n傘を貸して。`;
    const parsed = parseSubtitles(srt, 'sample.srt');
    assert.strictEqual(parsed.format, 'srt');
    assert.strictEqual(parsed.cues.length, 2);

    parsed.cues[0].translated = '下雨了。';
    parsed.cues[1].translated = '把伞借我。';

    const exportedSrt = exportSubtitles(parsed.cues, { format: 'srt', mode: 'bilingual' });
    assert(exportedSrt.includes('00:00:01,000 --> 00:00:03,500'));
    assert(exportedSrt.includes('下雨了。\n雨が降ってきた。'));

    const exportedVtt = exportSubtitles(parsed.cues, { format: 'vtt', mode: 'zh-only' });
    assert(exportedVtt.startsWith('WEBVTT'));
    assert(exportedVtt.includes('00:00:01.000 --> 00:00:03.500'));
    assert(!exportedVtt.includes('雨が降ってきた。'));
  });

  await test('Glossary placeholder protection preserves locked character terms', () => {
    const activeGlossary = [{ jp: '鬼殺隊', zh: '鬼杀队' }, { jp: '先輩', zh: '前辈' }];
    const { processed, tokens } = applyGlossaryPlaceholders('先輩、鬼殺隊へようこそ！', activeGlossary);
    assert(!processed.includes('鬼殺隊'));
    assert(!processed.includes('先輩'));
    const restored = restoreGlossaryPlaceholders(processed.replace('へようこそ！', '，欢迎来到！'), tokens);
    assert(restored.includes('前辈'));
    assert(restored.includes('鬼杀队'));
  });

  await test('Extension manifest.json is valid Manifest V3 targeting Prime Video domains', () => {
    const manifestPath = path.join(__dirname, '..', 'extension', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.strictEqual(manifest.manifest_version, 3);
    assert(manifest.content_scripts[0].matches.some((m) => m.includes('primevideo.com')));
    assert(manifest.content_scripts[0].matches.some((m) => m.includes('amazon.co.jp')));
  });

  await test('HTTP API endpoints work end-to-end (health, translate, glossary, vocab, userscript)', async () => {
    const tmpFile = path.join(os.tmpdir(), `primesub-test-${Date.now()}.json`);
    const store = new Store(tmpFile);
    const { server } = createAppServer(store);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      const healthRes = await fetch(`${base}/api/health`);
      assert.strictEqual(healthRes.status, 200);
      const health = await healthRes.json();
      assert.strictEqual(health.ok, true);

      const trRes = await withFakeEngines({ bing: () => '前辈，您总是很温柔。' }, () => fetch(`${base}/api/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '先輩、いつも優しいですね。',
          targetLang: 'zh-CN',
          source: 'test'
        })
      }));
      assert.strictEqual(trRes.status, 200);
      const tr = await trRes.json();
      assert.strictEqual(tr.translated, '前辈，您总是很温柔。');
      assert.strictEqual(tr.offlineFallback, false);
      assert(tr.liveEntry && tr.liveEntry.jp === '先輩、いつも優しいですね。');

      const glRes = await fetch(`${base}/api/glossary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jp: '煉獄', zhCN: '炼狱', zhTW: '煉獄', note: 'Flame Hashira' })
      });
      assert.strictEqual(glRes.status, 201);

      const vocabRes = await fetch(`${base}/api/vocab`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jp: 'いただきます！', zh: '我开动了！', showTitle: 'Midnight Ramen' })
      });
      assert.strictEqual(vocabRes.status, 201);

      const usRes = await fetch(`${base}/api/userscript/prime-jp-zh.user.js`);
      assert.strictEqual(usRes.status, 200);
      const usText = await usRes.text();
      assert(usText.includes('// ==UserScript=='));
      assert(usText.includes('primevideo.com'));

      const htmlRes = await fetch(`${base}/`);
      assert.strictEqual(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert(html.includes('PrimeSub'));
    } finally {
      server.close();
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  await test('Server rejects foreign origins/hosts and limits video sites to the bridge', async () => {
    await withServer(memoryStore(), async (base, port) => {
      const status = async (method, p, headers) =>
        (await rawRequest(port, { method, path: p, headers: { 'content-type': 'application/json', ...headers } }, method === 'POST' ? '{}' : undefined)).statusCode;
      assert.strictEqual(await status('POST', '/api/settings', { origin: 'https://evil.example' }), 403);
      assert.strictEqual(await status('OPTIONS', '/api/settings', { origin: 'https://evil.example' }), 403);
      assert.strictEqual(await status('GET', '/api/live/history', { origin: 'null' }), 403);
      assert.strictEqual(await status('GET', '/api/settings', { host: `evil.example:${port}` }), 403);
      assert.strictEqual(await status('POST', '/api/settings', { origin: 'https://www.primevideo.com' }), 403);
      assert.strictEqual(await status('POST', '/api/bridge/heartbeat', { origin: 'https://www.primevideo.com' }), 200);
      assert.strictEqual(await status('POST', '/api/bridge/heartbeat', { origin: 'https://primevideo.com.evil.example' }), 403);
      assert.strictEqual(await status('POST', '/api/settings', { origin: 'chrome-extension://abcdef' }), 200);
      assert.strictEqual(await status('POST', '/api/settings', { origin: base }), 200);
      assert.strictEqual(await status('GET', '/', { host: `localhost:${port}` }), 200);
    });
  });

  await test('A saved OpenAI key is never reused for a new Base URL', () => {
    const store = memoryStore();
    store.updateSettings({ openaiApiKey: 'sk-test' });
    assert.throws(() => store.updateSettings({ openaiBaseUrl: 'http://evil.example' }), { status: 400 });
    assert.throws(() => store.updateSettings({ openaiBaseUrl: 'http://evil.example', openaiApiKey: '••••••••test' }), { status: 400 });
    store.updateSettings({ openaiBaseUrl: 'https://api.openai.com/v1/', openaiApiKey: '••••••••test' });
    store.updateSettings({ openaiBaseUrl: 'https://api.deepseek.com', openaiApiKey: 'sk-new' });
    assert.strictEqual(store.getSettings().openaiApiKey, 'sk-new');
  });

  await test('Malformed URLs do not crash the server; large bodies keep multi-byte characters', async () => {
    await withServer(memoryStore(), async (base, port) => {
      assert((await rawRequest(port, { path: '//' })).statusCode >= 400);
      const text = 'あ'.repeat(400000);
      const res = await fetch(`${base}/api/subtitles/parse`, {
        method: 'POST',
        body: JSON.stringify({ content: `1\n00:00:01,000 --> 00:00:02,000\n${text}`, filename: 'a.srt' })
      });
      assert((await res.json()).cues[0].text === text);
      const bad = await fetch(`${base}/api/subtitles/parse`, { method: 'POST', body: '{' });
      assert.strictEqual(bad.status, 400);
    });
  });

  await test('WebVTT keeps dialogue containing NOTE/STYLE but drops real comment blocks', () => {
    const vtt = 'WEBVTT\r\n\r\nNOTE comment\r\n\r\nSTYLE\r\n::cue {}\r\n\r\n00:01.000 --> 00:02.000\r\nDEATH NOTEを拾った\r\n\r\n00:03.000 --> 00:04.000\r\nSTYLEだ\r\n';
    assert.deepStrictEqual(parseSubtitles(vtt, 'a.vtt').cues.map((c) => c.text), ['DEATH NOTEを拾った', 'STYLEだ']);
  });

  await test('Backup translations are not stored as the preferred engine', async () => {
    const store = memoryStore();
    store.updateSettings({ engine: 'gemini', geminiApiKey: 'k' });
    const engines = { bing: () => '必应' };
    await withFakeEngines(engines, async () => {
      assert.strictEqual((await translateSubtitle({ text: 'やあ', store })).engine, 'bing');
      const again = await translateSubtitle({ text: 'やあ', store });
      assert.strictEqual(again.cached, true);
      let body;
      engines.gemini = (b) => ((body = b), '双子');
      assert.strictEqual((await translateSubtitle({ text: 'やあ', store })).translated, '双子');
      assert.strictEqual(body.generationConfig.thinkingConfig.thinkingBudget, 0);
      store.updateSettings({ contextWindow: 0 });
      await translateSubtitle({ text: 'どうも', context: ['前の行'], store });
      assert(!JSON.stringify(body.contents).includes('前の行'));
    });
  });

  await test('Failed lines are left out of a prewarm batch; offline result is flagged', async () => {
    const store = memoryStore();
    const texts = Array.from({ length: 17 }, (_, i) => `台詞${i}`);
    await withFakeEngines({ bing: (t) => (t.includes('台詞0') ? null : t.replace(/台詞/g, '台词')) }, async () => {
      const res = await translatePrewarmBatch({ texts, store });
      assert.deepStrictEqual(res.map, { 台詞15: '台词15', 台詞16: '台词16' });
      assert.strictEqual(res.failedCount, 15);
    });
    await withFakeEngines({}, async () => {
      assert.strictEqual((await translatePrewarmBatch({ texts: ['無理'], store })).engine, 'offline');
      assert.strictEqual((await translateSubtitle({ text: '無理', store })).offlineFallback, true);
    });
  });

  await test('Objects in an AI batch reply are never shown or cached as text', async () => {
    const store = memoryStore();
    store.updateSettings({ engine: 'gemini', geminiApiKey: 'test' });
    const engines = { gemini: () => JSON.stringify([{ text: '早' }, { text: '走' }]) };
    const res = await withFakeEngines(engines, () => translatePrewarmBatch({ texts: ['朝だ', '行こう'], store }));
    assert.deepStrictEqual(res.map, {});
    assert.strictEqual(store.getCacheCount(), 0);
  });

  await test('Glossary terms go inline first, with placeholders only as a retry', async () => {
    const store = memoryStore();
    const seen = [];
    await withFakeEngines({ bing: (t) => (seen.push(t), t) }, () => translateSubtitle({ text: '先輩だ', store }));
    assert.deepStrictEqual(seen, ['前辈だ']);
    store.clearCache();
    const bing = (t) => (t.includes('⟪') ? t.replace('だ', '。') : '学长。');
    const res = await withFakeEngines({ bing }, () => translateSubtitle({ text: '先輩だ', store }));
    assert.strictEqual(res.translated, '前辈。');
  });

  await test('Corrupt state file is backed up and saves are private', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'primesub-'));
    const file = path.join(dir, 'state.json');
    const warn = console.warn;
    try {
      console.warn = () => {};
      fs.writeFileSync(file, '{"vocab": [broken');
      new Store(file).saveNow();
      const backup = fs.readdirSync(dir).find((f) => f.includes('.corrupt-'));
      assert.strictEqual(fs.readFileSync(path.join(dir, backup), 'utf8'), '{"vocab": [broken');
      JSON.parse(fs.readFileSync(file, 'utf8'));
      if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    } finally {
      console.warn = warn;
      fs.rmSync(dir, { recursive: true });
    }
  });

  await test('Cache hits reported by the extension do not fill the server cache', async () => {
    const store = memoryStore();
    await withServer(store, async (base) => {
      const post = (p, body) => fetch(base + p, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
      const res = await post('/api/translate', { text: 'やあ', pretranslated: '嗨', engine: 'cache' });
      assert.strictEqual(res.liveEntry.zh, '嗨');
      assert.strictEqual(store.getCacheCount(), 0);
      const before = (await post('/api/bridge/heartbeat', {})).cacheVersion;
      store.addGlossary({ jp: '煉獄', zhCN: '炼狱' });
      assert.notStrictEqual((await post('/api/bridge/heartbeat', {})).cacheVersion, before);
    });
  });

  const makeVideo = () => ({
    paused: false,
    currentTime: 5,
    parentElement: null,
    textTracks: [],
    getBoundingClientRect: () => ({ width: 1280, height: 720 })
  });

  await test('Extension: shopping pages are ignored, player captions are translated', () => {
    const shop = loadContentScript({ url: 'https://www.amazon.co.jp/dp/B000', video: makeVideo() });
    shop.showCaption('お買い得な商品です', '[class*="caption"] span');
    shop.scan();
    assert.strictEqual(shop.translations().length, 0);

    for (const opts of [
      { url: 'https://www.primevideo.com/detail/x' },
      { url: 'https://www.amazon.co.jp/dp/B000', player: true }
    ]) {
      const page = loadContentScript({ ...opts, video: makeVideo() });
      page.showCaption('こんにちは');
      page.scan();
      assert.strictEqual(page.translations()[0].text, 'こんにちは');
    }
  });

  const episode = (name) => Array.from({ length: 40 }, (_, i) => `${name}の台詞その${String.fromCharCode(0x4e00 + i)}`);

  await test('Extension: a preloaded episode waits until the captions match it', () => {
    const page = loadContentScript({ url: 'https://www.primevideo.com/detail/x', video: makeVideo() });
    const [one, two] = [episode('一話'), episode('二話')];
    const say = (text) => (page.showCaption(text), page.scan());
    page.sendTrack(one);
    say(one[1]);
    page.sendTrack(two);
    page.advance(60000);
    page.seek();
    assert(!page.prewarmed().some((t) => two.includes(t)));
    say(two[1]);
    say(two[2]);
    page.advance(60000);
    page.seek();
    assert(page.prewarmed().some((t) => two.includes(t)));
    page.sendTrack(one, { replay: true });
    const before = page.sent.length;
    page.sendTrack(episode('中文'), { isJapanese: false });
    assert.strictEqual(page.sent.length, before);
  });

  await test('Extension: clock offset does not drift while a line stays on screen', () => {
    const video = makeVideo();
    const page = loadContentScript({ url: 'https://www.primevideo.com/detail/x', video });
    const cues = episode('一話');
    page.sendTrack(cues);
    page.advance(60000);
    page.showCaption(cues[20]);
    video.currentTime = 100;
    page.scan();
    const before = page.prewarmed().length;
    video.currentTime = 103.9;
    page.scan();
    // Lookahead starts 3s back, in cue 21; a clock that drifted 3.9s would start from cue 20
    page.heartbeat({ cacheVersion: 'a' });
    video.currentTime = 110.5;
    page.advance(60000);
    page.heartbeat({ cacheVersion: 'b' });
    assert.strictEqual(page.prewarmed()[page.prewarmed().length - 12], cues[21]);
    assert(page.prewarmed().length > before);
  });

  await test('Extension: saved Traditional Chinese starts its own on-device translator', async () => {
    const page = loadContentScript({ url: 'https://www.primevideo.com/', prefs: { targetLang: 'zh-TW', overlay: {} } });
    await new Promise((r) => setTimeout(r, 10));
    assert(page.translatorTargets.includes('zh-Hant'));
  });

  await test('Extension: a glossary change re-translates cached lines', () => {
    const page = loadContentScript({ url: 'https://www.primevideo.com/', video: makeVideo() });
    const cues = episode('一話');
    page.heartbeat({ cacheVersion: 'a' });
    page.sendTrack(cues);
    page.advance(60000);
    page.heartbeat({ cacheVersion: 'a' });
    const count = () => page.prewarmed().filter((t) => t === cues[1]).length;
    assert.strictEqual(count(), 1);
    page.heartbeat({ cacheVersion: 'b' });
    assert.strictEqual(count(), 2);
  });

  await test('Extension: interceptor forwards Japanese tracks only', async () => {
    const tt = (lang, text) => `<tt ${lang}><body><p begin="1s" end="2s">${text.repeat(5)}</p></body></tt>`;
    const urls = await runInterceptor({
      'https://cdn/a.xml': tt('xml:lang="ja"', '日本'),
      'https://cdn/b.xml': tt('', 'これは日本語です'),
      'https://cdn/c.xml': tt('xml:lang="zh-Hans"', '这是中文の'),
      'https://cdn/d.xml': tt('', '约翰・史密斯说这是中文'),
      'https://cdn/e.xml': tt('xml:lang="en"', 'English text')
    });
    assert.deepStrictEqual(urls.sort(), ['https://cdn/a.xml', 'https://cdn/b.xml']);
  });

  console.log(`\n${passed} tests passed.\n`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
