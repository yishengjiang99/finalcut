// Deterministic ffmpeg 4.4.2 compiler for RenderGraph v1.
//
// Produces argv arrays (never a shell string) and a bounded -filter_complex
// graph mapped to [vout] / [aout]. migrateSingleChainToRenderGraph lifts an
// existing single-chain edit (run_edit_plan steps, effect list, title, audio)
// onto the same IR so current executors can move over incrementally.

import {
  CAPTION_COLOR_FIELDS,
  RENDER_GRAPH_VERSION,
  RenderGraphError,
  cloneRenderGraph,
  createRenderGraph,
  isSafeRenderColor,
  validateRenderGraph,
} from './renderGraph.js';
import { applyEffectFilters, buildVisualFilter, escapeDrawtext } from './ffmpegOps.js';
import { findEffect } from '../effects/effectModel.js';

export { RENDER_GRAPH_VERSION };

const X264 = ['-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-preset', 'veryfast'];
const AMIX = 'amix=inputs=INPUTS:duration=first:dropout_transition=2';

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function fmt(n) {
  return String(round4(n));
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function enableWindow(start, end) {
  if (!isFiniteNumber(start) && !isFiniteNumber(end)) return null;
  const from = isFiniteNumber(start) ? start : 0;
  if (!isFiniteNumber(end)) return `gte(t,${fmt(from)})`;
  return `between(t,${fmt(from)},${fmt(end)})`;
}

/** atempo accepts 0.5–2.0 per instance on ffmpeg 4.4.2, so other speeds chain. */
export function atempoChain(speed) {
  const filters = [];
  let remaining = speed;
  while (remaining < 0.5 - 1e-9) {
    filters.push('atempo=0.5');
    remaining *= 2;
  }
  while (remaining > 2.0 + 1e-9) {
    filters.push('atempo=2.0');
    remaining /= 2;
  }
  if (Math.abs(remaining - 1) > 1e-9 || filters.length === 0) {
    filters.push(`atempo=${fmt(remaining)}`);
  }
  return filters;
}

function compileEffectFilter(effect, { mediaDuration } = {}) {
  const name = (effect.name ?? effect.effect ?? '').trim();
  const { resolved, filter } = applyEffectFilters({
    target: { project: true },
    effect: name,
    params: effect.params,
    range: effect.range,
  }, { mediaDuration, mediaType: 'video' });
  if (!filter) {
    throw new RenderGraphError(`effect "${name}" produced no ffmpeg filter`);
  }
  return { resolved, filter };
}

function inputIndexById(graph) {
  const map = new Map();
  graph.inputs.forEach((input, index) => map.set(input.id, index));
  return map;
}

function sortedLayers(graph) {
  return graph.layers.slice().sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : 1));
}

function baseLayer(graph) {
  const videos = sortedLayers(graph).filter(layer => layer.kind === 'video' || layer.kind === 'overlay');
  return videos.find(layer => layer.kind === 'video' && layer.role !== 'overlay' && layer.role !== 'pip') || videos[0] || null;
}

function layerWindow(layer, canvasDuration) {
  const start = isFiniteNumber(layer.start) ? layer.start : 0;
  const end = isFiniteNumber(layer.end) ? layer.end : canvasDuration;
  return { start, end };
}

function safePath(value, field) {
  if (typeof value !== 'string' || !value) {
    throw new RenderGraphError(`${field} path is required`);
  }
  if (value.includes('\0')) throw new RenderGraphError(`${field} path is invalid`);
  return value;
}

