// Subject reframe (FinalCap iOS build 68+).
// The phone tracks a face, a person, or a salient region and sends crop
// keyframes. This module turns those keyframes into one FFmpeg crop + scale
// graph. With no keyframes it center-crops to the preset. The filter string
// is built only from validated numbers.
//
// Phase D tracking options (`observations`, `mediaIndex`, `selectedSubjectId`,
// `manualKeyframes`, `safeArea`, `maxZoom`, `smoothing`) plan a bounded
// keyframe path first, then compile it. Existing callers that pass only
// `preset` or phone `keyframes` keep the original filter strings.

import {
  compileKeyframeCropFilter,
  planReframeKeyframes,
  planUsesTrackingOptions,
} from './reframeKeyframes.js';

export const REFRAME_TOOL_NAME = 'reframe_video';

export {
  compileKeyframeCropFilter,
  planReframeKeyframes,
  planUsesTrackingOptions,
} from './reframeKeyframes.js';

/**
 * First FinalCap-iOS build whose chat executor runs reframe_video.
 * Measured: the executor first shipped in TestFlight build 68 (PR #192,
 * run 68 head cdb61e93); build 67 (edit recipes, #190) does not contain it.
 * Older builds are not offered the tool. Web chat is not offered it:
 * tracking uses on-device Vision.
 */
export const REFRAME_MIN_BUILD = 68;

export const REFRAME_PRESETS = Object.freeze({
  '9:16': Object.freeze({ width: 1080, height: 1920 }),
  '1:1': Object.freeze({ width: 1080, height: 1080 }),
  '4:5': Object.freeze({ width: 1080, height: 1350 }),
});

export const REFRAME_MAX_KEYFRAMES = 32;

export const REFRAME_GUIDANCE =
  'Social aspect ratios: when the user asks to make a video or photo vertical, 9:16, TikTok, Reels, Shorts, square, 1:1, or 4:5 / an Instagram portrait feed, call reframe_video with that preset. ' +
  'preset "9:16" is TikTok, Reels, and Shorts. preset "1:1" is a square post. preset "4:5" is an Instagram portrait feed post. ' +
  'The phone tracks a face, a person, or the salient subject and crops along that path so the subject stays in frame, with no black bars. ' +
  'If nothing is detected it center-crops. ' +
  'resize_video_preset letterboxes. Use resize_video_preset only when the user asks for bars, padding, or a letterbox, or for 16:9, 2:3, or 3:2. ' +
  'Call reframe_video on its own. It is not a step inside run_edit_plan; call it before a plan when other edits follow.';

const PRESET_ENUM = Object.freeze(Object.keys(REFRAME_PRESETS));

export const REFRAME_VIDEO_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: REFRAME_TOOL_NAME,
    description: 'Crop the picture to a social aspect ratio and keep the subject in frame. ' +
      'preset "9:16" is TikTok, Reels, Shorts, or "make it vertical". ' +
      'preset "1:1" is a square post. preset "4:5" is an Instagram portrait feed post. ' +
      'The phone tracks a face, a person, or the salient subject. Nothing detected means a center crop. No black bars. ' +
      'Not the tool for letterboxing or for 16:9, 2:3, or 3:2 (those stay on resize_video_preset). ' +
      'Works on a video or a photo. On a video the crop can move over time; a photo uses one crop.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        preset: Object.freeze({
          type: 'string',
          enum: PRESET_ENUM,
          description: '9:16 TikTok/Reels/Shorts, 1:1 square, or 4:5 Instagram portrait feed.',
        }),
      }),
      required: Object.freeze(['preset']),
    }),
  }),
});

function invalid(message) {
  const error = new Error(message);
  error.code = 'invalid_arguments';
  return error;
}

function finiteNumber(value, field) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw invalid(`${field} must be a finite number`);
  return n;
}

function pixel(value, field, { min = 0, max = 16384 } = {}) {
  const n = Math.round(finiteNumber(value, field));
  if (n < min || n > max) throw invalid(`${field} must be between ${min} and ${max}`);
  return n;
}

function even(n) {
  const v = n - (n % 2);
  return v >= 2 ? v : 2;
}

/** Decimal with at most 3 places, no trailing zeros, never scientific notation. */
function fmt(n) {
  const rounded = Math.round(n * 1000) / 1000;
  if (Object.is(rounded, -0)) return '0';
  return String(rounded);
}

/**
 * Piecewise-linear FFmpeg expression over `t`. Values are numbers we generated.
 * Before the first keyframe the first value holds; after the last, the last holds.
 */
