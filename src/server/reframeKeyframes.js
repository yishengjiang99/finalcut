// Phase D keyframe track planner and smoothing engine.
//
// Pure and deterministic: MediaIndex v2 visual observations (faces, people,
// animals) with bounding boxes, timestamps, confidence, and ev_ evidence IDs
// become a bounded crop path. No IO, no ffmpeg process. The compiler turns
// that path into piecewise-linear crop expressions that ffmpeg 4.4.2 accepts.
//
// Missing, empty, or low-confidence observations never throw. The planner
// returns a valid static center crop with mode "static_fallback".

export const REFRAME_KEYFRAME_ASPECTS = Object.freeze({
  '9:16': Object.freeze({ width: 9, height: 16 }),
  '1:1': Object.freeze({ width: 1, height: 1 }),
  '4:5': Object.freeze({ width: 4, height: 5 }),
  '16:9': Object.freeze({ width: 16, height: 9 }),
});

export const REFRAME_KEYFRAME_OUTPUTS = Object.freeze({
  '9:16': Object.freeze({ width: 1080, height: 1920 }),
  '1:1': Object.freeze({ width: 1080, height: 1080 }),
  '4:5': Object.freeze({ width: 1080, height: 1350 }),
  '16:9': Object.freeze({ width: 1920, height: 1080 }),
});

/** Fractional insets of the *output* frame reserved for platform chrome. */
export const PLATFORM_SAFE_AREAS = Object.freeze({
  '9:16': Object.freeze({ top: 0.12, bottom: 0.18, left: 0.06, right: 0.06 }),
  '1:1': Object.freeze({ top: 0.06, bottom: 0.08, left: 0.06, right: 0.06 }),
  '4:5': Object.freeze({ top: 0.06, bottom: 0.10, left: 0.05, right: 0.05 }),
  '16:9': Object.freeze({ top: 0.05, bottom: 0.08, left: 0.04, right: 0.04 }),
});

export const DEFAULT_MIN_ZOOM = 1;
export const DEFAULT_MAX_ZOOM = 2.5;
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.45;
export const DEFAULT_OCCLUSION_HOLD_SECONDS = 0.6;
export const DEFAULT_HYSTERESIS = 0.22;
export const DEFAULT_MAX_KEYFRAMES = 32;
export const DEFAULT_SMOOTHING = Object.freeze({
  tau: 0.45,
  maxPanFractionPerSec: 0.45,
  maxZoomPerSec: 0.8,
});

