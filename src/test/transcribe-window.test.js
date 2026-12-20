// @vitest-environment node
// #227: analyze_media's default ASR used to transcribe the WHOLE file with no
// timeout bound, even for a ranged analysis. transcribeMediaFile now extracts
// only the requested window, re-bases segment times into source time, and
// passes the remaining budget to the ASR HTTP call.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFile, spawnSync } from 'child_process';
import { promisify } from 'util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.hoisted(() => { process.env.OPENAI_API_KEY ||= 'test-openai-key-not-for-prod'; });

const postCalls = [];
vi.mock('axios', () => ({
  default: {
    post: vi.fn(async (url, form, config) => {
      postCalls.push({ url, config });
      return {
        data: {
          segments: [{ start: 1, end: 2, text: 'windowed words' }],
          duration: 3,
        },
      };
    }),
  },
}));

import { extractAudioToWav, transcribeMediaFile } from '../server/captions.js';

const execFileAsync = promisify(execFile);
const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;

async function probeDuration(file) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
  ]);
  return Number.parseFloat(stdout.trim());
}

describe.skipIf(!ffmpegAvailable)('transcribeMediaFile windowing (#227)', () => {
  let dir;
  let clip;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcribe-window-'));
    clip = path.join(dir, 'clip.mp4');
    // 10s clip with a sine tone so it has a real audio track.
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=10:size=320x240:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip,
    ]);
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('extractAudioToWav honors a start/duration window', async () => {
    const out = path.join(dir, 'window.wav');
    await extractAudioToWav(clip, out, { startSec: 2, durationSec: 3 });
    expect(await probeDuration(out)).toBeCloseTo(3, 0);
  });

  it('transcribes only the window and re-bases segments to source time', async () => {
    postCalls.length = 0;
    const segments = await transcribeMediaFile(clip, { windowStart: 5, windowEnd: 8, timeoutMs: 60_000 });
    expect(segments).toHaveLength(1);
    // The mock ASR saw a 3s window starting at 0; segments must be shifted by
    // the window start (5s) so they land in source time.
    expect(segments[0].start).toBeCloseTo(6, 5);
    expect(segments[0].end).toBeCloseTo(7, 5);
    expect(postCalls.length).toBeGreaterThan(0);
  });

  it('passes the remaining budget as the ASR request timeout', async () => {
    postCalls.length = 0;
    await transcribeMediaFile(clip, { timeoutMs: 4_321 });
    expect(postCalls.length).toBeGreaterThan(0);
    for (const call of postCalls) {
      expect(call.config.timeout).toBeGreaterThan(0);
      expect(call.config.timeout).toBeLessThanOrEqual(4_321);
    }
  });

  it('fails with a timeout error when the budget runs out mid-flight', async () => {
    // A 1ms budget cannot cover a real ffmpeg extraction, so the deadline
    // check after extraction must fire instead of starting an unbounded call.
    await expect(transcribeMediaFile(clip, { windowStart: 0, windowEnd: 10, timeoutMs: 1 }))
      .rejects.toMatchObject({ timedOut: true });
  });
});
