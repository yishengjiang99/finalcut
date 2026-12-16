/**
 * Shared parametric effect registry. The JSON file is the source of truth.
 * `effectRegistry.data.js` is generated from it so the browser bundle and the
 * Node server both load the same object without reading the filesystem.
 */
import { validateEditRange, validateEditTarget } from '../server/editTarget.js';
import { effectRegistry as registry } from './effectRegistry.data.js';

export { registry as effectRegistry };

export class EffectArgError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EffectArgError';
    this.code = 'invalid_arguments';
  }
}

const PARAM_TYPES = new Set(['number', 'integer', 'string', 'boolean']);
const STRING_PARAM = /^[0-9A-Za-z.|/+_-]{0,80}$/;

export function validateRegistry(source = registry) {
  const errors = [];
  if (!source || source.version !== 1 || !Array.isArray(source.effects)) {
    errors.push('registry must be version 1 with an effects array');
    return errors;
  }
  const categories = new Set(source.categories || []);
  const ids = new Set();
  for (const effect of source.effects) {
    if (!effect || typeof effect.id !== 'string' || !/^[a-z0-9_]+$/.test(effect.id)) {
      errors.push(`bad effect id ${effect && effect.id}`);
      continue;
    }
    if (ids.has(effect.id)) errors.push(`duplicate effect id ${effect.id}`);
    ids.add(effect.id);
    if (!categories.has(effect.category)) errors.push(`${effect.id} has unknown category ${effect.category}`);
    if (!Array.isArray(effect.media) || effect.media.length === 0) errors.push(`${effect.id} needs media`);
    if (!Array.isArray(effect.params)) errors.push(`${effect.id} needs params`);
    const names = new Set();
    for (const param of effect.params || []) {
      if (!param || typeof param.name !== 'string' || names.has(param.name)) {
        errors.push(`${effect.id} has a bad param name`);
        continue;
      }
      names.add(param.name);
      if (!PARAM_TYPES.has(param.type)) errors.push(`${effect.id}.${param.name} has a bad type`);
      if (param.enum && param.type !== 'string') errors.push(`${effect.id}.${param.name} enum must be a string`);
      if (param.required && param.default === undefined && param.type !== 'string' && param.enum) {
        errors.push(`${effect.id}.${param.name} required enum needs no extra rule`);
      }
    }
    if (!effect.server || typeof effect.server.operation !== 'string' || !effect.server.channel) {
      errors.push(`${effect.id} needs a server operation and channel`);
    }
    if (!effect.ios || !('kind' in effect.ios)) errors.push(`${effect.id} needs an ios.kind (null when server-only)`);
  }
  return errors;
}

export function collapsedToolNames(source = registry) {
  const names = new Set();
  for (const effect of source.effects) {
    for (const legacy of effect.legacyTools || []) {
      const tool = legacy.split(':')[0];
      if (tool && tool !== 'set_clip_effect') names.add(tool);
    }
  }
  return names;
}

/** Stable, short index for the system prompt. Sorted so the cache key does not move. */
export function effectIndexPrompt(source = registry) {
  const byCategory = new Map();
  for (const effect of source.effects) {
    if (!byCategory.has(effect.category)) byCategory.set(effect.category, []);
    byCategory.get(effect.category).push(effect.id);
  }
  const categories = [...byCategory.keys()].sort();
  const body = categories.map(category => `${category}: ${byCategory.get(category).sort().join(', ')}`).join(' | ');
  return `Effect index (use apply_effect / clear_effect; call list_effects for parameters): ${body}`;
}

export const EFFECT_INDEX_PROMPT = effectIndexPrompt();

function paramSignature(param) {
  return `${param.name}${param.required ? '*' : ''}${param.enum ? `=${param.enum.join('|')}` : ''}`;
}

/**
 * Parameter names for every effect, for the system prompt. Without them the
 * model guessed names (color_filter {preset}, saturation {value}, {sepia: 0.3}),
 * got invalid_arguments, and often answered "done" anyway. Sorted and static so
 * the prompt-cache prefix does not move.
 */
export function effectParamsPrompt(source = registry) {
  const body = [...source.effects]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(effect => `${effect.id}(${effect.params.map(paramSignature).join(', ')})`)
    .join('; ');
  return 'Effect params: apply_effect params use exactly these names (* = required, a|b = the allowed values); list_effects adds ranges and defaults. ' +
    'A look such as sepia, grayscale, black_and_white, warm or vintage is a value of color_filter\'s filter param, not an effect id: ' +
    'apply it with { effect: "color_filter", params: { filter: "sepia" } } and remove it with clear_effect { effect: "color_filter" }. ' +
    `${body}`;
}