const KIND_RANK = Object.freeze({ faces: 3, face: 3, people: 2, person: 2, body: 2, animals: 1, animal: 1, saliency: 0 });

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function asNumber(value) {
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return isFiniteNumber(value) ? value : null;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function even(n) {
  const v = Math.round(n);
  const e = v - (v % 2);
  return e >= 2 ? e : 2;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function fmt(n) {
  const rounded = round3(n);
  if (Object.is(rounded, -0)) return '0';
  return String(rounded);
}

function kindOf(raw) {
  const token = String(raw || '').trim().toLowerCase();
  if (token === 'face' || token === 'faces') return 'faces';
  if (token === 'person' || token === 'people' || token === 'body') return 'people';
  if (token === 'animal' || token === 'animals') return 'animals';
  if (token === 'saliency' || token === 'salient') return 'saliency';
  return token || 'faces';
}

function parseAspect(preset, customAspect) {
  if (customAspect && typeof customAspect === 'object') {
    const w = asNumber(customAspect.width ?? customAspect.w);
    const h = asNumber(customAspect.height ?? customAspect.h);
    if (w > 0 && h > 0) return { key: 'custom', width: w, height: h, ratio: w / h };
  }
  if (typeof customAspect === 'string' && customAspect.includes(':')) {
    const [a, b] = customAspect.split(':').map(Number);
    if (a > 0 && b > 0) return { key: 'custom', width: a, height: b, ratio: a / b };
  }
  const token = String(preset || '9:16').trim();
  const named = REFRAME_KEYFRAME_ASPECTS[token];
  if (named) return { key: token, width: named.width, height: named.height, ratio: named.width / named.height };
  if (token.includes(':')) {
    const [a, b] = token.split(':').map(Number);
    if (a > 0 && b > 0) return { key: 'custom', width: a, height: b, ratio: a / b };
  }
  // An unrecognized preset is a caller error, not a request for 9:16 (#230):
  // the legacy planner throws invalid_arguments, and silently reframing to
  // the wrong aspect is a false-success. Only an absent preset defaults.
  const error = new Error(`unknown reframe preset: ${token}`);
  error.code = 'invalid_arguments';
  throw error;
}

function outputSizeFor(aspect, sourceWidth, sourceHeight) {
  const named = REFRAME_KEYFRAME_OUTPUTS[aspect.key];
  if (named) return { ...named };
  const maxSide = 1920;
  if (aspect.ratio >= 1) {
    const width = even(Math.min(maxSide, Math.max(sourceWidth, 2)));
    const height = even(width / aspect.ratio);
    return { width, height: Math.max(2, height) };
  }
  const height = even(Math.min(maxSide, Math.max(sourceHeight, 2)));
  const width = even(height * aspect.ratio);
  return { width: Math.max(2, width), height };
}

function parseSafeArea(raw, aspectKey) {
  const fallback = PLATFORM_SAFE_AREAS[aspectKey] || { top: 0, bottom: 0, left: 0, right: 0 };
  if (raw === undefined || raw === null || raw === false) {
    return { top: 0, bottom: 0, left: 0, right: 0 };
  }
  if (raw === true || raw === 'platform') return { ...fallback };
  if (typeof raw === 'string' && PLATFORM_SAFE_AREAS[raw]) return { ...PLATFORM_SAFE_AREAS[raw] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { top: 0, bottom: 0, left: 0, right: 0 };
  const inset = (value, fallbackValue) => {
    const n = asNumber(value);
    if (n === null) return fallbackValue;
    return clamp(n > 1 ? n / 100 : n, 0, 0.45);
  };
  return {
    top: inset(raw.top, 0),
    bottom: inset(raw.bottom, 0),
    left: inset(raw.left ?? raw.side, 0),
    right: inset(raw.right ?? raw.side, 0),
  };
}

function parseSmoothing(raw) {
  const base = { ...DEFAULT_SMOOTHING };
  if (raw === undefined || raw === null || raw === true) return base;
  if (raw === false) return { tau: 0, maxPanFractionPerSec: 100, maxZoomPerSec: 100 };
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { ...base, tau: clamp(raw, 0, 4) };
  }
  if (typeof raw !== 'object') return base;
  const tau = asNumber(raw.tau ?? raw.smoothingTau);
  const pan = asNumber(raw.maxPanFractionPerSec ?? raw.maxPanVelocity ?? raw.maxPan);
  const zoom = asNumber(raw.maxZoomPerSec ?? raw.maxZoomRate);
  return {
    tau: tau === null ? base.tau : clamp(tau, 0, 4),
    maxPanFractionPerSec: pan === null ? base.maxPanFractionPerSec : clamp(pan, 0.01, 10),
    maxZoomPerSec: zoom === null ? base.maxZoomPerSec : clamp(zoom, 0.01, 10),
  };
}

function readBox(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const box = raw.box || raw.boundingBox || raw.bbox || raw.rect || raw;
  const x = asNumber(box.x ?? box.left);
  const y = asNumber(box.y ?? box.top);
  const w = asNumber(box.w ?? box.width);
  const h = asNumber(box.h ?? box.height);
  if (x === null || y === null || w === null || h === null) return null;
  if (!(w > 0) || !(h > 0)) return null;
  return { x, y, w, h };
}

function boxToPixels(box, sourceWidth, sourceHeight) {
  const normalized = box.x >= 0 && box.y >= 0 && box.w <= 1.0001 && box.h <= 1.0001
    && box.x <= 1.0001 && box.y <= 1.0001 && (box.x + box.w) <= 1.05 && (box.y + box.h) <= 1.05;
  if (normalized) {
    return {
      x: box.x * sourceWidth,
      y: box.y * sourceHeight,
      w: box.w * sourceWidth,
      h: box.h * sourceHeight,
    };
  }
  return { ...box };
}

function observationTimes(item) {
  const time = asNumber(item.time ?? item.t);
  if (time !== null) return [Math.max(0, time)];
  const start = asNumber(item.start);
  const end = asNumber(item.end);
  if (start !== null && end !== null && end > start) {
    const mid = (start + end) / 2;
    return [Math.max(0, start), Math.max(0, mid), Math.max(0, end - 0.001)];
  }
  if (start !== null) return [Math.max(0, start)];
  return [0];
}

function pushObservation(out, item, defaults, sourceWidth, sourceHeight) {
  if (!item || typeof item !== 'object') return;
  const boxes = Array.isArray(item.boxes) ? item.boxes : [item];
  boxes.forEach((entry, index) => {
    const merged = boxes.length === 1 ? { ...item, ...entry } : { ...item, ...entry, box: entry.box || entry.boundingBox || entry };
    const box = readBox(merged);
    if (!box) return;
    const pixels = boxToPixels(box, sourceWidth, sourceHeight);
    if (!(pixels.w > 0) || !(pixels.h > 0)) return;
    const confidence = asNumber(merged.confidence);
    const evidenceId = typeof merged.id === 'string' && merged.id.startsWith('ev_')
      ? merged.id
      : (typeof merged.evidenceId === 'string' ? merged.evidenceId : (defaults.evidenceId || null));
    const subjectId = String(
      merged.subjectId
      || merged.trackId
      || evidenceId
      || `${defaults.kind || 'subject'}-${index}`,
    );
    const kind = kindOf(merged.kind || defaults.kind);
    for (const time of observationTimes(merged.start !== undefined || merged.time !== undefined || merged.t !== undefined ? merged : item)) {
      out.push({
        time: round3(time),
        subjectId,
        evidenceId,
        kind,
        confidence: confidence === null ? 0 : clamp(confidence, 0, 1),
        box: pixels,
        cx: pixels.x + pixels.w / 2,
        cy: pixels.y + pixels.h / 2,
        area: pixels.w * pixels.h,
      });
    }
  });
}

export function observationsFromMediaIndex(index, sourceWidth, sourceHeight) {
  const out = [];
  if (!index || typeof index !== 'object') return out;
  const width = asNumber(sourceWidth) || 0;
  const height = asNumber(sourceHeight) || 0;
  if (!(width >= 2) || !(height >= 2)) return out;
  for (const kind of ['faces', 'people', 'animals']) {
    const rows = Array.isArray(index[kind]) ? index[kind] : [];
    for (const item of rows) pushObservation(out, item, { kind, evidenceId: item?.id }, width, height);
  }
  if (Array.isArray(index.observations)) {
    for (const item of index.observations) pushObservation(out, item, { kind: item?.kind }, width, height);
  }
  return out;
}

function collectObservations(input, sourceWidth, sourceHeight) {
  const out = [];
  if (Array.isArray(input.observations)) {
    for (const item of input.observations) pushObservation(out, item, { kind: item?.kind }, sourceWidth, sourceHeight);
  }
  if (input.mediaIndex) {
    out.push(...observationsFromMediaIndex(input.mediaIndex, sourceWidth, sourceHeight));
  }
  out.sort((a, b) => (a.time - b.time) || a.subjectId.localeCompare(b.subjectId) || String(a.evidenceId).localeCompare(String(b.evidenceId)));
  return out;
}

function largestFittingCrop(sourceWidth, sourceHeight, aspectRatio) {
  const sw = Math.max(2, sourceWidth);
  const sh = Math.max(2, sourceHeight);
  const sourceAspect = sw / sh;
  let w;
  let h;
  if (sourceAspect > aspectRatio) {
    h = even(sh);
    w = even(h * aspectRatio);
    if (w > sw) w = even(sw);
  } else {
    w = even(sw);
    h = even(w / aspectRatio);
    if (h > sh) h = even(sh);
  }
  w = Math.min(even(sw), Math.max(2, w));
  h = Math.min(even(sh), Math.max(2, h));
  if (w / h > aspectRatio * 1.02) w = Math.min(even(sw), Math.max(2, even(h * aspectRatio)));
  if (h / w > (1 / aspectRatio) * 1.02) h = Math.min(even(sh), Math.max(2, even(w / aspectRatio)));
  return { w, h };
}

function cropSizeForZoom(sourceWidth, sourceHeight, aspectRatio, zoom) {
  const max = largestFittingCrop(sourceWidth, sourceHeight, aspectRatio);
  const z = Math.max(1, zoom);
  let w = even(max.w / z);
  let h = even(w / aspectRatio);
  if (h > max.h) {
    h = even(max.h);
    w = even(h * aspectRatio);
  }
  w = clamp(w, 2, max.w);
  h = clamp(h, 2, max.h);
  w = even(w);
  h = even(h);
  if (w > sourceWidth) w = even(sourceWidth);
  if (h > sourceHeight) h = even(sourceHeight);
  return { w: Math.max(2, w), h: Math.max(2, h) };
}

function clampCrop(cx, cy, crop, sourceWidth, sourceHeight) {
  let x = Math.round(cx - crop.w / 2);
  let y = Math.round(cy - crop.h / 2);
  x = clamp(x, 0, Math.max(0, sourceWidth - crop.w));
  y = clamp(y, 0, Math.max(0, sourceHeight - crop.h));
  if (x % 2) x = Math.max(0, x - 1);
  if (y % 2) y = Math.max(0, y - 1);
  if (x + crop.w > sourceWidth) x = Math.max(0, sourceWidth - crop.w);
  if (y + crop.h > sourceHeight) y = Math.max(0, sourceHeight - crop.h);
  x = clamp(x, 0, Math.max(0, sourceWidth - crop.w));
  y = clamp(y, 0, Math.max(0, sourceHeight - crop.h));
  return {
    x,
    y,
    w: crop.w,
    h: crop.h,
    cx: x + crop.w / 2,
    cy: y + crop.h / 2,
  };
}

function applySafeArea(subjectCx, subjectCy, crop, safeArea, sourceWidth, sourceHeight) {
  const safeW = crop.w * Math.max(0.1, 1 - safeArea.left - safeArea.right);
  const safeH = crop.h * Math.max(0.1, 1 - safeArea.top - safeArea.bottom);
  const safeCx = crop.w * (safeArea.left + (1 - safeArea.left - safeArea.right) / 2);
  const safeCy = crop.h * (safeArea.top + (1 - safeArea.top - safeArea.bottom) / 2);
  let x = subjectCx - safeCx;
  let y = subjectCy - safeCy;
  const minX = 0;
  const minY = 0;
  const maxX = Math.max(0, sourceWidth - crop.w);
  const maxY = Math.max(0, sourceHeight - crop.h);
  x = clamp(x, minX, maxX);
  y = clamp(y, minY, maxY);
  const placed = clampCrop(x + crop.w / 2, y + crop.h / 2, crop, sourceWidth, sourceHeight);
  const relX = subjectCx - placed.x;
  const relY = subjectCy - placed.y;
  const inside = relX >= crop.w * safeArea.left - 1
    && relX <= crop.w * (1 - safeArea.right) + 1
    && relY >= crop.h * safeArea.top - 1
    && relY <= crop.h * (1 - safeArea.bottom) + 1;
  return { ...placed, safe: inside, safeW, safeH };
}

function zoomForSubject(subject, maxCrop, minZoom, maxZoom) {
  if (!subject) return minZoom;
  const fill = 0.42;
  // Larger zoom shrinks the crop (`cropSizeForZoom` divides by zoom). Fit the
  // subject inside `fill` of the max window on both axes, then clamp.
  const fitW = (maxCrop.w * fill) / Math.max(1, subject.box.w);
  const fitH = (maxCrop.h * fill) / Math.max(1, subject.box.h);
  return clamp(Math.min(fitW, fitH), minZoom, maxZoom);
}

/**
 * ffmpeg crop evaluates w/h once at config_input (`t` is NAN), so a plan
 * must use one window. Keep the largest crop (least zoom) so a later
 * zoom-in cannot clip a subject the planner already framed.
 */
function lockFixedCropWindow(keyframes, sourceWidth, sourceHeight) {
  if (!keyframes.length) return keyframes;
  const w = Math.max(...keyframes.map(frame => frame.w));
  const h = Math.max(...keyframes.map(frame => frame.h));
  return keyframes.map((frame) => {
    const placed = clampCrop(frame.cx, frame.cy, { w, h }, sourceWidth, sourceHeight);
    return {
      ...frame,
      x: placed.x,
      y: placed.y,
      w,
      h,
      cx: placed.cx,
      cy: placed.cy,
    };
  });
}

function scoreSubject(subject, sourceWidth, sourceHeight) {
  const frameArea = Math.max(1, sourceWidth * sourceHeight);
  const area = clamp(subject.area / frameArea, 0, 1);
  const dx = (subject.cx - sourceWidth / 2) / Math.max(1, sourceWidth / 2);
  const dy = (subject.cy - sourceHeight / 2) / Math.max(1, sourceHeight / 2);
  const centered = 1 - clamp(Math.hypot(dx, dy) / Math.SQRT2, 0, 1);
  const kind = (KIND_RANK[subject.kind] || 0) / 3;
  return 0.40 * area + 0.30 * subject.confidence + 0.20 * centered + 0.10 * kind;
}

function subjectsAt(observations, time, selectedSubjectId, threshold) {
  const window = 0.26;
  const visible = observations.filter(obs => obs.confidence >= threshold && Math.abs(obs.time - time) <= window);
  const byId = new Map();
  for (const obs of visible) {
    if (selectedSubjectId && obs.subjectId !== selectedSubjectId && obs.evidenceId !== selectedSubjectId) continue;
    const prev = byId.get(obs.subjectId);
    if (!prev || Math.abs(obs.time - time) < Math.abs(prev.time - time)
      || (Math.abs(obs.time - time) === Math.abs(prev.time - time) && obs.confidence > prev.confidence)) {
      byId.set(obs.subjectId, obs);
    }
  }
  return [...byId.values()].sort((a, b) => a.subjectId.localeCompare(b.subjectId));
}

function pickPrimary(candidates, previousId, sourceWidth, sourceHeight, hysteresis) {
  if (!candidates.length) return null;
  const ranked = [...candidates].sort((a, b) => {
    const ds = scoreSubject(b, sourceWidth, sourceHeight) - scoreSubject(a, sourceWidth, sourceHeight);
    if (Math.abs(ds) > 1e-9) return ds;
    return a.subjectId.localeCompare(b.subjectId);
  });
  const best = ranked[0];
  if (!previousId) return best;
  const current = candidates.find(item => item.subjectId === previousId);
  if (!current) return best;
  const currentScore = scoreSubject(current, sourceWidth, sourceHeight);
  const bestScore = scoreSubject(best, sourceWidth, sourceHeight);
  if (best.subjectId !== current.subjectId && bestScore < currentScore * (1 + hysteresis) + 0.02) {
    return current;
  }
  return best;
}

function parseManualKeyframes(raw, sourceWidth, sourceHeight, minZoom, maxZoom) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const frames = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const time = asNumber(item.time ?? item.t);
    const cx = asNumber(item.cx ?? item.centerX ?? item.x);
    const cy = asNumber(item.cy ?? item.centerY ?? item.y);
    const zoom = asNumber(item.zoom);
    if (time === null || cx === null || cy === null) continue;
    frames.push({
      time: Math.max(0, time),
      cx: clamp(cx, 0, sourceWidth),
      cy: clamp(cy, 0, sourceHeight),
      zoom: clamp(zoom === null ? minZoom : zoom, minZoom, maxZoom),
    });
  }
  frames.sort((a, b) => a.time - b.time);
  return frames;
}

