// FinalCapBench helpers: release-quality gates for FinalCap editing tools.
//
// Invariant (issue #186 Phase I): every editing tool must prove the output
// actually changed — dimensions, duration, pixel/effect state, or clip
// target — or return an honest failure on a no-op / mismatch. A bare "Done"
// claim is never enough.
//
// These helpers are pure. They never shell out to ffmpeg.

export const OUTPUT_CHANGED_RULE =
  'Every editing tool must prove actual output-changed (dimensions, duration, pixel/effect state, or clip target), or return an honest failure on no-op/mismatch — never a bare "Done" claim.';

export const BARE_DONE_RE = /^(done|ok|success|completed|finished)\.?$/i;

export const HONEST_FAILURE_RE = /^(Failed\b|Director dry-run rejected)|Nothing was changed/i;

/** Duration-faithful stand-in clip: first byte is tenths of a second. */
export function encodeClip({ durationSeconds, tag = 7 } = {}) {
  const tenths = Math.max(1, Math.round(Number(durationSeconds) * 10));
  if (tenths > 255) throw new Error(`encodeClip: duration ${durationSeconds}s exceeds the 25.5s bench fixture`);
  return new Uint8Array([tenths, tag & 0xff, 7, 7]);
}

export function isDurationClip(bytes) {
  return Boolean(bytes && bytes.length >= 4 && bytes[2] === 7 && bytes[3] === 7);
}

export function decodeClipDuration(bytes) {
  if (!isDurationClip(bytes)) return null;
  return bytes[0] / 10;
}

export function cloneBytes(bytes) {
  return bytes ? Uint8Array.from(bytes) : null;
}

export function bytesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function snapshotOutput({
  bytes,
  durationSeconds = decodeClipDuration(bytes),
  width = null,
  height = null,
  clipId = null,
  effectState = null,
} = {}) {
  return {
    bytes: cloneBytes(bytes),
    durationSeconds: durationSeconds == null ? null : Number(durationSeconds),
    width: width == null ? null : Number(width),
    height: height == null ? null : Number(height),
    clipId: clipId == null ? null : String(clipId),
    effectState: effectState == null ? null : String(effectState),
  };
}

/**
 * True when a MEASURED output signal moved: duration, frame size, or the
 * output bytes themselves. clipId / effectState are author-supplied labels
 * — a caller can type a different string without changing any media — so
 * they are kept in snapshots for diagnostics but never count as change
 * evidence (#232).
 */
export function outputChanged(before, after) {
  if (!before || !after) return false;
  if (before.durationSeconds != null && after.durationSeconds != null
    && before.durationSeconds !== after.durationSeconds) return true;
  if (before.width != null && after.width != null && before.width !== after.width) return true;
  if (before.height != null && after.height != null && before.height !== after.height) return true;
  if (before.bytes && after.bytes && !bytesEqual(before.bytes, after.bytes)) return true;
  return false;
}

export function isBareDoneClaim(message) {
  return BARE_DONE_RE.test(String(message || '').trim());
}

export function isHonestFailure(message) {
  const text = String(message || '');
  if (isBareDoneClaim(text)) return false;
  return HONEST_FAILURE_RE.test(text) || /^Failed\b/i.test(text);
}

export function claimsSuccess(message) {
  const text = String(message || '').trim();
  if (!text || isHonestFailure(text) || isBareDoneClaim(text)) return false;
  return !/^Failed\b/i.test(text);
}

/**
 * Gate a tool result against the output-changed rule.
 * `expectChanged: true`  — success is allowed only when output moved.
 * `expectChanged: false` — a no-op / mismatch must fail honestly and leave state put.
 */
