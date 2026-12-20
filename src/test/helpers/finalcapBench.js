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
 * True when any release-quality output signal moved: duration, frame size,
 * pixel/effect bytes, or the clip the edit targeted.
 */
export function outputChanged(before, after) {
  if (!before || !after) return false;
  if (before.durationSeconds != null && after.durationSeconds != null
    && before.durationSeconds !== after.durationSeconds) return true;
  if (before.width != null && after.width != null && before.width !== after.width) return true;
  if (before.height != null && after.height != null && before.height !== after.height) return true;
  if (before.clipId != null && after.clipId != null && before.clipId !== after.clipId) return true;
  if (before.effectState != null && after.effectState != null && before.effectState !== after.effectState) return true;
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

export async function benchProcessMedia(operation, args, bytes, state) {
  const duration = decodeClipDuration(bytes) ?? 10;
  const tag = ((bytes?.[1] || 7) + 1) % 250 || 1;
  if (operation === 'trim_video') {
    const start = Number(args?.start ?? 0);
    const end = Number(args?.end);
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
  const next = isDurationClip(bytes)
    ? encodeClip({ durationSeconds: duration, tag })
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
