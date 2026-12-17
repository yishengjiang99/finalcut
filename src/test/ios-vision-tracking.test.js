// pick_thumbnail and segment `keep` (tracked face blur) are iOS-only and gated at
// VISION_TRACKING_MIN_BUILD. Web never sees them; older builds never see `keep`
// (their parser ignores it and would hide every face).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import {
  PICK_THUMBNAIL_TOOL,
  PICK_THUMBNAIL_TOOL_NAME,
  PICK_THUMBNAIL_GUIDANCE,
  SEGMENT_KEEP_PARAM,
  pickThumbnailContextLine,
} from '../server/iosVisionTools.js';
import {
  IOS_TOOL_ALLOWLIST,
  MEDIA_ANALYSIS_MIN_BUILD,
  VISION_TOOLS_MIN_BUILD,
  VISION_TRACKING_MIN_BUILD,
  isToolAllowedForIosBuild,
} from '../server/iosToolAllowlist.js';
import { offeredToolsFor, buildToolsSchema, mediaTypesForTool } from '../server/toolsSchema.js';
import { webToolsFor } from '../server/v2.js';
import { tools } from '../tools.js';
import { assertServerCanRun } from '../server/ffmpegOps.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);
const segmentFor = (build, mediaType = 'video') =>
  offeredToolsFor({ userAgent: ios(build), mediaType }).find(t => t.function.name === 'segment');

describe('gates', () => {
  it('ships pick_thumbnail, keep and the media analyzer together at 74, after level_horizon (73)', () => {
    expect(VISION_TOOLS_MIN_BUILD).toBe(73);
    expect(VISION_TRACKING_MIN_BUILD).toBe(74);
    expect(MEDIA_ANALYSIS_MIN_BUILD).toBe(VISION_TRACKING_MIN_BUILD);
    expect(IOS_TOOL_ALLOWLIST[PICK_THUMBNAIL_TOOL_NAME]).toBe(VISION_TRACKING_MIN_BUILD);
    expect(isToolAllowedForIosBuild(PICK_THUMBNAIL_TOOL_NAME, 73)).toBe(false);
    expect(isToolAllowedForIosBuild(PICK_THUMBNAIL_TOOL_NAME, 74)).toBe(true);
  });
});

describe('pick_thumbnail', () => {
  it('suggests, and saves only a confirmed frame', () => {
    const fn = PICK_THUMBNAIL_TOOL.function;
    expect(fn.parameters.properties.action.enum).toEqual(['suggest', 'save']);
    expect(fn.parameters.required).toEqual([]);
    expect(fn.description).toMatch(/only after the user chose/);
    expect(fn.description).toMatch(/iOS 18/);
    expect(fn.description).toMatch(/Videos only/);
    expect(mediaTypesForTool(PICK_THUMBNAIL_TOOL_NAME)).toEqual(['video']);
    expect(tools.find(t => t.function.name === PICK_THUMBNAIL_TOOL_NAME)).toBeUndefined();
  });

  it('is offered to iOS video at the gate only, never to photos or the web', () => {
    expect(names(offeredToolsFor({ userAgent: ios(73), mediaType: 'video' }))).not.toContain(PICK_THUMBNAIL_TOOL_NAME);
    const offered = offeredToolsFor({ userAgent: ios(74), mediaType: 'video' });
    const tool = offered.find(t => t.function.name === PICK_THUMBNAIL_TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool.function.parameters.properties.target).toBeDefined();
    expect(tool.function.parameters.properties.range).toBeDefined();
    expect(names(offeredToolsFor({ userAgent: ios(99), mediaType: 'image' }))).not.toContain(PICK_THUMBNAIL_TOOL_NAME);
    expect(names(webToolsFor({ mediaType: 'video' }))).not.toContain(PICK_THUMBNAIL_TOOL_NAME);
    expect(names(offeredToolsFor({ userAgent: 'Mozilla/5.0', mediaType: 'video' }))).not.toContain(PICK_THUMBNAIL_TOOL_NAME);
    expect(buildToolsSchema({ userAgent: ios(74) }).mediaTypes[PICK_THUMBNAIL_TOOL_NAME]).toEqual(['video']);
  });

  it('adds guidance only when offered', () => {
    expect(pickThumbnailContextLine(offeredToolsFor({ userAgent: ios(74), mediaType: 'video' }))).toBe(PICK_THUMBNAIL_GUIDANCE);
    expect(pickThumbnailContextLine(offeredToolsFor({ userAgent: ios(73), mediaType: 'video' }))).toBe('');
    expect(PICK_THUMBNAIL_GUIDANCE).toMatch(/keep largest_face/);
    expect(readFileSync(path.resolve('src/server/chat.js'), 'utf8')).toContain('pickThumbnailContextLine(offeredTools)');
  });

  it('is refused by the server', () => {
    expect(() => assertServerCanRun(PICK_THUMBNAIL_TOOL_NAME, 'video')).toThrow(expect.objectContaining({ code: 'not_available_on_server' }));
  });
});

describe('segment keep', () => {
  it('is added only from VISION_TRACKING_MIN_BUILD, with the tracked-face description', () => {
    expect(segmentFor(73).function.parameters.properties.keep).toBeUndefined();
    expect(segmentFor(73).function.description).not.toMatch(/largest_face/);
    const seg = segmentFor(74);
    expect(seg.function.parameters.properties.keep).toEqual(SEGMENT_KEEP_PARAM);
    expect(seg.function.parameters.properties.keep.enum).toEqual(['none', 'largest_face']);
    expect(seg.function.parameters.required).toEqual(['action']);
    expect(seg.function.description).toMatch(/blur the people behind me/);
    expect(seg.function.description).toMatch(/half a second/);
    expect(segmentFor(74, 'image').function.parameters.properties.keep).toBeDefined();
  });

  it('does not change the shared definition', () => {
    segmentFor(74);
    expect(segmentFor(73).function.parameters.properties.keep).toBeUndefined();
  });
});
