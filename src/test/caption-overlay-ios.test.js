// @vitest-environment node
// iOS auto captions: restyle and remove are offered from CAPTION_OVERLAY_MIN_BUILD.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../server/config.js', () => ({
  XAI_API_TOKEN: 'test-token',
  PORT: 3001,
  TMP_DIR: '/tmp',
  IS_PRODUCTION: false,
  OPENAI_API_KEY: null,
  SESSION_SECRET: 'test-secret',
  APP_BASE_URL: null,
  ALLOW_UNAUTH_SAMPLE_MODE: true,
  SAMPLE_TOKEN_TTL_MS: 600000,
  IOS_FREE_DAILY_INFERENCE_LIMIT: 3,
}));

vi.mock('../db.js', () => ({
  enqueueChatInteraction: vi.fn(),
  getPool: vi.fn(),
}));

import { buildSystemMessage } from '../server/chat.js';
import { offeredToolsFor } from '../server/toolsSchema.js';
import { tools } from '../tools.js';
import { CAPTION_OVERLAY_MIN_BUILD } from '../server/iosToolAllowlist.js';
import { CLEAR_CAPTIONS_TOOL_NAME, IOS_CAPTION_OVERLAY_GUIDANCE, STYLE_CAPTIONS_IOS_DESCRIPTION } from '../server/iosCaptionTools.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);

describe('caption overlay tools', () => {
  it('offers style_captions and clear_captions from the overlay build, and not before', () => {
    expect(CAPTION_OVERLAY_MIN_BUILD).toBe(70);
    const older = names(offeredToolsFor({ userAgent: ios(CAPTION_OVERLAY_MIN_BUILD - 1), mediaType: 'video' }));
    expect(older).not.toContain('style_captions');
    expect(older).not.toContain(CLEAR_CAPTIONS_TOOL_NAME);
    const next = offeredToolsFor({ userAgent: ios(CAPTION_OVERLAY_MIN_BUILD), mediaType: 'video' });
    expect(names(next)).toEqual(expect.arrayContaining(['style_captions', CLEAR_CAPTIONS_TOOL_NAME, 'generate_captions']));
    const style = next.find(t => t.function.name === 'style_captions').function;
    const styleBody = STYLE_CAPTIONS_IOS_DESCRIPTION.replace(/ Videos only — not supported for photos\.$/, '');
    expect(style.description.startsWith(styleBody)).toBe(true);
    expect(style.description).toMatch(/still video/);
    expect(style.description).toMatch(/clear_captions/);
    expect(style.description).toMatch(/Nothing is transcribed again/);
    const clear = next.find(t => t.function.name === CLEAR_CAPTIONS_TOOL_NAME).function;
    expect(clear.parameters.required).toEqual([]);
    expect(clear.description).toMatch(/one step/);
    expect(clear.description).toMatch(/One undo/);
  });

  it('keeps clear_captions off the web schema and points generate_captions at the follow-ups', () => {
    expect(tools.find(t => t.function.name === CLEAR_CAPTIONS_TOOL_NAME)).toBeUndefined();
    expect(names(offeredToolsFor({ userAgent: 'Mozilla/5.0', mediaType: 'video' }))).not.toContain(CLEAR_CAPTIONS_TOOL_NAME);
    const gen = offeredToolsFor({ userAgent: ios(CAPTION_OVERLAY_MIN_BUILD), mediaType: 'video' })
      .find(t => t.function.name === 'generate_captions').function.description;
    expect(gen).toMatch(/call style_captions/);
    expect(gen).toMatch(/call clear_captions once/);
    expect(gen).toMatch(/still video/);
    const older = offeredToolsFor({ userAgent: ios(CAPTION_OVERLAY_MIN_BUILD - 1), mediaType: 'video' })
      .find(t => t.function.name === 'generate_captions').function.description;
    expect(older).not.toMatch(/clear_captions/);
  });

  it('tells the iOS planner how to add, restyle, and remove captions', () => {
    const prompt = buildSystemMessage({ mediaType: 'video', captionOverlay: true }).content;
    expect(prompt).toContain(IOS_CAPTION_OVERLAY_GUIDANCE);
    expect(prompt).toMatch(/do not ask about font or position first/);
    expect(prompt).toMatch(/clear_captions once/);
    expect(prompt).toMatch(/longer than 10 minutes/);
    expect(buildSystemMessage({ mediaType: 'video' }).content).not.toContain('clear_captions');
    expect(buildSystemMessage({ mediaType: 'image', captionOverlay: true }).content).not.toContain('clear_captions');
    expect(buildSystemMessage({ mediaType: 'video', captionStyle: true }).content).toMatch(/Want a different font or position\?/);
  });
});
