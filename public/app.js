'use strict';

// --- Built-in Prime Video Simulator Scenes ---
const SIM_SCENES = {
  drama: {
    title: '渋谷の雨 — 第1話「傘の下で」',
    cssClass: 'scene-drama',
    cues: [
      { start: 0, dur: 4, text: '雨が降ってきたみたいだね。' },
      { start: 4, dur: 4, text: '渋谷の駅前、すごい人だよ。' },
      { start: 8, dur: 4, text: '傘、忘れてきちゃった。どうしよう。' },
      { start: 12, dur: 4, text: '大丈夫、僕のが大きいから一緒に入ろう。' },
      { start: 16, dur: 4, text: '先輩、いつも優しいですね。' },
      { start: 20, dur: 4, text: 'そんなことないよ。ほら、終電に遅れるぞ。' },
      { start: 24, dur: 4, text: '待ってください！まだ話したいことがあるんです。' },
      { start: 28, dur: 4, text: 'この雨の音が、ずっと忘れられない気がする。' }
    ]
  },
  anime: {
    title: '暁の刃 — 第12話「夜明けの決戦」',
    cssClass: 'scene-anime',
    cues: [
      { start: 0, dur: 4, text: '夜明けまで、あと三十分しかない。' },
      { start: 4, dur: 4, text: '鬼殺隊の誇りにかけて、一歩も引かない！' },
      { start: 8, dur: 4, text: 'お兄ちゃん、無理はしないで！' },
      { start: 12, dur: 4, text: '心配するな。必ずみんなを守ってみせる。' },
      { start: 16, dur: 4, text: '呼吸を整えろ……今だ、全集中！' },
      { start: 20, dur: 4, text: 'この一撃に、すべてを懸ける！' }
    ]
  },
  food: {
    title: '東京深夜ラーメン紀行 — Ep.3',
    cssClass: 'scene-food',
    cues: [
      { start: 0, dur: 4.5, text: '東京の路地裏に、深夜だけ開く小さなラーメン屋がある。' },
      { start: 4.5, dur: 4.5, text: 'スープは十二時間かけてじっくり煮込まれています。' },
      { start: 9, dur: 4.5, text: '一杯の温もりが、疲れた心をそっと癒やしてくれる。' },
      { start: 13.5, dur: 4.5, text: 'いただきます！うわ、めちゃくちゃ美味しい！' }
    ]
  }
};

const SAMPLE_PRIME_TTML = `<?xml version="1.0" encoding="UTF-8"?>
<tt xml:lang="ja" xmlns="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling" xmlns:ttp="http://www.w3.org/ns/ttml#parameter">
  <body>
    <div>
      <p begin="00:00:01.000" end="00:00:04.200">おはようございます。今日もいい<span tts:ruby="container"><span tts:ruby="base">天気</span><span tts:ruby="text">てんき</span></span>ですね。</p>
      <p begin="00:00:04.500" end="00:00:07.800">本当ですね。そろそろ出発しましょうか。</p>
      <p begin="00:00:08.100" end="00:00:11.000">準備はもうできています。行きましょう！</p>
      <p begin="00:00:11.500" end="00:00:15.200">あ、ちょっと待って。鍵を閉めたか確認するね。</p>
      <p begin="00:00:15.500" end="00:00:19.000">大丈夫、さっき僕が閉めたから安心して。</p>
      <p begin="00:00:19.400" end="00:00:23.000">ありがとう！やっぱり先輩は頼りになりますね。</p>
    </div>
  </body>
</tt>`;

// --- App State ---
const state = {
  settings: null,
  glossary: [],
  vocab: [],
  liveHistory: [],
  studioCues: [],
  studioFormat: '',
  studioFileName: '',
  sim: {
    sceneKey: 'drama',
    cueIdx: 0,
    playing: false,
    timer: null,
    speed: 1,
    context: []
  }
};