function parseAnchor(raw, sourceWidth, sourceHeight) {
  if (!raw || typeof raw !== 'object') return null;
  const cx = asNumber(raw.cx ?? raw.centerX ?? raw.x);
  const cy = asNumber(raw.cy ?? raw.centerY ?? raw.y);
  if (cx === null || cy === null) return null;
  return { cx: clamp(cx, 0, sourceWidth), cy: clamp(cy, 0, sourceHeight) };
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function blendManual(sample, manuals, blendWindow) {
  if (!manuals.length) return sample;
  let nearest = manuals[0];
  let dist = Math.abs(sample.time - nearest.time);
  for (const frame of manuals) {
    const d = Math.abs(sample.time - frame.time);
    if (d < dist - 1e-9 || (Math.abs(d - dist) <= 1e-9 && frame.time < nearest.time)) {
      nearest = frame;
      dist = d;
    }
  }
  if (dist <= 1e-6) {
    return { ...sample, cx: nearest.cx, cy: nearest.cy, zoom: nearest.zoom, manual: true };
  }
  if (dist >= blendWindow) return sample;
  const weight = 1 - dist / blendWindow;
  return {
    ...sample,
    cx: lerp(sample.cx, nearest.cx, weight),
    cy: lerp(sample.cy, nearest.cy, weight),
    zoom: lerp(sample.zoom, nearest.zoom, weight),
    manual: weight > 0.85,
  };
}

function smoothTrack(samples, sourceWidth, smoothing) {
  if (!samples.length) return [];
  const out = [];
  let cx = samples[0].cx;
  let cy = samples[0].cy;
  let zoom = samples[0].zoom;
  let prevT = samples[0].time;
  for (const sample of samples) {
    const dt = Math.max(0, sample.time - prevT);
    const alpha = smoothing.tau <= 0 || dt === 0 ? 1 : 1 - Math.exp(-dt / smoothing.tau);
    let nx = cx + alpha * (sample.cx - cx);
    let ny = cy + alpha * (sample.cy - cy);
    let nz = zoom + alpha * (sample.zoom - zoom);
    const panCap = Math.max(sourceWidth, 1) * smoothing.maxPanFractionPerSec * dt;
    const zoomCap = smoothing.maxZoomPerSec * dt;
    if (dt > 0) {
      nx = cx + clamp(nx - cx, -panCap, panCap);
      ny = cy + clamp(ny - cy, -panCap, panCap);
      nz = zoom + clamp(nz - zoom, -zoomCap, zoomCap);
    }
    cx = nx;
    cy = ny;
    zoom = nz;
    prevT = sample.time;
    out.push({ ...sample, cx, cy, zoom });
  }
  return out;
}

function uniqueTimes(observations, manuals, duration) {
  const times = new Set([0]);
  for (const obs of observations) times.add(round3(obs.time));
  for (const frame of manuals) times.add(round3(frame.time));
  if (duration > 0) times.add(round3(duration));
  return [...times].filter(t => t >= 0).sort((a, b) => a - b);
}

function downsample(frames, limit) {
  if (frames.length <= limit || limit < 2) return frames;
  const kept = [];
  const last = frames.length - 1;
  for (let i = 0; i < limit; i += 1) {
    const index = Math.round((i * last) / (limit - 1));
    const frame = frames[Math.min(last, index)];
    if (!kept.length || kept[kept.length - 1] !== frame) kept.push(frame);
  }
  if (kept[kept.length - 1] !== frames[last]) kept.push(frames[last]);
  return kept;
}

function staticCropPlan({
  sourceWidth, sourceHeight, aspect, output, minZoom, safeArea, reason,
}) {
  const crop = cropSizeForZoom(sourceWidth, sourceHeight, aspect.ratio, minZoom);
  const placed = applySafeArea(sourceWidth / 2, sourceHeight / 2, crop, safeArea, sourceWidth, sourceHeight);
  const keyframe = {
    time: 0,
    t: 0,
    x: placed.x,
    y: placed.y,
    w: crop.w,
    h: crop.h,
    cx: placed.cx,
    cy: placed.cy,
    zoom: minZoom,
    subjectId: null,
    evidenceIds: [],
  };
  return {
    mode: 'static_fallback',
    reason,
    preset: aspect.key,
    aspect: aspect.ratio,
    sourceWidth,
    sourceHeight,
    outputWidth: output.width,
    outputHeight: output.height,
    cropWidth: crop.w,
    cropHeight: crop.h,
    keyframes: [keyframe],
    tracked: false,
    subjectId: null,
    evidenceIds: [],
  };
}

function sanitizeSource(input) {
  const rawWidth = asNumber(input.sourceWidth ?? input.width);
  const rawHeight = asNumber(input.sourceHeight ?? input.height);
  // Missing source dimensions are a caller error (#230): defaulting to
  // 1920×1080 planned crops for a frame that does not exist. The legacy
  // planner throws invalid_arguments; match it.
  if (!rawWidth || !rawHeight || rawWidth < 2 || rawHeight < 2) {
    const error = new Error('sourceWidth and sourceHeight are required to plan a reframe');
    error.code = 'invalid_arguments';
    throw error;
  }
  return {
    sourceWidth: Math.round(rawWidth),
    sourceHeight: Math.round(rawHeight),
  };
}

/**
 * Plan a bounded, smoothed crop path. Missing observations degrade to a
 * static center-crop plan, but caller errors — an unrecognized preset or
 * missing source dimensions — throw invalid_arguments instead of silently
 * planning against invented defaults (#230).
 */
export function planReframeKeyframes(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const { sourceWidth, sourceHeight } = sanitizeSource(input);
  const aspect = parseAspect(input.preset ?? input.aspect, input.customAspect ?? input.targetAspect);
  const output = outputSizeFor(aspect, sourceWidth, sourceHeight);
  const minZoom = clamp(asNumber(input.minZoom) ?? DEFAULT_MIN_ZOOM, 1, 8);
  const maxZoom = clamp(asNumber(input.maxZoom) ?? DEFAULT_MAX_ZOOM, minZoom, 8);
  const threshold = clamp(asNumber(input.confidenceThreshold) ?? DEFAULT_CONFIDENCE_THRESHOLD, 0, 1);
  const holdSeconds = clamp(asNumber(input.occlusionHoldSeconds ?? input.holdSeconds) ?? DEFAULT_OCCLUSION_HOLD_SECONDS, 0, 8);
  const hysteresis = clamp(asNumber(input.hysteresis) ?? DEFAULT_HYSTERESIS, 0, 2);
  const smoothing = parseSmoothing(input.smoothing);
  const safeArea = parseSafeArea(input.safeArea, aspect.key);
  const duration = Math.max(0, asNumber(input.duration ?? input.durationSeconds ?? input.mediaIndex?.durationSeconds) || 0);
  const selectedSubjectId = input.selectedSubjectId ? String(input.selectedSubjectId) : null;
  const anchor = parseAnchor(input.anchor, sourceWidth, sourceHeight);
  const manuals = parseManualKeyframes(input.manualKeyframes, sourceWidth, sourceHeight, minZoom, maxZoom);
  const observations = collectObservations(input, sourceWidth, sourceHeight)
    .filter(obs => obs.confidence >= threshold);

  if (!observations.length && !manuals.length && !anchor) {
    return staticCropPlan({
      sourceWidth, sourceHeight, aspect, output, minZoom, safeArea,
      reason: collectObservations(input, sourceWidth, sourceHeight).length ? 'low_confidence' : 'missing_observations',
    });
  }

  const times = uniqueTimes(observations, manuals, duration);
  const maxCrop = largestFittingCrop(sourceWidth, sourceHeight, aspect.ratio);
  const fallbackCx = anchor ? anchor.cx : sourceWidth / 2;
  const fallbackCy = anchor ? anchor.cy : sourceHeight / 2;
  let previousId = selectedSubjectId;
  let lastSeenTime = times[0];
  let lastCx = fallbackCx;
  let lastCy = fallbackCy;
  let lastZoom = minZoom;
  let lastSubject = null;
  const rawSamples = [];
  const evidenceIds = new Set();

  for (const time of times) {
    const candidates = subjectsAt(observations, time, selectedSubjectId, threshold);
    const picked = selectedSubjectId
      ? (candidates[0] || null)
      : pickPrimary(candidates, previousId, sourceWidth, sourceHeight, hysteresis);

    let cx = lastCx;
    let cy = lastCy;
    let zoom = lastZoom;
    let subjectId = lastSubject;
    let occluded = false;

    if (picked) {
      previousId = picked.subjectId;
      lastSeenTime = time;
      lastSubject = picked.subjectId;
      subjectId = picked.subjectId;
      cx = picked.cx;
      cy = picked.cy;
      zoom = zoomForSubject(picked, maxCrop, minZoom, maxZoom);
      if (picked.evidenceId) evidenceIds.add(picked.evidenceId);
      lastCx = cx;
      lastCy = cy;
      lastZoom = zoom;
    } else if (anchor && !observations.length) {
      cx = anchor.cx;
      cy = anchor.cy;
      zoom = minZoom;
    } else {
      occluded = true;
      const gap = time - lastSeenTime;
      if (gap <= holdSeconds) {
        cx = lastCx;
        cy = lastCy;
        zoom = lastZoom;
      } else {
        const drift = clamp((gap - holdSeconds) / Math.max(holdSeconds, 0.35), 0, 1);
        cx = lerp(lastCx, fallbackCx, drift);
        cy = lerp(lastCy, fallbackCy, drift);
        zoom = lerp(lastZoom, minZoom, drift);
      }
    }

    rawSamples.push({
      time,
      cx,
      cy,
      zoom,
      subjectId,
      occluded,
    });
  }

  const blended = rawSamples.map(sample => blendManual(sample, manuals, asNumber(input.manualBlendSeconds) ?? 0.35));
  const smoothed = smoothTrack(blended, sourceWidth, smoothing);
  const keyframes = [];
  for (const sample of smoothed) {
    const manual = manuals.find(frame => Math.abs(frame.time - sample.time) <= 1e-6);
    const cx = manual ? manual.cx : sample.cx;
    const cy = manual ? manual.cy : sample.cy;
    const zoom = clamp(manual ? manual.zoom : sample.zoom, minZoom, maxZoom);
    const crop = cropSizeForZoom(sourceWidth, sourceHeight, aspect.ratio, zoom);
    const placed = applySafeArea(cx, cy, crop, safeArea, sourceWidth, sourceHeight);
    const frame = {
      time: round3(sample.time),
      t: round3(sample.time),
      x: placed.x,
      y: placed.y,
      w: crop.w,
      h: crop.h,
      cx: placed.cx,
      cy: placed.cy,
      zoom: round3(zoom),
      subjectId: sample.subjectId,
      evidenceIds: sample.subjectId
        ? observations.filter(obs => obs.subjectId === sample.subjectId && obs.evidenceId).map(obs => obs.evidenceId)
          .filter((id, i, all) => all.indexOf(id) === i)
        : [],
      occluded: Boolean(sample.occluded),
      manual: Boolean(manual),
    };
    const prev = keyframes[keyframes.length - 1];
    if (prev && prev.x === frame.x && prev.y === frame.y && prev.w === frame.w && prev.h === frame.h && !manual) {
      continue;
    }
    keyframes.push(frame);
  }

  if (!keyframes.length) {
    return staticCropPlan({
      sourceWidth, sourceHeight, aspect, output, minZoom, safeArea, reason: 'empty_plan',
    });
  }
  if (keyframes[0].time > 0) {
    keyframes.unshift({ ...keyframes[0], time: 0, t: 0 });
  }

  const limited = lockFixedCropWindow(
    downsample(keyframes, Math.max(2, Math.round(asNumber(input.maxKeyframes) || DEFAULT_MAX_KEYFRAMES))),
    sourceWidth,
    sourceHeight,
  );
  const mode = manuals.length && !observations.length ? 'manual' : 'tracked';
  return {
    mode,
    reason: null,
    preset: aspect.key,
    aspect: aspect.ratio,
    sourceWidth,
    sourceHeight,
    outputWidth: output.width,
    outputHeight: output.height,
    cropWidth: limited[0].w,
    cropHeight: limited[0].h,
    keyframes: limited,
    tracked: mode === 'tracked',
    subjectId: previousId,
    evidenceIds: [...evidenceIds],
  };
}

function piecewiseExpression(points) {
  if (!points.length) return '0';
  const sorted = [...points].sort((a, b) => a.t - b.t);
  let expr = fmt(sorted[sorted.length - 1].v);
  for (let i = sorted.length - 2; i >= 0; i -= 1) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const dt = b.t - a.t;
    if (dt < 0.001) continue;
    const span = b.v - a.v;
    const lerpExpr = span === 0 ? fmt(a.v) : `${fmt(a.v)}+(t-${fmt(a.t)})*${fmt(span)}/${fmt(dt)}`;
    expr = `if(lt(t,${fmt(b.t)}),${lerpExpr},${expr})`;
  }
  return expr;
}

