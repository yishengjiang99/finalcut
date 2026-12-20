// ffmpeg/ffprobe measurements for the artifact-graded task eval.
// Numbers only: duration, silence, black, cuts, frame color. No model calls.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
];

export function findFont() {
  const fromEnv = process.env.EVAL_FONT;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  return FONT_CANDIDATES.find(path => existsSync(path)) || null;
}

function run(bin, args, { timeoutMs = 120_000, maxBuffer = 32 * 1024 * 1024, encoding = 'utf8' } = {}) {
  return execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer, encoding });
}

export async function ffmpeg(args, opts) {
  try {
    return await run('ffmpeg', ['-hide_banner', '-nostdin', ...args], opts);
  } catch (error) {
    const stderr = String(error?.stderr || '').slice(-800);
    const wrapped = new Error(stderr || error?.message || 'ffmpeg failed');
    wrapped.stderr = stderr;
    throw wrapped;
  }
}

export async function ffprobe(file) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file,
  ]);
  const parsed = JSON.parse(stdout);
  const video = (parsed.streams || []).find(stream => stream.codec_type === 'video');
  const audio = (parsed.streams || []).find(stream => stream.codec_type === 'audio');
  const duration = Number(parsed.format?.duration ?? video?.duration ?? audio?.duration);
  return {
    duration: Number.isFinite(duration) ? duration : null,
    width: video ? Number(video.width) : null,
    height: video ? Number(video.height) : null,
    hasAudio: Boolean(audio),
    fps: video?.r_frame_rate || null,
  };
}

function pairLog(text, kind) {
  const ranges = [];
  let open = null;
  const re = new RegExp(`${kind}_(start|end):\\s*([0-9]+(?:\\.[0-9]+)?)`, 'g');
  let match;
  while ((match = re.exec(String(text || '')))) {
    const time = Number(match[2]);
    if (!Number.isFinite(time)) continue;
    if (match[1] === 'start') {
      if (open != null) ranges.push({ start: open, end: time });
      open = time;
    } else if (open != null) {
      ranges.push({ start: open, end: time });
      open = null;
    }
  }
  return ranges.filter(range => range.end > range.start);
}

/** Silences at least `minSec` long. noiseDb is the silencedetect noise floor. */
export async function detectSilence(file, { noiseDb = -35, minSec = 2 } = {}) {
  const { stderr } = await ffmpeg([
    '-i', file, '-af', `silencedetect=noise=${noiseDb}dB:d=${minSec}`, '-vn', '-f', 'null', '-',
  ], { encoding: 'utf8' });
  return pairLog(stderr, 'silence');
}

/** Black segments at least `minSec` long. pic_th 0.98 ignores dark-but-not-black pictures. */
export async function detectBlack(file, { minSec = 1 } = {}) {
  const { stderr } = await ffmpeg([
    '-i', file, '-vf', `blackdetect=d=${minSec}:pix_th=0.10:pic_th=0.98`, '-an', '-f', 'null', '-',
  ], { encoding: 'utf8' });
  return pairLog(stderr, 'black');
}