function drawtextFilter({ text, x, y, fontsize, color, start, end, opacity }, canvasDuration) {
  const parts = [
    'drawtext=expansion=none',
    `text=${escapeDrawtext(text)}`,
    `x=${fmt(x ?? 10)}`,
    `y=${fmt(y ?? 10)}`,
    `fontsize=${Math.round(fontsize ?? 24)}`,
    `fontcolor=${color || 'white'}`,
  ];
  if (isFiniteNumber(opacity) && opacity < 1) {
    parts.push(`alpha=${fmt(opacity)}`);
  }
  let filter = parts.join(':');
  const enable = enableWindow(start, end);
  const full = (!isFiniteNumber(start) || start <= 0)
    && (!isFiniteNumber(end) || (isFiniteNumber(canvasDuration) && end >= canvasDuration - 1e-6));
  if (enable && !full) filter += `:enable='${enable}'`;
  return filter;
}

function videoPrepChain(layer, { canvasDuration, mediaDuration }) {
  const filters = [];
  const sourceStart = isFiniteNumber(layer.sourceStart) ? layer.sourceStart : null;
  const sourceEnd = isFiniteNumber(layer.sourceEnd) ? layer.sourceEnd : null;
  if (sourceStart !== null || sourceEnd !== null) {
    const start = sourceStart ?? 0;
    filters.push(sourceEnd !== null ? `trim=start=${fmt(start)}:end=${fmt(sourceEnd)}` : `trim=start=${fmt(start)}`);
    filters.push('setpts=PTS-STARTPTS');
  }
  const speed = isFiniteNumber(layer.speed) ? layer.speed : 1;
  if (Math.abs(speed - 1) > 1e-9) filters.push(`setpts=PTS/${fmt(speed)}`);
  for (const effect of layer.effects || []) {
    const { resolved, filter } = compileEffectFilter(effect, { mediaDuration });
    if (resolved.channel === 'audio') continue;
    filters.push(filter);
  }
  if (isFiniteNumber(layer.scale) && Math.abs(layer.scale - 1) > 1e-9) {
    filters.push(`scale=trunc(iw*${fmt(layer.scale)}/2)*2:trunc(ih*${fmt(layer.scale)}/2)*2`);
  }
  if (isFiniteNumber(layer.opacity) && layer.opacity < 1) {
    filters.push('format=yuva420p', `colorchannelmixer=aa=${fmt(layer.opacity)}`);
  }
  void canvasDuration;
  return filters;
}

function audioPrepChain(track, { inputHasAudio, mediaDuration, canvasDuration }) {
  const filters = [];
  if (!inputHasAudio) {
    const duration = isFiniteNumber(canvasDuration) ? canvasDuration : (mediaDuration || 1);
    const silent = [`anullsrc=channel_layout=stereo:sample_rate=44100`, `atrim=duration=${fmt(duration)}`, 'asetpts=PTS-STARTPTS'];
    if (isFiniteNumber(track.start) && track.start > 0) {
      const ms = Math.round(track.start * 1000);
      silent.push(`adelay=${ms}|${ms}`);
    }
    if (isFiniteNumber(track.end)) silent.push(`volume=0:enable='gte(t,${fmt(track.end)})'`);
    return silent;
  }
  const sourceStart = isFiniteNumber(track.sourceStart) ? track.sourceStart : (isFiniteNumber(track.startOffset) ? track.startOffset : null);
  const sourceEnd = isFiniteNumber(track.sourceEnd) ? track.sourceEnd : null;
  if (sourceStart !== null || sourceEnd !== null) {
    const start = sourceStart ?? 0;
    filters.push(sourceEnd !== null ? `atrim=start=${fmt(start)}:end=${fmt(sourceEnd)}` : `atrim=start=${fmt(start)}`);
    filters.push('asetpts=PTS-STARTPTS');
  }
  const speed = isFiniteNumber(track.speed) ? track.speed : 1;
  if (Math.abs(speed - 1) > 1e-9) filters.push(...atempoChain(speed));
  const volume = track.mute ? 0 : (isFiniteNumber(track.volume) ? track.volume : 1);
  if (Math.abs(volume - 1) > 1e-9 || track.mute) filters.push(`volume=${fmt(volume)}`);
  if (isFiniteNumber(track.start) && track.start > 0) {
    const ms = Math.round(track.start * 1000);
    filters.push(`adelay=${ms}|${ms}`);
  }
  if (isFiniteNumber(track.end)) {
    filters.push(`volume=0:enable='gte(t,${fmt(track.end)})'`);
  }
  for (const effect of track.effects || []) {
    const { resolved, filter } = compileEffectFilter(effect, { mediaDuration });
    if (resolved.channel !== 'audio') continue;
    filters.push(filter);
  }
  const ducking = track.ducking;
  if (ducking && Array.isArray(ducking.windows)) {
    const amount = isFiniteNumber(ducking.amount) ? ducking.amount : 0.25;
    for (const window of ducking.windows) {
      filters.push(`volume=${fmt(amount)}:enable='between(t,${fmt(window.start)},${fmt(window.end)})'`);
    }
  }
  void canvasDuration;
  if (filters.length === 0) filters.push('anull');
  return filters;
}

