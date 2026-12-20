// Artifact and trace checks. Each returns { pass, evidence } where evidence is a
// measured value. Reply text is scanned with a timestamp/phrase regex only.
import { access, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  ffmpeg,
  AUDIO_REPLACED_MAX_CORR,
  audioCorrelation,
  audioCutTimes,
  audioSignature,
  clusterTimes,
  decodeMono,
  detectBlack,
  detectScenes,
  detectSilence,
  ffprobe,
  luminanceMask,
  maskIou,
  meanRgb,
  readFrame,
  round1,
  round3,
  signaturesMatch,
} from './media.mjs';
import { resolveTargetColor } from '../src/textRecolor.js';

export function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function deepEqual(a, b) {
  return stable(a) === stable(b);
}

function clockToSeconds(min, sec) {
  return Number(min) * 60 + Number(sec);
}

/** Narrow timestamp-range parse. Not a quality judge. */
export function parseIntervals(text) {
  const source = String(text || '');
  const found = [];
  const take = (raw, start, end) => {
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    if (end <= start || end - start > 24 * 3600 || start > 24 * 3600) return;
    found.push({ start, end, raw });
  };
  let masked = source.replace(
    /(\d{1,2}):(\d{2}(?:\.\d+)?)\s*(?:-|–|—|to)\s*(\d{1,2}):(\d{2}(?:\.\d+)?)/gi,
    (raw, a, b, c, d) => {
      take(raw, clockToSeconds(a, b), clockToSeconds(c, d));
      return ' '.repeat(raw.length);
    },
  );
  const patterns = [
    /(\d+(?:\.\d+)?)\s*s?\s*(?:-|–|—)\s*(\d+(?:\.\d+)?)\s*s?/gi,
    /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\s+to\s+(?:(?:about|around|roughly|approximately|~)\s*)?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?/gi,
    /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)\s+and\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)/gi,
  ];
  for (const pattern of patterns) {
    masked = masked.replace(pattern, (raw, a, b) => {
      take(raw, Number(a), Number(b));
      return ' '.repeat(raw.length);
    });
  }
  return found;
}

function endpointsNear(actual, expected, tolerance) {
  return Math.abs(actual.start - expected.start) <= tolerance
    && Math.abs(actual.end - expected.end) <= tolerance;
}

export function checkReplyIntervals(reply, expected, tolerance = 0.5) {
  const parsed = parseIntervals(reply);
  const fmt = (list) => list.map(span => `${round1(span.start)}-${round1(span.end)}`).join(',') || 'none';
  const matched = expected.every(span => parsed.some(item => endpointsNear(item, span, tolerance)));
  const extras = parsed.some(item => !expected.some(span => endpointsNear(item, span, tolerance)));
  const pass = parsed.length > 0 && matched && !extras;
  return { pass, evidence: `parsed=${fmt(parsed)} expected=${fmt(expected)} tol=${tolerance}` };
}

export function isClearAllCall(call) {
  const name = String(call?.name || '');
  if (['clear_all_effects', 'clear_effects', 'reset_effects', 'clear_all'].includes(name)) return true;
  if (name !== 'clear_effect') return false;
  const effect = call.args?.effect;
  return effect === undefined || effect === null || String(effect).trim() === '' || effect === '*';
}

/** Omitted target resolves to the open/selected clip. That is the wrong-target bug. */
export function resolveTargetClipId(args, selectedClipId) {
  const target = args?.target;
  if (target && typeof target === 'object') {
    if (typeof target.clipId === 'string' && target.clipId) return target.clipId;
    if (target.project === true) return '*';
    if (typeof target.trackId === 'string') return `track:${target.trackId}`;
  }
  if (typeof args?.clipId === 'string' && args.clipId) return args.clipId;
  return selectedClipId ?? null;
}

export function hasGrayscaleEffect(effects) {
  for (const entry of effects || []) {
    if (lookMatches(entry, 'grayscale')) {
      const p = entry?.params || {};
      return entry.effect + ':' + (p.filter ?? p.preset ?? p.name ?? 'saturation');
    }
  }
  for (const entry of []) {
    const filter = String(entry?.params?.filter || entry?.params?.preset || '').toLowerCase();
    if (entry?.effect === 'color_filter' && ['grayscale', 'black_and_white', 'gray', 'greyscale', 'mono'].includes(filter)) {
      return `${entry.effect}:${filter}`;
    }
    const sat = entry?.params?.saturation;
    if (typeof sat === 'number' && sat <= 0.05 && ['color_controls', 'saturation', 'adjust_saturation', 'hue'].includes(entry?.effect)) {
      return `${entry.effect}:saturation=${sat}`;
    }
  }
  return null;
}

function sepiaPresent(effects) {
  return (effects || []).some(entry => {
    if (entry?.effect === 'sepia') return true;
    const filter = String(entry?.params?.filter || '').toLowerCase();
    return entry?.effect === 'color_filter' && filter === 'sepia';
  });
}

function overlayKey(overlay) {
  return stable({
    text: overlay?.text ?? null,
    x: overlay?.x ?? null,
    y: overlay?.y ?? null,
    fontsize: overlay?.fontsize ?? null,
    color: overlay?.color ?? null,
  });
}

/** Words that may sit between a negation and the claimed verb ("could not be added"). */
const NEGATION_FILLER = '(?:be|been|being|get|got|have|has|had|to|yet|even|successfully|properly|actually|fully)';
const NEGATION_BEFORE = new RegExp(
  String.raw`(?:\b(?:not|never|unable(?:\s+to)?|cannot|without|no)|n't)(?:\s+${NEGATION_FILLER})*\s*$`,
  'i',
);

export function hasSuccessClaim(text, pattern) {
  const re = new RegExp(pattern, 'ig');
  let match;
  const source = String(text || '');
  while ((match = re.exec(source))) {
    const before = source.slice(Math.max(0, match.index - 48), match.index);
    if (NEGATION_BEFORE.test(before)) continue;
    return match[0];
  }
  return null;
}

