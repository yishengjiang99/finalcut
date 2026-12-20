import { describe, it, expect } from 'vitest';
import {
  middleThirdRange,
  parseBlackDetectLog,
  pickInteriorDeadRange,
  resolveRemoveRangeTimes,
} from '../removeRange.js';

describe('remove-middle range resolution', () => {
  it('keeps explicit timestamps even when a dead section was measured', () => {
    expect(resolveRemoveRangeTimes({
      start: 8,
      end: 14,
      duration: 24,
      silences: [{ start: 8, end: 14.014 }],
      blacks: [{ start: 8, end: 14.014 }],
    })).toEqual({ start: 8, end: 14, source: 'explicit' });
  });

  it('picks the interior silent+black section of the 24s clip3 fixture', () => {
    expect(pickInteriorDeadRange({
      duration: 24,
      silences: [{ start: 8, end: 14.014 }],
      blacks: [{ start: 8, end: 14.014 }],
    })).toEqual({ start: 8, end: 14.014, source: 'silence_and_black' });
  });

  it('resolves omitted timestamps to the measured dead middle, not the middle third', () => {
    expect(resolveRemoveRangeTimes({
      start: null,
      end: null,
      duration: 24,
      silences: [{ start: 8, end: 14.014 }],
      blacks: [{ start: 8, end: 14.014 }],
    })).toEqual({ start: 8, end: 14.014, source: 'silence_and_black' });
  });

  it('ignores head and tail silence so a middle cut keeps both good parts', () => {
    expect(pickInteriorDeadRange({
      duration: 24,
      silences: [{ start: 0, end: 1.2 }, { start: 22.5, end: 24 }],
      blacks: [],
    })).toBeNull();
  });

  it('falls back to the middle third from clip duration when no dead section is measured', () => {
    expect(middleThirdRange(24)).toEqual({ start: 8, end: 16 });
    expect(resolveRemoveRangeTimes({ duration: 24 })).toEqual({
      start: 8,
      end: 16,
      source: 'middle_third',
    });
  });

  it('parses blackdetect log lines used to find a dead middle', () => {
    expect(parseBlackDetectLog('[blackdetect @ 0x5] black_start:8 black_end:14.014 black_duration:6.014'))
      .toEqual({ ranges: [{ start: 8, end: 14.014 }], openStart: null });
  });
});
