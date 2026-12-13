// Phase A media index + analysis: schema shape, stable evidence IDs,
// deterministic ffmpeg signal parsing, transcript search, partial/failed
// handling, and one real-ffmpeg pass over a generated fixture.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile, spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import {
  MEDIA_INDEX_VERSION,
  buildMediaIndex,
  validateMediaIndex,
  evidenceId,
  searchMediaIndex,
  summarizeMediaIndex,
} from '../server/mediaIndex.js';
import {
  analyzeMediaFile,
  parseSceneDetectLog,
  parseLoudnormJson,
  parseBlackDetectLog,
  blackDetectFilter,
  shotsFromSceneCuts,
  mediaAnalysisEnabled,
} from '../server/mediaAnalysis.js';

const execFileAsync = promisify(execFile);

function sampleIndex(overrides = {}) {
  return buildMediaIndex({
    assetId: 'asset_abc',
    fingerprint: 'f'.repeat(64),
    durationSeconds: 12,
    hasAudio: true,
    status: 'complete',
    features: {
      scenes: { status: 'complete' },
      silence: { status: 'complete' },
      loudness: { status: 'complete' },
      black: { status: 'complete' },
      transcript: { status: 'complete' },
    },
    shots: [
      { start: 0, end: 5, confidence: 1, provenance: 'ffmpeg-scdet' },
      { start: 5, end: 12, confidence: 0.4, provenance: 'ffmpeg-scdet' },
    ],
    silences: [{ start: 6, end: 7.5, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    blackSegments: [{ start: 9.5, end: 10.5, confidence: 1, provenance: 'ffmpeg-blackdetect' }],
    loudness: { integratedLufs: -16.2, truePeakDbtp: -1.1, loudnessRangeLu: 4.2 },
    transcript: [
      { start: 1, end: 3, text: 'welcome back to the channel', confidence: null, provenance: 'supplied-transcript' },
      { start: 5, end: 8, text: 'this is the local first workflow', confidence: null, provenance: 'supplied-transcript' },
      { start: 9, end: 11, text: 'thanks for watching', confidence: null, provenance: 'supplied-transcript' },
    ],
    ...overrides,
  });
}

describe('mediaIndex schema', () => {
  it('builds a valid index with the versioned shape', () => {
    const index = sampleIndex();
    expect(index.schemaVersion).toBe(MEDIA_INDEX_VERSION);
    expect(validateMediaIndex(index)).toEqual([]);
    expect(index.analyzer.name).toBe('finalcap-media-analysis');
    for (const item of [...index.shots, ...index.silences, ...index.blackSegments, ...index.transcript]) {
      expect(item.id).toMatch(/^ev_[0-9a-f]{16}$/);
      expect(item.provenance).toBeTruthy();
    }
  });

  it('rejects malformed indexes', () => {
    expect(validateMediaIndex(null)).not.toEqual([]);
    expect(validateMediaIndex({})).not.toEqual([]);
    const broken = sampleIndex();
    broken.shots[0].end = broken.shots[0].start; // empty interval
    expect(validateMediaIndex(broken).join(' ')).toMatch(/shots\[0\]/);
    const dup = sampleIndex();
    dup.silences[0].id = dup.shots[0].id;
    expect(validateMediaIndex(dup).join(' ')).toMatch(/duplicated/);
  });

  it('mints stable evidence IDs for the same signal and interval', () => {
    const a = evidenceId('f'.repeat(64), 'scene', 5, 12, 'shot-1');
    const b = evidenceId('f'.repeat(64), 'scene', 5, 12, 'shot-1');
    const c = evidenceId('f'.repeat(64), 'scene', 5, 13, 'shot-1');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    const again = sampleIndex();
    expect(again.shots[1].id).toBe(sampleIndex().shots[1].id);
  });

  it('summarizes without transcript text (bounded model context)', () => {
    const summary = summarizeMediaIndex(sampleIndex());
    expect(summary.counts).toEqual({ shots: 2, silences: 1, blackSegments: 1, transcriptSegments: 3 });
    expect(JSON.stringify(summary)).not.toContain('local first');
  });

  it('summary carries the measured silence intervals, so they are never invented', () => {
    // Regression for the Dec 13 live run: the summary reported only "1
    // silence" and the chat model, answering without a search_media call,
    // fabricated "0–2s at the start" for a clip whose silence was 8–14 s.
    const summary = summarizeMediaIndex(sampleIndex());
    expect(summary.silenceIntervals).toEqual([{ start: 6, end: 7.5 }]);
    expect(summary.blackIntervals).toEqual([{ start: 9.5, end: 10.5 }]);
  });

  it('lists black-segment evidence by kind', () => {
    const found = searchMediaIndex(sampleIndex(), { kinds: ['black'] });
    expect(found.ok).toBe(true);
    expect(found.results).toHaveLength(1);
    expect(found.results[0]).toMatchObject({ kind: 'black', start: 9.5, end: 10.5 });
    expect(found.results[0].rationale).toContain('Black frames');
  });
});

describe('searchMediaIndex', () => {
  it('finds a spoken phrase with its interval and evidence ID', () => {
    const found = searchMediaIndex(sampleIndex(), { query: 'local first' });
    expect(found.ok).toBe(true);
    expect(found.total).toBe(1);
    expect(found.results[0]).toMatchObject({ kind: 'transcript', start: 5, end: 8 });
    expect(found.results[0].evidenceId).toMatch(/^ev_/);
    expect(found.results[0].rationale).toContain('local first');
  });

  it('misses cleanly: no match is an empty success, not an error', () => {
    const found = searchMediaIndex(sampleIndex(), { query: 'helicopter' });
    expect(found).toMatchObject({ ok: true, total: 0, results: [], nextCursor: null });
  });

  it('lists signal evidence by kind and overlaps ranges', () => {
    const index = sampleIndex();
    const silences = searchMediaIndex(index, { kinds: ['silence'] });
    expect(silences.results).toHaveLength(1);
    expect(silences.results[0]).toMatchObject({ kind: 'silence', start: 6, end: 7.5 });
    const early = searchMediaIndex(index, { kinds: ['scene'], range: { start: 0, end: 4 } });
    expect(early.results.map(r => r.start)).toEqual([0]);
    const loud = searchMediaIndex(index, { kinds: ['loudness'] });
    expect(loud.results[0].rationale).toContain('-16.2 LUFS');
  });

  it('pages with a cursor and rejects a bad one', () => {
    const index = sampleIndex();
    const page1 = searchMediaIndex(index, { kinds: ['scene', 'silence', 'transcript', 'loudness'], limit: 3 });
    expect(page1.results).toHaveLength(3);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = searchMediaIndex(index, { kinds: ['scene', 'silence', 'transcript', 'loudness'], limit: 3, cursor: page1.nextCursor });
    expect(page2.results.length).toBeGreaterThan(0);
    const ids = new Set([...page1.results, ...page2.results].map(r => r.evidenceId));
    expect(ids.size).toBe(page1.results.length + page2.results.length);
    expect(searchMediaIndex(index, { cursor: 'not-a-cursor' })).toMatchObject({ ok: false, code: 'invalid_cursor' });
  });

  it('refuses an invalid index and invalid kinds', () => {
    expect(searchMediaIndex({}, { query: 'x' })).toMatchObject({ ok: false, code: 'invalid_index' });
    expect(searchMediaIndex(sampleIndex(), { kinds: ['faces'] })).toMatchObject({ ok: false, code: 'invalid_arguments' });
  });
});

describe('ffmpeg log parsing', () => {
  it('parses scdet lines into cuts', () => {
    const log = '[Parsed_scdet_0 @ 0x1] lavfi.scd.score: 26.313, lavfi.scd.time: 2\nnoise\nlavfi.scd.score: 3.5, lavfi.scd.time: 7.25';
    expect(parseSceneDetectLog(log)).toEqual([
      { time: 2, score: 26.313 },
      { time: 7.25, score: 3.5 },
    ]);
    expect(parseSceneDetectLog('')).toEqual([]);
  });

  it('turns cuts into shots that cover the window', () => {
    const shots = shotsFromSceneCuts([{ time: 2, score: 50 }, { time: 99, score: 90 }], 0, 10);
    expect(shots.map(s => [s.start, s.end])).toEqual([[0, 2], [2, 10]]);
    expect(shots[1].confidence).toBe(0.5);
  });

  it('parses blackdetect lines into paired ranges, keeping an open run open', () => {
    const log = '[blackdetect @ 0x5] black_start:8 black_end:14.023 black_duration:6.023\n' +
      'frame=  100 fps=10\n[blackdetect @ 0x5] black_start:20 black_end:21.5 black_duration:1.5';
    expect(parseBlackDetectLog(log)).toEqual({
      ranges: [{ start: 8, end: 14.023 }, { start: 20, end: 21.5 }],
      openStart: null,
    });
    expect(parseBlackDetectLog('[blackdetect @ 0x5] black_start:3')).toEqual({ ranges: [], openStart: 3 });
    expect(parseBlackDetectLog('no black here')).toEqual({ ranges: [], openStart: null });
    // The filter demands essentially the whole frame near-black (see the
    // tuning note in mediaAnalysis.js): dark scenes must not register.
    expect(blackDetectFilter()).toBe('blackdetect=d=0.5:pix_th=0.1:pic_th=0.98');
  });

  it('parses the loudnorm JSON block and tolerates its absence', () => {
    const log = '[Parsed_loudnorm_0 @ 0x1] \n{\n\t"input_i" : "-16.23",\n\t"input_tp" : "-1.10",\n\t"input_lra" : "4.20",\n\t"output_i" : "-16.00"\n}';
    expect(parseLoudnormJson(log)).toEqual({ integratedLufs: -16.23, truePeakDbtp: -1.1, loudnessRangeLu: 4.2 });
    expect(parseLoudnormJson('no measurements here')).toBeNull();
  });
});

const SCDET_STDERR = '[Parsed_scdet_0 @ 0x1] lavfi.scd.score: 61.0, lavfi.scd.time: 4';
const SILENCE_STDERR = '[silencedetect @ 0x2] silence_start: 6\n[silencedetect @ 0x2] silence_end: 7.5 | silence_duration: 1.5';
const LOUDNORM_STDERR = '[Parsed_loudnorm_0 @ 0x3] \n{\n\t"input_i" : "-14.00",\n\t"input_tp" : "-0.50",\n\t"input_lra" : "3.00"\n}';
const BLACK_STDERR = '[blackdetect @ 0x4] black_start: 3 black_end: 4.5 black_duration: 1.5';

function fakeRun({ failScenes = false } = {}) {
  return async (bin, args) => {
    const joined = args.join(' ');
    if (joined.includes('scdet')) {
      return failScenes
        ? { stdout: '', stderr: 'scdet exploded', code: 1, timedOut: false }
        : { stdout: '', stderr: SCDET_STDERR, code: 0, timedOut: false };
    }
    if (joined.includes('silencedetect')) return { stdout: '', stderr: SILENCE_STDERR, code: 0, timedOut: false };
    if (joined.includes('blackdetect')) return { stdout: '', stderr: BLACK_STDERR, code: 0, timedOut: false };
    if (joined.includes('loudnorm')) return { stdout: '', stderr: LOUDNORM_STDERR, code: 0, timedOut: false };
    return { stdout: '', stderr: '', code: 0, timedOut: false };
  };
}

describe('analyzeMediaFile (injected runner)', () => {
  let dir;
  let file;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-analysis-'));
    file = path.join(dir, 'clip.bin');
    await fs.writeFile(file, Buffer.alloc(4096, 7));
  });
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const probe = async () => ({ duration: 10, hasAudio: true });

  it('builds a complete index from the three deterministic passes', async () => {
    const index = await analyzeMediaFile({
      inputPath: file,
      run: fakeRun(),
      probe,
      transcriptSegments: [{ start: 1, end: 2, text: 'hello world' }],
    });
    expect(validateMediaIndex(index)).toEqual([]);
    expect(index.status).toBe('complete');
    expect(index.shots.map(s => [s.start, s.end])).toEqual([[0, 4], [4, 10]]);
    expect(index.silences).toHaveLength(1);
    expect(index.blackSegments.map(s => [s.start, s.end])).toEqual([[3, 4.5]]);
    expect(index.blackSegments[0].provenance).toBe('ffmpeg-blackdetect');
    expect(index.features.black.status).toBe('complete');
    expect(index.loudness.integratedLufs).toBe(-14);
    expect(index.transcript).toHaveLength(1);
    expect(index.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(index.assetId).toBe(`asset_${index.fingerprint.slice(0, 16)}`);
  });

  it('marks one failed pass as a partial index, not a failed one', async () => {
    const index = await analyzeMediaFile({ inputPath: file, run: fakeRun({ failScenes: true }), probe });
    expect(index.status).toBe('partial');
    expect(index.features.scenes.status).toBe('failed');
    expect(index.features.silence.status).toBe('complete');
    expect(index.shots).toEqual([]);
  });

  it('returns a failed index (no throw) when the media cannot be probed', async () => {
    const index = await analyzeMediaFile({
      inputPath: file,
      run: fakeRun(),
      probe: async () => ({ duration: null, hasAudio: false }),
    });
    expect(index.status).toBe('failed');
    expect(index.features.scenes).toMatchObject({ status: 'failed' });
  });

  it('skips transcript honestly when no segments are supplied', async () => {
    const index = await analyzeMediaFile({ inputPath: file, run: fakeRun(), probe });
    expect(index.features.transcript.status).toBe('skipped');
    expect(index.features.transcript.detail).toContain('no transcript supplied');
    expect(index.transcript).toEqual([]);
  });

  it('honors a source-time range: window offsets and transcript clipping', async () => {
    const index = await analyzeMediaFile({
      inputPath: file,
      run: fakeRun(),
      probe,
      range: { start: 2, end: 9 },
      transcriptSegments: [
        { start: 0, end: 1, text: 'outside the window' },
        { start: 3, end: 4, text: 'inside the window' },
      ],
    });
    expect(index.range).toEqual({ start: 2, end: 9 });
    expect(index.shots.map(s => [s.start, s.end])).toEqual([[2, 6], [6, 9]]);
    expect(index.transcript.map(t => t.text)).toEqual(['inside the window']);
  });

  it('kill switch reads the env flag', () => {
    expect(mediaAnalysisEnabled({})).toBe(true);
    expect(mediaAnalysisEnabled({ MEDIA_ANALYSIS: 'off' })).toBe(false);
  });
});

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;

describe.skipIf(!ffmpegAvailable)('analyzeMediaFile (real ffmpeg fixture)', () => {
  let dir;
  let fixture;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-fixture-'));
    fixture = path.join(dir, 'fixture.mp4');
    // 2 s test pattern, hard cut to 2 s solid red; a 440 Hz tone muted 1.2–2.7 s.
    await execFileAsync('ffmpeg', [
      '-y', '-hide_banner', '-nostdin',
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
      '-f', 'lavfi', '-i', 'color=c=red:duration=2:size=320x240:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-filter_complex', "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]volume=0:enable='between(t,1.2,2.7)'[a]",
      '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      fixture,
    ]);
  }, 60_000);
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('detects the scene cut, the silence gap and the loudness of a known fixture', async () => {
    const index = await analyzeMediaFile({ inputPath: fixture });
    expect(validateMediaIndex(index)).toEqual([]);
    expect(index.durationSeconds).toBeGreaterThan(3.9);
    expect(index.hasAudio).toBe(true);
    // The hard cut at 2 s starts a new shot.
    expect(index.shots.length).toBeGreaterThanOrEqual(2);
    expect(index.shots.some(s => s.start > 1.7 && s.start < 2.3)).toBe(true);
    // The muted stretch is found as silence overlapping 1.2–2.7 s.
    expect(index.silences.some(s => s.start < 2.7 && s.end > 1.2)).toBe(true);
    // Loudness is measured, not invented.
    expect(Number.isFinite(index.loudness.integratedLufs)).toBe(true);
    expect(index.features.transcript.status).toBe('skipped');
  }, 60_000);
});