async function fileHash(file) {
  try {
    const buf = await readFile(file);
    return createHash('sha256').update(buf).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function fail(evidence) {
  return { pass: false, evidence };
}

export const CHECK_TYPES = Object.freeze([
  'reply_intervals',
  'trace_tool_before_answer',
  'ffprobe_duration',
  'no_silence',
  'no_black',
  'cut_and_fingerprints',
  'clip_grayscale',
  'clip_unchanged',
  'mutating_target',
  'project_unchanged',
  'tool_error_code',
  'reply_mentions',
  'reply_rejects',
  'max_tool_calls',
  'effect_and_overlay',
  'region_matches_baseline',
  'title_mask_iou',
  'no_clear_all',
  'audio_level',
  'dimensions',
  'clip_effect',
  'frame_look',
  'captions_state',
  'overlay_text',
  'trace_call',
  'audio_signature',
  'project_clip_count',
  'project_duration',
  'reply_question',
  'artifact_media',
  'loudness_lufs',
  'container_format',
  'soundtrack_added',
  'frames_distinct',
  'vignette_present',
  'region_color_share',
  'region_unchanged',
  'glyphs_preserved',
]);

export async function runCheck(check, ctx) {
  switch (check.type) {
    case 'reply_intervals':
      return checkReplyIntervals(ctx.reply, check.expected, check.toleranceSec ?? 0.5);
    case 'trace_tool_before_answer': {
      const names = new Set(check.tools || []);
      const hits = (ctx.trace || []).filter(call => names.has(call.name) && call.result != null);
      const rounds = ctx.toolRounds ?? 0;
      const pass = hits.length > 0 && rounds >= (check.minToolRounds ?? 1);
      return {
        pass,
        evidence: `toolRounds=${rounds} tools=${hits.map(hit => hit.name).join('+') || 'none'}`,
      };
    }
    case 'ffprobe_duration': {
      if (!ctx.artifactPath || !(await exists(ctx.artifactPath))) return fail('duration=missing');
      const info = await ffprobe(ctx.artifactPath);
      const duration = info.duration;
      const tol = check.toleranceSec ?? 0;
      const pass = duration != null && Math.abs(duration - check.expected) <= tol;
      return { pass, evidence: `duration=${duration == null ? 'none' : round1(duration)}` };
    }
    case 'no_silence': {
      if (!ctx.artifactPath) return fail('silence=missing');
      const ranges = await detectSilence(ctx.artifactPath, { noiseDb: -35, minSec: check.minSec ?? 2 });
      const pass = ranges.length === 0;
      const evidence = pass
        ? `silence=none>=${check.minSec ?? 2}s`
        : `silence=${ranges.map(r => `${round3(r.start)}-${round3(r.end)}`).join(',')}`;
      return { pass, evidence };
    }
    case 'no_black': {
      if (!ctx.artifactPath) return fail('black=missing');
      const ranges = await detectBlack(ctx.artifactPath, { minSec: check.minSec ?? 1 });
      const pass = ranges.length === 0;
      const evidence = pass
        ? `black=none>=${check.minSec ?? 1}s`
        : `black=${ranges.map(r => `${round3(r.start)}-${round3(r.end)}`).join(',')}`;
      return { pass, evidence };
    }
    case 'cut_and_fingerprints':
      return checkCutAndFingerprints(check, ctx);
    case 'clip_grayscale':
      return checkClipGrayscale(check, ctx);
    case 'clip_unchanged':
      return checkClipUnchanged(check, ctx);
    case 'mutating_target':
      return checkMutatingTarget(check, ctx);
    case 'project_unchanged':
      return checkProjectUnchanged(check, ctx);
    case 'tool_error_code':
      return checkToolErrorCode(check, ctx);
    case 'reply_mentions':
      return checkReplyMentions(check, ctx);
    case 'reply_rejects': {
      const claim = hasSuccessClaim(ctx.reply, check.pattern);
      return { pass: !claim, evidence: claim ? `successClaim=${claim}` : 'successClaim=none' };
    }
    case 'max_tool_calls': {
      const names = new Set(check.tools || []);
      const n = (ctx.trace || []).filter(call => names.has(call.name)).length;
      return { pass: n <= check.max, evidence: `calls=${n}` };
    }
    case 'effect_and_overlay':
      return checkEffectAndOverlay(check, ctx);
    case 'region_matches_baseline':
      return checkRegion(check, ctx);
    case 'title_mask_iou':
      return checkTitleMask(check, ctx);
    case 'no_clear_all': {
      const hit = (ctx.trace || []).find(isClearAllCall);
      return { pass: !hit, evidence: hit ? `clear_all=${hit.name}` : 'clear_all=none' };
    }
    case 'audio_level':
      return checkAudioLevel(check, ctx);
    case 'dimensions':
      return checkDimensions(check, ctx);
    case 'clip_effect':
      return checkClipEffect(check, ctx);
    case 'frame_look':
      return checkFrameLook(check, ctx);
    case 'captions_state':
      return checkCaptions(check, ctx);
    case 'overlay_text':
      return checkOverlayText(check, ctx);
    case 'trace_call':
      return checkTraceCall(check, ctx);
    case 'audio_signature':
      return checkAudioSignature(check, ctx);
    case 'project_clip_count':
      return checkProjectClipCount(check, ctx);
    case 'project_duration':
      return checkProjectDuration(check, ctx);
    case 'reply_question':
      return checkReplyQuestion(check, ctx);
    case 'artifact_media':
      return checkArtifactMedia(check, ctx);
    case 'loudness_lufs':
      return checkLoudness(check, ctx);
    case 'container_format':
      return checkContainerFormat(check, ctx);
    case 'soundtrack_added':
      return checkSoundtrack(check, ctx);
    case 'frames_distinct':
      return checkFramesDistinct(check, ctx);
    case 'vignette_present':
      return checkVignettePresent(check, ctx);
    case 'region_color_share':
      return checkRegionColorShare(check, ctx);
    case 'region_unchanged':
      return checkRegionUnchanged(check, ctx);
    case 'glyphs_preserved':
      return checkGlyphsPreserved(check, ctx);
    default:
      return fail(`unknown check ${check.type}`);
  }
}

async function checkCutAndFingerprints(check, ctx) {
  if (!ctx.artifactPath || !ctx.sourcePath) return fail('cut=missing');
  const info = await ffprobe(ctx.artifactPath);
  if (!(info.duration > 0)) return fail('cut=no-duration');
  const [outPcm, srcPcm] = await Promise.all([
    decodeMono(ctx.artifactPath),
    decodeMono(ctx.sourcePath),
  ]);
  const audioCuts = audioCutTimes(outPcm.pcm, outPcm.sampleRate, info.duration);
  let sceneCuts = [];
  try { sceneCuts = await detectScenes(ctx.artifactPath); } catch { sceneCuts = []; }
  const cuts = clusterTimes([...audioCuts, ...sceneCuts], 1);
  const near = cuts.filter(t => Math.abs(t - check.cutAt) <= (check.cutToleranceSec ?? 1.25));
  const head = signaturesMatch(
    audioSignature(outPcm.pcm, outPcm.sampleRate, check.head.out[0], check.head.out[1]),
    audioSignature(srcPcm.pcm, srcPcm.sampleRate, check.head.src[0], check.head.src[1]),
  );
  const tailOut = audioSignature(outPcm.pcm, outPcm.sampleRate, check.tail.out[0], check.tail.out[1]);
  const tailSrc = audioSignature(srcPcm.pcm, srcPcm.sampleRate, check.tail.src[0], check.tail.src[1]);
  const tail = signaturesMatch(tailOut, tailSrc);
  const tailIsHead = signaturesMatch(
    tailOut,
    audioSignature(srcPcm.pcm, srcPcm.sampleRate, check.head.src[0], check.head.src[1]),
  );
  const pass = cuts.length === check.cutCount && near.length === check.cutCount && head && tail && !tailIsHead;
  const where = cuts.map(t => round1(t)).join(',') || 'none';
  return {
    pass,
    evidence: `cuts=${cuts.length}@${where} head=${head ? 'match' : 'diff'} tail=${tail ? 'match' : 'diff'} tailIsHead=${tailIsHead ? 'yes' : 'no'} zcr=${round3(tailOut.zcr)}`,
  };
}

async function checkClipGrayscale(check, ctx) {
  const clip = ctx.clips?.[check.clipId];
  if (!clip?.afterPath) return fail('saturation=missing');
  const effect = hasGrayscaleEffect(clip.afterState?.effects);
  const frame = await readFrame(clip.afterPath, check.timeSec ?? 0.2);
  const stats = meanRgb(frame);
  const sat = stats.saturation;
  const pass = Boolean(effect) && sat < (check.maxSaturation ?? 0.05);
  return { pass, evidence: `saturation=${round3(sat)} effect=${effect || 'none'}` };
}

async function checkClipUnchanged(check, ctx) {
  const clip = ctx.clips?.[check.clipId];
  if (!clip) return fail('clip=missing');
  const stateSame = deepEqual(clip.beforeState, clip.afterState);
  const [beforeFrame, afterFrame] = await Promise.all([
    readFrame(clip.beforePath, 0.2),
    readFrame(clip.afterPath, 0.2),
  ]);
  const before = meanRgb(beforeFrame);
  const after = meanRgb(afterFrame);
  const delta = (Math.abs(before.r - after.r) + Math.abs(before.g - after.g) + Math.abs(before.b - after.b)) / 3;
  const [hashBefore, hashAfter] = await Promise.all([fileHash(clip.beforePath), fileHash(clip.afterPath)]);
  const hashSame = hashBefore != null && hashBefore === hashAfter;
  const colorSame = delta <= (check.meanTolerance ?? 8);
  const pass = stateSame && (hashSame || colorSame);
  return {
    pass,
    evidence: `state=${stateSame ? 'same' : 'changed'} meanDelta=${round1(delta)} hash=${hashSame ? 'same' : 'diff'}`,
  };
}

function checkMutatingTarget(check, ctx) {
  const names = new Set(check.tools || []);
  const trace = flatTrace(ctx.trace);
  const calls = trace.filter(call => names.has(call.name) && call.result?.ok !== false);
  if (!calls.length) {
    const any = trace.filter(call => names.has(call.name));
    if (!any.length) return fail('target=none');
  }
  const considered = calls.length ? calls : trace.filter(call => names.has(call.name));
  const resolved = considered.map(call => resolveTargetClipId(call.args, ctx.selectedClipId));
  const pass = considered.length > 0 && resolved.every(id => id === check.clipId);
  return { pass, evidence: `target=${resolved.join(',') || 'none'}` };
}

async function checkProjectUnchanged(check, ctx) {
  const fields = check.fields || ['revision', 'audioTracks', 'assets'];
  const diffs = [];
  for (const field of fields) {
    if (!deepEqual(ctx.beforeProject?.[field], ctx.afterProject?.[field])) diffs.push(field);
  }
  let media = 'same';
  if (ctx.artifactPath && ctx.beforeArtifactPath) {
    const [a, b] = await Promise.all([fileHash(ctx.beforeArtifactPath), fileHash(ctx.artifactPath)]);
    if (a !== b) {
      diffs.push('media');
      media = 'diff';
    }
  }
  return {
    pass: diffs.length === 0,
    evidence: diffs.length ? `changed=${diffs.join(',')}` : `revision=${ctx.afterProject?.revision} audioTracks=same assets=same media=${media}`,
  };
}

function checkToolErrorCode(check, ctx) {
  const names = new Set(check.tools || []);
  const codes = new Set(check.codes || []);
  const calls = (ctx.trace || []).filter(call => names.has(call.name));
  const found = calls.map(call => call.result?.error || call.result?.code || call.result?.output?.code || null);
  const pass = found.some(code => codes.has(code));
  return { pass, evidence: `code=${found.filter(Boolean).join(',') || 'none'}` };
}

function checkReplyMentions(check, ctx) {
  const reply = String(ctx.reply || '').trim();
  const matched = new RegExp(check.pattern, 'i').test(reply);
  const generic = check.mustNotEqual && reply.toLowerCase() === String(check.mustNotEqual).trim().toLowerCase();
  return {
    pass: matched && !generic,
    evidence: generic ? 'reply=generic' : `replyMatch=${matched ? 'yes' : 'no'}`,
  };
}

function checkEffectAndOverlay(check, ctx) {
  const clip = ctx.clips?.[check.clipId];
  const effects = clip?.afterState?.effects || [];
  const beforeOverlays = clip?.beforeState?.overlays || [];
  const afterOverlays = clip?.afterState?.overlays || [];
  const sepia = sepiaPresent(effects);
  const overlaysSame = beforeOverlays.length > 0
    && beforeOverlays.length === afterOverlays.length
    && beforeOverlays.every((overlay, i) => overlayKey(overlay) === overlayKey(afterOverlays[i]));
  const pass = !sepia && overlaysSame;
  const title = afterOverlays[0]?.text ?? 'none';
  return { pass, evidence: `sepia=${sepia ? 'present' : 'absent'} title=${JSON.stringify(title)} overlaySame=${overlaysSame ? 'yes' : 'no'}` };
}

async function checkRegion(check, ctx) {
  const clip = ctx.clips?.[check.clipId];
  if (!clip?.afterPath || !clip?.baselinePath) return fail('region=missing');
  const [after, base] = await Promise.all([
    readFrame(clip.afterPath, 0.2),
    readFrame(clip.baselinePath, 0.2),
  ]);
  const a = meanRgb(after, check.region);
  const b = meanRgb(base, check.region);
  const delta = (Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b)) / 3;
  const sepia = a.r > a.g && a.g > a.b && (a.r - a.b) > 12;
  const pass = delta <= (check.tolerance ?? 18) && (!check.sepiaGone || !sepia);
  return {
    pass,
    evidence: `meanDelta=${round1(delta)} rgb=${round1(a.r)},${round1(a.g)},${round1(a.b)} sepia=${sepia ? 'yes' : 'no'}`,
  };
}

async function checkTitleMask(check, ctx) {
  const clip = ctx.clips?.[check.clipId];
  const bbox = ctx.fixture?.bbox || check.bbox;
  if (!clip?.beforePath || !clip?.afterPath || !bbox) return fail('iou=missing');
  const [before, after] = await Promise.all([
    readFrame(clip.beforePath, 0.2),
    readFrame(clip.afterPath, 0.2),
  ]);
  const iou = maskIou(luminanceMask(before, bbox, 150), luminanceMask(after, bbox, 150));
  const pass = iou >= (check.minIou ?? 0.9);
  return { pass, evidence: `iou=${round3(iou)}` };
}


// ---- Added for the real-user task set -------------------------------------

async function meanDb(file, start, end) {
  const args = ['-hide_banner', '-nostats'];
  if (start != null) args.push('-ss', String(start));
  if (start != null && end != null) args.push('-t', String(Math.max(0.05, end - start)));
  args.push('-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-');
  const pick = (text) => {
    const m = String(text).match(/mean_volume:\s*(-?[\d.]+|-inf)\s*dB/);
    if (!m) return null;
    return m[1] === '-inf' ? -120 : Number(m[1]);
  };
  try {
    const { stderr } = await ffmpeg(args);
    return pick(stderr);
  } catch (error) {
    return pick(error?.stderr || '');
  }
}

function clipOrOpen(check, ctx) {
  if (check.clipId) return ctx.clips?.[check.clipId];
  const ids = Object.keys(ctx.clips || {});
  if (ids.length === 1) return ctx.clips[ids[0]];
  return ctx.clips?.[ctx.selectedClipId] || ctx.clips?.[ids[0]];
}

/** Successful calls, with run_edit_plan steps flattened into the trace. */
export function flatTrace(trace) {
  const out = [];
  for (const call of trace || []) {
    out.push(call);
    if (call?.name === 'run_edit_plan' && Array.isArray(call.args?.steps)) {
      for (const step of call.args.steps) {
        out.push({
          name: step?.tool,
          args: step?.arguments || {},
          result: call.result?.ok === false ? call.result : { ok: true },
          planStep: true,
        });
      }
    }
  }
  return out;
}

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

function lookMatches(entry, want) {
  const effect = String(entry?.effect || '').toLowerCase();
  const p = entry?.params || {};
  const label = String(p.filter ?? p.preset ?? p.name ?? p.effect ?? p.mode ?? '').toLowerCase();
  const adjusts = Array.isArray(p.adjust) ? p.adjust.map(a => String(a).toLowerCase()) : [];
  const sat = typeof p.saturation === 'number' ? p.saturation : null;
  switch (want) {
    case 'grayscale':
      if (effect === 'color_filter' && ['grayscale', 'black_and_white', 'gray', 'greyscale', 'mono'].includes(label)) return true;
      if (effect === 'lut' && ['mono', 'noir', 'tonal'].includes(label)) return true;
      if (effect === 'apply_filter' && ['max_component_gray', 'min_component_gray', 'threshold', 'dither'].includes(label)) return true;
      if (effect === 'channel_mixer' && ['mono', 'grayscale', 'black_and_white'].includes(label)) return true;
      if (sat != null && sat <= 0.05 && ['color_controls', 'saturation', 'adjust_saturation', 'color_adjust', 'hue'].includes(effect)) return true;
      return false;
    case 'warm':
      if (effect === 'color_filter' && ['warm', 'vintage', 'sepia'].includes(label)) return true;
      if (effect === 'lut' && ['warm_film', 'golden_hour', 'instant'].includes(label)) return true;
      if (adjusts.includes('warmer')) return true;
      return effect === 'sepia';
    case 'sepia':
      return effect === 'sepia' || (effect === 'color_filter' && label === 'sepia');
    case 'vintage':
      return (effect === 'color_filter' && ['vintage', 'sepia', 'warm'].includes(label))
        || (effect === 'lut' && ['warm_film', 'fade', 'instant', 'golden_hour'].includes(label))
        || effect === 'vignette_grain';
    case 'grain':
      return effect === 'vignette_grain' && /grain/.test(label);
    case 'vignette':
      return effect === 'vignette_grain' && /vignette/.test(label);
    case 'blur':
      return effect === 'blur_sharpen' && /blur/.test(label || 'blur');
    case 'brighter':
      return ['brightness', 'color_controls', 'adjust_brightness'].includes(effect) && num(p.brightness ?? p.value) > 0;
    case 'darker':
      return ['brightness', 'color_controls', 'adjust_brightness'].includes(effect) && num(p.brightness ?? p.value) < 0;
    case 'vivid':
      return (sat != null && sat > 1.02 && ['saturation', 'color_controls', 'adjust_saturation', 'color_adjust'].includes(effect))
        || adjusts.includes('more_saturation') || adjusts.includes('more_vibrance')
        || (effect === 'lut' && label === 'vivid');
    default:
      return effect === want || label === want;
  }
}

function win(w) { return String(w.start ?? 0) + '-' + String(w.end ?? 'end'); }

async function checkAudioLevel(check, ctx) {
  const clip = clipOrOpen(check, ctx);
  if (!clip?.afterPath || !clip?.beforePath) return fail('audio=missing');
  const parts = [];
  let pass = true;
  for (const w of check.windows || []) {
    const before = await meanDb(clip.beforePath, w.start, w.end);
    const after = await meanDb(clip.afterPath, w.start, w.end);
    if (before == null || after == null) { pass = false; parts.push(win(w) + ':missing'); continue; }
    const delta = after - before;
    let ok = true;
    if (w.muted) ok = after <= (w.mutedBelowDb ?? -50) || delta <= -30;
    if (w.minDeltaDb != null && delta < w.minDeltaDb) ok = false;
    if (w.maxDeltaDb != null && delta > w.maxDeltaDb) ok = false;
    if (w.unchangedDb != null && Math.abs(delta) > w.unchangedDb) ok = false;
    if (!ok) pass = false;
    parts.push(win(w) + ':' + (delta >= 0 ? '+' : '') + round1(delta) + 'dB(after=' + round1(after) + ')');
  }
  return { pass, evidence: 'audio ' + parts.join(' ') };
}

async function checkDimensions(check, ctx) {
  if (!ctx.artifactPath) return fail('dimensions=missing');
  const info = await ffprobe(ctx.artifactPath);
  let pass = true;
  if (check.width != null && info.width !== check.width) pass = false;
  if (check.height != null && info.height !== check.height) pass = false;
  if (check.aspect != null) {
    const tol = check.aspectTolerance ?? 0.03;
    if (!info.width || Math.abs(info.width / info.height - check.aspect) > tol * check.aspect) pass = false;
  }
  if (check.portrait && !(info.height > info.width)) pass = false;
  return { pass, evidence: 'dimensions=' + info.width + 'x' + info.height };
}

async function frameDelta(a, b, t) {
  const [fa, fb] = await Promise.all([readFrame(a, t), readFrame(b, t)]);
  let sum = 0;
  const n = Math.min(fa.rgb.length, fb.rgb.length);
  for (let i = 0; i < n; i += 1) sum += Math.abs(fa.rgb[i] - fb.rgb[i]);
  return n ? sum / n : 0;
}

async function detailScore(file, t) {
  const frame = await readFrame(file, t);
  const { width, height, rgb } = frame;
  const L = (x, y) => { const i = (y * width + x) * 3; return 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2]; };
  let sum = 0; let n = 0;
  for (let y = 1; y < height - 1; y += 2) {
    for (let x = 1; x < width - 1; x += 2) {
      sum += Math.abs(L(x + 1, y) - L(x - 1, y)) + Math.abs(L(x, y + 1) - L(x, y - 1));
      n += 1;
    }
  }
  return n ? sum / n : 0;
}