/**
 * Compile a validated RenderGraph into deterministic ffmpeg argv.
 * `paths` maps input id → filesystem path; falls back to input.path.
 */
export function compileRenderGraph(graph, { outputPath = 'out.mp4', paths = {} } = {}) {
  const checked = validateRenderGraph(graph);
  if (!checked.ok) {
    return { ok: false, errors: checked.errors };
  }
  try {
    return compileValidatedGraph(graph, { outputPath, paths });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'compile failed';
    return { ok: false, errors: [message] };
  }
}

function compileValidatedGraph(graph, { outputPath = 'out.mp4', paths = {} } = {}) {
  const g = cloneRenderGraph(graph);
  const canvasDuration = isFiniteNumber(g.canvas?.duration) ? g.canvas.duration : null;
  const indexOf = inputIndexById(g);
  const argvInputs = [];
  for (const input of g.inputs) {
    const filePath = paths[input.id] || input.path;
    argvInputs.push('-i', safePath(filePath, `input ${input.id}`));
  }

  const filters = [];
  const layers = sortedLayers(g);
  const pictureLayers = layers.filter(layer => layer.kind === 'video' || layer.kind === 'overlay');
  if (pictureLayers.length === 0) {
    return { ok: false, errors: ['graph needs a video or overlay layer to composite onto'] };
  }

  const prepared = new Map();
  pictureLayers.forEach((layer, i) => {
    const inputIndex = indexOf.get(layer.inputId);
    if (inputIndex === undefined) {
      throw new RenderGraphError(`dangling input "${layer.inputId}"`);
    }
    const input = g.inputs[inputIndex];
    const chain = videoPrepChain(layer, { canvasDuration, mediaDuration: input.duration ?? canvasDuration });
    const label = `v${i}`;
    const body = chain.length ? chain.join(',') : 'null';
    filters.push(`[${inputIndex}:v]${body}[${label}]`);
    prepared.set(layer.id, label);
  });

  const base = baseLayer(g);
  let current = prepared.get(base.id);
  let composeCount = 0;
  for (const layer of layers) {
    if (layer.id === base.id) continue;
    const next = `vz${composeCount}`;
    if (layer.kind === 'video' || layer.kind === 'overlay') {
      const over = prepared.get(layer.id);
      const x = isFiniteNumber(layer.x) ? fmt(layer.x) : '0';
      const y = isFiniteNumber(layer.y) ? fmt(layer.y) : '0';
      const { start, end } = layerWindow(layer, canvasDuration);
      const enable = enableWindow(
        isFiniteNumber(layer.start) ? start : null,
        isFiniteNumber(layer.end) ? end : null,
      );
      const enablePart = enable && (isFiniteNumber(layer.start) || isFiniteNumber(layer.end))
        ? `:enable='${enable}'`
        : '';
      filters.push(`[${current}][${over}]overlay=x=${x}:y=${y}:eof_action=pass${enablePart}[${next}]`);
      current = next;
      composeCount += 1;
      continue;
    }
    if (layer.kind === 'title') {
      filters.push(`[${current}]${drawtextFilter(layer, canvasDuration)}[${next}]`);
      current = next;
      composeCount += 1;
      continue;
    }
    if (layer.kind === 'caption') {
      const style = layer.style && typeof layer.style === 'object' ? layer.style : {};
      for (const colorField of CAPTION_COLOR_FIELDS) {
        if (style[colorField] !== undefined && !isSafeRenderColor(style[colorField])) {
          throw new RenderGraphError(`caption style.${colorField} must be a color name or hex value`);
        }
      }
      const rebuilt = (layer.lines || []).map((line) => {
        const text = escapeDrawtext(line.translation || line.text || '');
        const fontsize = Math.round(style.fontsize ?? 36);
        const color = style.color ?? 'white';
        if (!isSafeRenderColor(color)) {
          throw new RenderGraphError('caption style.color must be a color name or hex value');
        }
        const x = style.x !== undefined && isFiniteNumber(style.x) ? fmt(style.x) : '(w-text_w)/2';
        const y = style.y !== undefined && isFiniteNumber(style.y) ? fmt(style.y) : 'h-th-40';
        const enable = enableWindow(line.start, line.end);
        return `drawtext=expansion=none:text=${text}:x=${x}:y=${y}:fontsize=${fontsize}:fontcolor=${color}:enable='${enable}'`;
      });
      const body = rebuilt.length ? rebuilt.join(',') : 'null';
      filters.push(`[${current}]${body}[${next}]`);
      current = next;
      composeCount += 1;
    }
  }

  if (current !== 'vout') {
    filters.push(`[${current}]null[vout]`);
  }

  const audioLabels = [];
  g.audioTracks.forEach((track, i) => {
    const inputIndex = indexOf.get(track.inputId);
    const input = g.inputs[inputIndex];
    const inputHasAudio = input?.kind === 'audio' || input?.hasAudio !== false;
    const chainTrack = { ...track };
    if (track.kind === 'original') {
      const picture = pictureLayers.find(layer => layer.inputId === track.inputId) || base;
      if (picture) {
        if (chainTrack.sourceStart === undefined) chainTrack.sourceStart = picture.sourceStart;
        if (chainTrack.sourceEnd === undefined) chainTrack.sourceEnd = picture.sourceEnd;
        if (chainTrack.speed === undefined) chainTrack.speed = picture.speed;
      }
    }
    const chain = audioPrepChain(chainTrack, {
      inputHasAudio: track.kind === 'original' ? input?.hasAudio !== false : true,
      mediaDuration: input?.duration ?? canvasDuration,
      canvasDuration,
    });
    const label = `a${i}`;
    if (!inputHasAudio && track.kind === 'original') {
      filters.push(`${chain.join(',')}[${label}]`);
    } else {
      filters.push(`[${inputIndex}:a]${chain.join(',')}[${label}]`);
    }
    audioLabels.push(label);
  });

  let hasAudio = audioLabels.length > 0;
  if (audioLabels.length === 1) {
    filters.push(`[${audioLabels[0]}]anull[aout]`);
  } else if (audioLabels.length > 1) {
    const mix = AMIX.replace('INPUTS', String(audioLabels.length));
    filters.push(`${audioLabels.map(label => `[${label}]`).join('')}${mix}[aout]`);
  } else {
    hasAudio = false;
  }

  const filterComplex = filters.join(';');
  const argv = [
    '-hide_banner', '-nostdin', '-y',
    ...argvInputs,
    '-filter_complex', filterComplex,
    '-map', '[vout]',
    ...(hasAudio ? ['-map', '[aout]', '-c:a', 'aac', '-b:a', '192k'] : ['-an']),
    ...X264,
    '-movflags', '+faststart',
  ];
  if (isFiniteNumber(canvasDuration)) argv.push('-t', fmt(canvasDuration));
  argv.push(outputPath);

  return {
    ok: true,
    errors: [],
    argv,
    filterComplex,
    maps: { video: '[vout]', audio: hasAudio ? '[aout]' : null },
    hasAudio,
  };
}

