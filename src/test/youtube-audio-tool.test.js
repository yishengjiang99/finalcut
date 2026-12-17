import { describe, it, expect } from 'vitest';
import { PassThrough } from 'stream';
import {
  parseYouTubeVideoId,
  parseFetchRequest,
  parseFfmpegDuration,
  planAudioFormat,
  openYouTubeAudioStream,
  fetchYouTubeAudio,
  youtubeAudioErrorBody,
  YouTubeAudioError,
  YOUTUBE_AUDIO_MAX_SECONDS,
} from '../../server/tools/youtube-audio-tool.js';

const ID = 'dQw4w9WgXcQ';
const WATCH = `https://www.youtube.com/watch?v=${ID}`;

const FORMAT_140 = {
  format_id: '140', ext: 'm4a', acodec: 'mp4a.40.2', vcodec: 'none', abr: 129.5,
  protocol: 'https', url: 'https://rr.example.test/140', http_headers: { 'User-Agent': 'UA-TEST' },
};
const FORMAT_139 = {
  format_id: '139', ext: 'm4a', acodec: 'mp4a.40.5', vcodec: 'none', abr: 48.8,
  protocol: 'https', url: 'https://rr.example.test/139',
};
const FORMAT_251 = {
  format_id: '251', ext: 'webm', acodec: 'opus', vcodec: 'none', abr: 128.9,
  protocol: 'https', url: 'https://rr.example.test/251',
};
const FORMATS = [FORMAT_251, FORMAT_139, FORMAT_140]; // deliberately unordered

describe('parseYouTubeVideoId', () => {
  it('accepts the link shapes users paste', () => {
    expect(parseYouTubeVideoId(WATCH)).toBe(ID);
    expect(parseYouTubeVideoId(`${WATCH}&t=42s`)).toBe(ID);
    expect(parseYouTubeVideoId(`https://youtu.be/${ID}?si=xyz`)).toBe(ID);
    expect(parseYouTubeVideoId(`https://youtube.com/shorts/${ID}`)).toBe(ID);
    expect(parseYouTubeVideoId(`https://www.youtube.com/live/${ID}`)).toBe(ID);
    expect(parseYouTubeVideoId(`https://music.youtube.com/watch?v=${ID}`)).toBe(ID);
    expect(parseYouTubeVideoId(`youtube.com/watch?v=${ID}`)).toBe(ID);
    expect(parseYouTubeVideoId(ID)).toBe(ID);
  });

  it('rejects non-YouTube and id-less links', () => {
    expect(parseYouTubeVideoId('https://vimeo.com/12345678901')).toBeNull();
    expect(parseYouTubeVideoId('https://www.youtube.com/playlist?list=PL123')).toBeNull();
    expect(parseYouTubeVideoId('https://www.youtube.com/watch?v=short')).toBeNull();
    expect(parseYouTubeVideoId('https://evil-youtube.com/watch?v=' + ID)).toBeNull();
    expect(parseYouTubeVideoId('not a link')).toBeNull();
    expect(parseYouTubeVideoId('')).toBeNull();
    expect(parseYouTubeVideoId(undefined)).toBeNull();
    expect(parseYouTubeVideoId(42)).toBeNull();
  });
});