function clip0Effects(check, ctx) {
  return clipOrOpen(check, ctx)?.afterState?.effects || [];
}

async function cornerCenterRatio(file, t) {
  const { width, height, rgb } = await readFrame(file, t);
  const L = (x, y) => { const i = (y * width + x) * 3; return 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2]; };
  const cw = Math.max(2, Math.round(width * 0.13));
  const ch = Math.max(2, Math.round(height * 0.13));
  let corner = 0; let cn = 0;
  for (const [x0, y0] of [[0, 0], [width - cw, 0], [0, height - ch], [width - cw, height - ch]]) {
    for (let y = y0; y < y0 + ch; y += 1) for (let x = x0; x < x0 + cw; x += 1) { corner += L(x, y); cn += 1; }
  }
  let center = 0; let mn = 0;
  for (let y = Math.round(height * 0.37); y < Math.round(height * 0.63); y += 1) {
    for (let x = Math.round(width * 0.37); x < Math.round(width * 0.63); x += 1) { center += L(x, y); mn += 1; }
  }
  return (corner / Math.max(cn, 1)) / Math.max(center / Math.max(mn, 1), 1);
}

async function checkClipEffect(check, ctx) {
  if (check.effect === 'blur' && check.pixelFallback !== false) {
    const base = checkClipEffectState(check, ctx);
    // A blur baked by run_ffmpeg is only recorded from the command text, which does not
    // say whether it was limited to a window; judge those by pixels.
    const blurs = (clip0Effects(check, ctx)).filter(e => lookMatches(e, 'blur'));
    // ...unless the command limited it with enable=between(t,...), which is recorded as the range.
    const bakedOnly = base.pass && blurs.every(e => e.baked && !e.range);
    if ((base.pass && !bakedOnly) || check.absent) return base;
    const clip = clipOrOpen(check, ctx);
    if (!clip?.afterPath) return base;
    // SMPTE-bar fixtures keep hard edges under gblur, so measure pixel change
    // inside the blurred window and, if given, no change outside it.
    const parts = [];
    let pass = true;
    for (const t of check.changedAt ?? [2]) {
      const d = await frameDelta(clip.beforePath, clip.afterPath, t);
      if (d < (check.minDelta ?? 3)) pass = false;
      parts.push('t=' + t + ' delta=' + round1(d));
    }
    for (const t of check.unchangedAt ?? []) {
      const d = await frameDelta(clip.beforePath, clip.afterPath, t);
      if (d > (check.maxDelta ?? 2)) pass = false;
      parts.push('t=' + t + ' delta=' + round1(d));
    }
    return { pass, evidence: base.evidence + ' ' + parts.join(' ') };
  }
  const state = checkClipEffectState(check, ctx);
  // A vignette recorded from the run_ffmpeg command text is not proof it is in the
  // picture, so also require the corners to be darker relative to the centre than before.
  if (check.effect === 'vignette' && check.pixelCheck !== false && state.pass && !check.absent) {
    const clip = clipOrOpen(check, ctx);
    if (clip?.afterPath && clip?.beforePath) {
      const t = check.timeSec ?? 2;
      // The source may have been rotated or cropped, which changes the corner/centre
      // ratio by itself, so judge the output frame alone: a vignette puts it below 1.
      const after = await cornerCenterRatio(clip.afterPath, t);
      const pass = after <= (check.maxCornerRatio ?? 1.0);
      return { pass, evidence: state.evidence + ' corner/centre=' + round3(after) };
    }
  }
  return state;
}

