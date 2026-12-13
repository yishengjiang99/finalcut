// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  EDIT_RANGE_SCHEMA,
  EDIT_TARGET_SCHEMA,
  RANGED_EDIT_TOOLS,
  validateEditRange,
  validateEditScope,
  validateEditTarget,
  withEditScope,
} from '../server/editTarget.js';
import {
  IOS_TIMELINE_TOOL_NAMES,
  IOS_TIMELINE_TOOLS,
  TIMELINE_AGENT_INSTRUCTIONS,
  validateBatchOperations,
  validateTimelineToolArguments,
} from '../server/iosTimelineTools.js';
import { IOS_GROUPED_TOOLS } from '../server/iosGroupedTools.js';
import { GROUPED_EFFECTS_MIN_BUILD } from '../server/iosToolAllowlist.js';
import { buildToolsSchema, offeredToolsFor } from '../server/toolsSchema.js';
import { tools } from '../tools.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const snapshot = (name) => readFileSync(path.join(here, 'fixtures', 'tools-snapshots', `${name}.json`), 'utf8');

const clip = '11111111-1111-4111-8111-111111111111';
const track = '22222222-2222-4222-8222-222222222222';

describe('edit target', () => {
  it('accepts exactly one of clipId, trackId, or project', () => {
    expect(validateEditTarget({ clipId: clip })).toBeNull();
    expect(validateEditTarget({ trackId: track })).toBeNull();
    expect(validateEditTarget({ project: true })).toBeNull();
  });

  it('rejects a missing, empty, combined, or false target', () => {
    expect(validateEditTarget(undefined)).toMatch(/must be an object/);
    expect(validateEditTarget(null)).toMatch(/must be an object/);
    expect(validateEditTarget([])).toMatch(/must be an object/);
    expect(validateEditTarget({})).toMatch(/exactly one/);
    expect(validateEditTarget({ clipId: clip, trackId: track })).toMatch(/exactly one/);
    expect(validateEditTarget({ clipId: clip, project: true })).toMatch(/exactly one/);
    expect(validateEditTarget({ project: false })).toMatch(/must be true/);
    expect(validateEditTarget({ clipId: '' })).toMatch(/non-empty/);
    expect(validateEditTarget({ trackId: 4 })).toMatch(/non-empty/);
  });
});

describe('edit range', () => {
  it('accepts a forward window and rejects a bad one', () => {
    expect(validateEditRange({ start: 0, end: 2.5 })).toBeNull();
    expect(validateEditRange({ start: 1, end: 1 })).toMatch(/greater than/);
    expect(validateEditRange({ start: 4, end: 1 })).toMatch(/greater than/);
    expect(validateEditRange({ start: -0.1, end: 2 })).toMatch(/>= 0/);
    expect(validateEditRange({ start: 0, end: Number.POSITIVE_INFINITY })).toMatch(/finite/);
    expect(validateEditRange({ start: 0 })).toMatch(/finite/);
    expect(validateEditRange([0, 1])).toMatch(/must be an object/);
  });

  it('declares start and end as required project seconds', () => {
    expect(EDIT_RANGE_SCHEMA.required).toEqual(['start', 'end']);
    expect(EDIT_TARGET_SCHEMA.additionalProperties).toBe(false);
    expect(EDIT_RANGE_SCHEMA.additionalProperties).toBe(false);
  });
});

