// Sandboxed run_filter_graph job: allowlisted graphs and the stabilize / remove_silences recipes.
// A plan token must verify before any encode. Cost and timeout caps are enforced here.
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import {
  validateFilterChain,
  filterNamesInChain,
  ON_DEVICE_FILTERS,
  SERVER_FFMPEG_FILTERS,
  CommandValidationError,
  buildCommand,
} from '../../server/ffmpeg/ffmpeg-commander.js';
import { discovery as defaultDiscovery } from '../../server/ffmpeg/ffmpeg-discovery.js';
import { executeCommand } from '../../server/ffmpeg/ffmpeg-executor.js';
import { chooseStabilizeMethod, stabilizeOptions } from './stabilize.js';
import { silenceCutOptions } from './silenceCut.js';
import {
  loadStabilizeFilters,
  resetStabilizeFilterCache,
  stabilizeToFile,
  removeSilencesToFile,
  probeClip,
} from './cloudMediaEdits.js';
import { MEDIA_TYPE_VIDEO } from './mediaType.js';

export { resetStabilizeFilterCache };

export const FILTER_GRAPH_TIMEOUT_MS = 5 * 60 * 1000;
export const FILTER_GRAPH_RECIPE_TIMEOUT_MS = 10 * 60 * 1000;
export const FILTER_GRAPH_MAX_COST = 1800;
export const FILTER_GRAPH_MAX_DURATION_SECONDS = 30 * 60;
export const FILTER_GRAPH_ASSUMED_DURATION_SECONDS = 60;
export const PLAN_TTL_MS = 10 * 60 * 1000;

const OUTPUT_FORMATS = new Set(['mp4', 'mov', 'webm', 'mkv', 'gif', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'jpg', 'png']);
const CONTENT_TYPES = {
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', gif: 'image/gif',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac',
  jpg: 'image/jpeg', png: 'image/png',
};

const FILTER_WEIGHT = {
  silencedetect: 2, scdet: 1, vidstabdetect: 6, vidstabtransform: 6, deshake: 3, loudnorm: 2, drawtext: 2,
};

export const PREFER_ON_DEVICE_MESSAGE =
  'Prefer the on-device AVFoundation and Core Image tools for this edit. ' +
  'run_filter_graph is reserved for work that needs server FFmpeg ' +
  '(stabilize, remove_silences, silencedetect, vidstab, loudnorm, scdet, or bundled-font drawtext).';

let processPlanSecret = null;

/** Prefer a configured secret. Otherwise a key minted for this process, never a constant in source. */
function planSecret(env = process.env) {
  if (env.FILTER_GRAPH_PLAN_SECRET) return env.FILTER_GRAPH_PLAN_SECRET;
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  if (!processPlanSecret) processPlanSecret = randomBytes(32).toString('base64url');
  return processPlanSecret;
}

function sign(body, secret) {
  return createHmac('sha256', secret).update(body).digest('base64url');
}