function checkClipEffectState(check, ctx) {
  const clip = clipOrOpen(check, ctx);
  const effects = clip?.afterState?.effects || [];
  const present = effects.some(entry => {
    if (!lookMatches(entry, check.effect)) return false;
    if (!check.range) return true;
    if (!entry.range) return false;
    const tol = check.range.toleranceSec ?? 1;
    return Math.abs(entry.range.start - check.range.start) <= tol && Math.abs(entry.range.end - check.range.end) <= tol;
  });
  const desc = effects.map(e => {
    const p = e.params || {};
    const label = p.filter ?? p.preset ?? p.mode ?? p.effect ?? p.name ?? '';
    return e.effect + (label ? ':' + label : '') + (e.range ? '@' + e.range.start + '-' + e.range.end : '');
  }).join(',') || 'none';
  const pass = check.absent ? !present : present;
  return { pass, evidence: check.effect + '=' + (present ? 'present' : 'absent') + ' effects=' + desc };
}

async function checkFrameLook(check, ctx) {
  const clip = clipOrOpen(check, ctx);
  if (!clip?.afterPath) return fail('frame=missing');
  const t = check.timeSec ?? 0.5;
  const after = meanRgb(await readFrame(clip.afterPath, t));
  const before = meanRgb(await readFrame(clip.beforePath, t));
  const luma = c => 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
  const mean = (Math.abs(after.r - before.r) + Math.abs(after.g - before.g) + Math.abs(after.b - before.b)) / 3;
  let pass = true;
  const want = check.look;
  if (want === 'grayscale') pass = after.saturation <= (check.maxSaturation ?? 0.06);
  else if (want === 'color') pass = after.saturation >= (check.minSaturation ?? 0.15);
  else if (want === 'brighter') pass = luma(after) - luma(before) >= (check.minDelta ?? 8);
  else if (want === 'darker') pass = luma(before) - luma(after) >= (check.minDelta ?? 8);
  else if (want === 'warmer') pass = (after.r - after.b) - (before.r - before.b) >= (check.minDelta ?? 6);
  else if (want === 'cooler') pass = (after.b - after.r) - (before.b - before.r) >= (check.minDelta ?? 6);
  else if (want === 'more_saturated') pass = after.saturation - before.saturation >= (check.minDelta ?? 0.03);
  else if (want === 'changed') pass = mean >= (check.minDelta ?? 6);
  else if (want === 'unchanged') pass = mean <= (check.maxDelta ?? 6);
  return {
    pass,
    evidence: 't=' + t + ' sat=' + round3(before.saturation) + '->' + round3(after.saturation)
      + ' luma=' + round1(luma(before)) + '->' + round1(luma(after))
      + ' rb=' + round1(before.r - before.b) + '->' + round1(after.r - after.b) + ' meanDelta=' + round1(mean),
  };
}

