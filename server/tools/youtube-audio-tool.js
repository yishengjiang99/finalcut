// YouTube audio fetch: extracts a YouTube video's audio track on the server so the
// FinalCap app can use it as a video soundtrack (the app downloads the AAC file and
// mixes it on device — see docs/api/YOUTUBE_SOUNDTRACK.md).
//
// Pipeline shape (from the pre-AI grepawk /listen route: extractor → ffmpeg → HTTP
// response, streamed, no temp files): yt-dlp resolves the video's metadata and the
// chosen format's signed stream URL; the server FFmpeg reads that URL itself and
// streams a fragmented MP4 (AAC) straight into the response. Nothing — neither the
// source nor the converted audio — is staged on disk, and there is no on-disk cache:
// every fetch streams fresh.
//
// Two measured reasons the shape is exactly this:
// - The source cannot be piped through stdin: YouTube's audio MP4 is DASH-structured
//   (sidx + moof/mdat segments), and ffmpeg's mov demuxer silently corrupts it from a
//   non-seekable pipe (decode errors on ~100% of frames). The signed URL is bound to
//   this server's IP anyway, so ffmpeg reading it over HTTP — seekable via range
//   requests — is both correct and still extractor→ffmpeg→response.
// - Fragmented MP4 to a pipe needs small fragments: with one giant fragment the mov
//   muxer patches the moof size only on seekable outputs and the streamed file's box
//   sizes lie (same corruption). -frag_duration forces per-fragment moof+mdat pairs
//   whose sizes are known before they are written.
//
// Errors stay truthful: the metadata step classifies dead/private videos (404) and
// sign-in refusals (502) before any byte is streamed, and the response headers are
// committed only once ffmpeg has produced its first real audio byte — a failure
// before that point still answers with the proper JSON error. A failure after the
// headers are out destroys the response, so a truncated stream can never arrive
// disguised as a complete file.
import express from 'express';
import { PassThrough } from 'stream';
import { videoProcessLimiter, requireAuthenticatedUser, requireInferenceAccess } from '../../src/server/middleware.js';
import { runProcess, spawnProcess, FFMPEG_BIN } from '../ffmpeg/ffmpeg-executor.js';

/** yt-dlp binary: YT_DLP_PATH wins when set (mirrors FFMPEG_PATH), else `yt-dlp` on PATH. */
export const YT_DLP_BIN = process.env.YT_DLP_PATH || 'yt-dlp';

/** Pinned yt-dlp release the server runs (docs/api/YOUTUBE_SOUNDTRACK.md has install/update steps). */
export const YT_DLP_PINNED_VERSION = '2026.10.21';

/** Longest YouTube source accepted: 10 minutes of audio is plenty for a soundtrack. */
export const YOUTUBE_AUDIO_MAX_SECONDS = 10 * 60;

/** ffmpeg must produce its first audio byte within this window, or the fetch fails. */
const FIRST_BYTE_TIMEOUT_MS = 30_000;

/** Whole-stream ceiling (a 10-minute transcode is far quicker than this). */
const STREAM_TIMEOUT_MS = 300_000;