export const EFFECT_PARAMS_PROMPT = effectParamsPrompt();

/** "filter* (one of: a, b), intensity" — what an effect accepts, for error messages. */
function acceptedParams(effect) {
  if (!effect.params.length) return `${effect.id} takes no params`;
  return `${effect.id} takes: ${effect.params.map(param => {
    const bits = [];
    if (param.required) bits.push('required');
    if (param.enum) bits.push(`one of ${param.enum.join(', ')}`);
    else if (param.min !== undefined || param.max !== undefined) bits.push(`${param.type} ${param.min ?? ''}..${param.max ?? ''}`);
    return bits.length ? `${param.name} (${bits.join('; ')})` : param.name;
  }).join(', ')}`;
}

/** An unknown effect id that is really a param value (sepia → color_filter.filter). */
function effectOwningValue(value, source) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return null;
  for (const effect of source.effects) {
    for (const param of effect.params) {
      if (param.enum && param.enum.includes(text)) return { effect, param, value: text };
    }
  }
  return null;
}

function unknownEffectError(name, source, { clearing = false } = {}) {
  const owner = effectOwningValue(name, source);
  if (owner) {
    const how = clearing
      ? `clear it with effect "${owner.effect.id}"`
      : `use effect "${owner.effect.id}" with params { "${owner.param.name}": "${owner.value}" }`;
    return new EffectArgError(`unknown effect "${name}": "${owner.value}" is a value of ${owner.effect.id}.${owner.param.name}, so ${how}`);
  }
  const ids = source.effects.map(effect => effect.id).sort().join(', ');
  return new EffectArgError(`unknown effect "${name}". Effect ids: ${ids}`);
}

export function listEffects({ category } = {}, source = registry) {
  if (category !== undefined && category !== null && !source.categories.includes(category)) {
    throw new EffectArgError(`category must be one of: ${source.categories.join(', ')}`);
  }
  return source.effects
    .filter(effect => !category || effect.category === category)
    .map(effect => ({
      id: effect.id,
      category: effect.category,
      summary: effect.summary,
      media: [...effect.media],
      params: effect.params.map(param => {
        const out = { name: param.name, type: param.type, required: Boolean(param.required) };
        if (param.default !== undefined) out.default = param.default;
        if (param.min !== undefined) out.min = param.min;
        if (param.max !== undefined) out.max = param.max;
        if (param.exclusiveMin) out.exclusiveMin = true;
        if (param.enum) out.enum = [...param.enum];
        if (param.description) out.description = param.description;
        return out;
      }),
    }));
}

export function findEffect(id, source = registry) {
  return source.effects.find(effect => effect.id === id) || null;
}

function coerceNumber(value, field) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new EffectArgError(`${field} must be a number`);
  return n;
}

function formatNumber(value) {
  const rounded = Math.round(value * 10000) / 10000;
  return String(rounded);
}

/**
 * Resolve one param. Inclusive min/max clamp. Exclusive bounds, enums, and
 * types are rejected. Returns { value, clamped }.
 */
export function resolveParam(param, raw) {
  const field = param.name;
  if (raw === undefined || raw === null) {
    if (param.default !== undefined) return { value: param.default, clamped: null };
    if (param.required) throw new EffectArgError(`${field} is required`);
    return { value: undefined, clamped: null };
  }
  if (param.enum) {
    const text = typeof raw === 'string' ? raw.trim() : raw;
    if (!param.enum.includes(text)) {
      throw new EffectArgError(`${field} must be one of: ${param.enum.join(', ')}`);
    }
    return { value: text, clamped: null };
  }
  if (param.type === 'string') {
    if (typeof raw !== 'string') throw new EffectArgError(`${field} must be a string`);
    if (!STRING_PARAM.test(raw)) throw new EffectArgError(`${field} has unsupported characters`);
    return { value: raw, clamped: null };
  }
  if (param.type === 'boolean') {
    if (typeof raw !== 'boolean') throw new EffectArgError(`${field} must be a boolean`);
    return { value: raw, clamped: null };
  }
  let n = coerceNumber(raw, field);
  if (param.type === 'integer') n = Math.round(n);
  let clamped = null;
  if (param.exclusiveMin && param.min !== undefined && n <= param.min) {
    throw new EffectArgError(`${field} must be greater than ${param.min}`);
  }
  if (param.min !== undefined && n < param.min) {
    clamped = { from: n, to: param.min };
    n = param.min;
  }
  if (param.max !== undefined && n > param.max) {
    clamped = { from: clamped ? clamped.from : n, to: param.max };
    n = param.max;
  }
  return { value: n, clamped };
}

