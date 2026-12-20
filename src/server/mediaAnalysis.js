// Deterministic media analysis for the Phase A media index (brief §3 A1).
//
// Runs bounded ffmpeg/ffprobe passes over ONE media file the server already
// holds (the jobs-API upload path — media is never fetched from a client by
// this module) and builds a MediaIndex (mediaIndex.js):
//   scenes    — ffmpeg scdet scene-change detection → shot boundaries
//   silence   — ffmpeg silencedetect (parsing shared with silenceCut.js)
//   loudness  — ffmpeg loudnorm analysis pass (integrated LUFS / true peak / LRA)
//   black     — ffmpeg blackdetect → segments where (nearly) the whole frame
//               is near-black: black frames, fades to black, covered lens
//   transcript— caller-supplied caption segments (the caption caches' shape:
//               {start, end, speaker, text}), or — when none are supplied and
//               the media has audio — ASR via the existing caption pipeline.
//   faces, people, animals, label, aesthetic, horizon — Vision signals.
//               This process is Linux and cannot run Vision, so each of
//               those features is recorded skipped with a detail. The index
//               stays valid; nothing is estimated.
//
// Production runs ffmpeg 4.4.2; argv builders below use only options that
// exist on that release (`scdet=threshold`, `loudnorm=print_format=json`,
// `blackdetect=d:pix_th:pic_th`, `silencedetect=noise:d`).
//
// Every pass is independently bounded (timeout, duration cap) and fails into
// its feature status instead of failing the whole index: one broken signal
// yields a partial index, never a fabricated one. Media-derived text is
// stored as data and labeled with its provenance.

import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { runProcess, FFMPEG_BIN } from '../../server/ffmpeg/ffmpeg-executor.js';
import { probeClip } from './cloudMediaEdits.js';
import { parseSilenceDetectLog, silenceDetectFilter, SILENCE_DEFAULTS } from './silenceCut.js';
import { buildMediaIndex, MEDIA_FEATURES, VISION_FEATURES } from './mediaIndex.js';
import { transcribeMediaFile, transcriptionConfigured } from './captions.js';

/** Provenance written on transcript evidence produced from caller-supplied captions. */
export const TRANSCRIPT_PROVENANCE_SUPPLIED = 'supplied_captions';
/** Provenance written on transcript evidence produced by server ASR. */
export const TRANSCRIPT_PROVENANCE_ASR = 'asr';

/**
 * Why the server index has no visual evidence. One detail for every Vision
 * feature: the signal was not measured, and it must not be filled in with a guess.
 */
export const SERVER_VISION_SKIP_DETAIL =
  'Not measured on the server (Vision runs on device only). This signal is never estimated.';

/** Longest media (or range window) one analysis will scan, matching the filter-graph cap. */
export const MEDIA_ANALYSIS_MAX_DURATION_SECONDS = 30 * 60;
/** Per-pass ffmpeg timeout. Analysis passes only read the media. */
export const MEDIA_ANALYSIS_TIMEOUT_MS = 120 * 1000;
/** scdet threshold (0–100 scale; ffmpeg's own default is 10). */
export const SCENE_THRESHOLD = 10;

const FINGERPRINT_CHUNK_BYTES = 1024 * 1024;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/** Kill switch, following the repo's env-flag style: MEDIA_ANALYSIS=off disables the feature. */
export function mediaAnalysisEnabled(env = process.env) {
  return env.MEDIA_ANALYSIS !== 'off';
}

/**
 * Content fingerprint for cache keys: sha256 over the file size and the first
 * and last 1 MiB. Stable for an unchanged file, cheap for a large one.
 */
export async function fingerprintFile(filePath, { readFile = fs.readFile } = {}) {
  const stat = await fs.stat(filePath);
  const hash = createHash('sha256');
  hash.update(`size:${stat.size}\n`);
  if (stat.size > 0) {
    const handle = await fs.open(filePath, 'r');
    try {
      const head = Buffer.alloc(Math.min(FINGERPRINT_CHUNK_BYTES, stat.size));
      await handle.read(head, 0, head.length, 0);
      hash.update(head);
      if (stat.size > FINGERPRINT_CHUNK_BYTES) {
        const tail = Buffer.alloc(FINGERPRINT_CHUNK_BYTES);
        await handle.read(tail, 0, tail.length, stat.size - FINGERPRINT_CHUNK_BYTES);
        hash.update(tail);
      }
    } finally {
      await handle.close();
    }
  }
  void readFile;
  return hash.digest('hex');
}