/** Fragmented-MP4 fragment length (µs): small fragments keep streamed box sizes honest. */
const FRAG_DURATION_US = 5_000_000;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export class YouTubeAudioError extends Error {
  constructor(code, status, message, extra = undefined) {
    super(message);
    this.name = 'YouTubeAudioError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

const unavailable = () => new YouTubeAudioError(
  'youtube_audio_unavailable', 503, 'YouTube audio is not available on the server right now'
);
const fetchFailed = (message = 'Could not fetch that YouTube audio') =>
  new YouTubeAudioError('youtube_fetch_failed', 502, message);

/**
 * Extract the 11-char video id from a pasted YouTube link (watch / youtu.be / shorts /
 * live / embed / music.youtube.com) or a bare id. Returns null for anything else —
 * including other hosts and playlist-only links.
 */
export function parseYouTubeVideoId(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (VIDEO_ID_RE.test(s)) return s;
  let u;
  try { u = new URL(s); } catch {
    try { u = new URL(`https://${s}`); } catch { return null; }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
  const asId = (v) => (typeof v === 'string' && VIDEO_ID_RE.test(v) ? v : null);
  if (host === 'youtu.be') return asId(u.pathname.slice(1).split('/')[0]);
  if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') return asId(u.searchParams.get('v'));
    const m = /^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{11})/.exec(u.pathname);
    if (m) return m[1];
  }
  return null;
}

/** Validate the JSON body of POST /api/youtube-audio/fetch. Throws YouTubeAudioError. */
export function parseFetchRequest(body) {
  const url = body?.url;
  if (typeof url !== 'string' || !url.trim()) {
    throw new YouTubeAudioError('invalid_youtube_url', 400, 'A YouTube link is required');
  }
  const videoId = parseYouTubeVideoId(url);
  if (!videoId) {
    throw new YouTubeAudioError('invalid_youtube_url', 400, 'That does not look like a YouTube video link');
  }
  return { url: url.trim(), videoId };
}

/** `Duration: 00:03:25.12` in ffmpeg's stderr → seconds (first match). */
export function parseFfmpegDuration(stderr) {
  const m = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(String(stderr || ''));
  if (!m) return null;
  const total = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

function classifyYtDlpFailure(res) {
  if (res.spawnError) return unavailable();
  if (res.timedOut) return fetchFailed('Reading that YouTube video timed out');
  const text = `${res.stderr || ''}\n${res.stdout || ''}`;
  // yt-dlp's real phrasings: "This video is unavailable", "Video unavailable",
  // "This video is private", "Private video", "... has been removed ...".
  // (The bare "video unavailable" alternative alone misses the common
  // "This video is unavailable" sentence, which used to fall through to the
  // generic 502 and read like a server failure.)
  if (/video (?:is )?unavailable|(?:this )?video is private|private video|has been removed|no longer available|account associated with this video has been terminated/i.test(text)) {
    return new YouTubeAudioError('youtube_video_unavailable', 404, 'That YouTube video is unavailable');
  }
  // YouTube sometimes refuses anonymous downloads from server IPs outright
  // ("Sign in to confirm you're not a bot", age sign-in). Say so plainly
  // instead of the generic fetch failure.
  if (/sign in to confirm|not a bot|confirm your age|age[- ]restricted|login required/i.test(text)) {
    return fetchFailed('YouTube refused the download from our server (sign-in check) — try a different video');
  }
  return fetchFailed();
}

/**
 * Pick the audio format ffmpeg should read, from the metadata's format list.
 * Preference: audio-only over muxed, direct https over HLS, AAC (mp4a — it can be
 * stream-copied into the MP4 response) over anything else, then highest bitrate.
 * Returns { formatId, url, acodec, copyAudio, userAgent } or null when the
 * metadata carries no usable audio format.
 */
export function planAudioFormat(meta) {
  const formats = Array.isArray(meta?.formats) ? meta.formats : [];
  const usable = formats.filter((f) => f
    && typeof f.url === 'string' && f.url
    && typeof f.format_id === 'string' && f.format_id
    && f.acodec && f.acodec !== 'none');
  if (!usable.length) return null;
  const rank = (f) => [
    f.vcodec && f.vcodec !== 'none' ? 1 : 0,
    /^https/.test(f.protocol || '') ? 0 : 1,
    /^mp4a/i.test(f.acodec) ? 0 : 1,
    -(Number(f.abr) || Number(f.tbr) || 0),
  ];
  const chosen = [...usable].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i += 1) {
      if (ra[i] !== rb[i]) return ra[i] - rb[i];
    }
    return 0;
  })[0];
  return {
    formatId: chosen.format_id,
    url: chosen.url,
    acodec: String(chosen.acodec),
    copyAudio: /^mp4a/i.test(String(chosen.acodec)),
    userAgent: chosen.http_headers?.['User-Agent'] || null,
  };
}

/**
 * Resolve a YouTube link and open its audio as a stream of fragmented-MP4 bytes.
 * Resolves { stream, videoId, title, durationSeconds, abort } only after ffmpeg
 * has produced its first byte — every expected failure (dead video, sign-in
 * refusal, too long, live, broken pipeline) throws a YouTubeAudioError before
 * that point, so callers can still answer with the JSON error contract.
 * `durationSeconds` may be null when neither the metadata nor ffmpeg's banner
 * reports one. `abort()` tears the pipeline down (client disconnect, watchdog).
 * `deps` mirrors the ffmpeg tooling style: { run, spawn, bin, ffmpegBin,
 * firstByteTimeoutMs, streamTimeoutMs, maxSeconds }.
 */