// --- Helpers ---
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function showToast(message) {
  const container = $('#toastContainer');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 200);
  }, 2800);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function downloadText(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function engineLabel(engine) {
  const map = {
    bing: 'Bing Free',
    mymemory: 'MyMemory Free',
    google: 'Google Free',
    gemini: 'Gemini AI',
    openai: 'OpenAI / Compatible',
    ollama: 'Local Ollama',
    llama: 'Local llama-server',
    offline: 'Offline Preview'
  };
  return map[engine] || engine || 'Bing Free';
}

// --- Navigation ---
function initNavigation() {
  $$('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      $$('.nav-tab').forEach((b) => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-selected', String(b === btn));
      });
      $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab}`));
    });
  });
}

// --- Settings & Overlay Sync ---
function applySettingsToUI(settings) {
  if (!settings) return;
  state.settings = settings;

  // Header target language switcher
  $$('.lang-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.lang === settings.targetLang);
  });
  $('#simTargetBadge').textContent = settings.targetLang === 'zh-TW' ? 'AUTO → 繁體中文' : 'AUTO → 简体中文';
  $('#activeEngineBadge').textContent = `Engine: ${engineLabel(settings.engine)}`;

  // Overlay Controls
  const ov = settings.overlay || {};
  $('#ovEnabled').checked = ov.enabled !== false;
  $('#ovHideOriginal').checked = Boolean(ov.hideOriginal);
  $('#ovFontSize').value = ov.fontSize ?? 24;
  $('#ovFontSizeVal').textContent = `${ov.fontSize ?? 24}px`;
  const opacityPct = Math.round((ov.bgOpacity ?? 0.72) * 100);
  $('#ovOpacity').value = opacityPct;
  $('#ovOpacityVal').textContent = `${opacityPct}%`;
  $('#ovBottom').value = ov.bottomOffset ?? 56;
  $('#ovBottomVal').textContent = `${ov.bottomOffset ?? 56}px`;

  $$('#ovModeGroup .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === (ov.mode || 'dual'));
  });
  $$('#ovColorSwatches .swatch').forEach((s) => {
    s.classList.toggle('active', s.dataset.color.toLowerCase() === (ov.zhColor || '#ffffff').toLowerCase());
  });

  // Apply to Simulator Overlay
  const overlayEl = $('#simDualOverlay');
  const zhEl = $('#simOverlayZh');
  const jpEl = $('#simOverlayJp');
  overlayEl.style.display = ov.enabled === false ? 'none' : 'block';
  overlayEl.style.bottom = `${ov.bottomOffset ?? 56}px`;
  overlayEl.style.background = `rgba(8, 12, 20, ${ov.bgOpacity ?? 0.72})`;
  zhEl.style.fontSize = `${ov.fontSize ?? 24}px`;
  zhEl.style.color = ov.zhColor || '#ffffff';
  jpEl.style.display = ov.mode === 'zh-only' ? 'none' : 'block';
  $('#nativePrimeCaptions').classList.toggle('hidden-native', Boolean(ov.hideOriginal));

  // Settings View Form
  const radio = $(`input[name="engine"][value="${settings.engine || 'google'}"]`);
  if (radio) radio.checked = true;
  updateProviderFieldsVisibility(settings.engine || 'google');
  $('#geminiApiKey').value = settings.geminiApiKey || '';
  $('#geminiModel').value = settings.geminiModel || 'gemini-2.5-flash';
  $('#openaiApiKey').value = settings.openaiApiKey || '';
  $('#openaiBaseUrl').value = settings.openaiBaseUrl || 'https://api.openai.com/v1';
  $('#openaiModel').value = settings.openaiModel || 'gpt-4o-mini';
  $('#ollamaBaseUrl').value = settings.ollamaBaseUrl || 'http://localhost:11434';
  $('#ollamaModel').value = settings.ollamaModel || 'qwen2.5:7b';
  $('#llamaBaseUrl').value = settings.llamaBaseUrl || 'http://127.0.0.1:8080';
  $('#llamaModel').value = settings.llamaModel || '';
  $('#settingTargetLang').value = settings.targetLang || 'zh-CN';
  $('#settingContextWindow').value = settings.contextWindow ?? 3;
  $('#contextWindowVal').textContent = `${settings.contextWindow ?? 3} lines`;
}

function updateProviderFieldsVisibility(engine) {
  $('#geminiFields').hidden = engine !== 'gemini';
  $('#openaiFields').hidden = engine !== 'openai';
  $('#ollamaFields').hidden = engine !== 'ollama';
  $('#llamaFields').hidden = engine !== 'llama';
}

let overlaySaveTimer = null;
function pushOverlayPatch(overlayPatch) {
  const nextOverlay = { ...(state.settings?.overlay || {}), ...overlayPatch };
  applySettingsToUI({ ...state.settings, overlay: nextOverlay });
  if (overlaySaveTimer) clearTimeout(overlaySaveTimer);
  overlaySaveTimer = setTimeout(async () => {
    try {
      const { settings } = await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ overlay: nextOverlay })
      });
      state.settings = settings;
    } catch (err) {
      showToast(`Sync failed: ${err.message}`);
    }
  }, 150);
}

function initOverlayControls() {
  $$('.lang-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetLang = btn.dataset.lang;
      try {
        const { settings } = await api('/api/settings', {
          method: 'POST',
          body: JSON.stringify({ targetLang })
        });
        applySettingsToUI(settings);
        showToast(targetLang === 'zh-TW' ? 'Switched to Traditional Chinese (繁體中文)' : 'Switched to Simplified Chinese (简体中文)');
        // Re-translate current simulator caption immediately
        const currentJp = $('#simNativeCaption').textContent.trim();
        if (currentJp) translateAndDisplaySimLine(currentJp, false);
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  $('#ovEnabled').addEventListener('change', (e) => pushOverlayPatch({ enabled: e.target.checked }));
  $('#ovHideOriginal').addEventListener('change', (e) => pushOverlayPatch({ hideOriginal: e.target.checked }));
  $('#ovFontSize').addEventListener('input', (e) => pushOverlayPatch({ fontSize: Number(e.target.value) }));
  $('#ovOpacity').addEventListener('input', (e) => pushOverlayPatch({ bgOpacity: Number(e.target.value) / 100 }));
  $('#ovBottom').addEventListener('input', (e) => pushOverlayPatch({ bottomOffset: Number(e.target.value) }));

  $$('#ovModeGroup .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => pushOverlayPatch({ mode: btn.dataset.mode }));
  });

  $$('#ovColorSwatches .swatch').forEach((btn) => {
    btn.addEventListener('click', () => pushOverlayPatch({ zhColor: btn.dataset.color }));
  });
}

// --- Prime Video Simulator ---
function getActiveScene() {
  return SIM_SCENES[state.sim.sceneKey] || SIM_SCENES.drama;
}

function getSceneDuration(scene) {
  const last = scene.cues[scene.cues.length - 1];
  return last ? last.start + last.dur : 20;
}

function updateSimProgressUI() {
  const scene = getActiveScene();
  const cue = scene.cues[state.sim.cueIdx] || scene.cues[0];
  const total = getSceneDuration(scene);
  const pct = total > 0 ? Math.min(100, ((cue.start + cue.dur * 0.5) / total) * 100) : 0;
  $('#simScrubberFill').style.width = `${pct}%`;
  $('#simTimeReadout').textContent = `${formatClock(cue.start)} / ${formatClock(total)}`;
}

async function translateAndDisplaySimLine(jpText, pushToLive = true) {
  const scene = getActiveScene();
  const cue = scene.cues[state.sim.cueIdx];
  $('#simNativeCaption').textContent = jpText;
  $('#simOverlayJp').textContent = jpText;
  $('#simOverlayZh').textContent = '翻译中…';

  try {
    const res = await api('/api/translate', {
      method: 'POST',
      body: JSON.stringify({
        text: jpText,
        context: state.sim.context.slice(-3),
        source: 'simulator',
        title: scene.title,
        timestamp: cue ? formatClock(cue.start) : '',
        pushToLive
      })
    });
    $('#simOverlayZh').textContent = res.translated || jpText;
    state.sim.context.push(jpText);
    if (state.sim.context.length > 6) state.sim.context.shift();
    refreshHealthStats();
  } catch (err) {
    $('#simOverlayZh').textContent = `Translation error: ${err.message}`;
  }
}

function playSimCue(idx) {
  const scene = getActiveScene();
  if (idx < 0) idx = scene.cues.length - 1;
  if (idx >= scene.cues.length) {
    stopSimulator();
    state.sim.cueIdx = 0;
    updateSimProgressUI();
    return;
  }
  state.sim.cueIdx = idx;
  updateSimProgressUI();
  const cue = scene.cues[idx];
  translateAndDisplaySimLine(cue.text, true);

  if (state.sim.playing) {
    const ms = Math.max(1200, (cue.dur * 1000) / state.sim.speed);
    state.sim.timer = setTimeout(() => playSimCue(state.sim.cueIdx + 1), ms);
  }
}

function startSimulator() {
  if (state.sim.playing) return;
  state.sim.playing = true;
  $('#simPlayBtn').textContent = '⏸';
  playSimCue(state.sim.cueIdx);
}

function stopSimulator() {
  state.sim.playing = false;
  $('#simPlayBtn').textContent = '▶';
  if (state.sim.timer) {
    clearTimeout(state.sim.timer);
    state.sim.timer = null;
  }
}

function selectScene(sceneKey) {
  stopSimulator();
  state.sim.sceneKey = sceneKey;
  state.sim.cueIdx = 0;
  state.sim.context = [];
  const scene = getActiveScene();
  $('#simShowTitle').textContent = scene.title;
  $('#cinemaBackdrop').className = `cinema-backdrop ${scene.cssClass}`;
  $$('#sceneSelector .scene-chip').forEach((c) => {
    c.classList.toggle('active', c.dataset.scene === sceneKey);
  });
  updateSimProgressUI();
  translateAndDisplaySimLine(scene.cues[0].text, false);
}

function initSimulator() {
  $$('#sceneSelector .scene-chip').forEach((chip) => {
    chip.addEventListener('click', () => selectScene(chip.dataset.scene));
  });

  $('#simPlayBtn').addEventListener('click', () => {
    if (state.sim.playing) stopSimulator();
    else startSimulator();
  });

  $('#simPrevBtn').addEventListener('click', () => {
    if (state.sim.timer) clearTimeout(state.sim.timer);
    playSimCue(Math.max(0, state.sim.cueIdx - 1));
  });

  $('#simNextBtn').addEventListener('click', () => {
    if (state.sim.timer) clearTimeout(state.sim.timer);
    const scene = getActiveScene();
    playSimCue((state.sim.cueIdx + 1) % scene.cues.length);
  });

  $('#simSpeedSelect').addEventListener('change', (e) => {
    state.sim.speed = parseFloat(e.target.value) || 1;
  });

  $('#simScrubber').addEventListener('click', (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const scene = getActiveScene();
    const targetIdx = Math.min(scene.cues.length - 1, Math.floor(ratio * scene.cues.length));
    if (state.sim.timer) clearTimeout(state.sim.timer);
    playSimCue(targetIdx);
  });

  $('#quickTestForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#quickTestInput');
    const jp = input.value.trim();
    if (!jp) return;
    stopSimulator();
    await translateAndDisplaySimLine(jp, true);
    input.value = '';
  });
}

// --- Live Transcript & SSE ---
function renderTranscript() {
  const list = $('#transcriptList');
  $('#transcriptCount').textContent = `${state.liveHistory.length} lines`;

  if (state.liveHistory.length === 0) {
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">字幕</div>
        <p>No live subtitles captured yet.</p>
        <p class="muted-text">Press <strong>Play</strong> on the simulator or open a Japanese show on Amazon Prime Video with the extension enabled.</p>
      </div>`;
    return;
  }

  // Show newest first
  const items = [...state.liveHistory].reverse();
  list.innerHTML = items.map((entry) => {
    const badgeClass = entry.offlineFallback
      ? 'pill-amber'
      : entry.cached
        ? 'pill-green'
        : 'pill-cyan';
    const badgeText = entry.offlineFallback
      ? 'offline preview'
      : entry.cached
        ? `cached · ${entry.latencyMs ?? 0}ms`
        : `${entry.engine || 'google'} · ${entry.latencyMs ?? 0}ms`;

    return `
      <div class="transcript-item" data-id="${escapeHtml(entry.id)}">
        <div class="transcript-item-head">
          <div class="transcript-meta">
            <span>${escapeHtml(entry.timestamp || new Date(entry.createdAt || Date.now()).toLocaleTimeString())}</span>
            <span class="pill ${badgeClass}">${escapeHtml(badgeText)}</span>
          </div>
          <button class="bookmark-btn" data-bookmark-id="${escapeHtml(entry.id)}" title="Save to Vocabulary Notebook">★ Save</button>
        </div>
        <div class="transcript-zh">${escapeHtml(entry.zh)}</div>
        <div class="transcript-jp">${escapeHtml(entry.jp)}</div>
      </div>`;
  }).join('');

  list.querySelectorAll('[data-bookmark-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const entry = state.liveHistory.find((h) => h.id === btn.dataset.bookmarkId);
      if (!entry) return;
      try {
        const { vocab } = await api('/api/vocab', {
          method: 'POST',
          body: JSON.stringify({
            jp: entry.jp,
            zh: entry.zh,
            targetLang: entry.targetLang,
            showTitle: entry.title || 'Prime Video',
            timestamp: entry.timestamp || ''
          })
        });
        state.vocab = vocab;
        renderVocab();
        showToast('Saved to Vocabulary Notebook');
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function updateBridgePill(bridges) {
  const pill = $('#bridgeStatusPill');
  const text = $('#bridgeStatusText');
  const detail = $('#bridgeHealthDetail');
  if (Array.isArray(bridges) && bridges.length > 0) {
    const latest = bridges[0];
    pill.classList.remove('status-idle');
    pill.classList.add('status-connected');
    text.textContent = `Prime Connected · ${latest.title.slice(0, 22)}`;
    if (detail) detail.textContent = `Active Bridge (${latest.kind}): ${latest.title}`;
  } else {
    pill.classList.add('status-idle');
    pill.classList.remove('status-connected');
    text.textContent = 'Waiting for Prime Video';
    if (detail) detail.textContent = `Server ready at ${location.origin} — no Prime Video tab connected yet.`;
  }
}

function initSSE() {
  const es = new EventSource('/api/live/stream');
  es.addEventListener('connected', (e) => {
    const data = JSON.parse(e.data);
    updateBridgePill(data.bridges);
  });
  es.addEventListener('bridge_status', (e) => {
    const data = JSON.parse(e.data);
    updateBridgePill(data.bridges);
  });
  es.addEventListener('settings_updated', (e) => {
    applySettingsToUI(JSON.parse(e.data));
  });
  es.addEventListener('subtitle', (e) => {
    const entry = JSON.parse(e.data);
    state.liveHistory.push(entry);
    if (state.liveHistory.length > 300) state.liveHistory.shift();
    renderTranscript();
    // If caption came from real Prime Video extension/userscript, mirror it onto the preview overlay too!
    if (entry.source && entry.source !== 'simulator') {
      $('#simNativeCaption').textContent = entry.jp;
      $('#simOverlayJp').textContent = entry.jp;
      $('#simOverlayZh').textContent = entry.zh;
      if (entry.title) $('#simShowTitle').textContent = entry.title;
    }
  });
  es.addEventListener('history_cleared', () => {
    state.liveHistory = [];
    renderTranscript();
  });
}

function initTranscriptActions() {
  $('#clearLiveBtn').addEventListener('click', async () => {
    await api('/api/live/history', { method: 'DELETE' });
    state.liveHistory = [];
    renderTranscript();
    showToast('Live transcript cleared');
  });

  $('#exportLiveSrtBtn').addEventListener('click', async () => {
    if (state.liveHistory.length === 0) {
      showToast('No live subtitles to export yet');
      return;
    }
    const cues = state.liveHistory.map((item, i) => ({
      index: i + 1,
      startMs: i * 4000,
      endMs: (i + 1) * 4000 - 200,
      text: item.jp,
      translated: item.zh
    }));
    const { content } = await api('/api/subtitles/export', {
      method: 'POST',
      body: JSON.stringify({ cues, format: 'srt', mode: 'bilingual' })
    });
    downloadText('prime-live-bilingual.srt', content);
    showToast('Exported bilingual SRT');
  });
}

// --- View 2: Subtitle File Studio ---
function renderStudioTable() {
  const hasCues = state.studioCues.length > 0;
  $('#studioToolbar').hidden = !hasCues;
  $('#studioTableWrap').hidden = !hasCues;
  if (!hasCues) return;

  $('#studioFormatBadge').textContent = (state.studioFormat || 'SRT').toUpperCase();
  $('#studioCueCount').textContent = `${state.studioCues.length} cues`;
  $('#studioFileName').textContent = state.studioFileName;

  const hasTranslations = state.studioCues.some((c) => Boolean(c.translated));
  $('#exportBilingualSrtBtn').disabled = !hasTranslations;
  $('#exportZhSrtBtn').disabled = !hasTranslations;
  $('#exportVttBtn').disabled = !hasTranslations;

  const tbody = $('#studioTableBody');
  tbody.innerHTML = state.studioCues.map((cue, idx) => `
    <tr>
      <td>${idx + 1}</td>
      <td class="cue-time">${escapeHtml(cue.start)} →<br/>${escapeHtml(cue.end)}</td>
      <td>${escapeHtml(cue.text)}</td>
      <td>
        <input
          type="text"
          class="cue-zh-input"
          data-cue-idx="${idx}"
          value="${escapeHtml(cue.translated || '')}"
          placeholder="Click 'Auto-Translate All' or type Chinese..."
        />
      </td>
    </tr>`).join('');

  tbody.querySelectorAll('.cue-zh-input').forEach((input) => {
    input.addEventListener('input', (e) => {
      const idx = Number(e.target.dataset.cueIdx);
      if (state.studioCues[idx]) {
        state.studioCues[idx].translated = e.target.value;
      }
    });
  });
}

async function loadSubtitleContent(content, filename) {
  try {
    const parsed = await api('/api/subtitles/parse', {
      method: 'POST',
      body: JSON.stringify({ content, filename })
    });
    if (!parsed.cues || parsed.cues.length === 0) {
      showToast('No subtitle cues found in file');
      return;
    }
    state.studioCues = parsed.cues;
    state.studioFormat = parsed.format;
    state.studioFileName = filename;
    renderStudioTable();
    showToast(`Parsed ${parsed.cues.length} cues (${parsed.format.toUpperCase()})`);
  } catch (err) {
    showToast(`Parse failed: ${err.message}`);
  }
}

function initStudio() {
  const dropzone = $('#subtitleDropzone');
  const fileInput = $('#subtitleFileInput');

  $('#loadSampleTtmlBtn').addEventListener('click', () => {
    loadSubtitleContent(SAMPLE_PRIME_TTML, 'prime-video-sample.ttml');
  });

  fileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    await loadSubtitleContent(text, file.name);
    fileInput.value = '';
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    const text = await file.text();
    await loadSubtitleContent(text, file.name);
  });

  $('#batchTranslateBtn').addEventListener('click', async () => {
    if (state.studioCues.length === 0) return;
    const btn = $('#batchTranslateBtn');
    const progressWrap = $('#studioProgressWrap');
    const progressFill = $('#studioProgressFill');
    const progressLabel = $('#studioProgressLabel');

    btn.disabled = true;
    progressWrap.hidden = false;
    progressFill.style.width = '0%';
    progressLabel.textContent = '0%';

    const rollingContext = [];
    const cues = state.studioCues;
    let failed = 0;
    let failedInARow = 0;
    try {
      for (let i = 0; i < cues.length; i++) {
        if (state.studioCues !== cues) throw new Error('another file was loaded');
        const cue = cues[i];
        const res = await api('/api/translate', {
          method: 'POST',
          body: JSON.stringify({
            text: cue.text,
            context: rollingContext.slice(-3),
            targetLang: state.settings?.targetLang || 'zh-CN',
            pushToLive: false
          })
        });
        if (res.offlineFallback) {
          // Not a real translation: leave the cue as it was
          failed++;
          if (++failedInARow >= 3) throw new Error('all translation engines are unreachable');
        } else {
          failedInARow = 0;
          cue.translated = res.translated;
        }
        rollingContext.push(cue.text);

        const pct = Math.round(((i + 1) / cues.length) * 100);
        progressFill.style.width = `${pct}%`;
        progressLabel.textContent = `${pct}%`;

        const input = $(`.cue-zh-input[data-cue-idx="${i}"]`);
        if (input && state.studioCues === cues) input.value = cue.translated || '';
      }
      refreshHealthStats();
      showToast(
        failed > 0
          ? `Translated ${cues.length - failed} of ${cues.length} subtitles; ${failed} failed`
          : `Translated ${cues.length} subtitles!`
      );
    } catch (err) {
      showToast(`Batch translation stopped: ${err.message}`);
    } finally {
      renderStudioTable();
      btn.disabled = false;
    }
  });

  async function exportStudio(format, mode, suffix) {
    const { content } = await api('/api/subtitles/export', {
      method: 'POST',
      body: JSON.stringify({ cues: state.studioCues, format, mode })
    });
    const base = (state.studioFileName || 'prime-subtitles').replace(/\.[^.]+$/, '');
    downloadText(`${base}-${suffix}.${format}`, content);
    showToast(`Downloaded ${base}-${suffix}.${format}`);
  }

  $('#exportBilingualSrtBtn').addEventListener('click', () => exportStudio('srt', 'bilingual', 'jp-zh'));
  $('#exportZhSrtBtn').addEventListener('click', () => exportStudio('srt', 'zh-only', 'zh'));
  $('#exportVttBtn').addEventListener('click', () => exportStudio('vtt', 'bilingual', 'jp-zh'));
}