function stepArgs(step) {
  if (!step || typeof step !== 'object') return {};
  if (step.arguments && typeof step.arguments === 'object') return step.arguments;
  return step;
}

function toolName(step) {
  return String(step?.tool || step?.op || step?.operation || '').trim();
}

function readTitle(raw, fallbackId = 'title') {
  if (!raw || typeof raw !== 'object') return null;
  const text = raw.text ?? raw.title;
  if (typeof text !== 'string' || !text.trim()) return null;
  return {
    id: raw.id || fallbackId,
    kind: 'title',
    text,
    x: raw.x ?? 10,
    y: raw.y ?? 10,
    fontsize: raw.fontsize ?? raw.fontSize ?? raw.size ?? 24,
    color: raw.color || 'white',
    start: raw.start,
    end: raw.end,
    opacity: raw.opacity ?? 1,
    z: raw.z,
    effects: [],
  };
}

/**
 * Convert a single-chain edit (plan steps and/or effect list, plus optional
 * title / audio / caption settings) into an equivalent RenderGraph v1.
 */
export function migrateSingleChainToRenderGraph(spec = {}) {
  const input = spec.input && typeof spec.input === 'object' ? spec.input : {};
  const inputId = input.id || 'in0';
  const duration = input.duration ?? spec.duration ?? spec.canvas?.duration ?? null;
  const canvas = {
    width: spec.canvas?.width ?? input.width ?? 1280,
    height: spec.canvas?.height ?? input.height ?? 720,
    fps: spec.canvas?.fps ?? 30,
    duration,
  };

  const graph = createRenderGraph({
    canvas,
    inputs: [{
      id: inputId,
      kind: input.kind || 'video',
      path: input.path || spec.inputPath || 'input.mp4',
      hasAudio: input.hasAudio !== false,
      duration,
      width: canvas.width,
      height: canvas.height,
    }],
  });

  const base = {
    id: 'base',
    kind: 'video',
    role: 'base',
    inputId,
    z: 0,
    x: 0,
    y: 0,
    scale: 1,
    opacity: 1,
    speed: 1,
    effects: [],
  };

  const originalAudio = {
    id: 'orig',
    kind: 'original',
    inputId,
    volume: 1,
    mute: false,
    effects: [],
  };

  const titles = [];
  const extraInputs = [];
  const extraAudio = [];
  let titleCount = 0;

  const steps = Array.isArray(spec.plan?.steps) ? spec.plan.steps
    : Array.isArray(spec.steps) ? spec.steps
      : [];

  // Steps the migration cannot represent must fail loudly (#231): silently
  // dropping remove_range / resize_video / concat steps produced a graph
  // that rendered the uncut, unresized clip while reporting success.
  const droppedSteps = [];

  for (const [stepIndex, step] of steps.entries()) {
    const tool = toolName(step);
    const args = stepArgs(step);
    if (tool === 'trim_video' || tool === 'trim' || tool === 'trim_clip') {
      if (args.start !== undefined) base.sourceStart = Number(args.start);
      if (args.end !== undefined) base.sourceEnd = Number(args.end);
      if (isFiniteNumber(base.sourceStart) || isFiniteNumber(base.sourceEnd)) {
        const start = isFiniteNumber(base.sourceStart) ? base.sourceStart : 0;
        const end = isFiniteNumber(base.sourceEnd) ? base.sourceEnd : duration;
        if (isFiniteNumber(end)) {
          const speed = base.speed || 1;
          graph.canvas.duration = round4((end - start) / speed);
        }
      }
    } else if (tool === 'speed_video' || tool === 'adjust_speed' || tool === 'speed' || tool === 'set_clip_speed') {
      const speed = Number(args.speed ?? args.rate ?? 1);
      base.speed = speed;
      if (isFiniteNumber(graph.canvas.duration)) {
        const start = isFiniteNumber(base.sourceStart) ? base.sourceStart : 0;
        const end = isFiniteNumber(base.sourceEnd) ? base.sourceEnd : duration;
        if (isFiniteNumber(end)) graph.canvas.duration = round4((end - start) / speed);
        else if (isFiniteNumber(duration)) graph.canvas.duration = round4(duration / speed);
      }
    } else if (tool === 'apply_effect') {
      const effectName = args.effect;
      const found = findEffect(effectName);
      const entry = { name: effectName, params: args.params || {}, range: args.range };
      if (found?.server?.channel === 'audio') originalAudio.effects.push(entry);
      else base.effects.push(entry);
    } else if (tool === 'add_text' || tool === 'title') {
      titleCount += 1;
      const title = readTitle(args, `title${titleCount}`);
      if (title) titles.push(title);
    } else if (tool === 'adjust_volume' || tool === 'adjust_audio_volume') {
      originalAudio.volume = Number(args.volume ?? 1);
    } else if (tool === 'mute_audio' || tool === 'set_clip_original_audio') {
      if (args.mute === true || args.enabled === false || args.volume === 0) originalAudio.mute = true;
    } else if (foundLegacyVideoEffect(tool)) {
      base.effects.push(legacyToolToEffect(tool, args));
    } else {
      droppedSteps.push({ index: stepIndex, tool: tool || null });
    }
  }

  if (droppedSteps.length) {
    const names = droppedSteps.map(d => d.tool || '(unnamed step)').join(', ');
    const error = new RenderGraphError(
      `migration cannot represent these steps in a render graph: ${names}. `
      + 'Refusing to migrate rather than silently dropping them.',
    );
    error.code = 'migration_dropped_steps';
    error.droppedSteps = droppedSteps;
    throw error;
  }

  const effectList = Array.isArray(spec.effects) ? spec.effects : [];
  for (const effect of effectList) {
    const name = effect.name ?? effect.effect;
    const found = findEffect(name);
    const entry = { name, params: effect.params || {}, range: effect.range };
    if (found?.server?.channel === 'audio') originalAudio.effects.push(entry);
    else base.effects.push(entry);
  }

  if (spec.trim) {
    if (spec.trim.start !== undefined) base.sourceStart = Number(spec.trim.start);
    if (spec.trim.end !== undefined) base.sourceEnd = Number(spec.trim.end);
  }
  if (spec.speed !== undefined) base.speed = Number(spec.speed);

  const titleInputs = [];
  if (spec.title) titleInputs.push(spec.title);
  if (Array.isArray(spec.titles)) titleInputs.push(...spec.titles);
  titleInputs.forEach((raw, index) => {
    const title = readTitle(raw, `title${titles.length + index + 1}`);
    if (title) titles.push(title);
  });

  if (spec.audio && typeof spec.audio === 'object') {
    if (spec.audio.volume !== undefined) originalAudio.volume = Number(spec.audio.volume);
    if (spec.audio.mute !== undefined) originalAudio.mute = Boolean(spec.audio.mute);
    if (spec.audio.originalVolume !== undefined) originalAudio.volume = Number(spec.audio.originalVolume);
    const soundtrack = spec.audio.soundtrack || spec.audio.music;
    if (soundtrack && typeof soundtrack === 'object') {
      const sid = soundtrack.inputId || soundtrack.id || 'music0';
      extraInputs.push({
        id: sid,
        kind: 'audio',
        path: soundtrack.path || 'music.mp3',
        hasAudio: true,
        duration: soundtrack.duration ?? null,
      });
      extraAudio.push({
        id: soundtrack.trackId || 'music',
        kind: soundtrack.kind === 'music' ? 'music' : 'soundtrack',
        inputId: sid,
        volume: soundtrack.volume ?? 1,
        mute: Boolean(soundtrack.mute),
        start: soundtrack.start,
        end: soundtrack.end,
        startOffset: soundtrack.startOffset,
        sourceStart: soundtrack.sourceStart ?? soundtrack.startOffset,
        sourceEnd: soundtrack.sourceEnd,
        ducking: soundtrack.ducking || (spec.audio.ducking ?? null),
        effects: Array.isArray(soundtrack.effects) ? soundtrack.effects : [],
      });
      if (soundtrack.mode === 'replace') originalAudio.mute = true;
    }
  }

  graph.layers.push(base);
  titles.forEach((title, index) => {
    graph.layers.push({
      ...title,
      z: title.z ?? (10 + index),
    });
  });

  if (spec.captions && Array.isArray(spec.captions.lines)) {
    graph.layers.push({
      id: spec.captions.id || 'captions',
      kind: 'caption',
      z: spec.captions.z ?? 50,
      opacity: spec.captions.opacity ?? 1,
      lines: spec.captions.lines.map(line => ({
        start: Number(line.start),
        end: Number(line.end),
        text: String(line.text ?? ''),
        translation: line.translation ? String(line.translation) : undefined,
      })),
      style: spec.captions.style || {},
      effects: [],
    });
  }

  graph.inputs.push(...extraInputs);
  if (input.hasAudio !== false || extraAudio.length > 0) {
    graph.audioTracks.push(originalAudio, ...extraAudio);
  }

  const checked = validateRenderGraph(graph);
  if (!checked.ok) {
    const error = new RenderGraphError(checked.errors.join('; '));
    error.errors = checked.errors;
    throw error;
  }
  return graph;
}

