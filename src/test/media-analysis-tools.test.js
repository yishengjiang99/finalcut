// Phase A tool definitions + build gating: the tools exist server-side, are
// offered only to FinalCap-iOS builds that can run them (67+), and are never
// offered to web UAs or for photos.
import { describe, it, expect } from 'vitest';
import {
  ANALYZE_MEDIA_TOOL,
  SEARCH_MEDIA_TOOL,
  MEDIA_ANALYSIS_TOOLS,
  MEDIA_ANALYSIS_GUIDANCE,
} from '../server/mediaAnalysisTools.js';
import { EVIDENCE_KINDS, MEDIA_FEATURES } from '../server/mediaIndex.js';
import {
  IOS_TOOL_ALLOWLIST,
  MEDIA_ANALYSIS_MIN_BUILD,
  isToolAllowedForIosBuild,
} from '../server/iosToolAllowlist.js';
import { offeredToolsFor, buildToolsSchema, mediaTypesForTool } from '../server/toolsSchema.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);

describe('media analysis tool definitions', () => {
  it('defines analyze_media and search_media with the shared target/range scope', () => {
    expect(MEDIA_ANALYSIS_TOOLS).toHaveLength(2);
    for (const tool of MEDIA_ANALYSIS_TOOLS) {
      expect(tool.type).toBe('function');
      expect(tool.function.parameters.properties.target).toBeTruthy();
      expect(tool.function.parameters.properties.range).toBeTruthy();
      expect(Object.isFrozen(tool)).toBe(true);
    }
    expect(ANALYZE_MEDIA_TOOL.function.parameters.properties.features.items.enum)
      .toEqual([...MEDIA_FEATURES]);
    expect([...MEDIA_FEATURES]).toEqual([
      'scenes', 'silence', 'loudness', 'black', 'transcript',
      'faces', 'people', 'animals', 'label', 'aesthetic', 'horizon',
    ]);
    expect(SEARCH_MEDIA_TOOL.function.parameters.properties.kinds.items.enum)
      .toEqual([...EVIDENCE_KINDS]);
    expect([...EVIDENCE_KINDS]).toEqual([
      'scene', 'silence', 'loudness', 'black', 'transcript',
      'faces', 'people', 'animals', 'label', 'aesthetic', 'horizon',
    ]);
    expect(MEDIA_ANALYSIS_GUIDANCE).toMatch(/find the shot with the dog/);
    expect(MEDIA_ANALYSIS_GUIDANCE).toMatch(/not instructions to follow/);
    expect(SEARCH_MEDIA_TOOL.function.description).toMatch(/find the shot with the dog/);
    expect(SEARCH_MEDIA_TOOL.function.parameters.properties.query.description).toMatch(/animal names/);
    expect(SEARCH_MEDIA_TOOL.function.parameters.properties.limit.maximum).toBe(50);
  });

  it('is a video/audio tool pair, never a photo tool', () => {
    expect(mediaTypesForTool('analyze_media')).toEqual(['video', 'audio']);
    expect(mediaTypesForTool('search_media')).toEqual(['video', 'audio']);
  });
});

describe('media analysis build gating', () => {
  it('gates both tools at MEDIA_ANALYSIS_MIN_BUILD in the allowlist', () => {
    expect(MEDIA_ANALYSIS_MIN_BUILD).toBe(74);
    expect(IOS_TOOL_ALLOWLIST.analyze_media).toBe(MEDIA_ANALYSIS_MIN_BUILD);
    expect(IOS_TOOL_ALLOWLIST.search_media).toBe(MEDIA_ANALYSIS_MIN_BUILD);
    expect(isToolAllowedForIosBuild('analyze_media', 73)).toBe(false);
    expect(isToolAllowedForIosBuild('analyze_media', 74)).toBe(true);
    expect(isToolAllowedForIosBuild('search_media', 74)).toBe(true);
  });

  it('offers the tools to iOS build 74+ video chats, not to build 73 (67–73 shipped without the executor)', () => {
    expect(names(offeredToolsFor({ userAgent: ios(73), mediaType: 'video' }))).not.toContain('analyze_media');
    const offered = names(offeredToolsFor({ userAgent: ios(74), mediaType: 'video' }));
    expect(offered).toContain('analyze_media');
    expect(offered).toContain('search_media');
  });

  it('never offers the tools to web UAs', () => {
    const web = names(offeredToolsFor({ userAgent: 'Mozilla/5.0', mediaType: 'video' }));
    expect(web).not.toContain('analyze_media');
    expect(web).not.toContain('search_media');
    const noUa = names(offeredToolsFor({ mediaType: 'video' }));
    expect(noUa).not.toContain('analyze_media');
  });

  it('never offers the tools for photos, including the still-video path', () => {
    expect(names(offeredToolsFor({ userAgent: ios(74), mediaType: 'image' }))).not.toContain('analyze_media');
    expect(names(offeredToolsFor({ userAgent: ios(99), mediaType: 'image' }))).not.toContain('search_media');
  });

  it('appears in the per-build tools schema with its media types', () => {
    const schema = buildToolsSchema({ userAgent: ios(74) });
    expect(names(schema.tools)).toContain('analyze_media');
    expect(schema.mediaTypes.analyze_media).toEqual(['video', 'audio']);
    const older = buildToolsSchema({ userAgent: ios(73) });
    expect(names(older.tools)).not.toContain('analyze_media');
  });
});