/** Scene-cut times (seconds) from ffmpeg scdet. */
export async function detectScenes(file, { threshold = 10 } = {}) {
  const { stderr } = await ffmpeg([
    '-i', file, '-vf', `scdet=threshold=${threshold}`, '-an', '-f', 'null', '-',
  ], { encoding: 'utf8' });
  const cuts = [];
  const re = /lavfi\.scd\.time:\s*([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  while ((match = re.exec(stderr))) {
    const time = Number(match[1]);
    if (Number.isFinite(time)) cuts.push(time);
  }
  return cuts;
}

/** Whole-file mono s16le PCM. One decode, then windows are sliced in memory. */
export async function decodeMono(file, sampleRate = 8000) {
  const { stdout } = await ffmpeg([
    '-i', file, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-',
  ], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  return { pcm: stdout, sampleRate };
}

export function audioSignature(pcm, sampleRate, start, end) {
  const from = Math.max(0, Math.floor(start * sampleRate));
  const to = Math.min(pcm.length / 2, Math.floor(end * sampleRate));
  let crossings = 0;
  let prev = 0;
  let sumSq = 0;
  let n = 0;
  for (let i = from; i < to; i += 1) {
    const sample = pcm.readInt16LE(i * 2);
    if (n > 0 && ((prev >= 0 && sample < 0) || (prev < 0 && sample >= 0))) crossings += 1;
    prev = sample;
    sumSq += sample * sample;
    n += 1;
  }
  return {
    rms: Math.sqrt(sumSq / Math.max(1, n)) / 32768,
    zcr: crossings / Math.max(1, n),
    samples: n,
    start,
    end,
  };
}

/**
 * Bar for "the original audio is gone": the largest absolute Pearson
 * correlation between the output window and the source window (searched over
 * small lags) must stay below this. Measured 2026-12-19 on the clip3 fixture
 * through the executor's own mux: a genuinely replaced window (330 Hz stand-in
 * bed, original_volume 0) scored 0.000; the unmodified source scored 1.000
 * (raw copy and AAC re-encode alike); the same bed mixed UNDER the untouched
 * original scored 0.944 absolute. 0.4 sits far from both sides.
 */
export const AUDIO_REPLACED_MAX_CORR = 0.4;

const CORR_QUIET_RMS = 0.002;

function windowSamples(pcm, sampleRate, start, end) {
  const from = Math.max(0, Math.floor(start * sampleRate));
  const to = Math.min(pcm.length / 2, Math.floor(end * sampleRate));
  const out = new Float64Array(Math.max(0, to - from));
  for (let i = 0; i < out.length; i += 1) out[i] = pcm.readInt16LE((from + i) * 2);
  return out;
}

function rmsOfSamples(samples) {
  if (!samples.length) return 0;
  let sumSq = 0;
  for (const s of samples) sumSq += s * s;
  return Math.sqrt(sumSq / samples.length) / 32768;
}

/**
 * Pearson correlation between an output window and a source window, both from
 * decodeMono results ({ pcm, sampleRate }); the two decodes must share a
 * sample rate. The reported corr is the largest ABSOLUTE correlation over
 * lags within ±maxLagSec — the strictest reading: if the output matches the
 * source at any nearby alignment, it is the source. corr is null when either
 * window is near-silent (correlation undefined); callers decide from the
 * returned rms values. Windows of different lengths compare over the shorter.
 */
export function audioCorrelation(outDec, srcDec, outWin, srcWin, { maxLagSec = 0.25 } = {}) {
  if (outDec.sampleRate !== srcDec.sampleRate) {
    throw new Error(`audioCorrelation: sample rates differ (${outDec.sampleRate} vs ${srcDec.sampleRate})`);
  }
  const sampleRate = outDec.sampleRate;
  const outSamples = windowSamples(outDec.pcm, sampleRate, outWin[0], outWin[1]);
  const srcSamples = windowSamples(srcDec.pcm, sampleRate, srcWin[0], srcWin[1]);
  const outRms = rmsOfSamples(outSamples);
  const srcRms = rmsOfSamples(srcSamples);
  const n = Math.min(outSamples.length, srcSamples.length);
  const base = { outRms, srcRms, samples: n, lagSec: 0 };
  const outQuiet = outRms < CORR_QUIET_RMS;
  const srcQuiet = srcRms < CORR_QUIET_RMS;
  if (outQuiet || srcQuiet || n < 80) {
    const reason = n < 80 ? 'short' : outQuiet && srcQuiet ? 'both-silent' : outQuiet ? 'out-silent' : 'src-silent';
    return { ...base, corr: null, reason };
  }
  // The source is read with ±maxLagSec of padding around its window so a mux
  // offset in either direction still finds its alignment inside the read.
  const padFrom = Math.max(0, Math.floor((srcWin[0] - maxLagSec) * sampleRate));
  const nominal = Math.floor(srcWin[0] * sampleRate) - padFrom;
  const srcPad = windowSamples(srcDec.pcm, sampleRate, srcWin[0] - maxLagSec, srcWin[1] + maxLagSec);
  const out = outSamples.subarray(0, n);
  // Prefix sums over the padded source make each lag's mean/variance O(1).
  const prefix = new Float64Array(srcPad.length + 1);
  const prefixSq = new Float64Array(srcPad.length + 1);
  for (let i = 0; i < srcPad.length; i += 1) {
    prefix[i + 1] = prefix[i] + srcPad[i];
    prefixSq[i + 1] = prefixSq[i] + srcPad[i] * srcPad[i];
  }
  let sumOut = 0;
  let sumOutSq = 0;
  for (let i = 0; i < n; i += 1) { sumOut += out[i]; sumOutSq += out[i] * out[i]; }
  const varOut = n * sumOutSq - sumOut * sumOut;
  if (varOut <= 0) return { ...base, corr: null, reason: 'flat' };
  const maxLag = Math.floor(maxLagSec * sampleRate);
  const lo = Math.max(0, nominal - maxLag);
  const hi = Math.min(srcPad.length - n, nominal + maxLag);
  let best = null;
  for (let start = lo; start <= hi; start += 1) {
    const sumSrc = prefix[start + n] - prefix[start];
    const sumSrcSq = prefixSq[start + n] - prefixSq[start];
    const varSrc = n * sumSrcSq - sumSrc * sumSrc;
    if (varSrc <= 0) continue;
    let cross = 0;
    for (let i = 0; i < n; i += 1) cross += out[i] * srcPad[start + i];
    const corr = (n * cross - sumOut * sumSrc) / Math.sqrt(varOut * varSrc);
    if (best == null || Math.abs(corr) > Math.abs(best.corr)) {
      best = { corr, lagSec: (start - nominal) / sampleRate };
    }
  }
  if (!best) return { ...base, corr: null, reason: 'flat' };
  return { ...base, corr: best.corr, lagSec: best.lagSec };
}

/** Same tone: zero-crossing rate close and neither side is silence while the other is not. */
export function signaturesMatch(a, b, { zcrTol = 0.05 } = {}) {
  if (!a || !b || a.samples < 80 || b.samples < 80) return false;
  if (Math.abs(a.zcr - b.zcr) > zcrTol) return false;
  const quiet = (sig) => sig.rms < 0.02;
  if (quiet(a) !== quiet(b)) return false;
  if (!quiet(a) && !quiet(b)) {
    const ratio = Math.min(a.rms, b.rms) / Math.max(a.rms, b.rms, 1e-6);
    if (ratio < 0.35) return false;
  }
  return true;
}

export function clusterTimes(times, windowSec = 1) {
  const sorted = [...times].filter(t => Number.isFinite(t)).sort((a, b) => a - b);
  const groups = [];
  for (const time of sorted) {
    const last = groups[groups.length - 1];
    if (!last || time - last[last.length - 1] > windowSec) groups.push([time]);
    else last.push(time);
  }
  return groups.map(group => group.reduce((sum, t) => sum + t, 0) / group.length);
}

/** Audio discontinuities: zero-crossing jumps and silence edges, in 0.25s windows. */
export function audioCutTimes(pcm, sampleRate, duration) {
  const win = 0.25;
  const sigs = [];
  for (let t = 0; t + win <= duration + 1e-3; t += win) {
    sigs.push(audioSignature(pcm, sampleRate, t, Math.min(duration, t + win)));
  }
  const cuts = [];
  for (let i = 1; i < sigs.length; i += 1) {
    const prev = sigs[i - 1];
    const next = sigs[i];
    const zcrJump = Math.abs(prev.zcr - next.zcr) > 0.05;
    const silenceEdge = (prev.rms < 0.02 && next.rms > 0.08) || (next.rms < 0.02 && prev.rms > 0.08);
    if (zcrJump || silenceEdge) cuts.push((prev.start + next.end) / 2);
  }
  return cuts;
}

export async function readFrame(file, timeSec) {
  const info = await ffprobe(file);
  if (!info.width || !info.height) throw new Error(`no video stream in ${file}`);
  const { stdout } = await ffmpeg([
    '-ss', String(Math.max(0, timeSec)), '-i', file, '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { encoding: 'buffer', maxBuffer: info.width * info.height * 3 + 1024 });
  const need = info.width * info.height * 3;
  if (stdout.length < need) throw new Error(`short frame (${stdout.length} < ${need})`);
  return { width: info.width, height: info.height, rgb: stdout.subarray(0, need) };
}

export function meanRgb(frame, region) {
  const { width, height, rgb } = frame;
  const x0 = Math.max(0, Math.floor(region?.x ?? 0));
  const y0 = Math.max(0, Math.floor(region?.y ?? 0));
  const x1 = Math.min(width, region?.w != null ? x0 + Math.floor(region.w) : width);
  const y1 = Math.min(height, region?.h != null ? y0 + Math.floor(region.h) : height);
  let r = 0;
  let g = 0;
  let b = 0;
  let sat = 0;
  let n = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 3;
      const R = rgb[i];
      const G = rgb[i + 1];
      const B = rgb[i + 2];
      r += R;
      g += G;
      b += B;
      const max = Math.max(R, G, B);
      const min = Math.min(R, G, B);
      sat += max === 0 ? 0 : (max - min) / max;
      n += 1;
    }
  }
  if (!n) return { r: 0, g: 0, b: 0, saturation: 0, n: 0 };
  return { r: r / n, g: g / n, b: b / n, saturation: sat / n, n };
}

export function luminanceMask(frame, bbox, threshold = 150) {
  const { width, rgb } = frame;
  const x0 = Math.max(0, Math.floor(bbox.x));
  const y0 = Math.max(0, Math.floor(bbox.y));
  const x1 = Math.min(frame.width, x0 + Math.floor(bbox.w));
  const y1 = Math.min(frame.height, y0 + Math.floor(bbox.h));
  const mask = [];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 3;
      const L = 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
      mask.push(L >= threshold ? 1 : 0);
    }
  }
  return mask;
}

export function maskIou(a, b) {
  const n = Math.min(a.length, b.length);
  let inter = 0;
  let union = 0;
  for (let i = 0; i < n; i += 1) {
    if (a[i] || b[i]) union += 1;
    if (a[i] && b[i]) inter += 1;
  }
  if (!union) return 0;
  return inter / union;
}

export function round1(n) {
  return Math.round(n * 10) / 10;
}

export function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/** Keep [0, start] and [end, duration] and concatenate them. The false-success bug keeps only one side. */
export async function joinWithoutRange(input, output, start, end) {
  const info = await ffprobe(input);
  const dur = info.duration;
  if (!(dur > 0) || !(end > start) || start < 0 || end > dur + 0.05) {
    throw new Error(`joinWithoutRange: bad range ${start}-${end} for duration ${dur}`);
  }
  const graph = [
    `[0:v]trim=start=0:end=${start},setpts=PTS-STARTPTS[v0]`,
    `[0:a]atrim=start=0:end=${start},asetpts=PTS-STARTPTS[a0]`,
    `[0:v]trim=start=${end},setpts=PTS-STARTPTS[v1]`,
    `[0:a]atrim=start=${end},asetpts=PTS-STARTPTS[a1]`,
    '[v0][a0][v1][a1]concat=n=2:v=1:a=1[outv][outa]',
  ].join(';');
  await ffmpeg([
    '-y', '-i', input, '-filter_complex', graph, '-map', '[outv]', '-map', '[outa]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
    output,
  ]);
}

export async function renderFilters(sourcePath, outputPath, videoFilters) {
  if (!videoFilters.length) {
    const { copyFile } = await import('node:fs/promises');
    await copyFile(sourcePath, outputPath);
    return;
  }
  await ffmpeg([
    '-y', '-i', sourcePath, '-vf', videoFilters.join(','),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'copy',
    outputPath,
  ]);
}

export function escapeDrawtext(text) {
  const optionLevel = String(text).replace(/\r/g, '').replace(/[\\':]/g, '\\$&');
  return optionLevel.replace(/[\\'[\],;]/g, '\\$&');
}

export function drawtextFilter(overlay, fontFile) {
  const font = String(fontFile).replace(/\\/g, '\\\\').replace(/:/g, '\\:');
  const text = escapeDrawtext(overlay.text);
  const color = String(overlay.color || 'white').replace(/[^#A-Za-z0-9]/g, '') || 'white';
  return `drawtext=fontfile=${font}:expansion=none:text=${text}:x=${overlay.x}:y=${overlay.y}:fontsize=${overlay.fontsize}:fontcolor=${color}`;
}
