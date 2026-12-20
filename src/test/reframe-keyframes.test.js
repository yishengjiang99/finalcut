// Phase D keyframe planner: smoothing, bounds, safe-area, occlusion,
// hysteresis, manual overrides, static fallback, and ffmpeg 4.4.2 crop
// expressions. Pure/mocked — this file never shells out to ffmpeg.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { buildMediaIndex } from '../server/mediaIndex.js';
import {
  DEFAULT_MAX_ZOOM,
  PLATFORM_SAFE_AREAS,
  compileKeyframeCropFilter,
  cropAtTime,
  evaluateCompiledCrop,
  evaluateFfmpegExpr,
  observationsFromMediaIndex,
  planReframeKeyframes,
} from '../server/reframeKeyframes.js';
import { buildReframeFilter } from '../server/reframeVideo.js';

const SOURCE = { sourceWidth: 1920, sourceHeight: 1080 };

function boxObs({ time, subjectId, x, y, w = 0.12, h = 0.22, confidence = 0.92, kind = 'faces', id }) {
  return {
    time,
    subjectId,
    kind,
    confidence,
    id: id || `ev_${subjectId}${String(time).replace('.', '')}`.slice(0, 20).padEnd(19, '0'),
    box: { x, y, w, h },
  };
}

function assertCropInvariants(plan, { aspect, sourceWidth = SOURCE.sourceWidth, sourceHeight = SOURCE.sourceHeight } = {}) {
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

function panSpeeds(plan) {
  const frames = plan.keyframes;
  const speeds = [];
  for (let i = 1; i < frames.length; i += 1) {
    const dt = Math.max(0.001, frames[i].time - frames[i - 1].time);
    const dx = frames[i].cx - frames[i - 1].cx;
    const dy = frames[i].cy - frames[i - 1].cy;
    speeds.push(Math.hypot(dx, dy) / dt);
  }
  return speeds;
}

describe('planReframeKeyframes smoothing', () => {
  it('damps jitter and clamps pan velocity so the crop does not whip', () => {
    const observations = [];
    for (let i = 0; i <= 20; i += 1) {
      const t = i * 0.1;
      const jitter = i % 2 === 0 ? 0.08 : -0.08;
      observations.push(boxObs({
        time: t,
        subjectId: 'face-a',
        x: 0.44 + jitter,
        y: 0.30 + (i % 2 === 0 ? 0.05 : -0.05),
      }));
    }
    const rawTravel = observations.slice(1).reduce((sum, obs, i) => {
      const prev = observations[i];
      return sum + Math.hypot((obs.box.x - prev.box.x) * 1920, (obs.box.y - prev.box.y) * 1080);
    }, 0);
    const plan = planReframeKeyframes({
      ...SOURCE,
      preset: '9:16',
      duration: 2,
      observations,
      smoothing: { tau: 0.45, maxPanFractionPerSec: 0.35, maxZoomPerSec: 0.6 },
    });
    expect(plan.mode).toBe('tracked');
    assertCropInvariants(plan, { aspect: 9 / 16 });
    const plannedTravel = plan.keyframes.slice(1).reduce((sum, frame, i) => {
      const prev = plan.keyframes[i];
      return sum + Math.hypot(frame.cx - prev.cx, frame.cy - prev.cy);
    }, 0);
    expect(plannedTravel).toBeLessThan(rawTravel * 0.55);
    const maxSpeed = Math.max(...panSpeeds(plan), 0);
    expect(maxSpeed).toBeLessThanOrEqual(1920 * 0.35 + 8);
  });

  it('zooms in on a small subject and keeps a large subject inside the crop', () => {
    const small = planReframeKeyframes({
      ...SOURCE,
      preset: '1:1',
      observations: [
        boxObs({ time: 0, subjectId: 'small', x: 0.44, y: 0.40, w: 0.06, h: 0.10 }),
        boxObs({ time: 1, subjectId: 'small', x: 0.44, y: 0.40, w: 0.06, h: 0.10 }),
      ],
      minZoom: 1,
      maxZoom: 2.5,
      smoothing: false,
    });
    const large = planReframeKeyframes({
      ...SOURCE,
      preset: '1:1',
      observations: [
        boxObs({ time: 0, subjectId: 'large', x: 0.22, y: 0.12, w: 0.50, h: 0.72 }),
        boxObs({ time: 1, subjectId: 'large', x: 0.22, y: 0.12, w: 0.50, h: 0.72 }),
      ],
      minZoom: 1,
      maxZoom: 2.5,
      smoothing: false,
    });
    expect(small.keyframes[0].zoom).toBeGreaterThan(1);
    expect(small.keyframes[0].zoom).toBeGreaterThanOrEqual(2.4);
    expect(small.keyframes[0].zoom).toBeLessThanOrEqual(2.5);
    expect(large.keyframes[0].zoom).toBe(1);
    expect(small.cropWidth).toBeLessThan(large.cropWidth);
    expect(small.cropHeight).toBeLessThan(large.cropHeight);
    const box = { x: 0.22 * 1920, y: 0.12 * 1080, w: 0.50 * 1920, h: 0.72 * 1080 };
    for (const frame of large.keyframes) {
      expect(frame.x).toBeLessThanOrEqual(box.x + 1);
      expect(frame.y).toBeLessThanOrEqual(box.y + 1);
      expect(frame.x + frame.w).toBeGreaterThanOrEqual(box.x + box.w - 1);
      expect(frame.y + frame.h).toBeGreaterThanOrEqual(box.y + box.h - 1);
    }
    expect(small.keyframes.every(frame => frame.w === small.cropWidth && frame.h === small.cropHeight)).toBe(true);
    expect(large.keyframes.every(frame => frame.w === large.cropWidth && frame.h === large.cropHeight)).toBe(true);
  });

  it('clamps zoom rate when the subject size jumps', () => {
    const observations = [
      boxObs({ time: 0, subjectId: 'face-a', x: 0.4, y: 0.3, w: 0.08, h: 0.12 }),
      boxObs({ time: 0.2, subjectId: 'face-a', x: 0.4, y: 0.3, w: 0.08, h: 0.12 }),
      boxObs({ time: 0.4, subjectId: 'face-a', x: 0.38, y: 0.22, w: 0.28, h: 0.46 }),
      boxObs({ time: 0.6, subjectId: 'face-a', x: 0.38, y: 0.22, w: 0.28, h: 0.46 }),
    ];
    const plan = planReframeKeyframes({
      ...SOURCE,
      preset: '9:16',
      observations,
      minZoom: 1,
      maxZoom: 2.5,
      smoothing: { tau: 0.2, maxPanFractionPerSec: 0.8, maxZoomPerSec: 0.5 },
    });
    for (let i = 1; i < plan.keyframes.length; i += 1) {
      const dt = Math.max(0.001, plan.keyframes[i].time - plan.keyframes[i - 1].time);
      const dz = Math.abs(plan.keyframes[i].zoom - plan.keyframes[i - 1].zoom) / dt;
      expect(dz).toBeLessThanOrEqual(0.5 + 0.05);
      expect(plan.keyframes[i].zoom).toBeGreaterThanOrEqual(1);
      expect(plan.keyframes[i].zoom).toBeLessThanOrEqual(DEFAULT_MAX_ZOOM);
    }
  });
});

describe('aspect ratio and frame-bounds invariants', () => {
  const presets = [
    ['9:16', 9 / 16],
    ['1:1', 1],
    ['4:5', 4 / 5],
    ['16:9', 16 / 9],
  ];
  const edges = [
    { x: 0.00, y: 0.00 },
    { x: 0.88, y: 0.00 },
    { x: 0.00, y: 0.78 },
    { x: 0.88, y: 0.78 },
    { x: 0.46, y: 0.40 },
  ];

  for (const [preset, aspect] of presets) {
    it(`keeps ${preset} crops inside the source for extreme edge subjects`, () => {
      for (const edge of edges) {
        const plan = planReframeKeyframes({
          ...SOURCE,
          preset,
          observations: [
            boxObs({ time: 0, subjectId: 'edge', x: edge.x, y: edge.y, w: 0.1, h: 0.18 }),
            boxObs({ time: 1, subjectId: 'edge', x: edge.x, y: edge.y, w: 0.1, h: 0.18 }),
          ],
        });
        expect(plan.mode).toBe('tracked');
        assertCropInvariants(plan, { aspect });
      }
    });
  }

  it('accepts a custom aspect and still clamps to the frame', () => {
    const plan = planReframeKeyframes({
      ...SOURCE,
      customAspect: { width: 2, height: 3 },
      observations: [boxObs({ time: 0, subjectId: 'c', x: 0.02, y: 0.7 })],
    });
    assertCropInvariants(plan, { aspect: 2 / 3 });
  });
});

describe('safe-area enforcement', () => {
  it('keeps the tracked subject inside the 9:16 platform safe area when feasible', () => {
    const observations = [
      boxObs({ time: 0, subjectId: 'face-a', x: 0.42, y: 0.08, w: 0.12, h: 0.16 }),
      boxObs({ time: 1, subjectId: 'face-a', x: 0.42, y: 0.08, w: 0.12, h: 0.16 }),
    ];
    const plan = planReframeKeyframes({
      ...SOURCE,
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
});

describe('occlusion hold and multi-subject hysteresis', () => {
  it('holds the last stable crop through a brief occlusion, then drifts toward fallback', () => {
    const observations = [
      boxObs({ time: 0.0, subjectId: 'face-a', x: 0.10, y: 0.35 }),
      boxObs({ time: 0.4, subjectId: 'face-a', x: 0.10, y: 0.35 }),
      boxObs({ time: 2.0, subjectId: 'face-a', x: 0.10, y: 0.35 }),
    ];
    const plan = planReframeKeyframes({
      ...SOURCE,
      preset: '9:16',
      duration: 2,
      occlusionHoldSeconds: 0.6,
      observations: [
        ...observations,
        // gap from 0.4 to 2.0 is longer than the hold window; planner samples those times
        // only when observations exist, so add an explicit low-confidence marker? No:
        // uniqueTimes only includes observation times. Drive the gap with a dummy
        // below-threshold observation so the timeline still advances.
        boxObs({ time: 0.8, subjectId: 'face-a', x: 0.10, y: 0.35, confidence: 0.1 }),
        boxObs({ time: 1.4, subjectId: 'face-a', x: 0.10, y: 0.35, confidence: 0.1 }),
      ],
      confidenceThreshold: 0.45,
      smoothing: { tau: 0.05, maxPanFractionPerSec: 2, maxZoomPerSec: 2 },
    });
    const atHold = cropAtTime(plan, 0.8);
    const atStart = cropAtTime(plan, 0.4);
    expect(Math.abs(atHold.x - atStart.x)).toBeLessThan(24);
    const atLate = cropAtTime(plan, 1.4);
    const centerX = plan.keyframes[0] ? (1920 - plan.cropWidth) / 2 : 0;
    expect(Math.abs(atLate.x - atStart.x)).toBeGreaterThan(Math.abs(atHold.x - atStart.x) - 1);
    expect(Math.abs(atLate.cx ?? (atLate.x + atLate.w / 2) - 960)).toBeLessThan(
      Math.abs((atStart.x + atStart.w / 2) - 960) + 1,
    );
    expect(centerX).toBeGreaterThanOrEqual(0);
  });

  it('does not ping-pong between two similar subjects', () => {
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
      ...SOURCE,
      preset: '9:16',
      observations,
      hysteresis: 0.22,
    });
    const ids = plan.keyframes.map(frame => frame.subjectId).filter(Boolean);
    const switches = ids.slice(1).filter((id, i) => id !== ids[i]).length;
    expect(switches).toBeLessThanOrEqual(1);
    expect(new Set(ids).size).toBe(1);
  });
});

describe('user subject selection and manual overrides', () => {
  it('tracks the selected subject even when another box is larger', () => {
    const plan = planReframeKeyframes({
      ...SOURCE,
      preset: '1:1',
      selectedSubjectId: 'small',
      observations: [
        boxObs({ time: 0, subjectId: 'big', x: 0.05, y: 0.2, w: 0.3, h: 0.5 }),
        boxObs({ time: 0, subjectId: 'small', x: 0.72, y: 0.3, w: 0.1, h: 0.18 }),
        boxObs({ time: 1, subjectId: 'big', x: 0.05, y: 0.2, w: 0.3, h: 0.5 }),
        boxObs({ time: 1, subjectId: 'small', x: 0.74, y: 0.3, w: 0.1, h: 0.18 }),
      ],
    });
    expect(plan.subjectId).toBe('small');
    const mid = cropAtTime(plan, 0.5);
    expect(mid.x + mid.w / 2).toBeGreaterThan(1100);
  });

  it('lets a manual keyframe take precedence and blend with the auto path', () => {
    const observations = [
      boxObs({ time: 0, subjectId: 'face-a', x: 0.10, y: 0.35 }),
      boxObs({ time: 1, subjectId: 'face-a', x: 0.10, y: 0.35 }),
      boxObs({ time: 2, subjectId: 'face-a', x: 0.10, y: 0.35 }),
    ];
    const auto = planReframeKeyframes({ ...SOURCE, preset: '9:16', observations });
    const manual = planReframeKeyframes({
      ...SOURCE,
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
});

describe('static-crop fallback', () => {
  it('never throws and emits a valid static plan when observations are missing', () => {
    const plan = planReframeKeyframes({ ...SOURCE, preset: '9:16' });
    expect(plan.mode).toBe('static_fallback');
    expect(plan.tracked).toBe(false);
    assertCropInvariants(plan, { aspect: 9 / 16 });
    expect(plan.keyframes).toHaveLength(1);
  });

  it('falls back when every observation is below the confidence threshold', () => {
    const plan = planReframeKeyframes({
      ...SOURCE,
      preset: '4:5',
      confidenceThreshold: 0.8,
      observations: [boxObs({ time: 0, subjectId: 'weak', x: 0.2, y: 0.2, confidence: 0.2 })],
    });
    expect(plan.mode).toBe('static_fallback');
    expect(plan.reason).toBe('low_confidence');
    assertCropInvariants(plan, { aspect: 4 / 5 });
  });

  it('falls back on an empty observation list and on a MediaIndex with no boxes', () => {
    expect(planReframeKeyframes({ ...SOURCE, observations: [] }).mode).toBe('static_fallback');
    const index = buildMediaIndex({
      assetId: 'asset_boxless',
      fingerprint: 'c'.repeat(64),
      durationSeconds: 4,
      hasAudio: false,
      status: 'complete',
      faces: [{ start: 0, end: 2, count: 1, confidence: 0.9, provenance: 'vision-face-rectangles' }],
    });
    const plan = planReframeKeyframes({ ...SOURCE, mediaIndex: index, preset: '1:1' });
    expect(plan.mode).toBe('static_fallback');
    assertCropInvariants(plan, { aspect: 1 });
  });
});

describe('MediaIndex visual observations', () => {
  it('reads optional face boxes and evidence IDs from a schemaVersion 2 index', () => {
    const index = buildMediaIndex({
      assetId: 'asset_track',
      fingerprint: 'd'.repeat(64),
      durationSeconds: 3,
      hasAudio: false,
      status: 'complete',
      faces: [{
        start: 0,
        end: 2,
        count: 1,
        confidence: 0.93,
        provenance: 'vision-face-rectangles',
        subjectId: 'face-a',
        box: { x: 0.4, y: 0.25, w: 0.14, h: 0.22 },
      }],
    });
    expect(index.faces[0].id.startsWith('ev_')).toBe(true);
    expect(index.faces[0].box).toEqual({ x: 0.4, y: 0.25, w: 0.14, h: 0.22 });
    const extracted = observationsFromMediaIndex(index, 1920, 1080);
    expect(extracted.length).toBeGreaterThan(0);
    expect(extracted[0].evidenceId).toBe(index.faces[0].id);
    const plan = planReframeKeyframes({ ...SOURCE, preset: '9:16', mediaIndex: index });
    expect(plan.mode).toBe('tracked');
    expect(plan.evidenceIds).toContain(index.faces[0].id);
    assertCropInvariants(plan, { aspect: 9 / 16 });
  });
});

describe('ffmpeg 4.4.2 crop-expression compilation', () => {
  it('emits a deterministic piecewise expression and evaluates without ffmpeg', () => {
    const plan = planReframeKeyframes({
      ...SOURCE,
      preset: '9:16',
      observations: [
        boxObs({ time: 0, subjectId: 'face-a', x: 0.15, y: 0.3 }),
        boxObs({ time: 1, subjectId: 'face-a', x: 0.55, y: 0.3 }),
      ],
      smoothing: false,
    });
    const filter = compileKeyframeCropFilter(plan);
    expect(filter).toBe(compileKeyframeCropFilter(plan));
    expect(filter).toMatch(/^crop=\d+:\d+:x='/);
    expect(filter).not.toMatch(/crop=w=/);
    expect(filter).toContain("x='");
    expect(filter).toContain('scale=1080:1920');
    expect(filter).not.toMatch(/[^0-9a-zA-Z_+\-*/().,:'=]/);
    const at0 = evaluateCompiledCrop(filter, 0);
    const at1 = evaluateCompiledCrop(filter, 1);
    expect(at0.x).toBeGreaterThanOrEqual(0);
    expect(at0.x + at0.w).toBeLessThanOrEqual(1920 + 0.01);
    expect(at1.x + at1.w).toBeLessThanOrEqual(1920 + 0.01);
    expect(Math.abs(at0.w / at0.h - 9 / 16)).toBeLessThan(0.03);
    const mid = evaluateCompiledCrop(filter, 0.5);
    expect(mid.x).toBeGreaterThan(Math.min(at0.x, at1.x) - 1);
    expect(mid.x).toBeLessThan(Math.max(at0.x, at1.x) + 1);
    expect(at0.w).toBe(at1.w);
    expect(at0.h).toBe(at1.h);
  });

  it('never emits time-varying crop w/h, even when the planner zoomed', () => {
    const plan = planReframeKeyframes({
      ...SOURCE,
      preset: '1:1',
      observations: [
        boxObs({ time: 0, subjectId: 'face-a', x: 0.44, y: 0.40, w: 0.06, h: 0.10 }),
        boxObs({ time: 1, subjectId: 'face-a', x: 0.20, y: 0.12, w: 0.50, h: 0.72 }),
      ],
      smoothing: false,
    });
    const filter = compileKeyframeCropFilter(plan);
    const cropHead = filter.match(/^crop=([^:]+):([^:]+):x='/);
    expect(cropHead).toBeTruthy();
    expect(cropHead[1]).toMatch(/^\d+$/);
    expect(cropHead[2]).toMatch(/^\d+$/);
    expect(cropHead[1]).not.toContain('t');
    expect(cropHead[2]).not.toContain('t');
    expect(filter).not.toContain('crop=w=');
    expect(Number.isInteger(Number(cropHead[1]))).toBe(true);
    expect(Number.isInteger(Number(cropHead[2]))).toBe(true);
    const at0 = evaluateCompiledCrop(filter, 0);
    const at1 = evaluateCompiledCrop(filter, 1);
    expect(at0.w).toBe(at1.w);
    expect(at0.h).toBe(at1.h);
    expect(at0.w).toBe(Number(cropHead[1]));
    expect(at0.h).toBe(Number(cropHead[2]));
    expect(at0.w).toBe(plan.cropWidth);
    expect(at0.h).toBe(plan.cropHeight);
  });

  it('evaluates nested if/lt expressions the way ffmpeg 4.4.2 does', () => {
    expect(evaluateFfmpegExpr('if(lt(t,2),10+(t-0)*20/2,30)', 0)).toBe(10);
    expect(evaluateFfmpegExpr('if(lt(t,2),10+(t-0)*20/2,30)', 1)).toBe(20);
    expect(evaluateFfmpegExpr('if(lt(t,2),10+(t-0)*20/2,30)', 2)).toBe(30);
    expect(evaluateFfmpegExpr('min(max(12,0),1920-(608))', 0)).toBe(12);
  });

  it('wires planner options onto buildReframeFilter without changing the bare preset path', () => {
    expect(buildReframeFilter({ preset: '9:16' })).toBe(
      'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1',
    );
    const planned = buildReframeFilter({
      preset: '9:16',
      ...SOURCE,
      observations: [
        boxObs({ time: 0, subjectId: 'face-a', x: 0.2, y: 0.3 }),
        boxObs({ time: 1, subjectId: 'face-a', x: 0.5, y: 0.3 }),
      ],
      selectedSubjectId: 'face-a',
      safeArea: true,
      maxZoom: 2,
      smoothing: { tau: 0.4 },
    });
    expect(planned.startsWith('crop=')).toBe(true);
    expect(planned).toContain('scale=1080:1920');
    const fallback = buildReframeFilter({
      preset: '1:1',
      ...SOURCE,
      observations: [],
    });
    expect(fallback.startsWith('crop=')).toBe(true);
    expect(fallback).toContain('scale=1080:1080');
  });
});

describe('unit tests stay off the ffmpeg binary', () => {
  it('keeps the planner free of process spawning', () => {
    const planner = readFileSync(path.join(process.cwd(), 'src/server/reframeKeyframes.js'), 'utf8');
    expect(planner).not.toMatch(/child_process/);
    expect(planner).not.toMatch(/execSync|spawnSync|execFile/);
  });
});
