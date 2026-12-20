// Resolve the window remove_range should cut. Explicit timestamps always win
// (a single explicit bound is honored too — the other side runs to the clip
// edge). When the user asked to cut a dead / silent / black middle without
// times, pick the measured interior dead section. If none is found, resolve
// to null: cutting the middle third anyway would silently delete good
// content and report it as a measured success (#235). The middle-third
// fallback remains available only as an explicit opt-in.

export const REMOVE_RANGE_EDGE_EPS = 0.05;
export const REMOVE_RANGE_MIN_DEAD_SEC = 0.5;

/** blackdetect filter matching the media-analysis pass (ffmpeg 4.4.2). */
export const REMOVE_RANGE_BLACK_DETECT_FILTER = 'blackdetect=d=0.5:pix_th=0.1:pic_th=0.98';

function finiteNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeRange(range, duration) {
  if (!range || typeof range !== 'object') return null;
  const start = finiteNumber(range.start);
  let end = finiteNumber(range.end);
  if (start === null) return null;
  if (end === null) end = duration;
  const clippedStart = Math.max(0, start);
  const clippedEnd = Math.min(duration, end);
  if (!(clippedEnd > clippedStart)) return null;
  return { start: clippedStart, end: clippedEnd };
}

function isInterior(range, duration, eps = REMOVE_RANGE_EDGE_EPS) {
  return range.start > eps && range.end < duration - eps;
}

function overlapLength(a, b) {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

function longest(ranges) {
  if (!ranges.length) return null;
  return ranges.reduce((best, range) => (
    (range.end - range.start) > (best.end - best.start) ? range : best
  ));
}

/**
 * Pair `black_start` / `black_end` log lines into `{start, end}` ranges.
 * A start with no matching end is returned as `openStart`.
 */
export function parseBlackDetectLog(text) {
  const ranges = [];
  let openStart = null;
  const re = /black_(start|end):([0-9]+(?:\.[0-9]+)?)/g;
  const source = String(text || '');
  let match;
  while ((match = re.exec(source))) {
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

/** Middle third of a clip: [duration/3, 2*duration/3]. */
export function middleThirdRange(duration) {
  const total = finiteNumber(duration);
  if (total === null || total <= 0) return null;
  return { start: total / 3, end: (2 * total) / 3 };
}

/**
 * Longest interior silence that overlaps an interior black segment, else the
 * longest interior silence, else the longest interior black segment.
 */
export function pickInteriorDeadRange({ duration, silences = [], blacks = [], minSec = REMOVE_RANGE_MIN_DEAD_SEC } = {}) {
  const total = finiteNumber(duration);
  if (total === null || total <= 0) return null;

  const silenceRanges = (Array.isArray(silences) ? silences : [])
    .map(range => normalizeRange(range, total))
    .filter(range => range && (range.end - range.start) >= minSec && isInterior(range, total));
  const blackRanges = (Array.isArray(blacks) ? blacks : [])
    .map(range => normalizeRange(range, total))
    .filter(range => range && (range.end - range.start) >= minSec && isInterior(range, total));

  const overlapping = [];
  for (const silence of silenceRanges) {
    for (const black of blackRanges) {
      const overlap = overlapLength(silence, black);
      if (overlap >= minSec) {
        overlapping.push({
          start: Math.max(silence.start, black.start),
          end: Math.min(silence.end, black.end),
          overlap,
        });
      }
    }
  }
  if (overlapping.length) {
    const best = overlapping.reduce((winner, range) => (range.overlap > winner.overlap ? range : winner));
    return { start: best.start, end: best.end, source: 'silence_and_black' };
  }

  const silence = longest(silenceRanges);
  if (silence) return { start: silence.start, end: silence.end, source: 'silence' };

  const black = longest(blackRanges);
  if (black) return { start: black.start, end: black.end, source: 'black' };

  return null;
}

/**
 * Resolve start/end for a remove_range call.
 * Explicit timestamps always win; a lone explicit bound is honored with the
 * other side at the clip edge. Otherwise use a detected interior dead
 * section. When nothing is detected, return null (cut nothing) unless the
 * caller explicitly opts into the middle-third fallback.
 */
export function resolveRemoveRangeTimes({
  start,
  end,
  duration,
  silences = [],
  blacks = [],
  fallback = 'none',
} = {}) {
  const explicitStart = finiteNumber(start);
  const explicitEnd = finiteNumber(end);
  if (explicitStart !== null && explicitEnd !== null) {
    return { start: explicitStart, end: explicitEnd, source: 'explicit' };
  }
  if (explicitStart !== null || explicitEnd !== null) {
    const total = finiteNumber(duration);
    if (total === null || total <= 0) return null;
    if (explicitStart !== null) return { start: explicitStart, end: total, source: 'explicit_start' };
    return { start: 0, end: explicitEnd, source: 'explicit_end' };
  }

  const detected = pickInteriorDeadRange({ duration, silences, blacks });
  if (detected) return detected;

  if (fallback === 'middle_third') {
    const middle = middleThirdRange(duration);
    if (middle) return { ...middle, source: 'middle_third' };
  }

  return null;
}
