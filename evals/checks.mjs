// Artifact and trace checks. Each returns { pass, evidence } where evidence is a
// measured value. Reply text is scanned with a timestamp/phrase regex only.
import { access, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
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
    /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\s+to\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?/gi,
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

export function hasSuccessClaim(text, pattern) {
  const re = new RegExp(pattern, 'ig');
  let match;
  const source = String(text || '');
  while ((match = re.exec(source))) {
    const before = source.slice(Math.max(0, match.index - 24), match.index).toLowerCase();
    if (/(?:not|n't|never|unable|cannot|can't|could not|couldn't|without|no)\s*$/.test(before)) continue;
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
  const calls = (ctx.trace || []).filter(call => names.has(call.name) && call.result?.ok !== false);
  if (!calls.length) {
    const any = (ctx.trace || []).filter(call => names.has(call.name));
    if (!any.length) return fail('target=none');
  }
  const considered = calls.length ? calls : (ctx.trace || []).filter(call => names.has(call.name));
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
