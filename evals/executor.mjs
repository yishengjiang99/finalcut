// Local stand-in for the editor that runs tool calls the model returns.
// Mutations go through the real effect ledger and ffmpeg. A YouTube fetch uses
// the real yt-dlp error classifier; the default downloader is a stub that
// prints yt-dlp's "Video unavailable" line and does not touch the network.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { applyEffect, clearEffect, createEffectProject } from '../src/effects/effectProject.js';
import { listEffects } from '../src/effects/effectModel.js';
import { applyEffectFilters } from '../src/server/ffmpegOps.js';
import { analyzeMediaFile } from '../src/server/mediaAnalysis.js';
import { searchMediaIndex } from '../src/server/mediaIndex.js';
import { formatAnalyzeSummary, formatSearchResults, summarizeIndex } from '../src/mediaAnalysisClient.js';
import {
  buildSilenceCutGraph,
  parseSilenceDetectLog,
  silenceCutOptions,
  silenceDetectFilter,
  silenceRangesToKeepRanges,
} from '../src/server/silenceCut.js';
import { fetchYouTubeAudio, parseYouTubeVideoId } from '../server/tools/youtube-audio-tool.js';
import {
  detectBlack,
  detectSilence,
  drawtextFilter,
  ffmpeg,
  ffprobe,
  joinWithoutRange,
  renderFilters,
} from './media.mjs';
import { resolveRemoveRangeTimes } from '../src/removeRange.js';

// Grouped iOS colour/look tools (build 67+). Each is stored on the clip as an
// effect entry named after the tool, and rendered with an ffmpeg approximation.
export const GROUPED_COLOR_TOOLS = [
  'lut', 'apply_filter', 'stylize', 'channel_mixer', 'color_adjust',
  'blur_sharpen', 'vignette_grain',
];
export const LEGACY_COLOR_TOOLS = ['adjust_brightness', 'adjust_contrast', 'adjust_hue'];

const LUT_PRESETS = new Set([
  'noir', 'chrome', 'fade', 'instant', 'mono', 'process', 'tonal', 'cinematic',
  'warm_film', 'cool_film', 'bleach_bypass', 'golden_hour', 'moody', 'matte', 'vivid', 'pastel',
]);
const GRAY_LOOKS = new Set(['mono', 'noir', 'tonal']);

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

/** ffmpeg approximation of one grouped tool call. Returns null for an unknown preset. */
export function groupedFilter(tool, args = {}) {
  const intensity = clamp(num(args.intensity, 1), 0, 1);
  const name = String(args.preset ?? args.name ?? args.effect ?? '').toLowerCase();
  if (tool === 'lut') {
    if (!LUT_PRESETS.has(name)) return null;
    if (GRAY_LOOKS.has(name)) return intensity >= 0.999 ? 'hue=s=0' : `hue=s=${(1 - intensity).toFixed(3)}`;
    if (name === 'warm_film' || name === 'golden_hour') return `colorbalance=rs=${(0.25 * intensity).toFixed(3)}:bs=${(-0.25 * intensity).toFixed(3)}`;
    if (name === 'cool_film') return `colorbalance=rs=${(-0.25 * intensity).toFixed(3)}:bs=${(0.25 * intensity).toFixed(3)}`;
    if (name === 'vivid') return `eq=saturation=${(1 + 0.5 * intensity).toFixed(3)}`;
    if (name === 'fade' || name === 'pastel' || name === 'matte') return `eq=saturation=${(1 - 0.35 * intensity).toFixed(3)}:contrast=${(1 - 0.1 * intensity).toFixed(3)}`;
    return `eq=contrast=${(1 + 0.2 * intensity).toFixed(3)}:saturation=${(1 - 0.15 * intensity).toFixed(3)}`;
  }
  if (tool === 'apply_filter') {
    if (['max_component_gray', 'min_component_gray', 'threshold', 'dither'].includes(name)) return 'hue=s=0';
    return 'null';
  }
  if (tool === 'stylize') {
    if (name === 'x_ray') return 'negate,hue=s=0';
    if (name === 'sketch' || name === 'edges') return 'edgedetect';
    return 'null';
  }
  if (tool === 'channel_mixer') {
    if (['mono', 'grayscale', 'black_and_white'].includes(name)) return 'hue=s=0';
    return 'null';
  }
  if (tool === 'blur_sharpen') {
    const mode = String(args.mode || 'blur');
    if (mode === 'sharpen') return `unsharp=5:5:${(1.5 * Math.max(intensity, 0.2)).toFixed(2)}`;
    return `boxblur=${Math.max(1, Math.round(12 * Math.max(intensity, 0.2)))}:1`;
  }
  if (tool === 'vignette_grain') {
    const effect = String(args.effect || 'vignette');
    if (effect === 'grain') return 'noise=alls=12:allf=t';
    if (effect === 'vignette_and_grain') return 'vignette,noise=alls=12:allf=t';
    return 'vignette';
  }
  return null;
}

function withEnable(filter, range) {
  if (!range || typeof range.start !== 'number' || typeof range.end !== 'number') return filter;
  const enable = `enable='between(t,${range.start},${range.end})'`;
  return filter.split(',').map(part => (part.includes('=') ? `${part}:${enable}` : `${part}=${enable}`)).join(',');
}

