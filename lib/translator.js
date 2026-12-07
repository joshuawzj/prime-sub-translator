'use strict';

/**
 * Multi-engine Japanese -> Chinese Subtitle Translator
 * Zero-API-Key Free Engines (with automatic cooldown failover):
 *   1. Bing Translator (default, high-quality JP->ZH anime/drama, native multi-line batch)
 *   2. MyMemory Free API (backup)
 *   3. Google Translate Free API (backup)
 * Optional AI Engines:
 *   4. Google Gemini API (context-aware)
 *   5. OpenAI / DeepSeek / OpenAI-compatible Chat API
 *   6. Local Ollama LLM
 *   7. Local llama.cpp server (llama-server)
 */

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Track rate-limited engines (HTTP 429) so we don't hammer them while cooling down
const ENGINE_COOLDOWN_UNTIL = new Map(); // engine -> timestampMs

// Cached Bing Translator web token (refreshed automatically every ~9 minutes)
let bingAuthCache = {
  ig: '',
  key: '',
  token: '',
  cookie: '',
  expiresAt: 0,
  iidCounter: 1
};

function isEngineCoolingDown(engine) {
  const until = ENGINE_COOLDOWN_UNTIL.get(engine) || 0;
  return Date.now() < until;
}

function markEngineCooldown(engine, ms = 5 * 60 * 1000) {
  ENGINE_COOLDOWN_UNTIL.set(engine, Date.now() + ms);
}

// Offline fallback dictionary (only used if ALL online networks are unreachable)
const OFFLINE_PHRASEBOOK = {
  '雨が降ってきたみたいだね。': { 'zh-CN': '好像下起雨来了呢。', 'zh-TW': '好像下起雨來了呢。' },
  '渋谷の駅前、すごい人だよ。': { 'zh-CN': '涩谷车站前，人好多啊。', 'zh-TW': '澀谷車站前，人好多啊。' },
  '傘、忘れてきちゃった。どうしよう。': { 'zh-CN': '忘带伞了。怎么办啊。', 'zh-TW': '忘帶傘了。怎麼辦啊。' },
  '大丈夫、僕のが大きいから一緒に入ろう。': { 'zh-CN': '没关系，我的伞很大，一起撑吧。', 'zh-TW': '沒關係，我的傘很大，一起撐吧。' },
  '先輩、いつも優しいですね。': { 'zh-CN': '前辈，您总是这么温柔呢。', 'zh-TW': '前輩，您總是這麼溫柔呢。' },
  'そんなことないよ。ほら、終電に遅れるぞ。': { 'zh-CN': '哪有这回事。快走吧，要赶不上末班车了。', 'zh-TW': '哪有這回事。快走吧，要趕不上末班車了。' },
  '待ってください！まだ話したいことがあるんです。': { 'zh-CN': '请等一下！我还有话想对您说。', 'zh-TW': '請等一下！我還有話想對您說。' },
  'この雨の音が、ずっと忘れられない気がする。': { 'zh-CN': '总觉得这阵雨声，我会永远忘不了。', 'zh-TW': '總覺得這陣雨聲，我會永遠忘不了。' },
  '夜明けまで、あと三十分しかない。': { 'zh-CN': '距离黎明，只剩下三十分钟了。', 'zh-TW': '距離黎明，只剩下三十分鐘了。' },
  '鬼殺隊の誇りにかけて、一歩も引かない！': { 'zh-CN': '赌上鬼杀队的荣耀，绝不后退一步！', 'zh-TW': '賭上鬼殺隊的榮耀，絕不後退一步！' },
  'お兄ちゃん、無理はしないで！': { 'zh-CN': '哥哥，不要勉强自己！', 'zh-TW': '哥哥，不要勉強自己！' },
  '心配するな。必ずみんなを守ってみせる。': { 'zh-CN': '别担心。我一定会保护好大家的。', 'zh-TW': '別擔心。我一定會保護好大家的。' },
  '呼吸を整えろ……今だ、全集中！': { 'zh-CN': '调整呼吸……就是现在，全集中！', 'zh-TW': '調整呼吸……就是現在，全集中！' },
  'この一撃に、すべてを懸ける！': { 'zh-CN': '这一击，倾尽我的一切！', 'zh-TW': '這一擊，傾盡我的一切！' },
  '東京の路地裏に、深夜だけ開く小さなラーメン屋がある。': { 'zh-CN': '在东京的小巷深处，有一家只在深夜营业的小拉面馆。', 'zh-TW': '在東京的小巷深處，有一家只在深夜營業的小拉麵館。' },
  'スープは十二時間かけてじっくり煮込まれています。': { 'zh-CN': '汤底经过十二个小时的小火慢炖而成。', 'zh-TW': '湯底經過十二個小時的小火慢燉而成。' },
  '一杯の温もりが、疲れた心をそっと癒やしてくれる。': { 'zh-CN': '一碗热腾腾的温暖，轻轻治愈着疲惫的心灵。', 'zh-TW': '一碗熱騰騰的溫暖，輕輕治癒著疲憊的心靈。' },
  'いただきます！うわ、めちゃくちゃ美味しい！': { 'zh-CN': '我开动了！哇，超级好吃！', 'zh-TW': '我開動了！哇，超級好吃！' },
  'おはようございます。今日もいい天気ですね。': { 'zh-CN': '早上好。今天天气也真不错呢。', 'zh-TW': '早安。今天天氣也真不錯呢。' },
  '本当ですね。そろそろ出発しましょうか。': { 'zh-CN': '真的呢。我们差不多该出发了吧。', 'zh-TW': '真的呢。我們差不多該出發了吧。' },
  '準備はもうできています。行きましょう！': { 'zh-CN': '已经准备好了。走吧！', 'zh-TW': '已經準備好了。走吧！' },
  'あ、ちょっと待って。鍵を閉めたか確認するね。': { 'zh-CN': '啊，等一下。我确认一下锁好门了没有。', 'zh-TW': '啊，等一下。我確認一下鎖好門了沒有。' },
  '大丈夫、さっき僕が閉めたから安心して。': { 'zh-CN': '放心吧，刚才我已经锁好了。', 'zh-TW': '放心吧，剛才我已經鎖好了。' },
  'ありがとう！やっぱり先輩は頼りになりますね。': { 'zh-CN': '谢谢！前辈果然很可靠呢。', 'zh-TW': '謝謝！前輩果然很可靠呢。' }
};