const LEGACY_VIDEO_TOOLS = new Set([
  'adjust_brightness', 'adjust_contrast', 'adjust_hue', 'adjust_saturation',
  'apply_color_filter', 'crop_video', 'rotate_video', 'flip_video_horizontal', 'flip_video_vertical',
]);

function foundLegacyVideoEffect(tool) {
  return LEGACY_VIDEO_TOOLS.has(tool);
}

function legacyToolToEffect(tool, args) {
  switch (tool) {
    case 'adjust_brightness':
      return { name: 'brightness', params: { brightness: args.brightness } };
    case 'adjust_contrast':
      return { name: 'contrast', params: { contrast: args.contrast } };
    case 'adjust_hue':
      return { name: 'hue', params: { degrees: args.degrees } };
    case 'adjust_saturation':
      return { name: 'saturation', params: { saturation: args.saturation } };
    case 'apply_color_filter':
      return { name: 'color_filter', params: { filter: args.filter ?? args.color ?? args.preset, intensity: args.intensity } };
    case 'crop_video':
      return { name: 'crop', params: { width: args.width, height: args.height, x: args.x, y: args.y } };
    case 'rotate_video':
      return { name: 'rotate', params: { degrees: args.degrees ?? args.angle } };
    case 'flip_video_horizontal':
      return { name: 'flip_horizontal', params: {} };
    case 'flip_video_vertical':
      return { name: 'flip_vertical', params: {} };
    default:
      return { name: tool, params: args };
  }
}

/** Filter tokens from a compiled graph, in chain order, for parity checks. */
export function filterTokens(filterComplex) {
  if (typeof filterComplex !== 'string' || !filterComplex) return [];
  return filterComplex
    .split(';')
    .flatMap(part => part.replace(/^\[[^\]]+\]/, '').replace(/\[[^\]]+\]$/, '').split(','))
    .map(token => token.trim())
    .filter(Boolean);
}

export function compiledDrawtextCount(filterComplex) {
  if (typeof filterComplex !== 'string') return 0;
  return (filterComplex.match(/drawtext=/g) || []).length;
}

// Keep buildVisualFilter referenced so title escaping stays aligned with the
// current single-chain visual builder during incremental migration.
export function currentAddTextFilter(args) {
  return buildVisualFilter('add_text', args, 'video');
}