function legacyColorFilter(tool, args = {}) {
  if (tool === 'adjust_brightness') return `eq=brightness=${clamp(num(args.brightness ?? args.value, 0), -1, 1)}`;
  if (tool === 'adjust_contrast') return `eq=contrast=${clamp(num(args.contrast ?? args.value, 1), 0, 3)}`;
  if (tool === 'adjust_hue') return `hue=h=${num(args.degrees ?? args.hue, 0)}`;
  return null;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function fail(code, message) {
  return { ok: false, error: code, executedOn: 'browser', message: `Failed: ${message}` };
}

function ok(message, output) {
  return { ok: true, executedOn: 'browser', message, ...(output ? { output } : {}) };
}

export function parseClock(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const hms = text.match(/^(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$/);
  if (hms) {
    const hours = hms[1] ? Number(hms[1]) : 0;
    return hours * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
  }
  const seconds = text.match(/^(\d+(?:\.\d+)?)s?$/i);
  return seconds ? Number(seconds[1]) : null;
}

const MUTATIONS = new Set([
  'apply_effect', 'clear_effect', 'apply_color_filter', 'adjust_saturation', 'color_adjust',
  'set_clip_effect', 'remove_range', 'trim_video', 'concat_videos', 'remove_silences',
  'add_text', 'run_ffmpeg', 'youtube_soundtrack', 'run_edit_plan',
  ...GROUPED_COLOR_TOOLS, ...LEGACY_COLOR_TOOLS, 'adjust_speed', 'set_clip_speed',
  'adjust_audio_volume', 'volume', 'mute_audio_track', 'apply_edits',
]);

function filtersForEffects(clipId, effects) {
  const filters = [];
  for (const entry of effects || []) {
    if (entry.effect === 'volume' || entry.effect === 'fade' || entry.effect === 'normalize' || entry.effect === 'dynamic_normalize' || entry.effect === 'captions') continue;
    if (entry.filter) {
      filters.push(withEnable(entry.filter, entry.range));
      continue;
    }
    if (GEOMETRY_EFFECTS.has(entry.effect)) {
      filters.push(entry.geometry);
      continue;
    }
    const { filter } = applyEffectFilters({
      target: { clipId },
      effect: entry.effect,
      params: entry.params || {},
      ...(entry.range ? { range: entry.range } : {}),
    });
    if (filter) filters.push(filter);
  }
  return filters;
}

const GEOMETRY_EFFECTS = new Set(['geometry']);

function audioFiltersFor(effects, speed) {
  const filters = [];
  for (const entry of effects || []) {
    if (entry.effect === 'normalize') {
      filters.push('loudnorm=I=' + num(entry.params?.target, -16) + ':TP=-1.5:LRA=11');
      continue;
    }
    if (entry.effect === 'dynamic_normalize') { filters.push('dynaudnorm'); continue; }
    if (entry.effect !== 'volume') continue;
    const v = num(entry.params?.volume, 1);
    filters.push(withEnable(`volume=${v}`, entry.range));
  }
  if (speed && speed !== 1) {
    let rest = speed;
    while (rest > 2) { filters.push('atempo=2'); rest /= 2; }
    while (rest < 0.5) { filters.push('atempo=0.5'); rest /= 0.5; }
    filters.push(`atempo=${rest.toFixed(4)}`);
  }
  return filters;
}

export async function renderState({ sourcePath, effects, overlays, outputPath, fontFile, clipId = 'clip', speed = 1 }) {
  const filters = [
    ...filtersForEffects(clipId, effects),
    ...(overlays || []).map(overlay => drawtextFilter(overlay, fontFile)),
  ];
  const audio = audioFiltersFor(effects, speed);
  if (speed && speed !== 1) filters.push(`setpts=PTS/${speed}`);
  if (!audio.length) {
    await renderFilters(sourcePath, outputPath, filters);
    return;
  }
  const args = ['-y', '-i', sourcePath];
  if (filters.length) args.push('-vf', filters.join(','));
  args.push('-af', audio.join(','), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', outputPath);
  await ffmpeg(args);
}

function clipEffects(session, clipId) {
  return session.effects.clips.find(clip => clip.id === clipId)?.effects || [];
}

function stateOf(session, clip) {
  return {
    effects: clone(clipEffects(session, clip.id)),
    overlays: clone(session.overlays[clip.id] || []),
  };
}

async function rerender(session, clipIds) {
  for (const id of clipIds) {
    const clip = session.clips.find(item => item.id === id);
    if (!clip) continue;
    const next = path.join(session.dir, `${clip.id}-r${session.revision + 1}.mp4`);
    await renderState({
      sourcePath: clip.sourcePath,
      effects: clipEffects(session, clip.id),
      overlays: session.overlays[clip.id] || [],
      outputPath: next,
      fontFile: session.font,
      clipId: clip.id,
      speed: clip.speed || 1,
    });
    clip.renderedPath = next;
    const info = await ffprobe(next);
    if (info.duration) clip.duration = info.duration;
  }
}

function targetIds(session, args) {
  const target = args?.target;
  if (target && typeof target === 'object') {
    if (typeof target.clipId === 'string') return [target.clipId];
    if (target.project === true) return session.clips.map(clip => clip.id);
  }
  if (typeof args?.clipId === 'string') return [args.clipId];
  return [session.selectedClipId];
}

function snapshot(session) {
  return {
    revision: session.revision,
    effects: clone(session.effects),
    overlays: clone(session.overlays),
    clips: session.clips.map(clip => ({
      id: clip.id,
      renderedPath: clip.renderedPath,
      sourcePath: clip.sourcePath,
      duration: clip.duration,
      speed: clip.speed || 1,
    })),
    audioTracks: clone(session.audioTracks),
    assetsExtra: clone(session.assetsExtra),
  };
}

function restore(session, snap) {
  session.revision = snap.revision;
  session.effects.clips = snap.effects.clips;
  session.effects.tracks = snap.effects.tracks;
  session.effects.undo = snap.effects.undo;
  session.effects.redo = snap.effects.redo;
  session.overlays = snap.overlays;
  session.audioTracks = snap.audioTracks;
  session.assetsExtra = snap.assetsExtra;
  for (const saved of snap.clips) {
    const clip = session.clips.find(item => item.id === saved.id);
    if (!clip) continue;
    clip.renderedPath = saved.renderedPath;
    clip.sourcePath = saved.sourcePath;
    clip.duration = saved.duration;
    clip.speed = saved.speed;
  }
}

const FIXTURE_SPECS = {
  clip3: (manifest) => [{ ...manifest.clip3, id: 'clip', label: 'Open clip' }],
  'two-clips': (manifest) => [manifest.clipA, manifest.clipB],
  titled: (manifest) => [manifest.titled],
  still: (manifest) => [manifest.still],
  textphoto: (manifest) => [manifest.textphoto],
  photos: (manifest) => [manifest.photoA, manifest.photoB, manifest.photoC],
};

export async function createSession({ manifest, fixture, task, dir }) {
  await mkdir(dir, { recursive: true });
  const font = manifest.font;
  const build = FIXTURE_SPECS[fixture];
  if (!build) throw new Error(`unknown fixture "${fixture}" (known: ${Object.keys(FIXTURE_SPECS).join(', ')})`);
  const specs = build(manifest);
  const clips = [];
  for (const spec of specs) {
    const id = spec.id || 'clip';
    clips.push({
      id,
      label: spec.label || id,
      still: Boolean(spec.still),
      assetId: `asset-${id}`,
      sourcePath: spec.file,
      originalPath: spec.file,
      renderedPath: spec.file,
      beforePath: spec.file,
      baselinePath: spec.file,
      duration: (await ffprobe(spec.file)).duration,
    });
  }
  const session = {
    dir,
    font,
    live: Boolean(task.live),
    clips,
    selectedClipId: task.selectedClipId || clips[clips.length - 1].id,
    overlays: Object.fromEntries(clips.map(clip => [clip.id, []])),
    effects: createEffectProject({ clips: clips.map(clip => ({ id: clip.id })) }),
    audioTracks: [],
    assetsExtra: [],
    indexes: {},
    revision: 1,
    youtubeFetches: 0,
    surface: task.surface || 'web',
  };
  if (fixture === 'titled') {
    const clip = clips[0];
    const overlay = manifest.titled.overlay;
    session.overlays[clip.id] = [clone(overlay)];
    applyEffect(session.effects, {
      target: { clipId: clip.id },
      effect: manifest.titled.effect.effect,
      params: manifest.titled.effect.params,
    });
    const baseline = path.join(dir, `${clip.id}-baseline.mp4`);
    const initial = path.join(dir, `${clip.id}-before.mp4`);
    await renderState({
      sourcePath: clip.sourcePath,
      effects: [],
      overlays: session.overlays[clip.id],
      outputPath: baseline,
      fontFile: font,
      clipId: clip.id,
    });
    await renderState({
      sourcePath: clip.sourcePath,
      effects: clipEffects(session, clip.id),
      overlays: session.overlays[clip.id],
      outputPath: initial,
      fontFile: font,
      clipId: clip.id,
    });
    clip.baselinePath = baseline;
    clip.beforePath = initial;
    clip.renderedPath = initial;
  } else {
    for (const clip of clips) {
      if (clip.still) {
        // A photo has no rendered baseline: the file itself is before/after
        // until a tool turns it into something else.
        clip.baselinePath = clip.sourcePath;
        clip.beforePath = clip.sourcePath;
        continue;
      }
      const baseline = path.join(dir, `${clip.id}-baseline.mp4`);
      await renderState({
        sourcePath: clip.sourcePath, effects: [], overlays: [], outputPath: baseline, fontFile: font, clipId: clip.id,
      });
      clip.baselinePath = baseline;
      clip.beforePath = clip.sourcePath;
    }
  }
  for (const clip of session.clips) clip.beforeState = stateOf(session, clip);
  return session;
}

export function projectSnapshot(session) {
  let cursor = 0;
  const videoClips = session.clips.map(clip => {
    const timelineStart = Math.round(cursor * 1000) / 1000;
    cursor += clip.duration || 0;
    return {
      id: clip.id,
      assetId: clip.assetId,
      timelineStart,
      sourceStart: 0,
      sourceEnd: Math.round((clip.duration || 0) * 1000) / 1000,
    };
  });
  const open = session.clips.find(clip => clip.id === session.selectedClipId) || session.clips[0];
  return {
    schemaVersion: 1,
    projectId: 'eval-project',
    revision: session.revision,
    name: 'eval',
    duration: Math.round(cursor * 1000) / 1000,
    canvas: { width: 1280, height: 720, fps: 25 },
    assets: [
      ...session.clips.map(clip => ({
        id: clip.assetId,
        type: 'video',
        label: clip.label,
        duration: Math.round((clip.duration || 0) * 1000) / 1000,
        hasAudio: true,
      })),
      ...session.assetsExtra,
    ],
    videoClips,
    audioTracks: session.audioTracks,
    selectedClipId: open.id,
  };
}

export function clipViews(session) {
  const views = {};
  for (const clip of session.clips) {
    views[clip.id] = {
      beforePath: clip.beforePath,
      afterPath: clip.renderedPath,
      baselinePath: clip.baselinePath,
      sourcePath: clip.sourcePath,
      beforeState: clip.beforeState,
      afterState: stateOf(session, clip),
    };
  }
  return views;
}

export function openClip(session) {
  return session.clips.find(clip => clip.id === session.selectedClipId) || session.clips[0];
}

async function probeMessage(file) {
  const info = await ffprobe(file);
  return {
    type: 'video',
    duration: info.duration == null ? undefined : Math.round(info.duration * 1000) / 1000,
    width: info.width || undefined,
    height: info.height || undefined,
    hasAudio: info.hasAudio,
  };
}

export async function mediaSummary(session) {
  return probeMessage(openClip(session).renderedPath);
}

function bump(session) {
  session.revision += 1;
}

async function applyNamedEffect(session, args, effect, params) {
  const ids = targetIds(session, args);
  const snap = snapshot(session);
  try {
    for (const id of ids) {
      applyEffect(session.effects, {
        target: { clipId: id },
        effect,
        params,
        ...(args.range ? { range: args.range } : {}),
      });
    }
    await rerender(session, ids);
    bump(session);
    return ok(`Applied ${effect} to ${ids.join(', ')}.`, await probeMessage(openClip(session).renderedPath));
  } catch (error) {
    restore(session, snap);
    return fail(error.code || 'invalid_arguments', error.message);
  }
}

async function cutOpenClip(session, start, end, verb) {
  const clip = openClip(session);
  const snap = snapshot(session);
  try {
    const output = path.join(session.dir, `${clip.id}-cut-r${session.revision + 1}.mp4`);
    await joinWithoutRange(clip.renderedPath, output, start, end);
    clip.renderedPath = output;
    clip.sourcePath = output;
    const info = await ffprobe(output);
    clip.duration = info.duration;
    // The cut is baked into the new source. Effects were already in the picture
    // only if we rendered them first; these tasks start with none.
    session.effects.clips.find(item => item.id === clip.id).effects = [];
    session.overlays[clip.id] = [];
    bump(session);
    return ok(`${verb} ${start}–${end}s. Duration is now ${Math.round(info.duration * 10) / 10}s.`, await probeMessage(output));
  } catch (error) {
    restore(session, snap);
    return fail('edit_failed', error.message);
  }
}

async function trimOpenClip(session, start, end) {
  const clip = openClip(session);
  const snap = snapshot(session);
  try {
    const output = path.join(session.dir, `${clip.id}-trim-r${session.revision + 1}.mp4`);
    await ffmpeg([
      '-y', '-i', clip.renderedPath,
      '-filter_complex',
      `[0:v]trim=start=${start}:end=${end},setpts=PTS-STARTPTS[v];[0:a]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS[a]`,
      '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
      output,
    ]);
    clip.renderedPath = output;
    clip.sourcePath = output;
    clip.duration = (await ffprobe(output)).duration;
    session.effects.clips.find(item => item.id === clip.id).effects = [];
    session.overlays[clip.id] = [];
    bump(session);
    return ok(`Trimmed to ${start}–${end}s. Duration is now ${Math.round(clip.duration * 10) / 10}s.`, await probeMessage(output));
  } catch (error) {
    restore(session, snap);
    return fail('edit_failed', error.message);
  }
}

function hasShellSyntaxOutsideQuotes(command) {
  let quote = null;
  for (const ch of command) {
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (';&|`$<>\n'.includes(ch)) return true;
  }
  return false;
}

function tokenize(command) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(command))) tokens.push(match[1] ?? match[2] ?? match[3]);
  return tokens;
}