const BASIC_CN_TO_TW = {
  '这': '這', '个': '個', '们': '們', '说': '說', '请': '請', '时': '時',
  '间': '間', '还': '還', '来': '來', '会': '會', '对': '對', '吗': '嗎',
  '没': '沒', '关': '關', '系': '係', '学': '學', '长': '長', '辈': '輩',
  '车': '車', '东': '東', '涩': '澀', '杀': '殺', '队': '隊', '护': '護',
  '汤': '湯', '面': '麵', '馆': '館', '开': '開', '动': '動', '欢': '歡',
  '现': '現', '实': '實', '气': '氣', '谢': '謝', '认': '認', '确': '確'
};

function quickToTraditional(str) {
  return String(str).replace(/./g, (ch) => BASIC_CN_TO_TW[ch] || ch);
}

function getActiveGlossary(glossary, targetLang) {
  return (glossary || [])
    .filter((item) => item && item.enabled && item.jp)
    .map((item) => ({
      jp: item.jp,
      zh: targetLang === 'zh-TW' ? (item.zhTW || item.zhCN) : item.zhCN
    }))
    .sort((a, b) => b.jp.length - a.jp.length);
}

function applyGlossaryPlaceholders(text, activeGlossary) {
  let processed = text;
  const tokens = [];
  activeGlossary.forEach((entry, idx) => {
    if (processed.includes(entry.jp)) {
      const token = `⟪G${idx}⟫`;
      processed = processed.split(entry.jp).join(token);
      tokens.push({ token, zh: entry.zh, jp: entry.jp });
    }
  });
  return { processed, tokens };
}

function restoreGlossaryPlaceholders(translated, tokens) {
  let out = translated;
  for (const { token, zh } of tokens) {
    const loosePattern = new RegExp(
      token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('G', '\\s*G\\s*'),
      'g'
    );
    out = out.replace(loosePattern, () => zh);
    out = out.split(token).join(zh);
  }
  return out.trim();
}