export async function openYouTubeAudioStream({ url } = {}, deps = {}) {
  const run = deps.run ?? runProcess;
  const spawnFn = deps.spawn ?? spawnProcess;
  const bin = deps.bin ?? YT_DLP_BIN;
  const ffmpegBin = deps.ffmpegBin ?? FFMPEG_BIN;
  const firstByteTimeoutMs = deps.firstByteTimeoutMs ?? FIRST_BYTE_TIMEOUT_MS;
  const streamTimeoutMs = deps.streamTimeoutMs ?? STREAM_TIMEOUT_MS;
  const maxSeconds = deps.maxSeconds ?? YOUTUBE_AUDIO_MAX_SECONDS;

  const { videoId } = parseFetchRequest({ url });
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;

  // yt-dlp must exist before doing any real work: a missing binary is a server
  // configuration problem (503), not a bad link.
  const probe = await run(bin, ['--version'], { timeoutMs: 10_000 });
  if (probe.spawnError || probe.code !== 0) throw unavailable();

  // Metadata first: this is where dead/private videos and sign-in refusals are
  // classified — before a single byte is streamed or any header committed.
  const metaRes = await run(bin, [
    '--no-playlist', '--skip-download', '--dump-single-json', '--no-warnings', canonicalUrl,
  ], { timeoutMs: 60_000 });
  if (metaRes.code !== 0) throw classifyYtDlpFailure(metaRes);
  let meta;
  try { meta = JSON.parse(metaRes.stdout); } catch { throw fetchFailed(); }
  if (meta?.is_live) {
    throw new YouTubeAudioError('youtube_live_not_supported', 422, 'Live streams cannot be used as a soundtrack');
  }
  const metaDuration = Number(meta?.duration);
  let durationSeconds = Number.isFinite(metaDuration) && metaDuration > 0 ? metaDuration : null;
  if (durationSeconds !== null && durationSeconds > maxSeconds) {
    throw new YouTubeAudioError('youtube_audio_too_long', 422,
      `That video is longer than ${maxSeconds / 60} minutes`,
      { durationSeconds, maxDurationSeconds: maxSeconds });
  }
  const title = typeof meta?.title === 'string' ? meta.title.trim().slice(0, 300) : '';

  const plan = planAudioFormat(meta);
  if (!plan) throw fetchFailed();

  const ff = spawnFn(ffmpegBin, [
    '-hide_banner', '-nostdin',
    ...(plan.userAgent ? ['-user_agent', plan.userAgent] : []),
    '-i', plan.url,
    '-vn',
    ...(plan.copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']),
    '-f', 'mp4',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    '-frag_duration', String(FRAG_DURATION_US),
    'pipe:1',
  ]);

  const out = new PassThrough();
  // The pipeline destroys `out` with an error on any mid-stream failure, possibly
  // before the consumer has attached its own handler (or after it went away);
  // a permanent no-op listener keeps that from ever surfacing as an unhandled
  // stream 'error'. Consumers' own 'error' handlers still fire.
  out.on('error', () => {});
  let sawByte = false;
  let settled = false;
  let tornDown = false;
  let resolveFirst;
  let rejectFirst;
  const firstByte = new Promise((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });

  const teardown = () => {
    if (tornDown) return;
    tornDown = true;
    ff.kill();
  };
  const abort = (err) => {
    clearTimeout(streamTimer);
    teardown();
    if (!out.destroyed && !out.writableEnded) {
      out.destroy(err || new Error('YouTube audio stream aborted'));
    }
  };

  const firstTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    clearTimeout(streamTimer);
    teardown();
    rejectFirst(fetchFailed('Reading that YouTube video timed out'));
  }, firstByteTimeoutMs);
  const streamTimer = setTimeout(() => {
    abort(new Error('YouTube audio stream timed out'));
  }, streamTimeoutMs);

  // Length watchdog: if the metadata understated the duration, an over-cap
  // stream is aborted mid-flight (the client sees a failed fetch) rather than
  // delivered as a complete over-cap file.
  ff.stderr?.on('data', (chunk) => {
    const matches = String(chunk).matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g);
    for (const m of matches) {
      const t = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      if (t > maxSeconds + 1) abort(new Error('YouTube audio exceeded the maximum length'));
    }
  });
  ff.stdout.on('data', (chunk) => {
    if (tornDown) return;
    if (!sawByte) {
      sawByte = true;
      if (!settled) {
        settled = true;
        clearTimeout(firstTimer);
        resolveFirst();
      }
    }
    if (!out.write(chunk)) ff.stdout.pause();
  });
  out.on('drain', () => { if (!tornDown) ff.stdout.resume(); });
  ff.stdout.on('end', () => {
    clearTimeout(streamTimer);
    if (!out.writableEnded && !out.destroyed) out.end();
  });
  ff.stdout.on('error', (err) => abort(err));
  ff.done.then(({ code, spawnError }) => {
    clearTimeout(streamTimer);
    if (!settled) {
      settled = true;
      clearTimeout(firstTimer);
      teardown();
      if (spawnError) rejectFirst(unavailable());
      else if (code !== 0) rejectFirst(fetchFailed());
      else rejectFirst(fetchFailed('Could not read that audio'));
      return;
    }
    if (code !== 0 && !out.writableEnded && !out.destroyed) {
      abort(new Error(`ffmpeg exited with code ${code}`));
    }
  });

  try {
    await firstByte;
  } catch (e) {
    out.destroy();
    throw e;
  }

  // The banner may name a duration the metadata lacked (URL input is seekable,
  // so ffmpeg prints it before the first output byte).
  if (durationSeconds === null) {
    durationSeconds = parseFfmpegDuration(ff.stderrText());
  }

  return { stream: out, videoId, title, durationSeconds, abort: () => abort() };
}

