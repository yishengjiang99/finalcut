// Short, human-readable names for edit results in Project Media / Library.
// Raw FFmpeg explanations and "Processed video (…)" strings become labels like
// "Trimmed 0–10s" or "Joined 2 clips", then deduplicated.

const EN_DASH = '–';

const titleCase = (value) => {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export function formatSeconds(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const rounded = Math.round(value * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : String(rounded);
  }
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return formatSeconds(Number(raw));
  const hms = /^(\d+):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?$/.exec(raw);
  if (hms) {
    const seconds = hms[3] != null
      ? (Number(hms[1]) * 3600) + (Number(hms[2]) * 60) + Number(hms[3])
      : (Number(hms[1]) * 60) + Number(hms[2]);
    return formatSeconds(seconds);
  }
  const n = Number(raw);
  return Number.isFinite(n) ? formatSeconds(n) : raw;
}

export function formatRange(start, end) {
  const a = formatSeconds(start);
  const b = formatSeconds(end);
  if (a == null && b == null) return '';
  if (a == null) return `${b}s`;
  if (b == null) return `${a}s`;
  return `${a}${EN_DASH}${b}s`;
}

export function volumePercent(volume) {
  const n = Number(volume);
  if (!Number.isFinite(n)) return null;
  const pct = n <= 4 ? Math.round(n * 100) : Math.round(n);
  return `${pct}%`;
}

const FILTER_NAMES = {
  sepia: 'Sepia',
  grayscale: 'Grayscale',
  greyscale: 'Grayscale',
  invert: 'Invert',
  vintage: 'Vintage',
  warm: 'Warm',
  cool: 'Cool',
  vivid: 'Vivid',
  bw: 'Black and white',
  'black and white': 'Black and white',
  'black-and-white': 'Black and white',
};

function filterLabel(filter) {
  const key = String(filter || '').trim().toLowerCase();
  if (!key) return 'Color filter';
  return FILTER_NAMES[key] || titleCase(key.replace(/[_-]+/g, ' '));
}

function clipCount(args) {
  if (Array.isArray(args?.clipIds)) return args.clipIds.length;
  if (Array.isArray(args?.clips)) return args.clips.length;
  if (Number.isFinite(Number(args?.count))) return Number(args.count);
  return null;
}

/** Name one tool call / edit step. Does not dedupe. */
export function nameFromToolCall(toolName, args = {}) {
  const name = String(toolName || '').trim();
  const a = args && typeof args === 'object' ? args : {};

  switch (name) {
    case 'trim_video':
      return formatRange(a.start, a.end) ? `Trimmed ${formatRange(a.start, a.end)}` : 'Trimmed';
    case 'remove_range':
      return formatRange(a.start, a.end) ? `Removed ${formatRange(a.start, a.end)}` : 'Removed range';
    case 'concat_videos': {
      const n = clipCount(a);
      return n ? `Joined ${n} clips` : 'Joined clips';
    }
    case 'apply_color_filter':
    case 'apply_filter':
      return filterLabel(a.filter || a.name);
    case 'adjust_volume':
    case 'adjust_audio_volume': {
      const pct = volumePercent(a.volume);
      return pct ? `Volume ${pct}` : 'Volume adjusted';
    }
    case 'add_text': {
      const text = String(a.text || a.title || '').trim();
      return text ? `Title: ${text}` : 'Title added';
    }
    case 'adjust_speed': {
      const speed = Number(a.speed);
      return Number.isFinite(speed) ? `Speed ${speed}x` : 'Speed adjusted';
    }
    case 'resize_video':
      return (a.width && a.height) ? `Resized ${a.width}×${a.height}` : 'Resized';
    case 'resize_video_preset':
      return a.ratio ? `Resized ${a.ratio}` : 'Resized';
    case 'crop_video':
      return 'Cropped';
    case 'rotate_video':
      return a.degrees ? `Rotated ${a.degrees}°` : 'Rotated';
    case 'flip_video_horizontal':
      return 'Flipped horizontally';
    case 'flip_video_vertical':
      return 'Flipped vertically';
    case 'add_audio_track':
      return a.mode === 'mix' ? 'Mixed audio' : 'Replaced audio';
    case 'add_soundtrack':
    case 'youtube_soundtrack':
      return 'Soundtrack';
    case 'generate_captions':
    case 'lyric_captions':
      return 'Captions';
    case 'mute_audio':
    case 'remove_audio':
      return 'Muted';
    case 'extract_audio':
      return 'Extracted audio';
    case 'stabilize':
    case 'stabilize_video':
      return 'Stabilized';
    case 'remove_silences':
      return 'Silences removed';
    case 'run_ffmpeg':
    case 'ffmpeg_cli':
      return nameFromRawText(a.explanation || a.command || '');
    default:
      if (name) return titleCase(name.replace(/[_-]+/g, ' '));
      return 'Edit';
  }
}

const RAW_PREFIX = /^(processed with ffmpeg:\s*|processed video\s*|processed photo\s*|joined\s+)/i;

/** Turn a raw result message / FFmpeg explanation into a short name. */
export function nameFromRawText(text) {
  const raw = String(text || '').split('\n')[0].trim();
  if (!raw) return 'Edit';

  const joined = /^Joined\s+(\d+)\s+clips/i.exec(raw);
  if (joined) return `Joined ${joined[1]} clips`;

  const removed = /removed\s+(\d+(?:\.\d+)?)\s*[–-]\s*(\d+(?:\.\d+)?)s/i.exec(raw);
  if (removed) return `Removed ${formatRange(removed[1], removed[2])}`;

  const trimmedKeep = /(?:trim(?:med)?|keep(?:ing)? only)\s+(?:seconds?\s+)?(\d+(?:\.\d+)?)\s*(?:to|[–-])\s*(\d+(?:\.\d+)?)/i.exec(raw);
  if (trimmedKeep) return `Trimmed ${formatRange(trimmedKeep[1], trimmedKeep[2])}`;

  const cutOut = /cuts?\s+out\s+(?:the\s+)?(\d+(?:\.\d+)?)\s*[–-]\s*(\d+(?:\.\d+)?)s/i.exec(raw);
  if (cutOut) return `Removed ${formatRange(cutOut[1], cutOut[2])}`;

  const volume = /volume(?:\s+(?:to|adjusted(?:\s+to)?))?\s*(\d+(?:\.\d+)?)\s*%/i.exec(raw)
    || /volume multiplier/i.exec(raw);
  if (volume) {
    if (volume[1]) return `Volume ${Math.round(Number(volume[1]))}%`;
    return 'Volume adjusted';
  }

  const title = /(?:title|text)\s*[:“"]\s*([^"”]+)/i.exec(raw);
  if (title) return `Title: ${title[1].trim()}`;

  if (/\bsepia\b/i.test(raw)) return 'Sepia';
  if (/\bgrayscale|greyscale|black and white\b/i.test(raw)) return 'Grayscale';

  const inParens = /\(([^)]+)\)/.exec(raw);
  if (inParens) {
    const inner = inParens[1].trim();
    if (/^trimmed$/i.test(inner)) return 'Trimmed';
    if (/volume/i.test(inner)) return 'Volume adjusted';
    if (/text added/i.test(inner)) return 'Title added';
    if (/resized/i.test(inner)) return titleCase(inner);
    return titleCase(inner);
  }

  let cleaned = raw.replace(RAW_PREFIX, '').replace(/:\s*$/, '').trim();
  if (/^linear volume multiplier$/i.test(cleaned)) return 'Volume adjusted';
  if (cleaned.length > 42) cleaned = `${cleaned.slice(0, 39).trim()}…`;
  return titleCase(cleaned) || 'Edit';
}

export function dedupeName(base, existingNames = []) {
  const name = String(base || 'Edit').trim() || 'Edit';
  const taken = new Set((existingNames || []).map((n) => String(n)));
  if (!taken.has(name)) return name;
  let i = 2;
  while (taken.has(`${name} (${i})`)) i += 1;
  return `${name} (${i})`;
}

/**
 * Name an edit result from a tool call and/or the raw message text, then
 * dedupe against names already in Project Media.
 */
export function nameEditResult({ toolName, args, text, existingNames = [] } = {}) {
  let base = '';
  if (toolName) base = nameFromToolCall(toolName, args || {});
  if (!base || base === 'Edit') base = nameFromRawText(text);
  if ((!base || base === 'Edit') && text) base = nameFromRawText(text);
  return dedupeName(base || 'Edit', existingNames);
}

export function existingMediaNames(messages = []) {
  return (messages || [])
    .filter((msg) => msg && (msg.name || msg.videoUrl) && !msg.mediaRemoved)
    .map((msg) => msg.name || nameFromRawText(msg.content || msg.text || ''))
    .filter(Boolean);
}