// --- View 3: Glossary & Vocabulary ---
function renderGlossary() {
  const list = $('#glossaryList');
  if (!state.glossary.length) {
    list.innerHTML = `<div class="empty-state"><p>No glossary rules yet.</p></div>`;
    return;
  }
  list.innerHTML = state.glossary.map((g) => `
    <div class="list-row">
      <div class="list-row-main">
        <div class="list-row-title">
          <span>${escapeHtml(g.jp)}</span>
          <span class="arrow-sep">→</span>
          <span>${escapeHtml(g.zhCN)}</span>
          ${g.zhTW && g.zhTW !== g.zhCN ? `<span class="muted-text"> / ${escapeHtml(g.zhTW)}</span>` : ''}
        </div>
        ${g.note ? `<div class="muted-text">${escapeHtml(g.note)}</div>` : ''}
      </div>
      <div class="btn-row">
        <label class="checkbox-row">
          <input type="checkbox" data-gl-toggle="${escapeHtml(g.id)}" ${g.enabled ? 'checked' : ''} />
          <span class="muted-text">On</span>
        </label>
        <button class="btn btn-ghost btn-sm" data-gl-del="${escapeHtml(g.id)}">Delete</button>
      </div>
    </div>`).join('');

  list.querySelectorAll('[data-gl-toggle]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const { glossary } = await api(`/api/glossary/${encodeURIComponent(cb.dataset.glToggle)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: cb.checked })
      });
      state.glossary = glossary;
    });
  });

  list.querySelectorAll('[data-gl-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const { glossary } = await api(`/api/glossary/${encodeURIComponent(btn.dataset.glDel)}`, {
        method: 'DELETE'
      });
      state.glossary = glossary;
      renderGlossary();
      showToast('Glossary term removed');
    });
  });
}