// Put the Chinese terms straight into the Japanese text. Engines keep them and, unlike with
// opaque placeholders, still understand the sentence around them.
function inlineGlossary(text, activeGlossary) {
  const terms = new Map(activeGlossary.filter((g) => text.includes(g.jp)).map((g) => [g.jp, g.zh]));
  if (terms.size === 0) return { processed: text, terms: [] };
  const pattern = [...terms.keys()].map((jp) => jp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const used = new Set();
  const processed = text.replace(new RegExp(pattern, 'g'), (jp) => {
    used.add(terms.get(jp));
    return terms.get(jp);
  });
  return { processed, terms: [...used] };
}

// Keep the translation if it honours the glossary, otherwise retry once with placeholders
async function enforceGlossary(text, translated, terms, activeGlossary, callRaw) {
  const out = translated.trim();
  if (terms.every((zh) => out.includes(zh))) return out;
  try {
    const { processed, tokens } = applyGlossaryPlaceholders(text, activeGlossary);
    const restored = restoreGlossaryPlaceholders(await callRaw(processed), tokens);
    if (terms.every((zh) => restored.includes(zh))) return restored;
  } catch {}
  return out;
}

async function translateWithGlossary(text, activeGlossary, callRaw) {
  const { processed, terms } = inlineGlossary(text, activeGlossary);
  return enforceGlossary(text, await callRaw(processed), terms, activeGlossary, callRaw);
}

// Returns null when the engine merged or split lines, so the caller can go line by line
async function translateLinesWithGlossary(texts, activeGlossary, callRaw) {
  const singleLines = texts.map((t) => String(t).replace(/\r?\n/g, ' ⏎ '));
  const prepared = singleLines.map((t) => inlineGlossary(t, activeGlossary));
  const lines = (await callRaw(prepared.map((p) => p.processed).join('\n'))).split('\n');
  if (lines.length !== texts.length) return null;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const zh = await enforceGlossary(singleLines[i], lines[i], prepared[i].terms, activeGlossary, callRaw);
    out.push(zh.replace(/\s*⏎\s*/g, '\n').trim());
  }
  return out;
}

function buildLlmSystemPrompt(targetLang, activeGlossary) {
  const variant = targetLang === 'zh-TW' ? 'Traditional Chinese (繁體中文)' : 'Simplified Chinese (简体中文)';
  let prompt =
    `You are an expert Japanese-to-${variant} anime and drama subtitle translator for Amazon Prime Video.\n` +
    `Rules:\n` +
    `1. Translate the given Japanese subtitle line into natural, idiomatic ${variant} suitable for on-screen TV subtitles.\n` +
    `2. Preserve emotional tone, anime/drama phrasing, and concise line length.\n` +
    `3. Output ONLY the translated Chinese subtitle text — no explanations, no quotes, no romaji, no prefixes.\n`;

  if (activeGlossary.length > 0) {
    prompt += `4. Strictly follow this character/term glossary:\n`;
    for (const g of activeGlossary) {
      prompt += `   - ${g.jp} => ${g.zh}\n`;
    }
  }
  return prompt;
}

function buildLlmUserPrompt(text, contextLines) {
  if (Array.isArray(contextLines) && contextLines.length > 0) {
    const recent = contextLines
      .slice(-5)
      .map((line, i) => `[prev ${i + 1}] ${line}`)
      .join('\n');
    return `Recent dialogue context (for reference only, do NOT translate these):\n${recent}\n\nTranslate this subtitle line:\n${text}`;
  }
  return text;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// --- Engine 1: Microsoft Bing Translator (Free, No API Key, High Quality JP->ZH) ---
async function getBingAuth(forceRefresh = false) {
  if (!forceRefresh && bingAuthCache.token && Date.now() < bingAuthCache.expiresAt) {
    return bingAuthCache;
  }

  const res = await fetchWithTimeout(
    'https://www.bing.com/translator',
    {
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7'
      }
    },
    10000
  );
  if (!res.ok) throw new Error(`Bing auth page HTTP ${res.status}`);

  const html = await res.text();
  const ig = html.match(/IG:"([^"]+)"/)?.[1];
  const params =
    html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)"(?:,(\d+))?/) ||
    html.match(/params_RichTranslateHelper\s*=\s*\[(\d+),"([^"]+)"(?:,(\d+))?/);

  if (!ig || !params) {
    throw new Error('Could not extract Bing Translator token');
  }

  const expiryDuration = params[3] ? Math.min(parseInt(params[3], 10), 10 * 60 * 1000) : 9 * 60 * 1000;
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const cookie = setCookie.map((c) => c.split(';')[0]).join('; ');

  bingAuthCache = {
    ig,
    key: params[1],
    token: params[2],
    cookie,
    expiresAt: Date.now() + Math.max(60 * 1000, expiryDuration - 30 * 1000),
    iidCounter: 1
  };
  return bingAuthCache;
}

