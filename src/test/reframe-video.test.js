import { describe, it, expect } from 'vitest';
import {
  REFRAME_MIN_BUILD,
  REFRAME_GUIDANCE,
  REFRAME_MAX_KEYFRAMES,
  buildReframeFilter,
  piecewiseExpression,
} from '../server/reframeVideo.js';
import { OpValidationError, validateVideoOperation, buildVisualFilter, assertOperationSupported } from '../server/ffmpegOps.js';
import { offeredToolsFor } from '../server/toolsSchema.js';
import { validatePlanStructure } from '../editPlan.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);

describe('reframe_video filter', () => {
  it('center-crops when the phone found no subject', () => {
    expect(buildReframeFilter({ preset: '9:16' })).toBe(
      'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1',
    );
    expect(buildReframeFilter({ preset: '1:1', keyframes: [] })).toBe(
      'scale=1080:1080:force_original_aspect_ratio=increase,crop=1080:1080,setsar=1',
    );
    expect(buildReframeFilter({ preset: '4:5' })).toContain('crop=1080:1350');
  });

  it('builds a moving crop from keyframes and scales to the preset', () => {
    const filter = buildReframeFilter({
      preset: '9:16',
      sourceWidth: 1920,
      sourceHeight: 1080,
      keyframes: [
        { t: 0, x: 656, y: 0, w: 608, h: 1080 },
        { t: 1, x: 400, y: 0, w: 608, h: 1080 },
      ],
    });
    expect(filter.startsWith("crop=608:1080:x='")).toBe(true);
    expect(filter).toContain('if(lt(t,1)');
    expect(filter).toContain(",scale=1080:1920,setsar=1");
    expect(filter).not.toContain('file');
    expect(filter).not.toContain('..');
  });

  it('holds a single keyframe as a constant crop', () => {
    expect(buildReframeFilter({
      preset: '1:1',
      sourceWidth: 1920,
      sourceHeight: 1080,
      keyframes: [{ t: 0, x: 420, y: 0, w: 1080, h: 1080 }],
    })).toBe("crop=1080:1080:x='420':y='0',scale=1080:1080,setsar=1");
  });

  it('rejects a preset, a window, or a string that is not a number', () => {
    expect(() => buildReframeFilter({ preset: '16:9' })).toThrow(/preset/);
    expect(() => buildReframeFilter({
      preset: '9:16',
      sourceWidth: 100,
      sourceHeight: 100,
      keyframes: [{ t: 0, x: '0;rm -rf', y: 0, w: 50, h: 50 }],
    })).toThrow();
    expect(() => buildReframeFilter({
      preset: '9:16',
      sourceWidth: 100,
      sourceHeight: 100,
      keyframes: [{ t: 0, x: 80, y: 0, w: 50, h: 50 }],
    })).toThrow(/outside/);
    expect(() => buildReframeFilter({
      preset: '9:16',
      sourceWidth: 200,
      sourceHeight: 200,
      keyframes: [
        { t: 0, x: 0, y: 0, w: 100, h: 100 },
        { t: 1, x: 0, y: 0, w: 80, h: 100 },
      ],
    })).toThrow(/same crop/);
    const tooMany = Array.from({ length: REFRAME_MAX_KEYFRAMES + 1 }, (_, i) => ({ t: i, x: 0, y: 0, w: 50, h: 50 }));
    expect(() => buildReframeFilter({ preset: '1:1', sourceWidth: 100, sourceHeight: 100, keyframes: tooMany })).toThrow(/at most/);
  });

  it('piecewise expression is only numbers', () => {
    expect(piecewiseExpression([{ t: 0, v: 10 }, { t: 2, v: 30 }])).toBe('if(lt(t,2),10+(t-0)*20/2,30)');
    expect(piecewiseExpression([{ t: 0, v: 4 }])).toBe('4');
  });

  it('validates on the video and photo pipelines', () => {
    expect(() => validateVideoOperation('reframe_video', { preset: '9:16' })).not.toThrow();
    expect(() => validateVideoOperation('reframe_video', { preset: 'nope' })).toThrow(OpValidationError);
    expect(buildVisualFilter('reframe_video', { preset: '4:5' }, 'image')).toContain('crop=1080:1350');
    expect(() => assertOperationSupported('reframe_video', 'image')).not.toThrow();
    expect(() => assertOperationSupported('reframe_video', 'video')).not.toThrow();
  });
});

describe('reframe_video tool gate', () => {
  it('is offered to FinalCap iOS build 68 for video and photo, and not before or on the web', () => {
    expect(REFRAME_MIN_BUILD).toBe(68);
    expect(names(offeredToolsFor({ userAgent: ios(67), mediaType: 'video' }))).not.toContain('reframe_video');
    const video = offeredToolsFor({ userAgent: ios(68), mediaType: 'video' });
    const photo = offeredToolsFor({ userAgent: ios(68), mediaType: 'image' });
    expect(names(video)).toContain('reframe_video');
    expect(names(photo)).toContain('reframe_video');
    expect(names(offeredToolsFor({ userAgent: 'Mozilla/5.0', mediaType: 'video' }))).not.toContain('reframe_video');
    const tool = video.find(t => t.function.name === 'reframe_video');
    expect(tool.function.parameters.properties.preset.enum).toEqual(['9:16', '1:1', '4:5']);
    expect(tool.function.description).toContain('TikTok');
    expect(tool.function.description).not.toContain('turns it into a still video');
    expect(REFRAME_GUIDANCE).toContain('resize_video_preset');
  });

  it('is a cloud job, so a plan tells the model to call it first', () => {
    expect(validatePlanStructure({
      steps: [{ id: 's1', tool: 'reframe_video', arguments: { preset: '9:16' } }],
    }, { surface: 'ios' })).toMatch(/cloud job/);
  });
});