/**
 * Argv builders pinned for ffmpeg 4.4.2 (production) and newer local builds.
 * Filter option names used here (`scdet=threshold`, `loudnorm=print_format`,
 * `blackdetect=d:pix_th:pic_th`, `silencedetect=noise:d`) exist on 4.4.2.
 */
export function sceneDetectFilter(threshold = SCENE_THRESHOLD) {
  return `scdet=threshold=${threshold}`;
}

export function loudnormFilter() {
  return 'loudnorm=print_format=json';
}

export function sceneDetectArgs(inputPath, seekArgs = []) {
  return [...seekArgs, '-i', inputPath, '-vf', sceneDetectFilter(), '-an', '-f', 'null', '-'];
}

export function silenceDetectArgs(inputPath, seekArgs = []) {
  return [...seekArgs, '-i', inputPath, '-af', silenceDetectFilter(SILENCE_DEFAULTS), '-vn', '-f', 'null', '-'];
}

export function loudnormArgs(inputPath, seekArgs = []) {
  return [...seekArgs, '-i', inputPath, '-af', loudnormFilter(), '-vn', '-f', 'null', '-'];
}

export function blackDetectArgs(inputPath, seekArgs = []) {
  return [...seekArgs, '-i', inputPath, '-vf', blackDetectFilter(), '-an', '-f', 'null', '-'];
}

