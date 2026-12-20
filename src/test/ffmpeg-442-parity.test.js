// Pin media-analysis argv and parsers to real ffmpeg 4.4.2 output.
// Production (grepawk.com) runs 4.4.2; local/dev may run a newer build.
// Fixtures in src/test/fixtures/ffmpeg-4.4.2/ were captured from the official
// 4.4.2 binary analyzing known lavfi clips (scene cut at 2s, silence ~1.2–2.7s,
// black 2–4s).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import {
  sceneDetectFilter,
  loudnormFilter,
  blackDetectFilter,
  sceneDetectArgs,
  silenceDetectArgs,
  loudnormArgs,
  blackDetectArgs,
  parseSceneDetectLog,
  parseLoudnormJson,
  parseBlackDetectLog,
} from '../server/mediaAnalysis.js';
import { parseSilenceDetectLog, silenceDetectFilter, SILENCE_DEFAULTS } from '../server/silenceCut.js';

const fixture = (name) => readFileSync(path.join(process.cwd(), 'src/test/fixtures/ffmpeg-4.4.2', name), 'utf8');

describe('ffmpeg 4.4.2 argv builders', () => {
  it('uses only filter options that exist on 4.4.2', () => {
    expect(sceneDetectFilter()).toBe('scdet=threshold=10');
    expect(loudnormFilter()).toBe('loudnorm=print_format=json');
    expect(blackDetectFilter()).toBe('blackdetect=d=0.5:pix_th=0.1:pic_th=0.98');
    expect(silenceDetectFilter(SILENCE_DEFAULTS)).toBe('silencedetect=noise=-35dB:d=0.5');
  });

  it('builds the same analysis argv the production binary accepts', () => {
    expect(sceneDetectArgs('/tmp/in.mp4')).toEqual([
      '-i', '/tmp/in.mp4', '-vf', 'scdet=threshold=10', '-an', '-f', 'null', '-',
    ]);
    expect(silenceDetectArgs('/tmp/in.mp4', ['-ss', '1', '-t', '2'])).toEqual([
      '-ss', '1', '-t', '2', '-i', '/tmp/in.mp4', '-af', 'silencedetect=noise=-35dB:d=0.5', '-vn', '-f', 'null', '-',
    ]);
    expect(loudnormArgs('/tmp/in.mp4')).toContain('loudnorm=print_format=json');
    expect(blackDetectArgs('/tmp/in.mp4')).toContain('blackdetect=d=0.5:pix_th=0.1:pic_th=0.98');
  });
});

describe('ffmpeg 4.4.2 stderr parsers', () => {
  it('parses scdet lines printed as [scdet @ …] (4.4.2 does not use Parsed_scdet)', () => {
    const log = fixture('scdet.stderr.txt');
    expect(log).toMatch(/\[scdet @ 0x[0-9a-f]+\] lavfi\.scd\.score:/);
    expect(log).not.toMatch(/Parsed_scdet/);
    expect(parseSceneDetectLog(log)).toEqual([{ time: 2, score: 26.313 }]);
  });

  it('parses silencedetect start/end lines from 4.4.2', () => {
    const parsed = parseSilenceDetectLog(fixture('silence.stderr.txt'));
    expect(parsed.openStart).toBeNull();
    expect(parsed.ranges).toHaveLength(1);
    expect(parsed.ranges[0].start).toBeCloseTo(1.20744, 4);
    expect(parsed.ranges[0].end).toBeCloseTo(2.71673, 4);
  });

  it('parses the loudnorm JSON block 4.4.2 prints to stderr', () => {
    const log = fixture('loudnorm.stderr.txt');
    expect(log).toMatch(/\[Parsed_loudnorm_0 @ 0x[0-9a-f]+\]/);
    expect(parseLoudnormJson(log)).toEqual({
      integratedLufs: -22.48,
      truePeakDbtp: -17.11,
      loudnessRangeLu: 0.3,
    });
  });

  it('parses blackdetect start/end lines from 4.4.2', () => {
    expect(parseBlackDetectLog(fixture('black.stderr.txt'))).toEqual({
      ranges: [{ start: 2, end: 4 }],
      openStart: null,
    });
  });
});
