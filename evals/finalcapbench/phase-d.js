// Phase D — intelligent reframing & keyframes.
// Gates planReframeKeyframes / compileKeyframeCropFilter. Pure: no ffmpeg process.
import { describe, it, expect } from 'vitest';
import {
  PLATFORM_SAFE_AREAS,
  compileKeyframeCropFilter,
  cropAtTime,
  evaluateCompiledCrop,
  planReframeKeyframes,
} from '../../src/server/reframeKeyframes.js';
import { BENCH_SOURCE, boxObs } from './helpers.js';

function assertCropInvariants(plan, { aspect, sourceWidth = BENCH_SOURCE.sourceWidth, sourceHeight = BENCH_SOURCE.sourceHeight } = {}) {
  expect(plan.keyframes.length).toBeGreaterThan(0);
  for (const frame of plan.keyframes) {
    expect(frame.w).toBeGreaterThanOrEqual(2);
    expect(frame.h).toBeGreaterThanOrEqual(2);
    expect(frame.x).toBeGreaterThanOrEqual(0);
    expect(frame.y).toBeGreaterThanOrEqual(0);
    expect(frame.x + frame.w).toBeLessThanOrEqual(sourceWidth);
    expect(frame.y + frame.h).toBeLessThanOrEqual(sourceHeight);
    expect(frame.w % 2).toBe(0);
    expect(frame.h % 2).toBe(0);
    if (aspect) {
      expect(Math.abs(frame.w / frame.h - aspect)).toBeLessThan(0.03);
    }
  }
}