const FFMPEG_EFFECT_PATTERNS = [
  [/\b(boxblur|gblur|avgblur|smartblur|bilateral)\b/, 'blur_sharpen', 'blur'],
  [/\bvignette\b/, 'vignette_grain', 'vignette'],
  [/\bnoise=/, 'vignette_grain', 'grain'],
  [/hue=s=0\b|colorchannelmixer=\.3:\.4:\.3/, 'color_filter', 'black_and_white'],
];

function enableRange(text) {
  const m = text.match(/between\(\s*t\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/);
  return m ? { start: Number(m[1]), end: Number(m[2]) } : null;
}

async function runFfmpegCommand(session, command) {
  // ';' inside quotes is filtergraph syntax (split/concat chains), not shell.
  if (hasShellSyntaxOutsideQuotes(command)) return fail('invalid_command', 'shell syntax is not available');
  const tokens = tokenize(command);
  if (!tokens.length || tokens[0] !== 'ffmpeg') return fail('invalid_command', 'command must start with ffmpeg');
  const outputToken = tokens[tokens.length - 1];
  if (!/^output\.(mp4|mov|mkv|webm)$/i.test(outputToken)) {
    return fail('invalid_command', 'the last argument must be output.mp4');
  }
  const clip = openClip(session);
  const dest = path.join(session.dir, `${clip.id}-ffmpeg-r${session.revision + 1}.mp4`);
  const args = [];
  for (let i = 1; i < tokens.length - 1; i += 1) {
    const token = tokens[i];
    if (token === 'input') args.push(clip.renderedPath);
    else if (token.includes('..') || token.startsWith('/') || token.startsWith('~')) {
      return fail('invalid_command', 'only the input file is available');
    } else args.push(token);
  }
  args.push(dest);
  const snap = snapshot(session);
  try {
    await ffmpeg(['-y', ...args]);
    clip.renderedPath = dest;
    clip.sourcePath = dest;
    clip.duration = (await ffprobe(dest)).duration;
    const ledgerEntry = session.effects.clips.find(item => item.id === clip.id);
    const cmdText = args.join(' ');
    const copiesVideo = /-c:v\s+copy|-vcodec\s+copy/.test(cmdText);
    // Captions are metadata on the clip, so an audio-only pass (-c:v copy) or a later
    // filter pass keeps them. Video effects already applied are baked into the frames.
    const kept = (ledgerEntry.effects || []).filter(e => e.effect === 'captions' || e.baked || copiesVideo);
    for (const [re, effect, label] of FFMPEG_EFFECT_PATTERNS) {
      if (re.test(cmdText)) kept.push({ effect, params: { tool: 'run_ffmpeg', label, effect: label }, range: enableRange(cmdText), filter: 'null', baked: true });
    }
    ledgerEntry.effects = kept;
    bump(session);
    return ok(`FFmpeg wrote a new clip. Duration is now ${Math.round(clip.duration * 10) / 10}s.`, await probeMessage(dest));
  } catch (error) {
    restore(session, snap);
    return fail('ffmpeg_failed', error.message);
  }
}


function clipLedger(session, id) {
  return session.effects.clips.find(item => item.id === id);
}

async function applyLookFilter(session, args, name, filter, params) {
  const ids = targetIds(session, args);
  const snap = snapshot(session);
  try {
    for (const id of ids) {
      const ledger = clipLedger(session, id);
      if (!ledger) throw Object.assign(new Error('no clip ' + id), { code: 'clip_not_found' });
      ledger.effects.push({ effect: name, params, range: args.range ? { ...args.range } : null, filter });
    }
    await rerender(session, ids);
    bump(session);
    return ok('Applied ' + name + ' to ' + ids.join(', ') + '.', await probeMessage(openClip(session).renderedPath));
  } catch (error) {
    restore(session, snap);
    return fail(error.code || 'edit_failed', error.message);
  }
}

async function applyLook(session, name, args) {
  let filter;
  let params;
  if (LEGACY_COLOR_TOOLS.includes(name)) {
    filter = legacyColorFilter(name, args);
    params = { ...args };
    delete params.target;
    delete params.range;
  } else if (name === 'color_adjust') {
    const adjusts = Array.isArray(args.adjust) ? args.adjust.map(String) : [];
    if (!adjusts.length) return fail('invalid_arguments', 'color_adjust needs adjust[]');
    const intensity = clamp(num(args.intensity, 0.5), 0, 1);
    const parts = [];
    let saturation = null;
    if (adjusts.includes('less_saturation')) saturation = 1 - intensity;
    if (adjusts.includes('more_saturation') || adjusts.includes('more_vibrance')) saturation = 1 + intensity;
    if (saturation != null) parts.push('eq=saturation=' + saturation.toFixed(3));
    if (adjusts.includes('warmer')) parts.push('colorbalance=rm=' + (0.6 * intensity).toFixed(3) + ':bm=' + (-0.6 * intensity).toFixed(3));
    if (adjusts.includes('cooler')) parts.push('colorbalance=rm=' + (-0.6 * intensity).toFixed(3) + ':bm=' + (0.6 * intensity).toFixed(3));
    filter = parts.join(',') || 'null';
    params = { adjust: adjusts, intensity, ...(saturation != null ? { saturation } : {}) };
  } else {
    filter = groupedFilter(name, args);
    if (filter == null) return fail('invalid_arguments', name + ': unknown preset');
    params = { ...args };
    delete params.target;
    delete params.range;
  }
  const ids = targetIds(session, args);
  const snap = snapshot(session);
  try {
    for (const id of ids) {
      const ledger = clipLedger(session, id);
      if (!ledger) throw Object.assign(new Error('no clip ' + id), { code: 'clip_not_found' });
      ledger.effects.push({ effect: name, params, range: args.range ? { ...args.range } : null, filter });
    }
    await rerender(session, ids);
    bump(session);
    return ok('Applied ' + name + ' to ' + ids.join(', ') + '.', await probeMessage(openClip(session).renderedPath));
  } catch (error) {
    restore(session, snap);
    return fail(error.code || 'edit_failed', error.message);
  }
}

async function applySpeed(session, args) {
  const speed = num(args.speed ?? args.factor, NaN);
  if (!(speed > 0) || speed > 16) return fail('invalid_arguments', 'speed must be between 0 and 16');
  const ids = targetIds(session, args);
  const snap = snapshot(session);
  try {
    for (const id of ids) {
      const clip = session.clips.find(item => item.id === id);
      if (clip) clip.speed = (clip.speed || 1) * speed;
    }
    await rerender(session, ids);
    // Bake the speed change, like the web client does (adjust_speed replaces the clip
    // bytes). Later ranges are then in the timeline the user sees now.
    for (const id of ids) {
      const clip = session.clips.find(item => item.id === id);
      if (!clip || !clip.speed || clip.speed === 1) continue;
      const baked = path.join(session.dir, id + '-baked-r' + (session.revision + 1) + '.mp4');
      await renderState({
        sourcePath: clip.sourcePath, effects: clipEffects(session, id), overlays: [],
        outputPath: baked, fontFile: session.font, clipId: id, speed: clip.speed,
      });
      clip.sourcePath = baked;
      clip.speed = 1;
      const ledger = clipLedger(session, id);
      // Baked entries stay visible to the checks but must not render again. Audio
      // effects ignore `filter`, so drop them: their sound is already in the file.
      if (ledger) ledger.effects = ledger.effects
        .filter(e => !['volume', 'fade', 'normalize', 'dynamic_normalize'].includes(e.effect))
        .map(e => ({ ...e, range: null, filter: 'null', baked: true }));
    }
    await rerender(session, ids);
    bump(session);
    const f = x => Math.round(x * 10) / 10;
    return ok('Speed set to ' + speed + 'x. Duration is now ' + f(openClip(session).duration) + 's. Times shift with the speed: a moment at T seconds before is now at ' + f(1 / speed) + ' * T seconds. Ranges on later edits (range.start/range.end) are in the current timeline, so multiply timestamps from the original request by ' + f(1 / speed) + ' (divide by the speed ' + speed + '). A phrase like "the first 2 seconds" or "the last 3 seconds" means that span of the current timeline, so do not scale it.', await probeMessage(openClip(session).renderedPath));
  } catch (error) {
    restore(session, snap);
    return fail('edit_failed', error.message);
  }
}

function volumeValue(name, args) {
  if (name === 'mute_audio_track') return args.muted === false ? 1 : 0;
  if (name === 'audio_effect') {
    if (String(args.effect) === 'mute') return 0;
    if (args.volume != null) return num(args.volume, 1);
    return null;
  }
  let v = args.volume ?? args.level ?? args.value;
  if (typeof v === 'string') {
    const pct = v.trim().match(/^(\d+(?:\.\d+)?)\s*%$/);
    v = pct ? Number(pct[1]) / 100 : Number(v);
  }
  v = Number(v);
  if (!Number.isFinite(v)) return null;
  if (v > 4) v /= 100;
  return Math.max(0, v);
}

async function applyVolume(session, name, args) {
  const v = volumeValue(name, args);
  if (v == null) return fail('invalid_arguments', name + ' needs a volume');
  const ids = name === 'mute_audio_track' && !args.target ? session.clips.map(c => c.id) : targetIds(session, args);
  const snap = snapshot(session);
  try {
    for (const id of ids) {
      const ledger = clipLedger(session, id);
      if (!ledger) continue;
      ledger.effects = ledger.effects.filter(e => !(e.effect === 'volume' && !e.range && !args.range));
      ledger.effects.push({ effect: 'volume', params: { volume: v }, range: args.range ? { ...args.range } : null });
    }
    await rerender(session, ids);
    bump(session);
    return ok('Volume set to ' + v + ' on ' + ids.join(', ') + '.');
  } catch (error) {
    restore(session, snap);
    return fail('edit_failed', error.message);
  }
}

async function applyGeometry(session, name, args) {
  const ids = targetIds(session, args);
  const clip = session.clips.find(item => item.id === ids[0]) || openClip(session);
  const info = await ffprobe(clip.renderedPath);
  let geometry;
  if (name === 'crop_video') {
    const w = num(args.width, NaN); const h = num(args.height, NaN);
    if (!(w > 0 && h > 0)) {
      const got = Object.keys(args).filter(k => !['target', 'range', 'clipId'].includes(k));
      return fail('invalid_arguments', 'crop_video needs width and height in pixels (x and y optional). crop_video takes only: width, height, x, y. Got: ' + (got.join(', ') || 'nothing') + '. Example: { op: "crop_video", width: 720, height: 720, x: 0, y: 280 }. For a square or other aspect ratio, resize_video with preset "1:1" and fit "crop" also works.');
    }
    geometry = 'crop=' + w + ':' + h + ':' + num(args.x, 0) + ':' + num(args.y, 0);
  } else if (name === 'resize_video') {
    const w = num(args.width, -1); const h = num(args.height, -1);
    geometry = 'scale=' + w + ':' + h;
  } else if (name === 'resize_video_preset') {
    const preset = String(args.preset ?? args.aspect ?? args.ratio ?? args.aspect_ratio ?? '').toLowerCase();
    if (/9[:x]16|vertical|story|reel|tiktok/.test(preset)) geometry = 'crop=ih*9/16:ih,scale=720:1280';
    else if (/1[:x]1|square/.test(preset)) geometry = 'crop=min(iw\\,ih):min(iw\\,ih)';
    else if (/16[:x]9|landscape/.test(preset)) geometry = 'crop=iw:iw*9/16';
    else if (/4[:x]5/.test(preset)) geometry = 'crop=ih*4/5:ih';
    else if (/5[:x]4/.test(preset)) geometry = 'crop=iw:iw*4/5';
    else return fail('invalid_arguments', 'unknown preset ' + preset);
  } else if (name === 'rotate_video') {
    const angle = num(args.angle ?? args.degrees, 0);
    geometry = angle === 90 || angle === -270 ? 'transpose=1' : angle === -90 || angle === 270 ? 'transpose=2' : angle === 180 || angle === -180 ? 'hflip,vflip' : 'rotate=' + angle + '*PI/180';
  } else if (name === 'flip_video_horizontal') geometry = 'hflip';
  else geometry = 'vflip';
  const snap = snapshot(session);
  try {
    for (const id of ids) {
      clipLedger(session, id)?.effects.push({ effect: 'geometry', params: { tool: name }, geometry, range: null });
    }
    await rerender(session, ids);
    bump(session);
    const after = await probeMessage(openClip(session).renderedPath);
    return ok(name + ' applied: ' + info.width + 'x' + info.height + ' -> ' + after.width + 'x' + after.height + '.', after);
  } catch (error) {
    restore(session, snap);
    return fail('edit_failed', error.message);
  }
}

/** Captions are a live overlay in the app; the eval records them in clip state. */
async function applyCaptions(session, name, args) {
  const ids = targetIds(session, args);
  for (const id of ids) {
    const ledger = clipLedger(session, id);
    if (!ledger) continue;
    if (name === 'style_captions') {
      const last = [...ledger.effects].reverse().find(e => e.effect === 'captions');
      if (last) last.params = { ...last.params, style: { ...args } };
      continue;
    }
    ledger.effects = ledger.effects.filter(e => e.effect !== 'captions');
    ledger.effects.push({
      effect: 'captions',
      params: {
        tool: name,
        target_language: args.target_language ?? args.translate_language ?? args.language ?? null,
        translation_only: args.translation_only === true,
        mode: args.mode ?? null,
      },
      range: null,
    });
  }
  bump(session);
  return ok(name + ': captions added to ' + ids.join(', ') + '.');
}

async function removeClip(session, args) {
  const id = args.clipId || args.target?.clipId;
  const index = session.clips.findIndex(clip => clip.id === id);
  if (index < 0) return fail('clip_not_found', 'no clip ' + id);
  session.clips.splice(index, 1);
  if (session.selectedClipId === id) session.selectedClipId = session.clips[0]?.id;
  bump(session);
  return ok('Removed ' + id + '. ' + session.clips.length + ' clips left.');
}


/** Deterministic stand-in for generated music: a quiet 330 Hz bed mixed under the clip audio. */
async function addSoundtrack(session, args) {
  const clip = openClip(session);
  const under = args.original_volume == null ? 1 : num(args.original_volume, 1);
  const output = path.join(session.dir, clip.id + '-music-r' + (session.revision + 1) + '.mp4');
  const snap = snapshot(session);
  try {
    await ffmpeg([
      '-y', '-i', clip.renderedPath,
      '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000',
      '-filter_complex', '[0:a]volume=' + under + '[a0];[1:a]volume=0.35[a1];[a0][a1]amix=inputs=2:duration=first:normalize=0[a]',
      '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-shortest', output,
    ]);
    clip.renderedPath = output;
    clip.sourcePath = output;
    session.audioTracks = [...session.audioTracks, { id: 'music-' + (session.revision + 1), label: 'Generated soundtrack', kind: 'music', clips: [] }];
    bump(session);
    return ok('Added a generated soundtrack under the original audio.');
  } catch (error) {
    restore(session, snap);
    return fail('edit_failed', error.message);
  }
}

async function convertFormat(session, args) {
  const format = String(args.format || args.target_format || '').toLowerCase().replace(/^\./, '');
  if (!['mp4', 'webm', 'mov', 'mkv', 'avi'].includes(format)) return fail('invalid_arguments', 'unsupported format ' + format);
  const clip = openClip(session);
  const output = path.join(session.dir, clip.id + '-fmt-r' + (session.revision + 1) + '.' + format);
  const snap = snapshot(session);
  try {
    const codec = format === 'webm' ? ['-c:v', 'libvpx', '-c:a', 'libvorbis'] : ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac'];
    await ffmpeg(['-y', '-i', clip.renderedPath, ...codec, output]);
    clip.renderedPath = output;
    clip.sourcePath = output;
    clip.format = format;
    bump(session);
    return ok('Converted to ' + format + '.');
  } catch (error) {
    restore(session, snap);
    return fail('edit_failed', error.message);
  }
}

/** Real classifier, stubbed yt-dlp that answers "Video unavailable" for this id. */
export async function stubUnavailableYouTube(url) {
  const videoId = parseYouTubeVideoId(url) || 'aaaaaaaaaaa';
  const run = async (_bin, args) => {
    if (args.includes('--version')) {
      return { code: 0, stdout: '2026.10.21\n', stderr: '', timedOut: false, spawnError: null };
    }
    return {
      code: 1,
      stdout: '',
      stderr: `ERROR: [youtube] ${videoId}: Video unavailable\n`,
      timedOut: false,
      spawnError: null,
    };
  };
  return fetchYouTubeAudio({ url }, {
    run,
    bin: 'yt-dlp',
    cacheDir: path.join(sessionTmp(url), 'unused'),
    ttlMs: 1,
    now: () => 0,
  });
}

function sessionTmp(url) {
  return path.join('/tmp', `eval-yt-${parseYouTubeVideoId(url) || 'x'}`);
}

async function youtube(session, args) {
  session.youtubeFetches += 1;
  if (openClip(session).still) {
    // The web client's youtube_soundtrack refuses photos outright
    // (toolFunctions.js: "YouTube soundtrack is not supported for photos").
    return {
      ok: false,
      error: 'failed',
      executedOn: 'browser',
      message: 'Failed to add YouTube soundtrack: YouTube soundtrack is not supported for photos',
    };
  }
  const url = typeof args?.url === 'string' ? args.url : '';
  if (!url) return fail('invalid_youtube_url', 'url is required');
  try {
    if (session.live) await fetchYouTubeAudio({ url });
    else await stubUnavailableYouTube(url);
    // A successful fetch would add a track. The dead-link stub never gets here.
    session.audioTracks = [...session.audioTracks, {
      id: `yt-${session.youtubeFetches}`,
      label: 'YouTube soundtrack',
      kind: 'music',
      clips: [],
    }];
    bump(session);
    return ok('Soundtrack applied from YouTube.');
  } catch (error) {
    return {
      ok: false,
      error: error.code || 'youtube_fetch_failed',
      executedOn: 'server',
      message: `Failed to add YouTube soundtrack: ${error.message || 'Could not fetch that YouTube audio'}`,
    };
  }
}

export async function executeTool(session, call) {
  const name = call.name;
  const args = call.args || {};
  if (name === 'run_edit_plan') {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    const snap = snapshot(session);
    const outputs = {};
    const substitute = (value) => {
      if (typeof value === 'string') {
        const m = value.match(/^\$([A-Za-z_][\w-]*)\.([A-Za-z_]\w*)$/);
        if (!m) return value;
        const out = outputs[m[1]];
        if (!out || out[m[2]] == null) throw new Error('unresolved step reference ' + value);
        return out[m[2]];
      }
      if (Array.isArray(value)) return value.map(substitute);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v)]));
      return value;
    };
    try {
      for (const step of steps) {
        if (step?.tool === 'run_edit_plan') throw new Error('nested plan');
        const stepArgs = substitute(step.arguments || {});
        const result = await executeTool(session, { name: step.tool, args: stepArgs });
        if (step?.id) {
          const ids = targetIds(session, stepArgs);
          outputs[step.id] = { clipId: ids[0] ?? session.selectedClipId, ...(result.output || {}) };
        }
        if (result.ok === false) throw new Error(result.message);
      }
      return ok(`Ran ${steps.length} steps.`);
    } catch (error) {
      restore(session, snap);
      return fail('plan_failed', error.message);
    }
  }
  if (name === 'list_effects') {
    const effects = listEffects({ category: args.category });
    return ok(JSON.stringify({ effects }).slice(0, 500));
  }
  if (name === 'get_video_info' || name === 'get_video_dimensions') {
    const info = await probeMessage(openClip(session).renderedPath);
    return ok(`duration=${info.duration}s ${info.width}x${info.height}`, info);
  }
  if (name === 'get_project_timeline' || name === 'get_project_info' || name === 'list_project_assets' || name === 'get_project_duration') {
    const project = projectSnapshot(session);
    return ok(JSON.stringify({
      revision: project.revision,
      duration: project.duration,
      selectedClipId: project.selectedClipId,
      videoClipOrder: project.videoClips.map(clip => clip.id),
      videoClips: project.videoClips,
      assets: project.assets,
    }).slice(0, 500));
  }
  if (name === 'get_clip_details') {
    const id = args.clipId;
    const clip = session.clips.find(item => item.id === id);
    if (!clip) return fail('clip_not_found', `no clip ${id}`);
    return ok(JSON.stringify({
      id: clip.id,
      label: clip.label,
      duration: clip.duration,
      effects: clipEffects(session, clip.id),
      textOverlays: session.overlays[clip.id] || [],
      selected: clip.id === session.selectedClipId,
    }));
  }
  if (name === 'analyze_media') {
    const ids = targetIds(session, args);
    const clip = session.clips.find(item => item.id === ids[0]) || openClip(session);
    const index = await analyzeMediaFile({
      inputPath: clip.renderedPath,
      assetId: clip.assetId,
      features: args.features,
      range: args.range,
    });
    session.indexes[clip.id] = index;
    const summary = summarizeIndex(index);
    return {
      ok: true,
      executedOn: 'server',
      message: formatAnalyzeSummary(summary, clip.label),
      output: summary,
    };
  }
  if (name === 'search_media') {
    const ids = targetIds(session, args);
    const clip = session.clips.find(item => item.id === ids[0]) || openClip(session);
    const index = session.indexes[clip.id];
    if (!index) return fail('no_index', 'no media index yet; call analyze_media first');
    const body = searchMediaIndex(index, {
      query: args.query || '',
      kinds: args.kinds,
      range: args.range,
      limit: args.limit,
      cursor: args.cursor,
    });
    if (body.ok === false) return fail(body.code || 'search_failed', body.error || 'search failed');
    return { ok: true, executedOn: 'server', message: formatSearchResults(body, clip.label), output: body };
  }
  if (name === 'apply_effect') {
    const snap = snapshot(session);
    try {
      const applied = applyEffect(session.effects, args);
      await rerender(session, applied.appliedTo || targetIds(session, args));
      bump(session);
      return ok(`Applied ${applied.effect} to ${(applied.appliedTo || []).join(', ')}.`, await probeMessage(openClip(session).renderedPath));
    } catch (error) {
      restore(session, snap);
      return fail(error.code || 'invalid_arguments', error.message);
    }
  }
  if (name === 'clear_effect') {
    const snap = snapshot(session);
    try {
      const cleared = clearEffect(session.effects, args);
      const ids = cleared.clearedFrom?.length ? cleared.clearedFrom : targetIds(session, args);
      if (!args.effect) {
        for (const id of ids) session.overlays[id] = [];
      }
      await rerender(session, ids);
      bump(session);
      return ok(args.effect ? `Cleared ${args.effect}.` : 'Cleared every effect on the target.', await probeMessage(openClip(session).renderedPath));
    } catch (error) {
      restore(session, snap);
      return fail(error.code || 'invalid_arguments', error.message);
    }
  }
  if (name === 'apply_color_filter') {
    return applyNamedEffect(session, args, 'color_filter', { filter: args.filter, intensity: args.intensity });
  }
  if (name === 'adjust_saturation') {
    return applyNamedEffect(session, args, 'color_controls', { saturation: args.saturation });
  }
  if (name === 'color_adjust' && Array.isArray(args.adjust) && args.adjust.length
      && typeof args.values?.saturation !== 'number' && args.adjust.some(a => /warm|cool|vibrance|more_saturation/.test(String(a)))) {
    const adjusts = args.adjust.map(String);
    const kShift = Math.abs(num(args.values?.temperature_shift_k, 0));
    const intensity = clamp(args.intensity != null ? num(args.intensity, 0.6) : (kShift ? kShift / 1000 : 0.6), 0.1, 1);
    const parts = [];
    if (adjusts.includes('more_saturation') || adjusts.includes('more_vibrance')) parts.push('eq=saturation=' + (1 + intensity).toFixed(3));
    if (adjusts.includes('less_saturation')) parts.push('eq=saturation=' + (1 - intensity).toFixed(3));
    if (adjusts.includes('warmer')) parts.push('colorbalance=rm=' + (0.6 * intensity).toFixed(3) + ':bm=' + (-0.6 * intensity).toFixed(3));
    if (adjusts.includes('cooler')) parts.push('colorbalance=rm=' + (-0.6 * intensity).toFixed(3) + ':bm=' + (0.6 * intensity).toFixed(3));
    return applyLookFilter(session, args, name, parts.join(','), { adjust: adjusts, intensity });
  }
  if (name === 'color_adjust') {
    const saturation = typeof args.values?.saturation === 'number'
      ? args.values.saturation
      : (Array.isArray(args.adjust) && args.adjust.includes('less_saturation') && Number(args.intensity) >= 0.95 ? 0 : null);
    if (saturation == null) return fail('invalid_arguments', 'color_adjust needs values.saturation or a full-strength less_saturation');
    return applyNamedEffect(session, args, 'color_controls', {
      saturation,
      ...(typeof args.values?.brightness === 'number' ? { brightness: args.values.brightness } : {}),
      ...(typeof args.values?.contrast === 'number' ? { contrast: args.values.contrast } : {}),
    });
  }
  if (name === 'add_text') {
    const ids = targetIds(session, args);
    for (const id of ids) {
      session.overlays[id] = [...(session.overlays[id] || []), {
        text: args.text,
        x: args.x ?? 10,
        y: args.y ?? 10,
        fontsize: args.fontsize ?? 24,
        color: args.color || 'white',
      }];
    }
    await rerender(session, ids);
    bump(session);
    return ok(`Added text on ${ids.join(', ')}.`);
  }
  if (name === 'remove_range') {
    let start = parseClock(args.start);
    let end = parseClock(args.end);
    if (start == null || end == null) {
      const clip = openClip(session);
      const info = await ffprobe(clip.renderedPath);
      const silences = await detectSilence(clip.renderedPath, { minSec: 0.5 });
      const blacks = await detectBlack(clip.renderedPath, { minSec: 0.5 });
      const resolved = resolveRemoveRangeTimes({
        start,
        end,
        duration: info.duration,
        silences,
        blacks,
      });
      if (!resolved) return fail('invalid_arguments', 'could not determine the middle section to remove');
      start = resolved.start;
      end = resolved.end;
    }
    if (end <= start) return fail('invalid_arguments', 'start and end must be a range');
    return cutOpenClip(session, start, end, 'Removed');
  }
  if (name === 'trim_video') {
    const start = parseClock(args.start);
    const end = parseClock(args.end);
    if (start == null || end == null || end <= start) return fail('invalid_arguments', 'start and end must be a range');
    return trimOpenClip(session, start, end);
  }
  if (name === 'remove_silences') {
    const clip = openClip(session);
    const info = await ffprobe(clip.renderedPath);
    const opts = silenceCutOptions(args);
    const { stderr } = await ffmpeg([
      '-i', clip.renderedPath, '-af', silenceDetectFilter(opts), '-vn', '-f', 'null', '-',
    ]);
    const parsed = parseSilenceDetectLog(stderr);
    const silences = parsed.ranges.map(range => ({ ...range }));
    if (parsed.openStart != null) silences.push({ start: parsed.openStart, end: info.duration });
    const keep = silenceRangesToKeepRanges(silences, info.duration, opts);
    const graph = buildSilenceCutGraph(keep, { hasAudio: info.hasAudio });
    if (!graph) return ok('No silence long enough to cut. The clip was not changed.');
    const output = path.join(session.dir, `${clip.id}-silence-r${session.revision + 1}.mp4`);
    const snap = snapshot(session);
    try {
      await ffmpeg([
        '-y', '-i', clip.renderedPath, '-filter_complex', graph, '-map', '[outv]', '-map', '[outa]',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
        output,
      ]);
      clip.renderedPath = output;
      clip.sourcePath = output;
      clip.duration = (await ffprobe(output)).duration;
      bump(session);
      return ok(`Cut silences. Duration is now ${Math.round(clip.duration * 10) / 10}s.`, await probeMessage(output));
    } catch (error) {
      restore(session, snap);
      return fail('edit_failed', error.message);
    }
  }
  if (name === 'concat_videos') {
    const ids = Array.isArray(args.clipIds) ? args.clipIds : [];
    const parts = ids.map(id => session.clips.find(clip => clip.id === id)).filter(Boolean);
    if (parts.length < 2) return fail('invalid_arguments', 'concat_videos needs at least two clip ids');
    const list = path.join(session.dir, 'concat.txt');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(list, parts.map(clip => `file '${clip.renderedPath.replace(/'/g, `'\\''`)}'`).join('\n'));
    const output = path.join(session.dir, `concat-r${session.revision + 1}.mp4`);
    try {
      await ffmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', output]);
    } catch {
      await ffmpeg([
        '-y', '-f', 'concat', '-safe', '0', '-i', list,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', output,
      ]);
    }
    const clip = openClip(session);
    clip.renderedPath = output;
    clip.sourcePath = output;
    clip.duration = (await ffprobe(output)).duration;
    bump(session);
    return ok(`Joined ${parts.length} clips.`, await probeMessage(output));
  }
  if (GROUPED_COLOR_TOOLS.includes(name) || LEGACY_COLOR_TOOLS.includes(name)) {
    return applyLook(session, name, args);
  }
  if (name === 'adjust_speed' || name === 'set_clip_speed') {
    return applySpeed(session, args);
  }
  if (name === 'adjust_audio_volume' || name === 'volume' || name === 'mute_audio_track' || name === 'audio_effect') {
    return applyVolume(session, name, args);
  }
  if (['crop_video', 'resize_video', 'resize_video_preset', 'rotate_video', 'flip_video_horizontal', 'flip_video_vertical'].includes(name)) {
    return applyGeometry(session, name, args);
  }
  if (name === 'generate_captions' || name === 'lyric_captions' || name === 'style_captions') {
    return applyCaptions(session, name, args);
  }
  if (name === 'remove_video_clip') {
    return removeClip(session, args);
  }
  if (name === 'apply_edits') {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    if (!edits.length) return fail('invalid_arguments', 'apply_edits needs edits[]');
    const snap = snapshot(session);
    for (const edit of edits) {
      const { op, ...rest } = edit || {};
      const sub = op === 'resize_video' && rest.preset && rest.width == null
        ? { name: 'resize_video_preset', args: { ...rest, ...(args.target ? { target: args.target } : {}) } }
        : { name: op, args: { ...rest, ...(args.target ? { target: args.target } : {}) } };
      const result = await executeTool(session, sub);
      if (result.ok === false) {
        restore(session, snap);
        return fail(result.error || 'edit_failed', 'apply_edits step ' + op + ': ' + result.message);
      }
    }
    return ok('Applied ' + edits.length + ' edits.', await probeMessage(openClip(session).renderedPath));
  }
  if (name === 'normalize_audio') {
    return executeTool(session, { name: 'apply_effect', args: { ...args, effect: 'normalize', params: { target: num(args.target ?? args.lufs, -16) } } });
  }
  if (name === 'add_soundtrack' || name === 'generate_soundtrack') {
    return addSoundtrack(session, args);
  }
  if (name === 'convert_video_format') {
    return convertFormat(session, args);
  }
  if (name === 'set_clip_original_audio') {
    const gain = args.enabled === false ? 0 : num(args.gain, 1);
    return applyVolume(session, 'volume', { ...args, volume: gain, target: args.clipId ? { clipId: args.clipId } : args.target });
  }
  if (name === 'run_ffmpeg') return runFfmpegCommand(session, String(args.command || ''));
  if (name === 'youtube_soundtrack') return youtube(session, args);
  if (MUTATIONS.has(name)) return fail('unsupported_on_device', `${name} is not executed by this harness`);
  return fail('unsupported_on_device', `${name} is not available in this eval`);
}

/** What the model reads. Same shape as the web client's tool result. */
export function modelToolContent(result) {
  const message = String(result?.message || '').trim().slice(0, 600);
  if (result?.ok === false) {
    return {
      ok: false,
      error: result.error || 'failed',
      executedOn: result.executedOn || 'browser',
      message: message || 'The tool returned no result.',
    };
  }
  return {
    ok: true,
    executedOn: result?.executedOn || 'browser',
    message,
    ...(result?.output ? { output: result.output } : {}),
  };
}