/** Parse `lavfi.scd.score: N, lavfi.scd.time: T` lines from an scdet pass. */
export function parseSceneDetectLog(text) {
  const cuts = [];
  const re = /lavfi\.scd\.score:\s*([0-9]+(?:\.[0-9]+)?),\s*lavfi\.scd\.time:\s*([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  const source = String(text || '');
  while ((match = re.exec(source))) {
    const score = Number(match[1]);
    const time = Number(match[2]);
    if (Number.isFinite(score) && Number.isFinite(time)) cuts.push({ time, score });
  }
  return cuts;
}

/** Parse the JSON block a `loudnorm=print_format=json` pass prints to stderr. */
export function parseLoudnormJson(text) {
  const source = String(text || '');
  const match = /\{\s*"input_i"\s*:\s*"[^"]*"[\s\S]*?\}/.exec(source);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    const num = (value) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };
    const integrated = num(parsed.input_i);
    if (integrated === null) return null;
    return {
      integratedLufs: integrated,
      truePeakDbtp: num(parsed.input_tp),
      loudnessRangeLu: num(parsed.input_lra),
    };
  } catch {
    return null;
  }
}

/**
 * blackdetect tuning: a frame counts as black when at least 98% of its
 * pixels sit at or below 0.10 luma — essentially the whole frame black, so
 * dark scenes and test patterns on black backgrounds do NOT register, only
 * true black frames / fades to black do. A run must last 0.5 s to count.
 * (Defaults — pic_th 0.80 — merge any mostly-dark picture into the segment;
 * verified against a pattern/black/bars fixture on ffmpeg 4.4.2 and 8.1.2.)
 */
export const BLACKDETECT_MIN_DURATION_SECONDS = 0.5;
export const BLACKDETECT_PIXEL_THRESHOLD = 0.10;
export const BLACKDETECT_PICTURE_THRESHOLD = 0.98;

/** blackdetect video filter for an analysis pass. */
export function blackDetectFilter() {
  return `blackdetect=d=${BLACKDETECT_MIN_DURATION_SECONDS}:pix_th=${BLACKDETECT_PIXEL_THRESHOLD}:pic_th=${BLACKDETECT_PICTURE_THRESHOLD}`;
}

/**
 * Pair `black_start` / `black_end` log lines into `{start, end}` ranges,
 * the same pairing contract as parseSilenceDetectLog: a `black_start` with
 * no following `black_end` is returned as `openStart` (the black run
 * continued to the end of the analyzed window).
 */
export function parseBlackDetectLog(text) {
  const ranges = [];
  let openStart = null;
  const re = /black_(start|end):\s*([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  const source = String(text || '');
  while ((match = re.exec(source))) {
    const time = Number(match[2]);
    if (!Number.isFinite(time)) continue;
    if (match[1] === 'start') {
      if (openStart != null) ranges.push({ start: openStart, end: time });
      openStart = time;
    } else if (openStart != null) {
      ranges.push({ start: openStart, end: time });
      openStart = null;
    }
  }
  return { ranges, openStart };
}

/** Turn ordered scene cuts into shots covering [windowStart, windowEnd]. */
export function shotsFromSceneCuts(cuts, windowStart, windowEnd) {
  const boundaries = [windowStart];
  for (const cut of cuts || []) {
    const at = round3(windowStart + cut.time);
    if (at > windowStart && at < windowEnd) boundaries.push(at);
  }
  boundaries.push(windowEnd);
  const unique = [...new Set(boundaries)].sort((a, b) => a - b);
  const shots = [];
  for (let i = 0; i + 1 < unique.length; i += 1) {
    const cut = (cuts || []).find(c => round3(windowStart + c.time) === unique[i]);
    shots.push({
      start: unique[i],
      end: unique[i + 1],
      confidence: i === 0 ? 1 : Math.min(1, Math.max(0.05, (cut?.score ?? 0) / 100)),
      provenance: 'ffmpeg-scdet',
    });
  }
  return shots;
}

/** Normalize caption segments into the analyzed window. */
export function normalizeTranscriptSegments(segments, windowStart, windowEnd, provenance = TRANSCRIPT_PROVENANCE_SUPPLIED) {
  if (!Array.isArray(segments)) return [];
  const out = [];
  for (const raw of segments) {
    if (!raw || typeof raw !== 'object') continue;
    const start = Number(raw.start);
    const end = Number(raw.end);
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !text) continue;
    if (end <= windowStart || start >= windowEnd) continue;
    out.push({
      start: Math.max(start, windowStart),
      end: Math.min(end, windowEnd),
      text,
      ...(typeof raw.speaker === 'string' && raw.speaker ? { speaker: raw.speaker } : {}),
      confidence: null,
      provenance,
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

async function defaultTranscribe(inputPath, { windowStart = 0, windowEnd = null, timeoutMs = null } = {}) {
  if (!transcriptionConfigured()) {
    const error = new Error('transcription is not configured');
    error.code = 'transcription_not_configured';
    throw error;
  }
  // Bounded by the same budget as the ffmpeg passes (#227) and limited to the
  // requested window instead of transcribing the whole file.
  return transcribeMediaFile(inputPath, { windowStart, windowEnd, timeoutMs });
}

function applyServerVisionSkips(featureResults) {
  for (const name of VISION_FEATURES) {
    if (!featureResults[name]) {
      featureResults[name] = { status: 'skipped', detail: SERVER_VISION_SKIP_DETAIL };
    }
  }
  return featureResults;
}

function featureFailure(error) {
  if (error?.timedOut) return { status: 'failed', detail: 'analysis pass timed out' };
  const message = String(error?.message || error || 'analysis pass failed').replace(/\s+/g, ' ').slice(0, 200);
  return { status: 'failed', detail: message };
}

async function runPass(run, args, timeoutMs) {
  const result = await run(FFMPEG_BIN, ['-hide_banner', '-nostdin', ...args], { timeoutMs });
  if (result.timedOut) {
    const error = new Error('ffmpeg timed out');
    error.timedOut = true;
    throw error;
  }
  if (result.code !== 0) {
    const tail = String(result.stderr || '').split('\n').map(line => line.trim()).filter(Boolean).slice(-3).join(' ');
    throw new Error(tail || `ffmpeg exited with code ${result.code}`);
  }
  return result;
}

/**
 * Analyze one media file into a MediaIndex. Never throws for media problems:
 * a file that cannot be probed produces a `failed` index; a file where one
 * pass fails produces a `partial` index with that feature marked failed.
 *
 * `features` defaults to every signal. `range` is a source-time window
 * {start, end} in seconds; analysis is clamped to it and to the duration cap.
 * `transcriptSegments` are the caller's caption-cache segments (source time).
 */
export async function analyzeMediaFile({
  inputPath,
  assetId,
  features,
  range,
  transcriptSegments,
  transcribe,
  run = runProcess,
  probe = probeClip,
  timeoutMs = MEDIA_ANALYSIS_TIMEOUT_MS,
  maxDurationSeconds = MEDIA_ANALYSIS_MAX_DURATION_SECONDS,
} = {}) {
  if (!inputPath || typeof inputPath !== 'string') throw new Error('analyzeMediaFile: inputPath is required');
  const requested = Array.isArray(features) && features.length
    ? MEDIA_FEATURES.filter(name => features.includes(name))
    : [...MEDIA_FEATURES];

  let fingerprint = 'unknown';
  try {
    fingerprint = await fingerprintFile(inputPath);
  } catch {
    fingerprint = 'unknown';
  }
  const resolvedAssetId = typeof assetId === 'string' && assetId
    ? assetId.slice(0, 128)
    : `asset_${fingerprint.slice(0, 16)}`;

  const clip = await probe(inputPath, { run }).catch(() => ({ duration: null, hasAudio: false }));
  if (!clip.duration) {
    const failedFeatures = {};
    // Vision features are skipped even when the file cannot be probed: the
    // server was never going to measure them. A file that cannot be probed
    // is still a failed index, so at least one ffmpeg signal records why.
    const measurable = requested.filter(name => !VISION_FEATURES.includes(name));
    for (const name of (measurable.length ? measurable : ['scenes'])) {
      failedFeatures[name] = { status: 'failed', detail: 'media could not be probed' };
    }
    applyServerVisionSkips(failedFeatures);
    return buildMediaIndex({
      assetId: resolvedAssetId,
      fingerprint,
      durationSeconds: null,
      hasAudio: false,
      range: null,
      status: 'failed',
      features: failedFeatures,
    });
  }

  const duration = clip.duration;
  let windowStart = 0;
  let windowEnd = duration;
  if (range && Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start) {
    windowStart = Math.min(Math.max(0, range.start), duration);
    windowEnd = Math.min(Math.max(windowStart, range.end), duration);
  }
  let truncated = false;
  if (windowEnd - windowStart > maxDurationSeconds) {
    windowEnd = windowStart + maxDurationSeconds;
    truncated = true;
  }
  const windowLength = windowEnd - windowStart;
  const seekArgs = windowStart > 0 || truncated || windowEnd < duration
    ? ['-ss', String(round3(windowStart)), '-t', String(round3(windowLength))]
    : [];

  const featureResults = {};
  let shots = [];
  let silences = [];
  let loudness = null;
  let blackSegments = [];
  let transcript = [];

  if (requested.includes('scenes')) {
    try {
      const result = await runPass(run, sceneDetectArgs(inputPath, seekArgs), timeoutMs);
      const cuts = parseSceneDetectLog(result.stderr);
      shots = shotsFromSceneCuts(cuts, windowStart, windowEnd);
      featureResults.scenes = { status: 'complete' };
    } catch (error) {
      featureResults.scenes = featureFailure(error);
    }
  }

  if (requested.includes('silence')) {
    if (!clip.hasAudio) {
      featureResults.silence = { status: 'skipped', detail: 'no audio track' };
    } else {
      try {
        const result = await runPass(run, silenceDetectArgs(inputPath, seekArgs), timeoutMs);
        const parsed = parseSilenceDetectLog(result.stderr);
        silences = parsed.ranges.map(r => ({
          start: round3(windowStart + r.start),
          end: round3(windowStart + r.end),
          confidence: 1,
          provenance: 'ffmpeg-silencedetect',
        }));
        if (parsed.openStart != null) {
          silences.push({
            start: round3(windowStart + parsed.openStart),
            end: round3(windowEnd),
            confidence: 1,
            provenance: 'ffmpeg-silencedetect',
          });
        }
        silences = silences.filter(s => s.end > s.start).sort((a, b) => a.start - b.start);
        featureResults.silence = { status: 'complete' };
      } catch (error) {
        featureResults.silence = featureFailure(error);
      }
    }
  }

  if (requested.includes('loudness')) {
    if (!clip.hasAudio) {
      featureResults.loudness = { status: 'skipped', detail: 'no audio track' };
    } else {
      try {
        const result = await runPass(run, loudnormArgs(inputPath, seekArgs), timeoutMs);
        loudness = parseLoudnormJson(result.stderr);
        featureResults.loudness = loudness
          ? { status: 'complete' }
          : { status: 'failed', detail: 'loudness pass produced no measurements' };
      } catch (error) {
        featureResults.loudness = featureFailure(error);
      }
    }
  }

  if (requested.includes('black')) {
    try {
      const result = await runPass(run, blackDetectArgs(inputPath, seekArgs), timeoutMs);
      const parsed = parseBlackDetectLog(result.stderr);
      blackSegments = parsed.ranges.map(r => ({
        start: round3(windowStart + r.start),
        end: round3(windowStart + r.end),
        confidence: 1,
        provenance: 'ffmpeg-blackdetect',
      }));
      if (parsed.openStart != null) {
        blackSegments.push({
          start: round3(windowStart + parsed.openStart),
          end: round3(windowEnd),
          confidence: 1,
          provenance: 'ffmpeg-blackdetect',
        });
      }
      blackSegments = blackSegments.filter(s => s.end > s.start).sort((a, b) => a.start - b.start);
      featureResults.black = { status: 'complete' };
    } catch (error) {
      featureResults.black = featureFailure(error);
    }
  }

  if (requested.includes('transcript')) {
    if (Array.isArray(transcriptSegments) && transcriptSegments.length) {
      transcript = normalizeTranscriptSegments(transcriptSegments, windowStart, windowEnd, TRANSCRIPT_PROVENANCE_SUPPLIED);
      featureResults.transcript = {
        status: 'complete',
        detail: 'segments supplied by the caller (caption cache)',
        provenance: TRANSCRIPT_PROVENANCE_SUPPLIED,
      };
    } else if (!clip.hasAudio) {
      featureResults.transcript = { status: 'skipped', detail: 'no audio track' };
    } else if (transcribe === null || transcribe === false) {
      featureResults.transcript = {
        status: 'skipped',
        detail: 'no transcript supplied and transcription was not requested',
      };
    } else {
      const runTranscribe = typeof transcribe === 'function'
        ? transcribe
        : (p, opts) => defaultTranscribe(p, { ...opts, timeoutMs });
      try {
        const segments = await runTranscribe(inputPath, { windowStart, windowEnd });
        transcript = normalizeTranscriptSegments(segments, windowStart, windowEnd, TRANSCRIPT_PROVENANCE_ASR);
        featureResults.transcript = {
          status: 'complete',
          detail: 'transcribed on the server (ASR)',
          provenance: TRANSCRIPT_PROVENANCE_ASR,
        };
      } catch (error) {
        if (error?.code === 'transcription_not_configured') {
          featureResults.transcript = {
            status: 'skipped',
            detail: 'no transcript supplied and transcription is not configured',
          };
        } else {
          featureResults.transcript = featureFailure(error);
        }
      }
    }
  }

  applyServerVisionSkips(featureResults);

  const produced = requested.some(name => {
    const status = featureResults[name]?.status;
    return status === 'complete';
  });
  const anyFailed = requested.some(name => featureResults[name]?.status === 'failed');
  const status = !produced && anyFailed ? 'failed' : anyFailed || truncated ? 'partial' : 'complete';

  return buildMediaIndex({
    assetId: resolvedAssetId,
    fingerprint,
    durationSeconds: duration,
    hasAudio: clip.hasAudio,
    range: windowStart > 0 || windowEnd < duration ? { start: windowStart, end: windowEnd } : null,
    status,
    features: featureResults,
    shots,
    silences,
    loudness,
    blackSegments,
    transcript,
    truncated,
  });
}
