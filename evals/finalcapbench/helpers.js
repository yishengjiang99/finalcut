// FinalCapBench helpers for Phases D–H.
// Pure and deterministic. Never shells out to ffmpeg via child_process.

export const BENCH_SOURCE = Object.freeze({ sourceWidth: 1920, sourceHeight: 1080 });

export function boxObs({
  time,
  subjectId,
  x,
  y,
  w = 0.12,
  h = 0.22,
  confidence = 0.92,
  kind = 'faces',
  id,
} = {}) {
  return {
    time,
    subjectId,
    kind,
    confidence,
    id: id || `ev_${String(subjectId || 'subj').replace(/[^0-9a-f]/gi, 'a')}${String(time).replace('.', '')}`.slice(0, 19).padEnd(19, '0'),
    box: { x, y, w, h },
  };
}

export function remainingKeepIntervals(deletedIntervals, durationSeconds) {
  const cuts = [...(deletedIntervals || [])]
    .filter((item) => item && Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start)
    .sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const keep = [];
  let cursor = 0;
  for (const cut of cuts) {
    if (cut.start > cursor) keep.push({ start: cursor, end: cut.start });
    cursor = Math.max(cursor, cut.end);
  }
  if (cursor < durationSeconds) keep.push({ start: cursor, end: durationSeconds });
  return keep;
}

export function keepDuration(keepIntervals) {
  return keepIntervals.reduce((sum, item) => sum + (item.end - item.start), 0);
}

export function encodeBenchClip(durationSeconds, tag = 7) {
  const tenths = Math.max(1, Math.round(Number(durationSeconds) * 10));
  return new Uint8Array([tenths, tag & 0xff, 7, 7]);
}

export function decodeBenchClip(bytes) {
  return bytes?.[0] / 10;
}