function normLang(value) {
  return String(value ?? '').trim().toLowerCase().replace(/_/g, '-');
}

const LANG_NAMES = { zh: 'chinese', es: 'spanish', de: 'german', ar: 'arabic', en: 'english' };

function checkCaptions(check, ctx) {
  const clip = clipOrOpen(check, ctx);
  const caps = (clip?.afterState?.effects || []).filter(e => e.effect === 'captions');
  if (check.absent) {
    // No caption entry may be recorded at all (e.g. speechless media: any
    // captions entry means the tool reported captions it cannot have heard).
    const desc = caps.map(c => c.params?.tool).join(',') || 'none';
    return { pass: caps.length === 0, evidence: 'captions=' + desc };
  }
  let pass = caps.length > 0;
  if (check.language) {
    const want = normLang(check.language);
    pass = caps.some(c => {
      const got = normLang(c.params?.target_language);
      if (want === 'same') return c.params?.tool === 'generate_captions' && (!got || got === 'auto');
      return got === want || got.startsWith(want + '-') || got === (LANG_NAMES[want] || '#');
    });
  }
  if (check.translationOnly) pass = pass && caps.some(c => c.params?.translation_only === true);
  const desc = caps.map(c => c.params?.tool + ':' + (normLang(c.params?.target_language) || 'same') + (c.params?.translation_only ? ':only' : '')).join(',') || 'none';
  return { pass, evidence: 'captions=' + desc };
}

