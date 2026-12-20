/**
 * Caption language + SRT helpers shared by generate/translate endpoints and tests.
 */

const LANGUAGE_ALIASES = {
  english: 'en', en: 'en',
  spanish: 'es', es: 'es', español: 'es', espanol: 'es',
  french: 'fr', fr: 'fr', français: 'fr', francais: 'fr',
  german: 'de', de: 'de', deutsch: 'de',
  italian: 'it', it: 'it',
  portuguese: 'pt', pt: 'pt',
  russian: 'ru', ru: 'ru',
  japanese: 'ja', jp: 'ja', ja: 'ja',
  chinese: 'zh', zh: 'zh', mandarin: 'zh', cantonese: 'zh',
  korean: 'ko', ko: 'ko',
  arabic: 'ar', ar: 'ar',
  hindi: 'hi', hi: 'hi',
  dutch: 'nl', nl: 'nl',
  swedish: 'sv', sv: 'sv',
  norwegian: 'no', no: 'no',
  danish: 'da', da: 'da',
  finnish: 'fi', fi: 'fi',
  polish: 'pl', pl: 'pl',
  turkish: 'tr', tr: 'tr',
  vietnamese: 'vi', vi: 'vi',
  thai: 'th', th: 'th',
  indonesian: 'id', id: 'id',
  hebrew: 'he', he: 'he',
  ukrainian: 'uk', uk: 'uk',
};

/**
 * Normalize a language hint to an ISO-ish code, or 'auto'.
 * Accepts "en", "en-US", "English", "spanish", etc.
 * Returns null if unusable.
 */
export function normalizeLanguageCode(raw, { allowAuto = true } = {}) {
  if (raw == null) return allowAuto ? 'auto' : null;
  const trimmed = String(raw).trim();
  if (!trimmed) return allowAuto ? 'auto' : null;
  if (allowAuto && /^auto$/i.test(trimmed)) return 'auto';

  const lower = trimmed.toLowerCase();
  if (LANGUAGE_ALIASES[lower]) return LANGUAGE_ALIASES[lower];

  // en-US / zh-CN style
  const bcp = /^([a-zA-Z]{2,3})(?:-[a-zA-Z0-9]{2,8})*$/.exec(trimmed);
  if (bcp) {
    const base = bcp[1].toLowerCase();
    return LANGUAGE_ALIASES[base] || base;
  }

  // "to Spanish" / "in French"
  const m = /(?:^|\s)(?:to|in|into)?\s*([a-zA-Z]{3,})/i.exec(trimmed);
  if (m && LANGUAGE_ALIASES[m[1].toLowerCase()]) {
    return LANGUAGE_ALIASES[m[1].toLowerCase()];
  }

  return null;
}

export function stripLlmFences(text) {
  if (!text) return '';
  let t = String(text).trim();
  // ```srt ... ``` or ``` ... ```
  const fenced = /^```(?:srt|vtt|text)?\s*\n?([\s\S]*?)\n?```$/i.exec(t);
  if (fenced) t = fenced[1].trim();
  const idx = t.search(/(?:^|\n)\s*1\s*\n\s*\d{2}:\d{2}:\d{2}/);
  if (idx > 0) t = t.slice(idx).replace(/^\n/, '');
  return t.trim();
}

const TS = String.raw`\d{2}:\d{2}:\d{2}[,.]\d{3}`;
const TIMING_RE = new RegExp(String.raw`^(${TS})\s*-->\s*(${TS})`);

/**
 * Parse SRT into cues: { index, start, end, timingLine, text }.
 */
export function parseSrtCues(srt) {
  if (!srt || !String(srt).trim()) return [];
  const blocks = String(srt).replace(/\r\n/g, '\n').trim().split(/\n\s*\n+/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trimEnd()).filter((l, i, arr) => !(i === 0 && l === '') );
    if (!lines.length) continue;
    let i = 0;
    let index = cues.length + 1;
    if (/^\d+$/.test(lines[0].trim())) {
      index = parseInt(lines[0].trim(), 10);
      i = 1;
    }
    if (i >= lines.length) continue;
    const timingLine = lines[i].trim();
    const tm = TIMING_RE.exec(timingLine);
    if (!tm) continue;
    i += 1;
    const text = lines.slice(i).join('\n').trim();
    cues.push({
      index,
      start: tm[1].replace('.', ','),
      end: tm[2].replace('.', ','),
      timingLine: `${tm[1].replace('.', ',')} --> ${tm[2].replace('.', ',')}`,
      text,
    });
  }
  return cues;
}

export function cuesToSrt(cues) {
  return cues.map((c, i) => `${c.index || i + 1}\n${c.timingLine}\n${c.text}`).join('\n\n');
}

