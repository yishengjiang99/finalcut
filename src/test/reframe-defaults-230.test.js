import { describe, it, expect } from 'vitest';
import { planReframeKeyframes } from '../server/reframeKeyframes.js';

const SOURCE = { sourceWidth: 1920, sourceHeight: 1080 };

describe('#230 reframe planner refuses silent defaults', () => {
  it('throws invalid_arguments for an unrecognized preset instead of falling back to 9:16', () => {
    let caught = null;
    try {
      planReframeKeyframes({ ...SOURCE, preset: 'ultrawide-ish' });
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).toBe('invalid_arguments');
    expect(caught?.message).toMatch(/ultrawide-ish/);
  });

  it('still defaults an absent preset to 9:16 and accepts custom ratios', () => {
    const fallback = planReframeKeyframes({ ...SOURCE });
    expect(fallback.aspect).toBeCloseTo(9 / 16, 3);
    const custom = planReframeKeyframes({ ...SOURCE, preset: '4:5' });
    expect(custom.aspect).toBeCloseTo(4 / 5, 3);
  });

  it('throws invalid_arguments when source dimensions are missing instead of inventing 1920x1080', () => {
    for (const input of [{}, { sourceWidth: 1280 }, { sourceHeight: 720 }, { sourceWidth: 0, sourceHeight: 720 }]) {
      let caught = null;
      try {
        planReframeKeyframes({ ...input, preset: '9:16' });
      } catch (error) {
        caught = error;
      }
      expect(caught?.code).toBe('invalid_arguments');
    }
  });

  it('null-confidence observations no longer count as certain: they fall below the confidence threshold', () => {
    const plan = planReframeKeyframes({
      ...SOURCE,
      preset: '9:16',
      duration: 4,
      observations: [{
        time: 0,
        subjectId: 's1',
        kind: 'faces',
        confidence: null,
        box: { x: 100, y: 100, w: 200, h: 200 },
      }],
    });
    // Previously confidence null scored 1.0 and the observation drove the
    // crop; now it is unknown (0) and filtered, leaving a static plan.
    expect(plan.tracked).toBe(false);
    expect(plan.reason).toBe('low_confidence');
  });

  it('the same observation with real high confidence still tracks', () => {
    const plan = planReframeKeyframes({
      ...SOURCE,
      preset: '9:16',
      duration: 4,
      observations: [{
        time: 0,
        subjectId: 's1',
        kind: 'faces',
        confidence: 0.9,
        box: { x: 100, y: 100, w: 200, h: 200 },
      }],
    });
    expect(plan.tracked).toBe(true);
  });
});
