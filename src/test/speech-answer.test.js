// @vitest-environment node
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
import {
  GENERATE_CAPTIONS_SPEECH_READ_DESCRIPTION,
  GENERATE_CAPTIONS_WITH_LYRIC_DESCRIPTION,
  LYRIC_CAPTIONS_IOS_DESCRIPTION,
  LYRIC_CAPTIONS_SPEECH_READ_DESCRIPTION,
  READ_SPEECH_MIN_BUILD,
} from '../server/iosToolAllowlist.js';
import { READ_SPEECH_TOOL_NAME, SPEECH_ANSWER_GUIDANCE } from '../server/iosSpeechTools.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);

describe('read_speech tool offering', () => {
  it('is offered to new iOS video builds and not to older builds, photos, or the web', () => {
    const video = offeredToolsFor({ userAgent: ios(READ_SPEECH_MIN_BUILD), mediaType: 'video' });
    expect(names(video)).toContain(READ_SPEECH_TOOL_NAME);
    const tool = video.find(t => t.function.name === READ_SPEECH_TOOL_NAME).function;
    expect(tool.description).toMatch(/does not add captions/i);
    expect(tool.description).toMatch(/Never say you cannot hear, access, or transcribe the audio/);
    expect(tool.parameters.properties.task.enum).toEqual(['transcript', 'summary', 'find', 'translate', 'export']);

    expect(names(offeredToolsFor({ userAgent: ios(READ_SPEECH_MIN_BUILD - 1), mediaType: 'video' })))
      .not.toContain(READ_SPEECH_TOOL_NAME);
    expect(names(offeredToolsFor({ userAgent: ios(READ_SPEECH_MIN_BUILD), mediaType: 'image' })))
      .not.toContain(READ_SPEECH_TOOL_NAME);
    expect(names(offeredToolsFor({ userAgent: 'Mozilla/5.0', mediaType: 'video' })))
      .not.toContain(READ_SPEECH_TOOL_NAME);
    expect(tools.find(t => t.function.name === READ_SPEECH_TOOL_NAME)).toBeUndefined();
    expect(tools).toHaveLength(50);
  });

  it('tells caption tools to burn only once read_speech exists, and leaves older iOS copy alone', () => {
    const at = (build, name) => offeredToolsFor({ userAgent: ios(build), mediaType: 'video' })
      .find(t => t.function.name === name).function;

    const gen = at(READ_SPEECH_MIN_BUILD, 'generate_captions').description;
    expect(gen.startsWith(GENERATE_CAPTIONS_SPEECH_READ_DESCRIPTION.replace(/ Videos only — not supported for photos\.$/, ''))).toBe(true);
    expect(gen).toMatch(/Call read_speech/);
    expect(gen).toMatch(/still video/);
    const lyric = at(READ_SPEECH_MIN_BUILD, 'lyric_captions').description;
    expect(lyric).toMatch(/Do not call this to translate the speech as text/);
    expect(lyric).not.toMatch(/translate the speech to Spanish/);
    expect(lyric).toMatch(/still video/);

    const olderGen = at(READ_SPEECH_MIN_BUILD - 1, 'generate_captions').description;
    expect(olderGen).not.toMatch(/read_speech/);
    expect(olderGen).toMatch(/call lyric_captions instead/);
    expect(GENERATE_CAPTIONS_WITH_LYRIC_DESCRIPTION).toMatch(/call lyric_captions instead/);
    const olderLyric = at(READ_SPEECH_MIN_BUILD - 1, 'lyric_captions').description;
    expect(olderLyric).toMatch(/translate the speech to Spanish/);
    expect(LYRIC_CAPTIONS_IOS_DESCRIPTION).toMatch(/translate the speech to Spanish/);
    expect(LYRIC_CAPTIONS_SPEECH_READ_DESCRIPTION).toMatch(/read_speech/);

    const web = tools.find(t => t.function.name === 'generate_captions').function;
    expect(web.description).toMatch(/OpenAI transcription on the server/);
    expect(web.description).not.toMatch(/read_speech/);
  });
});

describe('speech answer system prompt', () => {
  it('tells the iOS planner to read the speech and never claim it cannot hear the audio', () => {
    const prompt = buildSystemMessage({ mediaType: 'video', speechAnswers: true }).content;
    expect(prompt).toContain(SPEECH_ANSWER_GUIDANCE);
    expect(prompt).toMatch(/Never say you cannot hear, access, or transcribe the audio/);
    expect(prompt).toMatch(/read_speech does not change the video and does not add captions/);
    expect(prompt).toMatch(/Call generate_captions or lyric_captions only when the user wants captions/);
  });

  it('leaves the web and older-iOS prompt without that tool', () => {
    expect(buildSystemMessage({ mediaType: 'video' }).content).not.toContain('read_speech');
    expect(buildSystemMessage({ mediaType: 'video', speechAnswers: false }).content).not.toContain('read_speech');
    expect(buildSystemMessage().content).not.toContain('cannot hear');
  });
});