/**
 * Keep original timestamps/order; swap in translated cue texts.
 * Prevents Grok from mangling SRT timing lines.
 */
export function mergeTranslatedSrt(originalSrt, translatedRaw) {
  const original = parseSrtCues(originalSrt);
  if (!original.length) {
    throw new Error('Original SRT has no cues to translate');
  }
  const cleaned = stripLlmFences(translatedRaw);
  let translated = parseSrtCues(cleaned);

  // If structure broke, harvest non-index/non-timing lines in order
  if (translated.length !== original.length) {
    const textLines = cleaned
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !/^\d+$/.test(l) && !TIMING_RE.test(l) && !/^```/.test(l));
    if (textLines.length >= original.length) {
      translated = original.map((c, i) => ({ ...c, text: textLines[i] }));
    } else if (translated.length > 0 && translated.length < original.length) {
      // Partial: pad with original text for missing cues
      const pad = [...translated];
      while (pad.length < original.length) {
        const o = original[pad.length];
        pad.push({ ...o });
      }
      translated = pad;
    } else {
      throw new Error(
        `Translation cue count mismatch (original ${original.length}, translated ${translated.length}). Retry with shorter clip or without translation.`
      );
    }
  }

  const merged = original.map((o, i) => ({
    index: o.index,
    timingLine: o.timingLine,
    text: (translated[i].text || o.text || '').trim() || o.text,
  }));

  for (let i = 0; i < merged.length; i++) {
    if (merged[i].timingLine !== original[i].timingLine) {
      merged[i].timingLine = original[i].timingLine;
    }
  }

  return cuesToSrt(merged);
}

const SILENCE_HALLUCINATIONS = new Set([
  'you', 'thanks', 'thank you', 'thanks for watching', 'thank you for watching',
  'bye', 'the end', 'please subscribe', 'subscribe', 'like and subscribe',
  'music', 'applause', 'silence', 'blank audio', 'blank_audio',
  'subtitles by', 'subtitles by the amara.org community', 'amara.org',
  'mbc 뉴스', '♪', '...', '.',
]);

function captionPlainText(text) {
  return String(text ?? '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSilenceHallucination(text) {
  const plain = captionPlainText(text);
  if (!plain) return true;
  const lower = plain.toLowerCase().replace(/[.!?]+$/g, '').trim();
  if (!lower) return true;
  if (SILENCE_HALLUCINATIONS.has(lower) || SILENCE_HALLUCINATIONS.has(plain.toLowerCase())) return true;
  if (/^[\p{P}\p{S}\s]+$/u.test(plain)) return true;
  if (plain.length <= 1) return true;
  return false;
}

/**
 * Peak absolute amplitude (0..1) of a PCM WAV byte string, or null when the
 * bytes are not a parseable 16-bit/float WAV. Used as audio evidence for
 * srtHasSpeech: it distinguishes a genuinely silent file (peak ~0) from one
 * that actually contains sound, without running ffmpeg.
 */
export function wavPeakAmplitude(bytes) {
  try {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let fmt = null;
    let data = null;
    for (let offset = 12; offset + 8 <= buf.length;) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (id === 'fmt ') {
        fmt = {
          format: buf.readUInt16LE(start),
          channels: Math.max(1, buf.readUInt16LE(start + 2)),
          bitsPerSample: buf.readUInt16LE(start + 14),
        };
      } else if (id === 'data') {
        data = buf.subarray(start, Math.min(buf.length, start + size));
      }
      if (fmt && data) break;
      offset = start + size + (size % 2);
    }
    if (!fmt || !data) return null;
    let peak = 0;
    if (fmt.format === 1 && fmt.bitsPerSample === 16) {
      for (let i = 0; i + 1 < data.length; i += 2) {
        const v = Math.abs(data.readInt16LE(i) / 32768);
        if (v > peak) peak = v;
      }
    } else if (fmt.format === 3 && fmt.bitsPerSample === 32) {
      for (let i = 0; i + 3 < data.length; i += 4) {
        const v = Math.abs(data.readFloatLE(i));
        if (v > peak) peak = v;
      }
    } else {
      return null;
    }
    return peak;
  } catch {
    return null;
  }
}

/** Peak amplitude at/above which audio counts as containing real sound (≈ −34 dBFS). */
export const SPEECH_AUDIO_PEAK = 0.02;

/**
 * True when an SRT actually contains speech. Empty, whitespace-only, and
 * known Whisper/ASR silence hallucinations (a single tiny junk cue, "you",
 * "thanks for watching", punctuation) count as no speech.
 * `segments` is the detector's speech-segment list when the caller has one:
 * zero segments means the clip is speechless even if a junk cue appeared.
 *
 * The hallucination-phrase rejection only fires when the phrases really are
 * implausible as speech (#240): when the caller supplies audio evidence
 * (`audioPeak`, 0..1) showing the media contains real sound, filler-only
 * speech — a genuine "Thank you." / "Bye." outro — counts as speech. The
 * rejection still applies when the media is silent/near-silent (peak below
 * SPEECH_AUDIO_PEAK), when no audio evidence is available (conservative
 * default), when the same hallucination phrase repeats implausibly
 * (≥3 identical cues), and for punctuation/symbol-only cues, which are
 * never speech regardless of loudness.
 */
export function srtHasSpeech(srt, { segments, audioPeak } = {}) {
  if (Array.isArray(segments) && segments.length === 0) return false;
  const cues = parseSrtCues(srt);
  const texts = cues
    .map(c => captionPlainText(c.text))
    .filter(Boolean);
  if (!texts.length) return false;

  if (!texts.every(isSilenceHallucination)) return true;

  // Every cue is hallucination-class. Punctuation/symbol-only cues contain
  // no words and are never speech, however loud the audio is.
  const hasWordChars = texts.some(t => /[\p{L}\p{N}]/u.test(t));
  if (!hasWordChars) return false;

  // The same stock phrase looped over and over is the classic silence
  // hallucination pattern, not an outro.
  const normalized = texts.map(t => t.toLowerCase().replace(/[.!?]+$/g, '').trim());
  if (normalized.length >= 3 && normalized.every(t => t === normalized[0])) return false;

  // With measured audio evidence, filler-only words over real sound are
  // genuine speech; over silence/near-silence they are hallucinations.
  if (Number.isFinite(audioPeak)) return audioPeak >= SPEECH_AUDIO_PEAK;
  return false;
}

export const NO_SPEECH_CLIP_MESSAGE = 'No speech detected in this clip';

/** Caption text compared without case, punctuation, symbols, or spacing. */
export function normalizeCaptionText(text) {
  return String(text ?? '').normalize('NFKC').toLocaleLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '');
}

function srtTimeToSeconds(ts) {
  const m = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/.exec(String(ts).trim());
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000 : NaN;
}

/**
 * Transcribers (Whisper especially) can emit the same line twice in a row, as back-to-back or
 * overlapping segments. Merge those into one segment so the line is shown once.
 */
export function dedupeSegments(segments, { maxGapSec = 1 } = {}) {
  const out = [];
  for (const seg of segments) {
    const prev = out[out.length - 1];
    const key = normalizeCaptionText(seg.text);
    if (prev && key && key === normalizeCaptionText(prev.text) && (prev.speaker || null) === (seg.speaker || null)
      && seg.start - prev.end <= maxGapSec) {
      prev.end = Math.max(prev.end, seg.end);
      continue;
    }
    out.push({ ...seg });
  }
  return out;
}

/** Same as dedupeSegments, on SRT text (for SRT a client sends to burn_subtitles). */
export function dedupeSrtCues(srt) {
  const cues = parseSrtCues(srt);
  if (!cues.length) return String(srt || '');
  const segs = cues.map(c => ({ start: srtTimeToSeconds(c.start), end: srtTimeToSeconds(c.end), text: c.text, cue: c }));
  const kept = [];
  for (const s of segs) {
    const prev = kept[kept.length - 1];
    if (prev && normalizeCaptionText(s.text) && normalizeCaptionText(s.text) === normalizeCaptionText(prev.text) && s.start - prev.endSec <= 1) {
      prev.endSec = Math.max(prev.endSec, s.end);
      prev.cue = { ...prev.cue, end: s.cue.end };
      continue;
    }
    kept.push({ ...s, endSec: s.end });
  }
  return cuesToSrt(kept.map((k, i) => ({ index: i + 1, timingLine: `${k.cue.start} --> ${k.cue.end}`, text: k.cue.text })));
}

/**
 * The translated track for a dual-track burn, minus every cue whose "translation" is the original
 * text again (untranslated names, padding for cues the model skipped, or a same-language
 * "translation" that only changed punctuation). Burning those would show the same line twice.
 * Returns '' when nothing is left (burn a single track).
 */
export function translatedTrackWithoutDuplicates(originalSrt, translatedSrt) {
  const original = parseSrtCues(originalSrt);
  const translated = parseSrtCues(translatedSrt);
  if (!translated.length) return '';
  const byTiming = new Map(original.map(c => [c.timingLine, c]));
  const kept = translated.filter((c, i) => {
    const key = normalizeCaptionText(c.text);
    if (!key) return false;
    const orig = byTiming.get(c.timingLine) || original[i];
    return !orig || normalizeCaptionText(orig.text) !== key;
  });
  return kept.length ? cuesToSrt(kept.map((c, i) => ({ ...c, index: i + 1 }))) : '';
}