describe('Phase D — intelligent reframing & keyframes', () => {
  it('plans a 16:9 → 9:16 portrait reframe as a ffmpeg 4.4.2 fixed-window crop filter', () => {
    const plan = planReframeKeyframes({
      ...BENCH_SOURCE,
      preset: '9:16',
      observations: [
        boxObs({ time: 0, subjectId: 'face-a', x: 0.15, y: 0.3 }),
        boxObs({ time: 1, subjectId: 'face-a', x: 0.55, y: 0.3 }),
      ],
      smoothing: false,
    });
    expect(plan.mode).toBe('tracked');
    assertCropInvariants(plan, { aspect: 9 / 16 });
    expect(plan.outputWidth).toBe(1080);
    expect(plan.outputHeight).toBe(1920);

    const filter = compileKeyframeCropFilter(plan);
    expect(filter).toBe(compileKeyframeCropFilter(plan));
    expect(filter).toMatch(/^crop=\d+:\d+:x='/);
    expect(filter).not.toMatch(/crop=w=/);
    expect(filter).toContain('scale=1080:1920');
    const cropHead = filter.match(/^crop=([^:]+):([^:]+):x='/);
    expect(cropHead[1]).toMatch(/^\d+$/);
    expect(cropHead[2]).toMatch(/^\d+$/);
    expect(cropHead[1]).not.toContain('t');
    expect(cropHead[2]).not.toContain('t');
    expect(Number(cropHead[1])).toBe(plan.cropWidth);
    expect(Number(cropHead[2])).toBe(plan.cropHeight);

    const at0 = evaluateCompiledCrop(filter, 0);
    const at1 = evaluateCompiledCrop(filter, 1);
    expect(at0.w).toBe(at1.w);
    expect(at0.h).toBe(at1.h);
    expect(at0.w).toBe(plan.cropWidth);
    expect(at0.h).toBe(plan.cropHeight);
    expect(Math.abs(at0.w / at0.h - 9 / 16)).toBeLessThan(0.03);
    expect(at0.x).toBeGreaterThanOrEqual(0);
    expect(at1.x + at1.w).toBeLessThanOrEqual(1920 + 0.01);
  });

  it('keeps the tracked subject inside the 9:16 platform safe area', () => {
    const observations = [
      boxObs({ time: 0, subjectId: 'face-a', x: 0.42, y: 0.08, w: 0.12, h: 0.16 }),
      boxObs({ time: 1, subjectId: 'face-a', x: 0.42, y: 0.08, w: 0.12, h: 0.16 }),
    ];
    const plan = planReframeKeyframes({
      ...BENCH_SOURCE,
      preset: '9:16',
      safeArea: true,
      observations,
    });
    const safe = PLATFORM_SAFE_AREAS['9:16'];
    for (const frame of plan.keyframes) {
      const subjectCx = (0.42 + 0.06) * 1920;
      const subjectCy = (0.08 + 0.08) * 1080;
      const relX = subjectCx - frame.x;
      const relY = subjectCy - frame.y;
      expect(relX).toBeGreaterThanOrEqual(frame.w * safe.left - 2);
      expect(relX).toBeLessThanOrEqual(frame.w * (1 - safe.right) + 2);
      expect(relY).toBeGreaterThanOrEqual(frame.h * safe.top - 2);
      expect(relY).toBeLessThanOrEqual(frame.h * (1 - safe.bottom) + 2);
    }
    assertCropInvariants(plan, { aspect: 9 / 16 });
  });

  it('holds the last stable crop across a brief occlusion gap', () => {
    const plan = planReframeKeyframes({
      ...BENCH_SOURCE,
      preset: '9:16',
      duration: 2,
      occlusionHoldSeconds: 0.6,
      observations: [
        boxObs({ time: 0.0, subjectId: 'face-a', x: 0.10, y: 0.35 }),
        boxObs({ time: 0.4, subjectId: 'face-a', x: 0.10, y: 0.35 }),
        boxObs({ time: 0.8, subjectId: 'face-a', x: 0.10, y: 0.35, confidence: 0.1 }),
        boxObs({ time: 1.4, subjectId: 'face-a', x: 0.10, y: 0.35, confidence: 0.1 }),
        boxObs({ time: 2.0, subjectId: 'face-a', x: 0.10, y: 0.35 }),
      ],
      confidenceThreshold: 0.45,
      smoothing: { tau: 0.05, maxPanFractionPerSec: 2, maxZoomPerSec: 2 },
    });
    const atStart = cropAtTime(plan, 0.4);
    const atHold = cropAtTime(plan, 0.8);
    expect(Math.abs(atHold.x - atStart.x)).toBeLessThan(24);
    const atLate = cropAtTime(plan, 1.4);
    expect(Math.abs(atLate.x - atStart.x)).toBeGreaterThan(Math.abs(atHold.x - atStart.x) - 1);
    expect(Math.abs((atLate.x + atLate.w / 2) - 960)).toBeLessThan(
      Math.abs((atStart.x + atStart.w / 2) - 960) + 1,
    );
  });

  it('applies multi-subject hysteresis so the crop does not thrash', () => {
    const observations = [];
    for (let i = 0; i <= 12; i += 1) {
      const t = i * 0.2;
      const leftBigger = i % 2 === 0;
      observations.push(boxObs({
        time: t,
        subjectId: 'left',
        x: 0.12,
        y: 0.32,
        w: leftBigger ? 0.16 : 0.15,
        h: leftBigger ? 0.28 : 0.26,
        confidence: leftBigger ? 0.9 : 0.88,
      }));
      observations.push(boxObs({
        time: t,
        subjectId: 'right',
        x: 0.70,
        y: 0.32,
        w: leftBigger ? 0.15 : 0.16,
        h: leftBigger ? 0.26 : 0.28,
        confidence: leftBigger ? 0.88 : 0.9,
      }));
    }
    const plan = planReframeKeyframes({
      ...BENCH_SOURCE,
      preset: '9:16',
      observations,
      hysteresis: 0.22,
    });
    const ids = plan.keyframes.map((frame) => frame.subjectId).filter(Boolean);
    const switches = ids.slice(1).filter((id, i) => id !== ids[i]).length;
    expect(switches).toBeLessThanOrEqual(1);
    expect(new Set(ids).size).toBe(1);
  });

  it('honors a manual keyframe override and blends it with the auto path', () => {
    const observations = [
      boxObs({ time: 0, subjectId: 'face-a', x: 0.10, y: 0.35 }),
      boxObs({ time: 1, subjectId: 'face-a', x: 0.10, y: 0.35 }),
      boxObs({ time: 2, subjectId: 'face-a', x: 0.10, y: 0.35 }),
    ];
    const auto = planReframeKeyframes({ ...BENCH_SOURCE, preset: '9:16', observations });
    const manual = planReframeKeyframes({
      ...BENCH_SOURCE,
      preset: '9:16',
      observations,
      manualKeyframes: [{ time: 1, cx: 1500, cy: 540, zoom: 1 }],
      smoothing: { tau: 0.05, maxPanFractionPerSec: 4, maxZoomPerSec: 4 },
    });
    const autoAt1 = cropAtTime(auto, 1);
    const manualAt1 = cropAtTime(manual, 1);
    expect(Math.abs((manualAt1.x + manualAt1.w / 2) - 1500)).toBeLessThan(40);
    expect(Math.abs((manualAt1.x + manualAt1.w / 2) - (autoAt1.x + autoAt1.w / 2))).toBeGreaterThan(200);
    const blended = cropAtTime(manual, 0.85);
    expect(blended.x).toBeGreaterThan(autoAt1.x);
    expect(blended.x).toBeLessThan(manualAt1.x + 1);
  });

  it('degrades to a static-crop fallback when tracking fails', () => {
    const missing = planReframeKeyframes({ ...BENCH_SOURCE, preset: '9:16' });
    expect(missing.mode).toBe('static_fallback');
    expect(missing.tracked).toBe(false);
    expect(missing.keyframes).toHaveLength(1);
    assertCropInvariants(missing, { aspect: 9 / 16 });

    const weak = planReframeKeyframes({
      ...BENCH_SOURCE,
      preset: '9:16',
      confidenceThreshold: 0.8,
      observations: [boxObs({ time: 0, subjectId: 'weak', x: 0.2, y: 0.2, confidence: 0.2 })],
    });
    expect(weak.mode).toBe('static_fallback');
    expect(weak.reason).toBe('low_confidence');
    assertCropInvariants(weak, { aspect: 9 / 16 });

    const empty = planReframeKeyframes({ ...BENCH_SOURCE, preset: '9:16', observations: [] });
    expect(empty.mode).toBe('static_fallback');
    const filter = compileKeyframeCropFilter(empty);
    expect(filter).toMatch(/^crop=\d+:\d+:x='/);
    expect(filter).toContain('scale=1080:1920');
    const compiled = evaluateCompiledCrop(filter, 0);
    expect(compiled.w).toBe(empty.cropWidth);
    expect(compiled.h).toBe(empty.cropHeight);
  });
});
