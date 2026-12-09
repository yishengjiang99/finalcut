// Turn silencedetect ranges into the pieces of a clip to keep, and the filter
// graph that trims video and audio to those pieces together.
//
// Defaults: a gap counts when it is quieter than -35 dB for at least 0.5 s.
// Each cut leaves 0.15 s of the quiet region on the side that touches speech,
// so a word is not clipped. A leading gap keeps that pad before the first
// word; a trailing gap keeps it after the last word. A clip that is entirely
// quiet, or that has no gap long enough to cut, is left whole.

export const SILENCE_DEFAULTS = Object.freeze({
  thresholdDb: -35,
  minGap: 0.5,
  padding: 0.15,
});

const EPS = 0.001;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/** Seconds for an FFmpeg filter option. Rounded to milliseconds, no exponent. */
export function formatSeconds(n) {
  const rounded = round3(n);
  if (!Number.isFinite(rounded)) return '0';
  return String(rounded);
}

function readNumber(value, fallback, min, max, field) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < min || n > max) {
    const error = new Error(`${field} must be a number between ${min} and ${max}`);
    error.code = 'invalid_arguments';
    throw error;
  }
  return n;
}

/** Clamp tool arguments. Unknown keys are ignored. Throws on a present but illegal number. */
export function silenceCutOptions(args = {}) {
  const source = args && typeof args === 'object' ? args : {};
  return {
    thresholdDb: readNumber(source.threshold_db ?? source.threshold, SILENCE_DEFAULTS.thresholdDb, -90, -5, 'threshold_db'),
    minGap: readNumber(source.min_gap ?? source.minGap, SILENCE_DEFAULTS.minGap, 0.05, 30, 'min_gap'),
    padding: readNumber(source.padding, SILENCE_DEFAULTS.padding, 0, 2, 'padding'),
  };
}

/**
 * Pair silencedetect log lines into `{start, end}` ranges.
 * A `silence_start` with no following `silence_end` is left as `openStart`
 * (the quiet run continued to the end of the file).
 */
export function parseSilenceDetectLog(log) {
  const ranges = [];
  let openStart = null;
  const re = /silence_(start|end):\s*([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  const text = String(log || '');
  while ((match = re.exec(text))) {
    const time = Number(match[2]);
    if (!Number.isFinite(time)) continue;
    if (match[1] === 'start') {
      if (openStart != null) ranges.push({ start: openStart, end: time });
      openStart = time;
    } else if (openStart != null) {
      ranges.push({ start: openStart, end: time });
      openStart = null;
    }
  }
  return { ranges, openStart };
}

/**
 * Invert silence ranges into the time ranges to keep.
 * `silences` are `{start, end}` in seconds. A missing `end` runs to `duration`.
 * Returns `[]` when `duration` is not a positive number.
 * Returns one range covering the whole clip when nothing should be cut
 * (no long enough gap, padding ate the gap, or cutting would leave nothing).
 */
export function silenceRangesToKeepRanges(silences, duration, opts = {}) {
  const dur = Number(duration);
  if (!Number.isFinite(dur) || dur <= 0) return [];
  const pad = opts.padding ?? SILENCE_DEFAULTS.padding;
  const minGap = opts.minGap ?? SILENCE_DEFAULTS.minGap;
  const cuts = [];
  for (const raw of silences || []) {
    if (!raw || typeof raw !== 'object') continue;
    let start = Number(raw.start);
    let end = raw.end == null ? dur : Number(raw.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    start = Math.max(0, Math.min(dur, start));
    end = Math.max(0, Math.min(dur, end));
    if (end - start < minGap - EPS) continue;
    const touchesStart = start <= EPS;
    const touchesEnd = end >= dur - EPS;
    // The whole clip is quiet. Cutting it would produce an empty file.
    if (touchesStart && touchesEnd) return [{ start: 0, end: round3(dur) }];
    const cutStart = touchesStart ? start : start + pad;
    const cutEnd = touchesEnd ? end : end - pad;
    if (cutEnd - cutStart < 0.05) continue;
    cuts.push([cutStart, cutEnd]);
  }
  cuts.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of cuts) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + EPS) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  const keep = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start - cursor > EPS) keep.push({ start: round3(cursor), end: round3(start) });
    cursor = Math.max(cursor, end);
  }
  if (dur - cursor > EPS) keep.push({ start: round3(cursor), end: round3(dur) });
  if (!keep.length) return [{ start: 0, end: round3(dur) }];
  return keep;
}

/** True when the keep list is the whole clip, so the file can be remuxed instead of cut. */
export function keepRangesAreWholeClip(keep, duration) {
  if (!Array.isArray(keep) || keep.length !== 1) return false;
  const dur = Number(duration);
  return keep[0].start <= EPS && Number.isFinite(dur) && Math.abs(keep[0].end - dur) <= 0.02;
}

/**
 * filter_complex that keeps `keep` on video and, when `hasAudio`, on audio,
 * with matching timestamps so the two stay in sync. One label pair per range,
 * then concat. Returns null when there is nothing to cut.
 */
export function buildSilenceCutGraph(keep, { hasAudio = true } = {}) {
  if (!Array.isArray(keep) || keep.length === 0) return null;
  const parts = [];
  for (let i = 0; i < keep.length; i += 1) {
    const start = formatSeconds(keep[i].start);
    const end = formatSeconds(keep[i].end);
    parts.push(`[0:v]trim=start=${start}:end=${end},setpts=PTS-STARTPTS[v${i}]`);
    if (hasAudio) parts.push(`[0:a]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS[a${i}]`);
  }
  if (hasAudio) {
    const inputs = keep.map((_, i) => `[v${i}][a${i}]`).join('');
    parts.push(`${inputs}concat=n=${keep.length}:v=1:a=1[outv][outa]`);
  } else {
    const inputs = keep.map((_, i) => `[v${i}]`).join('');
    parts.push(`${inputs}concat=n=${keep.length}:v=1:a=0[outv]`);
  }
  return parts.join(';');
}

/** silencedetect audio filter for a pass that only reads levels. */
export function silenceDetectFilter({ thresholdDb, minGap } = SILENCE_DEFAULTS) {
  return `silencedetect=noise=${formatSeconds(thresholdDb)}dB:d=${formatSeconds(minGap)}`;
}
