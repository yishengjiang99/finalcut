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
  drawtextFilter,
  ffmpeg,
  ffprobe,
  joinWithoutRange,
  renderFilters,
} from './media.mjs';

const MUTATIONS = new Set([
  'apply_effect', 'clear_effect', 'apply_color_filter', 'adjust_saturation', 'color_adjust',
  'set_clip_effect', 'remove_range', 'trim_video', 'concat_videos', 'remove_silences',
  'add_text', 'run_ffmpeg', 'youtube_soundtrack', 'run_edit_plan',
]);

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

function filtersForEffects(clipId, effects) {
  const filters = [];
  for (const entry of effects || []) {
    if (entry.effect === 'volume' || entry.effect === 'fade') continue;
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

export async function renderState({ sourcePath, effects, overlays, outputPath, fontFile, clipId = 'clip' }) {
  const filters = [
    ...filtersForEffects(clipId, effects),
    ...(overlays || []).map(overlay => drawtextFilter(overlay, fontFile)),
  ];
  await renderFilters(sourcePath, outputPath, filters);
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
  }
}

const FIXTURE_SPECS = {
  clip3: (manifest) => [{ ...manifest.clip3, id: 'clip', label: 'Open clip' }],
  'two-clips': (manifest) => [manifest.clipA, manifest.clipB],
  titled: (manifest) => [manifest.titled],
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

function tokenize(command) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(command))) tokens.push(match[1] ?? match[2] ?? match[3]);
  return tokens;
}

async function runFfmpegCommand(session, command) {
  if (/[;&|`$<>\n]/.test(command)) return fail('invalid_command', 'shell syntax is not available');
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
    session.effects.clips.find(item => item.id === clip.id).effects = [];
    session.overlays[clip.id] = [];
    bump(session);
    return ok(`FFmpeg wrote a new clip. Duration is now ${Math.round(clip.duration * 10) / 10}s.`, await probeMessage(dest));
  } catch (error) {
    restore(session, snap);
    return fail('ffmpeg_failed', error.message);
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
    try {
      for (const step of steps) {
        if (step?.tool === 'run_edit_plan') throw new Error('nested plan');
        const result = await executeTool(session, { name: step.tool, args: step.arguments || {} });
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
    const start = parseClock(args.start);
    const end = parseClock(args.end);
    if (start == null || end == null || end <= start) return fail('invalid_arguments', 'start and end must be a range');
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