async function callBingRaw(textToTranslate, targetLang, retried = false) {
  const auth = await getBingAuth(retried);
  const to = targetLang === 'zh-TW' ? 'zh-Hant' : 'zh-Hans';
  const iid = `translator.5028.${auth.iidCounter++}`;
  const url = `https://www.bing.com/ttranslatev3?isVertical=1&&IG=${encodeURIComponent(auth.ig)}&IID=${encodeURIComponent(iid)}`;
  const body =
    `&fromLang=ja&text=${encodeURIComponent(textToTranslate)}&to=${encodeURIComponent(to)}` +
    `&token=${encodeURIComponent(auth.token)}&key=${encodeURIComponent(auth.key)}`;

  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': BROWSER_UA,
    Referer: 'https://www.bing.com/translator'
  };
  if (auth.cookie) headers.Cookie = auth.cookie;

  const res = await fetchWithTimeout(url, { method: 'POST', headers, body }, 12000);
  if (res.status === 429) {
    markEngineCooldown('bing', 3 * 60 * 1000);
    throw new Error('Bing Translator HTTP 429');
  }
  if (!res.ok) {
    if (!retried) return callBingRaw(textToTranslate, targetLang, true);
    throw new Error(`Bing Translator HTTP ${res.status}`);
  }

  const data = await res.json();
  // Bing returns { statusCode: 205 } when token expired or captcha needed
  if (!Array.isArray(data)) {
    if (!retried && data && (data.statusCode === 205 || data.statusCode === 401)) {
      return callBingRaw(textToTranslate, targetLang, true);
    }
    throw new Error(`Bing unexpected response: ${JSON.stringify(data).slice(0, 120)}`);
  }

  const translated = data[0]?.translations?.[0]?.text;
  if (!translated) throw new Error('Empty Bing translation');
  return translated;
}

async function translateBing(text, targetLang, activeGlossary) {
  if (isEngineCoolingDown('bing')) throw new Error('Bing cooling down after rate limit');
  return translateWithGlossary(text, activeGlossary, (t) => callBingRaw(t, targetLang));
}

async function translateBingBatch(texts, targetLang, activeGlossary) {
  if (isEngineCoolingDown('bing')) throw new Error('Bing cooling down after rate limit');
  if (!texts.length) return [];
  if (texts.length === 1) return [await translateBing(texts[0], targetLang, activeGlossary)];

  const lines = await translateLinesWithGlossary(texts, activeGlossary, (t) => callBingRaw(t, targetLang));
  if (lines) return lines;

  // Fallback sequentially if line count diverged
  const out = [];
  for (const t of texts) {
    out.push(await translateBing(t, targetLang, activeGlossary));
  }
  return out;
}