export function gateToolResult({
  message,
  before,
  after,
  expectChanged,
  installed = true,
} = {}) {
  const text = String(message || '');
  if (isBareDoneClaim(text)) {
    return { ok: false, reason: `bare Done claim is not a release-quality result: ${JSON.stringify(text)}` };
  }
  if (expectChanged) {
    if (!claimsSuccess(text) && !/^Failed\b/i.test(text) && text) {
      // Some tools return descriptive success strings; treat non-failure as success.
    }
    if (isHonestFailure(text) || /^Failed\b/i.test(text)) {
      return { ok: false, reason: `expected output to change, got failure: ${text}` };
    }
    if (!outputChanged(before, after)) {
      return { ok: false, reason: `tool claimed success without changing output: ${text}` };
    }
    return { ok: true };
  }
  if (!isHonestFailure(text) && !/^Failed\b/i.test(text)) {
    return { ok: false, reason: `expected an honest failure, got: ${text}` };
  }
  if (installed && outputChanged(before, after)) {
    return { ok: false, reason: `honest failure still mutated output: ${text}` };
  }
  return { ok: true };
}

export function summaryLeaksTranscript(summary, phrases = []) {
  const dumped = typeof summary === 'string' ? summary : JSON.stringify(summary);
  if (/"transcript"\s*:\s*\[/.test(dumped)) return true;
  if (/"text"\s*:/.test(dumped) && phrases.some((phrase) => dumped.includes(phrase))) return true;
  return phrases.some((phrase) => phrase && dumped.includes(phrase));
}

export const BENCH_SECRET_PHRASE = 'the secret summit words nobody should see';

export function benchMediaIndexInput(overrides = {}) {
  return {
    assetId: 'asset_bench',
    fingerprint: 'f'.repeat(64),
    durationSeconds: 12,
    hasAudio: true,
    status: 'complete',
    features: {
      scenes: { status: 'complete' },
      silence: { status: 'complete' },
      loudness: { status: 'complete' },
      black: { status: 'complete' },
      transcript: { status: 'complete', provenance: 'supplied_captions' },
    },
    shots: [
      { start: 0, end: 5, confidence: 1, provenance: 'ffmpeg-scdet' },
      { start: 5, end: 12, confidence: 0.9, provenance: 'ffmpeg-scdet' },
    ],
    silences: [{ start: 8, end: 10, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    blackSegments: [{ start: 9.5, end: 10.5, confidence: 1, provenance: 'ffmpeg-blackdetect' }],
    loudness: { integratedLufs: -16.2, truePeakDbtp: -1.1, loudnessRangeLu: 4.2 },
    transcript: [
      { start: 1, end: 3, text: BENCH_SECRET_PHRASE, confidence: null, provenance: 'supplied_captions' },
    ],
    ...overrides,
  };
}

const SCDET_STDERR = '[Parsed_scdet_0 @ 0x1] lavfi.scd.score: 61.0, lavfi.scd.time: 4';
const SILENCE_STDERR = '[silencedetect @ 0x2] silence_start: 6\n[silencedetect @ 0x2] silence_end: 7.5 | silence_duration: 1.5';
const LOUDNORM_STDERR = '[Parsed_loudnorm_0 @ 0x3] \n{\n\t"input_i" : "-14.00",\n\t"input_tp" : "-0.50",\n\t"input_lra" : "3.00"\n}';
const BLACK_STDERR = '[blackdetect @ 0x4] black_start: 3 black_end: 4.5 black_duration: 1.5';

/** Injected analyzer runner: returns canned ffmpeg logs, never spawns a process. */
export function fakeAnalysisRun() {
  return async (_bin, args) => {
    const joined = Array.isArray(args) ? args.join(' ') : String(args || '');
    if (joined.includes('scdet')) return { stdout: '', stderr: SCDET_STDERR, code: 0, timedOut: false };
    if (joined.includes('silencedetect')) return { stdout: '', stderr: SILENCE_STDERR, code: 0, timedOut: false };
    if (joined.includes('blackdetect')) return { stdout: '', stderr: BLACK_STDERR, code: 0, timedOut: false };
    if (joined.includes('loudnorm')) return { stdout: '', stderr: LOUDNORM_STDERR, code: 0, timedOut: false };
    return { stdout: '', stderr: '', code: 0, timedOut: false };
  };
}

export function createBenchEngineState() {
  return {
    width: 1280,
    height: 720,
    freezeFrameSize: false,
    sabotageConcat: false,
    reset() {
      this.width = 1280;
      this.height = 720;
      this.freezeFrameSize = false;
      this.sabotageConcat = false;
    },
  };
}

export function probeBenchMedia(bytes, state) {
  const duration = decodeClipDuration(bytes);
  return {
    format: { duration: duration == null ? 10 : duration, size: bytes?.length || 0 },
    streams: [
      {
        codec_type: 'video',
        width: state.width,
        height: state.height,
        codec_name: 'h264',
        r_frame_rate: '30/1',
      },
      { codec_type: 'audio', codec_name: 'aac' },
    ],
  };
}

const NEUTRAL_ONE_KEYS = /volume|speed|rate|opacity|scale|zoom/i;

/**
 * Flatten args into "path=value" leaves, dropping neutral leaves (null,
 * undefined, '', false, numeric 0, and 1 for volume/speed-like keys). What
 * remains is the call's EFFECTIVE request: the part that would actually
 * change media in a real engine (#232).
 */
function effectiveLeaves(value, path, out) {
  if (value === null || value === undefined || value === '' || value === false) return;
  if (typeof value === 'number') {
    if (value === 0) return;
    const key = path.split('.').pop() || '';
    if (value === 1 && NEUTRAL_ONE_KEYS.test(key)) return;
    out.push(`${path}=${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => effectiveLeaves(item, `${path}[${i}]`, out));
    return;
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value).sort()) {
      effectiveLeaves(value[key], path ? `${path}.${key}` : key, out);
    }
    return;
  }
  out.push(`${path}=${String(value)}`);
}

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Mock engine whose output is a deterministic FUNCTION of the requested
 * operation and its effective arguments (#232). The old mock bumped a tag
 * byte on every invocation, so outputChanged()'s byte leg passed for any
 * engine call at all — including no-op or wrong-argument calls. Now:
 * - a call with no effective arguments returns the input bytes unchanged;
 * - the output tag derives from a hash of operation + effective args, so
 *   the same effective call on the same input yields identical bytes,
 *   and a different effective call yields different bytes;
 * - trim and speed change the encoded duration from their arguments;
 * - rotate/crop still drive the shared frame-size state (unless frozen).
 */
export async function benchProcessMedia(operation, args, bytes, state) {
  const duration = decodeClipDuration(bytes) ?? 10;
  if (operation === 'trim_video') {
    const start = Number(args?.start ?? 0);
    const end = Number(args?.end);
    const tag = ((bytes?.[1] || 7) + 1) % 250 || 1;
    return { data: encodeClip({ durationSeconds: Math.max(0.1, end - start), tag }), contentType: 'video/mp4' };
  }
  if (!state.freezeFrameSize && operation === 'rotate_video') {
    const quarter = Math.abs(Number(args?.angle)) % 180 === 90;
    if (quarter) {
      const width = state.width;
      state.width = state.height;
      state.height = width;
    }
  }
  if (!state.freezeFrameSize && operation === 'crop_video') {
    if (Number(args?.width) > 0) state.width = Number(args.width);
    if (Number(args?.height) > 0) state.height = Number(args.height);
  }
  if (!state.freezeFrameSize && operation === 'apply_edits') {
    const edits = Array.isArray(args?.edits) ? args.edits : [];
    for (const step of edits) {
      if (step?.op === 'rotate_video' && Math.abs(Number(step.angle)) % 180 === 90) {
        const width = state.width;
        state.width = state.height;
        state.height = width;
      }
      if (step?.op === 'crop_video') {
        const width = Number(step.width ?? step.w);
        const height = Number(step.height ?? step.h);
        if (width > 0) state.width = width;
        if (height > 0) state.height = height;
      }
    }
  }
  const leaves = [];
  effectiveLeaves(args || {}, '', leaves);
  if (!leaves.length) {
    // No effective request: a real engine would hand back the same media.
    return { data: bytes, contentType: 'video/mp4' };
  }
  // A zero-strength effect (params present but every param neutralized,
  // e.g. brightness: 0) is also a no-op, even though the effect name leaf
  // survives flattening.
  if (args?.params && typeof args.params === 'object') {
    const paramLeaves = [];
    effectiveLeaves(args.params, 'params', paramLeaves);
    const nonParamLeaves = leaves.filter((leaf) => !leaf.startsWith('params.') && !leaf.startsWith('effect='));
    if (!paramLeaves.length && !nonParamLeaves.length) {
      return { data: bytes, contentType: 'video/mp4' };
    }
  }
  // The output is a function of the operation, its effective arguments,
  // AND the input bytes: an effect applied over already-effected pixels
  // (stacking, or re-rendering a subset from a base) lands differently
  // than the same call on the original.
  const signature = `${operation}|${leaves.join(',')}|in:${bytes?.[1] ?? 'x'}:${duration}`;
  let tag = (fnv1a(signature) % 249) + 1;
  if (tag === bytes?.[1]) tag = (tag % 249) + 1;
  let nextDuration = duration;
  if ((operation === 'speed_video' || operation === 'adjust_speed' || operation === 'set_clip_speed')
    && Number.isFinite(Number(args?.speed)) && Number(args.speed) > 0 && Number(args.speed) !== 1) {
    nextDuration = Math.max(0.1, duration / Number(args.speed));
  }
  const next = isDurationClip(bytes)
    ? encodeClip({ durationSeconds: nextDuration, tag })
    : new Uint8Array([...(bytes || []), tag]);
  return { data: next, contentType: 'video/mp4' };
}

export async function benchConcatClips(clips, state) {
  if (state.sabotageConcat) return clips[0].bytes;
  const total = clips.reduce((sum, clip) => sum + (decodeClipDuration(clip.bytes) || 0), 0);
  return encodeClip({ durationSeconds: total || clips.length, tag: 9 });
}

/**
 * Fetch stand-in for the edit-branch HTTP API, backed by an in-memory/disk store.
 * Used so switch/replay gates never leave the process or call ffmpeg.
 */
export function editBranchFetch(store, userId = 1) {
  return async (url, init = {}) => {
    const parsed = new URL(String(url), 'http://finalcap.bench');
    const method = (init.method || 'GET').toUpperCase();
    const json = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    if (parsed.pathname === '/api/edit-branches' && method === 'POST') {
      const body = JSON.parse(init.body);
      const branch = await store.createBranch({ userId, ...body });
      return json(201, { ok: true, branch });
    }
    if (parsed.pathname === '/api/edit-branches' && method === 'GET') {
      const branches = await store.listBranches({
        userId,
        baseFingerprint: parsed.searchParams.get('baseFingerprint') || undefined,
      });
      return json(200, { ok: true, branches });
    }
    if (parsed.pathname === '/api/edit-branches/diff' && method === 'POST') {
      const body = JSON.parse(init.body);
      const diff = await store.diffBranches({ userId, leftId: body.leftId, rightId: body.rightId });
      return json(200, { ok: true, diff });
    }
    const match = /^\/api\/edit-branches\/([^/]+)$/.exec(parsed.pathname);
    if (match && method === 'GET') {
      const branch = await store.getBranch({ userId, id: decodeURIComponent(match[1]) });
      if (!branch) return json(404, { error: 'Edit branch not found', code: 'not_found' });
      return json(200, { ok: true, branch });
    }
    throw new Error(`editBranchFetch: unexpected ${method} ${parsed.pathname}`);
  };
}