function renderVocab() {
  const list = $('#vocabList');
  if (!state.vocab.length) {
    list.innerHTML = `
      <div class="empty-state">
        <p>No saved lines yet.</p>
        <p class="muted-text">Click <strong>★ Save</strong> on any line in the Live Transcript.</p>
      </div>`;
    return;
  }
  list.innerHTML = state.vocab.map((v) => `
    <div class="list-row">
      <div class="list-row-main">
        <div class="list-row-title">${escapeHtml(v.jp)}</div>
        <div style="color:#7dd3fc;font-size:13.5px">${escapeHtml(v.zh)}</div>
        <div class="muted-text">${escapeHtml(v.showTitle || 'Prime Video')} ${v.timestamp ? `· ${escapeHtml(v.timestamp)}` : ''}</div>
      </div>
      <button class="btn btn-ghost btn-sm" data-vocab-del="${escapeHtml(v.id)}">Remove</button>
    </div>`).join('');

  list.querySelectorAll('[data-vocab-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const { vocab } = await api(`/api/vocab/${encodeURIComponent(btn.dataset.vocabDel)}`, {
        method: 'DELETE'
      });
      state.vocab = vocab;
      renderVocab();
    });
  });
}

function initGlossaryAndVocab() {
  $('#glossaryForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const jp = $('#glJp').value.trim();
    const zhCN = $('#glZhCN').value.trim();
    const zhTW = $('#glZhTW').value.trim() || zhCN;
    const note = $('#glNote').value.trim();
    if (!jp || !zhCN) return;
    try {
      const { glossary } = await api('/api/glossary', {
        method: 'POST',
        body: JSON.stringify({ jp, zhCN, zhTW, note, enabled: true })
      });
      state.glossary = glossary;
      renderGlossary();
      e.target.reset();
      showToast(`Added glossary rule: ${jp} → ${zhCN}`);
    } catch (err) {
      showToast(err.message);
    }
  });

  $('#exportAnkiBtn').addEventListener('click', () => {
    if (!state.vocab.length) {
      showToast('Vocabulary notebook is empty');
      return;
    }
    const csvCell = (val) => `"${String(val || '').replace(/"/g, '""')}"`;
    const rows = ['Japanese,Chinese,Show,Timestamp'];
    state.vocab.forEach((v) => {
      rows.push([csvCell(v.jp), csvCell(v.zh), csvCell(v.showTitle), csvCell(v.timestamp)].join(','));
    });
    downloadText('prime-jp-zh-anki.csv', '\uFEFF' + rows.join('\n'), 'text/csv;charset=utf-8');
    showToast('Exported Anki CSV');
  });
}