function constantOrExpr(points) {
  const values = points.map(p => p.v);
  if (values.every(v => v === values[0])) return fmt(values[0]);
  return piecewiseExpression(points);
}

/**
 * Compile a planner result into an ffmpeg 4.4.2 crop+scale filter.
 * Expressions use only numbers, `t`, and if/lt/min/max.
 */
export function compileKeyframeCropFilter(plan, output = {}) {
  const source = plan && typeof plan === 'object' ? plan : {};
  const frames = Array.isArray(source.keyframes) ? source.keyframes : [];
  const sourceWidth = Math.max(2, Math.round(asNumber(source.sourceWidth) || 2));
  const sourceHeight = Math.max(2, Math.round(asNumber(source.sourceHeight) || 2));
  const outputWidth = Math.max(2, Math.round(asNumber(output.width ?? source.outputWidth) || 1080));
  const outputHeight = Math.max(2, Math.round(asNumber(output.height ?? source.outputHeight) || 1920));
  if (!frames.length) {
    return `scale=${outputWidth}:${outputHeight}:force_original_aspect_ratio=increase,crop=${outputWidth}:${outputHeight},setsar=1`;
  }
  const safeFrames = frames.map((frame) => {
    const w = clamp(even(asNumber(frame.w) || 2), 2, sourceWidth);
    const h = clamp(even(asNumber(frame.h) || 2), 2, sourceHeight);
    const x = clamp(Math.round(asNumber(frame.x) || 0), 0, Math.max(0, sourceWidth - w));
    const y = clamp(Math.round(asNumber(frame.y) || 0), 0, Math.max(0, sourceHeight - h));
    return { t: asNumber(frame.t ?? frame.time) || 0, x, y, w, h };
  });
  // ffmpeg 4.4.2 crop evaluates w/h once at config_input, with t = NAN.
  // Time-varying w/h expressions therefore collapse to the last keyframe.
  // x/y may still vary per frame. Use the largest window so every keyframe
  // stays inside the source after the lock.
  const cropW = Math.max(...safeFrames.map(frame => frame.w));
  const cropH = Math.max(...safeFrames.map(frame => frame.h));
  const locked = safeFrames.map((frame) => {
    const cx = frame.x + frame.w / 2;
    const cy = frame.y + frame.h / 2;
    const placed = clampCrop(cx, cy, { w: cropW, h: cropH }, sourceWidth, sourceHeight);
    return { t: frame.t, x: placed.x, y: placed.y, w: cropW, h: cropH };
  });
  const xRaw = constantOrExpr(locked.map(frame => ({ t: frame.t, v: frame.x })));
  const yRaw = constantOrExpr(locked.map(frame => ({ t: frame.t, v: frame.y })));
  const xExpr = `min(max(${xRaw},0),${sourceWidth}-${cropW})`;
  const yExpr = `min(max(${yRaw},0),${sourceHeight}-${cropH})`;
  return `crop=${cropW}:${cropH}:x='${xExpr}':y='${yExpr}',scale=${outputWidth}:${outputHeight},setsar=1`;
}