function issueToken(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body, secret)}`;
}

function readToken(token, secret) {
  if (typeof token !== 'string' || !token.includes('.')) return { ok: false, code: 'plan_required', error: 'action "run" requires a plan_id from a successful plan' };
  const dot = token.lastIndexOf('.');
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = sign(body, secret);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, code: 'plan_mismatch', error: 'plan_id does not match this filter graph' };
  }
  try {
    return { ok: true, payload: JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) };
  } catch {
    return { ok: false, code: 'plan_mismatch', error: 'plan_id does not match this filter graph' };
  }
}

function sameArgs(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Stable arguments a plan token is bound to. Defaults are filled in so a run cannot drift. */
export function canonicalGraphArgs(args = {}) {
  const source = args && typeof args === 'object' ? args : {};
  if (source.recipe === 'stabilize') {
    const { shakiness } = stabilizeOptions(source);
    return { recipe: 'stabilize', shakiness };
  }
  if (source.recipe === 'remove_silences') {
    const options = silenceCutOptions(source);
    return {
      recipe: 'remove_silences',
      threshold_db: options.thresholdDb,
      min_gap: options.minGap,
      padding: options.padding,
    };
  }
  if (source.recipe != null && source.recipe !== '') {
    const error = new Error(`Unknown recipe "${String(source.recipe).slice(0, 40)}"`);
    error.code = 'invalid_arguments';
    throw error;
  }
  const graph = {};
  for (const key of ['video_filters', 'audio_filters', 'font', 'video_codec', 'audio_codec', 'start_time', 'duration', 'no_audio', 'no_video', 'crf', 'video_bitrate', 'audio_bitrate', 'frame_rate']) {
    if (source[key] !== undefined && source[key] !== null && source[key] !== '') graph[key] = source[key];
  }
  graph.output_format = String(source.output_format || 'mp4').toLowerCase();
  return graph;
}

export function graphNeedsServer(names) {
  return names.some(name => SERVER_FFMPEG_FILTERS.has(name));
}

export function graphIsOnDeviceOnly(names) {
  return names.length > 0 && names.every(name => ON_DEVICE_FILTERS.has(name)) && !graphNeedsServer(names);
}

export function estimateGraphCost({ recipe, filters = [], durationSeconds }) {
  const seconds = Number.isFinite(durationSeconds) && durationSeconds > 0
    ? durationSeconds
    : FILTER_GRAPH_ASSUMED_DURATION_SECONDS;
  let weight = 1;
  if (recipe === 'stabilize') weight = FILTER_WEIGHT.vidstabdetect + FILTER_WEIGHT.vidstabtransform;
  else if (recipe === 'remove_silences') weight = FILTER_WEIGHT.silencedetect + 2;
  else weight = filters.reduce((sum, name) => sum + (FILTER_WEIGHT[name] || 1), 0) || 1;
  return { seconds, weight, cost: seconds * weight };
}

function overCap(estimate) {
  if (estimate.seconds > FILTER_GRAPH_MAX_DURATION_SECONDS || estimate.cost > FILTER_GRAPH_MAX_COST) {
    return {
      ok: false,
      code: 'cost_cap_exceeded',
      error: `This filter graph exceeds the cost cap (${Math.round(estimate.cost)} > ${FILTER_GRAPH_MAX_COST})`,
      cost: estimate.cost,
    };
  }
  return null;
}

function failure(error) {
  const code = error?.code === 'invalid_arguments' ? 'invalid_arguments'
    : error?.code === 'stabilize_unavailable' ? 'stabilize_unavailable'
    : 'invalid_arguments';
  return { ok: false, code, error: error.message, errors: [error.message] };
}

async function validateCustomGraph(graph, discovery) {
  const errors = [];
  const suggestions = {};
  if (!graph.video_filters && !graph.audio_filters) {
    return { ok: false, code: 'invalid_arguments', error: 'A recipe or a filter chain is required', errors: ['A recipe or a filter chain is required'] };
  }
  if (!OUTPUT_FORMATS.has(graph.output_format)) {
    return { ok: false, code: 'invalid_arguments', error: `Unsupported output format "${graph.output_format.slice(0, 16)}"`, errors: [`Unsupported output format "${graph.output_format.slice(0, 16)}"`] };
  }
  const names = [];
  for (const [key, label] of [['video_filters', 'video'], ['audio_filters', 'audio']]) {
    if (!graph[key]) continue;
    const result = await validateFilterChain(graph[key], discovery);
    errors.push(...result.errors.map(item => `${label}: ${item}`));
    Object.assign(suggestions, result.suggestions);
    names.push(...filterNamesInChain(graph[key]));
  }
  if (errors.length) return { ok: false, code: 'invalid_arguments', errors, suggestions, error: errors.join('; ') };
  if (graphIsOnDeviceOnly(names)) {
    return { ok: false, code: 'prefer_on_device', error: PREFER_ON_DEVICE_MESSAGE, errors: [PREFER_ON_DEVICE_MESSAGE] };
  }
  return { ok: true, filters: names };
}

/**
 * Validate a recipe or filter graph and return a plan_id. Does not encode.
 */
export async function planFilterGraph({ args = {}, discovery = defaultDiscovery, run, now = Date.now, secret = planSecret() } = {}) {
  let graph;
  try {
    graph = canonicalGraphArgs(args);
  } catch (error) {
    return failure(error);
  }
  const declared = Number(args.duration_seconds ?? args.duration);
  let method = null;
  let explanation = '';
  let filters = [];
  if (graph.recipe === 'stabilize') {
    try {
      const installed = await loadStabilizeFilters({ run });
      const choice = chooseStabilizeMethod(installed);
      method = choice.method;
      explanation = method === 'vidstab'
        ? `Stabilize with vidstabdetect then vidstabtransform (shakiness ${graph.shakiness}, smoothing 30). Audio is copied, or encoded to AAC when copy cannot.`
        : `Stabilize with deshake (shakiness ${graph.shakiness}) because this FFmpeg build has no libvidstab. Audio is copied, or encoded to AAC when copy cannot.`;
    } catch (error) {
      return failure(error);
    }
  } else if (graph.recipe === 'remove_silences') {
    explanation = `Cut quiet gaps below ${graph.threshold_db} dB that last at least ${graph.min_gap} seconds, leaving ${graph.padding} seconds of padding. A clip with no audio track is remuxed unchanged.`;
    const detect = await validateFilterChain(`silencedetect=noise=${graph.threshold_db}dB:d=${graph.min_gap}`, discovery);
    if (detect.errors.length) return { ok: false, code: 'invalid_arguments', errors: detect.errors, error: detect.errors.join('; ') };
  } else {
    const checked = await validateCustomGraph(graph, discovery);
    if (!checked.ok) return checked;
    filters = checked.filters;
    explanation = `Server FFmpeg graph${graph.video_filters ? `: ${graph.video_filters}` : ''}${graph.audio_filters ? `; audio: ${graph.audio_filters}` : ''}.`;
  }
  const estimate = estimateGraphCost({
    recipe: graph.recipe,
    filters,
    durationSeconds: Number.isFinite(declared) && declared > 0 ? declared : undefined,
  });
  const capped = overCap(estimate);
  if (capped) return capped;
  const exp = now() + PLAN_TTL_MS;
  const plan_id = issueToken({ v: 1, exp, args: graph, cost: estimate.cost }, secret);
  return {
    ok: true,
    plan_id,
    recipe: graph.recipe || null,
    method,
    explanation,
    cost: estimate.cost,
    timeoutMs: graph.recipe ? FILTER_GRAPH_RECIPE_TIMEOUT_MS : FILTER_GRAPH_TIMEOUT_MS,
    expiresAt: exp,
    args: graph,
  };
}

/** Check a run's plan_id against its arguments, expiry, and (when known) the probed duration. */
export function verifyFilterGraphPlan({ args = {}, durationSeconds, now = Date.now, secret = planSecret() } = {}) {
  let graph;
  try {
    graph = canonicalGraphArgs(args);
  } catch (error) {
    return failure(error);
  }
  const token = readToken(args.plan_id, secret);
  if (!token.ok) return token;
  const payload = token.payload || {};
  if (!payload.exp || now() > payload.exp) {
    return { ok: false, code: 'plan_expired', error: 'plan_id has expired; plan the filter graph again' };
  }
  if (!payload.args || !sameArgs(payload.args, graph)) {
    return { ok: false, code: 'plan_mismatch', error: 'plan_id was issued for a different filter graph' };
  }
  const estimate = estimateGraphCost({ recipe: graph.recipe, filters: filterNames(graph), durationSeconds });
  const capped = overCap(estimate);
  if (capped) return capped;
  return { ok: true, args: graph, cost: estimate.cost, timeoutMs: graph.recipe ? FILTER_GRAPH_RECIPE_TIMEOUT_MS : FILTER_GRAPH_TIMEOUT_MS };
}

function filterNames(graph) {
  return [...filterNamesInChain(graph.video_filters), ...filterNamesInChain(graph.audio_filters)];
}

/** Throws when a job is queued without a valid plan. Duration is checked again at execute time. */
export function assertPlanPresent(args, options = {}) {
  const result = verifyFilterGraphPlan({ args, ...options });
  if (!result.ok) {
    const error = new Error(result.error || 'plan_id is required');
    error.code = result.code || 'plan_required';
    throw error;
  }
  return result;
}

function intentFromGraph(graph) {
  return {
    videoFilters: graph.video_filters,
    audioFilters: graph.audio_filters,
    videoCodec: graph.video_codec,
    audioCodec: graph.audio_codec,
    startTime: graph.start_time,
    duration: graph.duration,
    noAudio: graph.no_audio,
    noVideo: graph.no_video,
    crf: graph.crf,
    videoBitrate: graph.video_bitrate,
    audioBitrate: graph.audio_bitrate,
    frameRate: graph.frame_rate,
    font: graph.font,
    format: graph.output_format,
  };
}

/**
 * Execute a planned graph or recipe. Returns { ok: false, code, error } instead of encoding
 * when the plan, cost cap, or timeout check fails.
 */
export async function executePlannedGraph({
  args = {},
  inputPath,
  outputPath,
  discovery = defaultDiscovery,
  run,
  probe = probeClip,
  now = Date.now,
  secret = planSecret(),
} = {}) {
  const verified = verifyFilterGraphPlan({ args, now, secret });
  if (!verified.ok) return verified;
  let durationSeconds;
  try {
    const clip = await probe(inputPath, { run });
    durationSeconds = clip?.duration;
  } catch {
    durationSeconds = null;
  }
  const durationKnown = Number.isFinite(durationSeconds) && durationSeconds > 0;
  if (!durationKnown && verified.args.recipe !== 'remove_silences') {
    return { ok: false, code: 'cost_cap_exceeded', error: 'Clip duration is unknown, so the cost cap cannot be checked' };
  }
  if (durationKnown) {
    const capped = overCap(estimateGraphCost({
      recipe: verified.args.recipe,
      filters: filterNames(verified.args),
      durationSeconds,
    }));
    if (capped) return capped;
  }
  const timeoutMs = verified.timeoutMs;
  try {
    if (verified.args.recipe === 'stabilize') {
      const result = await stabilizeToFile({ inputPath, outputPath, args: verified.args, run, probe, timeoutMs });
      return { ok: true, ...result, outputExt: 'mp4', contentType: 'video/mp4', mediaType: MEDIA_TYPE_VIDEO, cost: verified.cost };
    }
    if (verified.args.recipe === 'remove_silences') {
      const result = await removeSilencesToFile({
        inputPath,
        outputPath,
        args: {
          threshold_db: verified.args.threshold_db,
          min_gap: verified.args.min_gap,
          padding: verified.args.padding,
        },
        run,
        probe,
        timeoutMs,
      });
      return { ok: true, ...result, outputExt: 'mp4', contentType: 'video/mp4', mediaType: MEDIA_TYPE_VIDEO, cost: verified.cost };
    }
    const built = await buildCommand({ inputPath, outputPath, intent: intentFromGraph(verified.args) }, discovery);
    const ran = await executeCommand({ args: built.args, outputPath }, { run, timeoutMs });
    if (!ran.ok) {
      const timedOut = /timed out/i.test(ran.error || '');
      return { ok: false, code: timedOut ? 'filter_graph_timeout' : 'ffmpeg_failed', error: ran.error, stderr: ran.stderr };
    }
    const ext = verified.args.output_format;
    return {
      ok: true,
      outputExt: ext,
      contentType: CONTENT_TYPES[ext] || 'application/octet-stream',
      mediaType: MEDIA_TYPE_VIDEO,
      command: built.command,
      explanation: built.explanation,
      cost: verified.cost,
    };
  } catch (error) {
    if (error instanceof CommandValidationError) {
      return { ok: false, code: 'invalid_arguments', error: error.message, errors: error.errors };
    }
    if (error?.code === 'filter_graph_timeout') {
      return { ok: false, code: 'filter_graph_timeout', error: 'ffmpeg timed out' };
    }
    return { ok: false, code: error?.code || 'ffmpeg_failed', error: error?.message || 'ffmpeg failed' };
  }
}

/** Job entry point. Throws an Error with `.code` when the plan or the cap refuses the run. */
export async function runFilterGraphToFile(options) {
  const result = await executePlannedGraph(options);
  if (!result.ok) {
    const error = new Error(result.error || 'Filter graph failed');
    error.code = result.code || 'ffmpeg_failed';
    error.errors = result.errors;
    throw error;
  }
  return result;
}