/**
 * Fetch a YouTube video's audio end to end, draining the stream. Resolves
 * { videoId, title, durationSeconds, bytes, cached: false } — kept for callers
 * that need success/failure rather than bytes (the eval harness). Throws
 * YouTubeAudioError with a stable `code` for every expected failure.
 */
export async function fetchYouTubeAudio({ url } = {}, deps = {}) {
  const opened = await openYouTubeAudioStream({ url }, deps);
  let bytes = 0;
  await new Promise((resolve, reject) => {
    opened.stream.on('data', (chunk) => { bytes += chunk.length; });
    opened.stream.on('end', resolve);
    opened.stream.on('error', reject);
  });
  return {
    videoId: opened.videoId,
    title: opened.title,
    durationSeconds: opened.durationSeconds,
    cached: false,
    bytes,
  };
}

/** Error body for a failed fetch: the codebase shape { error, code, ...extra }. */
export function youtubeAudioErrorBody(err) {
  if (err instanceof YouTubeAudioError) {
    return { status: err.status, body: { error: err.message, code: err.code, ...(err.extra || {}) } };
  }
  return { status: 500, body: { error: 'YouTube audio fetch failed', code: 'youtube_fetch_failed' } };
}

export const youtubeAudioRouter = express.Router();

// JSON in, AAC audio out (streamed). Same access chain as the ffmpeg-cli endpoints:
// rate limit, authenticated user, then inference access (a fetch counts as one
// inference for free-tier installs, like any other server edit step).
youtubeAudioRouter.post('/api/youtube-audio/fetch', express.json({ limit: '10kb' }), videoProcessLimiter, requireAuthenticatedUser, requireInferenceAccess, async (req, res) => {
  try {
    const { url } = parseFetchRequest(req.body || {});
    const audio = await openYouTubeAudioStream({ url });
    res.set('Content-Type', 'audio/mp4');
    if (audio.durationSeconds) res.set('X-Audio-Duration', String(audio.durationSeconds));
    res.set('X-Video-Id', audio.videoId);
    res.set('X-Audio-Title', encodeURIComponent(audio.title || ''));
    res.set('X-Audio-Cached', 'false');
    // If the client goes away mid-stream, stop paying for the extraction.
    res.on('close', () => audio.abort());
    audio.stream.on('error', () => res.destroy());
    audio.stream.pipe(res);
    return undefined;
  } catch (e) {
    const { status, body } = youtubeAudioErrorBody(e);
    if (status >= 500 && !(e instanceof YouTubeAudioError)) console.error('youtube-audio fetch error:', e);
    return res.status(status).json(body);
  }
});