// --- Engine 2: MyMemory (Free, No API Key, Reliable Backup) ---
async function callMyMemoryRaw(text, targetLang) {
  const tl = targetLang === 'zh-TW' ? 'zh-TW' : 'zh-CN';
  const url =
    `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=ja|${encodeURIComponent(tl)}`;

  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': BROWSER_UA } }, 10000);
  if (res.status === 429) {
    markEngineCooldown('mymemory', 5 * 60 * 1000);
    throw new Error('MyMemory HTTP 429');
  }
  if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`);
  const data = await res.json();
  const raw = data?.responseData?.translatedText;
  if (!raw || /MYMEMORY WARNING/i.test(raw)) {
    markEngineCooldown('mymemory', 5 * 60 * 1000);
    throw new Error('MyMemory quota limit reached');
  }
  return raw;
}

async function translateMyMemory(text, targetLang, activeGlossary) {
  if (isEngineCoolingDown('mymemory')) throw new Error('MyMemory cooling down');
  return translateWithGlossary(text, activeGlossary, (t) => callMyMemoryRaw(t, targetLang));
}

// --- Engine 3: Google Translate (Free Backup, with 429 Cooldown) ---
async function callGoogleRaw(text, targetLang) {
  const tl = targetLang === 'zh-TW' ? 'zh-TW' : 'zh-CN';
  const res = await fetchWithTimeout(
    `https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=${encodeURIComponent(tl)}&dt=t`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': BROWSER_UA
      },
      body: 'q=' + encodeURIComponent(text)
    },
    10000
  );
  if (res.status === 429) {
    markEngineCooldown('google', 10 * 60 * 1000);
    throw new Error('Google Translate HTTP 429 (rate-limited)');
  }
  if (!res.ok) throw new Error(`Google Translate HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Unexpected Google Translate response');
  }
  return data[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('');
}

async function translateGoogle(text, targetLang, activeGlossary) {
  if (isEngineCoolingDown('google')) throw new Error('Google Translate cooling down after HTTP 429');
  return translateWithGlossary(text, activeGlossary, (t) => callGoogleRaw(t, targetLang));
}

async function translateGoogleBatch(texts, targetLang, activeGlossary) {
  if (isEngineCoolingDown('google')) throw new Error('Google Translate cooling down after HTTP 429');
  if (!texts.length) return [];
  if (texts.length === 1) return [await translateGoogle(texts[0], targetLang, activeGlossary)];

  const lines = await translateLinesWithGlossary(texts, activeGlossary, (t) => callGoogleRaw(t, targetLang));
  if (lines) return lines;

  const out = [];
  for (const t of texts) out.push(await translateGoogle(t, targetLang, activeGlossary));
  return out;
}

// --- Optional AI Engines: Gemini / OpenAI / Ollama / llama-server ---
// 2.5 Flash spends output tokens on thinking, which can leave none for a short subtitle
function geminiThinking(model) {
  return /^gemini-2\.5-flash/.test(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {};
}

async function translateGemini(text, targetLang, contextLines, activeGlossary, settings) {
  if (!settings.geminiApiKey) throw new Error('Gemini API key is not configured.');
  const model = settings.geminiModel || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.geminiApiKey)}`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: buildLlmSystemPrompt(targetLang, activeGlossary) }] },
      contents: [{ role: 'user', parts: [{ text: buildLlmUserPrompt(text, contextLines) }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 2048, ...geminiThinking(model) }
    })
  }, 15000);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 160)}`);
  }
  const data = await res.json();
  const out = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!out) throw new Error('Empty response from Gemini');
  return out.trim().replace(/^["「『]|["」』]$/g, '');
}

async function translateOpenAI(text, targetLang, contextLines, activeGlossary, settings) {
  if (!settings.openaiApiKey) throw new Error('OpenAI API key is not configured.');
  const baseUrl = (settings.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const res = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.openaiApiKey}` },
    body: JSON.stringify({
      model: settings.openaiModel || 'gpt-4o-mini',
      temperature: 0.2,
      max_tokens: 256,
      messages: [
        { role: 'system', content: buildLlmSystemPrompt(targetLang, activeGlossary) },
        { role: 'user', content: buildLlmUserPrompt(text, contextLines) }
      ]
    })
  }, 15000);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OpenAI API HTTP ${res.status}: ${errText.slice(0, 160)}`);
  }
  const data = await res.json();
  const out = data?.choices?.[0]?.message?.content;
  if (!out) throw new Error('Empty response from OpenAI');
  return out.trim();
}

async function translateOllama(text, targetLang, contextLines, activeGlossary, settings) {
  const baseUrl = (settings.ollamaBaseUrl || 'http://localhost:11434').replace(/\/+$/, '');
  const res = await fetchWithTimeout(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: settings.ollamaModel || 'qwen2.5:7b',
      stream: false,
      messages: [
        { role: 'system', content: buildLlmSystemPrompt(targetLang, activeGlossary) },
        { role: 'user', content: buildLlmUserPrompt(text, contextLines) }
      ]
    })
  }, 20000);
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
  const data = await res.json();
  const out = data?.message?.content;
  if (!out) throw new Error('Empty response from Ollama');
  return out.trim();
}