export function compileKeyframeCropExpressions(plan) {
  const filter = compileKeyframeCropFilter(plan);
  return { filter };
}

/** Linear interpolate a compiled plan at time t (same hold-before/after as ffmpeg). */
export function cropAtTime(plan, time) {
  const frames = Array.isArray(plan?.keyframes) ? [...plan.keyframes].sort((a, b) => (a.t ?? a.time) - (b.t ?? b.time)) : [];
  if (!frames.length) return null;
  const t = asNumber(time) || 0;
  if (t <= (frames[0].t ?? frames[0].time)) return { ...frames[0] };
  const last = frames[frames.length - 1];
  if (t >= (last.t ?? last.time)) return { ...last };
  for (let i = 0; i < frames.length - 1; i += 1) {
    const a = frames[i];
    const b = frames[i + 1];
    const t0 = a.t ?? a.time;
    const t1 = b.t ?? b.time;
    if (t >= t0 && t <= t1) {
      const u = t1 === t0 ? 0 : (t - t0) / (t1 - t0);
      return {
        time: t,
        t,
        x: lerp(a.x, b.x, u),
        y: lerp(a.y, b.y, u),
        w: lerp(a.w, b.w, u),
        h: lerp(a.h, b.h, u),
      };
    }
  }
  return { ...last };
}