describe('parseFetchRequest', () => {
  it('requires a YouTube link', () => {
    for (const body of [undefined, {}, { url: '' }, { url: '   ' }, { url: 7 }, { url: 'https://example.com/x' }]) {
      try {
        parseFetchRequest(body);
        expect.unreachable('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(YouTubeAudioError);
        expect(e.code).toBe('invalid_youtube_url');
        expect(e.status).toBe(400);
      }
    }
  });

  it('returns the trimmed url and parsed id', () => {
    expect(parseFetchRequest({ url: ` ${WATCH} ` })).toEqual({ url: WATCH, videoId: ID });
  });
});

describe('parseFfmpegDuration', () => {
  it('parses the ffmpeg banner duration', () => {
    expect(parseFfmpegDuration('  Duration: 00:03:12.50, start: 0.000000, bitrate: 192 kb/s')).toBeCloseTo(192.5);
    expect(parseFfmpegDuration('Duration: 01:00:00.00')).toBe(3600);
    expect(parseFfmpegDuration('no duration here')).toBeNull();
    expect(parseFfmpegDuration('')).toBeNull();
  });
});

describe('planAudioFormat', () => {
  it('prefers the highest-bitrate audio-only AAC format (stream-copy)', () => {
    const plan = planAudioFormat({ formats: FORMATS });
    expect(plan.formatId).toBe('140');
    expect(plan.copyAudio).toBe(true);
    expect(plan.url).toBe('https://rr.example.test/140');
    expect(plan.userAgent).toBe('UA-TEST');
  });

  it('falls back to transcoding when only Opus exists', () => {
    const plan = planAudioFormat({ formats: [FORMAT_251] });
    expect(plan.formatId).toBe('251');
    expect(plan.copyAudio).toBe(false);
  });

  it('prefers audio-only over a muxed format even when the muxed one is AAC', () => {
    const muxed = {
      format_id: '18', ext: 'mp4', acodec: 'mp4a.40.2', vcodec: 'avc1', abr: 96,
      protocol: 'https', url: 'https://rr.example.test/18',
    };
    const plan = planAudioFormat({ formats: [muxed, FORMAT_251] });
    expect(plan.formatId).toBe('251');
  });

  it('returns null when nothing usable exists', () => {
    expect(planAudioFormat({})).toBeNull();
    expect(planAudioFormat({ formats: [] })).toBeNull();
    expect(planAudioFormat({ formats: [{ format_id: 'sb0', acodec: 'none', url: 'https://x' }] })).toBeNull();
    expect(planAudioFormat({ formats: [{ format_id: '140', acodec: 'mp4a.40.2' }] })).toBeNull(); // no url
  });
});

/**
 * Fake buffered runner for the yt-dlp probe + metadata calls. Behavior steered by
 * `opts`: meta (object), metaError (stderr text), missingYtDlp.
 */
function makeRun(opts = {}) {
  const calls = [];
  const run = async (bin, args) => {
    calls.push({ bin, args });
    const ok = (stdout = '', stderr = '') => ({ stdout, stderr, code: 0, timedOut: false, spawnError: null });
    const fail = (stderr = '', code = 1) => ({ stdout: '', stderr, code, timedOut: false, spawnError: null });
    if (args.includes('--version')) {
      if (opts.missingYtDlp) return { stdout: '', stderr: '', code: 1, timedOut: false, spawnError: 'ENOENT' };
      return ok('2026.10.21\n');
    }
    if (args.includes('--dump-single-json')) {
      if (opts.metaError) return fail(opts.metaError);
      const meta = opts.meta ?? { id: ID, title: 'A Song', duration: 192, formats: FORMATS };
      return ok(JSON.stringify(meta));
    }
    throw new Error(`unexpected run: ${bin} ${args.join(' ')}`);
  };
  return { run, calls };
}

/**
 * Fake streaming spawn (the ffmpeg side of the pipeline). `behavior`:
 * chunks (written to stdout on the next tick), code / spawnError (done result),
 * stderrText, endStdout (default true), hang (never emits, never finishes).
 */
function makeSpawn(behavior = {}) {
  const calls = [];
  const spawnFn = (bin, args) => {
    calls.push({ bin, args });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const handle = {
      stdin: new PassThrough(),
      stdout,
      stderr,
      stderrText: () => behavior.stderrText || '',
      done,
      kill: () => { stdout.destroy(); stderr.destroy(); resolveDone({ code: 1, spawnError: null }); },
    };
    if (!behavior.hang) {
      process.nextTick(() => {
        for (const chunk of behavior.chunks || []) stdout.write(chunk);
        if (behavior.endStdout !== false) stdout.end();
        resolveDone({ code: behavior.code ?? 0, spawnError: behavior.spawnError ?? null });
      });
    }
    return handle;
  };
  return { spawn: spawnFn, calls };
}

const deps = (run, spawn, extra = {}) => ({ run, spawn, bin: 'yt-dlp-test', ffmpegBin: 'ffmpeg-test', ...extra });

async function drain(stream) {
  const chunks = [];
  await new Promise((resolve, reject) => {
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return Buffer.concat(chunks);
}

describe('openYouTubeAudioStream', () => {
  it('streams ffmpeg output for the chosen AAC format with stream-copy', async () => {
    const { run } = makeRun();
    const { spawn, calls } = makeSpawn({ chunks: [Buffer.from('frag-1 '), Buffer.from('frag-2')] });
    const opened = await openYouTubeAudioStream({ url: WATCH }, deps(run, spawn));
    expect(opened.videoId).toBe(ID);
    expect(opened.title).toBe('A Song');
    expect(opened.durationSeconds).toBe(192);
    expect(calls.length).toBe(1);
    expect(calls[0].bin).toBe('ffmpeg-test');
    expect(calls[0].args).toContain('https://rr.example.test/140');
    expect(calls[0].args).toContain('-user_agent');
    expect(calls[0].args).toContain('UA-TEST');
    const copyAt = calls[0].args.indexOf('-c:a');
    expect(calls[0].args[copyAt + 1]).toBe('copy');
    expect(calls[0].args).toContain('-frag_duration');
    expect((await drain(opened.stream)).toString()).toBe('frag-1 frag-2');
  });

  it('transcodes to AAC 192k when the only source is Opus', async () => {
    const { run } = makeRun({ meta: { id: ID, title: 'Opus Song', duration: 100, formats: [FORMAT_251] } });
    const { spawn, calls } = makeSpawn({ chunks: [Buffer.from('x')] });
    const opened = await openYouTubeAudioStream({ url: WATCH }, deps(run, spawn));
    const codecAt = calls[0].args.indexOf('-c:a');
    expect(calls[0].args[codecAt + 1]).toBe('aac');
    expect(calls[0].args).toContain('192k');
    await drain(opened.stream);
  });

  it('falls back to the ffmpeg banner duration when metadata has none', async () => {
    const { run } = makeRun({ meta: { id: ID, title: 'No duration', duration: null, formats: FORMATS } });
    const { spawn } = makeSpawn({
      chunks: [Buffer.from('x')],
      stderrText: "Input #0, mov,mp4,m4a: \n  Duration: 00:03:12.50, start: 0.000000",
    });
    const opened = await openYouTubeAudioStream({ url: WATCH }, deps(run, spawn));
    expect(opened.durationSeconds).toBeCloseTo(192.5);
    await drain(opened.stream);
  });

  it('rejects an invalid link before running anything', async () => {
    const { run, calls } = makeRun();
    const { spawn, calls: spawnCalls } = makeSpawn();
    await expect(openYouTubeAudioStream({ url: 'https://example.com/watch?v=' + ID }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'invalid_youtube_url', status: 400 });
    expect(calls).toEqual([]);
    expect(spawnCalls).toEqual([]);
  });

  it('maps a missing yt-dlp binary to 503 youtube_audio_unavailable', async () => {
    const { run, calls } = makeRun({ missingYtDlp: true });
    const { spawn, calls: spawnCalls } = makeSpawn();
    await expect(openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'youtube_audio_unavailable', status: 503 });
    expect(calls.length).toBe(1); // probe only
    expect(spawnCalls).toEqual([]);
  });

  it('maps an unavailable video to 404 youtube_video_unavailable, before spawning', async () => {
    const { run } = makeRun({ metaError: `ERROR: [youtube] ${ID}: Video unavailable` });
    const { spawn, calls: spawnCalls } = makeSpawn();
    await expect(openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'youtube_video_unavailable', status: 404 });
    expect(spawnCalls).toEqual([]);
  });

  it('maps yt-dlp\'s "This video is unavailable" sentence to 404 (production phrasing)', async () => {
    const { run } = makeRun({ metaError: `ERROR: [youtube] ${ID}: This video is unavailable` });
    const { spawn } = makeSpawn();
    await expect(openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'youtube_video_unavailable', status: 404 });
  });

  it('maps a private video to 404 youtube_video_unavailable', async () => {
    const { run } = makeRun({ metaError: `ERROR: [youtube] ${ID}: This video is private` });
    const { spawn } = makeSpawn();
    await expect(openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'youtube_video_unavailable', status: 404 });
  });

  it('names the sign-in check when YouTube refuses server downloads', async () => {
    const { run } = makeRun({ metaError: `ERROR: [youtube] ${ID}: Sign in to confirm you're not a bot. This helps protect our community.` });
    const { spawn, calls: spawnCalls } = makeSpawn();
    const err = await openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)).catch(e => e);
    expect(err).toMatchObject({ code: 'youtube_fetch_failed', status: 502 });
    expect(err.message).toMatch(/sign-in check/);
    expect(spawnCalls).toEqual([]);
  });

  it('maps other yt-dlp failures to 502 youtube_fetch_failed', async () => {
    const { run } = makeRun({ metaError: 'ERROR: Unable to download webpage: HTTP Error 503' });
    const { spawn } = makeSpawn();
    await expect(openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'youtube_fetch_failed', status: 502 });
  });

  it('enforces the 10-minute cap from metadata, before spawning', async () => {
    const { run } = makeRun({ meta: { id: ID, title: 'Long mix', duration: YOUTUBE_AUDIO_MAX_SECONDS + 1, formats: FORMATS } });
    const { spawn, calls: spawnCalls } = makeSpawn();
    const err = await openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)).catch(e => e);
    expect(err).toMatchObject({ code: 'youtube_audio_too_long', status: 422 });
    expect(err.extra).toEqual({ durationSeconds: YOUTUBE_AUDIO_MAX_SECONDS + 1, maxDurationSeconds: YOUTUBE_AUDIO_MAX_SECONDS });
    expect(spawnCalls).toEqual([]);
  });

  it('rejects live streams', async () => {
    const { run } = makeRun({ meta: { id: ID, title: 'Live', duration: null, is_live: true, formats: FORMATS } });
    const { spawn } = makeSpawn();
    await expect(openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'youtube_live_not_supported', status: 422 });
  });

  it('fails with 502 when ffmpeg dies before the first byte (no fake 200)', async () => {
    const { run } = makeRun();
    const { spawn } = makeSpawn({ chunks: [], code: 1, stderrText: 'HTTP error 403 Forbidden' });
    await expect(openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'youtube_fetch_failed', status: 502 });
  });

  it('fails with 503 when ffmpeg cannot be spawned', async () => {
    const { run } = makeRun();
    const { spawn } = makeSpawn({ chunks: [], code: 1, spawnError: 'ENOENT' });
    await expect(openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'youtube_audio_unavailable', status: 503 });
  });

  it('fails with 502 when ffmpeg produces no output at all', async () => {
    const { run } = makeRun();
    const { spawn } = makeSpawn({ chunks: [], code: 0 });
    await expect(openYouTubeAudioStream({ url: WATCH }, deps(run, spawn)))
      .rejects.toMatchObject({ code: 'youtube_fetch_failed', status: 502 });
  });

  it('times out when no first byte arrives', async () => {
    const { run } = makeRun();
    const { spawn } = makeSpawn({ hang: true });
    const err = await openYouTubeAudioStream({ url: WATCH }, deps(run, spawn, { firstByteTimeoutMs: 25, streamTimeoutMs: 1000 })).catch(e => e);
    expect(err).toMatchObject({ code: 'youtube_fetch_failed', status: 502 });
    expect(err.message).toMatch(/timed out/);
  });

  it('destroys the stream when ffmpeg fails after the first byte', async () => {
    const { run } = makeRun();
    const { spawn } = makeSpawn({ chunks: [Buffer.from('partial')], code: 1, endStdout: false });
    const opened = await openYouTubeAudioStream({ url: WATCH }, deps(run, spawn));
    await expect(drain(opened.stream)).rejects.toThrow(/ffmpeg exited/);
  });
});

