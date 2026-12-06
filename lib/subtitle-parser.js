'use strict';

/**
 * Parses Amazon Prime Video TTML2 / DFXP XML, WebVTT (.vtt), and SubRip (.srt)
 * subtitle files into a unified array of cues:
 *   { index: number, startMs: number, endMs: number, start: string, end: string, text: string }
 */

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function parseTimeToMs(raw, tickRate = 10000000) {
  if (!raw) return 0;
  const s = String(raw).trim();

  // TTML tick format: e.g. "12345678t"
  if (/^\d+t$/i.test(s)) {
    const ticks = parseInt(s.slice(0, -1), 10);
    return Math.round((ticks / tickRate) * 1000);
  }

  // Offset time: e.g. "12.5s", "450ms", "2m"
  const offsetMatch = s.match(/^([\d.]+)(h|m|s|ms)$/i);
  if (offsetMatch) {
    const val = parseFloat(offsetMatch[1]);
    const unit = offsetMatch[2].toLowerCase();
    if (unit === 'h') return Math.round(val * 3600000);
    if (unit === 'm') return Math.round(val * 60000);
    if (unit === 's') return Math.round(val * 1000);
    return Math.round(val);
  }

  // Clock time: HH:MM:SS.mmm or HH:MM:SS,mmm or MM:SS.mmm or HH:MM:SS:ff
  const parts = s.replace(',', '.').split(':');
  if (parts.length === 4) {
    // HH:MM:SS:ff (assume 24fps or 30fps, default 24)
    const h = parseInt(parts[0], 10) || 0;
    const m = parseInt(parts[1], 10) || 0;
    const sec = parseInt(parts[2], 10) || 0;
    const frames = parseInt(parts[3], 10) || 0;
    return Math.round((h * 3600 + m * 60 + sec) * 1000 + (frames / 24) * 1000);
  }
  if (parts.length === 3) {
    const h = parseInt(parts[0], 10) || 0;
    const m = parseInt(parts[1], 10) || 0;
    const sec = parseFloat(parts[2]) || 0;
    return Math.round((h * 3600 + m * 60 + sec) * 1000);
  }
  if (parts.length === 2) {
    const m = parseInt(parts[0], 10) || 0;
    const sec = parseFloat(parts[1]) || 0;
    return Math.round((m * 60 + sec) * 1000);
  }
  return 0;
}

function formatMs(ms, sep = ',') {
  const clamped = Math.max(0, Math.round(Number(ms) || 0));
  const hours = Math.floor(clamped / 3600000);
  const minutes = Math.floor((clamped % 3600000) / 60000);
  const seconds = Math.floor((clamped % 60000) / 1000);
  const millis = clamped % 1000;
  return (
    String(hours).padStart(2, '0') + ':' +
    String(minutes).padStart(2, '0') + ':' +
    String(seconds).padStart(2, '0') + sep +
    String(millis).padStart(3, '0')
  );
}

