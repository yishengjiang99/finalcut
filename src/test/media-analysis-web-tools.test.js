// Phase A on the web: analyze_media / search_media are offered to web
// clients through the web profile's own tool list (webToolsFor in v2.js),
// because the browser has an executor for them (src/mediaAnalysisClient.js).
// The iOS path is separate and unchanged: offeredToolsFor still gates the
// tools to MEDIA_ANALYSIS_MIN_BUILD builds, and the MEDIA_ANALYSIS=off kill
// switch withholds them from web clients too.
import { describe, it, expect, afterEach } from 'vitest';
import { webToolsFor, WEB_PROFILE } from '../server/v2.js';
import { offeredToolsFor } from '../server/toolsSchema.js';
import { MEDIA_ANALYSIS_MIN_BUILD } from '../server/iosToolAllowlist.js';

const names = (list) => list.map(t => t.function.name);
const ios = (build) => `FinalCap-iOS/${build}`;

afterEach(() => {
  delete process.env.MEDIA_ANALYSIS;
});

describe('web offering of the media analysis tools', () => {
  it('offers both tools to web video and audio chats', () => {
    for (const mediaType of ['video', 'audio', undefined]) {
      const offered = names(webToolsFor({ mediaType }));
      expect(offered).toContain('analyze_media');
      expect(offered).toContain('search_media');
    }
  });

  it('never offers them for photos (image media)', () => {
    const offered = names(webToolsFor({ mediaType: 'image' }));
    expect(offered).not.toContain('analyze_media');
    expect(offered).not.toContain('search_media');
  });

  it('withholds them from web clients when MEDIA_ANALYSIS=off', () => {
    process.env.MEDIA_ANALYSIS = 'off';
    for (const mediaType of ['video', 'audio']) {
      const offered = names(webToolsFor({ mediaType }));
      expect(offered).not.toContain('analyze_media');
      expect(offered).not.toContain('search_media');
    }
  });

  it('keeps the rest of the web toolset intact alongside them', () => {
    const offered = names(webToolsFor({ mediaType: 'video' }));
    expect(offered).toContain('apply_edits');
    expect(offered).toContain('concat_videos');
    expect(offered).toContain('search_ffmpeg_capabilities');
    expect(offered).toContain('run_ffmpeg');
    // The profile the chat handler actually uses is this same function.
    expect(WEB_PROFILE.tools).toBe(webToolsFor);
  });

  it('tells the web model that visual signals are skipped on the server', () => {
    expect(WEB_PROFILE.guidance.join('\n')).toMatch(/Vision runs on device only/);
    expect(WEB_PROFILE.guidance.join('\n')).toMatch(/never estimated/);
  });
});

describe('iOS gating is not weakened by the web offering', () => {
  it('still hides the tools from iOS builds below the gate and offers them at it', () => {
    expect(MEDIA_ANALYSIS_MIN_BUILD).toBe(74);
    expect(names(offeredToolsFor({ userAgent: ios(73), mediaType: 'video' }))).not.toContain('analyze_media');
    expect(names(offeredToolsFor({ userAgent: ios(73), mediaType: 'video' }))).not.toContain('search_media');
    expect(names(offeredToolsFor({ userAgent: ios(74), mediaType: 'video' }))).toContain('analyze_media');
    expect(names(offeredToolsFor({ userAgent: ios(74), mediaType: 'video' }))).toContain('search_media');
  });

  it('still never offers them through offeredToolsFor to non-iOS UAs', () => {
    // offeredToolsFor is the iOS/no-profile path; the web offering lives only
    // in the web profile (WEB_PROFILE.tools above).
    const web = names(offeredToolsFor({ userAgent: 'Mozilla/5.0', mediaType: 'video' }));
    expect(web).not.toContain('analyze_media');
    expect(web).not.toContain('search_media');
  });
});