function tokenize(expr) {
  const tokens = [];
  const s = String(expr);
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t') { i += 1; continue; }
    if ('()+-*/,'.includes(c)) { tokens.push(c); i += 1; continue; }
    if ((c >= '0' && c <= '9') || c === '.') {
      let j = i + 1;
      while (j < s.length && ((s[j] >= '0' && s[j] <= '9') || s[j] === '.')) j += 1;
      tokens.push({ num: Number(s.slice(i, j)) });
      i = j;
      continue;
    }
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_') {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j += 1;
      tokens.push({ id: s.slice(i, j) });
      i = j;
      continue;
    }
    throw new Error(`unexpected character in expression: ${c}`);
  }
  return tokens;
}

/**
 * Evaluate the restricted ffmpeg expression subset emitted by the compiler.
 * Pure string/number evaluation — no ffmpeg binary.
 */
export function evaluateFfmpegExpr(expr, t = 0) {
  const tokens = tokenize(expr);
  let i = 0;
  const peek = () => tokens[i];
  const eat = (value) => {
    const tok = tokens[i];
    if (value !== undefined && tok !== value) throw new Error(`expected ${value}`);
    i += 1;
    return tok;
  };
  const parseExpr = () => parseAdd();
  const parseAdd = () => {
    let left = parseMul();
    while (peek() === '+' || peek() === '-') {
      const op = eat();
      const right = parseMul();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };
  const parseMul = () => {
    let left = parseUnary();
    while (peek() === '*' || peek() === '/') {
      const op = eat();
      const right = parseUnary();
      left = op === '*' ? left * right : left / right;
    }
    return left;
  };
  const parseUnary = () => {
    if (peek() === '+') { eat(); return parseUnary(); }
    if (peek() === '-') { eat(); return -parseUnary(); }
    return parsePrimary();
  };
  const parsePrimary = () => {
    const tok = peek();
    if (tok && typeof tok === 'object' && 'num' in tok) { eat(); return tok.num; }
    if (tok && typeof tok === 'object' && tok.id === 't') { eat(); return t; }
    if (tok && typeof tok === 'object' && tok.id) {
      const name = tok.id;
      eat();
      eat('(');
      const args = [parseExpr()];
      while (peek() === ',') { eat(','); args.push(parseExpr()); }
      eat(')');
      if (name === 'if') return args[0] ? args[1] : args[2];
      if (name === 'lt') return args[0] < args[1] ? 1 : 0;
      if (name === 'min') return Math.min(args[0], args[1]);
      if (name === 'max') return Math.max(args[0], args[1]);
      throw new Error(`unsupported function ${name}`);
    }
    if (tok === '(') {
      eat('(');
      const value = parseExpr();
      eat(')');
      return value;
    }
    throw new Error('invalid expression');
  };
  const value = parseExpr();
  if (i !== tokens.length) throw new Error('trailing tokens in expression');
  return value;
}

export function parseCropFilter(filter) {
  const text = String(filter || '');
  const named = text.match(/^crop=w='([^']+)':h='([^']+)':x='([^']+)':y='([^']+)'/);
  if (named) return { w: named[1], h: named[2], x: named[3], y: named[4] };
  const fixed = text.match(/^crop=(\d+):(\d+):x='([^']+)':y='([^']+)'/);
  if (fixed) return { w: fixed[1], h: fixed[2], x: fixed[3], y: fixed[4] };
  return null;
}

export function evaluateCompiledCrop(filter, t = 0) {
  const parsed = parseCropFilter(filter);
  if (!parsed) return null;
  return {
    w: evaluateFfmpegExpr(parsed.w, t),
    h: evaluateFfmpegExpr(parsed.h, t),
    x: evaluateFfmpegExpr(parsed.x, t),
    y: evaluateFfmpegExpr(parsed.y, t),
  };
}

export function planUsesTrackingOptions(args = {}) {
  if (!args || typeof args !== 'object') return false;
  return args.observations != null
    || args.mediaIndex != null
    || args.manualKeyframes != null
    || args.selectedSubjectId != null
    || args.anchor != null
    || args.safeArea != null
    || args.maxZoom != null
    || args.minZoom != null
    || args.smoothing != null
    || args.customAspect != null
    || args.targetAspect != null;
}
