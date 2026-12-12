// Run stabilize_video and remove_silences on the server FFmpeg binary.
// Called from processVideoToFile so the jobs API (the iOS cloud path) picks them up.
// Other operations are untouched.
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { FFMPEG_BIN, runProcess } from '../../server/ffmpeg/ffmpeg-executor.js';
import {
  silenceCutOptions,
  parseSilenceDetectLog,
  silenceRangesToKeepRanges,
  keepRangesAreWholeClip,
  buildSilenceCutGraph,
  silenceDetectFilter,
} from './silenceCut.js';
import {
  stabilizeOptions,
  parseFilterNames,
  chooseStabilizeMethod,
  vidstabDetectFilter,
  vidstabTransformFilter,
  deshakeFilter,
} from './stabilize.js';
import { MEDIA_TYPE_VIDEO } from './mediaType.js';

const FFPROBE_BIN = process.env.FFPROBE_PATH || 'ffprobe';
const MP4 = { outputExt: 'mp4', contentType: 'video/mp4', mediaType: MEDIA_TYPE_VIDEO };

let filterNamesPromise = null;

async function ffmpeg(args, run = runProcess, timeoutMs = 10 * 60 * 1000) {
  const result = await run(FFMPEG_BIN, ['-hide_banner', '-nostdin', '-y', ...args], { timeoutMs });
  if (result.timedOut) {
    const error = new Error('ffmpeg timed out');
    error.code = 'filter_graph_timeout';
    throw error;
  }
  if (result.code !== 0) {
    const tail = result.stderr.split('\n').map(line => line.trim()).filter(Boolean).slice(-6).join(' ');
    const error = new Error(tail || 'ffmpeg failed');
    error.code = 'ffmpeg_failed';
    throw error;
  }
  return result;
}

/** Duration and whether an audio stream exists. Probe failure is "unknown", not a crash. */
export async function probeClip(inputPath, { run = runProcess, bin = FFPROBE_BIN } = {}) {
  const result = await run(bin, [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type',
    '-of', 'json',
    inputPath,
  ]);
  if (result.code !== 0) return { duration: null, hasAudio: false };
  try {
    const parsed = JSON.parse(result.stdout);
    const duration = Number(parsed?.format?.duration);
    const hasAudio = Array.isArray(parsed?.streams) && parsed.streams.some(stream => stream.codec_type === 'audio');
    return { duration: Number.isFinite(duration) && duration > 0 ? duration : null, hasAudio };
  } catch {
    return { duration: null, hasAudio: false };
  }
}

export function loadStabilizeFilters({ run = runProcess, bin = FFMPEG_BIN } = {}) {
  if (!filterNamesPromise) {
    filterNamesPromise = run(bin, ['-hide_banner', '-filters']).then(result => (
      result.code === 0 ? parseFilterNames(result.stdout) : []
    ));
  }
  return filterNamesPromise;
}

/** Test hook. */
export function resetStabilizeFilterCache() {
  filterNamesPromise = null;
}

const ENCODE = ['-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-f', 'mp4'];
const AAC = ['-c:a', 'aac', '-b:a', '160k'];

/**
 * Re-encode the picture and keep the audio. Copy the audio when the codec can
 * live in mp4. PCM in a .mov cannot, so a failed copy is retried as AAC.
 * The video filter runs again on that retry.
 */
async function encodeStabilized(inputPath, videoFilter, hasAudio, outputPath, run, timeoutMs) {
  const base = ['-i', inputPath, '-vf', videoFilter];
  if (!hasAudio) {
    await ffmpeg([...base, '-an', ...ENCODE, outputPath], run, timeoutMs);
    return;
  }
  try {
    await ffmpeg([...base, '-c:a', 'copy', ...ENCODE, outputPath], run, timeoutMs);
  } catch (error) {
    if (error?.code === 'filter_graph_timeout') throw error;
    await ffmpeg([...base, ...AAC, ...ENCODE, outputPath], run, timeoutMs);
  }
}

/**
 * Stabilize. Two-pass vidstab when the binary has it, otherwise deshake.
 * The picture is re-encoded. Audio is copied, or encoded to AAC when copy cannot.
 */
export async function stabilizeToFile({ inputPath, outputPath, args, run, probe = probeClip, timeoutMs = 10 * 60 * 1000 } = {}) {
  const options = stabilizeOptions(args);
  const filters = await loadStabilizeFilters({ run });
  const choice = chooseStabilizeMethod(filters);
  const clip = await probe(inputPath, { run });
  if (choice.method === 'vidstab') {
    const trf = path.join(os.tmpdir(), `fc-stab-${randomUUID()}.trf`);
    try {
      await ffmpeg(['-i', inputPath, '-vf', vidstabDetectFilter(trf, options), '-an', '-f', 'null', '-'], run, timeoutMs);
      await encodeStabilized(inputPath, vidstabTransformFilter(trf), clip.hasAudio, outputPath, run, timeoutMs);
    } finally {
      fs.unlink(trf).catch(() => {});
    }
  } else {
    await encodeStabilized(inputPath, deshakeFilter(options), clip.hasAudio, outputPath, run, timeoutMs);
  }
  return { ...MP4, method: choice.method };
}

async function remux(inputPath, outputPath, run, timeoutMs) {
  await ffmpeg(['-i', inputPath, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', outputPath], run, timeoutMs);
}

/**
 * Cut quiet gaps. No audio track: remux the file unchanged (not an error).
 * No gap long enough to cut: remux unchanged. Otherwise one filter graph
 * trims video and audio to the same keep ranges and concatenates them.
 */
export async function removeSilencesToFile({ inputPath, outputPath, args, run, probe = probeClip, timeoutMs = 10 * 60 * 1000 } = {}) {
  const options = silenceCutOptions(args);
  const clip = await probe(inputPath, { run });
  if (!clip.hasAudio || !clip.duration) {
    await remux(inputPath, outputPath, run, timeoutMs);
    return { ...MP4, removed: false, reason: clip.hasAudio ? 'unknown_duration' : 'no_audio' };
  }
  const detected = await ffmpeg([
    '-i', inputPath,
    '-af', silenceDetectFilter(options),
    '-vn', '-f', 'null', '-',
  ], run, timeoutMs);
  const parsed = parseSilenceDetectLog(detected.stderr);
  const silences = parsed.ranges.slice();
  if (parsed.openStart != null) silences.push({ start: parsed.openStart, end: clip.duration });
  const keep = silenceRangesToKeepRanges(silences, clip.duration, options);
  if (keepRangesAreWholeClip(keep, clip.duration)) {
    await remux(inputPath, outputPath, run, timeoutMs);
    return { ...MP4, removed: false, reason: 'no_gaps' };
  }
  const graph = buildSilenceCutGraph(keep, { hasAudio: true });
  await ffmpeg([
    '-i', inputPath,
    '-filter_complex', graph,
    '-map', '[outv]', '-map', '[outa]',
    '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k',
    '-movflags', '+faststart', '-f', 'mp4',
    outputPath,
  ], run, timeoutMs);
  return { ...MP4, removed: true, segments: keep.length };
}
