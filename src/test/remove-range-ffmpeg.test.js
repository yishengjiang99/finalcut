import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildTrimArgs } from '../wasm/ops/trim.js';
import { buildConcatArgs } from '../wasm/ops/multi.js';

// Real-ffmpeg regression for the remove_range composition (the builders the
// web engine runs): a clip3-shaped fixture — 8s test pattern + tone, 6s of
// black + silence, 10s color bars + tone — with the middle removed by two
// precise trims and one concat must come out ≈18s, with the gap gone and the
// kept segments in their original order.
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
const hasFfprobe = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).status === 0;

function run(bin, args) {
  const res = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`${bin} ${args.join(' ')} failed: ${String(res.stderr).slice(-800)}`);
  return res;
}

function probe(file) {
  const res = run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
  const json = JSON.parse(res.stdout);
  const video = json.streams.find(s => s.codec_type === 'video');
  const audio = json.streams.find(s => s.codec_type === 'audio');
  return {
    duration: Number(json.format.duration),
    width: video?.width,
    height: video?.height,
    hasAudio: Boolean(audio),
    fps: 10,
  };
}

describe.skipIf(!hasFfmpeg || !hasFfprobe)('remove_range composition with real ffmpeg', () => {
  let dir;
  let fixture;
  let joined;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remove-range-'));
    const seg = (name, videoSrc, audioSrc, duration) => {
      const out = path.join(dir, name);
      run('ffmpeg', ['-y', '-f', 'lavfi', '-i', videoSrc, '-f', 'lavfi', '-i', audioSrc,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out]);
      return out;
    };
    const s1 = seg('seg1.mp4', 'testsrc2=duration=8:size=320x240:rate=10', 'sine=frequency=440:duration=8');
    const s2 = seg('seg2.mp4', 'color=c=black:duration=6:size=320x240:rate=10', 'anullsrc=r=44100:cl=stereo');
    const s3 = seg('seg3.mp4', 'smptebars=duration=10:size=320x240:rate=10', 'sine=frequency=880:duration=10');
    const list = path.join(dir, 'list.txt');
    fs.writeFileSync(list, [s1, s2, s3].map(f => `file '${f}'`).join('\n'));
    fixture = path.join(dir, 'fixture.mp4');
    run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', fixture]);
    expect(probe(fixture).duration).toBeGreaterThan(23);

    // The remove_range recipe: precise trims of the kept segments + concat.
    const partA = path.join(dir, 'partA.mp4');
    const partB = path.join(dir, 'partB.mp4');
    run('ffmpeg', buildTrimArgs({ start: 0, end: 8, precise: true }, { input: fixture, output: partA }));
    run('ffmpeg', buildTrimArgs({ start: 14, end: 24, precise: true }, { input: fixture, output: partB }));
    joined = path.join(dir, 'joined.mp4');
    run('ffmpeg', buildConcatArgs([
      { path: partA, ...probe(partA) },
      { path: partB, ...probe(partB) },
    ], { output: joined }));
  }, 120_000);

  it('yields one clip of ≈18s', () => {
    expect(probe(joined).duration).toBeGreaterThan(17);
    expect(probe(joined).duration).toBeLessThan(19);
  });

  it('the removed gap is gone: no ≥2s silence and no ≥1s black remain', () => {
    const silence = run('ffmpeg', ['-i', joined, '-af', 'silencedetect=noise=-35dB:d=2', '-f', 'null', '-']);
    expect(silence.stderr).not.toContain('silence_start');
    const black = run('ffmpeg', ['-i', joined, '-vf', 'blackdetect=d=1:pix_th=0.10:pic_th=0.98', '-f', 'null', '-']);
    expect(black.stderr).not.toContain('black_start');
  });

  it('keeps the segments in order: the only scene cut lands at ≈8s (end of the first kept part)', () => {
    const scenes = run('ffmpeg', ['-i', joined, '-vf', 'scdet=threshold=10,metadata=print:key=lavfi.scd.time', '-f', 'null', '-']);
    const times = [...String(scenes.stderr).matchAll(/lavfi\.scd\.time:\s*([\d.]+)/g)].map(m => Number(m[1]));
    expect(times).toHaveLength(1);
    expect(times[0]).toBeGreaterThan(6.5);
    expect(times[0]).toBeLessThan(9.5);
  });
});