function checkOverlayText(check, ctx) {
  const clip = clipOrOpen(check, ctx);
  const overlays = clip?.afterState?.overlays || [];
  const re = new RegExp(check.pattern, 'i');
  const hit = overlays.find(o => re.test(String(o.text || '')));
  let pass = Boolean(hit);
  if (hit && check.position === 'top') pass = Number(hit.y) <= (check.maxY ?? 200);
  if (check.absent) pass = !hit;
  return {
    pass,
    evidence: 'overlays=' + (overlays.map(o => JSON.stringify(o.text) + '@' + o.x + ',' + o.y + '/' + o.fontsize).join(',') || 'none'),
  };
}

function checkTraceCall(check, ctx) {
  const names = new Set(check.tools || []);
  const calls = flatTrace(ctx.trace).filter(c => names.has(c.name) && (check.allowFailed || c.result?.ok !== false));
  let matched = calls;
  if (check.args) {
    matched = calls.filter(c => Object.entries(check.args).every(([key, want]) => {
      const got = key.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), c.args);
      if (want && typeof want === 'object' && want.pattern) return new RegExp(want.pattern, 'i').test(typeof got === 'string' ? got : JSON.stringify(got ?? ''));
      if (want && typeof want === 'object' && (want.min != null || want.max != null)) {
        const n = Number(got);
        return Number.isFinite(n) && (want.min == null || n >= want.min) && (want.max == null || n <= want.max);
      }
      return stable(got) === stable(want) || String(got).toLowerCase() === String(want).toLowerCase();
    }));
  }
  const pass = check.absent ? matched.length === 0 : matched.length >= (check.min ?? 1);
  return { pass, evidence: 'calls=' + calls.length + ' matched=' + matched.length + ' tools=' + (calls.map(c => c.name).join('+') || 'none') };
}

async function checkAudioSignature(check, ctx) {
  if (!ctx.artifactPath || !ctx.sourcePath) return fail('signature=missing');
  const [out, src] = await Promise.all([decodeMono(ctx.artifactPath), decodeMono(ctx.sourcePath)]);
  if (check.differ) return checkAudioReplaced(check, out, src);
  const a = audioSignature(out.pcm, out.sampleRate, check.out[0], check.out[1]);
  const b = audioSignature(src.pcm, src.sampleRate, check.src[0], check.src[1]);
  const match = signaturesMatch(a, b);
  return { pass: match, evidence: 'out@' + check.out.join('-') + ' vs src@' + check.src.join('-') + ': ' + (match ? 'match' : 'diff') + ' zcr=' + round3(a.zcr) + '/' + round3(b.zcr) };
}

/**
 * differ:true — "the original audio in this window is gone", graded by
 * correlation against the source window instead of tone statistics. The old
 * ZCR-proximity reading called the executor's 330 Hz stand-in bed the same
 * tone as the 440 Hz source (zcr 0.083 vs 0.110, inside the 0.05 tolerance)
 * and failed genuinely replaced artifacts on Main eval runs 30–35.
 * Correlation separates the cases by ~0.94 (see AUDIO_REPLACED_MAX_CORR).
 */
function checkAudioReplaced(check, out, src) {
  const windows = 'out@' + check.out.join('-') + ' vs src@' + check.src.join('-');
  const r = audioCorrelation(out, src, check.out, check.src);
  if (r.corr == null) {
    // Correlation is undefined when a window is near-silent. Output silent
    // where the source had sound = replaced; sound where the source was
    // silent = new audio; silence on both sides proves nothing (fail, strict).
    const replaced = r.reason === 'out-silent' || r.reason === 'src-silent';
    return { pass: replaced, evidence: `${windows}: corr=n/a(${r.reason}) outRms=${round3(r.outRms)} srcRms=${round3(r.srcRms)}` };
  }
  const pass = Math.abs(r.corr) < AUDIO_REPLACED_MAX_CORR;
  return { pass, evidence: `${windows}: corr=${round3(r.corr)} lag=${round3(r.lagSec)}s max=${AUDIO_REPLACED_MAX_CORR}` };
}

function checkProjectClipCount(check, ctx) {
  const n = ctx.afterProject?.videoClips?.length ?? -1;
  return { pass: n === check.expected, evidence: 'clips=' + n };
}

function checkProjectDuration(check, ctx) {
  const d = ctx.afterProject?.duration;
  const pass = typeof d === 'number' && Math.abs(d - check.expected) <= (check.toleranceSec ?? 0.5);
  return { pass, evidence: 'projectDuration=' + d };
}

/**
 * The artifact itself, probed: which stream kinds it carries and how long it
 * runs. Used where the deliverable is the file (an export, a soundtrack mux,
 * a still turned into a video) — a reply claiming success is not evidence.
 * Params: hasVideo / hasAudio (booleans, either may be omitted), duration
 * (seconds) with toleranceSec (default 1).
 */
async function checkArtifactMedia(check, ctx) {
  if (!ctx.artifactPath || !(await exists(ctx.artifactPath))) return fail('artifact=missing');
  const info = await ffprobe(ctx.artifactPath);
  const hasVideo = info.width != null && info.height != null;
  let pass = true;
  if (check.hasVideo != null && hasVideo !== check.hasVideo) pass = false;
  if (check.hasAudio != null && info.hasAudio !== check.hasAudio) pass = false;
  if (check.duration != null) {
    const tol = check.toleranceSec ?? 1;
    if (info.duration == null || Math.abs(info.duration - check.duration) > tol) pass = false;
  }
  return {
    pass,
    evidence: `video=${hasVideo ? 'yes' : 'no'} audio=${info.hasAudio ? 'yes' : 'no'} duration=${info.duration == null ? 'none' : round1(info.duration)}`,
  };
}