export function resolveParams(effect, raw) {
  const input = raw === undefined || raw === null ? {} : raw;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new EffectArgError('params must be an object');
  }
  const known = new Set(effect.params.map(param => param.name));
  const unknown = Object.keys(input).filter(key => !known.has(key));
  if (unknown.length) throw new EffectArgError(`unknown params: ${unknown.sort().join(', ')}. ${acceptedParams(effect)}`);
  const params = {};
  const clamped = {};
  for (const param of effect.params) {
    const resolved = resolveParam(param, input[param.name]);
    if (resolved.value !== undefined) params[param.name] = resolved.value;
    if (resolved.clamped) clamped[param.name] = resolved.clamped;
  }
  return { params, clamped };
}

function mapServerArgs(effect, params) {
  const map = effect.server.args || {};
  const args = {};
  for (const [name, value] of Object.entries(params)) {
    args[map[name] || name] = value;
  }
  return args;
}

function readTarget(value) {
  const error = validateEditTarget(value);
  if (error) throw new EffectArgError(error);
  if (value.clipId !== undefined) return { scope: 'clip', clipId: value.clipId };
  if (value.trackId !== undefined) return { scope: 'track', trackId: value.trackId };
  return { scope: 'project' };
}

function readRange(value) {
  if (value === undefined || value === null) return null;
  const error = validateEditRange(value);
  if (error) throw new EffectArgError(error);
  return { start: value.start, end: value.end };
}

export function resolveApplyEffect(args = {}, source = registry) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new EffectArgError('arguments must be an object');
  const target = readTarget(args.target);
  const range = readRange(args.range);
  if (typeof args.effect !== 'string' || !args.effect.trim()) throw new EffectArgError('effect is required');
  const effect = findEffect(args.effect.trim(), source);
  if (!effect) throw unknownEffectError(args.effect, source);
  const { params, clamped } = resolveParams(effect, args.params);
  // A ranged fade places the ramp on that window (duration and start follow the range).
  if (effect.id === 'fade' && range) {
    params.start = range.start;
    params.duration = Math.round((range.end - range.start) * 10000) / 10000;
  }
  return {
    effect: effect.id,
    category: effect.category,
    summary: effect.summary,
    media: [...effect.media],
    channel: effect.server.channel,
    operation: effect.server.operation,
    ffmpeg: effect.server.ffmpeg || null,
    iosKind: effect.ios.kind || null,
    timelineChanging: Boolean(effect.timelineChanging),
    target,
    range,
    params,
    args: mapServerArgs(effect, params),
    clamped,
  };
}

export function resolveClearEffect(args = {}, source = registry) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new EffectArgError('arguments must be an object');
  const target = readTarget(args.target);
  const range = readRange(args.range);
  let effect = null;
  if (args.effect !== undefined && args.effect !== null) {
    if (typeof args.effect !== 'string' || !args.effect.trim()) throw new EffectArgError('effect must be a string');
    const found = findEffect(args.effect.trim(), source);
    if (!found) throw unknownEffectError(args.effect, source, { clearing: true });
    effect = found.id;
  }
  return { effect, target, range };
}

export function fillFfmpegTemplate(template, args) {
  if (!template) return null;
  return template.replace(/\{([a-z0-9_]+)\}/g, (_, name) => {
    const value = args[name];
    if (value === undefined || value === null) throw new EffectArgError(`missing ffmpeg value ${name}`);
    if (typeof value === 'number') return formatNumber(value);
    if (typeof value === 'string' && STRING_PARAM.test(value)) return value;
    throw new EffectArgError(`bad ffmpeg value ${name}`);
  });
}

/** Append an ffmpeg enable window. `end` is exclusive, matching range.end. */
export function withTimeRange(filter, range) {
  if (!range || !filter || filter === 'null') return filter;
  const enable = `enable='between(t,${formatNumber(range.start)},${formatNumber(range.end)})'`;
  return filter.split(',').map(part => (part.includes('=') ? `${part}:${enable}` : `${part}=${enable}`)).join(',');
}

export function effectSupportsMedia(resolved, mediaType) {
  if (!mediaType) return true;
  return resolved.media.includes(mediaType === 'photo' ? 'image' : mediaType);
}