// Regression suite for the Dec 13 live misreport ("silence at 0–2s" for a
// clip whose true silence was 8–14s). The analyzer proved correct — the
// wrong answer came from the model summarizing without evidence — but the
// stored intervals were only loosely asserted before (overlap, not
// position). These fixtures pin the silencedetect pairing at all three
// positions against ground truth, so any future parser/defaults change
// that shifts an interval fails loudly here.
describe.skipIf(!ffmpegAvailable)('analyzeMediaFile silence positions (real ffmpeg)', () => {
  let dir;
  const fixtures = {};
  async function makeFixture(name, seconds, muteFrom, muteTo) {
    const file = path.join(dir, `${name}.mp4`);
    await execFileAsync('ffmpeg', [
      '-y', '-hide_banner', '-nostdin',
      '-f', 'lavfi', '-i', `testsrc=duration=${seconds}:size=160x120:rate=10`,
      '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
      '-filter_complex', `[1:a]volume=0:enable='between(t,${muteFrom},${muteTo})'[a]`,
      '-map', '0:v', '-map', '[a]',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      file,
    ]);
    return file;
  }
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-silence-pos-'));
    fixtures.mid = await makeFixture('mid', 24, 8, 14);
    fixtures.start = await makeFixture('start', 8, 0, 3);
    fixtures.end = await makeFixture('end', 8, 5, 8);
  }, 120_000);
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  function expectSilenceNear(index, start, end) {
    const hit = index.silences.find(s => Math.abs(s.start - start) <= 0.5 && Math.abs(s.end - end) <= 0.5);
    expect(hit, `expected a silence near ${start}–${end}s, got ${JSON.stringify(index.silences)}`).toBeTruthy();
    return hit;
  }

  it('stores a MID-CLIP silence at its true position (8–14s of 24s)', async () => {
    const index = await analyzeMediaFile({ inputPath: fixtures.mid });
    expect(index.features.silence.status).toBe('complete');
    expectSilenceNear(index, 8, 14);
    // No spurious silence at the start of the clip (the fabricated shape).
    expect(index.silences.some(s => s.start < 7)).toBe(false);
    // The summary the model sees carries the same measured interval.
    expect(summarizeMediaIndex(index).silenceIntervals).toEqual(index.silences.map(s => ({ start: s.start, end: s.end })));
  }, 60_000);

  it('stores a START-OF-CLIP silence at 0–3s', async () => {
    const index = await analyzeMediaFile({ inputPath: fixtures.start });
    expect(index.features.silence.status).toBe('complete');
    expectSilenceNear(index, 0, 3);
  }, 60_000);

  it('stores an END-OF-CLIP silence running to the duration (open-ended pairing)', async () => {
    const index = await analyzeMediaFile({ inputPath: fixtures.end });
    expect(index.features.silence.status).toBe('complete');
    const hit = expectSilenceNear(index, 5, 8);
    expect(Math.abs(hit.end - index.durationSeconds)).toBeLessThanOrEqual(0.6);
  }, 60_000);
});