export function piecewiseExpression(points) {
  if (!points.length) throw invalid('expression needs a point');
  const sorted = [...points].sort((a, b) => a.t - b.t);
  let expr = fmt(sorted[sorted.length - 1].v);
  for (let i = sorted.length - 2; i >= 0; i -= 1) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const dt = b.t - a.t;
    if (dt < 0.001) continue;
    const span = b.v - a.v;
    const lerp = span === 0 ? fmt(a.v) : `${fmt(a.v)}+(t-${fmt(a.t)})*${fmt(span)}/${fmt(dt)}`;
    expr = `if(lt(t,${fmt(b.t)}),${lerp},${expr})`;
  }
  return expr;
}

function normalizeKeyframes(raw, sourceWidth, sourceHeight) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) throw invalid('keyframes must be an array');
  if (raw.length > REFRAME_MAX_KEYFRAMES) throw invalid(`at most ${REFRAME_MAX_KEYFRAMES} keyframes`);
  if (!raw.length) return [];
  const width = pixel(sourceWidth, 'sourceWidth', { min: 2, max: 16384 });
  const height = pixel(sourceHeight, 'sourceHeight', { min: 2, max: 16384 });
  const frames = raw.map((frame, index) => {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw invalid(`keyframes[${index}] must be an object`);
    const w = even(pixel(frame.w ?? frame.width, `keyframes[${index}].w`, { min: 2, max: width }));
    const h = even(pixel(frame.h ?? frame.height, `keyframes[${index}].h`, { min: 2, max: height }));
    let x = pixel(frame.x, `keyframes[${index}].x`, { min: 0, max: width });
    let y = pixel(frame.y, `keyframes[${index}].y`, { min: 0, max: height });
    if (x % 2) x -= 1;
    if (y % 2) y -= 1;
    if (x < 0 || y < 0 || x + w > width || y + h > height) {
      throw invalid(`keyframes[${index}] is outside ${width}x${height}`);
    }
    return { t: finiteNumber(frame.t ?? frame.time ?? 0, `keyframes[${index}].t`), x, y, w, h };
  });
  frames.sort((a, b) => a.t - b.t);
  if (frames[0].t < 0) throw invalid('keyframe time must be >= 0');
  const w = frames[0].w;
  const h = frames[0].h;
  if (frames.some(frame => frame.w !== w || frame.h !== h)) {
    throw invalid('every keyframe must use the same crop width and height');
  }
  return frames;
}

function plannedReframeFilter(source) {
  const plan = planReframeKeyframes(source);
  return compileKeyframeCropFilter(plan, {
    width: plan.outputWidth,
    height: plan.outputHeight,
  });
}

/**
 * FFmpeg video filter for a reframe. No keyframes (or an empty list) is a
 * center crop to the preset. Keyframes are a moving crop of a fixed window,
 * then a scale to the preset size.
 *
 * Tracking options from Phase D (`observations` / `mediaIndex`,
 * `selectedSubjectId`, `manualKeyframes`, `safeArea`, `maxZoom`, `smoothing`)
 * build the crop path on the server. Phone-supplied `keyframes` still win
 * when no tracking observations are present, so existing iOS jobs stay
 * unchanged.
 */
export function buildReframeFilter(args = {}) {
  const source = args && typeof args === 'object' ? args : {};
  const phoneKeyframes = Array.isArray(source.keyframes) && source.keyframes.length > 0;
  const tracking = planUsesTrackingOptions(source);
  if (tracking && !(phoneKeyframes && source.observations == null && source.mediaIndex == null && source.manualKeyframes == null && source.selectedSubjectId == null && source.anchor == null)) {
    return plannedReframeFilter(source);
  }
  const preset = String(source.preset ?? '').trim();
  const size = REFRAME_PRESETS[preset];
  if (!size) throw invalid(`preset must be one of: ${PRESET_ENUM.join(', ')}`);
  const frames = normalizeKeyframes(source.keyframes, source.sourceWidth, source.sourceHeight);
  if (!frames.length) {
    return `scale=${size.width}:${size.height}:force_original_aspect_ratio=increase,crop=${size.width}:${size.height},setsar=1`;
  }
  const { w, h } = frames[0];
  const x = piecewiseExpression(frames.map(frame => ({ t: frame.t, v: frame.x })));
  const y = piecewiseExpression(frames.map(frame => ({ t: frame.t, v: frame.y })));
  return `crop=${w}:${h}:x='${x}':y='${y}',scale=${size.width}:${size.height},setsar=1`;
}