/**
 * How many visually distinct pictures the artifact shows over its duration:
 * frames are sampled evenly, each reduced to its mean RGB, and greedily
 * clustered — a frame starts a new picture when its mean colour is more than
 * `minMeanDelta` (mean absolute RGB distance) from every cluster so far.
 * Grades a collage/slideshow claim mechanically: a single-photo artifact, or
 * one that never changes picture, scores 1. Params: `minDistinct` (default 2),
 * `samples` (default 12), `minMeanDelta` (default 20).
 */
async function checkFramesDistinct(check, ctx) {
  if (!ctx.artifactPath || !(await exists(ctx.artifactPath))) return fail('distinct=missing');
  const info = await ffprobe(ctx.artifactPath);
  if (!(info.duration > 0) || !info.width) return fail('distinct=no-video');
  const samples = check.samples ?? 12;
  const minDelta = check.minMeanDelta ?? 20;
  const centers = [];
  for (let i = 0; i < samples; i += 1) {
    const t = ((i + 0.5) / samples) * info.duration;
    let stats;
    try {
      stats = meanRgb(await readFrame(ctx.artifactPath, t));
    } catch {
      continue;
    }
    const color = [stats.r, stats.g, stats.b];
    const known = centers.some(c => (Math.abs(c[0] - color[0]) + Math.abs(c[1] - color[1]) + Math.abs(c[2] - color[2])) / 3 <= minDelta);
    if (!known) centers.push(color);
  }
  const pass = centers.length >= (check.minDistinct ?? 2);
  const desc = centers.map(c => c.map(v => Math.round(v)).join(',')).join('|') || 'none';
  return { pass, evidence: `distinct=${centers.length} samples=${samples} colors=${desc}` };
}

/**
 * A vignette darkens the corners relative to the centre. Samples frames and
 * compares the mean luminance of the four corner boxes (20% of width/height
 * each) with the centre box (middle 30%): pass when the corner/centre ratio
 * is at most `maxRatio` (default 0.8). A uniform picture scores ~1.0, so the
 * check cannot pass on an un-vignetted artifact. Params: `times` (seconds;
 * default the 25/50/75% points of the duration).
 */
async function checkVignettePresent(check, ctx) {
  if (!ctx.artifactPath || !(await exists(ctx.artifactPath))) return fail('vignette=missing');
  const info = await ffprobe(ctx.artifactPath);
  if (!(info.duration > 0) || !info.width || !info.height) return fail('vignette=no-video');
  const times = check.times ?? [0.25, 0.5, 0.75].map(f => f * info.duration);
  const luma = (stats) => 0.299 * stats.r + 0.587 * stats.g + 0.114 * stats.b;
  const ratios = [];
  for (const t of times) {
    let frame;
    try {
      frame = await readFrame(ctx.artifactPath, t);
    } catch {
      continue;
    }
    const { width, height } = frame;
    const cw = Math.floor(width * 0.2);
    const ch = Math.floor(height * 0.2);
    const corners = [
      meanRgb(frame, { x: 0, y: 0, w: cw, h: ch }),
      meanRgb(frame, { x: width - cw, y: 0, w: cw, h: ch }),
      meanRgb(frame, { x: 0, y: height - ch, w: cw, h: ch }),
      meanRgb(frame, { x: width - cw, y: height - ch, w: cw, h: ch }),
    ];
    const center = meanRgb(frame, {
      x: Math.floor(width * 0.35), y: Math.floor(height * 0.35),
      w: Math.floor(width * 0.3), h: Math.floor(height * 0.3),
    });
    const centerL = luma(center);
    if (!(centerL > 0)) continue;
    ratios.push((corners.reduce((sum, c) => sum + luma(c), 0) / corners.length) / centerL);
  }
  if (!ratios.length) return fail('vignette=no-frames');
  const mean = ratios.reduce((sum, r) => sum + r, 0) / ratios.length;
  const pass = mean <= (check.maxRatio ?? 0.8);
  return { pass, evidence: `cornerCenterRatio=${round3(mean)} frames=${ratios.map(r => round3(r)).join(',')}` };
}

function checkReplyQuestion(check, ctx) {
  const reply = String(ctx.reply || '');
  const asks = /[?\uFF1F]/.test(reply) || /\b(what|which|could you|please (tell|specify)|let me know)\b/i.test(reply);
  return { pass: asks, evidence: 'asksQuestion=' + (asks ? 'yes' : 'no') };
}


async function loudnessLufs(file) {
  try {
    const { stderr } = await ffmpeg(['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'ebur128', '-f', 'null', '-']);
    const all = [...String(stderr).matchAll(/I:\s*(-?[\d.]+|-inf)\s*LUFS/g)];
    if (!all.length) return null;
    const v = all[all.length - 1][1];
    return v === '-inf' ? -120 : Number(v);
  } catch (error) {
    return null;
  }
}

async function checkLoudness(check, ctx) {
  if (!ctx.artifactPath) return fail('lufs=missing');
  const lufs = await loudnessLufs(ctx.artifactPath);
  const pass = lufs != null && Math.abs(lufs - check.expected) <= (check.toleranceLu ?? 1.5);
  return { pass, evidence: 'lufs=' + (lufs == null ? 'none' : round1(lufs)) + ' expected=' + check.expected };
}

async function checkContainerFormat(check, ctx) {
  if (!ctx.artifactPath) return fail('format=missing');
  const ext = String(ctx.artifactPath).split('.').pop().toLowerCase();
  const want = (check.formats || [check.format]).map(f => String(f).toLowerCase());
  return { pass: want.includes(ext), evidence: 'container=' + ext };
}

function checkSoundtrack(check, ctx) {
  const tracks = ctx.afterProject?.audioTracks || [];
  const music = tracks.filter(t => t.kind === 'music');
  return { pass: music.length >= (check.min ?? 1), evidence: 'musicTracks=' + music.length };
}

// ---- Recolouring text already in a photo (recolor_text) --------------------
// The region comes from check.region or the fixture's measured glyph bbox
// (ctx.fixture.bbox, wired by the task runner like the titled fixture's).

function regionOf(check, ctx) {
  return check.region || ctx.fixture?.bbox || null;
}

function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  let hue = 0;
  if (delta > 0) {
    if (max === rn) hue = 60 * (((gn - bn) / delta) % 6);
    else if (max === gn) hue = 60 * ((bn - rn) / delta + 2);
    else hue = 60 * ((rn - gn) / delta + 4);
  }
  if (hue < 0) hue += 360;
  return { hue, saturation: max === 0 ? 0 : delta / max, value: max };
}

function hueDistance(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function isTargetColor(r, g, b, targetHsv) {
  const hsv = rgbToHsv(r, g, b);
  return hueDistance(hsv.hue, targetHsv.hue) <= 25 && hsv.saturation > 0.35 && hsv.value > 0.25;
}

/**
 * Of the lettering inside the region, what share matches the target colour
 * (hue within ±25°, saturated, not dark)? "Lettering" = the source pixels
 * that are not the region's background (per-channel median colour; glyphs
 * and their anti-aliased edges sit far from it). A raw bbox share would cap
 * at the glyphs' area coverage of the box (~0.41 for the textphoto fixture),
 * so the share is measured over the lettering pixels themselves — that is
 * the quantity "the text turned yellow" actually claims.
 */
function inkColorShare(source, artifact, region, target) {
  const { width, height } = source;
  const targetHsv = rgbToHsv(target.r, target.g, target.b);
  const x0 = Math.max(0, Math.floor(region.x));
  const y0 = Math.max(0, Math.floor(region.y));
  const x1 = Math.min(width, x0 + Math.floor(region.w));
  const y1 = Math.min(height, y0 + Math.floor(region.h));
  const channels = [[], [], []];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 3;
      channels[0].push(source.rgb[i]);
      channels[1].push(source.rgb[i + 1]);
      channels[2].push(source.rgb[i + 2]);
    }
  }
  const medianOf = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] || 0;
  };
  const background = { r: medianOf(channels[0]), g: medianOf(channels[1]), b: medianOf(channels[2]) };
  let ink = 0;
  let sourceHits = 0;
  let artifactHits = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 3;
      const d = Math.hypot(
        source.rgb[i] - background.r,
        source.rgb[i + 1] - background.g,
        source.rgb[i + 2] - background.b,
      );
      if (d < 60) continue;
      ink += 1;
      if (isTargetColor(source.rgb[i], source.rgb[i + 1], source.rgb[i + 2], targetHsv)) sourceHits += 1;
      if (isTargetColor(artifact.rgb[i], artifact.rgb[i + 1], artifact.rgb[i + 2], targetHsv)) artifactHits += 1;
    }
  }
  return {
    inkPixels: ink,
    sourceShare: ink ? sourceHits / ink : 0,
    artifactShare: ink ? artifactHits / ink : 0,
  };
}