// --- View 4: Connect Prime Video ---
async function initConnectView() {
  try {
    const info = await api('/api/extension/info');
    $('#extensionPathCode').textContent = info.extensionPath;
    $('#supportedDomains').innerHTML = (info.supportedDomains || [])
      .map((d) => `<span class="pill pill-muted">${escapeHtml(d)}</span>`)
      .join('');
  } catch {}

  $('#copyExtPathBtn').addEventListener('click', async () => {
    const text = $('#extensionPathCode').textContent;
    await navigator.clipboard.writeText(text).catch(() => {});
    showToast('Copied Chrome Extension folder path');
  });

  $('#copyUserscriptBtn').addEventListener('click', async () => {
    const res = await fetch('/api/userscript/prime-jp-zh.user.js');
    const code = await res.text();
    await navigator.clipboard.writeText(code).catch(() => {});
    showToast('Userscript copied to clipboard');
  });

  $('#simulateBridgeBtn').addEventListener('click', async () => {
    await api('/api/bridge/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        bridgeId: 'prime-test-tab',
        kind: 'chrome-extension',
        title: 'Amazon Prime Video · Test Episode',
        url: 'https://www.primevideo.com/detail/test'
      })
    });
    await api('/api/translate', {
      method: 'POST',
      body: JSON.stringify({
        text: '先輩、いつも優しいですね。',
        source: 'chrome-extension',
        title: 'Amazon Prime Video · Test Episode',
        timestamp: '12:34',
        pushToLive: true
      })
    });
    showToast('Simulated Prime Video caption received!');
  });
}