function cleanTtmlInnerText(innerXml) {
  let text = String(innerXml || '');
  // Remove Japanese TTML2 ruby furigana annotations so they don't duplicate kanji readings
  text = text.replace(/<span[^>]*tts:ruby=["']text["'][^>]*>[\s\S]*?<\/span>/gi, '');
  text = text.replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '');
  text = text.replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, '');
  // Convert <br/> tags into newlines
  text = text.replace(/<br\s*\/?>/gi, '\n');
  // Strip remaining XML/HTML tags
  text = text.replace(/<[^>]+>/g, '');
  text = decodeXmlEntities(text);
  return text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function parseTTML(content) {
  const tickRateMatch = content.match(/ttp:tickRate=["'](\d+)["']/i);
  const tickRate = tickRateMatch ? parseInt(tickRateMatch[1], 10) : 10000000;

  const cues = [];
  const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let match;
  while ((match = pRegex.exec(content)) !== null) {
    const attrs = match[1];
    const body = match[2];
    const beginMatch = attrs.match(/\bbegin=["']([^"']+)["']/i);
    const endMatch = attrs.match(/\bend=["']([^"']+)["']/i);
    const durMatch = attrs.match(/\bdur=["']([^"']+)["']/i);

    if (!beginMatch) continue;
    const startMs = parseTimeToMs(beginMatch[1], tickRate);
    let endMs = endMatch ? parseTimeToMs(endMatch[1], tickRate) : startMs + 3000;
    if (!endMatch && durMatch) {
      endMs = startMs + parseTimeToMs(durMatch[1], tickRate);
    }

    const text = cleanTtmlInnerText(body);
    if (!text) continue;

    cues.push({
      index: cues.length + 1,
      startMs,
      endMs,
      start: formatMs(startMs, '.'),
      end: formatMs(endMs, '.'),
      text
    });
  }
  return cues;
}

function parseSRT(content) {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
    if (lines.length < 2) continue;

    let timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;

    const timeParts = lines[timeLineIdx].split('-->');
    if (timeParts.length < 2) continue;

    const startMs = parseTimeToMs(timeParts[0].trim());
    const endMs = parseTimeToMs(timeParts[1].trim().split(/\s+/)[0]);
    const text = lines
      .slice(timeLineIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim();

    if (!text) continue;
    cues.push({
      index: cues.length + 1,
      startMs,
      endMs,
      start: formatMs(startMs, '.'),
      end: formatMs(endMs, '.'),
      text
    });
  }
  return cues;
}

function parseVTT(content) {
  const stripped = content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^WEBVTT[^\n]*\n+/i, '')
    .split(/\n{2,}/)
    // Only a block that starts with the keyword is a comment/style, not dialogue containing it
    .filter((block) => !/^\s*(NOTE|STYLE|REGION)(\s|$)/.test(block))
    .join('\n\n');
  return parseSRT(stripped);
}

function detectFormat(content, filename = '') {
  const ext = String(filename || '').toLowerCase();
  const trimmed = String(content || '').trim();
  if (
    ext.endsWith('.ttml') ||
    ext.endsWith('.ttml2') ||
    ext.endsWith('.dfxp') ||
    ext.endsWith('.xml') ||
    /<tt\b/i.test(trimmed) ||
    /<p\b[^>]*begin=/i.test(trimmed)
  ) {
    return 'ttml';
  }
  if (ext.endsWith('.vtt') || /^WEBVTT/i.test(trimmed)) {
    return 'vtt';
  }
  return 'srt';
}

function parseSubtitles(content, filename = '') {
  const format = detectFormat(content, filename);
  let cues = [];
  if (format === 'ttml') {
    cues = parseTTML(content);
  } else if (format === 'vtt') {
    cues = parseVTT(content);
  } else {
    cues = parseSRT(content);
  }
  return { format, cues };
}

function exportSubtitles(cues, options = {}) {
  const { format = 'srt', mode = 'bilingual' } = options; // format: 'srt' | 'vtt'; mode: 'bilingual' | 'zh-only'
  const sep = format === 'vtt' ? '.' : ',';
  const lines = [];

  if (format === 'vtt') {
    lines.push('WEBVTT\n');
  }

  cues.forEach((cue, i) => {
    const startMs = typeof cue.startMs === 'number' ? cue.startMs : parseTimeToMs(cue.start);
    const endMs = typeof cue.endMs === 'number' ? cue.endMs : parseTimeToMs(cue.end);
    const jp = String(cue.text || cue.jp || '').trim();
    const zh = String(cue.translated || cue.zh || '').trim();

    const body = mode === 'zh-only'
      ? (zh || jp)
      : (zh ? `${zh}\n${jp}` : jp);

    if (format === 'srt') {
      lines.push(String(i + 1));
    }
    lines.push(`${formatMs(startMs, sep)} --> ${formatMs(endMs, sep)}`);
    lines.push(body);
    lines.push('');
  });

  return lines.join('\n');
}

module.exports = {
  parseSubtitles,
  parseTTML,
  parseSRT,
  parseVTT,
  exportSubtitles,
  parseTimeToMs,
  formatMs,
  detectFormat
};