async function callLlamaServer(system, user, settings, timeoutMs, extra = {}) {
  const baseUrl = (settings.llamaBaseUrl || 'http://127.0.0.1:8080').replace(/[/]+$/, '').replace(/[/]v1$/, '');
  const res = await fetchWithTimeout(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(settings.llamaModel ? { model: settings.llamaModel } : {}),
      temperature: 0.2,
      max_tokens: 2048,
      // Reasoning is too slow for live subtitles
      chat_template_kwargs: { enable_thinking: false },
      ...extra,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ]
    })
  }, timeoutMs);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`llama-server HTTP ${res.status}: ${errText.slice(0, 160)}`);
  }
  const data = await res.json();
  const out = String(data?.choices?.[0]?.message?.content || '').replace(/<think>[^]*?<[/]think>/g, '').trim();
  if (!out) throw new Error('Empty response from llama-server');
  return out;
}

async function translateLlama(text, targetLang, contextLines, activeGlossary, settings) {
  return callLlamaServer(
    buildLlmSystemPrompt(targetLang, activeGlossary),
    buildLlmUserPrompt(text, contextLines),
    settings,
    20000
  );
}

async function translateLlmBatch(texts, targetLang, activeGlossary, engine, settings) {
  const variant = targetLang === 'zh-TW' ? 'Traditional Chinese (繁體中文)' : 'Simplified Chinese (简体中文)';
  const sys =
    buildLlmSystemPrompt(targetLang, activeGlossary) +
    `\n5. You will receive a JSON array of ${texts.length} consecutive Japanese subtitle lines.\n` +
    `6. Return ONLY a valid JSON array of exactly ${texts.length} translated ${variant} strings in the exact same order. No markdown fences or extra text.`;
  const userMsg = JSON.stringify(texts);

  let raw = '';
  if (engine === 'gemini') {
    if (!settings.geminiApiKey) throw new Error('Gemini API key is not configured.');
    const model = settings.geminiModel || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.geminiApiKey)}`;
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sys }] },
        contents: [{ role: 'user', parts: [{ text: userMsg }] }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json', ...geminiThinking(model) }
      })
    }, 25000);
    if (!res.ok) throw new Error(`Gemini Batch HTTP ${res.status}`);
    const data = await res.json();
    raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  } else if (engine === 'openai') {
    if (!settings.openaiApiKey) throw new Error('OpenAI API key is not configured.');
    const baseUrl = (settings.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const res = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.openaiApiKey}` },
      body: JSON.stringify({
        model: settings.openaiModel || 'gpt-4o-mini',
        temperature: 0.2,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: userMsg }]
      })
    }, 25000);
    if (!res.ok) throw new Error(`OpenAI Batch HTTP ${res.status}`);
    const data = await res.json();
    raw = data?.choices?.[0]?.message?.content || '';
  } else if (engine === 'ollama') {
    const baseUrl = (settings.ollamaBaseUrl || 'http://localhost:11434').replace(/\/+$/, '');
    const res = await fetchWithTimeout(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.ollamaModel || 'qwen2.5:7b',
        stream: false,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: userMsg }]
      })
    }, 30000);
    if (!res.ok) throw new Error(`Ollama Batch HTTP ${res.status}`);
    const data = await res.json();
    raw = data?.message?.content || '';
  } else if (engine === 'llama') {
    // Small local models otherwise drift into objects or commentary
    const schema = { type: 'array', items: { type: 'string' }, minItems: texts.length, maxItems: texts.length };
    raw = await callLlamaServer(sys, userMsg, settings, 30000, {
      response_format: { type: 'json_schema', json_schema: { name: 'subtitles', strict: true, schema } }
    });
  }

  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const parsed = JSON.parse(cleaned);
  if (!Array.isArray(parsed) || parsed.length !== texts.length) {
    throw new Error('Batch LLM returned mismatched array length');
  }
  if (parsed.some((s) => s !== null && typeof s === 'object')) {
    throw new Error('Batch LLM returned objects instead of strings');
  }
  return parsed.map((s) => String(s || '').trim());
}