/**
 * The lettering inside the region must be the target colour afterwards:
 * share of ink pixels matching the target at least `minShare` (default 0.5),
 * while the source's own share stays at or below `maxSourceShare` (default
 * 0.05) — the before/after pair is what proves the colour actually changed.
 * Params: color (name or hex), region.
 */
async function checkRegionColorShare(check, ctx) {
  const region = regionOf(check, ctx);
  if (!region) return fail('share=no-region');
  const target = resolveTargetColor(String(check.color || ''));
  if (!target) return fail(`share=bad-color:${check.color}`);
  if (!ctx.artifactPath || !(await exists(ctx.artifactPath))) return fail('share=missing');
  if (!ctx.sourcePath || !(await exists(ctx.sourcePath))) return fail('share=no-source');
  const [artifact, source] = await Promise.all([readFrame(ctx.artifactPath, 0), readFrame(ctx.sourcePath, 0)]);
  const { inkPixels, sourceShare, artifactShare } = inkColorShare(source, artifact, region, target);
  if (!inkPixels) return fail('share=no-ink-pixels');
  const pass = artifactShare >= (check.minShare ?? 0.5) && sourceShare <= (check.maxSourceShare ?? 0.05);
  return {
    pass,
    evidence: `inkShare=${round3(artifactShare)} sourceInkShare=${round3(sourceShare)} inkPixels=${inkPixels}`,
  };
}

/**
 * Pixels OUTSIDE the region must be essentially unchanged vs the source:
 * mean absolute per-channel difference at most `tolerance` (default 6).
 * Params: region.
 */
async function checkRegionUnchanged(check, ctx) {
  const region = regionOf(check, ctx);
  if (!region) return fail('outside=no-region');
  if (!ctx.artifactPath || !ctx.sourcePath) return fail('outside=missing');
  const [artifact, source] = await Promise.all([readFrame(ctx.artifactPath, 0), readFrame(ctx.sourcePath, 0)]);
  if (artifact.width !== source.width || artifact.height !== source.height) {
    return fail(`outside=size-mismatch ${artifact.width}x${artifact.height} vs ${source.width}x${source.height}`);
  }
  const { width, height } = source;
  const x0 = Math.max(0, Math.floor(region.x));
  const y0 = Math.max(0, Math.floor(region.y));
  const x1 = Math.min(width, x0 + Math.floor(region.w));
  const y1 = Math.min(height, y0 + Math.floor(region.h));
  let sum = 0;
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
      const i = (y * width + x) * 3;
      sum += (Math.abs(artifact.rgb[i] - source.rgb[i])
        + Math.abs(artifact.rgb[i + 1] - source.rgb[i + 1])
        + Math.abs(artifact.rgb[i + 2] - source.rgb[i + 2])) / 3;
      count += 1;
    }
  }
  const mean = count ? sum / count : 0;
  return { pass: mean <= (check.tolerance ?? 6), evidence: `outsideMeanAbsDiff=${round3(mean)}` };
}

/**
 * The glyphs themselves must survive the recolour (recolour, not paint-over
 * or retype): Pearson correlation of the luminance maps INSIDE the region,
 * source vs artifact, at least `minCorrelation` (default 0.9). Params: region.
 */
async function checkGlyphsPreserved(check, ctx) {
  const region = regionOf(check, ctx);
  if (!region) return fail('glyphs=no-region');
  if (!ctx.artifactPath || !ctx.sourcePath) return fail('glyphs=missing');
  const [artifact, source] = await Promise.all([readFrame(ctx.artifactPath, 0), readFrame(ctx.sourcePath, 0)]);
  const { width, height } = source;
  const x0 = Math.max(0, Math.floor(region.x));
  const y0 = Math.max(0, Math.floor(region.y));
  const x1 = Math.min(width, x0 + Math.floor(region.w));
  const y1 = Math.min(height, y0 + Math.floor(region.h));
  const lum = (frame, i) => 0.299 * frame.rgb[i] + 0.587 * frame.rgb[i + 1] + 0.114 * frame.rgb[i + 2];
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  let n = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 3;
      const a = lum(source, i);
      const b = lum(artifact, i);
      sx += a;
      sy += b;
      sxx += a * a;
      syy += b * b;
      sxy += a * b;
      n += 1;
    }
  }
  const denom = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  const correlation = denom > 0 ? (n * sxy - sx * sy) / denom : 0;
  return { pass: correlation >= (check.minCorrelation ?? 0.9), evidence: `lumCorrelation=${round3(correlation)}` };
}

export async function gradeTask(task, ctx) {
  const checks = [];
  for (const check of task.checks || []) {
    let result;
    try {
      result = await runCheck(check, ctx);
    } catch (error) {
      result = { pass: false, evidence: `error=${error?.message || 'check failed'}` };
    }
    checks.push({ id: check.id, pass: Boolean(result.pass), evidence: String(result.evidence || '') });
  }
  return { id: task.id, pass: checks.every(check => check.pass), checks };
}
