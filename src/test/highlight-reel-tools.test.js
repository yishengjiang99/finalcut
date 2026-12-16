// make_highlight_reel is offered to FinalCap-iOS builds that can run it (70+),
// with guidance to call it once and repeat only the moments it returns.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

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

const db = vi.hoisted(() => ({
  enqueueChatInteraction: vi.fn(),
  findUserByApiToken: vi.fn(),
  consumeDailyInference: vi.fn(),
}));
vi.mock('../db.js', () => db);

import express from 'express';
import { chatRouter } from '../server/chat.js';
import { issueSampleAccessToken } from '../server/middleware.js';
import {
  HIGHLIGHT_REEL_TOOL,
  HIGHLIGHT_REEL_TOOL_NAME,
  HIGHLIGHT_REEL_GUIDANCE,
} from '../server/highlightReelTools.js';
import {
  HIGHLIGHT_REEL_MIN_BUILD,
  IOS_TOOL_ALLOWLIST,
  isToolAllowedForIosBuild,
} from '../server/iosToolAllowlist.js';
import { offeredToolsFor, buildToolsSchema, mediaTypesForTool } from '../server/toolsSchema.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);

describe('highlight reel tool', () => {
  it('describes one undoable reel and does not require arguments', () => {
    expect(HIGHLIGHT_REEL_TOOL_NAME).toBe('make_highlight_reel');
    expect(HIGHLIGHT_REEL_TOOL.function.parameters.required).toEqual([]);
    expect(HIGHLIGHT_REEL_TOOL.function.parameters.properties.durationSeconds).toMatchObject({
      type: 'number', minimum: 2, maximum: 180,
    });
    expect(HIGHLIGHT_REEL_TOOL.function.parameters.properties.order.enum).toEqual(['chronological', 'score']);
    expect(HIGHLIGHT_REEL_TOOL.function.description).toMatch(/one undoable edit/);
    expect(HIGHLIGHT_REEL_TOOL.function.description).toMatch(/media index/);
    expect(HIGHLIGHT_REEL_GUIDANCE).toMatch(/call make_highlight_reel once/);
    expect(HIGHLIGHT_REEL_GUIDANCE).toMatch(/run_edit_plan/);
    expect(HIGHLIGHT_REEL_GUIDANCE).toMatch(/Do not invent/);
    expect(mediaTypesForTool('make_highlight_reel')).toEqual(['video']);
  });

  it('is gated at build 70 and hidden from older builds, web, and photos', () => {
    expect(HIGHLIGHT_REEL_MIN_BUILD).toBe(70);
    expect(IOS_TOOL_ALLOWLIST.make_highlight_reel).toBe(70);
    expect(isToolAllowedForIosBuild('make_highlight_reel', 69)).toBe(false);
    expect(isToolAllowedForIosBuild('make_highlight_reel', 70)).toBe(true);

    expect(names(offeredToolsFor({ userAgent: ios(69), mediaType: 'video' }))).not.toContain('make_highlight_reel');
    const offered = names(offeredToolsFor({ userAgent: ios(70), mediaType: 'video' }));
    expect(offered).toContain('make_highlight_reel');
    expect(offered).toContain('run_edit_plan');

    expect(names(offeredToolsFor({ userAgent: 'Mozilla/5.0', mediaType: 'video' }))).not.toContain('make_highlight_reel');
    expect(names(offeredToolsFor({ mediaType: 'video' }))).not.toContain('make_highlight_reel');
    expect(names(offeredToolsFor({ userAgent: ios(70), mediaType: 'image' }))).not.toContain('make_highlight_reel');
    expect(names(offeredToolsFor({ userAgent: ios(99), mediaType: 'image' }))).not.toContain('make_highlight_reel');

    const schema = buildToolsSchema({ userAgent: ios(70) });
    expect(schema.mediaTypes.make_highlight_reel).toEqual(['video']);
    expect(names(buildToolsSchema({ userAgent: ios(69) }).tools)).not.toContain('make_highlight_reel');
  });
});

describe('chat tells the model to use the highlight reel', () => {
  let server;
  let base;
  let token;
  const xaiCalls = [];
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).startsWith('https://api.x.ai/')) {
        xaiCalls.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Answer:\nDone.' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return realFetch(url, init);
    });
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use(chatRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    xaiCalls.length = 0;
    token = issueSampleAccessToken();
  });

  async function post(userAgent) {
    const res = await realFetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sample-access-token': token, 'user-agent': userAgent },
      body: JSON.stringify({
        execution: 'client',
        media: { type: 'video', duration: 120 },
        messages: [{ role: 'user', content: 'Make a 30 second highlight reel.' }],
      }),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  it('build 70 offers the tool and the guidance; build 69 does not', async () => {
    await post(ios(69));
    const older = xaiCalls.at(-1);
    expect(names(older.tools)).not.toContain('make_highlight_reel');
    expect(older.messages.at(-1).content).not.toContain('HIGHLIGHT REEL');

    await post(ios(70));
    const newer = xaiCalls.at(-1);
    expect(names(newer.tools)).toContain('make_highlight_reel');
    expect(newer.messages.at(-1).content).toContain(HIGHLIGHT_REEL_GUIDANCE);
    expect(newer.messages.at(-1).content).toContain('run_edit_plan');
  });
});