describe('timeline edit scope', () => {
  it('keeps a clipId call valid and accepts target plus range on the same call', () => {
    expect(validateTimelineToolArguments('set_clip_speed', { clipId: clip, speed: 2 })).toBeNull();
    expect(validateTimelineToolArguments('set_clip_speed', {
      target: { clipId: clip },
      range: { start: 1, end: 4 },
      speed: 0.5,
    })).toBeNull();
    expect(validateTimelineToolArguments('set_audio_clip_volume', {
      target: { trackId: track },
      volume: 0.2,
    })).toBeNull();
    expect(validateTimelineToolArguments('set_audio_track_volume', {
      target: { project: true },
      range: { start: 0, end: 8 },
      volume: 0.2,
    })).toBeNull();
    expect(validateTimelineToolArguments('mute_audio_track', {
      target: { trackId: track },
      muted: true,
    })).toBeNull();
    expect(validateTimelineToolArguments('set_clip_original_audio', {
      target: { clipId: clip },
      enabled: false,
    })).toBeNull();
  });

  it('rejects a missing scope, a video track target, a conflicting id, and a backwards range', () => {
    expect(validateTimelineToolArguments('set_clip_speed', { speed: 2 })).toMatch(/clipId or target is required/);
    expect(validateTimelineToolArguments('set_audio_track_volume', { volume: 1 })).toMatch(/trackId or target is required/);
    expect(validateTimelineToolArguments('set_clip_speed', {
      target: { trackId: track }, speed: 2,
    })).toMatch(/not valid for a video edit/);
    expect(validateTimelineToolArguments('mute_audio_track', {
      target: { clipId: clip }, muted: true,
    })).toMatch(/not valid for a track edit/);
    expect(validateTimelineToolArguments('set_clip_speed', {
      clipId: clip, target: { clipId: track }, speed: 2,
    })).toMatch(/conflicts with target/);
    expect(validateTimelineToolArguments('set_clip_speed', {
      clipId: clip, target: { project: true }, speed: 2,
    })).toMatch(/conflicts with target/);
    expect(validateTimelineToolArguments('set_clip_speed', {
      target: { clipId: clip },
      range: { start: 3, end: 3 },
      speed: 2,
    })).toMatch(/greater than/);
    expect(validateEditScope('set_clip_effect', {})).toBeNull();
    expect(validateEditScope('trim_video_clip', {})).toBeNull();
  });

  it('validates a ranged edit inside a batch', () => {
    expect(validateBatchOperations({
      operations: [{
        type: 'set_clip_speed',
        arguments: { target: { clipId: clip }, range: { start: 1, end: 2 }, speed: 2 },
      }],
    })).toBeNull();
    expect(validateBatchOperations({
      operations: [{ type: 'set_audio_clip_volume', arguments: { volume: 0.2 } }],
    })).toMatch(/clipId or target is required/);
  });

  it('adds target and range only on the edits where a window makes sense', () => {
    expect(Object.keys(RANGED_EDIT_TOOLS).sort()).toEqual([
      'mute_audio_track', 'set_audio_clip_volume', 'set_audio_track_volume',
      'set_clip_effect', 'set_clip_original_audio', 'set_clip_speed',
    ]);
    for (const name of Object.keys(RANGED_EDIT_TOOLS)) {
      const params = IOS_TIMELINE_TOOLS.find(t => t.function.name === name).function.parameters;
      expect(params.properties.target, name).toBeTruthy();
      expect(params.properties.range.required, name).toEqual(['start', 'end']);
      expect(params.additionalProperties, name).toBe(false);
    }
    for (const name of ['split_video_clip', 'trim_video_clip', 'remove_video_clip', 'seek_playhead']) {
      const params = IOS_TIMELINE_TOOLS.find(t => t.function.name === name).function.parameters;
      expect(params.properties.target, name).toBeUndefined();
      expect(params.properties.range, name).toBeUndefined();
    }
  });

  it('tells the agent to pass target and range instead of split, edit, rejoin', () => {
    expect(TIMELINE_AGENT_INSTRUCTIONS).toMatch(/target and range/i);
    expect(TIMELINE_AGENT_INSTRUCTIONS).toMatch(/project:true/);
    expect(TIMELINE_AGENT_INSTRUCTIONS).toMatch(/Do NOT split a clip, edit the piece, and rejoin/);
    expect(TIMELINE_AGENT_INSTRUCTIONS).toMatch(/split_video_clip is still the tool/);
  });
});

describe('catalog counts and snapshots stay compatible', () => {
  it('does not add or remove tools', () => {
    expect(IOS_TIMELINE_TOOL_NAMES).toHaveLength(32);
    expect(IOS_GROUPED_TOOLS).toHaveLength(9);
    expect(tools).toHaveLength(26);
    const web = JSON.parse(snapshot('web-no-ua'));
    expect(web.schema.tools).toHaveLength(26);
    expect(JSON.parse(snapshot('ios-build10')).schema.tools).toHaveLength(22);
    expect(JSON.parse(snapshot('cfnetwork-build11')).schema.tools).toHaveLength(26);
  });

  it('leaves the web and pre-timeline snapshots byte-identical', () => {
    const serialize = (userAgent) => JSON.stringify({
      schema: buildToolsSchema({ userAgent }),
      offered: Object.fromEntries(['any', 'video', 'image'].map(mt => [
        mt,
        offeredToolsFor({ userAgent, mediaType: mt === 'any' ? undefined : mt }),
      ])),
    });
    expect(serialize(undefined)).toBe(snapshot('web-no-ua'));
    expect(serialize('FinalCap-iOS/10')).toBe(snapshot('ios-build10'));
    expect(serialize('FinalCap/11 CFNetwork/1.0')).toBe(snapshot('cfnetwork-build11'));
  });

  it('offers target and range on timeline edits and on grouped effects, not on the web list', () => {
    // Web tools keep their own parameters. `normalize_audio.target` is a loudness
    // number, not the edit-scope object.
    for (const tool of tools) {
      if (tool.function.name === 'apply_effect' || tool.function.name === 'clear_effect') continue;
      const target = tool.function.parameters.properties?.target;
      expect(target?.properties?.clipId, tool.function.name).toBeUndefined();
      expect(target?.properties?.project, tool.function.name).toBeUndefined();
    }
    const apply = tools.find(t => t.function.name === 'apply_effect');
    expect(apply.function.parameters.properties.target).toBe(EDIT_TARGET_SCHEMA);
    expect(apply.function.parameters.properties.range).toBe(EDIT_RANGE_SCHEMA);
    const timeline = buildToolsSchema({ userAgent: 'FinalCap-iOS/14' });
    const speed = timeline.tools.find(t => t.function.name === 'set_clip_speed');
    expect(speed.function.parameters.properties.target.properties).toHaveProperty('project');
    expect(speed.function.parameters.properties.range.properties.start.minimum).toBe(0);
    const grouped = offeredToolsFor({
      userAgent: `FinalCap-iOS/${GROUPED_EFFECTS_MIN_BUILD}`,
      mediaType: 'video',
    });
    const color = grouped.find(t => t.function.name === 'color_adjust');
    expect(color.function.parameters.properties.target).toBeTruthy();
    expect(color.function.parameters.properties.range).toBeTruthy();
    expect(color.function.description).toMatch(/Optional target/);
    // The proposal-locked source definition does not grow those parameters.
    const source = IOS_GROUPED_TOOLS.find(t => t.function.name === 'color_adjust');
    expect(source.function.parameters.properties.target).toBeUndefined();
    expect(withEditScope(source).function.parameters.properties.range.required).toEqual(['start', 'end']);
  });
});