// --- View 5: Settings ---
async function refreshHealthStats() {
  try {
    const health = await api('/api/health');
    $('#cacheCountVal').textContent = String(health.cacheCount ?? 0);
    updateBridgePill(health.bridges);
  } catch {}
}

function initSettingsView() {
  $$('input[name="engine"]').forEach((radio) => {
    radio.addEventListener('change', () => updateProviderFieldsVisibility(radio.value));
  });

  $('#settingContextWindow').addEventListener('input', (e) => {
    $('#contextWindowVal').textContent = `${e.target.value} lines`;
  });

  $('#settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const engine = $('input[name="engine"]:checked')?.value || 'google';
    const payload = {
      engine,
      targetLang: $('#settingTargetLang').value,
      contextWindow: Number($('#settingContextWindow').value),
      geminiApiKey: $('#geminiApiKey').value.trim(),
      geminiModel: $('#geminiModel').value.trim(),
      openaiApiKey: $('#openaiApiKey').value.trim(),
      openaiBaseUrl: $('#openaiBaseUrl').value.trim(),
      openaiModel: $('#openaiModel').value.trim(),
      ollamaBaseUrl: $('#ollamaBaseUrl').value.trim(),
      ollamaModel: $('#ollamaModel').value.trim(),
      llamaBaseUrl: $('#llamaBaseUrl').value.trim(),
      llamaModel: $('#llamaModel').value.trim()
    };
    try {
      const { settings } = await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      applySettingsToUI(settings);
      showToast(`Settings saved (${engineLabel(settings.engine)})`);
    } catch (err) {
      showToast(`Failed to save settings: ${err.message}`);
    }
  });

  $('#clearCacheBtn').addEventListener('click', async () => {
    await api('/api/cache', { method: 'DELETE' });
    $('#cacheCountVal').textContent = '0';
    showToast('Translation cache cleared');
  });
}

// --- Bootstrap ---
async function bootstrap() {
  initNavigation();
  initOverlayControls();
  initSimulator();
  initTranscriptActions();
  initStudio();
  initGlossaryAndVocab();
  initConnectView();
  initSettingsView();

  try {
    const [settingsRes, glossaryRes, vocabRes, historyRes] = await Promise.all([
      api('/api/settings'),
      api('/api/glossary'),
      api('/api/vocab'),
      api('/api/live/history')
    ]);
    applySettingsToUI(settingsRes.settings);
    state.glossary = glossaryRes.glossary || [];
    state.vocab = vocabRes.vocab || [];
    state.liveHistory = historyRes.history || [];
    renderGlossary();
    renderVocab();
    renderTranscript();
    await refreshHealthStats();
    initSSE();
    // Load initial simulator preview translation without polluting live history
    selectScene('drama');
  } catch (err) {
    showToast(`Failed to connect to local backend: ${err.message}`);
  }
}

bootstrap();
