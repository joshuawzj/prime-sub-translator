'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const DEFAULT_SETTINGS = {
  engine: 'bing', // 'bing' | 'mymemory' | 'google' | 'gemini' | 'openai' | 'ollama' | 'llama'
  targetLang: 'zh-CN', // 'zh-CN' | 'zh-TW'
  contextWindow: 3,
  geminiApiKey: '',
  geminiModel: 'gemini-2.5-flash',
  openaiApiKey: '',
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiModel: 'gpt-4o-mini',
  ollamaBaseUrl: 'http://localhost:11434',
  ollamaModel: 'qwen2.5:7b',
  llamaBaseUrl: 'http://127.0.0.1:8080',
  llamaModel: '', // blank = whichever model llama-server has loaded
  overlay: {
    enabled: true,
    mode: 'dual', // 'dual' | 'zh-only'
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

const DEFAULT_GLOSSARY = [
  { id: 'g-1', jp: '先輩', zhCN: '前辈', zhTW: '前輩', note: 'Senior / upperclassman', enabled: true },
  { id: 'g-2', jp: 'お兄ちゃん', zhCN: '哥哥', zhTW: '哥哥', note: 'Older brother', enabled: true },
  { id: 'g-3', jp: '渋谷', zhCN: '涩谷', zhTW: '澀谷', note: 'Shibuya, Tokyo', enabled: true },
  { id: 'g-4', jp: '鬼殺隊', zhCN: '鬼杀队', zhTW: '鬼殺隊', note: 'Demon Slayer Corps', enabled: true }
];

function deepMergeSettings(base, override) {
  const merged = { ...base, ...(override || {}) };
  merged.overlay = { ...base.overlay, ...((override && override.overlay) || {}) };
  return merged;
}

class Store {
  constructor(filePath = STATE_FILE) {
    this.filePath = filePath;
    this.state = {
      settings: deepMergeSettings(DEFAULT_SETTINGS, {}),
      glossary: DEFAULT_GLOSSARY.map((item) => ({ ...item })),
      vocab: [],
      cache: {},
      liveHistory: []
    };
    this._saveTimer = null;
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        this.state.settings = deepMergeSettings(DEFAULT_SETTINGS, parsed.settings);
        if (Array.isArray(parsed.glossary)) this.state.glossary = parsed.glossary;
        if (Array.isArray(parsed.vocab)) this.state.vocab = parsed.vocab;
        if (parsed.cache && typeof parsed.cache === 'object') this.state.cache = parsed.cache;
        if (Array.isArray(parsed.liveHistory)) this.state.liveHistory = parsed.liveHistory.slice(-200);
      }
    } catch (err) {
      console.warn('[store] Failed to load state.json, starting fresh:', err.message);
      // Keep the unreadable file: the next save would otherwise overwrite it
      try {
        const backup = `${this.filePath}.corrupt-${Date.now()}`;
        fs.copyFileSync(this.filePath, backup);
        console.warn('[store] Backed up the old file to', backup);
      } catch {}
    }
  }

  scheduleSave() {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 150);
  }

  saveNow() {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      // Write then rename, so a crash mid-write cannot corrupt the real file
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.error('[store] Failed to save state:', err.message);
    }
  }

  getSettings(maskKeys = false) {
    const settings = deepMergeSettings(DEFAULT_SETTINGS, this.state.settings);
    if (maskKeys) {
      return {
        ...settings,
        hasGeminiKey: Boolean(settings.geminiApiKey),
        hasOpenaiKey: Boolean(settings.openaiApiKey),
        geminiApiKey: settings.geminiApiKey ? '••••••••' + settings.geminiApiKey.slice(-4) : '',
        openaiApiKey: settings.openaiApiKey ? '••••••••' + settings.openaiApiKey.slice(-4) : ''
      };
    }
    return settings;
  }

  updateSettings(patch) {
    const next = { ...patch };
    // Preserve existing secrets if frontend sends masked placeholder
    if (typeof next.geminiApiKey === 'string' && next.geminiApiKey.startsWith('••••')) {
      delete next.geminiApiKey;
    }
    if (typeof next.openaiApiKey === 'string' && next.openaiApiKey.startsWith('••••')) {
      delete next.openaiApiKey;
    }
    // Never send a saved key to a new address
    const trimUrl = (u) => String(u || '').trim().replace(/\/+$/, '');
    const current = this.state.settings;
    if (
      next.openaiBaseUrl !== undefined &&
      trimUrl(next.openaiBaseUrl) !== trimUrl(current.openaiBaseUrl) &&
      current.openaiApiKey &&
      next.openaiApiKey === undefined
    ) {
      throw Object.assign(new Error('Re-enter the OpenAI API key when changing its Base URL.'), { status: 400 });
    }
    this.state.settings = deepMergeSettings(current, next);
    this.scheduleSave();
    return this.getSettings(true);
  }

  // Translation Cache
  getCacheKey(engine, targetLang, text, glossaryHash = '') {
    return `${engine}|${targetLang}|${glossaryHash}|${text.trim()}`;
  }

  getGlossaryHash() {
    const active = this.state.glossary
      .filter((g) => g.enabled)
      .map((g) => `${g.jp}=${g.zhCN}/${g.zhTW}`)
      .sort()
      .join(';');
    return crypto.createHash('md5').update(active).digest('hex').slice(0, 8);
  }

  // Changes whenever already-translated lines may be out of date (glossary or engine)
  getCacheVersion() {
    const s = this.getSettings(false);
    // Bump 'v2' to make the extension drop translations it already holds
    return ['v2', this.getGlossaryHash(), s.engine, s.geminiModel, s.openaiModel, s.ollamaModel, s.llamaBaseUrl, s.llamaModel].join('|');
  }

  getCached(engine, targetLang, text) {
    const key = this.getCacheKey(engine, targetLang, text, this.getGlossaryHash());
    return this.state.cache[key] || null;
  }

  setCached(engine, targetLang, text, translated) {
    const key = this.getCacheKey(engine, targetLang, text, this.getGlossaryHash());
    // Cap cache size at 5000 entries
    const keys = Object.keys(this.state.cache);
    if (keys.length >= 5000) {
      delete this.state.cache[keys[0]];
    }
    this.state.cache[key] = {
      translated,
      updatedAt: Date.now()
    };
    this.scheduleSave();
  }

  clearCache() {
    this.state.cache = {};
    this.scheduleSave();
  }

  getCacheCount() {
    return Object.keys(this.state.cache).length;
  }

  // Glossary
  getGlossary() {
    return this.state.glossary;
  }

  addGlossary({ jp, zhCN, zhTW, note = '', enabled = true }) {
    const cleanJp = String(jp || '').trim();
    const cleanCN = String(zhCN || '').trim();
    const cleanTW = String(zhTW || cleanCN).trim();
    if (!cleanJp || !cleanCN) {
      throw new Error('Japanese term and Chinese translation are required.');
    }
    const existing = this.state.glossary.find((g) => g.jp === cleanJp);
    if (existing) {
      existing.zhCN = cleanCN;
      existing.zhTW = cleanTW;
      existing.note = String(note || '').trim();
      existing.enabled = Boolean(enabled);
      this.scheduleSave();
      return existing;
    }
    const item = {
      id: 'g-' + crypto.randomBytes(4).toString('hex'),
      jp: cleanJp,
      zhCN: cleanCN,
      zhTW: cleanTW,
      note: String(note || '').trim(),
      enabled: Boolean(enabled)
    };
    this.state.glossary.unshift(item);
    this.scheduleSave();
    return item;
  }

  toggleGlossary(id, enabled) {
    const item = this.state.glossary.find((g) => g.id === id);
    if (!item) return null;
    item.enabled = Boolean(enabled);
    this.scheduleSave();
    return item;
  }

  deleteGlossary(id) {
    const before = this.state.glossary.length;
    this.state.glossary = this.state.glossary.filter((g) => g.id !== id);
    if (this.state.glossary.length !== before) {
      this.scheduleSave();
      return true;
    }
    return false;
  }

  // Saved Vocabulary Notebook
  getVocab() {
    return this.state.vocab;
  }

  addVocab({ jp, zh, targetLang = 'zh-CN', showTitle = '', timestamp = '', note = '' }) {
    const cleanJp = String(jp || '').trim();
    const cleanZh = String(zh || '').trim();
    if (!cleanJp) throw new Error('Japanese text is required.');
    const item = {
      id: 'v-' + crypto.randomBytes(4).toString('hex'),
      jp: cleanJp,
      zh: cleanZh,
      targetLang,
      showTitle: String(showTitle || '').trim(),
      timestamp: String(timestamp || '').trim(),
      note: String(note || '').trim(),
      createdAt: new Date().toISOString()
    };
    this.state.vocab.unshift(item);
    this.scheduleSave();
    return item;
  }

  deleteVocab(id) {
    const before = this.state.vocab.length;
    this.state.vocab = this.state.vocab.filter((v) => v.id !== id);
    if (this.state.vocab.length !== before) {
      this.scheduleSave();
      return true;
    }
    return false;
  }

  // Live Transcript History
  getLiveHistory() {
    return this.state.liveHistory;
  }

  appendLiveEntry(entry) {
    const record = {
      id: 'live-' + crypto.randomBytes(4).toString('hex'),
      ...entry,
      createdAt: new Date().toISOString()
    };
    this.state.liveHistory.push(record);
    if (this.state.liveHistory.length > 300) {
      this.state.liveHistory = this.state.liveHistory.slice(-300);
    }
    this.scheduleSave();
    return record;
  }

  clearLiveHistory() {
    this.state.liveHistory = [];
    this.scheduleSave();
  }
}

module.exports = {
  Store,
  DEFAULT_SETTINGS,
  DEFAULT_GLOSSARY
};