function translateOfflineFallback(text, targetLang, activeGlossary) {
  const trimmed = text.trim();
  if (OFFLINE_PHRASEBOOK[trimmed]) {
    let translated = OFFLINE_PHRASEBOOK[trimmed][targetLang] || OFFLINE_PHRASEBOOK[trimmed]['zh-CN'];
    for (const g of activeGlossary) {
      if (trimmed.includes(g.jp) && !translated.includes(g.zh)) {
        if (g.jp === '先輩') translated = translated.replace(/前辈|前輩|学长|學長/g, g.zh);
        if (g.jp === '渋谷') translated = translated.replace(/涩谷|澀谷/g, g.zh);
      }
    }
    return translated;
  }
  if (trimmed.includes('\n')) {
    return trimmed
      .split('\n')
      .map((line) => translateOfflineFallback(line, targetLang, activeGlossary))
      .join('\n');
  }
  let partial = trimmed;
  for (const g of activeGlossary) {
    if (partial.includes(g.jp)) partial = partial.split(g.jp).join(g.zh);
  }
  const tag = targetLang === 'zh-TW' ? '[離線模式] ' : '[离线模式] ';
  return tag + (targetLang === 'zh-TW' ? quickToTraditional(partial) : partial);
}

function buildFallbackChain(preferred) {
  const freeBackups = ['bing', 'mymemory', 'google'];
  const chain = [preferred];
  for (const fb of freeBackups) {
    if (!chain.includes(fb)) chain.push(fb);
  }
  return chain;
}

async function callSingleEngine(engine, text, lang, contextLines, activeGlossary, settings) {
  if (engine === 'bing') return translateBing(text, lang, activeGlossary);
  if (engine === 'mymemory') return translateMyMemory(text, lang, activeGlossary);
  if (engine === 'google') return translateGoogle(text, lang, activeGlossary);
  if (engine === 'gemini') return translateGemini(text, lang, contextLines, activeGlossary, settings);
  if (engine === 'openai') return translateOpenAI(text, lang, contextLines, activeGlossary, settings);
  if (engine === 'ollama') return translateOllama(text, lang, contextLines, activeGlossary, settings);
  if (engine === 'llama') return translateLlama(text, lang, contextLines, activeGlossary, settings);
  return translateBing(text, lang, activeGlossary);
}

async function translateSubtitle({ text, context = [], targetLang, engineOverride, store }) {
  const startedAt = Date.now();
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    return {
      text: '',
      translated: '',
      engine: 'none',
      targetLang: targetLang || 'zh-CN',
      cached: false,
      offlineFallback: false,
      latencyMs: 0
    };
  }

  const settings = store.getSettings(false);
  const lang = targetLang || settings.targetLang || 'zh-CN';
  const engine = engineOverride || settings.engine || 'bing';
  const activeGlossary = getActiveGlossary(store.getGlossary(), lang);

  const cachedEntry = store.getCached(engine, lang, cleanText);
  if (cachedEntry && cachedEntry.translated) {
    return {
      text: cleanText,
      translated: cachedEntry.translated,
      engine,
      targetLang: lang,
      cached: true,
      offlineFallback: false,
      latencyMs: Date.now() - startedAt
    };
  }

  const contextWindow = settings.contextWindow ?? 3;
  const recentContext = Array.isArray(context) && contextWindow > 0 ? context.slice(-contextWindow) : [];
  const chain = buildFallbackChain(engine);

  let translated = '';
  let usedEngine = engine;
  let offlineFallback = false;
  let warning = null;
  let cached = false;
  const errors = [];

  for (const candidate of chain) {
    try {
      // A backup's earlier result is reused only after the preferred engine has failed
      const backupHit = candidate !== engine ? store.getCached(candidate, lang, cleanText) : null;
      cached = Boolean(backupHit);
      translated = backupHit
        ? backupHit.translated
        : await callSingleEngine(candidate, cleanText, lang, recentContext, activeGlossary, settings);
      usedEngine = candidate;
      if (candidate !== engine && errors.length > 0) {
        warning = `${engine} unavailable (${errors[0]}); switched automatically to ${candidate}.`;
      }
      break;
    } catch (err) {
      errors.push(`${candidate}: ${err.message}`);
    }
  }

  if (!translated) {
    translated = translateOfflineFallback(cleanText, lang, activeGlossary);
    usedEngine = 'offline';
    offlineFallback = true;
    warning = `All translation engines unreachable (${errors.join(' | ')}); showing offline preview.`;
  }

  if (!offlineFallback && !cached) {
    store.setCached(usedEngine, lang, cleanText, translated);
  }

  return {
    text: cleanText,
    translated,
    engine: usedEngine,
    targetLang: lang,
    cached,
    offlineFallback,
    warning,
    latencyMs: Date.now() - startedAt
  };
}