describe('fetchYouTubeAudio', () => {
  it('drains the stream and reports the byte count', async () => {
    const { run } = makeRun();
    const { spawn } = makeSpawn({ chunks: [Buffer.from('abcd'), Buffer.from('ef')] });
    const result = await fetchYouTubeAudio({ url: WATCH }, deps(run, spawn));
    expect(result).toMatchObject({ videoId: ID, title: 'A Song', durationSeconds: 192, cached: false, bytes: 6 });
  });

  it('rejects the way the eval harness stub expects for a dead video', async () => {
    // Mirrors evals/executor.mjs stubUnavailableYouTube: a run that answers the
    // version probe and then fails with "Video unavailable".
    const run = async (_bin, args) => {
      if (args.includes('--version')) return { code: 0, stdout: '2026.10.21\n', stderr: '', timedOut: false, spawnError: null };
      return { code: 1, stdout: '', stderr: `ERROR: [youtube] ${ID}: Video unavailable\n`, timedOut: false, spawnError: null };
    };
    await expect(fetchYouTubeAudio({ url: WATCH }, { run, bin: 'yt-dlp' }))
      .rejects.toMatchObject({ code: 'youtube_video_unavailable', status: 404 });
  });
});

describe('youtubeAudioErrorBody', () => {
  it('maps typed errors to { error, code } with their status', () => {
    const { status, body } = youtubeAudioErrorBody(
      new YouTubeAudioError('youtube_audio_too_long', 422, 'Too long', { durationSeconds: 601, maxDurationSeconds: 600 })
    );
    expect(status).toBe(422);
    expect(body).toEqual({ error: 'Too long', code: 'youtube_audio_too_long', durationSeconds: 601, maxDurationSeconds: 600 });
  });

  it('maps unexpected errors to a 500 youtube_fetch_failed', () => {
    const { status, body } = youtubeAudioErrorBody(new Error('boom'));
    expect(status).toBe(500);
    expect(body).toEqual({ error: 'YouTube audio fetch failed', code: 'youtube_fetch_failed' });
  });
});
