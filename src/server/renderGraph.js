// Versioned non-destructive render-graph IR (Phase G).
//
// A RenderGraph is serializable data: source inputs, video/title/caption
// layers, audio tracks, and effect chains that name ids from the shared
// effect registry. Mutations return a new graph and never edit the input.
// Compilation to ffmpeg lives in renderGraphCompiler.js.

import { findEffect, resolveApplyEffect, EffectArgError } from '../effects/effectModel.js';

export const RENDER_GRAPH_VERSION = 1;

export const LAYER_KINDS = Object.freeze(['video', 'overlay', 'title', 'caption']);
export const AUDIO_KINDS = Object.freeze(['original', 'soundtrack', 'music']);
export const INPUT_KINDS = Object.freeze(['video', 'audio', 'image']);

export const RENDER_GRAPH_BOUNDS = Object.freeze({
  maxInputs: 8,
  maxLayers: 16,
  maxAudioTracks: 8,
  maxEffectsPerChain: 16,
  maxCaptionLines: 200,
  maxTextLength: 500,
  maxDurationSeconds: 30 * 60,
  maxCanvasEdge: 3840,
  maxScale: 16,
  minScale: 0.01,
  maxVolume: 4,
  maxZ: 10_000,
});

const ID_RE = /^[A-Za-z_][\w-]{0,63}$/;
export const COLOR_RE = /^[#A-Za-z0-9@.]{1,32}$/;
export const CAPTION_COLOR_FIELDS = Object.freeze(['color', 'backgroundColor', 'boxColor', 'borderColor']);

export function isSafeRenderColor(value) {
  return typeof value === 'string' && COLOR_RE.test(value);
}

export class RenderGraphError extends Error {
  constructor(message, code = 'invalid_render_graph') {
    super(message);
    this.name = 'RenderGraphError';
    this.code = code;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Deep-clone a serializable graph. */
export function cloneRenderGraph(graph) {
  if (!isObject(graph)) throw new RenderGraphError('graph must be an object');
  return cloneValue(graph);
}

function defaultCanvas(partial = {}) {
  return {
    width: partial.width ?? 1280,
    height: partial.height ?? 720,
    fps: partial.fps ?? 30,
    duration: partial.duration ?? null,
  };
}

/**
 * Build a v1 graph with defaults filled in. The result is a new object.
 */
export function createRenderGraph(partial = {}) {
  const src = isObject(partial) ? partial : {};
  return {
    schemaVersion: RENDER_GRAPH_VERSION,
    canvas: defaultCanvas(isObject(src.canvas) ? src.canvas : {}),
    inputs: Array.isArray(src.inputs) ? cloneValue(src.inputs) : [],
    layers: Array.isArray(src.layers) ? cloneValue(src.layers) : [],
    audioTracks: Array.isArray(src.audioTracks) ? cloneValue(src.audioTracks) : [],
    output: {
      video: src.output?.video || 'vout',
      audio: src.output?.audio || 'aout',
    },
  };
}

function pushError(errors, message) {
  errors.push(message);
}

function checkId(errors, value, field) {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    pushError(errors, `${field} must be an id starting with a letter`);
    return false;
  }
  return true;
}

function checkTiming(errors, node, field, { duration, requireWindow = false } = {}) {
  const start = node.start;
  const end = node.end;
  if (start === undefined && end === undefined && !requireWindow) return;
  if (start !== undefined && (!isFiniteNumber(start) || start < 0)) {
    pushError(errors, `${field}.start must be a finite number >= 0`);
  }
  if (end !== undefined && (!isFiniteNumber(end) || end < 0)) {
    pushError(errors, `${field}.end must be a finite number >= 0`);
  }
  if (isFiniteNumber(start) && isFiniteNumber(end) && end <= start) {
    pushError(errors, `${field} end must be greater than start`);
  }
  if (isFiniteNumber(duration) && duration > 0) {
    if (isFiniteNumber(start) && start > duration) {
      pushError(errors, `${field}.start is past the canvas duration`);
    }
    if (isFiniteNumber(end) && end > duration + 1e-6) {
      pushError(errors, `${field}.end is past the canvas duration`);
    }
  }
  if (isFiniteNumber(start) && start > RENDER_GRAPH_BOUNDS.maxDurationSeconds) {
    pushError(errors, `${field}.start exceeds the maximum duration`);
  }
  if (isFiniteNumber(end) && end > RENDER_GRAPH_BOUNDS.maxDurationSeconds) {
    pushError(errors, `${field}.end exceeds the maximum duration`);
  }
}

function checkOpacity(errors, value, field) {
  if (value === undefined) return;
  if (!isFiniteNumber(value) || value < 0 || value > 1) {
    pushError(errors, `${field} must be a number between 0 and 1`);
  }
}

function checkEffects(errors, effects, field) {
  if (effects === undefined) return;
  if (!Array.isArray(effects)) {
    pushError(errors, `${field} must be an array`);
    return;
  }
  if (effects.length > RENDER_GRAPH_BOUNDS.maxEffectsPerChain) {
    pushError(errors, `${field} allows at most ${RENDER_GRAPH_BOUNDS.maxEffectsPerChain} effects`);
  }
  effects.forEach((effect, index) => {
    const at = `${field}[${index}]`;
    if (!isObject(effect)) {
      pushError(errors, `${at} must be an object`);
      return;
    }
    const name = effect.name ?? effect.effect;
    if (typeof name !== 'string' || !name.trim()) {
      pushError(errors, `${at} needs an effect name`);
      return;
    }
    if (!findEffect(name.trim())) {
      pushError(errors, `${at} unknown effect "${name}"`);
      return;
    }
    try {
      resolveApplyEffect({
        target: { project: true },
        effect: name.trim(),
        params: effect.params,
        range: effect.range,
      });
    } catch (error) {
      const message = error instanceof EffectArgError || error instanceof Error ? error.message : 'invalid effect';
      pushError(errors, `${at} ${message}`);
    }
  });
}

function layerDependsOn(layer) {
  const deps = [];
  if (typeof layer.inputId === 'string' && layer.inputId) deps.push(layer.inputId);
  if (Array.isArray(layer.inputs)) {
    for (const id of layer.inputs) {
      if (typeof id === 'string' && id) deps.push(id);
    }
  }
  return deps;
}

function detectCycles(layers, inputIds) {
  const layerIds = new Set(layers.map(layer => layer.id).filter(Boolean));
  const adj = new Map();
  for (const layer of layers) {
    if (!layer?.id) continue;
    const next = [];
    for (const dep of layerDependsOn(layer)) {
      if (layerIds.has(dep)) next.push(dep);
    }
    adj.set(layer.id, next);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  function walk(id, stack) {
    if (visiting.has(id)) {
      cycles.push([...stack, id].join(' -> '));
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of adj.get(id) || []) walk(dep, [...stack, id]);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of adj.keys()) walk(id, []);
  // An input id colliding with a layer id is also a cycle risk; treat as dangling/invalid later.
  void inputIds;
  return cycles;
}

/**
 * Pure validator. Returns `{ ok, errors }` and never throws for bad graphs.
 */
export function validateRenderGraph(graph) {
  const errors = [];
  if (!isObject(graph)) return { ok: false, errors: ['graph must be an object'] };
  if (graph.schemaVersion !== RENDER_GRAPH_VERSION) {
    pushError(errors, `schemaVersion must be ${RENDER_GRAPH_VERSION}`);
  }

  const canvas = graph.canvas;
  if (!isObject(canvas)) {
    pushError(errors, 'canvas must be an object');
  } else {
    if (!isFiniteNumber(canvas.width) || canvas.width < 2 || canvas.width > RENDER_GRAPH_BOUNDS.maxCanvasEdge) {
      pushError(errors, 'canvas.width is out of range');
    }
    if (!isFiniteNumber(canvas.height) || canvas.height < 2 || canvas.height > RENDER_GRAPH_BOUNDS.maxCanvasEdge) {
      pushError(errors, 'canvas.height is out of range');
    }
    if (canvas.fps !== undefined && canvas.fps !== null && (!isFiniteNumber(canvas.fps) || canvas.fps <= 0 || canvas.fps > 120)) {
      pushError(errors, 'canvas.fps is out of range');
    }
    if (canvas.duration !== undefined && canvas.duration !== null) {
      if (!isFiniteNumber(canvas.duration) || canvas.duration <= 0 || canvas.duration > RENDER_GRAPH_BOUNDS.maxDurationSeconds) {
        pushError(errors, 'canvas.duration is out of range');
      }
    }
  }
  const duration = isObject(canvas) && isFiniteNumber(canvas.duration) ? canvas.duration : null;

  if (!Array.isArray(graph.inputs)) pushError(errors, 'inputs must be an array');
  if (!Array.isArray(graph.layers)) pushError(errors, 'layers must be an array');
  if (!Array.isArray(graph.audioTracks)) pushError(errors, 'audioTracks must be an array');
  if (errors.length && (!Array.isArray(graph.inputs) || !Array.isArray(graph.layers) || !Array.isArray(graph.audioTracks))) {
    return { ok: false, errors };
  }

  if (graph.inputs.length > RENDER_GRAPH_BOUNDS.maxInputs) {
    pushError(errors, `inputs allows at most ${RENDER_GRAPH_BOUNDS.maxInputs} sources`);
  }
  if (graph.layers.length > RENDER_GRAPH_BOUNDS.maxLayers) {
    pushError(errors, `layers allows at most ${RENDER_GRAPH_BOUNDS.maxLayers} layers`);
  }
  if (graph.audioTracks.length > RENDER_GRAPH_BOUNDS.maxAudioTracks) {
    pushError(errors, `audioTracks allows at most ${RENDER_GRAPH_BOUNDS.maxAudioTracks} tracks`);
  }

  const inputIds = new Set();
  graph.inputs.forEach((input, index) => {
    const field = `inputs[${index}]`;
    if (!isObject(input)) {
      pushError(errors, `${field} must be an object`);
      return;
    }
    if (checkId(errors, input.id, `${field}.id`)) {
      if (inputIds.has(input.id)) pushError(errors, `duplicate input id ${input.id}`);
      inputIds.add(input.id);
    }
    if (input.kind !== undefined && !INPUT_KINDS.includes(input.kind)) {
      pushError(errors, `${field}.kind must be one of: ${INPUT_KINDS.join(', ')}`);
    }
    if (input.duration !== undefined && input.duration !== null) {
      if (!isFiniteNumber(input.duration) || input.duration <= 0 || input.duration > RENDER_GRAPH_BOUNDS.maxDurationSeconds) {
        pushError(errors, `${field}.duration is out of range`);
      }
    }
  });

  const layerIds = new Set();
  const zSeen = new Map();
  let baseCount = 0;
  graph.layers.forEach((layer, index) => {
    const field = `layers[${index}]`;
    if (!isObject(layer)) {
      pushError(errors, `${field} must be an object`);
      return;
    }
    if (checkId(errors, layer.id, `${field}.id`)) {
      if (layerIds.has(layer.id) || inputIds.has(layer.id)) pushError(errors, `duplicate layer id ${layer.id}`);
      layerIds.add(layer.id);
    }
    if (!LAYER_KINDS.includes(layer.kind)) {
      pushError(errors, `${field}.kind must be one of: ${LAYER_KINDS.join(', ')}`);
    }
    if (layer.kind === 'video' && (layer.role === 'base' || layer.role === undefined)) baseCount += 1;
    if (!isFiniteNumber(layer.z) || !Number.isInteger(layer.z) || layer.z < 0 || layer.z > RENDER_GRAPH_BOUNDS.maxZ) {
      pushError(errors, `${field}.z must be an integer layer order`);
    } else if (zSeen.has(layer.z)) {
      pushError(errors, `invalid layer order: z=${layer.z} is used by both ${zSeen.get(layer.z)} and ${layer.id || field}`);
    } else if (layer.id) {
      zSeen.set(layer.z, layer.id);
    }
    checkOpacity(errors, layer.opacity, `${field}.opacity`);
    checkTiming(errors, layer, field, { duration });
    checkEffects(errors, layer.effects, `${field}.effects`);

    if (layer.kind === 'video' || layer.kind === 'overlay') {
      if (typeof layer.inputId !== 'string' || !layer.inputId) {
        pushError(errors, `${field}.inputId is required`);
      } else if (!inputIds.has(layer.inputId)) {
        pushError(errors, `${field}.inputId must name a source input`);
      }
      if (layer.scale !== undefined && (!isFiniteNumber(layer.scale) || layer.scale < RENDER_GRAPH_BOUNDS.minScale || layer.scale > RENDER_GRAPH_BOUNDS.maxScale)) {
        pushError(errors, `${field}.scale is out of range`);
      }
      if (layer.x !== undefined && !isFiniteNumber(layer.x)) pushError(errors, `${field}.x must be a number`);
      if (layer.y !== undefined && !isFiniteNumber(layer.y)) pushError(errors, `${field}.y must be a number`);
      if (layer.speed !== undefined && (!isFiniteNumber(layer.speed) || layer.speed < 0.05 || layer.speed > 100)) {
        pushError(errors, `${field}.speed is out of range`);
      }
      if (layer.sourceStart !== undefined && (!isFiniteNumber(layer.sourceStart) || layer.sourceStart < 0)) {
        pushError(errors, `${field}.sourceStart must be a finite number >= 0`);
      }
      if (layer.sourceEnd !== undefined && (!isFiniteNumber(layer.sourceEnd) || layer.sourceEnd < 0)) {
        pushError(errors, `${field}.sourceEnd must be a finite number >= 0`);
      }
      if (isFiniteNumber(layer.sourceStart) && isFiniteNumber(layer.sourceEnd) && layer.sourceEnd <= layer.sourceStart) {
        pushError(errors, `${field} sourceEnd must be greater than sourceStart`);
      }
    }

    if (layer.kind === 'title') {
      if (typeof layer.text !== 'string' || !layer.text.trim()) {
        pushError(errors, `${field}.text is required`);
      } else if (layer.text.length > RENDER_GRAPH_BOUNDS.maxTextLength) {
        pushError(errors, `${field}.text is too long`);
      }
      if (layer.fontsize !== undefined && (!isFiniteNumber(layer.fontsize) || layer.fontsize < 1 || layer.fontsize > 1000)) {
        pushError(errors, `${field}.fontsize is out of range`);
      }
      if (layer.color !== undefined && (typeof layer.color !== 'string' || !COLOR_RE.test(layer.color))) {
        pushError(errors, `${field}.color must be a color name or hex value`);
      }
      if (layer.x !== undefined && !isFiniteNumber(layer.x)) pushError(errors, `${field}.x must be a number`);
      if (layer.y !== undefined && !isFiniteNumber(layer.y)) pushError(errors, `${field}.y must be a number`);
    }

    if (layer.kind === 'caption') {
      if (!Array.isArray(layer.lines)) {
        pushError(errors, `${field}.lines must be an array`);
      } else {
        if (layer.lines.length > RENDER_GRAPH_BOUNDS.maxCaptionLines) {
          pushError(errors, `${field}.lines allows at most ${RENDER_GRAPH_BOUNDS.maxCaptionLines} lines`);
        }
        layer.lines.forEach((line, lineIndex) => {
          const at = `${field}.lines[${lineIndex}]`;
          if (!isObject(line)) {
            pushError(errors, `${at} must be an object`);
            return;
          }
          if (typeof line.text !== 'string') pushError(errors, `${at}.text must be a string`);
          else if (line.text.length > RENDER_GRAPH_BOUNDS.maxTextLength) pushError(errors, `${at}.text is too long`);
          checkTiming(errors, line, at, { duration, requireWindow: true });
          if (!isFiniteNumber(line.start) || !isFiniteNumber(line.end)) {
            pushError(errors, `${at} needs numeric start and end`);
          }
        });
      }
      if (layer.style !== undefined && layer.style !== null) {
        if (!isObject(layer.style)) {
          pushError(errors, `${field}.style must be an object`);
        } else {
          if (layer.style.fontsize !== undefined && (!isFiniteNumber(layer.style.fontsize) || layer.style.fontsize < 1 || layer.style.fontsize > 1000)) {
            pushError(errors, `${field}.style.fontsize is out of range`);
          }
          for (const colorField of CAPTION_COLOR_FIELDS) {
            if (layer.style[colorField] !== undefined && !isSafeRenderColor(layer.style[colorField])) {
              pushError(errors, `${field}.style.${colorField} must be a color name or hex value`);
            }
          }
          if (layer.style.x !== undefined && !isFiniteNumber(layer.style.x)) {
            pushError(errors, `${field}.style.x must be a number`);
          }
          if (layer.style.y !== undefined && !isFiniteNumber(layer.style.y)) {
            pushError(errors, `${field}.style.y must be a number`);
          }
        }
      }
    }
  });

  if (baseCount > 1) pushError(errors, 'invalid layer order: a graph may have only one base video layer');
  if (graph.layers.length > 0 && baseCount === 0 && !graph.layers.some(layer => layer?.kind === 'video' || layer?.kind === 'overlay')) {
    // Title/caption-only graphs still need a picture; require a video or overlay layer.
    pushError(errors, 'graph needs a video or overlay layer to composite onto');
  }

  const knownIds = new Set([...inputIds, ...layerIds]);
  graph.layers.forEach((layer, index) => {
    if (!isObject(layer)) return;
    for (const dep of layerDependsOn(layer)) {
      if (!knownIds.has(dep)) {
        pushError(errors, `layers[${index}] dangling input "${dep}"`);
      }
    }
  });

  for (const cycle of detectCycles(graph.layers.filter(isObject), inputIds)) {
    pushError(errors, `cycle in layer inputs: ${cycle}`);
  }

  const audioIds = new Set();
  graph.audioTracks.forEach((track, index) => {
    const field = `audioTracks[${index}]`;
    if (!isObject(track)) {
      pushError(errors, `${field} must be an object`);
      return;
    }
    if (checkId(errors, track.id, `${field}.id`)) {
      if (audioIds.has(track.id) || layerIds.has(track.id) || inputIds.has(track.id)) {
        pushError(errors, `duplicate audio track id ${track.id}`);
      }
      audioIds.add(track.id);
    }
    if (!AUDIO_KINDS.includes(track.kind)) {
      pushError(errors, `${field}.kind must be one of: ${AUDIO_KINDS.join(', ')}`);
    }
    if (typeof track.inputId !== 'string' || !track.inputId) {
      pushError(errors, `${field}.inputId is required`);
    } else if (!inputIds.has(track.inputId)) {
      pushError(errors, `${field} dangling input "${track.inputId}"`);
    }
    if (track.volume !== undefined && (!isFiniteNumber(track.volume) || track.volume < 0 || track.volume > RENDER_GRAPH_BOUNDS.maxVolume)) {
      pushError(errors, `${field}.volume is out of range`);
    }
    if (track.mute !== undefined && typeof track.mute !== 'boolean') {
      pushError(errors, `${field}.mute must be a boolean`);
    }
    checkTiming(errors, track, field, { duration });
    checkEffects(errors, track.effects, `${field}.effects`);
    if (track.ducking !== undefined && track.ducking !== null) {
      if (!isObject(track.ducking)) {
        pushError(errors, `${field}.ducking must be an object`);
      } else {
        const amount = track.ducking.amount;
        if (amount !== undefined && (!isFiniteNumber(amount) || amount < 0 || amount > 1)) {
          pushError(errors, `${field}.ducking.amount must be a number between 0 and 1`);
        }
        if (track.ducking.windows !== undefined) {
          if (!Array.isArray(track.ducking.windows)) {
            pushError(errors, `${field}.ducking.windows must be an array`);
          } else {
            track.ducking.windows.forEach((window, windowIndex) => {
              const at = `${field}.ducking.windows[${windowIndex}]`;
              if (!isObject(window)) {
                pushError(errors, `${at} must be an object`);
                return;
              }
              checkTiming(errors, window, at, { duration, requireWindow: true });
              if (!isFiniteNumber(window.start) || !isFiniteNumber(window.end)) {
                pushError(errors, `${at} needs numeric start and end`);
              }
            });
          }
        }
      }
    }
  });

  if (graph.output !== undefined) {
    if (!isObject(graph.output)) pushError(errors, 'output must be an object');
    else {
      if (graph.output.video !== undefined && graph.output.video !== 'vout') {
        pushError(errors, 'output.video must be "vout"');
      }
      if (graph.output.audio !== undefined && graph.output.audio !== 'aout') {
        pushError(errors, 'output.audio must be "aout"');
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function assertValid(graph) {
  const result = validateRenderGraph(graph);
  if (!result.ok) {
    throw new RenderGraphError(result.errors.join('; '));
  }
}

function findLayerIndex(graph, layerId) {
  return graph.layers.findIndex(layer => layer && layer.id === layerId);
}

function nextZ(graph) {
  let max = -1;
  for (const layer of graph.layers) {
    if (isFiniteNumber(layer?.z) && layer.z > max) max = layer.z;
  }
  return max + 1;
}

function normalizeLayer(layer, graph) {
  if (!isObject(layer)) throw new RenderGraphError('layer must be an object');
  const next = cloneValue(layer);
  if (next.z === undefined) next.z = nextZ(graph);
  if (next.opacity === undefined) next.opacity = 1;
  if ((next.kind === 'video' || next.kind === 'overlay') && next.scale === undefined) next.scale = 1;
  if ((next.kind === 'video' || next.kind === 'overlay') && next.speed === undefined) next.speed = 1;
  if (next.kind === 'title') {
    if (next.x === undefined) next.x = 10;
    if (next.y === undefined) next.y = 10;
    if (next.fontsize === undefined) next.fontsize = 24;
    if (next.color === undefined) next.color = 'white';
  }
  if (!Array.isArray(next.effects)) next.effects = [];
  return next;
}

/** Append a layer. Returns a new graph. */
export function addLayer(graph, layer) {
  const next = cloneRenderGraph(graph);
  if (!Array.isArray(next.layers)) next.layers = [];
  const normalized = normalizeLayer(layer, next);
  if (findLayerIndex(next, normalized.id) !== -1) {
    throw new RenderGraphError(`layer id ${normalized.id} already exists`);
  }
  next.layers.push(normalized);
  assertValid(next);
  return next;
}

/** Patch one layer by id. Returns a new graph. */
export function updateLayer(graph, layerId, patch) {
  if (!isObject(patch)) throw new RenderGraphError('patch must be an object');
  const next = cloneRenderGraph(graph);
  const index = findLayerIndex(next, layerId);
  if (index === -1) throw new RenderGraphError(`unknown layer ${layerId}`);
  const merged = { ...next.layers[index], ...cloneValue(patch), id: layerId };
  next.layers[index] = merged;
  assertValid(next);
  return next;
}

/** Remove a layer by id. Returns a new graph. */
export function removeLayer(graph, layerId) {
  const next = cloneRenderGraph(graph);
  const index = findLayerIndex(next, layerId);
  if (index === -1) throw new RenderGraphError(`unknown layer ${layerId}`);
  next.layers.splice(index, 1);
  assertValid(next);
  return next;
}

/**
 * Reassign z-order from an array of layer ids, first = back, last = front.
 * Returns a new graph.
 */
export function reorderLayers(graph, orderedIds) {
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    throw new RenderGraphError('orderedIds must be a non-empty array');
  }
  const next = cloneRenderGraph(graph);
  const ids = next.layers.map(layer => layer.id);
  if (orderedIds.length !== ids.length || new Set(orderedIds).size !== orderedIds.length) {
    throw new RenderGraphError('orderedIds must list every layer id exactly once');
  }
  for (const id of orderedIds) {
    if (!ids.includes(id)) throw new RenderGraphError(`unknown layer ${id}`);
  }
  const byId = new Map(next.layers.map(layer => [layer.id, layer]));
  next.layers = orderedIds.map((id, z) => ({ ...byId.get(id), z }));
  assertValid(next);
  return next;
}

/** Replace a layer's effect chain. Returns a new graph. */
export function setLayerEffects(graph, layerId, effects) {
  if (!Array.isArray(effects)) throw new RenderGraphError('effects must be an array');
  return updateLayer(graph, layerId, { effects: cloneValue(effects) });
}

/** Title layers in z-order. */
export function titleLayers(graph) {
  if (!Array.isArray(graph?.layers)) return [];
  return graph.layers.filter(layer => layer?.kind === 'title').slice().sort((a, b) => a.z - b.z);
}
