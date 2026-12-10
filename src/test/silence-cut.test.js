import { describe, expect, it } from 'vitest';
import {
  SILENCE_DEFAULTS,
  parseSilenceDetectLog,
  silenceRangesToKeepRanges,
  keepRangesAreWholeClip,
  buildSilenceCutGraph,
  silenceDetectFilter,
  silenceCutOptions,
  formatSeconds,
} from '../server/silenceCut.js';

const dur = 10;

describe('silence ranges to keep ranges', () => {
  it('uses -35 dB, 0.5 s, and 0.15 s of padding', () => {
    expect(SILENCE_DEFAULTS).toEqual({ thresholdDb: -35, minGap: 0.5, padding: 0.15 });
    expect(silenceCutOptions({})).toEqual(SILENCE_DEFAULTS);
    expect(silenceDetectFilter()).toBe('silencedetect=noise=-35dB:d=0.5');
  });

  it('insets a middle gap so speech on both sides keeps its padding', () => {
    const keep = silenceRangesToKeepRanges([{ start: 1, end: 3 }], dur);
    expect(keep).toEqual([{ start: 0, end: 1.15 }, { start: 2.85, end: 10 }]);
    expect(keepRangesAreWholeClip(keep, dur)).toBe(false);
  });

  it('pads the speech side of a leading gap and of a trailing gap', () => {
    expect(silenceRangesToKeepRanges([{ start: 0, end: 2 }], dur)).toEqual([{ start: 1.85, end: 10 }]);
    expect(silenceRangesToKeepRanges([{ start: 8, end: 10 }], dur)).toEqual([{ start: 0, end: 8.15 }]);
  });

  it('ignores gaps shorter than the minimum and gaps that padding eats', () => {
    expect(silenceRangesToKeepRanges([{ start: 1, end: 1.4 }], dur)).toEqual([{ start: 0, end: 10 }]);
    expect(keepRangesAreWholeClip(silenceRangesToKeepRanges([], dur), dur)).toBe(true);
  });

  it('leaves a fully quiet clip whole instead of producing an empty file', () => {
    const keep = silenceRangesToKeepRanges([{ start: 0, end: 10 }], dur);
    expect(keep).toEqual([{ start: 0, end: 10 }]);
    expect(keepRangesAreWholeClip(keep, dur)).toBe(true);
  });

  it('closes a silence that runs to the end of the log', () => {
    const parsed = parseSilenceDetectLog([
      '[silencedetect @ 0x1] silence_start: 1.0',
      '[silencedetect @ 0x1] silence_end: 3.0 | silence_duration: 2.0',
      '[silencedetect @ 0x1] silence_start: 8.0',
    ].join('\n'));
    expect(parsed.ranges).toEqual([{ start: 1, end: 3 }]);
    expect(parsed.openStart).toBe(8);
    const silences = parsed.ranges.concat([{ start: parsed.openStart, end: dur }]);
    expect(silenceRangesToKeepRanges(silences, dur)).toEqual([
      { start: 0, end: 1.15 },
      { start: 2.85, end: 8.15 },
    ]);
  });

  it('builds one graph that trims video and audio to the same ranges', () => {
    const keep = silenceRangesToKeepRanges([{ start: 1, end: 3 }], dur);
    const graph = buildSilenceCutGraph(keep, { hasAudio: true });
    expect(graph).toBe([
      '[0:v]trim=start=0:end=1.15,setpts=PTS-STARTPTS[v0]',
      '[0:a]atrim=start=0:end=1.15,asetpts=PTS-STARTPTS[a0]',
      '[0:v]trim=start=2.85:end=10,setpts=PTS-STARTPTS[v1]',
      '[0:a]atrim=start=2.85:end=10,asetpts=PTS-STARTPTS[a1]',
      '[v0][a0][v1][a1]concat=n=2:v=1:a=1[outv][outa]',
    ].join(';'));
    expect(graph).not.toMatch(/;[ ]*;/);
  });

  it('rejects a threshold outside the allowed range', () => {
    expect(() => silenceCutOptions({ threshold_db: 0 })).toThrow(/threshold_db/);
    expect(silenceCutOptions({ min_gap: '1', padding: 0.2 })).toMatchObject({ minGap: 1, padding: 0.2 });
    expect(formatSeconds(1.5)).toBe('1.5');
  });
});