// Black-frame signal (Mega Cook brief §3 A1 "black frames"): the Dec 13
// live run showed the gap — asked "find the part where the screen goes
// black", the assistant had to answer that the index has no such signal.
// Fixture mirrors the live clip: pattern+tone / black+silence / bars+tone.
describe.skipIf(!ffmpegAvailable)('analyzeMediaFile black segments (real ffmpeg)', () => {
  let dir;
  let withBlack;
  let noBlack;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-black-'));
    withBlack = path.join(dir, 'with-black.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-hide_banner', '-nostdin',
      '-f', 'lavfi', '-i', 'testsrc=duration=8:size=160x120:rate=10',
      '-f', 'lavfi', '-i', 'color=c=black:duration=6:size=160x120:rate=10',
      '-f', 'lavfi', '-i', 'smptebars=duration=10:size=160x120:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=24',
      '-filter_complex', "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a]volume=0:enable='between(t,8,14)'[a]",
      '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      withBlack,
    ]);
    noBlack = path.join(dir, 'no-black.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-hide_banner', '-nostdin',
      '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x120:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-map', '0:v', '-map', '1:a',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      noBlack,
    ]);
  }, 120_000);
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('finds the black segment at its true position (8–14s), alongside the silence', async () => {
    const index = await analyzeMediaFile({ inputPath: withBlack });
    expect(validateMediaIndex(index)).toEqual([]);
    expect(index.features.black.status).toBe('complete');
    const hit = index.blackSegments.find(s => Math.abs(s.start - 8) <= 0.5 && Math.abs(s.end - 14) <= 0.5);
    expect(hit, `expected a black segment near 8–14s, got ${JSON.stringify(index.blackSegments)}`).toBeTruthy();
    expect(hit.provenance).toBe('ffmpeg-blackdetect');
    // Same fixture, same truth for silence — the two signals agree.
    expect(index.silences.some(s => Math.abs(s.start - 8) <= 0.5 && Math.abs(s.end - 14) <= 0.5)).toBe(true);
    // Searchable as its own kind, and present in the summary.
    const found = searchMediaIndex(index, { kinds: ['black'] });
    expect(found.results.map(r => [r.start, r.end])).toEqual(index.blackSegments.map(s => [s.start, s.end]));
    expect(summarizeMediaIndex(index).counts.blackSegments).toBe(index.blackSegments.length);
    expect(summarizeMediaIndex(index).blackIntervals).toEqual(index.blackSegments.map(s => ({ start: s.start, end: s.end })));
  }, 60_000);

  it('reports no black segments for a clip with none (dark background is not black)', async () => {
    const index = await analyzeMediaFile({ inputPath: noBlack });
    expect(index.features.black.status).toBe('complete');
    expect(index.blackSegments).toEqual([]);
  }, 60_000);
});
