// level_horizon is an iOS-only vision tool. Web must not be offered it
// (webToolsFor / a browser UA). FinalCap-iOS builds below VISION_TOOLS_MIN_BUILD
// must not be offered it either.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import {
  IOS_VISION_TOOLS,
  LEVEL_HORIZON_GUIDANCE,
  LEVEL_HORIZON_TOOL_NAME,
  isIosVisionTool,
  levelHorizonContextLine,
} from '../server/iosVisionTools.js';
import {
  IOS_TOOL_ALLOWLIST,
  VISION_TOOLS_MIN_BUILD,
  isToolAllowedForIosBuild,
} from '../server/iosToolAllowlist.js';
import { offeredToolsFor, buildToolsSchema, mediaTypesForTool } from '../server/toolsSchema.js';
import { webToolsFor } from '../server/v2.js';
import { tools } from '../tools.js';
import { assertServerCanRun } from '../server/ffmpegOps.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);

describe('level_horizon definition', () => {
  it('is a vision tool with no angle argument', () => {
    expect(IOS_VISION_TOOLS.map(t => t.function.name)).toEqual([LEVEL_HORIZON_TOOL_NAME]);
    expect(isIosVisionTool(LEVEL_HORIZON_TOOL_NAME)).toBe(true);
    expect(isIosVisionTool('rotate_video')).toBe(false);
    const tool = IOS_VISION_TOOLS[0];
    expect(Object.isFrozen(tool)).toBe(true);
    expect(tool.function.parameters.required).toEqual([]);
    expect(tool.function.parameters.properties.angle).toBeUndefined();
    expect(tool.function.description).toMatch(/CIStraightenFilter/);
    expect(tool.function.description).toMatch(/0\.5 degrees/);
    expect(tool.function.description).toMatch(/do not invent an angle/i);
    expect(tool.function.description).not.toMatch(/still video/i);
    expect(tools.find(t => t.function.name === LEVEL_HORIZON_TOOL_NAME)).toBeUndefined();
  });

  it('adds target and range only on the copy offered to the model', () => {
    const offered = offeredToolsFor({ userAgent: ios(VISION_TOOLS_MIN_BUILD), mediaType: 'video' })
      .find(t => t.function.name === LEVEL_HORIZON_TOOL_NAME);
    expect(offered.function.parameters.properties.target).toBeTruthy();
    expect(offered.function.parameters.properties.range).toBeTruthy();
    expect(offered.function.description).toMatch(/Optional target/);
    expect(IOS_VISION_TOOLS[0].function.parameters.properties.target).toBeUndefined();
  });
});

describe('level_horizon build gate', () => {
  it('gates at VISION_TOOLS_MIN_BUILD and not one build earlier', () => {
    // Run 68 shipped from cdb61e9 and run 69 is queued from a3bcaae; neither has this executor.
    expect(VISION_TOOLS_MIN_BUILD).toBe(70);
    expect(IOS_TOOL_ALLOWLIST.level_horizon).toBe(VISION_TOOLS_MIN_BUILD);
    expect(isToolAllowedForIosBuild(LEVEL_HORIZON_TOOL_NAME, VISION_TOOLS_MIN_BUILD - 1)).toBe(false);
    expect(isToolAllowedForIosBuild(LEVEL_HORIZON_TOOL_NAME, VISION_TOOLS_MIN_BUILD)).toBe(true);
  });

  it('offers the tool to iOS video and photo at the gate, and not below it', () => {
    expect(names(offeredToolsFor({ userAgent: ios(VISION_TOOLS_MIN_BUILD - 1), mediaType: 'video' })))
      .not.toContain(LEVEL_HORIZON_TOOL_NAME);
    expect(names(offeredToolsFor({ userAgent: ios(VISION_TOOLS_MIN_BUILD), mediaType: 'video' })))
      .toContain(LEVEL_HORIZON_TOOL_NAME);
    const photo = offeredToolsFor({ userAgent: ios(VISION_TOOLS_MIN_BUILD), mediaType: 'image' });
    expect(names(photo)).toContain(LEVEL_HORIZON_TOOL_NAME);
    const description = photo.find(t => t.function.name === LEVEL_HORIZON_TOOL_NAME).function.description;
    expect(description).not.toMatch(/still video/i);
    expect(mediaTypesForTool(LEVEL_HORIZON_TOOL_NAME)).toEqual(['video', 'image']);
    const schema = buildToolsSchema({ userAgent: ios(VISION_TOOLS_MIN_BUILD) });
    expect(schema.mediaTypes[LEVEL_HORIZON_TOOL_NAME]).toEqual(['video', 'image']);
    const older = buildToolsSchema({ userAgent: ios(VISION_TOOLS_MIN_BUILD - 1) });
    expect(names(older.tools)).not.toContain(LEVEL_HORIZON_TOOL_NAME);
  });

  it('is never offered on the web', () => {
    for (const mediaType of ['video', 'image', 'audio']) {
      expect(names(webToolsFor({ mediaType })), mediaType).not.toContain(LEVEL_HORIZON_TOOL_NAME);
    }
    expect(names(offeredToolsFor({ userAgent: 'Mozilla/5.0', mediaType: 'video' })))
      .not.toContain(LEVEL_HORIZON_TOOL_NAME);
    expect(names(offeredToolsFor({ mediaType: 'video' }))).not.toContain(LEVEL_HORIZON_TOOL_NAME);
    expect(names(offeredToolsFor({ userAgent: 'FinalCap/67 CFNetwork/1.0', mediaType: 'video' })))
      .not.toContain(LEVEL_HORIZON_TOOL_NAME);
  });

  it('tells the model about the tool only when it is offered', () => {
    const offered = offeredToolsFor({ userAgent: ios(VISION_TOOLS_MIN_BUILD), mediaType: 'video' });
    expect(levelHorizonContextLine(offered)).toBe(LEVEL_HORIZON_GUIDANCE);
    expect(LEVEL_HORIZON_GUIDANCE).toMatch(/under 0.5 degrees/);
    expect(LEVEL_HORIZON_GUIDANCE).toMatch(/Never invent a tilt angle/);
    expect(levelHorizonContextLine([])).toBe('');
    expect(levelHorizonContextLine(offeredToolsFor({ userAgent: ios(VISION_TOOLS_MIN_BUILD - 1), mediaType: 'video' }))).toBe('');
    const chat = readFileSync(path.resolve('src/server/chat.js'), 'utf8');
    expect(chat).toContain('levelHorizonContextLine(offeredTools)');
  });

  it('refuses the operation on the server for video and for a photo', () => {
    expect(() => assertServerCanRun(LEVEL_HORIZON_TOOL_NAME, 'video')).toThrow(expect.objectContaining({
      code: 'not_available_on_server',
      statusCode: 400,
    }));
    expect(() => assertServerCanRun(LEVEL_HORIZON_TOOL_NAME, 'image')).toThrow(expect.objectContaining({
      code: 'not_available_on_server',
      statusCode: 400,
    }));
  });
});