async function translatePrewarmBatch({ texts = [], targetLang, engineOverride, store }) {
  const startedAt = Date.now();
  const settings = store.getSettings(false);
  const lang = targetLang || settings.targetLang || 'zh-CN';
  const engine = engineOverride || settings.engine || 'bing';
  const activeGlossary = getActiveGlossary(store.getGlossary(), lang);

  const uniqueTexts = [];
  const seen = new Set();
  for (const raw of texts) {
    const clean = String(raw || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      uniqueTexts.push(clean);
    }
  }

  const map = {};
  const missing = [];
  let cachedCount = 0;

  for (const t of uniqueTexts) {
    const hit = store.getCached(engine, lang, t);
    if (hit && hit.translated) {
      map[t] = hit.translated;
      cachedCount++;
    } else {
      missing.push(t);
    }
  }

  if (missing.length === 0) {
    return { map, cachedCount, translatedCount: 0, engine, targetLang: lang, latencyMs: Date.now() - startedAt };
  }

  // Gentle chunk size (max 15 lines or ~850 chars per request) processed sequentially to avoid 429 bans
  const chunks = [];
  let current = [];
  let charCount = 0;
  for (const line of missing) {
    if (current.length >= 15 || (current.length > 0 && charCount + line.length > 850)) {
      chunks.push(current);
      current = [];
      charCount = 0;
    }
    current.push(line);
    charCount += line.length + 1;
  }
  if (current.length > 0) chunks.push(current);

  let translatedCount = 0;
  let usedEngine = engine;
  let failedCount = 0;

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    let pending = chunk;

    for (const candidate of buildFallbackChain(engine)) {
      if (candidate !== engine) {
        pending = pending.filter((src) => {
          const hit = store.getCached(candidate, lang, src);
          if (!hit || !hit.translated) return true;
          map[src] = hit.translated;
          cachedCount++;
          return false;
        });
        if (pending.length === 0) break;
      }
      try {
        let list;
        if (candidate === 'bing') {
          list = await translateBingBatch(pending, lang, activeGlossary);
        } else if (candidate === 'google') {
          list = await translateGoogleBatch(pending, lang, activeGlossary);
        } else if (candidate === 'mymemory') {
          list = [];
          for (const line of pending) {
            list.push(await translateMyMemory(line, lang, activeGlossary));
          }
        } else {
          list = await translateLlmBatch(pending, lang, activeGlossary, candidate, settings);
        }
        if (list.length !== pending.length) throw new Error('Batch length mismatch');
        pending = pending.filter((src, i) => {
          if (!list[i]) return true;
          map[src] = list[i];
          store.setCached(candidate, lang, src, list[i]);
          translatedCount++;
          return false;
        });
        usedEngine = candidate;
        if (pending.length === 0) break;
      } catch {}
    }
    // Lines that failed stay out of the map so the caller can retry them
    failedCount += pending.length;

    // Gentle pacing between chunks so free APIs never rate-limit
    if (cIdx < chunks.length - 1) {
      await new Promise((r) => setTimeout(r, 450));
    }
  }

  return {
    map,
    cachedCount,
    translatedCount,
    failedCount,
    engine: Object.keys(map).length > 0 ? usedEngine : 'offline',
    targetLang: lang,
    latencyMs: Date.now() - startedAt
  };
}

function prewarmBingAuth() {
  getBingAuth(false).catch(() => {});
}

module.exports = {
  translateSubtitle,
  translatePrewarmBatch,
  prewarmBingAuth,
  translateOfflineFallback,
  applyGlossaryPlaceholders,
  restoreGlossaryPlaceholders,
  getActiveGlossary
};
